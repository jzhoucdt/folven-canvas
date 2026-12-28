use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StylusHardwareStatus {
    tablet_hardware_detected: bool,
    wintab_installed: bool,
    platform: String,
}

#[cfg(any(windows, test))]
fn is_tablet_hid_device(usage_page: u16, vendor_id: u32) -> bool {
    usage_page == 0x0D
        || matches!(
            vendor_id,
            0x056A | 0x256C | 0x28BD | 0x5543 | 0x1B96 | 0x2179
        )
}

#[tauri::command]
pub async fn detect_stylus_hardware() -> Result<StylusHardwareStatus, String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(detect_on_windows)
            .await
            .map_err(|error| error.to_string())
    }

    #[cfg(not(windows))]
    {
        Ok(StylusHardwareStatus {
            tablet_hardware_detected: false,
            wintab_installed: false,
            platform: std::env::consts::OS.to_owned(),
        })
    }
}

#[cfg(windows)]
fn detect_on_windows() -> StylusHardwareStatus {
    let system_root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    let wintab_path = std::path::PathBuf::from(system_root)
        .join("System32")
        .join("Wintab32.dll");
    StylusHardwareStatus {
        tablet_hardware_detected: has_tablet_hid_device(),
        wintab_installed: wintab_path.is_file(),
        platform: "windows".to_owned(),
    }
}

#[cfg(windows)]
fn has_tablet_hid_device() -> bool {
    use std::mem::size_of;
    use windows::Win32::UI::Input::{
        GetRawInputDeviceInfoW, GetRawInputDeviceList, RAWINPUTDEVICELIST, RIDI_DEVICEINFO,
        RID_DEVICE_INFO, RIM_TYPEHID,
    };

    let entry_size = size_of::<RAWINPUTDEVICELIST>() as u32;
    let info_size = size_of::<RID_DEVICE_INFO>() as u32;

    // Retry when the device list grows between the count query and the data read.
    for _ in 0..3 {
        let mut count = 0;
        // A null buffer asks Win32 to write only the device count.
        if unsafe { GetRawInputDeviceList(None, &mut count, entry_size) } != 0 || count == 0 {
            return false;
        }
        let mut devices = Vec::new();
        if devices.try_reserve_exact(count as usize).is_err() {
            return false;
        }
        devices.resize(count as usize, RAWINPUTDEVICELIST::default());
        // The buffer contains count writable entries, each of size entry_size.
        let read =
            unsafe { GetRawInputDeviceList(Some(devices.as_mut_ptr()), &mut count, entry_size) };
        if read == u32::MAX {
            if count as usize > devices.len() {
                continue;
            }
            return false;
        }
        return devices
            .iter()
            .take(read as usize)
            .filter(|device| device.dwType == RIM_TYPEHID)
            .any(|device| {
                let mut info = RID_DEVICE_INFO {
                    cbSize: info_size,
                    ..Default::default()
                };
                let mut buffer_size = info_size;
                // RIDI_DEVICEINFO writes to the initialized RID_DEVICE_INFO buffer.
                let read = unsafe {
                    GetRawInputDeviceInfoW(
                        Some(device.hDevice),
                        RIDI_DEVICEINFO,
                        Some((&mut info as *mut RID_DEVICE_INFO).cast()),
                        &mut buffer_size,
                    )
                };
                if read == u32::MAX || read == 0 || info.dwType != RIM_TYPEHID {
                    return false;
                }
                // The returned device type selects the HID member of the union.
                let hid = unsafe { info.Anonymous.hid };
                is_tablet_hid_device(hid.usUsagePage, hid.dwVendorId)
            });
    }
    false
}

#[cfg(test)]
mod tests {
    use super::is_tablet_hid_device;

    #[test]
    fn digitizer_usage_page_matches_without_a_known_vendor() {
        assert!(is_tablet_hid_device(0x0D, 0x1234));
    }

    #[test]
    fn matches_each_tablet_vendor_on_generic_usage_page() {
        for vendor in [0x056A, 0x256C, 0x28BD, 0x5543, 0x1B96, 0x2179] {
            assert!(is_tablet_hid_device(0x01, vendor), "vendor {vendor:#06x}");
        }
    }

    #[test]
    fn rejects_generic_mouse_and_keyboard_hid_devices() {
        assert!(!is_tablet_hid_device(0x01, 0x046D));
        assert!(!is_tablet_hid_device(0x07, 0x045E));
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_command_returns_the_frontend_status_shape() {
        let status = tauri::async_runtime::block_on(super::detect_stylus_hardware()).unwrap();
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            serde_json::json!({
                "tabletHardwareDetected": false,
                "wintabInstalled": false,
                "platform": std::env::consts::OS,
            }),
        );
    }
}
