use super::core::{
    can_capture_ink, client_to_world, compute_physical_exclusion_rects,
    is_point_in_active_viewport, CapturedPenPoint, CatcherArming, OverlayConfig, OverlayEngine,
    OverlayStatus, PixelRect,
};
use crate::native_drag::DpiAwarenessGuard;
use std::{
    cell::{Cell, RefCell},
    ffi::c_void,
    os::windows::io::AsRawHandle,
    ptr::null_mut,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender, SyncSender, TryRecvError},
        Arc, Mutex, MutexGuard, PoisonError,
    },
    thread::{self, JoinHandle},
    time::Instant,
};
use tauri::{Emitter, WebviewWindow};
use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{
            CloseHandle, GetLastError, COLORREF, ERROR_CLASS_ALREADY_EXISTS, HANDLE, HWND, LPARAM,
            LRESULT, POINT, RECT, SIZE, WAIT_FAILED, WAIT_OBJECT_0, WPARAM,
        },
        Graphics::Gdi::{
            ClientToScreen, CombineRgn, CreateCompatibleDC, CreateDIBSection, CreateRectRgn,
            CreateSolidBrush, DeleteDC, DeleteObject, FillRect, InvalidateRect, SelectObject,
            SetWindowRgn, AC_SRC_ALPHA, AC_SRC_OVER, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
            BLENDFUNCTION, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ, RGN_DIFF, RGN_ERROR,
        },
        System::{
            LibraryLoader::GetModuleHandleW,
            SystemInformation::GetTickCount64,
            Threading::{
                CreateEventW, GetCurrentThread, SetEvent, SetThreadPriority, INFINITE,
                THREAD_PRIORITY_ABOVE_NORMAL,
            },
        },
        UI::{
            Input::{
                GetRawInputData,
                Pointer::{
                    GetPointerPenInfo, GetPointerPenInfoHistory, GetPointerType,
                    POINTER_FLAG_CANCELED, POINTER_FLAG_INCONTACT, POINTER_FLAG_PRIMARY,
                    POINTER_FLAG_UP, POINTER_INFO, POINTER_PEN_INFO,
                },
                RegisterRawInputDevices, HRAWINPUT, RAWINPUTDEVICE, RAWINPUTHEADER,
                RIDEV_INPUTSINK, RIDEV_REMOVE, RID_HEADER, RIM_TYPEHID,
            },
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect,
                GetForegroundWindow, GetMessageExtraInfo, IsChild, IsIconic, IsWindow,
                IsWindowVisible, MsgWaitForMultipleObjectsEx, PeekMessageW, RegisterClassW,
                SetLayeredWindowAttributes, SetWindowPos, ShowWindow, TranslateMessage,
                UpdateLayeredWindowIndirect, HTTRANSPARENT, HWND_MESSAGE, HWND_TOP, LWA_ALPHA,
                MA_NOACTIVATE, MSG, MWMO_INPUTAVAILABLE, PA_NOACTIVATE, PEN_FLAG_BARREL,
                PEN_FLAG_ERASER, PEN_FLAG_INVERTED, PEN_MASK_PRESSURE, PEN_MASK_TILT_X,
                PEN_MASK_TILT_Y, PM_QS_SENDMESSAGE, PM_REMOVE, PT_PEN, QS_ALLINPUT, QS_SENDMESSAGE,
                SIZE_MINIMIZED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE,
                SW_SHOWNOACTIVATE, ULW_ALPHA, ULW_EX_NORESIZE, UPDATELAYEREDWINDOWINFO,
                UPDATE_LAYERED_WINDOW_FLAGS, WA_INACTIVE, WM_ACTIVATE, WM_CANCELMODE,
                WM_DPICHANGED, WM_ERASEBKGND, WM_INPUT, WM_KILLFOCUS, WM_LBUTTONDOWN,
                WM_MBUTTONDOWN, WM_MOUSEACTIVATE, WM_MOUSEWHEEL, WM_MOVE, WM_NCDESTROY,
                WM_NCHITTEST, WM_PARENTNOTIFY, WM_POINTERACTIVATE, WM_POINTERCAPTURECHANGED,
                WM_POINTERDOWN, WM_POINTERENTER, WM_POINTERLEAVE, WM_POINTERUP, WM_POINTERUPDATE,
                WM_QUIT, WM_RBUTTONDOWN, WM_SETFOCUS, WM_SHOWWINDOW, WM_SIZE, WNDCLASSW, WNDPROC,
                WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_POPUP,
            },
        },
    },
};

const SUBCLASS_ID: usize = 2;
const STROKE_EVENT: &str = "native-ink://stroke-complete";
const RAW_INPUT_CLASS: PCWSTR = w!("FolvenCanvasNativeInkRawInput");
const CATCHER_CLASS: PCWSTR = w!("FolvenCanvasNativeInkInputCatcher");
const OVERLAY_CLASS: PCWSTR = w!("FolvenCanvasNativeInkOverlay");
const NON_TIP_PEN_FLAGS: u32 = PEN_FLAG_BARREL | PEN_FLAG_ERASER | PEN_FLAG_INVERTED;
const PEN_PROMOTED_MOUSE: usize = 0xFF515700;
const MAX_SURFACE_PIXELS: usize = 7680 * 4320;

thread_local! {
    static LIFECYCLE: RefCell<Option<Lifecycle>> = const { RefCell::new(None) };
    static RENDERER: RefCell<Option<Renderer>> = const { RefCell::new(None) };
    static DARK_PAPER: Cell<bool> = const { Cell::new(false) };
}

pub(super) struct Runtime {
    owner: usize,
    transport: Arc<Transport>,
    worker: JoinHandle<()>,
}

