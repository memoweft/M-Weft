//! Per-user single-instance enforcement and foreground activation for M-Weft desktop.
//!
//! Keyed by the normalized `data_dir` hash so normal desktop launches always share one
//! single M-Weft host + tray icon (re-activating the existing window instead of spawning
//! duplicate processes on random ports), while isolated `--data-dir` QA/dev runs never collide.

use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const INSTANCE_META_FILE: &str = "desktop-instance.json";

#[derive(Debug)]
pub(crate) enum AcquireOutcome {
    Primary(SingleInstanceGuard),
    SecondaryWokeExisting,
}

#[derive(Debug)]
pub(crate) struct SingleInstanceGuard {
    #[cfg(windows)]
    mutex_handle: isize,
    meta_path: PathBuf,
    pid: u32,
}

impl SingleInstanceGuard {
    /// Acquire the single-instance lock for `data_dir`.
    ///
    /// When `wait_for_exit_ms > 0` (used on `--updated` post-upgrade launches), briefly
    /// waits for an exiting prior process to release the mutex before falling back to
    /// waking the existing instance.
    pub(crate) fn acquire(
        data_dir: &Path,
        wait_for_exit_ms: u64,
        fallback_port: Option<u16>,
    ) -> AcquireOutcome {
        let key = data_dir_lock_key(data_dir);
        let meta_path = data_dir.join(INSTANCE_META_FILE);
        let deadline = Instant::now() + Duration::from_millis(wait_for_exit_ms);

        #[cfg(windows)]
        {
            loop {
                match try_create_windows_mutex(&key) {
                    WindowsMutexAttempt::Acquired(handle) => {
                        return AcquireOutcome::Primary(Self {
                            mutex_handle: handle,
                            meta_path,
                            pid: std::process::id(),
                        });
                    }
                    WindowsMutexAttempt::AlreadyExists => {
                        if wait_for_exit_ms > 0 && Instant::now() < deadline {
                            std::thread::sleep(Duration::from_millis(150));
                            continue;
                        }
                        wake_existing_instance(&meta_path, fallback_port);
                        return AcquireOutcome::SecondaryWokeExisting;
                    }
                    WindowsMutexAttempt::Failed => {
                        // Never block app launch if Win32 mutex creation unexpectedly fails.
                        return AcquireOutcome::Primary(Self {
                            mutex_handle: 0,
                            meta_path,
                            pid: std::process::id(),
                        });
                    }
                }
            }
        }

        #[cfg(not(windows))]
        {
            let _ = (key, deadline, fallback_port);
            AcquireOutcome::Primary(Self {
                meta_path,
                pid: std::process::id(),
            })
        }
    }

    /// Persist running instance metadata so future secondary launches know the exact
    /// PID and loopback base URL to wake.
    pub(crate) fn write_instance_metadata(&self, base_url: &str, version: &str) {
        if let Some(parent) = self.meta_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let payload = serde_json::json!({
            "pid": self.pid,
            "baseUrl": base_url,
            "version": version,
        });
        let Ok(bytes) = serde_json::to_vec_pretty(&payload) else {
            return;
        };
        let tmp = self.meta_path.with_extension("json.tmp");
        if std::fs::write(&tmp, &bytes).is_ok() {
            if std::fs::rename(&tmp, &self.meta_path).is_err() {
                let _ = std::fs::write(&self.meta_path, &bytes);
                let _ = std::fs::remove_file(&tmp);
            }
        }
    }
}

impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        if let Ok(raw) = std::fs::read_to_string(&self.meta_path) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                if v.get("pid").and_then(|p| p.as_u64()) == Some(self.pid as u64) {
                    let _ = std::fs::remove_file(&self.meta_path);
                }
            }
        }
        #[cfg(windows)]
        if self.mutex_handle != 0 {
            #[link(name = "kernel32")]
            extern "system" {
                fn CloseHandle(h_object: isize) -> i32;
            }
            unsafe {
                let _ = CloseHandle(self.mutex_handle);
            }
            self.mutex_handle = 0;
        }
    }
}

