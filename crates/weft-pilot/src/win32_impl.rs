use crate::visual_grid;
use crate::{CaptureResult, PilotError, ScreenRect, UiElementNode, UiTreeSnapshot, WindowInfo};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder};
use std::io::Cursor;
use std::mem::size_of;
use std::time::Instant;
use weft_core::crypto::sha256_hex;
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, SRCCOPY,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement, TreeScope,
    TreeScope_Children, TreeScope_Element, UIA_AutomationIdPropertyId,
    UIA_BoundingRectanglePropertyId, UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId,
    UIA_ComboBoxControlTypeId, UIA_ControlTypePropertyId, UIA_DataItemControlTypeId,
    UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_HeaderItemControlTypeId,
    UIA_HyperlinkControlTypeId, UIA_ImageControlTypeId, UIA_IsOffscreenPropertyId,
    UIA_ListItemControlTypeId, UIA_MenuItemControlTypeId, UIA_NamePropertyId,
    UIA_RadioButtonControlTypeId, UIA_SeparatorControlTypeId, UIA_SliderControlTypeId,
    UIA_SplitButtonControlTypeId, UIA_TabItemControlTypeId, UIA_TextControlTypeId,
    UIA_TreeItemControlTypeId,
};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
    KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END,
    VK_ESCAPE, VK_HOME, VK_LEFT, VK_LMENU, VK_LWIN, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT,
    VK_SHIFT, VK_SPACE, VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetForegroundWindow, GetSystemMetrics, GetWindowRect,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    SetForegroundWindow, ShowWindow, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN, SW_RESTORE,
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

fn read_window_info(hwnd: HWND) -> Option<WindowInfo> {
    unsafe {
        if hwnd.0.is_null() {
            return None;
        }
        let len = GetWindowTextLengthW(hwnd);
        let mut title_buf = vec![0u16; (len.max(0) as usize) + 1];
        let copied = GetWindowTextW(hwnd, &mut title_buf);
        let title = String::from_utf16_lossy(&title_buf[..(copied.max(0) as usize)]);

        let mut class_buf = vec![0u16; 256];
        let clen = GetClassNameW(hwnd, &mut class_buf);
        let class_name = String::from_utf16_lossy(&class_buf[..(clen.max(0) as usize)]);

        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));

        let mut r = RECT::default();
        if GetWindowRect(hwnd, &mut r).is_err() {
            return None;
        }
        Some(WindowInfo {
            hwnd: hwnd.0 as isize,
            title,
            class_name,
            pid,
            rect: ScreenRect {
                left: r.left,
                top: r.top,
                width: (r.right - r.left).max(0),
                height: (r.bottom - r.top).max(0),
            },
        })
    }
}

pub fn get_foreground_window() -> Result<Option<WindowInfo>, PilotError> {
    let hwnd = unsafe { GetForegroundWindow() };
    Ok(read_window_info(hwnd))
}

unsafe extern "system" fn enum_window_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    if IsWindowVisible(hwnd).as_bool() {
        if let Some(info) = read_window_info(hwnd) {
            if !info.title.trim().is_empty() && info.rect.width > 20 && info.rect.height > 20 {
                let list = &mut *(lparam.0 as *mut Vec<WindowInfo>);
                list.push(info);
            }
        }
    }
    BOOL(1)
}

pub fn list_visible_windows() -> Result<Vec<WindowInfo>, PilotError> {
    let mut windows = Vec::new();
    unsafe {
        let _ = EnumWindows(
            Some(enum_window_cb),
            LPARAM(&mut windows as *mut Vec<WindowInfo> as isize),
        );
    }
    Ok(windows)
}

