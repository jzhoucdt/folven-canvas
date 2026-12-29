//! Desktop study panes are child webviews. Remote content never receives IPC
//! privileges. Application webviews address their own panes, and selection
//! drops can target the visible pane under the cursor.
use crate::{net_policy, platform};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{
    ipc::Channel,
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
    LogicalPosition, LogicalSize, Manager, State, Webview, WebviewUrl,
};
use url::Url;

const FULLSCREEN_LOCK: &str = r#"
(() => {
  // Emulate fullscreen in the document viewport, including embedded players.
  let active, previous;
  const change = () => document.dispatchEvent(new Event('fullscreenchange'));
  async function exit() {
    if (!active) return;
    if (previous === null) active.removeAttribute('style');
    else active.setAttribute('style', previous);
    active = null;
    change();
  }
  async function enter() {
    await exit();
    active = this;
    previous = this.getAttribute('style');
    for (const [property, value] of Object.entries({
      position:'fixed', inset:'0', width:'100vw', height:'100vh',
      'max-width':'none', 'max-height':'none', 'z-index':'2147483647'
    })) this.style.setProperty(property, value, 'important');
    change();
  }
  for (const key of ['requestFullscreen','webkitRequestFullscreen','webkitRequestFullScreen'])
    Object.defineProperty(Element.prototype, key, {value:enter, configurable:false, writable:false});
  for (const key of ['webkitEnterFullscreen','webkitEnterFullScreen'])
    Object.defineProperty(HTMLVideoElement.prototype, key, {value:enter, configurable:false, writable:false});
  for (const key of ['exitFullscreen','webkitExitFullscreen','webkitCancelFullScreen'])
    Object.defineProperty(Document.prototype, key, {value:exit});
  for (const key of ['fullscreenElement','webkitFullscreenElement'])
    Object.defineProperty(Document.prototype, key, {get:() => active || null});
  window.addEventListener('keydown', e => {
    if (e.key === 'F11') e.preventDefault();
    if (e.key === 'Escape') exit();
  }, true);
})();
"#;

fn validate_url(raw: &str) -> Result<Url, String> {
    if net_policy::has_control_or_backslash(raw) {
        return Err("Invalid characters in web pane address".into());
    }
    Url::parse(raw)
        .ok()
        .filter(net_policy::is_public_http_url)
        .ok_or_else(|| "Expected a public HTTP(S) URL".into())
}

fn redirect_popup(
    closing: &AtomicBool,
    url: Url,
    navigate: impl FnOnce(Url),
) -> NewWindowResponse<tauri::Wry> {
    if closing.load(Ordering::SeqCst) {
        return NewWindowResponse::Deny;
    }
    if net_policy::is_public_http_url(&url) {
        navigate(url);
    }
    NewWindowResponse::Deny
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum NavigationAction {
    Back,
    Forward,
    Reload,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NavigationState {
    url: String,
    #[cfg(windows)]
    can_go_back: bool,
    #[cfg(windows)]
    can_go_forward: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
pub(crate) struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Bounds {
    fn hidden(self) -> bool {
        self.width == 0.0 || self.height == 0.0
    }

    fn validate(self) -> Result<Self, String> {
        if [self.x, self.y, self.width, self.height]
            .into_iter()
            .all(|n| (0.0..=65536.0).contains(&n))
        {
            Ok(self)
        } else {
            Err("Invalid web pane bounds".into())
        }
    }

    fn position(self) -> LogicalPosition<f64> {
        LogicalPosition::new(self.x, self.y)
    }

    fn size(self) -> LogicalSize<f64> {
        LogicalSize::new(self.width, self.height)
    }

    fn region(self, region: Option<Self>) -> Result<Self, String> {
        let rect = region
            .unwrap_or(Self {
                x: 0.,
                y: 0.,
                ..self
            })
            .validate()?;
        if rect.hidden() || rect.x + rect.width > self.width || rect.y + rect.height > self.height {
            return Err("Capture is outside the visible pane".into());
        }
        Ok(rect)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Anchor {
    url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    timestamp_sec: Option<f64>,
    #[serde(default)]
    scroll_y: f64,
}

impl Anchor {
    fn validate(&self) -> Result<Url, String> {
        if self.timestamp_sec.is_some_and(|t| !t.is_finite() || t < 0.)
            || !self.scroll_y.is_finite()
            || self.scroll_y < 0.
        {
            return Err("Invalid playback position".into());
        }
        validate_url(&self.url)
    }

    fn script(&self) -> String {
        // Only finite numeric literals enter the script. Wait for lazy players
        // and late page layout after a cross-page jump.
        let time = self
            .timestamp_sec
            .map_or_else(|| "null".into(), |value| value.to_string());
        format!(
            r#"(() => {{
          const time = {time}, y = {scroll}, started = Date.now();
          clearTimeout(window.__inkosSeek);
          let scrolled = false, played = time === null;
          function apply() {{
            if (!scrolled) {{
              window.scrollTo(0, y);
              scrolled = Math.abs(window.scrollY - y) < 1;
            }}
            const video = document.querySelector('video');
            if (!played && video && video.readyState >= 1) {{
              video.currentTime = time;
              video.play().catch(() => {{}});
              played = true;
            }}
            if (!(played && scrolled) && Date.now() - started < 15000)
              window.__inkosSeek = setTimeout(apply, 200);
          }}
          apply();
        }})()"#,
            scroll = self.scroll_y
        )
    }
}

#[derive(Clone)]
struct Pane {
    label: String,
    bounds: Bounds,
    #[cfg(windows)]
    owner_hwnd: Option<usize>,
    profile_id: String,
    page: Arc<Mutex<PageState>>,
    closing: Arc<AtomicBool>,
    #[cfg(windows)]
    history_tokens: Arc<Mutex<Option<HistoryTokens>>>,
}

impl Pane {
    fn is_drop_candidate(&self) -> bool {
        !self.bounds.hidden() && !self.closing.load(Ordering::SeqCst)
    }
}

#[cfg(windows)]
struct HistoryTokens {
    history: i64,
    source: i64,
}

#[derive(Default)]
struct PageState {
    loaded: bool,
    pending: Option<Anchor>,
}

impl PageState {
    fn finish(&mut self, loaded: &Url) -> Option<Anchor> {
        self.loaded = true;
        if self
            .pending
            .as_ref()
            .is_some_and(|anchor| anchor.url == loaded.as_str())
        {
            self.pending.take()
        } else {
            None
        }
    }
}

type PaneKey = (String, String);

#[derive(Default)]
pub(crate) struct WebPaneRegistry {
    panes: Mutex<HashMap<PaneKey, Pane>>,
    lifecycle: tokio::sync::Mutex<()>,
}

fn fnv1a_64(bytes: &[u8], seed: u64) -> u64 {
    let mut hash = seed;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn profile_id(scope: Option<&str>) -> String {
    let Some(raw) = scope.map(str::trim).filter(|s| !s.is_empty()) else {
        return "local".into();
    };
    let a = fnv1a_64(raw.as_bytes(), 0xcbf29ce484222325);
    let b = fnv1a_64(raw.as_bytes(), 0x84222325cbf29ce4);
    format!("acct-{a:016x}{b:016x}")
}

fn web_panes_root(webview: &Webview) -> Result<PathBuf, String> {
    let base = webview.path().app_local_data_dir().map_err(message)?;
    Ok(base.join("web-panes"))
}

impl WebPaneRegistry {
    fn insert(&self, key: PaneKey, bounds: Bounds, profile_id: String) -> Result<Pane, String> {
        let mut panes = self.panes.lock().unwrap();
        if panes.contains_key(&key) {
            return Err("Web pane is already open".into());
        }
        let pane = Pane {
            label: format!("study-{}-{}", key.0, key.1),
            bounds,
            #[cfg(windows)]
            owner_hwnd: None,
            profile_id,
            page: Arc::default(),
            closing: Arc::new(AtomicBool::new(false)),
            #[cfg(windows)]
            history_tokens: Arc::default(),
        };
        panes.insert(key, pane.clone());
        Ok(pane)
    }

    fn take_window(&self, label: &str) -> Vec<Pane> {
        self.take_panes(|(owner, _), _| owner == label)
    }

    fn take_profile(&self, target_profile: Option<&str>) -> Vec<Pane> {
        self.take_panes(|_, pane| target_profile.is_none_or(|id| pane.profile_id == id))
    }

    fn take_panes(&self, matches: impl Fn(&PaneKey, &Pane) -> bool) -> Vec<Pane> {
        self.panes
            .lock()
            .unwrap()
            .extract_if(|key, pane| matches(key, pane))
            .map(|(_, pane)| {
                pane.closing.store(true, Ordering::SeqCst);
                pane
            })
            .collect()
    }

    #[cfg(any(test, not(windows)))]
    fn drop_candidates(&self) -> Vec<(String, Pane)> {
        self.panes
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, pane)| pane.is_drop_candidate())
            .map(|((owner, _), pane)| (owner.clone(), pane.clone()))
            .collect()
    }

    #[cfg(windows)]
    fn pane_at_windows_position(
        &self,
        root: usize,
        cursor: (f64, f64),
        origin: (f64, f64),
        scale: f64,
    ) -> Option<(String, String, (f64, f64))> {
        // OLE calls this on its drag thread. This lock only guards in-memory data.
        let panes = self.panes.lock().ok()?;
        panes.iter().find_map(|((owner, _), pane)| {
            if pane.owner_hwnd != Some(root) || !pane.is_drop_candidate() {
                return None;
            }
            let local = pane_position(cursor, origin, pane.bounds, scale)?;
            Some((owner.clone(), pane.label.clone(), local))
        })
    }

    fn get(&self, key: &PaneKey) -> Result<Pane, String> {
        self.panes
            .lock()
            .unwrap()
            .get(key)
            .cloned()
            .ok_or_else(|| "Web pane is closed".into())
    }

    fn get_for_owner_and_label(&self, owner: &str, label: &str) -> Result<Pane, String> {
        self.panes
            .lock()
            .unwrap()
            .iter()
            .find(|((pane_owner, pane_id), pane)| {
                pane_owner == owner && (pane.label == label || pane_id == label)
            })
            .map(|(_, pane)| pane.clone())
            .ok_or_else(|| "Web pane is closed".into())
    }

    fn remove(&self, key: &PaneKey) {
        if let Some(pane) = self.panes.lock().unwrap().remove(key) {
            pane.closing.store(true, Ordering::SeqCst);
        }
    }

    pub(crate) fn remove_window(&self, label: &str) {
        self.take_window(label);
    }
}

fn pane_key(owner: &Webview, pane_id: String) -> Result<PaneKey, String> {
    let label = owner.label();
    if !(label == "main" || label.starts_with("popout-"))
        || label != owner.window().label()
        || pane_id.is_empty()
        || pane_id.len() > 128
        || !pane_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return Err("Invalid web pane owner or ID".into());
    }
    Ok((label.to_owned(), pane_id))
}