impl Runtime {
    // The Tauri window thread owns the lifecycle subclass registrations.
    pub(super) fn start(window: &WebviewWindow, config: OverlayConfig) -> Result<Self, String> {
        let owner = window.hwnd().map_err(|error| error.to_string())?;
        let (sender, receiver) = mpsc::channel();
        let transport = Arc::new(Transport {
            sender,
            wake: WakeEvent::new()?,
            eligible: AtomicBool::new(false),
            status: Mutex::new(OverlayStatus {
                supported: true,
                enabled: true,
                ..OverlayStatus::default()
            }),
        });
        if !unsafe { SetWindowSubclass(owner, Some(subclass_proc), SUBCLASS_ID, 0) }.as_bool() {
            return Err("Could not subclass the native ink owner window".into());
        }
        LIFECYCLE.with_borrow_mut(|state| {
            *state = Some(Lifecycle {
                owner,
                webview: None,
                transport: Arc::clone(&transport),
            });
        });

        let owner = owner.0 as usize;
        let worker_transport = Arc::clone(&transport);
        let event_target = window.clone();
        let (ready, started) = mpsc::sync_channel(1);
        let spawned = thread::Builder::new()
            .name("folven-native-ink".into())
            .spawn(move || {
                render_loop(
                    owner,
                    config,
                    event_target,
                    worker_transport,
                    &receiver,
                    ready,
                )
            });
        let worker = match spawned {
            Ok(worker) => worker,
            Err(error) => {
                detach_lifecycle(hwnd(owner));
                return Err(format!("Could not start native ink renderer: {error}"));
            }
        };
        let runtime = Self {
            owner,
            transport,
            worker,
        };
        let result = started
            .recv()
            .map_err(|_| "Native ink input failed to initialize".to_owned())
            .and_then(|result| result)
            .and_then(|()| runtime.attach_webview(window));
        if let Err(error) = result {
            runtime.shutdown();
            return Err(error);
        }
        Ok(runtime)
    }

    fn attach_webview(&self, window: &WebviewWindow) -> Result<(), String> {
        let transport = Arc::clone(&self.transport);
        window
            .with_webview(move |webview| {
                // The controller parent defines the origin of the primary CSS client area.
                let mut parent = HWND::default();
                let result = unsafe { webview.controller().ParentWindow(&mut parent) };
                LIFECYCLE.with_borrow_mut(|state| {
                    let Some(lifecycle) = state
                        .as_mut()
                        .filter(|lifecycle| Arc::ptr_eq(&lifecycle.transport, &transport))
                    else {
                        return;
                    };
                    if result.is_ok() && unsafe { IsChild(lifecycle.owner, parent) }.as_bool() {
                        if !unsafe {
                            SetWindowSubclass(parent, Some(subclass_proc), SUBCLASS_ID, 0)
                        }
                        .as_bool()
                        {
                            return;
                        }
                        lifecycle.webview = Some(parent);
                        let _ = transport.send(RenderMessage::OriginChanged(parent.0 as usize));
                        lifecycle.set_eligible(true);
                    }
                });
            })
            .map_err(|error| error.to_string())
    }

    pub(super) fn configure(
        &mut self,
        _window: &WebviewWindow,
        config: OverlayConfig,
    ) -> Result<OverlayStatus, String> {
        LIFECYCLE.with_borrow(|state| {
            let Some(lifecycle) = state.as_ref() else {
                return Err("Native ink input has been detached".into());
            };
            lifecycle.set_eligible(can_capture_ink(&config) && owner_visible(lifecycle.owner));
            self.transport
                .send(RenderMessage::Configure(Box::new(config)))?;
            Ok(self.status())
        })
    }

    pub(super) fn ack(&self, stroke_id: String) -> Result<(), String> {
        self.transport.send(RenderMessage::Ack(stroke_id))
    }

    pub(super) fn cancel(&self) -> Result<(), String> {
        self.transport.send(RenderMessage::Cancel)
    }

    pub(super) fn status(&self) -> OverlayStatus {
        self.transport.status().clone()
    }

    pub(super) fn shutdown(self) {
        self.transport.eligible.store(false, Ordering::Release);
        detach_lifecycle(hwnd(self.owner));
        let _ = self.transport.send(RenderMessage::Shutdown);
        let handle = HANDLE(self.worker.as_raw_handle());
        let mut message = MSG::default();
        loop {
            // Popup teardown can send synchronous messages to the owner. Leave posted work queued.
            let signaled = unsafe {
                MsgWaitForMultipleObjectsEx(
                    Some(&[handle]),
                    INFINITE,
                    QS_SENDMESSAGE,
                    MWMO_INPUTAVAILABLE,
                )
            };
            if signaled == WAIT_OBJECT_0 {
                let _ = self.worker.join();
                break;
            }
            if signaled == WAIT_FAILED {
                break;
            }
            let _ = unsafe { PeekMessageW(&mut message, None, 0, 0, PM_QS_SENDMESSAGE) };
        }
    }
}

fn hwnd(raw: usize) -> HWND {
    HWND(raw as *mut c_void)
}

struct WakeEvent(HANDLE);

// Transport keeps the event alive across signaling and waiting on separate threads.
unsafe impl Send for WakeEvent {}
unsafe impl Sync for WakeEvent {}

impl WakeEvent {
    fn new() -> Result<Self, String> {
        unsafe { CreateEventW(None, false, false, PCWSTR::null()) }
            .map(Self)
            .map_err(|error| error.to_string())
    }
}

impl Drop for WakeEvent {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

struct Transport {
    sender: Sender<RenderMessage>,
    wake: WakeEvent,
    eligible: AtomicBool,
    status: Mutex<OverlayStatus>,
}

impl Transport {
    fn send(&self, message: RenderMessage) -> Result<(), String> {
        self.sender
            .send(message)
            .map_err(|_| "Native ink renderer has stopped".to_owned())?;
        let _ = unsafe { SetEvent(self.wake.0) };
        Ok(())
    }