pub fn focus_window_by_hint(hint: &str) -> Result<Option<WindowInfo>, PilotError> {
    let needle = hint.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(None);
    }
    let wins = list_visible_windows()?;
    let target = wins.into_iter().find(|w| {
        w.title.to_lowercase().contains(&needle) || w.class_name.to_lowercase().contains(&needle)
    });
    if let Some(win) = &target {
        let hwnd = HWND(win.hwnd as *mut core::ffi::c_void);
        unsafe {
            let fg = GetForegroundWindow();
            let fg_tid = if !fg.0.is_null() {
                GetWindowThreadProcessId(fg, None)
            } else {
                0
            };
            let cur_tid = GetCurrentThreadId();
            let attached = fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(cur_tid, fg_tid, true).as_bool();
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            }
            let _ = SetForegroundWindow(hwnd);
            if attached {
                let _ = AttachThreadInput(cur_tid, fg_tid, false);
            }
        }
    }
    Ok(target)
}

fn capture_raw_bgra(rect: ScreenRect) -> Result<(u32, u32, Vec<u8>), PilotError> {
    let w = rect.width.clamp(1, 8192);
    let h = rect.height.clamp(1, 8192);

    let mut bgra = vec![0u8; (w as usize) * (h as usize) * 4];
    unsafe {
        let screen_dc = GetDC(HWND(std::ptr::null_mut()));
        if screen_dc.is_invalid() {
            return Err(PilotError::Win32("GetDC returned null".to_string()));
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_invalid() {
            ReleaseDC(HWND(std::ptr::null_mut()), screen_dc);
            return Err(PilotError::Win32("CreateCompatibleDC returned null".to_string()));
        }
        let bmp = CreateCompatibleBitmap(screen_dc, w, h);
        if bmp.is_invalid() {
            let _ = DeleteDC(mem_dc);
            ReleaseDC(HWND(std::ptr::null_mut()), screen_dc);
            return Err(PilotError::Win32("CreateCompatibleBitmap returned null".to_string()));
        }
        let old = SelectObject(mem_dc, bmp);

        let blit_res = BitBlt(mem_dc, 0, 0, w, h, screen_dc, rect.left, rect.top, SRCCOPY);
        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        if blit_res.is_ok() {
            GetDIBits(
                mem_dc,
                bmp,
                0,
                h as u32,
                Some(bgra.as_mut_ptr() as *mut core::ffi::c_void),
                &mut bmi,
                DIB_RGB_COLORS,
            );
        }

        SelectObject(mem_dc, old);
        let _ = DeleteObject(bmp);
        let _ = DeleteDC(mem_dc);
        ReleaseDC(HWND(std::ptr::null_mut()), screen_dc);
        blit_res.map_err(|e| PilotError::Win32(format!("BitBlt failed: {e}")))?;
    }
    Ok((w as u32, h as u32, bgra))
}

fn bgra_to_rgb(bgra: &[u8]) -> Vec<u8> {
    let mut rgb = Vec::with_capacity((bgra.len() / 4) * 3);
    for px in bgra.chunks_exact(4) {
        rgb.push(px[2]);
        rgb.push(px[1]);
        rgb.push(px[0]);
    }
    rgb
}

pub fn capture_screen(region: Option<ScreenRect>, jpeg_quality: Option<u8>) -> Result<CaptureResult, PilotError> {
    enable_dpi_awareness();
    let t0 = Instant::now();
    let rect = region.unwrap_or_else(get_virtual_screen_bounds);
    let (w, h, bgra) = capture_raw_bgra(rect)?;
    let rgb = bgra_to_rgb(&bgra);

    let mut out = Vec::with_capacity(64 * 1024);
    let format = if let Some(q) = jpeg_quality {
        let mut enc = JpegEncoder::new_with_quality(&mut out, q.clamp(30, 95));
        enc.encode(&rgb, w, h, ColorType::Rgb8.into())?;
        "jpeg".to_string()
    } else {
        let enc = PngEncoder::new(Cursor::new(&mut out));
        enc.write_image(&rgb, w, h, ColorType::Rgb8.into())?;
        "png".to_string()
    };

    let sha256 = sha256_hex(&out);
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let bytes_len = out.len();
    Ok(CaptureResult {
        width: w,
        height: h,
        format,
        sha256,
        elapsed_ms,
        bytes_len,
        bytes: out,
    })
}

pub fn capture_screen_annotated(
    region: Option<ScreenRect>,
    elements: &[UiElementNode],
    draw_grid: bool,
    jpeg_quality: u8,
) -> Result<(CaptureResult, ScreenRect, f64, f64), PilotError> {
    enable_dpi_awareness();
    let t0 = Instant::now();
    let rect = region.unwrap_or_else(get_virtual_screen_bounds);
    let (w, h, bgra) = capture_raw_bgra(rect)?;
    let rgb = bgra_to_rgb(&bgra);
    let (annotated, sx, sy) = visual_grid::annotate_for_vision(rgb, w, h, rect, elements, draw_grid);
    let out_w = annotated.width();
    let out_h = annotated.height();
    let mut out = Vec::with_capacity(64 * 1024);
    let mut enc = JpegEncoder::new_with_quality(&mut out, jpeg_quality.clamp(40, 95));
    enc.encode(annotated.as_raw(), out_w, out_h, ColorType::Rgb8.into())?;
    let sha256 = sha256_hex(&out);
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let bytes_len = out.len();
    Ok((
        CaptureResult {
            width: out_w,
            height: out_h,
            format: "jpeg".to_string(),
            sha256,
            elapsed_ms,
            bytes_len,
            bytes: out,
        },
        rect,
        sx,
        sy,
    ))
}

fn control_type_label(id: i32) -> Option<&'static str> {
    if id == UIA_ButtonControlTypeId.0 || id == UIA_SplitButtonControlTypeId.0 {
        Some("Button")
    } else if id == UIA_EditControlTypeId.0 {
        Some("Edit")
    } else if id == UIA_DocumentControlTypeId.0 {
        Some("Document")
    } else if id == UIA_HyperlinkControlTypeId.0 {
        Some("Link")
    } else if id == UIA_MenuItemControlTypeId.0 {
        Some("MenuItem")
    } else if id == UIA_TabItemControlTypeId.0 {
        Some("Tab")
    } else if id == UIA_ListItemControlTypeId.0 {
        Some("ListItem")
    } else if id == UIA_TreeItemControlTypeId.0 {
        Some("TreeItem")
    } else if id == UIA_DataItemControlTypeId.0 {
        Some("DataItem")
    } else if id == UIA_HeaderItemControlTypeId.0 {
        Some("HeaderItem")
    } else if id == UIA_CheckBoxControlTypeId.0 {
        Some("CheckBox")
    } else if id == UIA_RadioButtonControlTypeId.0 {
        Some("RadioButton")
    } else if id == UIA_ComboBoxControlTypeId.0 {
        Some("ComboBox")
    } else if id == UIA_SliderControlTypeId.0 {
        Some("Slider")
    } else if id == UIA_TextControlTypeId.0 {
        Some("Text")
    } else {
        None
    }
}

