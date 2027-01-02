#[cfg(windows)]
use crate::web_pane::{
    begin_web_pane_drag_hover, clear_web_pane_drag_hover, update_web_pane_drag_hover,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
#[cfg(windows)]
use std::sync::atomic::AtomicI32;
#[cfg(windows)]
use std::sync::atomic::AtomicU32;
use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex, OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
#[cfg(windows)]
use tauri::{Emitter, Manager};
#[cfg(windows)]
use windows::Win32::UI::HiDpi::{
    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};

const MAX_PNG_BYTES: usize = 25 * 1024 * 1024;
const MAX_PNG_PIXELS: u64 = 32_000_000;
const STALE_FILE_TTL: Duration = Duration::from_secs(60 * 60);
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
static FILE_COUNTER: AtomicU64 = AtomicU64::new(0);
static DRAG_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
#[cfg(windows)]
static FORCE_CANCEL: AtomicBool = AtomicBool::new(false);
#[cfg(windows)]
static MOUSE_DRAG_REQUESTS: Mutex<MouseDragRequests> = Mutex::new(MouseDragRequests {
    active: None,
    cancelled: VecDeque::new(),
});
#[cfg(windows)]
struct MouseDragRequests {
    active: Option<String>,
    cancelled: VecDeque<String>,
}
#[cfg(windows)]
static ACTIVE_DRAG_TID: AtomicU32 = AtomicU32::new(0);
#[cfg(windows)]
static ACTIVE_PREVIEW_HWND: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static STAGED: OnceLock<Mutex<VecDeque<StagedFile>>> = OnceLock::new();
#[cfg(windows)]
static POINTER_TARGET_X: AtomicI32 = AtomicI32::new(0);
#[cfg(windows)]
static POINTER_TARGET_Y: AtomicI32 = AtomicI32::new(0);
#[cfg(windows)]
static POINTER_PREVIEW: OnceLock<Mutex<Option<PointerPreviewSession>>> = OnceLock::new();
#[cfg(windows)]
static POINTER_RELEASE: Mutex<Option<(String, String, u64)>> = Mutex::new(None);
#[cfg(windows)]
static POINTER_RELEASE_GENERATION: AtomicU64 = AtomicU64::new(0);
#[cfg(windows)]
static CLIPBOARD_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

#[cfg(windows)]
struct PointerPreviewSession {
    preview: PreviewWindowGuard,
    window: tauri::Window,
    staged_id: Option<String>,
    hover_generation: u64,
    hover_filename: String,
}

struct StagedFile {
    id: String,
    path: PathBuf,
    png_bytes: Vec<u8>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedNativeDrag {
    pub staged_id: String,
    pub path: String,
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartNativeDragRequest {
    pub staged_id: Option<String>,
    pub png_base64: Option<String>,
    pub pointer_type: Option<String>,
    pub origin_screen_x: Option<f64>,
    pub origin_screen_y: Option<f64>,
    #[cfg_attr(not(windows), allow(dead_code))]
    pub origin_client_x: Option<f64>,
    #[cfg_attr(not(windows), allow(dead_code))]
    pub origin_client_y: Option<f64>,
    pub viewport_width: Option<f64>,
    pub viewport_height: Option<f64>,
    pub preview_width: Option<f64>,
    pub preview_height: Option<f64>,
    pub dpr: Option<f64>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeginPointerDragPreviewRequest {
    pub staged_id: Option<String>,
    pub png_base64: Option<String>,
    pub client_x: f64,
    pub client_y: f64,
    pub origin_client_x: Option<f64>,
    pub origin_client_y: Option<f64>,
    pub viewport_width: Option<f64>,
    pub viewport_height: Option<f64>,
    pub preview_width: Option<f64>,
    pub preview_height: Option<f64>,
    pub dpr: Option<f64>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDragResult {
    pub status: &'static str,
    pub path: Option<String>,
    pub drop_effect: u32,
    pub staged_id: Option<String>,
    pub over_web_pane: bool,
    #[serde(flatten)]
    pub point: Option<DropScreenPoint>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DropScreenPoint {
    screen_x: i32,
    screen_y: i32,
}

#[cfg(windows)]
impl From<windows::Win32::Foundation::POINT> for DropScreenPoint {
    fn from(point: windows::Win32::Foundation::POINT) -> Self {
        Self {
            screen_x: point.x,
            screen_y: point.y,
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn client_origin_to_physical_offset(client_x: f64, client_y: f64, dpr: f64) -> (i32, i32) {
    let dpr = dpr.clamp(0.5, 4.0);
    let client_x = if client_x.is_finite() { client_x } else { 0.0 };
    let client_y = if client_y.is_finite() { client_y } else { 0.0 };
    (
        (client_x * dpr).round() as i32,
        (client_y * dpr).round() as i32,
    )
}

#[cfg_attr(not(windows), allow(dead_code))]
fn client_origin_to_physical_offset_for_viewport(
    client_x: f64,
    client_y: f64,
    dpr: f64,
    viewport_size: Option<(f64, f64)>,
    physical_client_size: Option<(f64, f64)>,
) -> (i32, i32) {
    let client_x = if client_x.is_finite() { client_x } else { 0.0 };
    let client_y = if client_y.is_finite() { client_y } else { 0.0 };
    if let Some(((vw, vh), (pw, ph))) = viewport_size.zip(physical_client_size) {
        if [vw, vh, pw, ph]
            .into_iter()
            .all(|n| n.is_finite() && n > 0.0)
        {
            return (
                (client_x * (pw / vw)).round() as i32,
                (client_y * (ph / vh)).round() as i32,
            );
        }
    }
    client_origin_to_physical_offset(client_x, client_y, dpr)
}

#[cfg(windows)]
pub(crate) struct DpiAwarenessGuard {
    previous: DPI_AWARENESS_CONTEXT,
}

#[cfg(windows)]
impl DpiAwarenessGuard {
    pub(crate) fn per_monitor_v2() -> Self {
        Self {
            previous: unsafe {
                SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
            },
        }
    }
}

#[cfg(windows)]
impl Drop for DpiAwarenessGuard {
    fn drop(&mut self) {
        if !self.previous.0.is_null() {
            unsafe { SetThreadDpiAwarenessContext(self.previous) };
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn clamp_snap_origin(
    origin: Option<(f64, f64)>,
    initial_cursor: (i32, i32),
    dpr: f64,
) -> Option<(f64, f64)> {
    let (ox, oy) = origin?;
    if !ox.is_finite() || !oy.is_finite() || !dpr.is_finite() || dpr <= 0.0 {
        return None;
    }
    let (cx, cy) = (f64::from(initial_cursor.0), f64::from(initial_cursor.1));
    let (dx, dy) = (ox - cx, oy - cy);
    let distance = dx.hypot(dy);
    if distance > 520.0 * dpr {
        return None;
    }
    let max_lift_distance = 180.0 * dpr;
    if distance > max_lift_distance {
        let scale = max_lift_distance / distance;
        return Some((cx + dx * scale, cy + dy * scale));
    }
    origin
}

#[cfg_attr(not(windows), allow(dead_code))]
fn compute_preview_center(
    origin: Option<(f64, f64)>,
    cursor: (i32, i32),
    elapsed_secs: f64,
    _dpr: f64,
) -> (i32, i32) {
    const SNAP_SECONDS: f64 = 0.12;
    let Some((ox, oy)) = origin else {
        return cursor;
    };
    if !ox.is_finite()
        || !oy.is_finite()
        || !elapsed_secs.is_finite()
        || elapsed_secs >= SNAP_SECONDS
    {
        return cursor;
    }
    let t = (elapsed_secs / SNAP_SECONDS).clamp(0.0, 1.0);
    let eased = 1.0 - (1.0 - t).powi(3);
    let interpolate = |from: f64, to: i32| {
        let to = f64::from(to);
        (from + (to - from) * eased)
            .round()
            .clamp(from.min(to).ceil(), from.max(to).floor()) as i32
    };
    (interpolate(ox, cursor.0), interpolate(oy, cursor.1))
}

pub fn decode_and_validate_png(png_base64: &str) -> Result<Vec<u8>, String> {
    let encoded = png_base64
        .strip_prefix("data:image/png;base64,")
        .unwrap_or(png_base64);
    if encoded.is_empty() {
        return Err("PNG payload is empty".to_owned());
    }
    if encoded.len() > MAX_PNG_BYTES.div_ceil(3) * 4 {
        return Err("PNG payload exceeds the 25 MiB limit".to_owned());
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|error| format!("Invalid PNG base64: {error}"))?;
    if bytes.is_empty() || bytes.len() > MAX_PNG_BYTES {
        return Err("PNG payload is empty or exceeds the 25 MiB limit".to_owned());
    }
    if !bytes.starts_with(&PNG_SIGNATURE) {
        return Err("Payload does not have a PNG signature".to_owned());
    }
    decode_png_rgba(&bytes)?;
    Ok(bytes)
}

pub fn prune_stale_drag_files(dir: &Path, max_age: Duration, now: SystemTime) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .path()
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
                && entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|modified| now.duration_since(modified).ok())
                    .is_some_and(|age| age > max_age)
        })
        .filter(|entry| fs::remove_file(entry.path()).is_ok())
        .count()
}

pub fn write_temp_drag_png(dir: &Path, png_bytes: &[u8]) -> Result<PathBuf, String> {
    fs::create_dir_all(dir)
        .map_err(|error| format!("Could not create drag temp directory: {error}"))?;
    prune_stale_drag_files(dir, STALE_FILE_TTL, SystemTime::now());
    let elapsed_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let path = dir.join(format!(
        "folven-selection-{elapsed_ms}-{}.png",
        FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    fs::write(&path, png_bytes).map_err(|error| format!("Could not write drag PNG: {error}"))?;
    path.canonicalize()
        .map_err(|error| format!("Could not resolve drag PNG path: {error}"))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn normalize_shell_path_str(raw: &str) -> String {
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_owned()
    } else {
        raw.to_owned()
    }
}

fn cache() -> &'static Mutex<VecDeque<StagedFile>> {
    STAGED.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn evict_staged_files(entries: &mut VecDeque<StagedFile>) {
    while entries.len() > 4 {
        if let Some(evicted) = entries.pop_front() {
            let _ = std::fs::remove_file(evicted.path);
        }
    }
}

pub(crate) fn get_staged_file(staged_id: &str) -> Option<(PathBuf, Vec<u8>)> {
    cache()
        .lock()
        .ok()?
        .iter()
        .find(|entry| entry.id == staged_id)
        .map(|entry| (entry.path.clone(), entry.png_bytes.clone()))
}

fn stage_bytes(bytes: Vec<u8>) -> Result<StagedNativeDrag, String> {
    let dir = std::env::temp_dir().join("folven-canvas-drag");
    let path = write_temp_drag_png(&dir, &bytes)?;
    let id = format!(
        "{}-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let mut entries = cache()
        .lock()
        .map_err(|_| "Staged drag cache is unavailable".to_owned())?;
    entries.push_back(StagedFile {
        id: id.clone(),
        path: path.clone(),
        png_bytes: bytes,
    });
    evict_staged_files(&mut entries);
    Ok(StagedNativeDrag {
        staged_id: id,
        path: path.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
pub async fn stage_native_selection_drag(png_base64: String) -> Result<StagedNativeDrag, String> {
    tauri::async_runtime::spawn_blocking(move || stage_bytes(decode_and_validate_png(&png_base64)?))
        .await
        .map_err(|error| format!("Staging task failed: {error}"))?
}

#[tauri::command]
pub fn begin_pointer_drag_preview(
    window: tauri::Window,
    request: BeginPointerDragPreviewRequest,
) -> Result<(), String> {
    if !valid_drag_client_point(request.client_x, request.client_y) {
        return Err("Invalid pointer preview origin".to_owned());
    }
    if [
        request.origin_client_x,
        request.origin_client_y,
        request.viewport_width,
        request.viewport_height,
        request.preview_width,
        request.preview_height,
        request.dpr,
    ]
    .into_iter()
    .flatten()
    .any(|value| !value.is_finite())
    {
        return Err("Pointer preview values must be finite".to_owned());
    }
    #[cfg(windows)]
    {
        let hwnd = window
            .hwnd()
            .map_err(|error| format!("Could not get main window handle: {error}"))?;
        if !drag_window_is_foreground(hwnd) || DRAG_IN_PROGRESS.load(Ordering::Acquire) {
            return Err("Pointer preview requires its foreground canvas".to_owned());
        }
        end_pointer_drag_preview_internal(None);
        let (path, png_bytes) = if let Some(staged_id) = request.staged_id.as_deref() {
            get_staged_file(staged_id).ok_or_else(|| "Staged drag PNG was not found".to_owned())?
        } else if let Some(png_base64) = request.png_base64.as_deref() {
            let png_bytes = decode_and_validate_png(png_base64)?;
            let path =
                write_temp_drag_png(&std::env::temp_dir().join("folven-canvas-drag"), &png_bytes)?;
            (path, png_bytes)
        } else {
            return Err("A stagedId or pngBase64 is required".to_owned());
        };
        let _dpi = DpiAwarenessGuard::per_monitor_v2();
        let screen_point = client_point_to_screen(
            hwnd,
            request.client_x,
            request.client_y,
            request.viewport_width.zip(request.viewport_height),
            request.dpr.unwrap_or(1.0),
        )?;
        let origin_screen = request
            .origin_client_x
            .zip(request.origin_client_y)
            .filter(|(x, y)| x.is_finite() && y.is_finite())
            .map(|(x, y)| {
                client_point_to_screen(
                    hwnd,
                    x,
                    y,
                    request.viewport_width.zip(request.viewport_height),
                    request.dpr.unwrap_or(1.0),
                )
            })
            .transpose()?;
        POINTER_TARGET_X.store(screen_point.0, Ordering::Release);
        POINTER_TARGET_Y.store(screen_point.1, Ordering::Release);
        let preview_request = StartNativeDragRequest {
            staged_id: Some(path.to_string_lossy().into_owned()),
            png_base64: None,
            pointer_type: Some("pointer".to_owned()),
            origin_screen_x: origin_screen.map(|point| f64::from(point.0)),
            origin_screen_y: origin_screen.map(|point| f64::from(point.1)),
            origin_client_x: None,
            origin_client_y: None,
            viewport_width: request.viewport_width,
            viewport_height: request.viewport_height,
            preview_width: request.preview_width,
            preview_height: request.preview_height,
            dpr: request.dpr,
        };
        // Pointer preview coordinates are authoritative and do not use the legacy pen release tracker.
        let provider = std::sync::Arc::new(|| {
            Some((
                POINTER_TARGET_X.load(Ordering::Acquire),
                POINTER_TARGET_Y.load(Ordering::Acquire),
            ))
        });
        let app = window.app_handle();
        let hover_generation = begin_web_pane_drag_hover(app);
        let hover_filename = drag_filename_from_path(&path);
        let preview = create_preview_window_with_cursor(
            &png_bytes,
            &preview_request,
            provider,
            Some(hwnd.0 as usize),
            Some(PreviewHoverHook {
                app: app.clone(),
                generation: hover_generation,
                filename: hover_filename.clone(),
                last_poll: None,
            }),
        )
        .inspect_err(|_| clear_web_pane_drag_hover(app))?;
        let Ok(mut session) = pointer_preview().lock() else {
            clear_web_pane_drag_hover(app);
            return Err("Pointer preview state is unavailable".to_owned());
        };
        *session = Some(PointerPreviewSession {
            preview,
            window: window.clone(),
            staged_id: request.staged_id,
            hover_generation,
            hover_filename: hover_filename.clone(),
        });
        drop(session);
        update_web_pane_drag_hover(
            app,
            Some(hover_generation),
            screen_point.0,
            screen_point.1,
            &hover_filename,
        );
        let _ = window.emit("inkos://native-selection-drag-state", true);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        if request.staged_id.is_none() && request.png_base64.as_deref().is_none_or(str::is_empty) {
            return Err("A stagedId or pngBase64 is required".to_owned());
        }
        if request
            .png_base64
            .as_deref()
            .is_some_and(|value| decode_and_validate_png(value).is_err())
        {
            return Err("Invalid PNG payload".to_owned());
        }
        Ok(())
    }
}

#[tauri::command]
pub fn move_pointer_drag_preview(
    window: tauri::Window,
    client_x: f64,
    client_y: f64,
    viewport_width: Option<f64>,
    viewport_height: Option<f64>,
    dpr: Option<f64>,
) -> Result<(), String> {
    if !valid_drag_client_point(client_x, client_y) {
        return Err("Invalid pointer preview position".to_owned());
    }
    if [viewport_width, viewport_height, dpr]
        .into_iter()
        .flatten()
        .any(|value| !value.is_finite())
    {
        return Err("Pointer preview values must be finite".to_owned());
    }
    #[cfg(windows)]
    {
        let session = pointer_preview()
            .lock()
            .map_err(|_| "Pointer preview state is unavailable".to_owned())?;
        let Some(active) = session
            .as_ref()
            .filter(|active| active.window.label() == window.label())
        else {
            return Ok(());
        };
        let (generation, filename) = (active.hover_generation, active.hover_filename.clone());
        drop(session);
        let _dpi = DpiAwarenessGuard::per_monitor_v2();
        let hwnd = window
            .hwnd()
            .map_err(|error| format!("Could not get main window handle: {error}"))?;
        if !drag_window_is_foreground(hwnd) {
            end_pointer_drag_preview_internal(Some(&window));
            return Err("Pointer preview requires its foreground canvas".to_owned());
        }
        let point = client_point_to_screen(
            hwnd,
            client_x,
            client_y,
            viewport_width.zip(viewport_height),
            dpr.unwrap_or(1.0),
        )?;
        POINTER_TARGET_X.store(point.0, Ordering::Release);
        POINTER_TARGET_Y.store(point.1, Ordering::Release);
        update_web_pane_drag_hover(
            window.app_handle(),
            Some(generation),
            point.0,
            point.1,
            &filename,
        );
    }
    #[cfg(not(windows))]
    let _ = (window, viewport_width, viewport_height, dpr);
    Ok(())
}

#[tauri::command]
pub fn end_pointer_drag_preview(
    window: tauri::Window,
    client_x: Option<f64>,
    client_y: Option<f64>,
    viewport_width: Option<f64>,
    viewport_height: Option<f64>,
    dpr: Option<f64>,
) -> Option<DropScreenPoint> {
    #[cfg(windows)]
    {
        let (staged_id, preview_was_active, generation) =
            end_pointer_drag_preview_internal(Some(&window))?;
        if !preview_was_active {
            return None;
        }
        let _dpi = DpiAwarenessGuard::per_monitor_v2();
        let point = client_x.zip(client_y).and_then(|(x, y)| {
            let hwnd = window.hwnd().ok()?;
            if !drag_window_is_foreground(hwnd) || !valid_drag_client_point(x, y) {
                return None;
            }
            let (screen_x, screen_y) = client_point_to_screen(
                hwnd,
                x,
                y,
                viewport_width.zip(viewport_height),
                dpr.unwrap_or(1.0),
            )
            .ok()?;
            Some(DropScreenPoint { screen_x, screen_y })
        });
        if point.is_some() {
            let outside = client_x
                .zip(client_y)
                .zip(viewport_width.zip(viewport_height))
                .is_some_and(|((x, y), (width, height))| {
                    width.is_finite()
                        && height.is_finite()
                        && width > 0.0
                        && height > 0.0
                        && (x < 0.0 || y < 0.0 || x > width || y > height)
                });
            if let (true, Some(staged_id), Ok(mut release)) =
                (outside, staged_id, POINTER_RELEASE.lock())
            {
                *release = Some((window.label().to_owned(), staged_id, generation));
            }
        }
        point
    }
    #[cfg(not(windows))]
    {
        let _ = (
            window,
            client_x,
            client_y,
            viewport_width,
            viewport_height,
            dpr,
        );
        None
    }
}

#[cfg(windows)]
fn pointer_preview() -> &'static Mutex<Option<PointerPreviewSession>> {
    POINTER_PREVIEW.get_or_init(|| Mutex::new(None))
}

#[cfg(windows)]
fn end_pointer_drag_preview_internal(
    window: Option<&tauri::Window>,
) -> Option<(Option<String>, bool, u64)> {
    let generation = POINTER_RELEASE_GENERATION
        .fetch_add(1, Ordering::AcqRel)
        .wrapping_add(1);
    if let Ok(mut release) = POINTER_RELEASE.lock() {
        if window.is_none_or(|window| {
            release
                .as_ref()
                .is_some_and(|(owner, _, _)| owner == window.label())
        }) {
            *release = None;
        }
    }
    let old = pointer_preview().lock().ok().and_then(|mut session| {
        if window.is_none_or(|window| {
            session
                .as_ref()
                .is_some_and(|active| active.window.label() == window.label())
        }) {
            session.take()
        } else {
            None
        }
    })?;
    let owner = old.window.clone();
    let staged_id = old.staged_id.clone();
    let preview_was_active = !old.preview.stop_flag.load(Ordering::Acquire);
    drop(old);
    clear_web_pane_drag_hover(owner.app_handle());
    let _ = owner.emit("inkos://native-selection-drag-state", false);
    Some((staged_id, preview_was_active, generation))
}

fn valid_drag_client_point(x: f64, y: f64) -> bool {
    x.is_finite() && y.is_finite() && (x != 0.0 || y != 0.0)
}

#[cfg(windows)]
fn drag_window_is_foreground(hwnd: windows::Win32::Foundation::HWND) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, IsIconic, IsWindowVisible};
    unsafe {
        GetForegroundWindow() == hwnd
            && IsWindowVisible(hwnd).as_bool()
            && !IsIconic(hwnd).as_bool()
    }
}

#[cfg(windows)]
fn primary_mouse_button_is_down() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
    unsafe { GetAsyncKeyState(i32::from(VK_LBUTTON.0)) < 0 }
}

#[cfg(windows)]
fn client_point_to_screen(
    hwnd: windows::Win32::Foundation::HWND,
    client_x: f64,
    client_y: f64,
    viewport: Option<(f64, f64)>,
    dpr: f64,
) -> Result<(i32, i32), String> {
    use windows::Win32::{
        Foundation::POINT, Graphics::Gdi::ClientToScreen, UI::WindowsAndMessaging::GetClientRect,
    };
    let mut rect = windows::Win32::Foundation::RECT::default();
    unsafe { GetClientRect(hwnd, &mut rect) }
        .map_err(|error| format!("Could not read client rect: {error}"))?;
    let physical_size = (
        f64::from(rect.right - rect.left),
        f64::from(rect.bottom - rect.top),
    );
    let (x, y) = client_origin_to_physical_offset_for_viewport(
        client_x,
        client_y,
        dpr,
        viewport,
        Some(physical_size),
    );
    let mut point = POINT { x, y };
    if !unsafe { ClientToScreen(hwnd, &mut point) }.as_bool() {
        return Err("Could not map pointer to screen coordinates".to_owned());
    }
    Ok((point.x, point.y))
}

#[tauri::command]
pub async fn copy_drag_png_to_clipboard(
    window: tauri::Window,
    staged_id: String,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let hwnd_value = window.hwnd().map_err(|error| error.to_string())?.0 as usize;
        let generation = {
            let mut release = POINTER_RELEASE
                .lock()
                .map_err(|_| "Pointer release state is unavailable")?;
            if !release
                .as_ref()
                .is_some_and(|(owner, id, _)| owner == window.label() && id == &staged_id)
            {
                return Err("No verified pointer release for the staged PNG".to_owned());
            }
            let (_, _, generation) = release.take().ok_or("No verified pointer release")?;
            generation
        };
        let (path, png_bytes) = get_staged_file(&staged_id)
            .ok_or_else(|| "Staged drag PNG was not found".to_owned())?;
        tauri::async_runtime::spawn_blocking(move || {
            let hwnd = windows::Win32::Foundation::HWND(hwnd_value as *mut std::ffi::c_void);
            copy_png_and_file_to_clipboard(hwnd, &path, &png_bytes, || {
                POINTER_RELEASE_GENERATION.load(Ordering::Acquire) == generation
                    && drag_window_is_foreground(hwnd)
            })
        })
        .await
        .map_err(|error| format!("Clipboard task failed: {error}"))??;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (window, staged_id);
        Err("Unsupported platform".into())
    }
}

struct DragGuard {
    #[cfg(windows)]
    window: tauri::Window,
}
impl DragGuard {
    fn acquire(#[cfg(windows)] window: tauri::Window) -> Option<Self> {
        DRAG_IN_PROGRESS
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self {
                #[cfg(windows)]
                window,
            })
    }
}
impl Drop for DragGuard {
    fn drop(&mut self) {
        #[cfg(windows)]
        if let Ok(mut requests) = MOUSE_DRAG_REQUESTS.lock() {
            requests.active = None;
        }
        DRAG_IN_PROGRESS.store(false, Ordering::Release);
        #[cfg(windows)]
        {
            let _ = self
                .window
                .emit("inkos://native-selection-drag-state", false);
        }
    }
}

#[tauri::command]
pub async fn start_native_selection_drag(
    window: tauri::Window,
    request_id: String,
    request: StartNativeDragRequest,
) -> Result<NativeDragResult, String> {
    #[cfg(windows)]
    let main_hwnd = {
        let hwnd = window
            .hwnd()
            .map_err(|error| format!("Could not get main window handle: {error}"))?;
        if !drag_window_is_foreground(hwnd)
            || !primary_mouse_button_is_down()
            || !request
                .origin_client_x
                .zip(request.origin_client_y)
                .is_some_and(|(x, y)| valid_drag_client_point(x, y))
        {
            return Ok(NativeDragResult {
                status: "cancelled",
                ..Default::default()
            });
        }
        hwnd
    };
    let Some(_guard) = DragGuard::acquire(
        #[cfg(windows)]
        window.clone(),
    ) else {
        return Ok(NativeDragResult {
            status: "busy",
            ..Default::default()
        });
    };
    #[cfg(windows)]
    {
        let mut requests = MOUSE_DRAG_REQUESTS
            .lock()
            .map_err(|_| "Native drag request state is unavailable")?;
        if let Some(cancelled) = requests.cancelled.iter().position(|id| id == &request_id) {
            requests.cancelled.remove(cancelled);
            return Ok(NativeDragResult {
                status: "cancelled",
                ..Default::default()
            });
        }
        requests.active = Some(request_id);
        FORCE_CANCEL.store(false, Ordering::Release);
        drop(requests);
        let _ = window.emit("inkos://native-selection-drag-state", true);
    }
    let staged = request.staged_id.as_deref().and_then(|id| {
        let (path, bytes) = get_staged_file(id)?;
        Some((id.to_owned(), path, bytes))
    });
    let (staged_id, path, bytes) = if let Some(staged) = staged {
        staged
    } else if let Some(encoded) = request.png_base64.as_deref() {
        let bytes = decode_and_validate_png(encoded)?;
        let staged = stage_bytes(bytes.clone())?;
        (staged.staged_id, PathBuf::from(staged.path), bytes)
    } else {
        return Err("A stagedId or pngBase64 is required".to_owned());
    };
    #[cfg(windows)]
    {
        let mut request = request;
        use windows::Win32::{
            Foundation::{POINT, RECT},
            Graphics::Gdi::ClientToScreen,
            UI::WindowsAndMessaging::{GetClientRect, GetWindowThreadProcessId},
        };
        let main_tid = unsafe { GetWindowThreadProcessId(main_hwnd, None) };
        if let Some((client_x, client_y)) = request
            .origin_client_x
            .zip(request.origin_client_y)
            .filter(|(x, y)| x.is_finite() && y.is_finite())
        {
            let _dpi = DpiAwarenessGuard::per_monitor_v2();
            let mut rect = RECT::default();
            let physical_client_size =
                unsafe { GetClientRect(main_hwnd, &mut rect) }
                    .ok()
                    .map(|()| {
                        (
                            f64::from(rect.right - rect.left),
                            f64::from(rect.bottom - rect.top),
                        )
                    });
            let (x, y) = client_origin_to_physical_offset_for_viewport(
                client_x,
                client_y,
                request.dpr.unwrap_or(1.0),
                request.viewport_width.zip(request.viewport_height),
                physical_client_size,
            );
            let mut point = POINT { x, y };
            if unsafe { ClientToScreen(main_hwnd, &mut point) }.as_bool() {
                request.origin_screen_x = Some(point.x as f64);
                request.origin_screen_y = Some(point.y as f64);
            }
        }
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let main_hwnd_value = main_hwnd.0 as usize;
        let app = window.app_handle().clone();
        std::thread::Builder::new()
            .name("folven-native-drag".to_owned())
            .spawn(move || {
                let hwnd =
                    windows::Win32::Foundation::HWND(main_hwnd_value as *mut std::ffi::c_void);
                let result = run_windows_drag(&path, &bytes, request, hwnd, main_tid, app);
                let _ = sender.send(result);
            })
            .map_err(|error| format!("Could not start native drag thread: {error}"))?;
        let mut result = receiver
            .await
            .map_err(|error| format!("Native drag task ended: {error}"))??;
        result.staged_id = Some(staged_id);
        Ok(result)
    }
    #[cfg(not(windows))]
    {
        let _ = (window, path, bytes, request_id, request, staged_id);
        Ok(NativeDragResult {
            status: "unsupported",
            ..Default::default()
        })
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DragDecision {
    Continue,
    Drop,
    Cancel,
}
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Clone, Copy, Debug)]
struct ContinueDragTracker {
    pen: bool,
    saw_pressed: bool,
    started: Instant,
}
#[cfg_attr(not(windows), allow(dead_code))]
impl ContinueDragTracker {
    fn new(pointer_type: Option<&str>, started: Instant) -> Self {
        Self {
            pen: pointer_type == Some("pen"),
            saw_pressed: false,
            started,
        }
    }
    fn update(
        &mut self,
        escape: bool,
        key_state: u32,
        async_lbutton_down: bool,
        now: Instant,
    ) -> DragDecision {
        if escape {
            return DragDecision::Cancel;
        }
        let pressed = key_state & 1 != 0 || async_lbutton_down;
        if !self.pen {
            return if pressed {
                DragDecision::Continue
            } else {
                DragDecision::Drop
            };
        }
        if pressed {
            self.saw_pressed = true;
            DragDecision::Continue
        } else if self.saw_pressed || now.duration_since(self.started) >= Duration::from_millis(180)
        {
            DragDecision::Drop
        } else {
            DragDecision::Continue
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn build_hdrop_bytes(normalized_path: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(20 + (normalized_path.encode_utf16().count() + 2) * 2);
    bytes.extend_from_slice(&20u32.to_le_bytes());
    bytes.extend_from_slice(&0i32.to_le_bytes());
    bytes.extend_from_slice(&0i32.to_le_bytes());
    bytes.extend_from_slice(&0u32.to_le_bytes());
    bytes.extend_from_slice(&1u32.to_le_bytes());
    for unit in normalized_path.encode_utf16().chain([0, 0]) {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

#[cfg(windows)]
pub fn build_dib24_bytes(png_bytes: &[u8]) -> Result<Vec<u8>, String> {
    let (rgba, width, height) = decode_png_rgba(png_bytes)?;
    let row_stride = width
        .checked_mul(3)
        .and_then(|n| n.checked_add(3))
        .map(|n| n & !3)
        .ok_or_else(|| "PNG dimensions are too large".to_owned())?;
    let image_size = row_stride
        .checked_mul(height)
        .ok_or_else(|| "PNG dimensions are too large".to_owned())?;
    let capacity = 40usize
        .checked_add(image_size)
        .ok_or_else(|| "PNG dimensions are too large".to_owned())?;
    let mut result = Vec::with_capacity(capacity);
    result.extend_from_slice(&40u32.to_le_bytes());
    result.extend_from_slice(
        &(i32::try_from(width).map_err(|_| "PNG width is too large")?).to_le_bytes(),
    );
    result.extend_from_slice(
        &(i32::try_from(height).map_err(|_| "PNG height is too large")?).to_le_bytes(),
    );
    result.extend_from_slice(&1u16.to_le_bytes());
    result.extend_from_slice(&24u16.to_le_bytes());
    result.extend_from_slice(&0u32.to_le_bytes());
    result.extend_from_slice(
        &(u32::try_from(image_size).map_err(|_| "PNG image is too large")?).to_le_bytes(),
    );
    result.extend_from_slice(&[0; 16]);
    let padding = row_stride - width * 3;
    for y in (0..height).rev() {
        for x in 0..width {
            let at = (y * width + x) * 4;
            let alpha = u32::from(rgba[at + 3]);
            let composite = |component: u8| {
                ((u32::from(component) * alpha + 255 * (255 - alpha) + 127) / 255) as u8
            };
            result.extend_from_slice(&[
                composite(rgba[at + 2]),
                composite(rgba[at + 1]),
                composite(rgba[at]),
            ]);
        }
        result.resize(result.len() + padding, 0);
    }
    Ok(result)
}

#[cfg(windows)]
fn copy_png_and_file_to_clipboard(
    owner: windows::Win32::Foundation::HWND,
    path: &Path,
    png_bytes: &[u8],
    is_current: impl Fn() -> bool,
) -> Result<(), String> {
    use windows::{
        core::w,
        Win32::{
            Foundation::{GlobalFree, HANDLE, HGLOBAL},
            System::{
                DataExchange::{
                    CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW,
                    SetClipboardData,
                },
                Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
            },
        },
    };
    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }
    struct ClipboardMemory(Option<HGLOBAL>);
    impl Drop for ClipboardMemory {
        fn drop(&mut self) {
            if let Some(memory) = self.0.take() {
                unsafe {
                    let _ = GlobalFree(Some(memory));
                }
            }
        }
    }
    if !is_current() {
        return Err("Selection release is no longer in the foreground".to_owned());
    }
    let dib = build_dib24_bytes(png_bytes)?;
    let normalized = normalize_shell_path_str(&path.to_string_lossy());
    let formats = [
        (15u32, build_hdrop_bytes(&normalized)),
        (
            unsafe { RegisterClipboardFormatW(w!("Preferred DropEffect")) },
            1u32.to_le_bytes().to_vec(),
        ),
        (
            unsafe { RegisterClipboardFormatW(w!("PNG")) },
            png_bytes.to_vec(),
        ),
        (8u32, dib),
    ];
    let mut prepared = Vec::with_capacity(formats.len());
    for (format, bytes) in formats {
        if format == 0 {
            return Err("Could not register Windows clipboard format".to_owned());
        }
        let memory = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes.len()) }
            .map_err(|error| format!("Could not allocate clipboard data: {error}"))?;
        let allocation = ClipboardMemory(Some(memory));
        let pointer = unsafe { GlobalLock(memory) }.cast::<u8>();
        if pointer.is_null() {
            return Err("Could not lock clipboard data".to_owned());
        }
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer, bytes.len());
            let _ = GlobalUnlock(memory);
        }
        prepared.push((format, memory, allocation));
    }
    let lock = CLIPBOARD_LOCK.get_or_init(|| Mutex::new(()));
    let _serial = lock
        .lock()
        .map_err(|_| "Clipboard lock is unavailable".to_owned())?;
    let mut opened = false;
    for _ in 0..15 {
        if !is_current() {
            return Err("Selection release is no longer in the foreground".to_owned());
        }
        if unsafe { OpenClipboard(Some(owner)) }.is_ok() {
            opened = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    if !opened {
        return Err("Could not open Windows clipboard".to_owned());
    }
    let _clipboard = ClipboardGuard;
    if !is_current() {
        return Err("Selection release is no longer in the foreground".to_owned());
    }
    unsafe { EmptyClipboard() }
        .map_err(|error| format!("Could not empty Windows clipboard: {error}"))?;
    for (format, memory, mut allocation) in prepared {
        unsafe { SetClipboardData(format, Some(HANDLE(memory.0))) }
            .map_err(|error| format!("Could not set Windows clipboard format {format}: {error}"))?;
        allocation.0.take();
    }
    Ok(())
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn spring_pop_scale(elapsed_secs: f64) -> f64 {
    let t = (elapsed_secs / 0.22).clamp(0.0, 1.0);
    if t < 0.5 {
        let progress = t * 2.0;
        0.86 + 0.18 * (1.0 - (1.0 - progress).powi(3))
    } else {
        let progress = (t - 0.5) * 2.0;
        1.04 - 0.04 * progress * progress * (3.0 - 2.0 * progress)
    }
}

fn preview_halo_color(angle: f32) -> [f32; 3] {
    const STOPS: [[f32; 3]; 4] = [
        [255.0, 142.0, 199.0],
        [180.0, 155.0, 255.0],
        [111.0, 212.0, 255.0],
        [255.0, 210.0, 125.0],
    ];
    let u = (angle / std::f32::consts::TAU).rem_euclid(1.0) * 4.0;
    if !u.is_finite() {
        return STOPS[0];
    }
    // A remainder just below 1 can round up to 1 for a small negative angle.
    let stop = (u.floor() as usize) % STOPS.len();
    let next = (stop + 1) % STOPS.len();
    let t = u.fract().clamp(0.0, 1.0);
    std::array::from_fn(|channel| {
        STOPS[stop][channel] + (STOPS[next][channel] - STOPS[stop][channel]) * t
    })
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn render_preview_frame_bgra(
    thumb: &[u8],
    width: usize,
    height: usize,
    pad: usize,
    radius: f32,
    phase: f32,
    scale: f32,
) -> Vec<u8> {
    let fw = width + pad * 2;
    let fh = height + pad * 2;
    let mut out = vec![0u8; fw * fh * 4];
    for y in 0..fh {
        for x in 0..fw {
            let cx = fw as f32 * 0.5;
            let cy = fh as f32 * 0.5;
            let dx = x as f32 + 0.5 - cx;
            let dy = y as f32 + 0.5 - cy;
            let hx = width as f32 * scale * 0.5;
            let hy = height as f32 * scale * 0.5;
            let qx = dx.abs() - (hx - radius);
            let qy = dy.abs() - (hy - radius);
            let sdf = qx.max(qy).min(0.0) + qx.max(0.0).hypot(qy.max(0.0)) - radius;
            let color = preview_halo_color(dy.atan2(dx) + phase);
            let glow = ((1.0 - sdf.abs() / 18.0).clamp(0.0, 1.0) * 0.78).min(if sdf < 0.0 {
                0.20
            } else {
                0.78
            });
            let shadow_qx = dx.abs() - (hx - radius);
            let shadow_qy = (dy - 3.0).abs() - (hy - radius);
            let shadow_sdf = shadow_qx.max(shadow_qy).min(0.0)
                + shadow_qx.max(0.0).hypot(shadow_qy.max(0.0))
                - radius;
            let shadow = if shadow_sdf > 0.0 {
                0.20 * (-shadow_sdf * shadow_sdf / (2.0 * 7.0 * 7.0)).exp()
            } else {
                0.0
            };
            let ix = (dx / scale + width as f32 * 0.5).floor() as isize;
            let iy = (dy / scale + height as f32 * 0.5).floor() as isize;
            let mut a = (glow + shadow * (1.0 - glow)).clamp(0.0, 1.0);
            let mut rgb = [
                (color[0] / 255.0 * glow + 0.035 * shadow * (1.0 - glow)).clamp(0.0, a),
                (color[1] / 255.0 * glow + 0.035 * shadow * (1.0 - glow)).clamp(0.0, a),
                (color[2] / 255.0 * glow + 0.04 * shadow * (1.0 - glow)).clamp(0.0, a),
            ];
            let card_coverage = (0.5 - sdf).clamp(0.0, 1.0);
            if ix >= 0
                && iy >= 0
                && (ix as usize) < width
                && (iy as usize) < height
                && card_coverage > 0.0
            {
                let at = (iy as usize * width + ix as usize) * 4;
                let alpha = (thumb[at + 3] as f32 / 255.0) * 0.95 * card_coverage;
                rgb = [
                    thumb[at] as f32 / 255.0 * alpha + rgb[0] * (1.0 - alpha),
                    thumb[at + 1] as f32 / 255.0 * alpha + rgb[1] * (1.0 - alpha),
                    thumb[at + 2] as f32 / 255.0 * alpha + rgb[2] * (1.0 - alpha),
                ];
                a = (alpha + a * (1.0 - alpha)).clamp(0.0, 1.0);
                if sdf > -1.5 && sdf <= 0.5 {
                    let rim = 0.42 * card_coverage;
                    rgb = [
                        rgb[0] * (1.0 - rim) + a * rim,
                        rgb[1] * (1.0 - rim) + a * rim,
                        rgb[2] * (1.0 - rim) + a * rim,
                    ];
                }
            }
            let a_u8 = (a * 255.0).round().clamp(0.0, 255.0) as u8;
            let max_c = a_u8 as f32;
            let at = (y * fw + x) * 4;
            out[at] = (rgb[2].clamp(0.0, a) * 255.0).round().clamp(0.0, max_c) as u8;
            out[at + 1] = (rgb[1].clamp(0.0, a) * 255.0).round().clamp(0.0, max_c) as u8;
            out[at + 2] = (rgb[0].clamp(0.0, a) * 255.0).round().clamp(0.0, max_c) as u8;
            out[at + 3] = a_u8;
        }
    }
    out
}

#[cfg(windows)]
pub(crate) fn active_preview_hwnd() -> usize {
    ACTIVE_PREVIEW_HWND.load(Ordering::Acquire)
}

#[cfg(windows)]
pub fn cancel_active_drag() {
    cancel_mouse_drag();
    end_pointer_drag_preview_internal(None);
}

#[cfg(windows)]
fn cancel_mouse_drag() {
    use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
    FORCE_CANCEL.store(true, Ordering::Release);
    let hwnd_value = active_preview_hwnd();
    if hwnd_value != 0 {
        let state = windows::Win32::Foundation::HWND(hwnd_value as *mut std::ffi::c_void);
        unsafe {
            let _ = ShowWindow(state, SW_HIDE);
        }
    }
    let tid = ACTIVE_DRAG_TID.load(Ordering::Acquire);
    if tid != 0 {
        wake_drag_thread(tid, true);
    }
}

#[tauri::command]
pub fn cancel_native_selection_drag(request_id: String) {
    #[cfg(windows)]
    if let Ok(mut requests) = MOUSE_DRAG_REQUESTS.lock() {
        if requests.active.as_ref() == Some(&request_id) {
            cancel_mouse_drag();
        } else if !requests.cancelled.contains(&request_id) {
            requests.cancelled.push_back(request_id);
            if requests.cancelled.len() > 16 {
                requests.cancelled.pop_front();
            }
        }
    }
    #[cfg(not(windows))]
    let _ = request_id;
}

#[cfg(windows)]
fn wake_drag_thread(drag_tid: u32, cancel: bool) {
    use windows::Win32::{
        Foundation::{LPARAM, WPARAM},
        UI::WindowsAndMessaging::{
            GetGUIThreadInfo, PostMessageW, PostThreadMessageW, GUITHREADINFO, WM_KEYDOWN,
            WM_LBUTTONUP, WM_MOUSEMOVE,
        },
    };
    unsafe {
        let mut gui = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        let message = if cancel { WM_KEYDOWN } else { WM_LBUTTONUP };
        let key = if cancel { 0x1B } else { 0 };
        if GetGUIThreadInfo(drag_tid, &mut gui).is_ok() && !gui.hwndCapture.0.is_null() {
            let _ = PostMessageW(Some(gui.hwndCapture), message, WPARAM(key), LPARAM(0));
            if !cancel {
                let _ = PostMessageW(Some(gui.hwndCapture), WM_MOUSEMOVE, WPARAM(0), LPARAM(0));
            }
        }
        let _ = PostThreadMessageW(drag_tid, message, WPARAM(key), LPARAM(0));
        if !cancel {
            let _ = PostThreadMessageW(drag_tid, WM_MOUSEMOVE, WPARAM(0), LPARAM(0));
        }
    }
}

#[cfg(windows)]
type PreviewCursor = std::sync::Arc<dyn Fn() -> Option<(i32, i32)> + Send + Sync>;

#[cfg(windows)]
struct PreviewHoverHook {
    app: tauri::AppHandle,
    generation: u64,
    filename: String,
    last_poll: Option<Instant>,
}

#[cfg(windows)]
fn drag_filename_from_path(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "folven-selection.png".to_owned())
}

#[cfg(windows)]
struct PreviewState {
    hwnd: windows::Win32::Foundation::HWND,
    owner: Option<usize>,
    frame: Vec<u8>,
    thumb: Vec<u8>,
    thumb_width: usize,
    thumb_height: usize,
    pad: usize,
    dpr: f32,
    width: i32,
    height: i32,
    started: Instant,
    origin: Option<(f64, f64)>,
    released_since: Option<Instant>,
    pen: bool,
    pointer_driven: bool,
    cursor_provider: PreviewCursor,
    surface: PersistentSurface,
    stop_flag: std::sync::Arc<AtomicBool>,
    saw_pressed: bool,
    geometry_lut: Vec<PreviewPixelGeometry>,
    hover: Option<PreviewHoverHook>,
}
#[cfg(windows)]
unsafe impl Send for PreviewState {}

#[cfg(windows)]
struct PersistentSurface {
    screen: windows::Win32::Graphics::Gdi::HDC,
    memory: windows::Win32::Graphics::Gdi::HDC,
    bitmap: windows::Win32::Graphics::Gdi::HBITMAP,
    prior: windows::Win32::Graphics::Gdi::HGDIOBJ,
    bits: *mut std::ffi::c_void,
}

#[cfg(windows)]
unsafe impl Send for PersistentSurface {}

#[cfg(windows)]
impl PersistentSurface {
    fn new(width: i32, height: i32) -> Result<Self, String> {
        use windows::Win32::Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, GetDC, SelectObject, BITMAPINFO,
            BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        };
        unsafe {
            let screen = GetDC(None);
            if screen.0.is_null() {
                return Err("Could not acquire screen device context".to_owned());
            }
            let memory = CreateCompatibleDC(Some(screen));
            if memory.0.is_null() {
                let _ = windows::Win32::Graphics::Gdi::ReleaseDC(None, screen);
                return Err("Could not create preview memory device context".to_owned());
            }
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits = std::ptr::null_mut();
            let bitmap =
                match CreateDIBSection(Some(memory), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
                    Ok(bitmap) if !bits.is_null() => bitmap,
                    _ => {
                        let _ = windows::Win32::Graphics::Gdi::DeleteDC(memory);
                        let _ = windows::Win32::Graphics::Gdi::ReleaseDC(None, screen);
                        return Err("Could not create preview bitmap".to_owned());
                    }
                };
            let prior = SelectObject(memory, bitmap.into());
            if prior.0.is_null() {
                let _ = windows::Win32::Graphics::Gdi::DeleteObject(bitmap.into());
                let _ = windows::Win32::Graphics::Gdi::DeleteDC(memory);
                let _ = windows::Win32::Graphics::Gdi::ReleaseDC(None, screen);
                return Err("Could not select preview bitmap".to_owned());
            }
            Ok(Self {
                screen,
                memory,
                bitmap,
                prior,
                bits,
            })
        }
    }
}

#[cfg(windows)]
impl Drop for PersistentSurface {
    fn drop(&mut self) {
        use windows::Win32::Graphics::Gdi::{DeleteDC, DeleteObject, ReleaseDC, SelectObject};
        unsafe {
            let _ = SelectObject(self.memory, self.prior);
            let _ = DeleteObject(self.bitmap.into());
            let _ = DeleteDC(self.memory);
            let _ = ReleaseDC(None, self.screen);
        }
    }
}

#[cfg(windows)]
fn update_layered_surface(
    hwnd: windows::Win32::Foundation::HWND,
    surface: &PersistentSurface,
    frame: &[u8],
    point: windows::Win32::Foundation::POINT,
    size: windows::Win32::Foundation::SIZE,
) -> Result<(), String> {
    use windows::Win32::{
        Foundation::COLORREF,
        Graphics::Gdi::{AC_SRC_ALPHA, AC_SRC_OVER, BLENDFUNCTION},
        UI::WindowsAndMessaging::{UpdateLayeredWindow, ULW_ALPHA},
    };
    unsafe {
        std::ptr::copy_nonoverlapping(frame.as_ptr(), surface.bits.cast::<u8>(), frame.len());
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            BlendFlags: 0,
            SourceConstantAlpha: 255,
            AlphaFormat: AC_SRC_ALPHA as u8,
        };
        UpdateLayeredWindow(
            hwnd,
            Some(surface.screen),
            Some(&point),
            Some(&size),
            Some(surface.memory),
            Some(&windows::Win32::Foundation::POINT { x: 0, y: 0 }),
            COLORREF(0),
            Some(&blend),
            ULW_ALPHA,
        )
        .map_err(|error| format!("Could not update layered preview window: {error}"))
    }
}

#[cfg(windows)]
static PREVIEW: OnceLock<Mutex<Option<PreviewState>>> = OnceLock::new();
#[cfg(windows)]
static PREVIEW_CLASS: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
fn preview_state() -> &'static Mutex<Option<PreviewState>> {
    PREVIEW.get_or_init(|| Mutex::new(None))
}

#[cfg(windows)]
unsafe extern "system" fn preview_wnd_proc(
    hwnd: windows::Win32::Foundation::HWND,
    message: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::{
        Foundation::LRESULT,
        UI::WindowsAndMessaging::{
            DefWindowProcW, PostQuitMessage, HTTRANSPARENT, MA_NOACTIVATE, WM_DPICHANGED,
            WM_MOUSEACTIVATE, WM_NCHITTEST, WM_TIMER,
        },
    };
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match message {
        WM_NCHITTEST => LRESULT(HTTRANSPARENT as isize),
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_DPICHANGED => LRESULT(0),
        WM_TIMER => {
            if preview_state()
                .lock()
                .ok()
                .and_then(|state| {
                    state
                        .as_ref()
                        .map(|state| state.stop_flag.load(Ordering::Acquire))
                })
                .unwrap_or(false)
            {
                unsafe { PostQuitMessage(0) };
                return LRESULT(0);
            }
            let _ = tick_preview();
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, message, wparam, lparam) },
    }));
    match result {
        Ok(result) => result,
        Err(payload) => {
            // Dropping a custom panic payload could panic again at the Win32 boundary.
            std::mem::forget(payload);
            unsafe { PostQuitMessage(0) };
            LRESULT(0)
        }
    }
}

fn decode_png_rgba(bytes: &[u8]) -> Result<(Vec<u8>, usize, usize), String> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("Could not decode drag PNG: {e}"))?;
    let info = reader.info();
    if info.width == 0
        || info.height == 0
        || u64::from(info.width) * u64::from(info.height) > MAX_PNG_PIXELS
    {
        return Err("Selection PNG has invalid dimensions".to_owned());
    }
    let output_size = reader
        .output_buffer_size()
        .ok_or("Selection PNG has invalid dimensions")?;
    let mut output = vec![0; output_size];
    let info = reader
        .next_frame(&mut output)
        .map_err(|e| format!("Could not decode drag PNG frame: {e}"))?;
    reader
        .finish()
        .map_err(|e| format!("Could not finish drag PNG: {e}"))?;
    let pixels = &output[..info.buffer_size()];
    let width = info.width as usize;
    let height = info.height as usize;
    let mut rgba = Vec::with_capacity(width * height * 4);
    match info.color_type {
        png::ColorType::Rgba => rgba.extend_from_slice(pixels),
        png::ColorType::Rgb => {
            for p in pixels.as_chunks::<3>().0 {
                rgba.extend_from_slice(&[p[0], p[1], p[2], 255]);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for p in pixels.as_chunks::<2>().0 {
                rgba.extend_from_slice(&[p[0], p[0], p[0], p[1]]);
            }
        }
        png::ColorType::Grayscale => {
            for &v in pixels {
                rgba.extend_from_slice(&[v, v, v, 255]);
            }
        }
        png::ColorType::Indexed => {
            return Err("Indexed drag PNG was not expanded by the decoder".to_owned())
        }
    }
    if !rgba
        .as_chunks::<4>()
        .0
        .iter()
        .any(|pixel| pixel[3] != 0 && (pixel[0] != 255 || pixel[1] != 255 || pixel[2] != 255))
    {
        return Err("Selection PNG is blank".to_owned());
    }
    Ok((rgba, width, height))
}

#[cfg(windows)]
fn create_preview_window(
    png: &[u8],
    request: &StartNativeDragRequest,
    owner: Option<usize>,
    hover: Option<PreviewHoverHook>,
) -> Result<PreviewWindowGuard, String> {
    let last_cursor = Mutex::new(None);
    let cursor_provider = std::sync::Arc::new(move || {
        let mut last_cursor = last_cursor.lock().ok()?;
        let mut point = windows::Win32::Foundation::POINT::default();
        if unsafe { windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut point) }.is_ok() {
            *last_cursor = Some((point.x, point.y));
        }
        *last_cursor
    });
    create_preview_window_with_cursor(png, request, cursor_provider, owner, hover)
}

#[cfg(windows)]
fn create_preview_window_with_cursor(
    png: &[u8],
    request: &StartNativeDragRequest,
    cursor_provider: PreviewCursor,
    owner: Option<usize>,
    hover: Option<PreviewHoverHook>,
) -> Result<PreviewWindowGuard, String> {
    use std::sync::mpsc;
    let stop_flag = std::sync::Arc::new(AtomicBool::new(false));
    let thread_stop = stop_flag.clone();
    let png = png.to_vec();
    let request = request.clone();
    let (ready_tx, ready_rx) = mpsc::sync_channel(1);
    let join = std::thread::Builder::new()
        .name("folven-drag-preview".to_owned())
        .spawn(move || {
            let _dpi = DpiAwarenessGuard::per_monitor_v2();
            let hwnd = match initialize_preview_window(
                &png,
                &request,
                cursor_provider,
                thread_stop.clone(),
                owner,
                hover,
            ) {
                Ok(hwnd) => hwnd,
                Err(error) => {
                    let _ = ready_tx.send(Err(error));
                    return;
                }
            };
            let thread_id = unsafe { windows::Win32::System::Threading::GetCurrentThreadId() };
            ACTIVE_PREVIEW_HWND.store(hwnd.0 as usize, Ordering::Release);
            let _ = ready_tx.send(Ok((hwnd.0 as usize, thread_id)));
            unsafe {
                use windows::Win32::UI::WindowsAndMessaging::{
                    DispatchMessageW, GetMessageW, TranslateMessage, MSG, WM_QUIT,
                };
                let mut message = MSG::default();
                loop {
                    let result = GetMessageW(&mut message, None, 0, 0);
                    if result.0 <= 0 || message.message == WM_QUIT {
                        break;
                    }
                    let _ = TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
                let _ = windows::Win32::UI::WindowsAndMessaging::KillTimer(Some(hwnd), 1);
                let _ = windows::Win32::UI::WindowsAndMessaging::DestroyWindow(hwnd);
            }
            ACTIVE_PREVIEW_HWND.store(0, Ordering::Release);
            let mut state = preview_state()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            *state = None;
            preview_state().clear_poison();
        })
        .map_err(|error| format!("Could not start native preview thread: {error}"))?;
    let (hwnd, thread_id) = ready_rx
        .recv()
        .map_err(|_| "Native preview thread ended before becoming ready".to_owned())??;
    let hwnd = windows::Win32::Foundation::HWND(hwnd as *mut std::ffi::c_void);
    Ok(PreviewWindowGuard {
        hwnd,
        thread_id,
        stop_flag,
        join: Some(join),
    })
}

#[cfg(windows)]
fn initialize_preview_window(
    png: &[u8],
    request: &StartNativeDragRequest,
    cursor_provider: PreviewCursor,
    stop_flag: std::sync::Arc<AtomicBool>,
    owner: Option<usize>,
    hover: Option<PreviewHoverHook>,
) -> Result<windows::Win32::Foundation::HWND, String> {
    use windows::{
        core::w,
        Win32::{
            Foundation::{GetLastError, ERROR_CLASS_ALREADY_EXISTS, HWND, POINT, SIZE},
            System::LibraryLoader::GetModuleHandleW,
            UI::WindowsAndMessaging::{
                CreateWindowExW, RegisterClassW, SetTimer, ShowWindow, SW_SHOWNOACTIVATE,
                WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
                WS_EX_TRANSPARENT, WS_POPUP,
            },
        },
    };
    unsafe {
        let module = GetModuleHandleW(None).map_err(|e| e.to_string())?;
        if !PREVIEW_CLASS.swap(true, Ordering::AcqRel) {
            let class = WNDCLASSW {
                lpfnWndProc: Some(preview_wnd_proc),
                hInstance: module.into(),
                lpszClassName: w!("FolvenCanvasNativeDragPreview"),
                ..Default::default()
            };
            if RegisterClassW(&class) == 0 {
                if GetLastError() == ERROR_CLASS_ALREADY_EXISTS {
                    PREVIEW_CLASS.store(true, Ordering::Release);
                } else {
                    PREVIEW_CLASS.store(false, Ordering::Release);
                    return Err("Could not register native drag preview window class".to_owned());
                }
            }
        }
        let (rgba, tw, th) = decode_png_rgba(png)?;
        let dpr = request.dpr.unwrap_or(1.0).clamp(0.5, 4.0) as f32;
        let bound = 180.0 * dpr;
        let longest = tw.max(th) as f32;
        let ratio = if longest < 72.0 * dpr {
            72.0 * dpr / longest
        } else if longest > bound {
            bound / longest
        } else {
            1.0
        };
        let width = ((tw as f32 * ratio).round() as usize).max(1);
        let height = ((th as f32 * ratio).round() as usize).max(1);
        let thumb = if width == tw && height == th {
            rgba
        } else {
            resize_rgba_bilinear(&rgba, tw, th, width, height)
        };
        let pad = (24.0 * dpr).round() as usize;
        let geometry_lut = build_preview_geometry_lut(width, height, pad, 14.0 * dpr);
        let frame = render_preview_frame_bgra(&thumb, width, height, pad, 14.0 * dpr, 0.0, 0.86);
        let fw = (width + pad * 2) as i32;
        let fh = (height + pad * 2) as i32;
        let surface = PersistentSurface::new(fw, fh)?;
        let initial_cursor = cursor_provider().ok_or("Could not read the initial drag cursor")?;
        let origin = clamp_snap_origin(
            request.origin_screen_x.zip(request.origin_screen_y),
            initial_cursor,
            f64::from(dpr),
        );
        let center = compute_preview_center(origin, initial_cursor, 0.0, f64::from(dpr));
        let position = POINT {
            x: center.0 - fw / 2,
            y: center.1 - fh / 2,
        };
        if let Some(owner) = owner {
            let owner = HWND(owner as *mut std::ffi::c_void);
            let pointer_driven = request.pointer_type.as_deref() == Some("pointer");
            if !drag_window_is_foreground(owner)
                || (!pointer_driven
                    && (FORCE_CANCEL.load(Ordering::Acquire) || !primary_mouse_button_is_down()))
            {
                return Err("Selection drag ended before its preview opened".to_owned());
            }
        }
        let hwnd = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            w!("FolvenCanvasNativeDragPreview"),
            w!(""),
            WS_POPUP,
            position.x,
            position.y,
            fw,
            fh,
            Some(HWND::default()),
            None,
            Some(module.into()),
            None,
        )
        .map_err(|e| e.to_string())?;
        let size = SIZE { cx: fw, cy: fh };
        let setup = update_layered_surface(hwnd, &surface, &frame, position, size).and_then(|()| {
            let mut state = preview_state()
                .lock()
                .map_err(|_| "Preview state unavailable".to_owned())?;
            if SetTimer(Some(hwnd), 1, 16, None) == 0 {
                return Err("Could not start native preview timer".to_owned());
            }
            *state = Some(PreviewState {
                hwnd,
                owner,
                frame,
                thumb,
                thumb_width: width,
                thumb_height: height,
                pad,
                dpr,
                width: fw,
                height: fh,
                started: Instant::now(),
                origin,
                released_since: None,
                pen: request.pointer_type.as_deref() == Some("pen"),
                pointer_driven: request.pointer_type.as_deref() == Some("pointer"),
                cursor_provider,
                surface,
                stop_flag,
                saw_pressed: false,
                geometry_lut,
                hover,
            });
            Ok(())
        });
        if let Err(error) = setup {
            let _ = windows::Win32::UI::WindowsAndMessaging::DestroyWindow(hwnd);
            return Err(error);
        }
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        Ok(hwnd)
    }
}

#[cfg(windows)]
fn resize_rgba_bilinear(src: &[u8], sw: usize, sh: usize, dw: usize, dh: usize) -> Vec<u8> {
    let mut out = vec![0; dw * dh * 4];
    for y in 0..dh {
        for x in 0..dw {
            let fx = (x as f32 + 0.5) * sw as f32 / dw as f32 - 0.5;
            let fy = (y as f32 + 0.5) * sh as f32 / dh as f32 - 0.5;
            let x0 = fx.floor().max(0.) as usize;
            let y0 = fy.floor().max(0.) as usize;
            let x1 = (x0 + 1).min(sw - 1);
            let y1 = (y0 + 1).min(sh - 1);
            let tx = fx.fract().clamp(0., 1.);
            let ty = fy.fract().clamp(0., 1.);
            for c in 0..4 {
                let a = src[(y0 * sw + x0) * 4 + c] as f32;
                let b = src[(y0 * sw + x1) * 4 + c] as f32;
                let d = src[(y1 * sw + x0) * 4 + c] as f32;
                let e = src[(y1 * sw + x1) * 4 + c] as f32;
                out[(y * dw + x) * 4 + c] =
                    ((a + (b - a) * tx) * (1. - ty) + (d + (e - d) * tx) * ty).round() as u8;
            }
        }
    }
    out
}

#[cfg(windows)]
#[derive(Clone, Copy)]
struct PreviewPixelGeometry {
    sdf: f32,
    shadow: f32,
    angle: f32,
    thumb_x: isize,
    thumb_y: isize,
}

#[cfg(windows)]
fn build_preview_geometry_lut(
    width: usize,
    height: usize,
    pad: usize,
    radius: f32,
) -> Vec<PreviewPixelGeometry> {
    let frame_width = width + pad * 2;
    let frame_height = height + pad * 2;
    let mut lut = Vec::with_capacity(frame_width * frame_height);
    for y in 0..frame_height {
        for x in 0..frame_width {
            let dx = x as f32 + 0.5 - frame_width as f32 * 0.5;
            let dy = y as f32 + 0.5 - frame_height as f32 * 0.5;
            let hx = width as f32 * 0.5;
            let hy = height as f32 * 0.5;
            let qx = dx.abs() - (hx - radius);
            let qy = dy.abs() - (hy - radius);
            let sdf = qx.max(qy).min(0.0) + qx.max(0.0).hypot(qy.max(0.0)) - radius;
            let shadow_qy = (dy - 3.0).abs() - (hy - radius);
            let shadow_sdf =
                qx.max(shadow_qy).min(0.0) + qx.max(0.0).hypot(shadow_qy.max(0.0)) - radius;
            let shadow = if shadow_sdf > 0.0 {
                0.20 * (-shadow_sdf * shadow_sdf / 98.0).exp()
            } else {
                0.0
            };
            lut.push(PreviewPixelGeometry {
                sdf,
                shadow,
                angle: dy.atan2(dx),
                thumb_x: (dx + width as f32 * 0.5).floor() as isize,
                thumb_y: (dy + height as f32 * 0.5).floor() as isize,
            });
        }
    }
    lut
}

#[cfg(windows)]
fn render_preview_frame_from_lut(
    thumb: &[u8],
    width: usize,
    height: usize,
    pad: usize,
    lut: &[PreviewPixelGeometry],
    phase: f32,
) -> Vec<u8> {
    let frame_width = width + pad * 2;
    let frame_height = height + pad * 2;
    let mut output = vec![0; frame_width * frame_height * 4];
    for (index, geometry) in lut.iter().enumerate() {
        let color = preview_halo_color(geometry.angle + phase);
        let glow = ((1.0 - geometry.sdf.abs() / 18.0).clamp(0.0, 1.0) * 0.78)
            .min(if geometry.sdf < 0.0 { 0.20 } else { 0.78 });
        let mut alpha = (glow + geometry.shadow * (1.0 - glow)).clamp(0.0, 1.0);
        let mut rgb = [
            (color[0] / 255.0 * glow + 0.035 * geometry.shadow * (1.0 - glow)).clamp(0.0, alpha),
            (color[1] / 255.0 * glow + 0.035 * geometry.shadow * (1.0 - glow)).clamp(0.0, alpha),
            (color[2] / 255.0 * glow + 0.04 * geometry.shadow * (1.0 - glow)).clamp(0.0, alpha),
        ];
        if geometry.thumb_x >= 0
            && geometry.thumb_y >= 0
            && geometry.thumb_x < width as isize
            && geometry.thumb_y < height as isize
        {
            let thumb_at = (geometry.thumb_y as usize * width + geometry.thumb_x as usize) * 4;
            let coverage = (0.5 - geometry.sdf).clamp(0.0, 1.0);
            let card_alpha = thumb[thumb_at + 3] as f32 / 255.0 * 0.95 * coverage;
            rgb = [
                thumb[thumb_at] as f32 / 255.0 * card_alpha + rgb[0] * (1.0 - card_alpha),
                thumb[thumb_at + 1] as f32 / 255.0 * card_alpha + rgb[1] * (1.0 - card_alpha),
                thumb[thumb_at + 2] as f32 / 255.0 * card_alpha + rgb[2] * (1.0 - card_alpha),
            ];
            alpha = (card_alpha + alpha * (1.0 - card_alpha)).clamp(0.0, 1.0);
            if geometry.sdf > -1.5 && geometry.sdf <= 0.5 {
                let rim = 0.42 * coverage;
                rgb = rgb.map(|channel| channel * (1.0 - rim) + alpha * rim);
            }
        }
        let at = index * 4;
        let alpha_byte = (alpha * 255.0).round().clamp(0.0, 255.0) as u8;
        output[at] = (rgb[2].clamp(0.0, alpha) * 255.0)
            .round()
            .clamp(0.0, alpha_byte as f32) as u8;
        output[at + 1] = (rgb[1].clamp(0.0, alpha) * 255.0)
            .round()
            .clamp(0.0, alpha_byte as f32) as u8;
        output[at + 2] = (rgb[0].clamp(0.0, alpha) * 255.0)
            .round()
            .clamp(0.0, alpha_byte as f32) as u8;
        output[at + 3] = alpha_byte;
    }
    output
}

#[cfg(windows)]
fn tick_preview() -> Result<(), String> {
    use windows::Win32::Foundation::{POINT, SIZE};
    let state_guard = preview_state().lock();
    let Ok(mut state_guard) = state_guard else {
        return Err("Preview state lock is poisoned".to_owned());
    };
    let Some(state) = state_guard.as_mut() else {
        return Err("Preview window state is unavailable".to_owned());
    };
    let drag_tid = ACTIVE_DRAG_TID.load(Ordering::Acquire);
    if state.owner.is_some_and(|owner| {
        !drag_window_is_foreground(windows::Win32::Foundation::HWND(
            owner as *mut std::ffi::c_void,
        ))
    }) {
        use windows::Win32::UI::WindowsAndMessaging::{
            KillTimer, PostQuitMessage, ShowWindow, SW_HIDE,
        };
        unsafe {
            let _ = KillTimer(Some(state.hwnd), 1);
            let _ = ShowWindow(state.hwnd, SW_HIDE);
            PostQuitMessage(0);
        }
        state.stop_flag.store(true, Ordering::Release);
        if drag_tid != 0 && !state.pointer_driven {
            FORCE_CANCEL.store(true, Ordering::Release);
            wake_drag_thread(drag_tid, true);
        }
        return Ok(());
    }
    if drag_tid != 0 && !state.pointer_driven {
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            GetAsyncKeyState, VK_ESCAPE, VK_LBUTTON,
        };
        if FORCE_CANCEL.load(Ordering::Acquire)
            || (unsafe { GetAsyncKeyState(VK_ESCAPE.0 as i32) } as u16 & 0x8000) != 0
        {
            wake_drag_thread(drag_tid, true);
        } else {
            let button_down =
                (unsafe { GetAsyncKeyState(VK_LBUTTON.0 as i32) } as u16 & 0x8000) != 0;
            let elapsed = state.started.elapsed();
            if button_down {
                state.saw_pressed = true;
                state.released_since = None;
            } else if !state.pen || state.saw_pressed || elapsed >= Duration::from_millis(180) {
                let since = state.released_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= Duration::from_millis(60) {
                    wake_drag_thread(drag_tid, false);
                    state.released_since = None;
                }
            }
        }
    }
    let elapsed = state.started.elapsed().as_secs_f64();
    let phase = (elapsed as f32 * 0.8).rem_euclid(std::f32::consts::TAU);
    state.frame = if elapsed >= 0.22 {
        render_preview_frame_from_lut(
            &state.thumb,
            state.thumb_width,
            state.thumb_height,
            state.pad,
            &state.geometry_lut,
            phase,
        )
    } else {
        render_preview_frame_bgra(
            &state.thumb,
            state.thumb_width,
            state.thumb_height,
            state.pad,
            14.0 * state.dpr,
            phase,
            spring_pop_scale(elapsed) as f32,
        )
    };
    let Some(cursor) = (state.cursor_provider)() else {
        return Ok(());
    };
    let (x, y) = compute_preview_center(
        state.origin,
        cursor,
        state.started.elapsed().as_secs_f64(),
        f64::from(state.dpr),
    );
    let size = SIZE {
        cx: state.width,
        cy: state.height,
    };
    let point = POINT {
        x: x - state.width / 2,
        y: y - state.height / 2,
    };
    update_layered_surface(state.hwnd, &state.surface, &state.frame, point, size)?;
    let hover = state.hover.as_mut().filter(|hook| {
        hook.last_poll
            .is_none_or(|time| time.elapsed() >= Duration::from_millis(50))
    });
    if let Some(hook) = hover {
        hook.last_poll = Some(Instant::now());
        let (app, generation, filename) =
            (hook.app.clone(), hook.generation, hook.filename.clone());
        drop(state_guard);
        update_web_pane_drag_hover(&app, Some(generation), cursor.0, cursor.1, &filename);
    }
    Ok(())
}

#[cfg(windows)]
struct PreviewWindowGuard {
    hwnd: windows::Win32::Foundation::HWND,
    thread_id: u32,
    stop_flag: std::sync::Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}
#[cfg(windows)]
unsafe impl Send for PreviewWindowGuard {}
#[cfg(windows)]
impl Drop for PreviewWindowGuard {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        unsafe {
            use windows::Win32::Foundation::{LPARAM, WPARAM};
            use windows::Win32::UI::WindowsAndMessaging::{
                PostMessageW, PostThreadMessageW, WM_CLOSE, WM_QUIT,
            };
            let _ = PostMessageW(Some(self.hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
            let _ = PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
        }
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

#[cfg(windows)]
struct DragHoverGuard {
    app: tauri::AppHandle,
}

#[cfg(windows)]
impl Drop for DragHoverGuard {
    fn drop(&mut self) {
        clear_web_pane_drag_hover(&self.app);
    }
}

#[cfg(windows)]
fn run_windows_drag(
    path: &Path,
    png: &[u8],
    request: StartNativeDragRequest,
    main_hwnd: windows::Win32::Foundation::HWND,
    main_tid: u32,
    app: tauri::AppHandle,
) -> Result<NativeDragResult, String> {
    use windows::{
        core::{implement, BOOL, HRESULT},
        Win32::{
            Foundation::{DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, POINT, S_OK},
            System::Threading::{AttachThreadInput, GetCurrentThreadId},
            System::{
                Ole::{
                    DoDragDrop, IDropSource, IDropSource_Impl, OleInitialize, OleUninitialize,
                    DROPEFFECT,
                },
                SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS},
            },
            UI::Input::KeyboardAndMouse::{
                GetAsyncKeyState, ReleaseCapture, VK_ESCAPE, VK_LBUTTON,
            },
            UI::WindowsAndMessaging::{
                GetCursorPos, GetParent, IsChild, SendMessageTimeoutW, WindowFromPoint,
                SMTO_ABORTIFHUNG, SMTO_NORMAL, WM_CANCELMODE,
            },
        },
    };
    fn cursor_point() -> Option<POINT> {
        let mut point = POINT::default();
        unsafe { GetCursorPos(&mut point) }.ok()?;
        Some(point)
    }

    struct DragEnd {
        preview: Option<PreviewWindowGuard>,
        point: Option<POINT>,
        over_web_pane: bool,
        explicit_cancel: bool,
    }

    let _ = (request.preview_width, request.preview_height);
    if !drag_window_is_foreground(main_hwnd)
        || !primary_mouse_button_is_down()
        || FORCE_CANCEL.load(Ordering::Acquire)
    {
        return Ok(NativeDragResult {
            status: "cancelled",
            ..Default::default()
        });
    }
    let hover_generation = begin_web_pane_drag_hover(&app);
    let _hover = DragHoverGuard { app: app.clone() };
    unsafe {
        let init = OleInitialize(None);
        if init.is_err() {
            return Err(format!(
                "Could not initialize OLE on UI thread: {:?}",
                init.err()
            ));
        }
        struct OleGuard;
        impl Drop for OleGuard {
            fn drop(&mut self) {
                unsafe {
                    OleUninitialize();
                }
            }
        }
        let _ole = OleGuard;
        let _dpi = DpiAwarenessGuard::per_monitor_v2();
        ACTIVE_DRAG_TID.store(GetCurrentThreadId(), Ordering::Release);
        struct DragThreadGuard;
        impl Drop for DragThreadGuard {
            fn drop(&mut self) {
                ACTIVE_DRAG_TID.store(0, Ordering::Release);
            }
        }
        let _drag_thread = DragThreadGuard;
        let drag_tid = GetCurrentThreadId();
        let mut cursor = windows::Win32::Foundation::POINT::default();
        if GetCursorPos(&mut cursor).is_ok() {
            let hovered = WindowFromPoint(cursor);
            if IsChild(main_hwnd, hovered).as_bool() {
                let mut ignored = 0usize;
                let _ = SendMessageTimeoutW(
                    hovered,
                    WM_CANCELMODE,
                    windows::Win32::Foundation::WPARAM(0),
                    windows::Win32::Foundation::LPARAM(0),
                    SMTO_ABORTIFHUNG | SMTO_NORMAL,
                    50,
                    Some(&mut ignored),
                );
                if let Ok(parent) = GetParent(hovered) {
                    if !parent.0.is_null() && IsChild(main_hwnd, parent).as_bool() {
                        let _ = SendMessageTimeoutW(
                            parent,
                            WM_CANCELMODE,
                            windows::Win32::Foundation::WPARAM(0),
                            windows::Win32::Foundation::LPARAM(0),
                            SMTO_ABORTIFHUNG | SMTO_NORMAL,
                            50,
                            Some(&mut ignored),
                        );
                    }
                }
            }
        }
        let attached = AttachThreadInput(drag_tid, main_tid, true).as_bool();
        struct InputQueueGuard {
            drag_tid: u32,
            main_tid: u32,
            attached: bool,
        }
        impl Drop for InputQueueGuard {
            fn drop(&mut self) {
                if self.attached {
                    unsafe {
                        let _ = windows::Win32::System::Threading::AttachThreadInput(
                            self.drag_tid,
                            self.main_tid,
                            false,
                        );
                    }
                }
            }
        }
        let _input_queue = InputQueueGuard {
            drag_tid,
            main_tid,
            attached,
        };
        let _ = ReleaseCapture();
        if !drag_window_is_foreground(main_hwnd)
            || !primary_mouse_button_is_down()
            || FORCE_CANCEL.load(Ordering::Acquire)
        {
            return Ok(NativeDragResult {
                status: "cancelled",
                ..Default::default()
            });
        }
        #[implement(IDropSource)]
        struct Source {
            tracker: Mutex<ContinueDragTracker>,
            end: std::sync::Arc<Mutex<DragEnd>>,
            app: tauri::AppHandle,
            owner: usize,
        }
        impl IDropSource_Impl for Source_Impl {
            fn QueryContinueDrag(&self, escape: BOOL, keys: MODIFIERKEYS_FLAGS) -> HRESULT {
                if FORCE_CANCEL.load(Ordering::Acquire)
                    || escape.as_bool()
                    || unsafe { (GetAsyncKeyState(VK_ESCAPE.0 as i32) as u16 & 0x8000) != 0 }
                    || !drag_window_is_foreground(windows::Win32::Foundation::HWND(
                        self.owner as *mut std::ffi::c_void,
                    ))
                {
                    clear_web_pane_drag_hover(&self.app);
                    if let Ok(mut end) = self.end.lock() {
                        end.explicit_cancel = true;
                    }
                    return DRAGDROP_S_CANCEL;
                }
                let down = unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 };
                let Ok(mut tracker) = self.tracker.lock() else {
                    clear_web_pane_drag_hover(&self.app);
                    return DRAGDROP_S_CANCEL;
                };
                let decision = tracker.update(
                    escape.as_bool(),
                    if keys.0 & MK_LBUTTON.0 != 0 { 1 } else { 0 },
                    down,
                    Instant::now(),
                );
                drop(tracker);
                match decision {
                    DragDecision::Continue => S_OK,
                    DragDecision::Drop => {
                        clear_web_pane_drag_hover(&self.app);
                        let Ok(mut end) = self.end.lock() else {
                            return DRAGDROP_S_CANCEL;
                        };
                        end.point = cursor_point();
                        // Join the preview thread before asking Win32 which window is under it.
                        drop(end.preview.take());
                        end.over_web_pane = end.point.is_some_and(|point| {
                            self.app
                                .try_state::<crate::web_pane::WebPaneRegistry>()
                                .is_some_and(|registry| {
                                    crate::web_pane::windows_web_pane_at_point(&registry, point)
                                        .is_some()
                                })
                        });
                        if end.over_web_pane {
                            DRAGDROP_S_CANCEL
                        } else {
                            DRAGDROP_S_DROP
                        }
                    }
                    DragDecision::Cancel => {
                        clear_web_pane_drag_hover(&self.app);
                        DRAGDROP_S_CANCEL
                    }
                }
            }
            fn GiveFeedback(&self, _effect: DROPEFFECT) -> HRESULT {
                windows::Win32::Foundation::DRAGDROP_S_USEDEFAULTCURSORS
            }
        }
        let data = create_file_drop_data_object(&path.to_string_lossy())?;
        let end = std::sync::Arc::new(Mutex::new(DragEnd {
            preview: Some(create_preview_window(
                png,
                &request,
                Some(main_hwnd.0 as usize),
                Some(PreviewHoverHook {
                    app: app.clone(),
                    generation: hover_generation,
                    filename: drag_filename_from_path(path),
                    last_poll: None,
                }),
            )?),
            point: None,
            over_web_pane: false,
            explicit_cancel: false,
        }));
        let source: IDropSource = Source {
            tracker: Mutex::new(ContinueDragTracker::new(
                request.pointer_type.as_deref(),
                Instant::now(),
            )),
            end: end.clone(),
            app,
            owner: main_hwnd.0 as usize,
        }
        .into();
        let mut effect = DROPEFFECT(0);
        let result = DoDragDrop(&data, &source, DROPEFFECT(1), &mut effect);
        let mut end = end
            .lock()
            .map_err(|_| "Native drag state is unavailable".to_owned())?;
        let point = if end.explicit_cancel || FORCE_CANCEL.load(Ordering::Acquire) {
            None
        } else {
            end.point
        };
        drop(end.preview.take());
        let status = if result == DRAGDROP_S_DROP {
            "dropped"
        } else if result == DRAGDROP_S_CANCEL {
            "cancelled"
        } else {
            return Err(format!("Windows drag operation failed: {result:?}"));
        };
        Ok(NativeDragResult {
            status,
            path: Some(path.to_string_lossy().into_owned()),
            drop_effect: effect.0,
            point: point.map(Into::into),
            over_web_pane: point.is_some() && end.over_web_pane,
            staged_id: None,
        })
    }
}

#[cfg(windows)]
fn create_file_drop_data_object(
    path: &str,
) -> Result<windows::Win32::System::Com::IDataObject, String> {
    use std::mem::ManuallyDrop;
    use windows::{
        core::implement,
        Win32::{
            Foundation::{
                DATA_S_SAMEFORMATETC, DV_E_DVASPECT, DV_E_FORMATETC, DV_E_LINDEX, DV_E_TYMED,
                E_NOTIMPL, OLE_E_ADVISENOTSUPPORTED, S_FALSE, S_OK,
            },
            System::{
                Com::{
                    IDataObject, IDataObject_Impl, IEnumFORMATETC, IEnumFORMATETC_Impl,
                    DATADIR_GET, DVASPECT_CONTENT, FORMATETC, STGMEDIUM, STGMEDIUM_0,
                    TYMED_HGLOBAL,
                },
                DataExchange::RegisterClipboardFormatW,
                Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
            },
        },
    };

    fn formats() -> Vec<FORMATETC> {
        let preferred =
            unsafe { RegisterClipboardFormatW(windows::core::w!("Preferred DropEffect")) } as u16;
        vec![
            FORMATETC {
                cfFormat: 15,
                ptd: std::ptr::null_mut(),
                dwAspect: DVASPECT_CONTENT.0,
                lindex: -1,
                tymed: TYMED_HGLOBAL.0 as u32,
            },
            FORMATETC {
                cfFormat: preferred,
                ptd: std::ptr::null_mut(),
                dwAspect: DVASPECT_CONTENT.0,
                lindex: -1,
                tymed: TYMED_HGLOBAL.0 as u32,
            },
        ]
    }
    #[implement(IEnumFORMATETC)]
    struct FormatEtcEnum {
        items: Vec<FORMATETC>,
        position: Mutex<usize>,
    }
    impl IEnumFORMATETC_Impl for FormatEtcEnum_Impl {
        fn Next(
            &self,
            count: u32,
            out: *mut FORMATETC,
            fetched: *mut u32,
        ) -> windows::core::HRESULT {
            if out.is_null() {
                return windows::core::HRESULT(0x80004003u32 as i32);
            }
            let mut position = self.position.lock().unwrap();
            let mut copied = 0;
            while copied < count as usize && *position < self.items.len() {
                unsafe {
                    out.add(copied).write(self.items[*position]);
                }
                *position += 1;
                copied += 1;
            }
            if !fetched.is_null() {
                unsafe {
                    *fetched = copied as u32;
                }
            }
            if copied == count as usize {
                S_OK
            } else {
                S_FALSE
            }
        }
        fn Skip(&self, count: u32) -> windows::core::Result<()> {
            let mut p = self.position.lock().unwrap();
            let remaining = self.items.len().saturating_sub(*p);
            *p += (count as usize).min(remaining);
            if count as usize <= remaining {
                Ok(())
            } else {
                Err(windows::core::Error::from_hresult(S_FALSE))
            }
        }
        fn Reset(&self) -> windows::core::Result<()> {
            *self.position.lock().unwrap() = 0;
            Ok(())
        }
        fn Clone(&self) -> windows::core::Result<IEnumFORMATETC> {
            Ok(FormatEtcEnum {
                items: self.items.clone(),
                position: Mutex::new(*self.position.lock().unwrap()),
            }
            .into())
        }
    }
    #[implement(IDataObject)]
    struct FileDropDataObject {
        path: String,
    }
    impl IDataObject_Impl for FileDropDataObject_Impl {
        fn GetData(&self, format: *const FORMATETC) -> windows::core::Result<STGMEDIUM> {
            let query = self.QueryGetData(format);
            if query.is_err() {
                return Err(windows::core::Error::from_hresult(query));
            }
            let preferred =
                unsafe { RegisterClipboardFormatW(windows::core::w!("Preferred DropEffect")) }
                    as u16;
            let bytes = if unsafe { (*format).cfFormat } == preferred {
                1u32.to_le_bytes().to_vec()
            } else {
                build_hdrop_bytes(&self.path)
            };
            unsafe {
                let handle = GlobalAlloc(GMEM_MOVEABLE, bytes.len())?;
                let ptr = GlobalLock(handle);
                if ptr.is_null() {
                    let _ = windows::Win32::Foundation::GlobalFree(Some(handle));
                    return Err(windows::core::Error::from_thread());
                }
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr.cast::<u8>(), bytes.len());
                let _ = GlobalUnlock(handle);
                Ok(STGMEDIUM {
                    tymed: TYMED_HGLOBAL.0 as u32,
                    u: STGMEDIUM_0 { hGlobal: handle },
                    pUnkForRelease: ManuallyDrop::new(None),
                })
            }
        }
        fn GetDataHere(
            &self,
            _format: *const FORMATETC,
            _medium: *mut STGMEDIUM,
        ) -> windows::core::Result<()> {
            Err(windows::core::Error::from_hresult(E_NOTIMPL))
        }
        fn QueryGetData(&self, format: *const FORMATETC) -> windows::core::HRESULT {
            if format.is_null() {
                return DV_E_FORMATETC;
            }
            let f = unsafe { &*format };
            let allowed = formats().iter().any(|item| item.cfFormat == f.cfFormat);
            if !allowed {
                return DV_E_FORMATETC;
            }
            if f.dwAspect != DVASPECT_CONTENT.0 {
                return DV_E_DVASPECT;
            }
            if f.lindex != -1 {
                return DV_E_LINDEX;
            }
            if f.tymed & TYMED_HGLOBAL.0 as u32 == 0 {
                return DV_E_TYMED;
            }
            S_OK
        }
        fn GetCanonicalFormatEtc(
            &self,
            input: *const FORMATETC,
            output: *mut FORMATETC,
        ) -> windows::core::HRESULT {
            if input.is_null() || output.is_null() {
                return DV_E_FORMATETC;
            }
            unsafe {
                *output = *input;
                (*output).ptd = std::ptr::null_mut();
            }
            DATA_S_SAMEFORMATETC
        }
        fn SetData(
            &self,
            _: *const FORMATETC,
            _: *const STGMEDIUM,
            _: windows::core::BOOL,
        ) -> windows::core::Result<()> {
            Err(windows::core::Error::from_hresult(E_NOTIMPL))
        }
        fn EnumFormatEtc(&self, direction: u32) -> windows::core::Result<IEnumFORMATETC> {
            if direction != DATADIR_GET.0 as u32 {
                return Err(windows::core::Error::from_hresult(E_NOTIMPL));
            }
            Ok(FormatEtcEnum {
                items: formats(),
                position: Mutex::new(0),
            }
            .into())
        }
        fn DAdvise(
            &self,
            _: *const FORMATETC,
            _: u32,
            _: windows::core::Ref<windows::Win32::System::Com::IAdviseSink>,
        ) -> windows::core::Result<u32> {
            Err(windows::core::Error::from_hresult(OLE_E_ADVISENOTSUPPORTED))
        }
        fn DUnadvise(&self, _: u32) -> windows::core::Result<()> {
            Err(windows::core::Error::from_hresult(OLE_E_ADVISENOTSUPPORTED))
        }
        fn EnumDAdvise(&self) -> windows::core::Result<windows::Win32::System::Com::IEnumSTATDATA> {
            Err(windows::core::Error::from_hresult(OLE_E_ADVISENOTSUPPORTED))
        }
    }
    let normalized = normalize_shell_path_str(path);
    let object: IDataObject = FileDropDataObject { path: normalized }.into();
    Ok(object)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_drag_reports_physical_release_coordinates_only_when_available() {
        let mut result = NativeDragResult {
            status: "cancelled",
            staged_id: Some("staged-png".into()),
            over_web_pane: true,
            point: Some(DropScreenPoint {
                screen_x: -480,
                screen_y: 120,
            }),
            ..Default::default()
        };
        let released = serde_json::to_value(&result).unwrap();
        assert_eq!(released["screenX"], -480);
        assert_eq!(released["screenY"], 120);
        assert_eq!(released["overWebPane"], true);
        assert_eq!(released["stagedId"], "staged-png");

        result.point = None;
        result.over_web_pane = false;
        let cancelled = serde_json::to_value(&result).unwrap();
        assert!(cancelled.get("screenX").is_none());
        assert!(cancelled.get("screenY").is_none());
    }
    #[cfg(windows)]
    static REAL_WIN32_TEST_LOCK: Mutex<()> = Mutex::new(());
    fn sample_png() -> Vec<u8> {
        rgba_test_png(1, 1, &[32, 64, 128, 255])
    }
    fn encode(bytes: &[u8]) -> String {
        STANDARD.encode(bytes)
    }
    fn temp_dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "folven-native-drag-test-{name}-{}",
            FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
        ))
    }
    #[cfg(windows)]
    fn valid_test_png() -> Vec<u8> {
        rgba_test_png(32, 32, &[32, 64, 128, 255].repeat(32 * 32))
    }
    fn rgba_test_png(width: u32, height: u32, pixels: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut bytes, width, height);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(pixels).unwrap();
        }
        bytes
    }
    #[test]
    fn decodes_png_with_and_without_data_url_prefix() {
        let b = sample_png();
        let e = encode(&b);
        assert_eq!(decode_and_validate_png(&e).unwrap(), b);
        assert_eq!(
            decode_and_validate_png(&format!("data:image/png;base64,{e}")).unwrap(),
            b
        );
    }
    #[test]
    fn rejects_invalid_png_payloads() {
        assert!(decode_and_validate_png("").is_err());
        assert!(decode_and_validate_png("%%%bad%%%").is_err());
        assert!(decode_and_validate_png(&encode(b"no png")).is_err());
        assert!(decode_and_validate_png(&encode(&PNG_SIGNATURE)).is_err());
        let png = sample_png();
        assert!(decode_and_validate_png(&encode(&png[..png.len() - 12])).is_err());
        for pixels in [[255, 255, 255, 255], [0, 0, 0, 0]] {
            assert!(decode_and_validate_png(&encode(&rgba_test_png(1, 1, &pixels))).is_err());
        }
    }

    #[test]
    fn staging_queue_eviction_unlinks_temp_png() {
        let dir = temp_dir("eviction");
        fs::create_dir_all(&dir).expect("create test staging directory");
        let mut entries = VecDeque::new();
        for index in 0..5 {
            let path = dir.join(format!("{index}.png"));
            fs::write(&path, sample_png()).expect("write staged test PNG");
            entries.push_back(StagedFile {
                id: index.to_string(),
                path,
                png_bytes: sample_png(),
            });
        }
        let evicted_path = entries.front().expect("oldest staged file").path.clone();
        evict_staged_files(&mut entries);
        assert!(!evicted_path.exists());
        assert_eq!(entries.len(), 4);
        for entry in &entries {
            assert!(entry.path.exists());
            let _ = std::fs::remove_file(&entry.path);
        }
        let _ = std::fs::remove_dir(dir);
    }

    #[cfg(windows)]
    #[test]
    fn dib24_is_bottom_up_padded_and_composited_over_white() {
        let png = rgba_test_png(1, 2, &[255, 0, 0, 0, 0, 0, 255, 255]);
        let dib = build_dib24_bytes(&png).unwrap();
        assert_eq!(u32::from_le_bytes(dib[0..4].try_into().unwrap()), 40);
        assert_eq!(i32::from_le_bytes(dib[4..8].try_into().unwrap()), 1);
        assert_eq!(i32::from_le_bytes(dib[8..12].try_into().unwrap()), 2);
        assert_eq!(u16::from_le_bytes(dib[14..16].try_into().unwrap()), 24);
        assert_eq!(u32::from_le_bytes(dib[20..24].try_into().unwrap()), 8);
        assert_eq!(&dib[40..44], &[255, 0, 0, 0]);
        assert_eq!(&dib[44..48], &[255, 255, 255, 0]);
    }

    #[cfg(windows)]
    #[test]
    fn real_windows_clipboard_contains_all_four_drag_formats() {
        use windows::{
            core::w,
            Win32::{
                Foundation::{HGLOBAL, HWND},
                System::{
                    DataExchange::{
                        CloseClipboard, GetClipboardData, OpenClipboard, RegisterClipboardFormatW,
                    },
                    Memory::{GlobalLock, GlobalSize, GlobalUnlock},
                },
                UI::WindowsAndMessaging::{
                    CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WS_POPUP,
                },
            },
        };
        let _serial = REAL_WIN32_TEST_LOCK.lock().unwrap();
        let png = rgba_test_png(1, 2, &[255, 0, 0, 0, 0, 0, 255, 255]);
        let dir = temp_dir("clipboard");
        let path = write_temp_drag_png(&dir, &png).unwrap();
        let hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("STATIC"),
                w!(""),
                WS_POPUP,
                0,
                0,
                1,
                1,
                None,
                None,
                None,
                None,
            )
        }
        .unwrap();
        struct ClipboardOwner(HWND);
        impl Drop for ClipboardOwner {
            fn drop(&mut self) {
                unsafe {
                    let _ = DestroyWindow(self.0);
                }
            }
        }
        let owner = ClipboardOwner(hwnd);
        copy_png_and_file_to_clipboard(owner.0, &path, &png, || true).unwrap();
        unsafe { OpenClipboard(None) }.unwrap();
        struct ClipboardTestGuard;
        impl Drop for ClipboardTestGuard {
            fn drop(&mut self) {
                unsafe {
                    let _ = CloseClipboard();
                }
            }
        }
        let _clipboard = ClipboardTestGuard;
        let read_format = |format: u32| {
            let handle = unsafe { GetClipboardData(format) }.unwrap();
            let global = HGLOBAL(handle.0);
            let size = unsafe { GlobalSize(global) };
            let pointer = unsafe { GlobalLock(global) }.cast::<u8>();
            assert!(!pointer.is_null());
            let bytes = unsafe { std::slice::from_raw_parts(pointer, size) }.to_vec();
            unsafe {
                let _ = GlobalUnlock(global);
            }
            bytes
        };
        let hdrop = read_format(15);
        assert_eq!(u32::from_le_bytes(hdrop[..4].try_into().unwrap()), 20);
        let path_units: Vec<u16> = hdrop[20..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|chunk| u16::from_le_bytes(*chunk))
            .collect();
        assert!(String::from_utf16_lossy(&path_units).contains("folven-selection-"));
        let preferred = unsafe { RegisterClipboardFormatW(w!("Preferred DropEffect")) };
        assert_eq!(
            u32::from_le_bytes(read_format(preferred)[..4].try_into().unwrap()),
            1
        );
        let png_format = unsafe { RegisterClipboardFormatW(w!("PNG")) };
        assert_eq!(read_format(png_format), png);
        let dib = read_format(8);
        assert_eq!(u16::from_le_bytes(dib[14..16].try_into().unwrap()), 24);
        assert_eq!(&dib[40..48], &[255, 0, 0, 0, 255, 255, 255, 0]);
        let _ = fs::remove_dir_all(dir);
    }
    #[test]
    fn writes_exact_png_bytes_and_prunes_only_stale_pngs() {
        let dir = temp_dir("files");
        let b = sample_png();
        let path = write_temp_drag_png(&dir, &b).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b);
        let stale = dir.join("old.png");
        let fresh = dir.join("fresh.png");
        fs::write(&stale, b"old").unwrap();
        fs::write(&fresh, b"fresh").unwrap();
        let now = SystemTime::now();
        let old_time = now - Duration::from_secs(3601);
        use std::fs::{File, FileTimes};
        File::options()
            .write(true)
            .open(&stale)
            .unwrap()
            .set_times(FileTimes::new().set_modified(old_time))
            .unwrap();
        assert_eq!(
            prune_stale_drag_files(&dir, Duration::from_secs(3600), now),
            1
        );
        assert!(!stale.exists());
        assert!(fresh.exists());
        let _ = fs::remove_dir_all(dir);
    }
    #[test]
    fn hdrop_contains_header_path_and_double_nul() {
        let path = r"C:\Temp\selection.png";
        let b = build_hdrop_bytes(path);
        assert_eq!(u32::from_le_bytes(b[0..4].try_into().unwrap()), 20);
        assert_eq!(u32::from_le_bytes(b[16..20].try_into().unwrap()), 1);
        let units: Vec<u16> = b[20..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        assert_eq!(
            &units[..path.encode_utf16().count()],
            &path.encode_utf16().collect::<Vec<_>>()
        );
        assert_eq!(&units[units.len() - 2..], &[0, 0]);
    }
    #[test]
    fn hdrop_strips_verbatim_prefixes_before_encoding_paths() {
        assert_eq!(
            normalize_shell_path_str(r"\\?\C:\Temp\a.png"),
            r"C:\Temp\a.png"
        );
        assert_eq!(
            normalize_shell_path_str(r"\\?\UNC\server\share\a.png"),
            r"\\server\share\a.png"
        );
        let b = build_hdrop_bytes(&normalize_shell_path_str(r"\\?\C:\Temp\a.png"));
        let text: String = String::from_utf16(
            &b[20..b.len() - 4]
                .as_chunks::<2>()
                .0
                .iter()
                .map(|u| u16::from_le_bytes(*u))
                .collect::<Vec<_>>(),
        )
        .unwrap();
        assert_eq!(text, r"C:\Temp\a.png");
    }
    #[test]
    fn pen_and_mouse_trackers_respect_release_and_grace() {
        let now = Instant::now();
        let mut mouse = ContinueDragTracker::new(Some("mouse"), now);
        assert_eq!(mouse.update(false, 1, false, now), DragDecision::Continue);
        assert_eq!(mouse.update(false, 0, false, now), DragDecision::Drop);
        assert_eq!(mouse.update(true, 1, true, now), DragDecision::Cancel);
        let mut pen = ContinueDragTracker::new(Some("pen"), now);
        assert_eq!(pen.update(false, 0, false, now), DragDecision::Continue);
        let mut promoted = ContinueDragTracker::new(Some("pen"), now);
        assert_eq!(
            promoted.update(false, 1, false, now),
            DragDecision::Continue
        );
        assert_eq!(
            promoted.update(false, 0, false, now + Duration::from_millis(2)),
            DragDecision::Drop
        );
        assert_eq!(
            pen.update(false, 0, false, now + Duration::from_millis(179)),
            DragDecision::Continue
        );
        assert_eq!(
            pen.update(false, 0, false, now + Duration::from_millis(180)),
            DragDecision::Drop
        );
        assert_eq!(pen.update(true, 0, false, now), DragDecision::Cancel);
    }
    #[test]
    fn spring_and_frame_render_are_valid() {
        assert!((spring_pop_scale(0.0) - 0.86).abs() < 0.01);
        assert!((spring_pop_scale(0.11) - 1.04).abs() < 0.01);
        assert_eq!(spring_pop_scale(1.0), 1.0);
        let f = render_preview_frame_bgra(&vec![255; 4 * 8 * 8], 8, 8, 16, 4., 0., 1.);
        assert_eq!(f.len(), 40 * 40 * 4);
        for px in f.as_chunks::<4>().0 {
            assert!(px[0] <= px[3] && px[1] <= px[3] && px[2] <= px[3]);
        }
        let at = 20 * 40 * 4 + 20 * 4;
        assert!(
            f[at + 3] > 180,
            "thumbnail center should remain translucent and visible"
        );
        let halo = 20 * 40 * 4 + 8 * 4;
        assert!(
            f[halo + 3] > 0,
            "perimeter halo should render outside the card"
        );
        assert_eq!(f[3], 0, "far corner should remain transparent");
    }

    #[test]
    fn preview_frame_has_bright_card_and_visible_rainbow_halo() {
        let width = 32;
        let height = 32;
        let pad = 24;
        let frame_width = width + pad * 2;
        let frame = render_preview_frame_bgra(
            &vec![255; width * height * 4],
            width,
            height,
            pad,
            14.0,
            0.0,
            1.0,
        );

        let center = ((pad + height / 2) * frame_width + pad + width / 2) * 4;
        assert!(frame[center + 3] >= 235, "card center should be bright");

        let halo = ((pad - 6) * frame_width + pad + width / 2) * 4;
        assert!(frame[halo + 3] > 100, "outer halo should be visible");
        for pixel in frame.as_chunks::<4>().0 {
            assert!(pixel[0] <= pixel[3] && pixel[1] <= pixel[3] && pixel[2] <= pixel[3]);
        }
    }

    fn assert_preview_halo_phase_edges(
        width: usize,
        height: usize,
        pad: usize,
        render: impl Fn(f32) -> Vec<u8>,
    ) {
        // A pixel directly to the right of the card center has an angle of zero.
        let halo = ((pad + height / 2) * (width + pad * 2) + pad + width) * 4;
        let baseline = render(0.0);
        let expected = &baseline[halo..halo + 4];
        assert!(expected.iter().all(|channel| *channel > 0));
        for phase in [
            -1e-8_f32,
            -f32::EPSILON,
            std::f32::consts::TAU,
            f32::NAN,
            f32::INFINITY,
            f32::NEG_INFINITY,
        ] {
            let frame = render(phase);
            assert_eq!(&frame[halo..halo + 4], expected, "phase {phase:?}");
        }
    }

    #[test]
    fn bgra_preview_wraps_halo_phase_edges() {
        let (width, height, pad) = (3, 1, 2);
        let thumb = vec![0; width * height * 4];
        assert_preview_halo_phase_edges(width, height, pad, |phase| {
            render_preview_frame_bgra(&thumb, width, height, pad, 0.5, phase, 1.0)
        });
    }

    #[cfg(windows)]
    #[test]
    fn lut_preview_wraps_halo_phase_edges() {
        let (width, height, pad) = (3, 1, 2);
        let thumb = vec![0; width * height * 4];
        let lut = build_preview_geometry_lut(width, height, pad, 0.5);
        assert_preview_halo_phase_edges(width, height, pad, |phase| {
            render_preview_frame_from_lut(&thumb, width, height, pad, &lut, phase)
        });
    }

    #[cfg(windows)]
    #[test]
    fn real_win32_preview_window_renders_moves_and_tears_down_without_gdi_leaks() {
        use windows::Win32::{
            Foundation::RECT,
            System::Threading::{GetCurrentProcess, GetGuiResources, GR_GDIOBJECTS},
            UI::WindowsAndMessaging::{GetWindowRect, IsWindow},
        };

        let _serial = REAL_WIN32_TEST_LOCK.lock().unwrap();
        let png = valid_test_png();
        let request = StartNativeDragRequest {
            staged_id: None,
            png_base64: None,
            pointer_type: Some("mouse".to_owned()),
            origin_screen_x: None,
            origin_screen_y: None,
            origin_client_x: None,
            origin_client_y: None,
            viewport_width: None,
            viewport_height: None,
            preview_width: None,
            preview_height: None,
            dpr: Some(1.0),
        };
        let _warmup = create_preview_window(&png, &request, None, None).unwrap();
        drop(_warmup);
        let baseline = unsafe { GetGuiResources(GetCurrentProcess(), GR_GDIOBJECTS) };

        for _cycle in 0..5 {
            let points = [(160, 180), (320, 260), (490, 350)];
            let cursor_x = std::sync::Arc::new(std::sync::atomic::AtomicI32::new(points[0].0));
            let cursor_y = std::sync::Arc::new(std::sync::atomic::AtomicI32::new(points[0].1));
            let x_provider = cursor_x.clone();
            let y_provider = cursor_y.clone();
            let provider = std::sync::Arc::new(move || {
                Some((
                    x_provider.load(Ordering::Acquire),
                    y_provider.load(Ordering::Acquire),
                ))
            });
            let preview =
                create_preview_window_with_cursor(&png, &request, provider, None, None).unwrap();
            let hwnd = preview.hwnd;
            assert!(unsafe { IsWindow(Some(hwnd)) }.as_bool());
            let assert_center = |target: (i32, i32)| {
                let deadline = Instant::now() + Duration::from_millis(250);
                loop {
                    let mut rect = RECT::default();
                    assert!(unsafe { GetWindowRect(hwnd, &mut rect) }.is_ok());
                    let center = ((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
                    if (center.0 - target.0).abs() <= 2 && (center.1 - target.1).abs() <= 2 {
                        return;
                    }
                    assert!(
                        Instant::now() < deadline,
                        "preview center {center:?} did not reach {target:?}"
                    );
                    std::thread::sleep(Duration::from_millis(5));
                }
            };
            assert_center(points[0]);
            for point in points.into_iter().skip(1) {
                cursor_x.store(point.0, Ordering::Release);
                cursor_y.store(point.1, Ordering::Release);
                assert_center(point);
            }
            drop(preview);
            assert!(!unsafe { IsWindow(Some(hwnd)) }.as_bool());
        }
        let final_count = unsafe { GetGuiResources(GetCurrentProcess(), GR_GDIOBJECTS) };
        assert_eq!(final_count, baseline, "preview cycles leaked GDI handles");
    }

    #[cfg(windows)]
    #[test]
    fn real_win32_update_layered_window_failure_is_surfaced() {
        let _serial = REAL_WIN32_TEST_LOCK.lock().unwrap();
        use windows::Win32::Foundation::{HWND, POINT, SIZE};
        let surface = PersistentSurface::new(1, 1).unwrap();
        let result = update_layered_surface(
            HWND(std::ptr::null_mut()),
            &surface,
            &[0, 0, 0, 0],
            POINT { x: 0, y: 0 },
            SIZE { cx: 1, cy: 1 },
        );
        assert!(result.is_err());
    }

    #[cfg(windows)]
    #[test]
    fn real_win32_dedicated_sta_drag_thread_cancels_without_hanging() {
        let _serial = REAL_WIN32_TEST_LOCK.lock().unwrap();
        use windows::{
            core::{implement, BOOL, HRESULT},
            Win32::{
                Foundation::{DRAGDROP_S_CANCEL, S_OK},
                System::{
                    Ole::{
                        DoDragDrop, IDropSource, IDropSource_Impl, OleInitialize, OleUninitialize,
                        DROPEFFECT,
                    },
                    SystemServices::MODIFIERKEYS_FLAGS,
                },
            },
        };

        #[implement(IDropSource)]
        struct TestDropSource;
        impl IDropSource_Impl for TestDropSource_Impl {
            fn QueryContinueDrag(&self, escape: BOOL, _: MODIFIERKEYS_FLAGS) -> HRESULT {
                if FORCE_CANCEL.load(Ordering::Acquire) || escape.as_bool() {
                    DRAGDROP_S_CANCEL
                } else {
                    S_OK
                }
            }
            fn GiveFeedback(&self, _: DROPEFFECT) -> HRESULT {
                windows::Win32::Foundation::DRAGDROP_S_USEDEFAULTCURSORS
            }
        }

        FORCE_CANCEL.store(false, Ordering::Release);
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let drag_thread = std::thread::Builder::new()
            .name("folven-test-sta-drag".to_owned())
            .spawn(move || {
                unsafe { OleInitialize(None).unwrap() };
                struct OleGuard;
                impl Drop for OleGuard {
                    fn drop(&mut self) {
                        unsafe { OleUninitialize() };
                    }
                }
                let _ole = OleGuard;
                let tid = unsafe { windows::Win32::System::Threading::GetCurrentThreadId() };
                ACTIVE_DRAG_TID.store(tid, Ordering::Release);
                let _ = started_tx.send(tid);
                let data = create_file_drop_data_object(r"C:\Temp\folven-test.png").unwrap();
                let source: IDropSource = TestDropSource.into();
                let mut effect = DROPEFFECT(0);
                let result = unsafe { DoDragDrop(&data, &source, DROPEFFECT(1), &mut effect) };
                ACTIVE_DRAG_TID.store(0, Ordering::Release);
                let _ = done_tx.send(result);
            })
            .unwrap();

        let _ = started_rx.recv_timeout(Duration::from_millis(500)).unwrap();
        std::thread::sleep(Duration::from_millis(30));
        cancel_active_drag();
        let result = done_rx.recv_timeout(Duration::from_millis(500));
        assert!(result.is_ok(), "DoDragDrop did not wake after cancellation");
        assert!(result.unwrap().is_ok());
        drag_thread.join().unwrap();
        FORCE_CANCEL.store(false, Ordering::Release);
    }

    #[test]
    fn origin_coordinate_conversion_handles_dpi_and_negative_monitors() {
        assert_eq!(client_origin_to_physical_offset(12.4, 8.6, 1.0), (12, 9));
        assert_eq!(client_origin_to_physical_offset(12.4, 8.6, 1.25), (16, 11));
        assert_eq!(client_origin_to_physical_offset(12.4, 8.6, 1.5), (19, 13));
        assert_eq!(client_origin_to_physical_offset(12.4, 8.6, 2.0), (25, 17));
        assert_eq!(
            client_origin_to_physical_offset(-120.2, -60.4, 1.5),
            (-180, -91)
        );
        assert_eq!(client_origin_to_physical_offset(10.0, 10.0, 9.0), (40, 40));
        assert_eq!(client_origin_to_physical_offset(10.0, 10.0, 0.1), (5, 5));
    }

    #[test]
    fn viewport_conversion_accounts_for_dpi_and_webview_zoom_per_axis() {
        for dpr in [1.0, 1.25, 1.5, 2.0] {
            let physical = (1600.0 * dpr, 960.0 * dpr);
            for zoom in [0.8, 1.0, 1.25] {
                let viewport = (1600.0 / zoom, 960.0 / zoom);
                let offset = client_origin_to_physical_offset_for_viewport(
                    viewport.0 * 0.25,
                    viewport.1 * 0.75,
                    dpr,
                    Some(viewport),
                    Some(physical),
                );
                let screen = (-3300 + offset.0, -1500 + offset.1);
                assert_eq!(
                    screen,
                    (-3300 + (400.0 * dpr) as i32, -1500 + (720.0 * dpr) as i32)
                );
            }
        }
        assert_eq!(
            client_origin_to_physical_offset_for_viewport(
                -100.0,
                50.0,
                1.0,
                Some((800.0, 500.0)),
                Some((1200.0, 1000.0))
            ),
            (-150, 100),
        );
        for (viewport, physical) in [
            (None, Some((1200.0, 1000.0))),
            (Some((800.0, 500.0)), None),
            (Some((0.0, 500.0)), Some((1200.0, 1000.0))),
            (Some((800.0, f64::INFINITY)), Some((1200.0, 1000.0))),
            (Some((800.0, 500.0)), Some((1200.0, -1000.0))),
        ] {
            assert_eq!(
                client_origin_to_physical_offset_for_viewport(
                    -100.0, 50.0, 1.25, viewport, physical
                ),
                (-125, 63),
            );
        }
    }

    #[test]
    fn snap_origin_rejects_stale_coordinates_and_caps_lift_distance() {
        let cursor = (-2400, -800);
        let (cx, cy) = (f64::from(cursor.0), f64::from(cursor.1));
        for dpr in [1.0, 1.25, 1.5, 2.0] {
            let near = Some((cx + 180.0 * dpr, cy));
            assert_eq!(clamp_snap_origin(near, cursor, dpr), near);
            let diagonal = Some((cx - 240.0 * dpr, cy + 320.0 * dpr));
            assert_eq!(
                clamp_snap_origin(diagonal, cursor, dpr),
                Some((cx - 108.0 * dpr, cy + 144.0 * dpr)),
            );
            assert_eq!(
                clamp_snap_origin(Some((cx + 520.0 * dpr, cy)), cursor, dpr),
                near,
            );
            for stale in [
                None,
                Some((cx + 521.0 * dpr, cy)),
                Some((f64::NAN, cy)),
                Some((cx, f64::INFINITY)),
            ] {
                let clamped = clamp_snap_origin(stale, cursor, dpr);
                assert_eq!(clamped, None);
                assert_eq!(compute_preview_center(clamped, cursor, 0.0, dpr), cursor);
            }
        }
    }

    #[test]
    fn preview_center_monotonically_reaches_cursor_without_overshoot() {
        let cursor = (-2400, -800);
        for dpr in [1.0, 1.25, 1.5, 2.0] {
            let origin = (-2400.0 - 120.0 * dpr, -800.0 + 80.0 * dpr);
            let start = (origin.0 as i32, origin.1 as i32);
            assert_eq!(
                compute_preview_center(Some(origin), cursor, 0.0, dpr),
                start
            );
            let mut last = start;
            for ms in 1..=120 {
                let center =
                    compute_preview_center(Some(origin), cursor, f64::from(ms) / 1000.0, dpr);
                assert!((last.0..=cursor.0).contains(&center.0));
                assert!((cursor.1..=last.1).contains(&center.1));
                last = center;
            }
            for elapsed in [0.12, 0.22, 1.0, f64::NAN, f64::INFINITY] {
                assert_eq!(
                    compute_preview_center(Some(origin), cursor, elapsed, dpr),
                    cursor
                );
            }
        }
        assert_eq!(
            compute_preview_center(Some((-4.7, 4.7)), (0, 0), 0.0, 1.0),
            (-4, 4)
        );
        assert_eq!(
            compute_preview_center(Some((4.2, -4.2)), (10, -10), 0.0, 1.0),
            (5, -5)
        );
        assert_eq!(
            compute_preview_center(Some((80.0, -40.0)), (0, 0), 0.06, 1.0),
            (10, -5)
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_file_drop_data_object_supports_hdrop_and_preferred_copy() {
        use windows::{
            core::w,
            Win32::{
                Foundation::S_OK,
                System::{
                    Com::{DATADIR_GET, DVASPECT_CONTENT, FORMATETC, TYMED_HGLOBAL},
                    DataExchange::RegisterClipboardFormatW,
                    Memory::{GlobalLock, GlobalUnlock},
                    Ole::{OleInitialize, OleUninitialize, ReleaseStgMedium},
                },
            },
        };
        unsafe {
            OleInitialize(None).unwrap();
        }
        struct OleTestGuard;
        impl Drop for OleTestGuard {
            fn drop(&mut self) {
                unsafe {
                    OleUninitialize();
                }
            }
        }
        let _ole = OleTestGuard;
        let dir = temp_dir("com");
        let bytes = sample_png();
        let path = write_temp_drag_png(&dir, &bytes).unwrap();
        let path_string = normalize_shell_path_str(&path.to_string_lossy());
        let data = create_file_drop_data_object(&path_string).unwrap();
        let hdrop = FORMATETC {
            cfFormat: 15,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        };
        assert_eq!(unsafe { data.QueryGetData(&hdrop) }, S_OK);
        let mut invalid = hdrop;
        invalid.cfFormat = 0x7fff;
        assert!(unsafe { data.QueryGetData(&invalid) }.is_err());
        let mut invalid = hdrop;
        invalid.dwAspect = 2;
        assert!(unsafe { data.QueryGetData(&invalid) }.is_err());
        let mut invalid = hdrop;
        invalid.lindex = 0;
        assert!(unsafe { data.QueryGetData(&invalid) }.is_err());
        let mut invalid = hdrop;
        invalid.tymed = 0;
        assert!(unsafe { data.QueryGetData(&invalid) }.is_err());
        let mut formats = [FORMATETC::default(); 2];
        let mut fetched = 0;
        let enumerator = unsafe { data.EnumFormatEtc(DATADIR_GET.0 as u32).unwrap() };
        assert_eq!(
            unsafe { enumerator.Next(&mut formats, Some(&mut fetched)) },
            S_OK
        );
        assert_eq!(fetched, 2);
        assert_eq!(formats[0].cfFormat, 15);
        unsafe {
            enumerator.Reset().unwrap();
        }
        let mut first = [FORMATETC::default(); 1];
        let mut one = 0;
        assert_eq!(unsafe { enumerator.Next(&mut first, Some(&mut one)) }, S_OK);
        assert_eq!(one, 1);
        assert_eq!(first[0].cfFormat, 15);
        unsafe {
            enumerator.Reset().unwrap();
            enumerator.Skip(1).unwrap();
        }
        let clone = unsafe { enumerator.Clone().unwrap() };
        let mut second = [FORMATETC::default(); 1];
        let mut second_count = 0;
        assert_eq!(
            unsafe { clone.Next(&mut second, Some(&mut second_count)) },
            S_OK
        );
        assert_eq!(second_count, 1);
        assert_ne!(second[0].cfFormat, 15);
        let mut medium = unsafe { data.GetData(&hdrop).unwrap() };
        let handle = unsafe { medium.u.hGlobal };
        let ptr = unsafe { GlobalLock(handle) }.cast::<u8>();
        assert!(!ptr.is_null());
        let hdrop_bytes = unsafe {
            std::slice::from_raw_parts(ptr, 20 + (path_string.encode_utf16().count() + 2) * 2)
        }
        .to_vec();
        unsafe {
            let _ = GlobalUnlock(handle);
            ReleaseStgMedium(&mut medium);
        }
        assert_eq!(
            u32::from_le_bytes(hdrop_bytes[0..4].try_into().unwrap()),
            20
        );
        assert_eq!(
            u32::from_le_bytes(hdrop_bytes[16..20].try_into().unwrap()),
            1
        );
        let units: Vec<u16> = hdrop_bytes[20..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        let decoded =
            String::from_utf16(&units[..units.iter().position(|u| *u == 0).unwrap()]).unwrap();
        assert_eq!(decoded, path_string);
        assert_eq!(&units[units.len() - 2..], &[0, 0]);
        assert!(fs::read(decoded).unwrap().starts_with(&PNG_SIGNATURE));
        let preferred = unsafe { RegisterClipboardFormatW(w!("Preferred DropEffect")) } as u16;
        let preferred_format = FORMATETC {
            cfFormat: preferred,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        };
        let mut medium = unsafe { data.GetData(&preferred_format).unwrap() };
        let handle = unsafe { medium.u.hGlobal };
        let ptr = unsafe { GlobalLock(handle) }.cast::<u32>();
        assert_eq!(unsafe { *ptr }, 1);
        unsafe {
            let _ = GlobalUnlock(handle);
            ReleaseStgMedium(&mut medium);
        }
        let _ = fs::remove_dir_all(dir);
    }
}