    fn status(&self) -> MutexGuard<'_, OverlayStatus> {
        self.status.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

enum RenderMessage {
    Configure(Box<OverlayConfig>),
    OriginChanged(usize),
    PenProximity,
    Ack(String),
    Cancel,
    Shutdown,
}

struct Lifecycle {
    owner: HWND,
    webview: Option<HWND>,
    transport: Arc<Transport>,
}

impl Lifecycle {
    fn set_eligible(&self, eligible: bool) {
        self.transport
            .eligible
            .store(eligible && self.webview.is_some(), Ordering::Release);
    }

    fn cancel(&self) {
        let _ = self.transport.send(RenderMessage::Cancel);
    }

    fn suspend(&self) {
        self.set_eligible(false);
        self.cancel();
    }
}

#[derive(Clone, Copy)]
struct SampleKey {
    performance_count: u64,
    frame_id: u32,
    tick: u32,
}

impl From<&POINTER_INFO> for SampleKey {
    fn from(info: &POINTER_INFO) -> Self {
        Self {
            performance_count: info.PerformanceCount,
            frame_id: info.frameId,
            tick: info.dwTime,
        }
    }
}

impl SampleKey {
    fn is_after(self, previous: Self) -> bool {
        if self.performance_count != 0
            && previous.performance_count != 0
            && self.performance_count != previous.performance_count
        {
            return self.performance_count > previous.performance_count;
        }
        if self.tick != previous.tick {
            return (self.tick.wrapping_sub(previous.tick) as i32) > 0;
        }
        (self.frame_id.wrapping_sub(previous.frame_id) as i32) > 0
    }
}

fn pen_history(id: u32, latest: POINTER_PEN_INFO) -> Vec<POINTER_PEN_INFO> {
    let mut count = latest.pointerInfo.historyCount;
    if count > 1 {
        let mut samples = vec![POINTER_PEN_INFO::default(); count as usize];
        if unsafe { GetPointerPenInfoHistory(id, &mut count, Some(samples.as_mut_ptr())) }.is_ok()
            && count > 0
        {
            samples.truncate(count as usize);
            samples.reverse();
            return samples;
        }
    }
    vec![latest]
}

fn capture_points(
    id: u32,
    latest: POINTER_PEN_INFO,
    config: &OverlayConfig,
    origin: POINT,
    last_sample: &mut Option<SampleKey>,
) -> Vec<CapturedPenPoint> {
    let now = unsafe { GetTickCount64() };
    pen_history(id, latest)
        .into_iter()
        .filter_map(|info| {
            let flags = info.pointerInfo.pointerFlags;
            if info.penFlags & NON_TIP_PEN_FLAGS != 0
                || flags.contains(POINTER_FLAG_CANCELED)
                || (!flags.contains(POINTER_FLAG_INCONTACT) && !flags.contains(POINTER_FLAG_UP))
            {
                return None;
            }
            let key = SampleKey::from(&info.pointerInfo);
            if last_sample.is_some_and(|last| !key.is_after(last)) {
                return None;
            }
            *last_sample = Some(key);
            let (x, y) = client_css(&info.pointerInfo, origin, config.camera.dpr);
            Some(captured_point(&info, config, x, y, now))
        })
        .collect()
}

fn client_css(info: &POINTER_INFO, origin: POINT, dpr: f64) -> (f64, f64) {
    let point = info.ptPixelLocationRaw;
    (
        (f64::from(point.x) - f64::from(origin.x)) / dpr,
        (f64::from(point.y) - f64::from(origin.y)) / dpr,
    )
}

fn captured_point(
    info: &POINTER_PEN_INFO,
    config: &OverlayConfig,
    x: f64,
    y: f64,
    now: u64,
) -> CapturedPenPoint {
    let (x, y) = client_to_world(x, y, &config.viewport, &config.camera);
    // dwTime wraps at 32 bits. Project it onto the current 64-bit tick epoch.
    let age = (now as u32).wrapping_sub(info.pointerInfo.dwTime);
    CapturedPenPoint {
        x,
        y,
        pressure: if info.penMask & PEN_MASK_PRESSURE == 0 {
            0.5
        } else {
            f64::from(info.pressure.min(1024)) / 1024.0
        },
        tilt_x: if info.penMask & PEN_MASK_TILT_X == 0 {
            0.0
        } else {
            f64::from(info.tiltX)
        },
        tilt_y: if info.penMask & PEN_MASK_TILT_Y == 0 {
            0.0
        } else {
            f64::from(info.tiltY)
        },
        timestamp: now.saturating_sub(u64::from(age)) as f64,
    }
}

unsafe extern "system" fn subclass_proc(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    subclass: usize,
    _: usize,
) -> LRESULT {
    if message == WM_NCDESTROY {
        let _ = unsafe { RemoveWindowSubclass(window, Some(subclass_proc), subclass) };
    }
    LIFECYCLE.with(|state| {
        let Ok(mut state) = state.try_borrow_mut() else {
            return;
        };
        let Some(lifecycle) = state.as_mut() else {
            return;
        };
        if window == lifecycle.owner {
            match message {
                WM_KILLFOCUS => {
                    let next = hwnd(wparam.0);
                    if next != lifecycle.owner
                        && (next.0.is_null()
                            || !unsafe { IsChild(lifecycle.owner, next) }.as_bool())
                    {
                        lifecycle.suspend();
                    }
                }
                WM_ACTIVATE if (wparam.0 & 0xffff) as u32 == WA_INACTIVE => lifecycle.suspend(),
                WM_ACTIVATE | WM_SETFOCUS => lifecycle.set_eligible(true),
                WM_SHOWWINDOW if wparam.0 == 0 => lifecycle.suspend(),
                WM_SHOWWINDOW => lifecycle.set_eligible(true),
                WM_SIZE if wparam.0 as u32 == SIZE_MINIMIZED => lifecycle.suspend(),
                WM_SIZE => {
                    lifecycle.set_eligible(true);
                    lifecycle.cancel();
                }
                WM_DPICHANGED => lifecycle.suspend(),
                WM_MOVE => lifecycle.cancel(),
                WM_NCDESTROY => {
                    lifecycle.set_eligible(false);
                    let _ = lifecycle.transport.send(RenderMessage::Shutdown);
                }
                _ => {}
            }
        } else if lifecycle.webview == Some(window) {
            match message {
                WM_MOVE => lifecycle.cancel(),
                WM_NCDESTROY => {
                    lifecycle.webview = None;
                    lifecycle.suspend();
                }
                _ => {}
            }
        }
        if message == WM_PARENTNOTIFY && (wparam.0 & 0xffff) as u32 == WM_POINTERDOWN {
            let mut kind = PT_PEN;
            if unsafe { GetPointerType((wparam.0 >> 16) as u32 & 0xffff, &mut kind) }.is_ok()
                && kind == PT_PEN
            {
                let _ = lifecycle.transport.send(RenderMessage::PenProximity);
            }
        }
    });
    unsafe { DefSubclassProc(window, message, wparam, lparam) }
}

fn detach_lifecycle(owner: HWND) {
    let state = LIFECYCLE.with_borrow_mut(|state| {
        if state
            .as_ref()
            .is_some_and(|lifecycle| lifecycle.owner == owner)
        {
            state.take()
        } else {
            None
        }
    });
    if let Some(lifecycle) = state {
        if let Some(webview) = lifecycle.webview {
            let _ = unsafe { RemoveWindowSubclass(webview, Some(subclass_proc), SUBCLASS_ID) };
        }
        let _ = unsafe { RemoveWindowSubclass(owner, Some(subclass_proc), SUBCLASS_ID) };
    }
}

fn owner_visible(owner: HWND) -> bool {
    unsafe {
        IsWindow(Some(owner)).as_bool()
            && !IsIconic(owner).as_bool()
            && IsWindowVisible(owner).as_bool()
            && GetForegroundWindow() == owner
    }
}

fn physical_size(config: &OverlayConfig) -> Option<SIZE> {
    let size = SIZE {
        cx: (config.viewport.width * config.camera.dpr).round() as i32,
        cy: (config.viewport.height * config.camera.dpr).round() as i32,
    };
    if size.cx <= 0 || size.cy <= 0 {
        return None;
    }
    let pixels = (size.cx as usize).checked_mul(size.cy as usize)?;
    (pixels <= MAX_SURFACE_PIXELS).then_some(size)
}

fn screen_origin(webview: HWND, config: &OverlayConfig) -> Option<POINT> {
    let mut offset = POINT {
        x: (config.viewport.x * config.camera.dpr).round() as i32,
        y: (config.viewport.y * config.camera.dpr).round() as i32,
    };
    unsafe { ClientToScreen(webview, &mut offset) }
        .as_bool()
        .then_some(offset)
}

fn register_class(name: PCWSTR, proc: WNDPROC) -> Result<(), String> {
    let instance = unsafe { GetModuleHandleW(None) }.map_err(|error| error.to_string())?;
    let class = WNDCLASSW {
        lpfnWndProc: proc,
        hInstance: instance.into(),
        lpszClassName: name,
        ..Default::default()
    };
    if unsafe { RegisterClassW(&class) } != 0
        || unsafe { GetLastError() } == ERROR_CLASS_ALREADY_EXISTS
    {
        return Ok(());
    }
    Err(windows::core::Error::from_thread().to_string())
}

fn create_window(
    parent: HWND,
    class: PCWSTR,
    extended_style: windows::Win32::UI::WindowsAndMessaging::WINDOW_EX_STYLE,
) -> Result<HWND, String> {
    let instance = unsafe { GetModuleHandleW(None) }.map_err(|error| error.to_string())?;
    unsafe {
        CreateWindowExW(
            extended_style,
            class,
            w!(""),
            WS_POPUP,
            0,
            0,
            0,
            0,
            Some(parent),
            None,
            Some(instance.into()),
            None,
        )
    }
    .map_err(|error| error.to_string())
}

struct RawInputSink(HWND);

impl RawInputSink {
    fn new() -> Result<Self, String> {
        let window = create_window(HWND_MESSAGE, RAW_INPUT_CLASS, Default::default())?;
        if let Err(error) = register_pen_input(window, RIDEV_INPUTSINK) {
            let _ = unsafe { DestroyWindow(window) };
            return Err(error);
        }
        Ok(Self(window))
    }
}

impl Drop for RawInputSink {
    fn drop(&mut self) {
        let _ = register_pen_input(HWND::default(), RIDEV_REMOVE);
        let _ = unsafe { DestroyWindow(self.0) };
    }
}

fn register_pen_input(
    target: HWND,
    flags: windows::Win32::UI::Input::RAWINPUTDEVICE_FLAGS,
) -> Result<(), String> {
    let pen = RAWINPUTDEVICE {
        usUsagePage: 0x0d,
        usUsage: 0x02,
        dwFlags: flags,
        hwndTarget: target,
    };
    unsafe { RegisterRawInputDevices(&[pen], size_of::<RAWINPUTDEVICE>() as u32) }
        .map_err(|error| error.to_string())
}

unsafe extern "system" fn raw_input_proc(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_INPUT {
        let mut header = RAWINPUTHEADER::default();
        let header_size = size_of::<RAWINPUTHEADER>() as u32;
        let mut size = header_size;
        let copied = unsafe {
            GetRawInputData(
                HRAWINPUT(lparam.0 as *mut c_void),
                RID_HEADER,
                Some((&mut header as *mut RAWINPUTHEADER).cast()),
                &mut size,
                header_size,
            )
        };
        if copied == header_size && header.dwType == RIM_TYPEHID.0 {
            with_renderer(Renderer::pen_proximity);
        }
    }
    unsafe { DefWindowProcW(window, message, wparam, lparam) }
}

fn with_renderer<T>(callback: impl FnOnce(&mut Renderer) -> T) -> Option<T> {
    RENDERER.with(|state| state.try_borrow_mut().ok()?.as_mut().map(callback))
}

unsafe extern "system" fn catcher_proc(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_MOUSEACTIVATE => return LRESULT(MA_NOACTIVATE as isize),
        WM_POINTERACTIVATE => return LRESULT(PA_NOACTIVATE as isize),
        WM_ERASEBKGND => {
            let mut rect = RECT::default();
            let color = if DARK_PAPER.get() {
                COLORREF(0x12100f)
            } else {
                COLORREF(0xffffff)
            };
            if unsafe { GetClientRect(window, &mut rect) }.is_ok() {
                let brush = unsafe { CreateSolidBrush(color) };
                if !brush.0.is_null() {
                    unsafe {
                        FillRect(HDC(wparam.0 as *mut c_void), &rect, brush);
                        let _ = DeleteObject(brush.into());
                    }
                }
            }
            return LRESULT(1);
        }
        WM_POINTERDOWN
        | WM_POINTERENTER
        | WM_POINTERUPDATE
        | WM_POINTERUP
        | WM_POINTERLEAVE
        | WM_POINTERCAPTURECHANGED => {
            let id = (wparam.0 & 0xffff) as u32;
            if with_renderer(|renderer| renderer.pointer_message(message, id)).unwrap_or(false) {
                return LRESULT(0);
            }
        }
        WM_CANCELMODE => {
            with_renderer(Renderer::non_pen_input);
        }
        WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_MOUSEWHEEL
            if unsafe { GetMessageExtraInfo() }.0 as usize & 0xffffff00 != PEN_PROMOTED_MOUSE =>
        {
            with_renderer(Renderer::non_pen_input);
        }
        _ => {}
    }
    unsafe { DefWindowProcW(window, message, wparam, lparam) }
}

struct InputCatcher {
    hwnd: HWND,
    visible: bool,
    placement: Option<(POINT, SIZE)>,
    exclusions: Vec<PixelRect>,
}

impl InputCatcher {
    fn new(owner: HWND) -> Result<Self, String> {
        let hwnd = create_window(
            owner,
            CATCHER_CLASS,
            WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        )?;
        let catcher = Self {
            hwnd,
            visible: false,
            placement: None,
            exclusions: Vec::new(),
        };
        unsafe { SetLayeredWindowAttributes(hwnd, COLORREF(0), 1, LWA_ALPHA) }
            .map_err(|error| error.to_string())?;
        Ok(catcher)
    }