fn is_leaf_control_type(id: i32) -> bool {
    id == UIA_TextControlTypeId.0
        || id == UIA_ImageControlTypeId.0
        || id == UIA_SeparatorControlTypeId.0
        || id == UIA_EditControlTypeId.0
}

thread_local! {
    static THREAD_UIA: std::cell::RefCell<Option<(IUIAutomation, IUIAutomationCacheRequest)>> =
        const { std::cell::RefCell::new(None) };
}

unsafe fn get_or_init_uia() -> windows::core::Result<(IUIAutomation, IUIAutomationCacheRequest)> {
    THREAD_UIA.with(|cell| {
        if let Some(pair) = cell.borrow().as_ref() {
            return Ok(pair.clone());
        }
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)?;
        let req = uia.CreateCacheRequest()?;
        for prop_id in [
            UIA_BoundingRectanglePropertyId,
            UIA_ControlTypePropertyId,
            UIA_NamePropertyId,
            UIA_AutomationIdPropertyId,
            UIA_IsOffscreenPropertyId,
        ] {
            let _ = req.AddProperty(prop_id);
        }
        req.SetTreeScope(TreeScope(TreeScope_Element.0 | TreeScope_Children.0))?;
        if let Ok(cond) = uia.ControlViewCondition() {
            let _ = req.SetTreeFilter(&cond);
        }
        *cell.borrow_mut() = Some((uia.clone(), req.clone()));
        Ok((uia, req))
    })
}

