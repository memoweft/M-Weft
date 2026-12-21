//! Native Windows/macOS app icon, explicit AppUserModelID, system tray icon,
//! close-to-tray behavior, and Windows autostart registry integration.

use crate::capsule::CapsuleManager;
use crate::commands::DesktopHostState;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::image::Image;
use tauri::menu::{CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{App, Manager};

const APP_ICON_PNG: &[u8] = include_bytes!("../icons/icon.png");
const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "WeftMate";

/// Bind Windows AppUserModelID so Taskbar grouping, pinned shortcuts, and icons
/// always map cleanly to M-Weft instead of falling back to generic icons.
pub(crate) fn set_windows_app_user_model_id() {
    #[cfg(windows)]
    {
        #[link(name = "shell32")]
        extern "system" {
            fn SetCurrentProcessExplicitAppUserModelID(app_id: *const u16) -> i32;
        }
        let wide: Vec<u16> = "com.memoweft.weftmate"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        unsafe {
            let _ = SetCurrentProcessExplicitAppUserModelID(wide.as_ptr());
        }
    }
}

#[cfg(windows)]
fn encode_resized_icon_png(size: u32) -> Result<Vec<u8>, String> {
    use image::codecs::png::PngEncoder;
    use image::ImageEncoder;
    let img = image::load_from_memory(APP_ICON_PNG)
        .map_err(|e| format!("failed to decode embedded app icon: {e}"))?;
    let resized = img
        .resize_exact(size, size, image::imageops::FilterType::Lanczos3)
        .to_rgba8();
    let mut buf = Vec::new();
    PngEncoder::new(&mut buf)
        .write_image(&resized, size, size, image::ExtendedColorType::Rgba8)
        .map_err(|e| format!("failed to encode {size}x{size} icon png: {e}"))?;
    Ok(buf)
}

#[cfg(windows)]
fn create_hicon_for_size(size: u32) -> isize {
    #[link(name = "user32")]
    extern "system" {
        fn CreateIconFromResourceEx(
            presbits: *const u8,
            dw_res_size: u32,
            f_icon: i32,
            dw_ver: u32,
            cx_desired: i32,
            cy_desired: i32,
            flags: u32,
        ) -> isize;
    }
    let Ok(png) = encode_resized_icon_png(size) else {
        return 0;
    };
    unsafe {
        CreateIconFromResourceEx(
            png.as_ptr(),
            png.len() as u32,
            1,
            0x0003_0000,
            size as i32,
            size as i32,
            0,
        )
    }
}

/// Explicitly apply high-DPI Win32 `ICON_BIG` and `ICON_SMALL` (both WM_SETICON and WNDCLASS)
/// so Windows 11 Taskbar, Alt+Tab, and Window Switcher always display the crisp M-Weft icon
/// instead of a blank page or stretched 16px fallback.
pub(crate) fn apply_win32_window_icons(win: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        const WM_SETICON: u32 = 0x0080;
        const ICON_SMALL: usize = 0;
        const ICON_BIG: usize = 1;
        const GCLP_HICON: i32 = -14;
        const GCLP_HICONSM: i32 = -34;

        #[link(name = "user32")]
        extern "system" {
            fn SendMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
            fn SetClassLongPtrW(hwnd: isize, index: i32, new_long: isize) -> isize;
        }

        let Ok(raw_hwnd) = win.hwnd() else {
            return;
        };
        let hwnd = raw_hwnd.0 as isize;
        if hwnd == 0 {
            return;
        }
        let hicon_big = create_hicon_for_size(64);
        let hicon_small = create_hicon_for_size(32);
        unsafe {
            if hicon_big != 0 {
                SendMessageW(hwnd, WM_SETICON, ICON_BIG, hicon_big);
                SetClassLongPtrW(hwnd, GCLP_HICON, hicon_big);
            }
            if hicon_small != 0 {
                SendMessageW(hwnd, WM_SETICON, ICON_SMALL, hicon_small);
                SetClassLongPtrW(hwnd, GCLP_HICONSM, hicon_small);
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = win;
    }
}

/// Decode the high-resolution full-color M-Weft brand icon for Win32 ICON_BIG / ICON_SMALL.
pub(crate) fn load_app_icon_rgba() -> Result<Image<'static>, String> {
    let img = image::load_from_memory(APP_ICON_PNG)
        .map_err(|e| format!("failed to decode embedded app icon: {e}"))?;
    let resized = img.resize_exact(256, 256, image::imageops::FilterType::Lanczos3);
    let rgba = resized.to_rgba8();
    let (w, h) = rgba.dimensions();
    Ok(Image::new_owned(rgba.into_raw(), w, h))
}

/// Decode a crisp 32x32 full-color M-Weft icon for the Windows notification tray & overflow popup.
pub(crate) fn load_tray_icon_rgba() -> Result<Image<'static>, String> {
    let img = image::load_from_memory(APP_ICON_PNG)
        .map_err(|e| format!("failed to decode embedded tray icon: {e}"))?;
    let resized = img.resize_exact(32, 32, image::imageops::FilterType::Lanczos3);
    let rgba = resized.to_rgba8();
    let (w, h) = rgba.dimensions();
    Ok(Image::new_owned(rgba.into_raw(), w, h))
}