    fn place(
        &mut self,
        position: POINT,
        size: SIZE,
        exclusions: Vec<PixelRect>,
    ) -> Result<(), String> {
        if self.placement.is_none_or(|(_, old_size)| old_size != size)
            || self.exclusions != exclusions
        {
            set_catcher_region(self.hwnd, size, &exclusions)?;
            self.exclusions = exclusions;
        }
        if self.placement != Some((position, size)) {
            unsafe {
                SetWindowPos(
                    self.hwnd,
                    None,
                    position.x,
                    position.y,
                    size.cx,
                    size.cy,
                    SWP_NOACTIVATE | SWP_NOZORDER,
                )
            }
            .map_err(|error| error.to_string())?;
            self.placement = Some((position, size));
        }
        Ok(())
    }

    fn show(&mut self) {
        self.visible = true;
        let _ = unsafe { ShowWindow(self.hwnd, SW_SHOWNOACTIVATE) };
    }

    fn hide(&mut self) {
        if self.visible {
            self.visible = false;
            let _ = unsafe { ShowWindow(self.hwnd, SW_HIDE) };
        }
    }
}

impl Drop for InputCatcher {
    fn drop(&mut self) {
        self.hide();
        let _ = unsafe { DestroyWindow(self.hwnd) };
    }
}

fn set_catcher_region(window: HWND, size: SIZE, exclusions: &[PixelRect]) -> Result<(), String> {
    let region = unsafe { CreateRectRgn(0, 0, size.cx, size.cy) };
    if region.0.is_null() {
        return Err("Could not create the native ink catcher region".into());
    }
    for exclusion in exclusions {
        let hole = unsafe {
            CreateRectRgn(
                exclusion.left as i32,
                exclusion.top as i32,
                exclusion.right as i32,
                exclusion.bottom as i32,
            )
        };
        let combined = if hole.0.is_null() {
            RGN_ERROR
        } else {
            let result = unsafe { CombineRgn(Some(region), Some(region), Some(hole), RGN_DIFF) };
            let _ = unsafe { DeleteObject(hole.into()) };
            result
        };
        if combined == RGN_ERROR {
            let _ = unsafe { DeleteObject(region.into()) };
            return Err("Could not clip a native ink catcher exclusion".into());
        }
    }
    if unsafe { SetWindowRgn(window, Some(region), true) } == 0 {
        let _ = unsafe { DeleteObject(region.into()) };
        return Err("Could not apply the native ink catcher region".into());
    }
    // User32 owns the region after a successful SetWindowRgn.
    Ok(())
}

unsafe extern "system" fn overlay_proc(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_NCHITTEST {
        return LRESULT(HTTRANSPARENT as isize);
    }
    unsafe { DefWindowProcW(window, message, wparam, lparam) }
}

struct OverlayWindow(HWND);

impl OverlayWindow {
    fn new(owner: HWND) -> Result<Self, String> {
        create_window(
            owner,
            OVERLAY_CLASS,
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        )
        .map(Self)
    }

