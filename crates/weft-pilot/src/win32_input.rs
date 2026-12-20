use crate::{PilotError, ScreenRect};
use std::mem::size_of;
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
    KEYBD_EVENT_FLAGS, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
    MAPVK_VK_TO_VSC, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END,
    VK_ESCAPE, VK_HOME, VK_LEFT, VK_LMENU, VK_LWIN, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT,
    VK_SHIFT, VK_SPACE, VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN,
};

pub fn enable_dpi_awareness() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

pub fn get_virtual_screen_bounds() -> ScreenRect {
    unsafe {
        ScreenRect {
            left: GetSystemMetrics(SM_XVIRTUALSCREEN),
            top: GetSystemMetrics(SM_YVIRTUALSCREEN),
            width: GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1),
            height: GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1),
        }
    }
}

fn pixel_to_abs(px: i32, py: i32) -> (i32, i32) {
    let v = get_virtual_screen_bounds();
    let dx = (((px - v.left) as f64) * 65535.0 / (v.width.max(2) - 1) as f64).round() as i32;
    let dy = (((py - v.top) as f64) * 65535.0 / (v.height.max(2) - 1) as f64).round() as i32;
    (dx.clamp(0, 65535), dy.clamp(0, 65535))
}

fn mouse_input(
    dx: i32,
    dy: i32,
    flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS,
    data: u32,
) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

pub fn click_at(x: i32, y: i32, right_button: bool, double_click: bool) -> Result<(), PilotError> {
    enable_dpi_awareness();
    let (ax, ay) = pixel_to_abs(x, y);
    let move_flags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    let (down, up) = if right_button {
        (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
    } else {
        (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
    };
    let move_step = [mouse_input(ax, ay, move_flags, 0)];
    unsafe {
        SendInput(&move_step, size_of::<INPUT>() as i32);
    }
    std::thread::sleep(std::time::Duration::from_millis(35));
    let mut seq = vec![mouse_input(ax, ay, down, 0), mouse_input(ax, ay, up, 0)];
    if double_click {
        seq.push(mouse_input(ax, ay, down, 0));
        seq.push(mouse_input(ax, ay, up, 0));
    }
    unsafe {
        SendInput(&seq, size_of::<INPUT>() as i32);
    }
    Ok(())
}

pub fn scroll_at(x: i32, y: i32, delta: i32) -> Result<(), PilotError> {
    enable_dpi_awareness();
    let (ax, ay) = pixel_to_abs(x, y);
    let seq = [
        mouse_input(ax, ay, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, 0),
        mouse_input(0, 0, MOUSEEVENTF_WHEEL, delta as u32),
    ];
    unsafe {
        SendInput(&seq, size_of::<INPUT>() as i32);
    }
    Ok(())
}

pub fn type_unicode_text(text: &str) -> Result<(), PilotError> {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.is_empty() {
        return Ok(());
    }
    // Chunk Unicode keystrokes with tiny pauses so CEF/Electron inputs and IME hooks do not drop chars.
    for chunk in units.chunks(6) {
        let mut seq = Vec::with_capacity(chunk.len() * 2);
        for &unit in chunk {
            seq.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(0),
                        wScan: unit,
                        dwFlags: KEYEVENTF_UNICODE,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
            seq.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(0),
                        wScan: unit,
                        dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
        }
        unsafe {
            SendInput(&seq, size_of::<INPUT>() as i32);
        }
        if units.len() > 6 {
            std::thread::sleep(std::time::Duration::from_millis(6));
        }
    }
    Ok(())
}

fn map_virtual_key(name: &str) -> Option<(VIRTUAL_KEY, bool)> {
    match name.trim().to_ascii_lowercase().as_str() {
        "ctrl" | "control" => Some((VK_CONTROL, false)),
        "alt" => Some((VK_LMENU, false)),
        "shift" => Some((VK_SHIFT, false)),
        "win" | "meta" | "super" => Some((VK_LWIN, true)),
        "enter" | "return" => Some((VK_RETURN, false)),
        "esc" | "escape" => Some((VK_ESCAPE, false)),
        "tab" => Some((VK_TAB, false)),
        "space" => Some((VK_SPACE, false)),
        "backspace" | "back" => Some((VK_BACK, false)),
        "delete" | "del" => Some((VK_DELETE, true)),
        "home" => Some((VK_HOME, true)),
        "end" => Some((VK_END, true)),
        "pageup" | "pgup" => Some((VK_PRIOR, true)),
        "pagedown" | "pgdn" => Some((VK_NEXT, true)),
        "up" => Some((VK_UP, true)),
        "down" => Some((VK_DOWN, true)),
        "left" => Some((VK_LEFT, true)),
        "right" => Some((VK_RIGHT, true)),
        s if s.len() == 1 => {
            let b = s.as_bytes()[0].to_ascii_uppercase();
            if b.is_ascii_alphanumeric() {
                Some((VIRTUAL_KEY(b as u16), false))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn vk_input(vk: VIRTUAL_KEY, extended: bool, key_up: bool) -> INPUT {
    let scan = unsafe { MapVirtualKeyW(vk.0 as u32, MAPVK_VK_TO_VSC) as u16 };
    let mut flags = KEYBD_EVENT_FLAGS(0);
    if extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if key_up {
        flags |= KEYEVENTF_KEYUP;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

pub fn send_hotkey(keys: &[String]) -> Result<(), PilotError> {
    let vks: Vec<(VIRTUAL_KEY, bool)> = keys.iter().filter_map(|k| map_virtual_key(k)).collect();
    if vks.is_empty() {
        return Err(PilotError::Win32("no valid keys provided".to_string()));
    }
    if vks.len() == 1 {
        let (vk, ext) = vks[0];
        let seq = [vk_input(vk, ext, false), vk_input(vk, ext, true)];
        unsafe {
            SendInput(&seq, size_of::<INPUT>() as i32);
        }
        return Ok(());
    }
    // Hold modifiers across brief phases with real hardware scan codes for Chromium/CEF/Qt shortcuts.
    for &(vk, ext) in &vks[..vks.len() - 1] {
        let step = [vk_input(vk, ext, false)];
        unsafe {
            SendInput(&step, size_of::<INPUT>() as i32);
        }
    }
    std::thread::sleep(std::time::Duration::from_millis(16));
    let (main_vk, main_ext) = vks[vks.len() - 1];
    let main_seq = [vk_input(main_vk, main_ext, false), vk_input(main_vk, main_ext, true)];
    unsafe {
        SendInput(&main_seq, size_of::<INPUT>() as i32);
    }
    std::thread::sleep(std::time::Duration::from_millis(16));
    for &(vk, ext) in vks[..vks.len() - 1].iter().rev() {
        let step = [vk_input(vk, ext, true)];
        unsafe {
            SendInput(&step, size_of::<INPUT>() as i32);
        }
    }
    Ok(())
}
