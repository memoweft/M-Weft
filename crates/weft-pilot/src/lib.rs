//! Native Windows Desktop Pilot & ConPTY Terminal Engine.
//! Replaces Python win_executor scripts (driver_win.py, uia_tree.py, dirty_frame.py) and node-pty.
//! Runs in-process with ~10-30ms screen capture + UI Automation tree extraction and zero Python dependency.

#[cfg(windows)]
mod app_launcher;
pub mod browser_cdp;
#[cfg(windows)]
mod clipboard;
pub mod observe_diff;
#[cfg(windows)]
mod ocr_winrt;
pub mod pty;
pub mod visual_grid;
#[cfg(windows)]
mod win32_capture;
#[cfg(windows)]
mod win32_impl;
#[cfg(windows)]
mod win32_input;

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
    pub process_name: String,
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
        win32_capture::capture_screen(region, jpeg_quality)
    }
    #[cfg(not(windows))]
    {
        let _ = (region, jpeg_quality);
        Err(PilotError::UnsupportedPlatform)
    }
}

pub fn capture_screen_annotated(
    region: Option<ScreenRect>,
    elements: &[UiElementNode],
    draw_grid: bool,
    jpeg_quality: u8,
) -> Result<(CaptureResult, ScreenRect, f64, f64), PilotError> {
    #[cfg(windows)]
    {
        win32_capture::capture_screen_annotated(region, elements, draw_grid, jpeg_quality)
    }
    #[cfg(not(windows))]
    {
        let _ = (region, elements, draw_grid, jpeg_quality);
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
        win32_input::click_at(x, y, right_button, double_click)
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
        win32_input::scroll_at(x, y, delta)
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
        win32_input::type_unicode_text(text)
    }
    #[cfg(not(windows))]
    {
        let _ = text;
        Err(PilotError::UnsupportedPlatform)
    }
}

pub fn paste_text_preserving_clipboard(text: &str, clear_first: bool) -> Result<bool, PilotError> {
    #[cfg(windows)]
    {
        clipboard::paste_text_preserving_clipboard(text, clear_first)
    }
    #[cfg(not(windows))]
    {
        let _ = (text, clear_first);
        Err(PilotError::UnsupportedPlatform)
    }
}

pub fn send_hotkey(keys: &[String]) -> Result<(), PilotError> {
    #[cfg(windows)]
    {
        win32_input::send_hotkey(keys)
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
        app_launcher::launch_app(app_id)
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

        let (ann, _, sx, sy) = capture_screen_annotated(
            Some(ScreenRect { left: bounds.left, top: bounds.top, width: 800, height: 450 }),
            &[UiElementNode {
                index: 1,
                control_type: "OcrText".to_string(),
                name: "Test".to_string(),
                automation_id: String::new(),
                rect: ScreenRect { left: bounds.left + 40, top: bounds.top + 40, width: 120, height: 32 },
                center_x: bounds.left + 100,
                center_y: bounds.top + 56,
            }],
            true,
            78,
        )
        .unwrap();
        assert!(ann.bytes_len > 150);
        assert!(sx > 0.0 && sy > 0.0);

        let ocr_dummy = vec![255u8; 64 * 32 * 4];
        let ocr_res = ocr_winrt::recognize_bgra_region(0, 0, 64, 32, &ocr_dummy, 1);
        assert!(ocr_res.is_ok());
    }
}