pub(crate) fn is_autostart_enabled() -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("reg.exe")
            .args(["query", RUN_KEY, "/v", RUN_VALUE])
            .creation_flags(0x0800_0000)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        false
    }
}

pub(crate) fn set_autostart_enabled(enabled: bool) -> Result<bool, String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if enabled {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let cmd = format!("\"{}\" --start-in-tray", exe.display());
            let out = std::process::Command::new("reg.exe")
                .args([
                    "add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", &cmd, "/f",
                ])
                .creation_flags(0x0800_0000)
                .output()
                .map_err(|e| e.to_string())?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            Ok(true)
        } else {
            let _ = std::process::Command::new("reg.exe")
                .args(["delete", RUN_KEY, "/v", RUN_VALUE, "/f"])
                .creation_flags(0x0800_0000)
                .output();
            Ok(false)
        }
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Ok(false)
    }
}

pub(crate) fn show_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        crate::single_instance::force_foreground_window(&win);
    }
}

pub(crate) fn shutdown_and_exit(app: &tauri::AppHandle, quitting: &AtomicBool) {
    quitting.store(true, Ordering::SeqCst);
    let _ = app.remove_tray_by_id("mweft-tray");
    if let Some(state) = app.try_state::<DesktopHostState>() {
        if let Some(ref bp) = state.browser_panel {
            bp.close_all();
        }
        if let Some(ref cap) = state.capsule {
            cap.close();
        }
        if let Ok(mut guard) = state.host.lock() {
            if let Some(host) = guard.take() {
                host.shutdown();
            }
        }
        if let Ok(mut si_guard) = state.single_instance.lock() {
            si_guard.take();
        }
    }
    app.exit(0);
}

pub(crate) fn setup_system_tray(
    app: &App,
    capsule: Arc<CapsuleManager>,
    quitting: Arc<AtomicBool>,
) -> Result<(), Box<dyn std::error::Error>> {
    let tray_icon = load_tray_icon_rgba()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

    let item_show = MenuItemBuilder::with_id("tray-show", "打开 M-Weft").build(app)?;
    let item_capsule =
        MenuItemBuilder::with_id("tray-capsule", "显示 / 隐藏悬浮胶囊").build(app)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let item_autostart = CheckMenuItemBuilder::with_id("tray-autostart", "开机自启")
        .checked(is_autostart_enabled())
        .build(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let item_quit = MenuItemBuilder::with_id("tray-quit", "退出 M-Weft").build(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[
            &item_show,
            &item_capsule,
            &sep1,
            &item_autostart,
            &sep2,
            &item_quit,
        ])
        .build()?;

    let autostart_item = item_autostart.clone();
    let capsule_cb = capsule;
    let quitting_cb = quitting;

    TrayIconBuilder::with_id("mweft-tray")
        .icon(tray_icon)
        .tooltip("M-Weft")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app_handle, event| match event.id().as_ref() {
            "tray-show" => show_main_window(app_handle),
            "tray-capsule" => {
                let _ = capsule_cb.handle_action(&serde_json::json!({ "action": "toggle" }));
            }
            "tray-autostart" => {
                let next = !is_autostart_enabled();
                let applied = set_autostart_enabled(next).unwrap_or(!next);
                let _ = autostart_item.set_checked(applied);
            }
            "tray-quit" => shutdown_and_exit(app_handle, &quitting_cb),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_app_and_tray_icons_decode_cleanly() {
        let app = load_app_icon_rgba().expect("decode 256x256 app icon");
        assert_eq!(app.width(), 256);
        assert_eq!(app.height(), 256);
        assert_eq!(app.rgba().len(), 256 * 256 * 4);

        let tray = load_tray_icon_rgba().expect("decode 32x32 tray icon");
        assert_eq!(tray.width(), 32);
        assert_eq!(tray.height(), 32);
        assert_eq!(tray.rgba().len(), 32 * 32 * 4);

        #[cfg(windows)]
        {
            #[link(name = "user32")]
            extern "system" {
                fn DestroyIcon(hicon: isize) -> i32;
            }
            let big = create_hicon_for_size(64);
            let small = create_hicon_for_size(32);
            assert_ne!(big, 0, "64x64 HICON creation must succeed on Windows");
            assert_ne!(small, 0, "32x32 HICON creation must succeed on Windows");
            unsafe {
                DestroyIcon(big);
                DestroyIcon(small);
            }
        }
    }
}
