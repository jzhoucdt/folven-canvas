pub(crate) fn open_system_url(url: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::{
            core::{w, HSTRING},
            Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
        };
        let address = HSTRING::from(url);
        let result =
            unsafe { ShellExecuteW(None, w!("open"), &address, None, None, SW_SHOWNORMAL) };
        if result.0 as isize <= 32 {
            return Err("Could not open the system browser".to_owned());
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/bin/open")
            .arg(url)
            .spawn()
            .map_err(|error| format!("Could not open the system browser: {error}"))?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map_err(|error| format!("Could not open the system browser: {error}"))?;
        Ok(())
    }

    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        let _ = url;
        Err("Opening the system browser is not supported on this platform".to_owned())
    }
}

#[cfg(unix)]
pub(crate) fn fill_random(data: &mut [u8]) -> Result<(), String> {
    use std::io::Read;
    let mut file = std::fs::File::open("/dev/urandom").map_err(|error| error.to_string())?;
    file.read_exact(data).map_err(|error| error.to_string())
}

#[cfg(windows)]
pub(crate) fn fill_random(data: &mut [u8]) -> Result<(), String> {
    use windows_sys::Win32::Security::Cryptography::{
        BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
    };
    let len = u32::try_from(data.len()).map_err(|_| "Random buffer length overflow".to_owned())?;
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            data.as_mut_ptr(),
            len,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(format!("OS cryptographic random source failed ({status})"))
    }
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn fill_random(_data: &mut [u8]) -> Result<(), String> {
    Err("OS cryptographic random source unavailable".to_owned())
}

#[cfg(windows)]
pub(crate) struct StartupLock(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl StartupLock {
    pub(crate) fn acquire(identifier: &str) -> std::io::Result<Self> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fills_random_bytes_from_os_csprng() {
        let mut first = [0u8; 32];
        let mut second = [0u8; 32];
        fill_random(&mut first).unwrap();
        fill_random(&mut second).unwrap();
        assert_ne!(first, [0u8; 32]);
        assert_ne!(first, second);
    }
}