    fn raise(&self) -> Result<(), String> {
        unsafe {
            SetWindowPos(
                self.0,
                Some(HWND_TOP),
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
            )
        }
        .map_err(|error| error.to_string())
    }
}

impl Drop for OverlayWindow {
    fn drop(&mut self) {
        unsafe {
            let _ = ShowWindow(self.0, SW_HIDE);
            let _ = DestroyWindow(self.0);
        }
    }
}

struct PersistentSurface {
    size: SIZE,
    memory: HDC,
    bitmap: HBITMAP,
    prior: HGDIOBJ,
    bits: *mut u8,
}

impl PersistentSurface {
    fn new(size: SIZE) -> Result<Self, String> {
        let memory = unsafe { CreateCompatibleDC(None) };
        if memory.0.is_null() {
            return Err("Could not create the native ink device context".into());
        }
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: size.cx,
                biHeight: -size.cy,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = null_mut();
        let bitmap = match unsafe {
            CreateDIBSection(Some(memory), &info, DIB_RGB_COLORS, &mut bits, None, 0)
        } {
            Ok(bitmap) => bitmap,
            Err(error) => {
                let _ = unsafe { DeleteDC(memory) };
                return Err(error.to_string());
            }
        };
        let prior = unsafe { SelectObject(memory, bitmap.into()) };
        if prior.0.is_null() || bits.is_null() {
            unsafe {
                if !prior.0.is_null() {
                    let _ = SelectObject(memory, prior);
                }
                let _ = DeleteObject(bitmap.into());
                let _ = DeleteDC(memory);
            }
            return Err("Could not select the native ink DIB".into());
        }
        let bits = bits.cast::<u8>();
        // Initialize the full DIB before creating a Rust slice over it.
        unsafe { bits.write_bytes(0, size.cx as usize * size.cy as usize * 4) };
        Ok(Self {
            size,
            memory,
            bitmap,
            prior,
            bits,
        })
    }

