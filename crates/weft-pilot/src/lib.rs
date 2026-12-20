//! Native Windows Desktop Pilot & ConPTY Terminal Engine.
//! Replaces Python win_executor scripts (driver_win.py, uia_tree.py, dirty_frame.py) and node-pty.
//! Runs in-process with ~10-30ms screen capture + UI Automation tree extraction and zero Python dependency.

pub mod pty;
#[cfg(windows)]
mod win32_impl;

use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum PilotError {
    #[error("desktop pilot is only supported on Windows")]
    UnsupportedPlatform,
    #[error("win32 error: {0}")]
    Win32(String),
    #[error("image encode error: {0}")]
    Image(#[from] image::ImageError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenRect {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub hwnd: isize,
    pub title: String,
    pub class_name: String,
    pub pid: u32,
    pub rect: ScreenRect,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureResult {
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub sha256: String,
    pub elapsed_ms: f64,
    pub bytes_len: usize,
    #[serde(skip_serializing)]
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiElementNode {
    pub index: usize,
    pub control_type: String,
    pub name: String,
    pub automation_id: String,
    pub rect: ScreenRect,
    pub center_x: i32,
    pub center_y: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiTreeSnapshot {
    pub window: Option<WindowInfo>,
    pub nodes: Vec<UiElementNode>,
    pub elapsed_ms: f64,
}

pub fn enable_dpi_awareness() {
    #[cfg(windows)]
    win32_impl::enable_dpi_awareness();
}

pub fn get_virtual_screen_bounds() -> ScreenRect {
    #[cfg(windows)]
    {
        win32_impl::get_virtual_screen_bounds()
    }
    #[cfg(not(windows))]
    {
        ScreenRect { left: 0, top: 0, width: 1920, height: 1080 }
    }
}

pub fn get_foreground_window() -> Result<Option<WindowInfo>, PilotError> {
    #[cfg(windows)]
    {
        win32_impl::get_foreground_window()
    }
    #[cfg(not(windows))]
    {
        Err(PilotError::UnsupportedPlatform)
    }
}

pub fn list_visible_windows() -> Result<Vec<WindowInfo>, PilotError> {
    #[cfg(windows)]
    {
        win32_impl::list_visible_windows()
    }
    #[cfg(not(windows))]
    {
        Err(PilotError::UnsupportedPlatform)
    }
}

pub fn capture_screen(region: Option<ScreenRect>, jpeg_quality: Option<u8>) -> Result<CaptureResult, PilotError> {
    #[cfg(windows)]
    {
        win32_impl::capture_screen(region, jpeg_quality)
    }
    #[cfg(not(windows))]
    {
        let _ = (region, jpeg_quality);
        Err(PilotError::UnsupportedPlatform)
    }
}

pub fn observe_ui_tree(max_nodes: usize) -> Result<UiTreeSnapshot, PilotError> {
    #[cfg(windows)]
    {
        win32_impl::observe_ui_tree(max_nodes)
    }
    #[cfg(not(windows))]
    {
        let _ = max_nodes;
        Err(PilotError::UnsupportedPlatform)
    }
}

pub fn click_at(x: i32, y: i32, right_button: bool, double_click: bool) -> Result<(), PilotError> {
    #[cfg(windows)]
    {
        win32_impl::click_at(x, y, right_button, double_click)
    }
    #[cfg(not(windows))]
    {
        let _ = (x, y, right_button, double_click);
        Err(PilotError::UnsupportedPlatform)
    }
}

pub fn scroll_at(x: i32, y: i32, delta: i32) -> Result<(), PilotError> {
    #[cfg(windows)]
    {
        win32_impl::scroll_at(x, y, delta)
    }
    #[cfg(not(windows))]
    {
        let _ = (x, y, delta);
        Err(PilotError::UnsupportedPlatform)
    }
}

pub fn type_unicode_text(text: &str) -> Result<(), PilotError> {
    #[cfg(windows)]
    {
        win32_impl::type_unicode_text(text)
    }
    #[cfg(not(windows))]
    {
        let _ = text;
        Err(PilotError::UnsupportedPlatform)
    }
}

pub fn send_hotkey(keys: &[String]) -> Result<(), PilotError> {
    #[cfg(windows)]
    {
        win32_impl::send_hotkey(keys)
    }
    #[cfg(not(windows))]
    {
        let _ = keys;
        Err(PilotError::UnsupportedPlatform)
    }
}

pub fn focus_window_by_hint(hint: &str) -> Result<Option<WindowInfo>, PilotError> {
    #[cfg(windows)]
    {
        win32_impl::focus_window_by_hint(hint)
    }
    #[cfg(not(windows))]
    {
        let _ = hint;
        Err(PilotError::UnsupportedPlatform)
    }
}

pub fn launch_app(app_id: &str) -> Result<String, PilotError> {
    #[cfg(windows)]
    {
        let key = app_id.trim();
        if key.is_empty() {
            return Err(PilotError::Win32("empty appId".to_string()));
        }
        let lower = key.to_ascii_lowercase();
        let launched = match lower.as_str() {
            "notepad" | "记事本" => {
                std::process::Command::new("notepad.exe").spawn()?;
                "notepad.exe"
            }
            "calc" | "calculator" | "计算器" => {
                std::process::Command::new("calc.exe").spawn()?;
                "calc.exe"
            }
            "mspaint" | "paint" | "画图" => {
                std::process::Command::new("mspaint.exe").spawn()?;
                "mspaint.exe"
            }
            "explorer" | "文件资源管理器" => {
                std::process::Command::new("explorer.exe").spawn()?;
                "explorer.exe"
            }
            "cmd" => {
                std::process::Command::new("cmd.exe").spawn()?;
                "cmd.exe"
            }
            "powershell" => {
                std::process::Command::new("powershell.exe").spawn()?;
                "powershell.exe"
            }
            "taskmgr" | "任务管理器" => {
                std::process::Command::new("taskmgr.exe").spawn()?;
                "taskmgr.exe"
            }
            "msedge" | "edge" | "浏览器" => {
                std::process::Command::new("cmd.exe")
                    .args(["/C", "start", "", "msedge"])
                    .spawn()?;
                "msedge"
            }
            "settings" | "系统设置" => {
                std::process::Command::new("cmd.exe")
                    .args(["/C", "start", "", "ms-settings:"])
                    .spawn()?;
                "ms-settings:"
            }
            _ => {
                std::process::Command::new(key).spawn()?;
                key
            }
        };
        Ok(launched.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = app_id;
        Err(PilotError::UnsupportedPlatform)
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn native_win32_screen_capture_and_window_enumeration_work_fast() {
        enable_dpi_awareness();
        let bounds = get_virtual_screen_bounds();
        assert!(bounds.width > 0 && bounds.height > 0);
        let wins = list_visible_windows().unwrap();
        assert!(!wins.is_empty());

        let cap = capture_screen(
            Some(ScreenRect {
                left: bounds.left,
                top: bounds.top,
                width: bounds.width.min(640),
                height: bounds.height.min(360),
            }),
            Some(80),
        )
        .unwrap();
        assert!(cap.bytes_len > 100);
        assert_eq!(cap.format, "jpeg");
    }
}
