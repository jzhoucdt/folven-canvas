pub mod core;
#[cfg(windows)]
mod windows_runtime;

use core::{OverlayConfig, OverlayStatus};
#[cfg(windows)]
use std::sync::Mutex;
#[cfg(windows)]
use tauri::Manager;

#[derive(Default)]
pub struct NativeInkOverlayManager {
    #[cfg(windows)]
    runtime: Mutex<Option<windows_runtime::Runtime>>,
}

impl NativeInkOverlayManager {
    fn status(&self) -> OverlayStatus {
        #[cfg(windows)]
        if let Some(runtime) = self.runtime.lock().unwrap().as_ref() {
            return runtime.status();
        }
        OverlayStatus {
            supported: cfg!(windows),
            ..OverlayStatus::default()
        }
    }

    #[cfg(windows)]
    pub(crate) fn is_running(&self) -> bool {
        self.runtime.lock().unwrap().is_some()
    }

    #[cfg(windows)]
    pub(crate) fn shutdown(&self) {
        let runtime = self.runtime.lock().unwrap().take();
        if let Some(runtime) = runtime {
            runtime.shutdown();
        }
    }

    #[cfg(windows)]
    fn configure(
        &self,
        window: &tauri::WebviewWindow,
        config: OverlayConfig,
    ) -> Result<OverlayStatus, String> {
        if !config.enabled {
            self.shutdown();
            return Ok(self.status());
        }
        let mut slot = self.runtime.lock().unwrap();
        if let Some(runtime) = slot.as_mut() {
            return runtime.configure(window, config);
        }
        // A blur configuration can arrive after the main window closes to the tray.
        if !config.window_focused || !window.is_visible().unwrap_or(false) {
            return Ok(OverlayStatus {
                supported: true,
                enabled: true,
                ..OverlayStatus::default()
            });
        }
        let runtime = windows_runtime::Runtime::start(window, config)?;
        let status = runtime.status();
        *slot = Some(runtime);
        Ok(status)
    }
}

#[tauri::command]
pub async fn configure_native_ink_overlay(
    window: tauri::WebviewWindow,
    config: OverlayConfig,
) -> Result<OverlayStatus, String> {
    #[cfg(windows)]
    {
        if window.label() != "main" {
            return Ok(OverlayStatus::default());
        }
        let (send, receive) = tokio::sync::oneshot::channel();
        let owner = window.clone();
        window
            .run_on_main_thread(move || {
                let state = owner.state::<NativeInkOverlayManager>();
                let _ = send.send(state.configure(&owner, config));
            })
            .map_err(|error| error.to_string())?;
        receive.await.map_err(|error| error.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (window, config);
        Ok(OverlayStatus::default())
    }
}

#[tauri::command]
pub fn ack_native_ink_stroke(
    state: tauri::State<'_, NativeInkOverlayManager>,
    stroke_id: String,
) -> Result<(), String> {
    #[cfg(windows)]
    if let Some(runtime) = state.runtime.lock().unwrap().as_ref() {
        return runtime.ack(stroke_id);
    }
    let _ = (state, stroke_id);
    Ok(())
}

#[tauri::command]
pub fn cancel_native_ink_overlay(
    state: tauri::State<'_, NativeInkOverlayManager>,
) -> Result<(), String> {
    #[cfg(windows)]
    if let Some(runtime) = state.runtime.lock().unwrap().as_ref() {
        return runtime.cancel();
    }
    let _ = state;
    Ok(())
}

#[tauri::command]
pub fn get_native_ink_overlay_status(
    state: tauri::State<'_, NativeInkOverlayManager>,
) -> OverlayStatus {
    state.status()
}

#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;

    #[test]
    fn default_manager_reports_an_inactive_unsupported_platform() {
        let manager = NativeInkOverlayManager {};
        assert_eq!(
            serde_json::to_value(manager.status()).unwrap(),
            serde_json::json!({
                "supported": false, "enabled": false, "active": false, "visible": false,
                "activeStrokeId": null, "pendingAckCount": 0
            })
        );
    }
}