    fn pixels(&mut self) -> &mut [u8] {
        // A 32-bit DIB contains tightly packed rows. Only this thread can write its storage.
        unsafe {
            std::slice::from_raw_parts_mut(
                self.bits,
                self.size.cx as usize * self.size.cy as usize * 4,
            )
        }
    }

    fn present(&self, window: HWND, position: POINT, dirty: Option<RECT>) -> Result<(), String> {
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            BlendFlags: 0,
            SourceConstantAlpha: 255,
            AlphaFormat: AC_SRC_ALPHA as u8,
        };
        let source = POINT::default();
        let update = UPDATELAYEREDWINDOWINFO {
            cbSize: size_of::<UPDATELAYEREDWINDOWINFO>() as u32,
            pptDst: &position,
            hdcSrc: self.memory,
            psize: &self.size,
            pptSrc: &source,
            pblend: &blend,
            dwFlags: UPDATE_LAYERED_WINDOW_FLAGS(
                ULW_ALPHA.0
                    | if dirty.is_some() {
                        ULW_EX_NORESIZE.0
                    } else {
                        0
                    },
            ),
            prcDirty: dirty.as_ref().map_or(std::ptr::null(), |rect| rect),
            ..Default::default()
        };
        if unsafe { UpdateLayeredWindowIndirect(window, &update) }.as_bool() {
            return Ok(());
        }
        if dirty.is_some() {
            return self.present(window, position, None);
        }
        Err(windows::core::Error::from_thread().to_string())
    }
}

impl Drop for PersistentSurface {
    fn drop(&mut self) {
        unsafe {
            let _ = SelectObject(self.memory, self.prior);
            let _ = DeleteObject(self.bitmap.into());
            let _ = DeleteDC(self.memory);
        }
    }
}

struct CapturedPointer {
    id: u32,
    last_sample: Option<SampleKey>,
}

struct Renderer {
    owner: HWND,
    webview: Option<HWND>,
    transport: Arc<Transport>,
    event_target: WebviewWindow,
    clock: Instant,
    engine: OverlayEngine,
    configured_eligible: bool,
    arming: CatcherArming,
    catcher: Option<InputCatcher>,
    pointer: Option<CapturedPointer>,
    window: Option<OverlayWindow>,
    surface: Option<PersistentSurface>,
    position: Option<POINT>,
}

impl Renderer {
    fn now_ms(&self) -> u64 {
        self.clock.elapsed().as_millis() as u64
    }

    fn configure(&mut self, config: OverlayConfig) {
        let viewport_changed = self.engine.config().is_some_and(|previous| {
            previous.viewport != config.viewport || previous.camera.dpr != config.camera.dpr
        });
        if DARK_PAPER.replace(config.dark_paper) != config.dark_paper {
            if let Some(catcher) = self.catcher.as_ref() {
                let _ = unsafe { InvalidateRect(Some(catcher.hwnd), None, true) };
            }
        }
        self.configured_eligible = can_capture_ink(&config) && physical_size(&config).is_some();
        self.engine.configure(config);
        if self.pointer.is_some() && !self.engine.status().active {
            self.pointer = None;
            self.disarm();
        }
        if viewport_changed {
            self.disarm();
        }
        if !self.capture_allowed() || (self.arming.is_armed() && self.update_catcher().is_err()) {
            self.cancel();
        } else {
            self.redraw_and_publish();
        }
    }

    fn capture_allowed(&self) -> bool {
        self.configured_eligible
            && self.webview.is_some()
            && self.transport.eligible.load(Ordering::Acquire)
            && owner_visible(self.owner)
    }

    fn pen_proximity(&mut self) {
        let allowed = self.capture_allowed();
        self.arming.set_can_capture_ink(allowed);
        if !allowed {
            if self.catcher_visible() || self.engine.has_ink() {
                self.cancel();
            }
            return;
        }
        self.arming.on_pen_proximity(Instant::now());
        if self.arming.is_armed() && !self.catcher_visible() && self.update_catcher().is_err() {
            self.cancel();
        }
    }

    fn update_catcher(&mut self) -> Result<(), String> {
        let config = self
            .engine
            .config()
            .expect("armed catcher has a configuration");
        let (Some(size), Some(position)) = (
            physical_size(config),
            self.webview
                .and_then(|webview| screen_origin(webview, config)),
        ) else {
            return Err("Native ink catcher viewport is unavailable".into());
        };
        let exclusions = compute_physical_exclusion_rects(
            config.viewport,
            &config.exclusion_rects,
            config.camera.dpr,
            (size.cx as usize, size.cy as usize),
        );
        if self.catcher.is_none() {
            self.catcher = Some(InputCatcher::new(self.owner)?);
        }
        let catcher = self.catcher.as_mut().expect("catcher was created");
        catcher.place(position, size, exclusions)?;
        if !catcher.visible {
            catcher.show();
            if let Some(overlay) = self.window.as_ref() {
                overlay.raise()?;
            }
        }
        Ok(())
    }

