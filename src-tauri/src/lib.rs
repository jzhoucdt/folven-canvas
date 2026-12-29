use serde::Serialize;
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Component, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};
#[cfg(desktop)]
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{ipc::Response, AppHandle, Manager};
#[cfg(desktop)]
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter,
};

mod deep_link;
mod local_streamer;
mod native_drag;
mod ocr_sidecar;
mod stylus_detect;
mod updater;
#[cfg(desktop)]
mod web_pane;
#[cfg(any(target_os = "windows", test))]
mod win_menu_guard;

/// A tile rectangle in raster pixels for a zero-based PDF page.
pub struct PdfTileRequest {
    pub page_index: u32,
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
}

/// Implementations can be shared with Tauri's blocking thread pool.
pub trait PdfiumTileRenderer: Send + Sync {
    type Error;

    /// Returns tightly packed RGBA pixels in row-major order.
    fn render_tile(&self, pdf: &[u8], request: PdfTileRequest) -> Result<Vec<u8>, Self::Error>;
}

/// A rectangle in the target's world coordinates.
pub struct ViewportBounds {
    pub min_x: f64,
    pub min_y: f64,
    pub max_x: f64,
    pub max_y: f64,
}

pub trait SqliteViewportChunkStore: Send + Sync {
    type Chunk;
    type Error;

    fn read_viewport_chunks(
        &self,
        target_id: &str,
        bounds: ViewportBounds,
    ) -> Result<Vec<Self::Chunk>, Self::Error>;
}

#[derive(Serialize)]
struct RuntimeCapabilities {
    pdfium: bool,
    sqlite: bool,
    tray: bool,
    updater: bool,
}

#[derive(Serialize)]
struct RuntimeInfo {
    platform: &'static str,
    version: &'static str,
    capabilities: RuntimeCapabilities,
}

#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    #[cfg(windows)]
    native_drag::cancel_active_drag();
    app.exit(0);
}

#[cfg(desktop)]
const CLOSE_ACK_TIMEOUT: Duration = Duration::from_secs(2);
#[cfg(desktop)]
const FORCE_CLOSE_WINDOW: Duration = Duration::from_secs(5);

#[cfg(desktop)]
#[derive(Default)]
struct ExitRequest {
    nonce: u64,
    acknowledged: bool,
    last_requested_at: Option<Instant>,
}

#[cfg(desktop)]
#[derive(Default)]
struct ExitGuardState(Mutex<ExitRequest>);

#[cfg(desktop)]
impl ExitGuardState {
    fn request(&self, has_main_window: bool, now: Instant) -> Option<u64> {
        if !has_main_window {
            return None;
        }

        let mut request = self.0.lock().unwrap();
        if request.last_requested_at.is_some_and(|last_request| {
            !request.acknowledged || now.duration_since(last_request) <= FORCE_CLOSE_WINDOW
        }) {
            return None;
        }

        request.nonce = request.nonce.wrapping_add(1);
        request.acknowledged = false;
        request.last_requested_at = Some(now);
        Some(request.nonce)
    }

    fn acknowledge(&self) {
        self.0.lock().unwrap().acknowledged = true;
    }

    fn should_exit_after_timeout(&self, nonce: u64) -> bool {
        let request = self.0.lock().unwrap();
        request.last_requested_at.is_some() && request.nonce == nonce && !request.acknowledged
    }
}

#[cfg(desktop)]
#[tauri::command]
fn acknowledge_app_close_request(state: tauri::State<'_, ExitGuardState>) {
    state.acknowledge();
}

#[cfg(desktop)]
fn request_graceful_exit(app: &AppHandle) {
    let window = app.get_window("main");
    let nonce = app
        .state::<ExitGuardState>()
        .request(window.is_some(), Instant::now());
    let (Some(window), Some(nonce)) = (window, nonce) else {
        exit_app(app.clone());
        return;
    };

    let target = tauri::EventTarget::window(window.label());
    if window.emit_to(target, "app-close-requested", ()).is_err() {
        exit_app(app.clone());
        return;
    }

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(CLOSE_ACK_TIMEOUT).await;
        if app
            .state::<ExitGuardState>()
            .should_exit_after_timeout(nonce)
        {
            exit_app(app);
        }
    });
}