pub fn observe_ui_tree(max_nodes: usize) -> Result<UiTreeSnapshot, PilotError> {
    enable_dpi_awareness();
    let t0 = Instant::now();
    let fg_hwnd = unsafe { GetForegroundWindow() };
    let window = read_window_info(fg_hwnd);
    let mut nodes = Vec::new();
    let cap = max_nodes.clamp(10, 200);

    unsafe {
        if let Ok((uia, req)) = get_or_init_uia() {
            let root_res = if !fg_hwnd.0.is_null() {
                uia.ElementFromHandleBuildCache(fg_hwnd, &req)
            } else {
                uia.GetRootElementBuildCache(&req)
            };
            if let Ok(root) = root_res {
                collect_uia_cached_bfs(&req, root, cap, &mut nodes);
            }
        }
    }

    // Automatic WinRT OCR fallback for self-rendered apps (NetEase CEF, Electron, etc.)
    if nodes.len() <= 4 {
        let ocr_rect = window
            .as_ref()
            .filter(|w| w.rect.width > 40 && w.rect.height > 40)
            .map(|w| w.rect)
            .unwrap_or_else(get_virtual_screen_bounds);
        if let Ok((w, h, bgra)) = capture_raw_bgra(ocr_rect) {
            if let Ok(ocr_nodes) = crate::ocr_winrt::recognize_bgra_region(
                ocr_rect.left,
                ocr_rect.top,
                w,
                h,
                &bgra,
                nodes.len() + 1,
            ) {
                nodes.extend(ocr_nodes);
            }
        }
    }

    Ok(UiTreeSnapshot {
        window,
        nodes,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
    })
}

unsafe fn collect_uia_cached_bfs(
    req: &IUIAutomationCacheRequest,
    root: IUIAutomationElement,
    max_nodes: usize,
    out: &mut Vec<UiElementNode>,
) {
    let mut queue = std::collections::VecDeque::new();
    let mut seen = std::collections::HashSet::<(i32, i32, i32, i32, String)>::new();
    queue.push_back((root, 0usize, true));
    let mut visited = 0usize;
    let visit_limit = max_nodes * 16;

    while let Some((elem, depth, has_cached_children)) = queue.pop_front() {
        if out.len() >= max_nodes || visited >= visit_limit {
            break;
        }
        visited += 1;

        let ctrl_id = elem.CachedControlType().map(|c| c.0).unwrap_or(0);
        let offscreen = elem.CachedIsOffscreen().map(|b| b.as_bool()).unwrap_or(false);

        if !offscreen {
            if let Ok(rect) = elem.CachedBoundingRectangle() {
                let w = rect.right - rect.left;
                let h = rect.bottom - rect.top;
                if w > 4 && h > 4 {
                    if let Some(kind) = control_type_label(ctrl_id) {
                        let name = elem.CachedName().map(|b| b.to_string()).unwrap_or_default();
                        let auto_id = elem
                            .CachedAutomationId()
                            .map(|b| b.to_string())
                            .unwrap_or_default();
                        let trimmed = name.trim();
                        if !trimmed.is_empty() || kind == "Edit" {
                            let dedup_key = (
                                rect.left / 4,
                                rect.top / 4,
                                w / 4,
                                h / 4,
                                trimmed.chars().take(24).collect(),
                            );
                            if seen.insert(dedup_key) {
                                let idx = out.len() + 1;
                                out.push(UiElementNode {
                                    index: idx,
                                    control_type: kind.to_string(),
                                    name: trimmed.chars().take(60).collect(),
                                    automation_id: auto_id.chars().take(48).collect(),
                                    rect: ScreenRect {
                                        left: rect.left,
                                        top: rect.top,
                                        width: w,
                                        height: h,
                                    },
                                    center_x: rect.left + w / 2,
                                    center_y: rect.top + h / 2,
                                });
                            }
                        }
                    }
                }
            }
        }

        if depth < 20 && !is_leaf_control_type(ctrl_id) && out.len() < max_nodes {
            let expanded = if has_cached_children {
                Ok(elem)
            } else {
                elem.BuildUpdatedCache(req)
            };
            if let Ok(parent) = expanded {
                if let Ok(children) = parent.GetCachedChildren() {
                    let len = children.Length().unwrap_or(0).min(48);
                    for i in 0..len {
                        if let Ok(child) = children.GetElement(i) {
                            queue.push_back((child, depth + 1, false));
                        }
                    }
                }
            }
        }
    }
}