    fn catcher_visible(&self) -> bool {
        self.catcher.as_ref().is_some_and(|catcher| catcher.visible)
    }

    fn disarm(&mut self) {
        self.arming.on_non_pen_input();
        if let Some(catcher) = self.catcher.as_mut() {
            catcher.hide();
        }
    }

    fn non_pen_input(&mut self) {
        self.disarm();
        self.finish_stroke(Vec::new());
    }

    fn cancel(&mut self) {
        self.disarm();
        self.pointer = None;
        self.engine.cancel();
        self.close_overlay();
        self.publish_status();
    }

    fn pointer_message(&mut self, message: u32, id: u32) -> bool {
        let is_active = self
            .pointer
            .as_ref()
            .is_some_and(|pointer| pointer.id == id);
        if message == WM_POINTERCAPTURECHANGED {
            if is_active {
                self.finish_stroke(Vec::new());
            }
            return is_active;
        }
        if message == WM_POINTERLEAVE {
            // A leave queued by hiding the catcher must preserve non-tip suppression.
            if self.pointer.is_none() && self.catcher_visible() {
                self.arming.on_pen_leave();
                self.disarm();
            }
            return is_active;
        }
        if !self.catcher_visible() {
            return false;
        }
        if !self.capture_allowed() {
            self.cancel();
            return false;
        }

        let mut kind = PT_PEN;
        if unsafe { GetPointerType(id, &mut kind) }.is_err() || kind != PT_PEN {
            if message == WM_POINTERDOWN {
                self.non_pen_input();
            } else if is_active && message == WM_POINTERUP {
                self.finish_stroke(Vec::new());
            }
            return false;
        }
        let mut latest = POINTER_PEN_INFO::default();
        if unsafe { GetPointerPenInfo(id, &mut latest) }.is_err() {
            if message == WM_POINTERDOWN {
                self.non_pen_input();
            } else if is_active && message == WM_POINTERUP {
                self.finish_stroke(Vec::new());
            }
            return false;
        }
        if latest.penFlags & NON_TIP_PEN_FLAGS != 0 {
            self.arming.on_non_tip_pen_flag(Instant::now());
            self.disarm();
            self.finish_stroke(Vec::new());
            return true;
        }
        let flags = latest.pointerInfo.pointerFlags;
        if flags.contains(POINTER_FLAG_CANCELED) {
            if is_active {
                self.finish_stroke(Vec::new());
            }
            return is_active;
        }
        match message {
            WM_POINTERDOWN if self.pointer.is_none() => {
                if !flags.contains(POINTER_FLAG_PRIMARY | POINTER_FLAG_INCONTACT)
                    || !self.begin_stroke(id, latest)
                {
                    self.disarm();
                    return false;
                }
                true
            }
            WM_POINTERUP if is_active => {
                let points = self.points(id, latest);
                self.arming.on_pen_proximity(Instant::now());
                self.finish_stroke(points);
                true
            }
            WM_POINTERUPDATE if is_active && flags.contains(POINTER_FLAG_INCONTACT) => {
                let points = self.points(id, latest);
                self.arming.on_pen_proximity(Instant::now());
                if !points.is_empty() {
                    self.engine.append_points(id, points);
                    self.redraw_and_publish();
                }
                true
            }
            // Pointer hover is also useful with virtual pens that provide no HID reports.
            WM_POINTERENTER | WM_POINTERUPDATE if self.pointer.is_none() => {
                self.arming.on_pen_proximity(Instant::now());
                true
            }
            _ => is_active,
        }
    }

    fn begin_stroke(&mut self, id: u32, latest: POINTER_PEN_INFO) -> bool {
        let Some(config) = self.engine.config() else {
            return false;
        };
        let Some(origin) = self.client_origin() else {
            return false;
        };
        let (x, y) = client_css(&latest.pointerInfo, origin, config.camera.dpr);
        if !is_point_in_active_viewport(x, y, &config.viewport, &config.exclusion_rects) {
            return false;
        }
        let mut pointer = CapturedPointer {
            id,
            last_sample: None,
        };
        let mut points =
            capture_points(id, latest, config, origin, &mut pointer.last_sample).into_iter();
        let Some(first) = points.next() else {
            return false;
        };
        if !self.engine.begin_stroke(id, first, self.now_ms()) {
            return false;
        }
        self.engine.append_points(id, points.collect());
        self.pointer = Some(pointer);
        self.arming.on_pen_proximity(Instant::now());
        self.redraw_and_publish();
        self.pointer.is_some()
    }

    fn client_origin(&self) -> Option<POINT> {
        let mut origin = POINT::default();
        unsafe { ClientToScreen(self.webview?, &mut origin) }
            .as_bool()
            .then_some(origin)
    }

    fn points(&mut self, id: u32, latest: POINTER_PEN_INFO) -> Vec<CapturedPenPoint> {
        let Some(origin) = self.client_origin() else {
            return Vec::new();
        };
        let Some(config) = self.engine.config() else {
            return Vec::new();
        };
        let Some(pointer) = self.pointer.as_mut() else {
            return Vec::new();
        };
        capture_points(id, latest, config, origin, &mut pointer.last_sample)
    }

    fn finish_stroke(&mut self, points: Vec<CapturedPenPoint>) {
        if let Some(pointer) = self.pointer.take() {
            let payload = self
                .engine
                .finish_stroke(pointer.id, points, false, self.now_ms());
            self.redraw_and_publish();
            if let Some(payload) = payload {
                let _ = self.event_target.emit(STROKE_EVENT, payload);
            }
        }
    }

    fn close_overlay(&mut self) {
        self.window = None;
        self.surface = None;
        self.position = None;
    }