/// Reliably restore and bring a Tauri main window to the foreground on Windows,
/// even when it was previously hidden in the system tray or minimized.
pub(crate) fn force_foreground_window(win: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        const SW_SHOW: i32 = 5;
        const SW_RESTORE: i32 = 9;
        #[link(name = "user32")]
        extern "system" {
            fn IsIconic(hwnd: isize) -> i32;
            fn ShowWindow(hwnd: isize, n_cmd_show: i32) -> i32;
            fn BringWindowToTop(hwnd: isize) -> i32;
            fn SetForegroundWindow(hwnd: isize) -> i32;
        }
        let Ok(raw_hwnd) = win.hwnd() else {
            return;
        };
        let hwnd = raw_hwnd.0 as isize;
        if hwnd == 0 {
            return;
        }
        unsafe {
            if IsIconic(hwnd) != 0 {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            } else {
                let _ = ShowWindow(hwnd, SW_SHOW);
            }
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = win;
    }
}

fn data_dir_lock_key(data_dir: &Path) -> String {
    let canonical = std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let norm = canonical
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    let digest = Sha256::digest(norm.as_bytes());
    let short_hex = &hex::encode(digest)[..16];
    format!("Local\\MWeftDesktopInstance_{short_hex}")
}

#[cfg(windows)]
enum WindowsMutexAttempt {
    Acquired(isize),
    AlreadyExists,
    Failed,
}

#[cfg(windows)]
fn try_create_windows_mutex(name: &str) -> WindowsMutexAttempt {
    const ERROR_ALREADY_EXISTS: u32 = 183;
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(
            lp_mutex_attributes: *const core::ffi::c_void,
            b_initial_owner: i32,
            lp_name: *const u16,
        ) -> isize;
        fn GetLastError() -> u32;
        fn CloseHandle(h_object: isize) -> i32;
    }
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 0, wide.as_ptr());
        if handle == 0 {
            return WindowsMutexAttempt::Failed;
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let _ = CloseHandle(handle);
            return WindowsMutexAttempt::AlreadyExists;
        }
        WindowsMutexAttempt::Acquired(handle)
    }
}

fn wake_existing_instance(meta_path: &Path, fallback_port: Option<u16>) {
    let mut woke = false;
    if let Ok(raw) = std::fs::read_to_string(meta_path) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(pid) = v.get("pid").and_then(|p| p.as_u64()).and_then(|p| u32::try_from(p).ok()) {
                allow_foreground_for_pid(pid);
            }
            if let Some(port) = v
                .get("baseUrl")
                .and_then(|u| u.as_str())
                .and_then(extract_loopback_port)
            {
                woke = post_loopback_desktop_action(port, "window_show")
                    || post_loopback_desktop_action(port, "window_unminimize");
            }
        }
    }
    if !woke {
        if let Some(port) = fallback_port.filter(|&p| p > 0) {
            woke = post_loopback_desktop_action(port, "window_show")
                || post_loopback_desktop_action(port, "window_unminimize");
        }
    }
    if !woke {
        wake_by_window_title("M-Weft · 织忆");
    }
}

fn extract_loopback_port(base_url: &str) -> Option<u16> {
    let trimmed = base_url.trim();
    let rest = trimmed
        .strip_prefix("http://127.0.0.1:")
        .or_else(|| trimmed.strip_prefix("http://localhost:"))?;
    let port_str = rest.split('/').next().unwrap_or("");
    port_str.parse::<u16>().ok()
}

fn post_loopback_desktop_action(port: u16, cmd: &str) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(900)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1200)));
    let body = serde_json::json!({ "cmd": cmd, "args": {} }).to_string();
    let req = format!(
        "POST /personal/v1/desktop/action HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    let n = stream.read(&mut buf).unwrap_or(0);
    let head = String::from_utf8_lossy(&buf[..n]);
    head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
}