fn validate_external_url(raw: &str) -> Result<url::Url, String> {
    if raw.chars().any(|character| character.is_ascii_control()) {
        return Err("URL must not contain control characters".to_owned());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("URL 不能为空".to_owned());
    }
    if trimmed.len() > 4096 {
        return Err("URL 长度超过限制".to_owned());
    }
    if trimmed
        .chars()
        .any(|character| character.is_ascii_control() || character.is_whitespace())
    {
        return Err("URL 不得包含控制字符或空白字符".to_owned());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "URL 格式无效".to_owned())?;
    let local_http =
        parsed.scheme() == "http" && matches!(parsed.host_str(), Some("localhost" | "127.0.0.1"));
    if parsed.scheme() != "https" && !local_http {
        return Err("外部 URL 必须使用 HTTPS".to_owned());
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err("URL 必须包含主机名".to_owned());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URL 不得包含用户凭据".to_owned());
    }
    Ok(parsed)
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let parsed = validate_external_url(&url)?;
    open_system_url(&parsed)
}

#[tauri::command]
fn open_suite_desktop_url(url: String) -> Result<(), String> {
    // Accept custom launch protocols only. Web links stay on the regular HTTPS handler.
    if url.len() > 4096 || url.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err("桌面应用链接未配置".to_owned());
    }
    let parsed = url::Url::parse(&url).map_err(|_| "桌面应用链接无效".to_owned())?;
    if !url.contains("://")
        || matches!(
            parsed.scheme(),
            "http" | "https" | "file" | "data" | "javascript" | "tauri"
        )
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("桌面应用链接无效".to_owned());
    }
    open_system_url(&parsed)
}

fn open_system_url(parsed: &url::Url) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::{
            core::{w, HSTRING},
            Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
        };
        let address = HSTRING::from(parsed.as_str());
        let result =
            unsafe { ShellExecuteW(None, w!("open"), &address, None, None, SW_SHOWNORMAL) };
        if result.0 as isize <= 32 {
            return Err("无法打开系统浏览器".to_owned());
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(parsed.as_str())
            .spawn()
            .map_err(|error| format!("无法打开系统浏览器: {error}"))?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(parsed.as_str())
            .spawn()
            .map_err(|error| format!("无法打开系统浏览器: {error}"))?;
        Ok(())
    }

    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        let _ = parsed;
        Err("当前平台不支持打开系统浏览器".to_owned())
    }
}

#[tauri::command]
fn get_runtime_info() -> RuntimeInfo {
    RuntimeInfo {
        platform: std::env::consts::OS,
        version: env!("CARGO_PKG_VERSION"),
        capabilities: RuntimeCapabilities {
            pdfium: false,
            sqlite: false,
            tray: cfg!(desktop),
            updater: cfg!(desktop),
        },
    }
}

struct TraySettings(AtomicBool);

impl Default for TraySettings {
    fn default() -> Self {
        Self(AtomicBool::new(true))
    }
}

impl TraySettings {
    fn is_enabled(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

#[tauri::command]
fn set_minimize_to_tray(enabled: bool, state: tauri::State<'_, TraySettings>) {
    state.inner().0.store(enabled, Ordering::Relaxed);
}

#[tauri::command]
fn get_minimize_to_tray(state: tauri::State<'_, TraySettings>) -> bool {
    state.is_enabled()
}

#[cfg(any(desktop, test))]
fn should_hide_to_tray_on_close(window_label: &str, minimize_to_tray: bool) -> bool {
    window_label == "main" && minimize_to_tray
}

#[cfg(desktop)]
fn reveal_main_window(app: &AppHandle) {
    if let Some(window) = app.get_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg(desktop)]
fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "打开 素幅 · Folven Canvas", true, None::<&str>)?;
    let sync = MenuItem::with_id(app, "sync", "立即同步", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "完全退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &sync, &separator, &quit])?;

    let mut tray = TrayIconBuilder::with_id("inkos-tray")
        .tooltip("素幅 · Folven Canvas · 后台同步与 P2P 加速")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => reveal_main_window(app),
            "sync" => {
                let _ = app.emit("inkos://tray-sync", ());
            }
            "quit" => {
                reveal_main_window(app);
                request_graceful_exit(app);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                }
            ) {
                reveal_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// Read up to `length` bytes from a file relative to the app's local data directory.
#[tauri::command]
async fn read_local_file_chunk(
    app: AppHandle,
    path: PathBuf,
    offset: u64,
    length: u32,
) -> Result<Response, String> {
    const MAX_CHUNK_BYTES: u32 = 8 * 1024 * 1024;

    if length > MAX_CHUNK_BYTES {
        return Err(format!(
            "Chunk length must not exceed {MAX_CHUNK_BYTES} bytes"
        ));
    }
    if path.as_os_str().is_empty()
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err("Expected a path relative to the InkOS local data directory".to_owned());
    }

    let data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|err| err.to_string())?;
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let root = data_dir.canonicalize().map_err(|err| err.to_string())?;
        let path = root
            .join(path)
            .canonicalize()
            .map_err(|err| err.to_string())?;
        if !path.starts_with(&root) || !path.is_file() {
            return Err("Expected a file inside the InkOS local data directory".to_owned());
        }