fn pixel_to_abs(px: i32, py: i32) -> (i32, i32) {
    let v = get_virtual_screen_bounds();
    let dx = (((px - v.left) as f64) * 65535.0 / (v.width.max(2) - 1) as f64).round() as i32;
    let dy = (((py - v.top) as f64) * 65535.0 / (v.height.max(2) - 1) as f64).round() as i32;
    (dx.clamp(0, 65535), dy.clamp(0, 65535))
}

fn mouse_input(dx: i32, dy: i32, flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS, data: u32) -> INPUT {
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
    let mut seq = Vec::with_capacity(text.len() * 2);
    for unit in text.encode_utf16() {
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
    if !seq.is_empty() {
        unsafe {
            SendInput(&seq, size_of::<INPUT>() as i32);
        }
    }
    Ok(())
}

fn map_virtual_key(name: &str) -> Option<VIRTUAL_KEY> {
    match name.trim().to_ascii_lowercase().as_str() {
        "ctrl" | "control" => Some(VK_CONTROL),
        "alt" => Some(VK_LMENU),
        "shift" => Some(VK_SHIFT),
        "win" | "meta" | "super" => Some(VK_LWIN),
        "enter" | "return" => Some(VK_RETURN),
        "esc" | "escape" => Some(VK_ESCAPE),
        "tab" => Some(VK_TAB),
        "space" => Some(VK_SPACE),
        "backspace" | "back" => Some(VK_BACK),
        "delete" | "del" => Some(VK_DELETE),
        "home" => Some(VK_HOME),
        "end" => Some(VK_END),
        "pageup" | "pgup" => Some(VK_PRIOR),
        "pagedown" | "pgdn" => Some(VK_NEXT),
        "up" => Some(VK_UP),
        "down" => Some(VK_DOWN),
        "left" => Some(VK_LEFT),
        "right" => Some(VK_RIGHT),
        s if s.len() == 1 => {
            let b = s.as_bytes()[0].to_ascii_uppercase();
            if b.is_ascii_alphanumeric() {
                Some(VIRTUAL_KEY(b as u16))
            } else {
                None
            }
        }
        _ => None,
    }
}

pub fn send_hotkey(keys: &[String]) -> Result<(), PilotError> {
    let vks: Vec<VIRTUAL_KEY> = keys.iter().filter_map(|k| map_virtual_key(k)).collect();
    if vks.is_empty() {
        return Err(PilotError::Win32("no valid keys provided".to_string()));
    }
    let mut seq = Vec::with_capacity(vks.len() * 2);
    for &vk in &vks {
        seq.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: Default::default(),
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        });
    }
    for &vk in vks.iter().rev() {
        seq.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: KEYEVENTF_KEYUP,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        });
    }
    unsafe {
        SendInput(&seq, size_of::<INPUT>() as i32);
    }
    Ok(())
}