fn allow_foreground_for_pid(pid: u32) {
    #[cfg(windows)]
    {
        #[link(name = "user32")]
        extern "system" {
            fn AllowSetForegroundWindow(dw_process_id: u32) -> i32;
        }
        unsafe {
            let _ = AllowSetForegroundWindow(pid);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
    }
}

fn wake_by_window_title(title: &str) {
    #[cfg(windows)]
    {
        const SW_RESTORE: i32 = 9;
        #[link(name = "user32")]
        extern "system" {
            fn FindWindowW(lp_class_name: *const u16, lp_window_name: *const u16) -> isize;
            fn ShowWindow(hwnd: isize, n_cmd_show: i32) -> i32;
            fn SetForegroundWindow(hwnd: isize) -> i32;
        }
        let wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let hwnd = FindWindowW(std::ptr::null(), wide.as_ptr());
            if hwnd != 0 {
                let _ = ShowWindow(hwnd, SW_RESTORE);
                let _ = SetForegroundWindow(hwnd);
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = title;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mweft-si-test-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn primary_then_secondary_enforces_single_instance_per_data_dir() {
        let dir_a = temp_dir("a");
        let dir_b = temp_dir("b");

        let guard_a = match SingleInstanceGuard::acquire(&dir_a, 0, None) {
            AcquireOutcome::Primary(g) => g,
            AcquireOutcome::SecondaryWokeExisting => panic!("first acquire for dir_a must be primary"),
        };
        guard_a.write_instance_metadata("http://127.0.0.1:0", "2.0.4");
        assert!(dir_a.join(INSTANCE_META_FILE).is_file());

        // Distinct data_dir must NOT collide (allows isolated QA/dev runs).
        let guard_b = match SingleInstanceGuard::acquire(&dir_b, 0, None) {
            AcquireOutcome::Primary(g) => g,
            AcquireOutcome::SecondaryWokeExisting => panic!("distinct dir_b must not collide"),
        };

        #[cfg(windows)]
        {
            match SingleInstanceGuard::acquire(&dir_a, 0, None) {
                AcquireOutcome::SecondaryWokeExisting => {}
                AcquireOutcome::Primary(_) => panic!("second acquire for same dir_a must detect existing"),
            }
        }

        drop(guard_a);
        assert!(
            !dir_a.join(INSTANCE_META_FILE).exists(),
            "instance metadata should be cleaned up on drop"
        );

        // Once released, a new instance for dir_a can acquire cleanly.
        let guard_a2 = match SingleInstanceGuard::acquire(&dir_a, 0, None) {
            AcquireOutcome::Primary(g) => g,
            AcquireOutcome::SecondaryWokeExisting => panic!("re-acquire after drop must succeed"),
        };
        drop(guard_a2);
        drop(guard_b);
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    #[test]
    fn loopback_http_wake_posts_window_show_action() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().expect("accept");
            let mut buf = [0u8; 1024];
            let n = sock.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let _ = sock.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}",
            );
            req
        });

        assert!(post_loopback_desktop_action(port, "window_show"));
        let received = handle.join().expect("server thread");
        assert!(received.contains("POST /personal/v1/desktop/action HTTP/1.1"));
        assert!(received.contains("\"cmd\":\"window_show\""));
    }

    #[test]
    fn extract_loopback_port_handles_valid_and_invalid_urls() {
        assert_eq!(extract_loopback_port("http://127.0.0.1:18186"), Some(18186));
        assert_eq!(extract_loopback_port("http://127.0.0.1:58934/personal/v1/ui/"), Some(58934));
        assert_eq!(extract_loopback_port("http://localhost:18186"), Some(18186));
        assert_eq!(extract_loopback_port("https://example.com:443"), None);
    }
}