fn child(owner: &Webview, pane: &Pane) -> Result<Webview, String> {
    owner
        .get_webview(&pane.label)
        .ok_or_else(|| "Missing child webview".into())
}

fn message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn build_drop_png_script(png_base64: &str, local_x: f64, local_y: f64) -> Result<String, String> {
    if png_base64.is_empty()
        || !png_base64
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
        || base64::Engine::decode(&base64::engine::general_purpose::STANDARD, png_base64).is_err()
        || !local_x.is_finite()
        || !local_y.is_finite()
        || local_x < 0.0
        || local_y < 0.0
    {
        return Err("Invalid PNG drop data".into());
    }
    let encoded = serde_json::to_string(png_base64).map_err(message)?;
    let x = local_x.to_string();
    let y = local_y.to_string();
    Ok(format!(
        r#"(async () => {{
  const base64 = {encoded};
  const x = {x}, y = {y};
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  const file = new File([bytes], 'folven-selection.png', {{ type: 'image/png' }});
  const makeTransfer = () => {{
    const transfer = new DataTransfer();
    transfer.items.add(file);
    return transfer;
  }};
  const hit = document.elementFromPoint(x, y) || document.activeElement || document.body;
  const fileInputFor = element => {{
    if (element?.matches?.('input[type="file"]')) return element;
    const label = element?.closest?.('label');
    if (!label) return null;
    if (label.control?.matches?.('input[type="file"]')) return label.control;
    return label.querySelector('input[type="file"]');
  }};
  const input = fileInputFor(hit);
  if (input) {{
    input.files = makeTransfer().files;
    input.dispatchEvent(new Event('input', {{ bubbles: true }}));
    input.dispatchEvent(new Event('change', {{ bubbles: true }}));
    return;
  }}
  const rich = '[contenteditable="true"], [contenteditable=""], .ql-editor, [role="textbox"]:not(input):not(textarea)';
  const editable = rich + ', textarea, input:not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"])';
  const visible = element => !!element?.getClientRects().length &&
    (!element.checkVisibility || element.checkVisibility({{ visibilityProperty: true, opacityProperty: true }}));
  const findVisible = selector => Array.from(document.querySelectorAll(selector)).find(visible);
  const active = document.activeElement;
  const activeEditor = active?.matches(editable) && visible(active) ? active : null;
  const hitEditor = hit.closest?.(editable);
  const richEditor = activeEditor?.matches(rich) ? activeEditor : findVisible(rich);
  const geminiEditor = location.hostname === 'gemini.google.com'
    ? findVisible('.ql-editor') || richEditor : null;
  const dropZone = hit.closest?.('canvas, [data-dropzone]');
  const pasteFirst = geminiEditor || (visible(hitEditor) ? hitEditor : null) || (!dropZone && richEditor);
  const dispatchHandled = async (element, event) => {{
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'), input => [input, input.files]);
    let changed = false;
    const observer = new MutationObserver(() => {{ changed = true; }});
    observer.observe(document, {{ subtree: true, childList: true, characterData: true }});
    try {{
      element.dispatchEvent(event);
      if (event.defaultPrevented) return true;
      await Promise.resolve();
      return changed || observer.takeRecords().length > 0 || inputs.some(([input, files]) => input.files !== files);
    }} finally {{
      observer.disconnect();
    }}
  }};
  const paste = target => {{
    target.focus({{ preventScroll: true }});
    const pasteDt = makeTransfer();
    const pasteEvent = new ClipboardEvent('paste', {{ bubbles: true, cancelable: true, clipboardData: pasteDt }});
    if (!pasteEvent.clipboardData) Object.defineProperty(pasteEvent, 'clipboardData', {{ value: pasteDt }});
    return dispatchHandled(target, pasteEvent);
  }};
  // Gemini attaches via its composer even when its paste listener does not cancel the event.
  if (pasteFirst && (await paste(pasteFirst) || pasteFirst === geminiEditor)) return;
  const dropDt = makeTransfer();
  hit.dispatchEvent(new DragEvent('dragenter', {{ bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dropDt }}));
  hit.dispatchEvent(new DragEvent('dragover', {{ bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dropDt }}));
  const dropEvent = new DragEvent('drop', {{ bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dropDt }});
  const pasteFallback = !pasteFirst && (activeEditor || richEditor || findVisible('textarea'));
  if (!pasteFallback) {{
    hit.dispatchEvent(dropEvent);
    return;
  }}
  if (!(await dispatchHandled(hit, dropEvent))) await paste(pasteFallback);
}})()"#
    ))
}