        let mut file = File::open(path).map_err(|err| err.to_string())?;
        file.seek(SeekFrom::Start(offset))
            .map_err(|err| err.to_string())?;
        let mut bytes = Vec::new();
        file.take(u64::from(length))
            .read_to_end(&mut bytes)
            .map_err(|err| err.to_string())?;
        Ok(bytes)
    })
    .await
    .map_err(|err| err.to_string())??;

    Ok(Response::new(bytes))
}

#[cfg(windows)]
struct StartupLock(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl StartupLock {
    fn acquire(identifier: &str) -> std::io::Result<Self> {
        use windows_sys::Win32::{
            Foundation::{CloseHandle, WAIT_ABANDONED, WAIT_OBJECT_0},
            System::Threading::{CreateMutexW, WaitForSingleObject, INFINITE},
        };

        let name: Vec<u16> = format!("{identifier}-startup")
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        // The single-instance plugin creates its activation window after claiming its mutex.
        // Serialize startup until that window exists so a simultaneous launch cannot miss it.
        let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
        if handle.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        if matches!(
            unsafe { WaitForSingleObject(handle, INFINITE) },
            WAIT_OBJECT_0 | WAIT_ABANDONED
        ) {
            return Ok(Self(handle));
        }
        let error = std::io::Error::last_os_error();
        unsafe { CloseHandle(handle) };
        Err(error)
    }
}

#[cfg(windows)]
impl Drop for StartupLock {
    fn drop(&mut self) {
        use windows_sys::Win32::{Foundation::CloseHandle, System::Threading::ReleaseMutex};

        unsafe {
            ReleaseMutex(self.0);
            CloseHandle(self.0);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(windows)]
    let startup_lock = StartupLock::acquire(&context.config().identifier)
        .expect("could not serialize InkOS startup");

    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _| {
        // Return from the synchronous Windows activation message before showing the window.
        let app = app.clone();
        let uri = deep_link::extract_deep_link_from_args(args);
        tauri::async_runtime::spawn(async move {
            reveal_main_window(&app);
            if let Some(uri) = uri {
                deep_link::handle_incoming_deep_link(&app, uri);
            }
        });
    }));

    #[cfg(desktop)]
    let builder = builder
        .manage(web_pane::WebPaneRegistry::default())
        .manage(ExitGuardState::default());
    let builder = builder
        .plugin(tauri_plugin_process::init())
        .manage(ocr_sidecar::LocalOcr::default())
        .manage(local_streamer::LocalStreamerState::default())
        .manage(TraySettings::default())
        .manage(deep_link::PendingDeepLink::from_env_args())
        .invoke_handler(tauri::generate_handler![
            deep_link::take_pending_deep_link,
            exit_app,
            #[cfg(desktop)]
            acknowledge_app_close_request,
            get_runtime_info,
            stylus_detect::detect_stylus_hardware,
            set_minimize_to_tray,
            get_minimize_to_tray,
            open_external_url,
            open_suite_desktop_url,
            read_local_file_chunk,
            local_streamer::register_direct_stream,
            local_streamer::unregister_direct_stream,
            native_drag::start_native_selection_drag,
            native_drag::stage_native_selection_drag,
            native_drag::begin_pointer_drag_preview,
            native_drag::move_pointer_drag_preview,
            native_drag::end_pointer_drag_preview,
            native_drag::copy_drag_png_to_clipboard,
            #[cfg(desktop)]
            web_pane::web_pane_open,
            #[cfg(desktop)]
            web_pane::web_pane_navigate,
            #[cfg(desktop)]
            web_pane::web_pane_open_external,
            #[cfg(desktop)]
            web_pane::web_pane_set_bounds,
            #[cfg(desktop)]
            web_pane::web_pane_close,
            #[cfg(desktop)]
            web_pane::web_pane_close_all,
            #[cfg(desktop)]
            web_pane::web_pane_clear_profile,
            #[cfg(desktop)]
            web_pane::web_pane_get_anchor,
            #[cfg(desktop)]
            web_pane::web_pane_seek_anchor,
            #[cfg(desktop)]
            web_pane::web_pane_capture_region,
            #[cfg(desktop)]
            web_pane::drop_png_into_web_pane,
            #[cfg(desktop)]
            web_pane::drop_png_into_any_web_pane_at_cursor,
            ocr_sidecar::run_local_ocr_cluster,
            updater::get_updater_config,
            updater::check_for_update,
            #[cfg(desktop)]
            updater::download_update,
            #[cfg(desktop)]
            updater::apply_downloaded_update,
            updater::install_update
        ]);

    #[cfg(desktop)]
    let builder = builder
        .manage(updater::StagedUpdateState::default())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            #[cfg(target_os = "windows")]
            if let Some(main_window) = app.get_window("main") {
                win_menu_guard::install(&main_window);
            }
            setup_tray(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window
                    .state::<web_pane::WebPaneRegistry>()
                    .remove_window(window.label());
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // Popouts have their own return-to-workspace close handler.
                if window.label() != "main" {
                    return;
                }
                #[cfg(windows)]
                native_drag::cancel_active_drag();
                api.prevent_close();
                let settings = window.state::<TraySettings>();
                if should_hide_to_tray_on_close(window.label(), settings.is_enabled()) {
                    let _ = window.hide();
                } else {
                    request_graceful_exit(window.app_handle());
                }
            }
        });

    let app = builder.build(context).expect("error starting InkOS");
    #[cfg(windows)]
    drop(startup_lock);
    app.run(|_, _| {});
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_external_urls_strictly() {
        assert!(validate_external_url("https://openapi.baidu.com/v1").is_ok());
        assert!(validate_external_url("http://localhost:3000/pay").is_ok());
        assert!(validate_external_url("http://127.0.0.1:8080/pay").is_ok());
        for invalid in [
            "http://openapi.baidu.com/",
            "http://evil.localhost/",
            "http://127.0.0.2/",
            "file:///C:/Windows/calc.exe",
            "javascript:alert(1)",
            "cmd:calc.exe",
            "https://user:pass@example.com/",
            "https://example.com/a\r\nb",
            "https://example.com/a b",
            "https://example.com/a\tb",
            "",
        ] {
            assert!(
                validate_external_url(invalid).is_err(),
                "accepted {invalid:?}"
            );
        }
        assert!(
            validate_external_url(&format!("https://example.com/{}", "a".repeat(4096))).is_err()
        );
    }

    #[test]
    fn main_close_behavior_follows_tray_setting() {
        let settings = TraySettings::default();
        assert!(should_hide_to_tray_on_close("main", settings.is_enabled()));
        settings.0.store(false, Ordering::Relaxed);
        assert!(!should_hide_to_tray_on_close("main", settings.is_enabled()));
    }

    #[test]
    fn popout_closes_even_when_tray_is_enabled() {
        assert!(!should_hide_to_tray_on_close("popout-abc", true));
    }

    #[cfg(desktop)]
    #[test]
    fn exit_guard_forces_exit_without_the_main_window() {
        let guard = ExitGuardState::default();
        assert_eq!(guard.request(false, Instant::now()), None);
    }

    #[cfg(desktop)]
    #[test]
    fn exit_guard_forces_exit_on_unacknowledged_timeout() {
        let guard = ExitGuardState::default();
        let now = Instant::now();
        let nonce = guard.request(true, now).unwrap();
        assert!(guard.should_exit_after_timeout(nonce));
        assert_eq!(guard.request(true, now + Duration::from_secs(6)), None);
    }

    #[cfg(desktop)]
    #[test]
    fn exit_guard_keeps_the_acknowledged_close_prompt_open() {
        let guard = ExitGuardState::default();
        let now = Instant::now();
        let nonce = guard.request(true, now).unwrap();
        guard.acknowledge();
        assert!(!guard.should_exit_after_timeout(nonce));

        let next_nonce = guard.request(true, now + Duration::from_secs(6)).unwrap();
        assert!(!guard.should_exit_after_timeout(nonce));
        assert!(guard.should_exit_after_timeout(next_nonce));
    }

    #[cfg(desktop)]
    #[test]
    fn exit_guard_forces_exit_on_a_second_click_within_five_seconds() {
        let guard = ExitGuardState::default();
        let now = Instant::now();
        guard.request(true, now).unwrap();
        guard.acknowledge();
        assert_eq!(guard.request(true, now + Duration::from_secs(4)), None);
    }
}