    fn redraw_and_publish(&mut self) {
        if self.redraw().is_err() {
            self.cancel();
        } else {
            self.publish_status();
        }
    }

    fn publish_status(&self) {
        let mut status = self.engine.status();
        status.visible = self.window.is_some();
        *self.transport.status() = status;
    }

    fn redraw(&mut self) -> Result<(), String> {
        if !self.engine.has_ink() || !owner_visible(self.owner) {
            self.close_overlay();
            return Ok(());
        }
        let Some(config) = self.engine.config() else {
            return Ok(());
        };
        let (Some(size), Some(position)) = (
            physical_size(config),
            self.webview
                .and_then(|webview| screen_origin(webview, config)),
        ) else {
            return Err("Native ink overlay viewport is unavailable".into());
        };
        let size_changed = self
            .surface
            .as_ref()
            .is_none_or(|surface| surface.size != size);
        if size_changed {
            self.surface = Some(PersistentSurface::new(size)?);
            self.engine.invalidate_surface();
        }
        let surface = self.surface.as_mut().expect("ink surface was allocated");
        let dirty = self
            .engine
            .render_dirty(surface.pixels(), size.cx as usize, size.cy as usize)
            .map(|(left, top, right, bottom)| RECT {
                left: left as i32,
                top: top as i32,
                right: right as i32,
                bottom: bottom as i32,
            });
        if let Some(window) = self.window.as_ref() {
            if size_changed || self.position != Some(position) {
                surface.present(window.0, position, None)?;
            } else if dirty.is_some() {
                surface.present(window.0, position, dirty)?;
            }
        } else {
            let window = OverlayWindow::new(self.owner)?;
            surface.present(window.0, position, None)?;
            let _ = unsafe { ShowWindow(window.0, SW_SHOWNOACTIVATE) };
            window.raise()?;
            self.window = Some(window);
        }
        self.position = Some(position);
        Ok(())
    }

    fn process(&mut self, message: RenderMessage) {
        match message {
            RenderMessage::Configure(config) => self.configure(*config),
            RenderMessage::OriginChanged(origin) => {
                self.webview = Some(hwnd(origin));
                self.cancel();
            }
            RenderMessage::PenProximity => self.pen_proximity(),
            RenderMessage::Ack(id) => {
                self.engine.ack_stroke(&id);
                self.redraw_and_publish();
            }
            RenderMessage::Cancel => self.cancel(),
            RenderMessage::Shutdown => unreachable!("handled by the message pump"),
        }
    }

    fn expire_deadlines(&mut self) {
        if self.arming.is_armed() {
            self.arming
                .on_proximity_timeout(Instant::now(), self.pointer.is_some());
            if !self.arming.is_armed() {
                self.disarm();
            }
        }
        if self.engine.expire_stale_acks(self.now_ms()) {
            self.redraw_and_publish();
        }
    }

    fn wait_timeout(&self) -> u32 {
        let catcher = self.arming.deadline().map(|deadline| {
            deadline
                .saturating_duration_since(Instant::now())
                .as_micros()
                .div_ceil(1000) as u32
        });
        let ack = self
            .engine
            .next_ack_deadline_ms()
            .map(|deadline| deadline.saturating_sub(self.now_ms()) as u32);
        catcher.into_iter().chain(ack).min().unwrap_or(INFINITE)
    }
}

fn render_loop(
    owner: usize,
    config: OverlayConfig,
    event_target: WebviewWindow,
    transport: Arc<Transport>,
    receiver: &Receiver<RenderMessage>,
    ready: SyncSender<Result<(), String>>,
) {
    let _dpi = DpiAwarenessGuard::per_monitor_v2();
    let _ = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL) };
    // The owner waits for initialization, so only create the message-only window here.
    // The owned popups are created on demand once the owner can service User32 messages.
    let sink = register_class(RAW_INPUT_CLASS, Some(raw_input_proc))
        .and_then(|()| register_class(CATCHER_CLASS, Some(catcher_proc)))
        .and_then(|()| register_class(OVERLAY_CLASS, Some(overlay_proc)))
        .and_then(|()| RawInputSink::new());
    let _sink = match sink {
        Ok(sink) => sink,
        Err(error) => {
            let _ = ready.send(Err(error));
            return;
        }
    };
    let mut renderer = Renderer {
        owner: hwnd(owner),
        webview: None,
        transport: Arc::clone(&transport),
        event_target,
        clock: Instant::now(),
        engine: OverlayEngine::default(),
        configured_eligible: false,
        arming: CatcherArming::default(),
        catcher: None,
        pointer: None,
        window: None,
        surface: None,
        position: None,
    };
    renderer.configure(config);
    RENDERER.with_borrow_mut(|state| *state = Some(renderer));
    if ready.send(Ok(())).is_ok() {
        pump_messages(receiver, &transport);
    }
    transport.eligible.store(false, Ordering::Release);
    drop(RENDERER.with_borrow_mut(Option::take));
    *transport.status() = OverlayStatus::default();
}

fn pump_messages(receiver: &Receiver<RenderMessage>, transport: &Transport) {
    let mut msg = MSG::default();
    loop {
        match receiver.try_recv() {
            Ok(RenderMessage::Shutdown) | Err(TryRecvError::Disconnected) => break,
            Ok(message) => {
                with_renderer(|renderer| renderer.process(message));
                continue;
            }
            Err(TryRecvError::Empty) => {}
        }
        with_renderer(Renderer::expire_deadlines);
        if unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE) }.as_bool() {
            if msg.message == WM_QUIT {
                break;
            }
            unsafe {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            continue;
        }
        let timeout = with_renderer(|renderer| renderer.wait_timeout()).unwrap_or(INFINITE);
        let result = unsafe {
            MsgWaitForMultipleObjectsEx(
                Some(&[transport.wake.0]),
                timeout,
                QS_ALLINPUT,
                MWMO_INPUTAVAILABLE,
            )
        };
        if result == WAIT_FAILED {
            break;
        }
    }
}