#[tauri::command]
pub(crate) async fn drop_png_into_web_pane(
    webview: Webview,
    registry: State<'_, WebPaneRegistry>,
    label: String,
    staged_id: String,
    local_x: f64,
    local_y: f64,
) -> Result<(), String> {
    if !local_x.is_finite() || !local_y.is_finite() || local_x < 0.0 || local_y < 0.0 {
        return Err("Invalid web pane drop coordinates".into());
    }
    let _guard = registry.lifecycle.lock().await;
    let pane = registry.get_for_owner_and_label(webview.window().label(), &label)?;
    if !pane.is_drop_candidate() {
        return Err("Web pane is not visible".into());
    }
    let view = child(&webview, &pane)?;
    inject_staged_png(&view, &staged_id, (local_x, local_y)).await
}

async fn inject_staged_png(
    view: &Webview,
    staged_id: &str,
    (local_x, local_y): (f64, f64),
) -> Result<(), String> {
    let (path, png_bytes) = crate::native_drag::get_staged_file(staged_id)
        .ok_or_else(|| "Staged selection is unavailable".to_owned())?;
    let encoded = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &png_bytes);
    let script = build_drop_png_script(&encoded, local_x, local_y)?;
    #[cfg(windows)]
    {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            crate::native_drag::copy_png_and_file_to_clipboard(&path, &png_bytes)
        })
        .await;
    }
    #[cfg(not(windows))]
    let _ = path;
    view.eval(&script).map_err(message)
}

fn physical_to_pane_position(
    (cursor_x, cursor_y): (f64, f64),
    (left, top, right, bottom): (f64, f64, f64, f64),
    scale: f64,
) -> Option<(f64, f64)> {
    if ![cursor_x, cursor_y, left, top, right, bottom, scale]
        .into_iter()
        .all(f64::is_finite)
        || scale <= 0.0
        || !(left..right).contains(&cursor_x)
        || !(top..bottom).contains(&cursor_y)
    {
        return None;
    }
    Some(((cursor_x - left) / scale, (cursor_y - top) / scale))
}

#[cfg(windows)]
pub(crate) fn windows_web_pane_at_point(
    registry: &WebPaneRegistry,
    point: windows::Win32::Foundation::POINT,
) -> Option<(String, String, (f64, f64))> {
    use windows::Win32::{
        Foundation::POINT,
        Graphics::Gdi::ClientToScreen,
        UI::{
            HiDpi::GetDpiForWindow,
            WindowsAndMessaging::{
                GetAncestor, IsIconic, IsWindowVisible, WindowFromPoint, GA_ROOT,
            },
        },
    };
    let _dpi = crate::native_drag::DpiAwarenessGuard::per_monitor_v2();
    let hit = unsafe { WindowFromPoint(point) };
    let root = unsafe { GetAncestor(hit, GA_ROOT) };
    let root = if root.0.is_null() { hit } else { root };
    let mut origin = POINT::default();
    if root.0.is_null()
        || !unsafe { IsWindowVisible(root) }.as_bool()
        || unsafe { IsIconic(root) }.as_bool()
        || !unsafe { ClientToScreen(root, &mut origin) }.as_bool()
    {
        return None;
    }
    let scale = f64::from(unsafe { GetDpiForWindow(root) }) / 96.0;
    let cursor = (f64::from(point.x), f64::from(point.y));
    let origin = (f64::from(origin.x), f64::from(origin.y));

    registry.pane_at_windows_position(root.0 as usize, cursor, origin, scale)
}

fn pane_position(
    cursor: (f64, f64),
    origin: (f64, f64),
    bounds: Bounds,
    scale: f64,
) -> Option<(f64, f64)> {
    let left = origin.0 + bounds.x * scale;
    let top = origin.1 + bounds.y * scale;
    let rect = (
        left,
        top,
        left + bounds.width * scale,
        top + bounds.height * scale,
    );
    physical_to_pane_position(cursor, rect, scale)
}

fn web_pane_at_cursor(
    webview: &Webview,
    registry: &WebPaneRegistry,
    screen: Option<(f64, f64)>,
) -> Option<(tauri::Window, Webview, (f64, f64))> {
    let screen = screen.filter(|(x, y)| x.is_finite() && y.is_finite());
    #[cfg(windows)]
    {
        use windows::Win32::{Foundation::POINT, UI::WindowsAndMessaging::GetCursorPos};
        let _dpi = crate::native_drag::DpiAwarenessGuard::per_monitor_v2();
        let point = if let Some((x, y)) = screen {
            POINT {
                x: x.round() as i32,
                y: y.round() as i32,
            }
        } else {
            let mut point = POINT::default();
            unsafe { GetCursorPos(&mut point) }.ok()?;
            point
        };
        let (owner_label, pane_label, local) = windows_web_pane_at_point(registry, point)?;
        let owner = webview.app_handle().get_window(&owner_label)?;
        let view = webview.get_webview(&pane_label)?;
        Some((owner, view, local))
    }
    #[cfg(not(windows))]
    {
        let screen = screen?;
        registry
            .drop_candidates()
            .into_iter()
            .filter_map(|(owner_label, pane)| {
                let owner = webview.app_handle().get_window(&owner_label)?;
                if !owner.is_visible().ok()? || owner.is_minimized().ok()? {
                    return None;
                }
                let scale = owner.scale_factor().ok()?;
                let position = owner.inner_position().ok()?;
                let cursor = (screen.0 * scale, screen.1 * scale);
                let origin = (f64::from(position.x), f64::from(position.y));
                let local = pane_position(cursor, origin, pane.bounds, scale)?;
                let view = child(webview, &pane).ok()?;
                Some((owner, view, local))
            })
            .max_by_key(|(owner, _, _)| owner.is_focused().unwrap_or(false))
    }
}

#[tauri::command]
pub(crate) async fn drop_png_into_any_web_pane_at_cursor(
    webview: Webview,
    registry: State<'_, WebPaneRegistry>,
    staged_id: String,
    screen_x: Option<f64>,
    screen_y: Option<f64>,
) -> Result<bool, String> {
    if webview.label() != webview.window().label() {
        return Err("Invalid web pane owner".into());
    }
    let _guard = registry.lifecycle.lock().await;
    let Some((owner, view, local)) =
        web_pane_at_cursor(&webview, &registry, screen_x.zip(screen_y))
    else {
        return Ok(false);
    };
    if owner.label() != webview.window().label() {
        let _ = owner.set_focus();
    }
    inject_staged_png(&view, &staged_id, local).await?;
    Ok(true)
}

async fn teardown_pane(view: &Webview, pane: &Pane) -> Result<(), String> {
    pane.closing.store(true, Ordering::SeqCst);
    #[cfg(windows)]
    history::unwatch(view, pane).await;
    view.close().map_err(message)
}

