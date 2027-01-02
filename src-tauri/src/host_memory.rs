use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostMemoryInfo {
    total_bytes: u64,
    available_bytes: u64,
}

#[tauri::command]
pub fn get_host_memory_info() -> Result<HostMemoryInfo, String> {
    read_host_memory()
}

#[cfg(target_os = "windows")]
fn read_host_memory() -> Result<HostMemoryInfo, String> {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    unsafe { GlobalMemoryStatusEx(&mut status) }.map_err(|err| err.to_string())?;
    Ok(HostMemoryInfo {
        total_bytes: status.ullTotalPhys,
        available_bytes: status.ullAvailPhys,
    })
}

#[cfg(any(target_os = "linux", target_os = "android", test))]
fn parse_meminfo(input: &str) -> Option<HostMemoryInfo> {
    fn bytes(line: &str) -> Option<u64> {
        let mut fields = line.split_whitespace();
        let kib = fields.next()?.parse::<u64>().ok()?;
        (fields.next()? == "kB").then_some(())?;
        kib.checked_mul(1024)
    }

    let mut total = None;
    let mut available = None;
    for (key, value) in input.lines().filter_map(|line| line.split_once(':')) {
        match key {
            "MemTotal" => total = bytes(value),
            "MemAvailable" => available = bytes(value),
            _ => {}
        }
    }
    Some(HostMemoryInfo {
        total_bytes: total.filter(|total| *total > 0)?,
        available_bytes: available?,
    })
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn read_host_memory() -> Result<HostMemoryInfo, String> {
    let input = std::fs::read_to_string("/proc/meminfo").map_err(|err| err.to_string())?;
    parse_meminfo(&input).ok_or_else(|| "Missing physical memory fields in /proc/meminfo".into())
}

#[cfg(target_os = "macos")]
fn read_host_memory() -> Result<HostMemoryInfo, String> {
    let output = std::process::Command::new("/usr/sbin/sysctl")
        .args(["-n", "hw.memsize"])
        .output()
        .map_err(|err| err.to_string())?;
    if !output.status.success() {
        return Err("Could not query hw.memsize".into());
    }
    let total_bytes = String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<u64>()
        .map_err(|err| err.to_string())?;
    Ok(HostMemoryInfo {
        total_bytes,
        available_bytes: total_bytes / 2,
    })
}

#[cfg(not(any(windows, target_os = "linux", target_os = "android", target_os = "macos")))]
fn read_host_memory() -> Result<HostMemoryInfo, String> {
    Err("Physical memory information is unavailable on this platform".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_physical_memory_in_kibibytes() {
        let info = parse_meminfo("MemTotal: 6144000 kB\nMemFree: 10 kB\nMemAvailable: 300 kB\n")
            .expect("valid meminfo");
        assert_eq!(info.total_bytes, 6_291_456_000);
        assert_eq!(info.available_bytes, 307_200);
        assert!(parse_meminfo("MemTotal: 123 bytes\nMemAvailable: 1 kB").is_none());
        assert!(parse_meminfo("MemTotal: 123 kB").is_none());
    }

    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    #[test]
    fn reports_physical_memory_and_serializes_camel_case() {
        let info = get_host_memory_info().expect("host physical memory");
        assert!(info.total_bytes > 0);
        assert!(info.available_bytes <= info.total_bytes);
        let json = serde_json::to_value(&info).unwrap();
        assert_eq!(json["totalBytes"], info.total_bytes);
        assert_eq!(json["availableBytes"], info.available_bytes);
    }
}