fn navigate(view: &Webview, pane: &Pane, url: Url) -> Result<(), String> {
    pane.page.lock().unwrap().pending = None;
    view.navigate(url).map_err(message)
}

#[tauri::command]
pub(crate) async fn web_pane_open(
    webview: Webview,
    registry: State<'_, WebPaneRegistry>,
    pane_id: String,
    url: String,
    bounds: Bounds,
    on_navigation: Channel<NavigationState>,
    profile_scope: Option<String>,
) -> Result<(), String> {
    let url = validate_url(&url)?;
    let key = pane_key(&webview, pane_id)?;
    let bounds = bounds.validate()?;
    if bounds.hidden() {
        return Err("Web pane has no visible area".into());
    }
    let profile = profile_id(profile_scope.as_deref());
    #[cfg(windows)]
    let owner_hwnd = webview.window().hwnd().map_err(message)?.0 as usize;
    let data_dir = web_panes_root(&webview)?.join(&profile);
    std::fs::create_dir_all(&data_dir).map_err(message)?;
    let _guard = registry.lifecycle.lock().await;
    let pane = registry.insert(key.clone(), bounds, profile)?;
    let owner = webview.clone();
    let popup_pane = pane.clone();
    let navigation_closing = Arc::clone(&pane.closing);
    let page_pane = pane.clone();
    let builder = WebviewBuilder::new(pane.label.clone(), WebviewUrl::External(url))
        .disable_drag_drop_handler()
        .data_directory(data_dir)
        .on_navigation(move |url| {
            !navigation_closing.load(Ordering::SeqCst) && net_policy::is_public_http_url(url)
        })
        .on_new_window(move |url, _| {
            redirect_popup(&popup_pane.closing, url, |destination| {
                if let Ok(view) = child(&owner, &popup_pane) {
                    let _ = navigate(&view, &popup_pane, destination);
                }
            })
        })
        .initialization_script_for_all_frames(FULLSCREEN_LOCK)
        .on_page_load(move |view, payload| {
            if page_pane.closing.load(Ordering::SeqCst) {
                return;
            }
            if matches!(payload.event(), PageLoadEvent::Finished) {
                #[cfg(not(windows))]
                if net_policy::is_public_http_url(payload.url()) {
                    let _ = on_navigation.send(NavigationState {
                        url: payload.url().to_string(),
                    });
                }
                let pending = page_pane.page.lock().unwrap().finish(payload.url());
                if let Some(anchor) = pending {
                    let _ = view.eval(anchor.script());
                }
            } else {
                page_pane.page.lock().unwrap().loaded = false;
            }
        });
    let view = webview
        .window()
        .add_child(builder, bounds.position(), bounds.size())
        .map_err(|error| {
            registry.remove(&key);
            message(error)
        })?;
    #[cfg(windows)]
    if let Some(entry) = registry.panes.lock().unwrap().get_mut(&key) {
        entry.owner_hwnd = Some(owner_hwnd);
    }
    #[cfg(windows)]
    if let Err(error) = history::watch(&view, &pane, on_navigation).await {
        let _ = teardown_pane(&view, &pane).await;
        registry.remove(&key);
        return Err(error);
    }
    #[cfg(not(windows))]
    let _ = view;
    Ok(())
}

#[tauri::command]
pub(crate) async fn web_pane_navigate(
    webview: Webview,
    registry: State<'_, WebPaneRegistry>,
    pane_id: String,
    url: Option<String>,
    action: Option<NavigationAction>,
) -> Result<(), String> {
    let pane = registry.get(&pane_key(&webview, pane_id)?)?;
    let view = child(&webview, &pane)?;
    let action = match (url, action) {
        (Some(url), None) => return navigate(&view, &pane, validate_url(&url)?),
        (None, Some(action)) => action,
        _ => return Err("Expected exactly one web pane destination or action".into()),
    };
    pane.page.lock().unwrap().pending = None;
    if matches!(action, NavigationAction::Reload) {
        return view.reload().map_err(message);
    }
    let back = matches!(action, NavigationAction::Back);
    #[cfg(windows)]
    return history::step(&view, back).await;
    #[cfg(not(windows))]
    view.eval(if back {
        "history.back()"
    } else {
        "history.forward()"
    })
    .map_err(message)
}

#[tauri::command]
pub(crate) async fn web_pane_open_external(
    webview: Webview,
    registry: State<'_, WebPaneRegistry>,
    pane_id: String,
) -> Result<(), String> {
    let pane = registry.get(&pane_key(&webview, pane_id)?)?;
    let current = child(&webview, &pane)?.url().map_err(message)?;
    tauri::async_runtime::spawn_blocking(move || {
        open_current_url(&current, platform::open_system_url)
    })
        .await
        .map_err(message)?
}

fn open_current_url(
    current: &Url,
    open: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    if !net_policy::is_public_http_url(current) {
        return Err("Expected a public HTTP(S) URL".into());
    }
    open(current.as_str())
}

#[tauri::command]
pub(crate) async fn web_pane_set_bounds(
    webview: Webview,
    registry: State<'_, WebPaneRegistry>,
    pane_id: String,
    bounds: Bounds,
) -> Result<(), String> {
    let bounds = bounds.validate()?;
    let key = pane_key(&webview, pane_id)?;
    let _guard = registry.lifecycle.lock().await;
    let pane = registry.get(&key)?;
    let view = child(&webview, &pane)?;
    if bounds.hidden() {
        view.hide().map_err(message)?;
        parking::suspend_webview(&view);
    } else {
        view.set_position(bounds.position()).map_err(message)?;
        view.set_size(bounds.size()).map_err(message)?;
        if pane.bounds.hidden() {
            view.show().map_err(message)?;
            parking::resume_webview(&view);
        }
    }
    if let Some(entry) = registry.panes.lock().unwrap().get_mut(&key) {
        entry.bounds = bounds;
    }
    Ok(())
}

#[cfg(target_os = "windows")]
mod parking {
    use super::*;
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::ICoreWebView2_3, TrySuspendCompletedHandler,
    };
    use windows_core::Interface;

    pub(super) fn suspend_webview(view: &Webview) {
        let result = view.with_webview(|webview| unsafe {
            let Ok(core) = webview.controller().CoreWebView2() else {
                return;
            };
            let Ok(core) = core.cast::<ICoreWebView2_3>() else {
                return;
            };
            let handler = TrySuspendCompletedHandler::create(Box::new(|status, suspended| {
                let _ = (status, suspended);
                Ok(())
            }));
            let _ = core.TrySuspend(&handler);
        });
        let _ = result;
    }

    pub(super) fn resume_webview(view: &Webview) {
        let result = view.with_webview(|webview| unsafe {
            let Ok(core) = webview.controller().CoreWebView2() else {
                return;
            };
            let Ok(core) = core.cast::<ICoreWebView2_3>() else {
                return;
            };
            let _ = core.Resume();
        });
        let _ = result;
    }
}

#[cfg(not(target_os = "windows"))]
mod parking {
    use super::Webview;

    pub(super) fn suspend_webview(_view: &Webview) {}
    pub(super) fn resume_webview(_view: &Webview) {}
}

#[tauri::command]
pub(crate) async fn web_pane_close(
    webview: Webview,
    registry: State<'_, WebPaneRegistry>,
    pane_id: String,
) -> Result<(), String> {
    let key = pane_key(&webview, pane_id)?;
    let _guard = registry.lifecycle.lock().await;
    if let Ok(pane) = registry.get(&key) {
        if let Ok(view) = child(&webview, &pane) {
            teardown_pane(&view, &pane).await?;
        }
        registry.remove(&key);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn web_pane_close_all(
    webview: Webview,
    registry: State<'_, WebPaneRegistry>,
) -> Result<(), String> {
    let _guard = registry.lifecycle.lock().await;
    let removed = registry.take_window(webview.label());
    for pane in removed {
        if let Ok(view) = child(&webview, &pane) {
            let _ = teardown_pane(&view, &pane).await;
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn web_pane_clear_profile(
    webview: Webview,
    registry: State<'_, WebPaneRegistry>,
    profile_scope: Option<String>,
) -> Result<(), String> {
    let root = web_panes_root(&webview)?;
    let target = profile_scope.as_deref().map(|raw| profile_id(Some(raw)));
    let _guard = registry.lifecycle.lock().await;
    let panes = registry.take_profile(target.as_deref());
    for pane in panes {
        if let Some(view) = webview.app_handle().get_webview(&pane.label) {
            let _ = view.clear_all_browsing_data();
            let _ = teardown_pane(&view, &pane).await;
        }
    }
    let dir = match target {
        Some(id) => root.join(id),
        None => root,
    };
    if dir.exists() {
        let _ = std::fs::remove_dir_all(&dir);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn web_pane_get_anchor(
    webview: Webview,
    registry: State<'_, WebPaneRegistry>,
    pane_id: String,
) -> Result<Anchor, String> {
    let pane = registry.get(&pane_key(&webview, pane_id)?)?;
    let view = child(&webview, &pane)?;
    let (send, mut receive) = tokio::sync::mpsc::channel(1);
    view.eval_with_callback(
        r#"({url:location.href,scrollY:Math.max(0,window.scrollY),timestampSec:document.querySelector('video')?.currentTime})"#,
        move |result| { let _ = send.try_send(result); },
    ).map_err(message)?;
    let value = tokio::time::timeout(Duration::from_secs(5), receive.recv())
        .await
        .map_err(message)?
        .ok_or("Page closed while reading anchor")?;
    let anchor: Anchor = serde_json::from_str(&value).map_err(message)?;
    if anchor.validate()? != view.url().map_err(message)? {
        return Err("Page changed while reading anchor".into());
    }
    Ok(anchor)
}

#[tauri::command]
pub(crate) async fn web_pane_seek_anchor(
    webview: Webview,
    registry: State<'_, WebPaneRegistry>,
    pane_id: String,
    mut anchor: Anchor,
) -> Result<(), String> {
    let url = anchor.validate()?;
    let pane = registry.get(&pane_key(&webview, pane_id)?)?;
    let view = child(&webview, &pane)?;
    anchor.url = url.to_string();
    let current = view.url().map_err(message)?;
    if current[..url::Position::AfterQuery] == url[..url::Position::AfterQuery] {
        // Fragment-only navigations need not emit a page load event.
        if current != url {
            view.navigate(url).map_err(message)?;
        }
        // A freshly mounted pane may already have the destination URL while
        // its script context is still being replaced by the loaded document.
        let mut page = pane.page.lock().unwrap();
        if !page.loaded {
            page.pending = Some(anchor);
            return Ok(());
        }
        page.pending = None;
        drop(page);
        return view.eval(anchor.script()).map_err(message);
    }
    pane.page.lock().unwrap().pending = Some(anchor);
    view.navigate(url).map_err(|error| {
        pane.page.lock().unwrap().pending = None;
        message(error)
    })
}

#[tauri::command]
pub(crate) async fn web_pane_capture_region(
    webview: Webview,
    registry: State<'_, WebPaneRegistry>,
    pane_id: String,
    region: Option<Bounds>,
) -> Result<String, String> {
    let pane = registry.get(&pane_key(&webview, pane_id)?)?;
    let rect = pane.bounds.region(region)?;
    let view = child(&webview, &pane)?;
    #[cfg(windows)]
    return capture::preview(view, pane.bounds, rect).await;
    #[cfg(not(windows))]
    {
        let _ = (view, rect);
        Err("Region capture requires Windows WebView2".into())
    }
}

#[cfg(windows)]
mod history {
    use super::*;
    use webview2_com::{
        take_pwstr, HistoryChangedEventHandler, Microsoft::Web::WebView2::Win32::ICoreWebView2,
        SourceChangedEventHandler,
    };
    use windows::core::{Result as ComResult, BOOL, PWSTR};

    async fn with_core(
        view: &Webview,
        work: impl FnOnce(ICoreWebView2) -> ComResult<()> + Send + 'static,
    ) -> Result<(), String> {
        let (send, receive) = tokio::sync::oneshot::channel();
        view.with_webview(move |webview| {
            let core = unsafe { webview.controller().CoreWebView2() };
            let _ = send.send(core.and_then(work).map_err(message));
        })
        .map_err(message)?;
        tokio::time::timeout(Duration::from_secs(5), receive)
            .await
            .map_err(message)?
            .map_err(message)?
    }

    fn publish(core: &ICoreWebView2, channel: &Channel<NavigationState>) -> ComResult<()> {
        let mut source = PWSTR::null();
        let mut back = BOOL::default();
        let mut forward = BOOL::default();
        unsafe { core.Source(&mut source)? };
        let Ok(url) = validate_url(&take_pwstr(source)) else {
            return Ok(());
        };
        unsafe {
            core.CanGoBack(&mut back)?;
            core.CanGoForward(&mut forward)?;
        }
        let _ = channel.send(NavigationState {
            url: url.to_string(),
            can_go_back: back.as_bool(),
            can_go_forward: forward.as_bool(),
        });
        Ok(())
    }

    pub(super) async fn watch(
        view: &Webview,
        pane: &Pane,
        channel: Channel<NavigationState>,
    ) -> Result<(), String> {
        let closing = Arc::clone(&pane.closing);
        let tokens = Arc::clone(&pane.history_tokens);
        with_core(view, move |core| {
            if closing.load(Ordering::SeqCst) {
                return Ok(());
            }
            let history = channel.clone();
            let source = channel.clone();
            let history_closing = Arc::clone(&closing);
            let source_closing = Arc::clone(&closing);
            let mut registered = HistoryTokens {
                history: 0,
                source: 0,
            };
            unsafe {
                core.add_HistoryChanged(
                    &HistoryChangedEventHandler::create(Box::new(move |sender, _| {
                        if history_closing.load(Ordering::SeqCst) {
                            return Ok(());
                        }
                        if let Some(sender) = sender {
                            publish(&sender, &history)?;
                        }
                        Ok(())
                    })),
                    &mut registered.history,
                )?;
                if let Err(error) = core.add_SourceChanged(
                    &SourceChangedEventHandler::create(Box::new(move |sender, _| {
                        if source_closing.load(Ordering::SeqCst) {
                            return Ok(());
                        }
                        if let Some(sender) = sender {
                            publish(&sender, &source)?;
                        }
                        Ok(())
                    })),
                    &mut registered.source,
                ) {
                    let _ = core.remove_HistoryChanged(registered.history);
                    return Err(error);
                }
            }
            *tokens.lock().unwrap() = Some(registered);
            if closing.load(Ordering::SeqCst) {
                return Ok(());
            }
            publish(&core, &channel)
        })
        .await
    }

    pub(super) async fn unwatch(view: &Webview, pane: &Pane) {
        let tokens = Arc::clone(&pane.history_tokens);
        let _ = with_core(view, move |core| {
            let registered = tokens.lock().unwrap().take();
            if let Some(registered) = registered {
                unsafe {
                    let _ = core.remove_HistoryChanged(registered.history);
                    let _ = core.remove_SourceChanged(registered.source);
                }
            }
            Ok(())
        })
        .await;
    }

    pub(super) async fn step(view: &Webview, back: bool) -> Result<(), String> {
        with_core(view, move |core| unsafe {
            if back {
                core.GoBack()
            } else {
                core.GoForward()
            }
        })
        .await
    }
}

#[cfg(windows)]
mod capture {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::io::Cursor;
    use webview2_com::{
        CapturePreviewCompletedHandler,
        Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
    };
    use windows::Win32::{
        System::Com::{IStream, STREAM_SEEK_END, STREAM_SEEK_SET},
        UI::Shell::SHCreateMemStream,
    };

    // Keep COM objects on the webview thread. Only owned PNG bytes cross
    // threads, and cropping/encoding runs on the blocking pool.
    fn read_stream(stream: &IStream) -> Result<Vec<u8>, String> {
        let mut size = 0;
        let mut count = 0;
        unsafe {
            stream
                .Seek(0, STREAM_SEEK_END, Some(&mut size))
                .map_err(message)?;
            if size == 0 || size > 64 * 1024 * 1024 {
                return Err("Invalid preview size".into());
            }
            stream.Seek(0, STREAM_SEEK_SET, None).map_err(message)?;
            let mut bytes = vec![0u8; size as usize];
            stream
                .Read(bytes.as_mut_ptr().cast(), size as u32, Some(&mut count))
                .ok()
                .map_err(message)?;
            if u64::from(count) != size {
                return Err("Incomplete web pane preview".into());
            }
            Ok(bytes)
        }
    }

    pub(super) async fn preview(
        view: Webview,
        bounds: Bounds,
        region: Bounds,
    ) -> Result<String, String> {
        let (send, receive) = tokio::sync::oneshot::channel();
        view.with_webview(move |webview| unsafe {
            let Some(stream) = SHCreateMemStream(None) else {
                let _ = send.send(Err("Cannot allocate preview".into()));
                return;
            };
            let copy = stream.clone();
            let handler = CapturePreviewCompletedHandler::create(Box::new(move |status| {
                let _ = send.send(status.map_err(message).and_then(|_| read_stream(&copy)));
                Ok(())
            }));
            if let Ok(core) = webview.controller().CoreWebView2() {
                let _ = core.CapturePreview(
                    COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                    &stream,
                    &handler,
                );
            }
        })
        .map_err(message)?;
        let bytes = tokio::time::timeout(Duration::from_secs(10), receive)
            .await
            .map_err(message)?
            .map_err(message)??;
        tauri::async_runtime::spawn_blocking(move || {
            let bytes = crop(bytes, bounds, region)?;
            Ok(format!("data:image/png;base64,{}", STANDARD.encode(bytes)))
        })
        .await
        .map_err(message)?
    }

    pub(super) fn crop(bytes: Vec<u8>, bounds: Bounds, rect: Bounds) -> Result<Vec<u8>, String> {
        if rect.width == bounds.width && rect.height == bounds.height {
            return Ok(bytes);
        }
        let mut decoder = png::Decoder::new(Cursor::new(bytes))
            .read_info()
            .map_err(message)?;
        let size = decoder
            .output_buffer_size()
            .filter(|size| *size <= 256 * 1024 * 1024)
            .ok_or("Web pane is too large")?;
        let mut pixels = vec![0; size];
        let info = decoder.next_frame(&mut pixels).map_err(message)?;
        let sx = f64::from(info.width) / bounds.width;
        let sy = f64::from(info.height) / bounds.height;
        let x = (rect.x * sx).floor() as usize;
        let y = (rect.y * sy).floor() as usize;
        let end_x = (((rect.x + rect.width) * sx).ceil() as usize).min(info.width as usize);
        let end_y = (((rect.y + rect.height) * sy).ceil() as usize).min(info.height as usize);
        if end_x <= x
            || end_y <= y
            || info.bit_depth != png::BitDepth::Eight
            || !matches!(info.color_type, png::ColorType::Rgba | png::ColorType::Rgb)
        {
            return Err("Unsupported preview format or empty region".into());
        }
        let stride = info.color_type.samples();
        let mut cropped = Vec::with_capacity((end_x - x) * (end_y - y) * stride);
        for row in y..end_y {
            let offset = row * info.line_size;
            cropped.extend_from_slice(&pixels[offset + x * stride..offset + end_x * stride]);
        }
        let mut output = Vec::new();
        let mut encoder = png::Encoder::new(&mut output, (end_x - x) as u32, (end_y - y) as u32);
        encoder.set_color(info.color_type);
        encoder.set_depth(info.bit_depth);
        encoder
            .write_header()
            .map_err(message)?
            .write_image_data(&cropped)
            .map_err(message)?;
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bounds() -> Bounds {
        Bounds {
            x: 40.,
            y: 50.,
            width: 800.,
            height: 600.,
        }
    }

    #[test]
    fn accepts_public_pages_only() {
        for address in [
            "https://example.org/lesson?a=b#1",
            "http://www.bilibili.com/",
            "https://[2606:4700:4700::1111]/",
        ] {
            assert!(validate_url(address).is_ok(), "{address}");
        }
        for address in [
            "javascript:alert(1)",
            "file:///local",
            "data:text/plain,abc",
            "tauri://localhost/",
            "http://tauri.localhost/",
            "https://user:pass@example.org/",
            "http://intranet/",
            "https://localhost./",
            "https://test.local/",
            "https://127.1/",
            "http://0x7f000001/",
            "http://10.2.3.4/",
            "https://172.25.3.4/",
            "http://192.168.0.1/",
            "http://169.254.169.254/",
            "http://[::1]/",
            "https://[::ffff:127.0.0.1]/",
            "http://[fe80::1]/",
            "http://[fd00::1]/",
        ] {
            assert!(validate_url(address).is_err(), "{address}");
        }
    }

    #[test]
    fn popup_requests_never_create_windows_and_only_forward_public_pages() {
        let closing = AtomicBool::new(false);
        for address in [
            "https://example.org/lesson?part=2#notes",
            "http://example.org/",
        ] {
            let url = Url::parse(address).unwrap();
            let mut redirected = None;
            let response =
                redirect_popup(&closing, url.clone(), |target| redirected = Some(target));
            assert!(matches!(response, NewWindowResponse::Deny));
            assert_eq!(redirected, Some(url));
        }
        for address in [
            "about:blank",
            "javascript:alert(1)",
            "file:///local",
            "data:text/plain,abc",
            "blob:https://example.org/123",
            "mailto:reader@example.org",
            "tauri://localhost/",
            "http://tauri.localhost/",
            "https://user:pass@example.org/",
            "http://127.1/",
            "https://[::1]/",
            "https://192.168.0.1/",
        ] {
            let response = redirect_popup(&closing, Url::parse(address).unwrap(), |_| {
                panic!("unexpected navigation to {address}")
            });
            assert!(matches!(response, NewWindowResponse::Deny));
        }
    }

    #[test]
    fn closing_pane_denies_even_public_popups() {
        let registry = WebPaneRegistry::default();
        let key = ("main".to_owned(), "a".to_owned());
        let pane = registry
            .insert(key.clone(), bounds(), profile_id(None))
            .unwrap();
        let callback_flag = Arc::clone(&pane.closing);
        assert!(!callback_flag.load(Ordering::SeqCst));
        registry.remove(&key);
        let url = validate_url("https://example.org/lesson").unwrap();
        let response = redirect_popup(&callback_flag, url, |_| {
            panic!("closing pane received popup navigation");
        });
        assert!(matches!(response, NewWindowResponse::Deny));
    }

    #[test]
    fn external_open_passes_the_current_public_url_intact_and_rejects_others() {
        let current = Url::parse("https://example.org/next?q=one%20two&part=3#notes").unwrap();
        let mut opened = None;
        open_current_url(&current, |url| {
            opened = Some(url.to_owned());
            Ok(())
        })
        .unwrap();
        assert_eq!(opened.as_deref(), Some(current.as_str()));
        let http = Url::parse("http://example.org/").unwrap();
        assert_eq!(
            open_current_url(&http, |_| Err("no handler".into())),
            Err("no handler".into())
        );
        for address in [
            "about:blank",
            "javascript:alert(1)",
            "file:///local",
            "data:text/plain,abc",
            "tauri://localhost/",
            "http://tauri.localhost/",
            "https://user:pass@example.org/",
            "http://127.1/",
            "http://192.168.0.1/",
        ] {
            let current = Url::parse(address).unwrap();
            assert!(open_current_url(&current, |_| panic!("unexpected open: {address}")).is_err());
        }
    }

    #[test]
    fn pane_controls_accept_only_fixed_history_actions() {
        for action in ["back", "forward", "reload"] {
            assert!(serde_json::from_value::<NavigationAction>(action.into()).is_ok());
        }
        for action in ["javascript:alert(1)", "open", "history.back()", ""] {
            assert!(serde_json::from_value::<NavigationAction>(action.into()).is_err());
        }
    }

    #[test]
    fn registry_is_scoped_to_owner_and_releases_closed_panes() {
        let registry = WebPaneRegistry::default();
        let first = ("main".to_owned(), "a".to_owned());
        let other = ("popout-b".to_owned(), "a".to_owned());
        let pane = registry
            .insert(first.clone(), bounds(), profile_id(None))
            .unwrap();
        assert!(registry
            .insert(first.clone(), bounds(), profile_id(None))
            .is_err());
        let second = registry
            .insert(other.clone(), bounds(), profile_id(None))
            .unwrap();
        assert_ne!(pane.label, second.label);
        assert_eq!(registry.get(&first).unwrap().bounds, bounds());
        registry.remove_window("popout-b");
        assert!(registry.get(&other).is_err());
        assert!(registry.get(&first).is_ok());
        registry.remove(&first);
        registry.remove(&first);
        assert!(registry.get(&first).is_err());
    }

    #[test]
    fn drop_lookup_accepts_pane_id_or_full_label_only_for_the_owner() {
        let registry = WebPaneRegistry::default();
        let pane = registry
            .insert(
                ("main".to_owned(), "image-pane".to_owned()),
                bounds(),
                profile_id(None),
            )
            .unwrap();
        assert_eq!(
            registry
                .get_for_owner_and_label("main", "image-pane")
                .unwrap()
                .label,
            pane.label
        );
        assert_eq!(
            registry
                .get_for_owner_and_label("main", &pane.label)
                .unwrap()
                .label,
            pane.label
        );
        assert!(registry
            .get_for_owner_and_label("popout-other", "image-pane")
            .is_err());
        assert!(registry
            .get_for_owner_and_label("popout-other", &pane.label)
            .is_err());
    }

    #[test]
    fn removing_a_window_marks_all_its_panes_closing() {
        let registry = WebPaneRegistry::default();
        let insert = |owner: &str, id: &str| {
            registry
                .insert(
                    (owner.to_owned(), id.to_owned()),
                    bounds(),
                    profile_id(None),
                )
                .unwrap()
        };
        let first = insert("popout-a", "first");
        let second = insert("popout-a", "second");
        let other = insert("popout-b", "first");
        registry.remove_window("popout-a");
        assert!(first.closing.load(Ordering::SeqCst));
        assert!(second.closing.load(Ordering::SeqCst));
        assert!(!other.closing.load(Ordering::SeqCst));
    }

    #[test]
    fn drop_candidates_only_include_visible_open_panes_across_windows() {
        let registry = WebPaneRegistry::default();
        let insert = |owner: &str, id: &str, bounds| {
            registry
                .insert((owner.to_owned(), id.to_owned()), bounds, profile_id(None))
                .unwrap()
        };
        let main = insert("main", "visible", bounds());
        let popout = insert("popout-a", "visible", bounds());
        let closing = insert("popout-a", "closing", bounds());
        closing.closing.store(true, Ordering::SeqCst);
        insert(
            "popout-a",
            "zero-width",
            Bounds {
                width: 0.,
                ..bounds()
            },
        );
        insert(
            "popout-b",
            "zero-height",
            Bounds {
                height: 0.,
                ..bounds()
            },
        );
        let mut candidates: Vec<_> = registry
            .drop_candidates()
            .into_iter()
            .map(|(owner, pane)| (owner, pane.label))
            .collect();
        candidates.sort_unstable();
        assert_eq!(
            candidates,
            [
                ("main".into(), main.label),
                ("popout-a".into(), popout.label)
            ]
        );
    }

    #[test]
    fn converts_physical_drops_on_mixed_dpi_monitors_to_local_css_pixels() {
        let primary_landscape = (150., 300., 1350., 1050.);
        assert_eq!(
            physical_to_pane_position((210., 330.), primary_landscape, 1.5),
            Some((40., 20.))
        );
        let left_portrait = (-1200., -500., -700., 500.);
        assert_eq!(
            physical_to_pane_position((-1100., -375.), left_portrait, 1.25),
            Some((80., 100.))
        );
        let right_landscape = (2400., 125., 3400., 625.);
        assert_eq!(
            physical_to_pane_position((2425., 175.), right_landscape, 1.25),
            Some((20., 40.))
        );
        assert_eq!(
            physical_to_pane_position((-1200., -500.), left_portrait, 1.25),
            Some((0., 0.))
        );
        for point in [(-1201., 0.), (-700., 0.), (-1100., 500.), (-1100., -501.)] {
            assert_eq!(physical_to_pane_position(point, left_portrait, 1.25), None);
        }
        assert_eq!(
            physical_to_pane_position((210., 330.), primary_landscape, 0.),
            None
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_drop_checks_the_hit_root_before_pane_bounds() {
        let registry = WebPaneRegistry::default();
        let main = ("main".to_owned(), "study".to_owned());
        let popout = ("popout-b".to_owned(), "study".to_owned());
        for (key, hwnd) in [(&main, 1), (&popout, 2)] {
            registry
                .insert(key.clone(), bounds(), profile_id(None))
                .unwrap();
            registry
                .panes
                .lock()
                .unwrap()
                .get_mut(key)
                .unwrap()
                .owner_hwnd = Some(hwnd);
        }
        let hit = |root| registry.pane_at_windows_position(root, (-1110., 105.), (-1200., 0.), 1.5);
        assert_eq!(
            hit(1),
            Some((main.0.clone(), "study-main-study".into(), (20., 20.)))
        );
        assert_eq!(
            hit(2),
            Some((popout.0.clone(), "study-popout-b-study".into(), (20., 20.)))
        );
        assert_eq!(
            hit(3),
            None,
            "an overlapping external root gets the native drop"
        );
        registry
            .panes
            .lock()
            .unwrap()
            .get_mut(&popout)
            .unwrap()
            .bounds
            .width = 0.;
        assert_eq!(
            hit(2),
            None,
            "an overlapping Folven window can hide the pane underneath it"
        );
    }

    #[test]
    fn drop_script_delivers_direct_or_labeled_file_input_without_paste_or_drop() {
        let script = build_drop_png_script("aGVsbG8=", 12.5, 20.0).unwrap();
        assert!(script.contains("new File([bytes], 'folven-selection.png'"));
        assert!(script.contains("const x = 12.5, y = 20"));
        assert!(script.contains("element?.matches?.('input[type=\"file\"]')"));
        assert!(script.contains("label.control?.matches?.('input[type=\"file\"]')"));
        assert!(script.contains("label.querySelector('input[type=\"file\"]')"));
        let input_branch = script
            .split_once("if (input) {")
            .unwrap()
            .1
            .split_once("const rich =")
            .unwrap()
            .0;
        let assign = input_branch
            .find("input.files = makeTransfer().files")
            .unwrap();
        let input = input_branch
            .find("dispatchEvent(new Event('input'")
            .unwrap();
        let change = input_branch
            .find("dispatchEvent(new Event('change'")
            .unwrap();
        let end = input_branch.find("return;").unwrap();
        assert!(assign < input && input < change && change < end);
    }

    #[test]
    fn drop_script_prefers_visible_composer_paste_with_an_exclusive_gemini_route() {
        let script = build_drop_png_script("aGVsbG8=", 0.0, 0.0).unwrap();
        assert!(script.contains("location.hostname === 'gemini.google.com'"));
        assert!(script.contains("findVisible('.ql-editor') || richEditor"));
        assert!(script.contains("target.focus({ preventScroll: true })"));
        assert!(script.contains("new ClipboardEvent('paste'"));
        assert!(script.contains("Object.defineProperty(pasteEvent, 'clipboardData'"));
        let paste = script
            .find("if (pasteFirst && (await paste(pasteFirst) || pasteFirst === geminiEditor)) return;")
            .unwrap();
        assert!(paste < script.find("'dragenter'").unwrap());
    }

    #[test]
    fn drop_script_preserves_dropzones_and_falls_back_to_paste_only_once() {
        let script = build_drop_png_script("aGVsbG8=", 0.0, 0.0).unwrap();
        assert!(script.contains("hit.closest?.('canvas, [data-dropzone]')"));
        assert!(script.contains("(!dropZone && richEditor)"));
        let enter = script.find("'dragenter'").unwrap();
        let over = script.find("'dragover'").unwrap();
        let drop = script.find("'drop'").unwrap();
        let fallback = script
            .find("const pasteFallback = !pasteFirst && (activeEditor || richEditor || findVisible('textarea'));")
            .unwrap();
        assert!(enter < over && over < drop && drop < fallback);
        assert!(script
            .contains("if (!(await dispatchHandled(hit, dropEvent))) await paste(pasteFallback);"));
        assert!(script.contains("if (event.defaultPrevented) return true;"));
        assert!(script.contains("observer.takeRecords().length > 0"));
        assert!(script.contains("input.files !== files"));
    }

    #[test]
    fn drop_script_rejects_invalid_base64_and_coordinates() {
        assert!(build_drop_png_script("", 0.0, 0.0).is_err());
        assert!(build_drop_png_script("abc;alert(1)", 0.0, 0.0).is_err());
        assert!(build_drop_png_script("=YWJj", 0.0, 0.0).is_err());
        assert!(build_drop_png_script("YWJj", f64::NAN, 0.0).is_err());
        assert!(build_drop_png_script("YWJj", 0.0, f64::INFINITY).is_err());
        assert!(build_drop_png_script("YWJj", 0.0, -1.0).is_err());
    }

    #[test]
    fn capture_is_relative_to_visible_bounds() {
        let pane = bounds();
        let local = pane.region(None).unwrap();
        assert_eq!(
            (local.x, local.y, local.width, local.height),
            (0., 0., 800., 600.)
        );
        assert!(pane.region(Some(Bounds { x: 1., ..local })).is_err());
        assert!(pane
            .region(Some(Bounds {
                width: -1.,
                ..local
            }))
            .is_err());
        assert!(Bounds { height: 0., ..pane }.region(None).is_err());
        assert!(Bounds {
            x: f64::NAN,
            ..pane
        }
        .validate()
        .is_err());
        assert!(Bounds {
            y: f64::INFINITY,
            ..pane
        }
        .validate()
        .is_err());
    }

    #[test]
    fn fullscreen_policy_stays_within_child_viewport() {
        assert!(FULLSCREEN_LOCK.contains("requestFullscreen"));
        assert!(FULLSCREEN_LOCK.contains("webkitRequestFullscreen"));
        assert!(FULLSCREEN_LOCK.contains("100vw"));
        assert!(FULLSCREEN_LOCK.contains("100vh"));
        assert!(FULLSCREEN_LOCK.contains("Escape"));
        assert!(FULLSCREEN_LOCK.contains("F11"));
    }

    #[test]
    fn restores_a_pending_anchor_once_on_the_right_page() {
        let anchor: Anchor = serde_json::from_str(
            r#"{"url":"https://example.org/page","timestampSec":61.125,"scrollY":114}"#,
        )
        .unwrap();
        let url = anchor.validate().unwrap();
        let mut page = PageState {
            pending: Some(anchor),
            ..Default::default()
        };
        assert!(!page.loaded);
        assert!(page
            .finish(&validate_url("https://example.org/other").unwrap())
            .is_none());
        let saved = page.finish(&url).unwrap();
        assert!(page.loaded);
        assert_eq!(saved.timestamp_sec, Some(61.125));
        assert_eq!(saved.scroll_y, 114.);
        assert!(saved.script().contains("time = 61.125"));
        assert!(!saved.script().contains("example.org"));
        assert!(page.finish(&url).is_none());
    }

    #[test]
    fn scroll_only_anchor_omits_video_and_validates_positions() {
        let mut anchor: Anchor = serde_json::from_str(r#"{"url":"https://example.org/"}"#).unwrap();
        assert!(anchor.validate().is_ok());
        assert!(anchor.script().contains("time = null"));
        assert_eq!(anchor.scroll_y, 0.);
        anchor.timestamp_sec = Some(-1.);
        assert!(anchor.validate().is_err());
        anchor.timestamp_sec = Some(f64::NAN);
        assert!(anchor.validate().is_err());
        anchor.timestamp_sec = None;
        anchor.scroll_y = f64::INFINITY;
        assert!(anchor.validate().is_err());
    }

    #[cfg(windows)]
    #[test]
    fn crops_logical_selection_at_display_scale() {
        use std::io::Cursor;
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, 4, 2);
        encoder.set_color(png::ColorType::Rgb);
        let pixels: Vec<u8> = (0..24).collect();
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&pixels)
            .unwrap();
        let pane = Bounds {
            width: 2.,
            height: 1.,
            ..bounds()
        };
        let region = Bounds {
            x: 1.,
            y: 0.,
            width: 1.,
            height: 1.,
        };
        let cropped = capture::crop(bytes, pane, region).unwrap();
        let mut reader = png::Decoder::new(Cursor::new(cropped)).read_info().unwrap();
        let mut output = [0; 12];
        let info = reader.next_frame(&mut output).unwrap();
        assert_eq!((info.width, info.height), (2, 2));
        assert_eq!(output, [6, 7, 8, 9, 10, 11, 18, 19, 20, 21, 22, 23]);
    }
}
