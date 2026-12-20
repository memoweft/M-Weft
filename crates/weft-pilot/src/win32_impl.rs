use crate::{PilotError, ScreenRect, UiElementNode, UiTreeSnapshot, WindowInfo};
use std::time::Instant;
use windows::Win32::Foundation::{CloseHandle, BOOL, HWND, LPARAM, RECT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW,
    PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION,
};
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
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetForegroundWindow, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetForegroundWindow,
    ShowWindow, SW_RESTORE,
};
use windows::core::PWSTR;

pub use crate::win32_input::{enable_dpi_awareness, get_virtual_screen_bounds};
use crate::win32_capture::capture_raw_bgra;

fn read_process_basename(pid: u32) -> String {
    if pid == 0 {
        return String::new();
    }
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut buf = vec![0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if !ok || len == 0 {
            return String::new();
        }
        let full = String::from_utf16_lossy(&buf[..(len as usize)]);
        std::path::Path::new(&full)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default()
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
        let process_name = read_process_basename(pid);

        let mut r = RECT::default();
        if GetWindowRect(hwnd, &mut r).is_err() {
            return None;
        }
        Some(WindowInfo {
            hwnd: hwnd.0 as isize,
            title,
            class_name,
            process_name,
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
        let proc_stem = w.process_name.trim_end_matches(".exe").to_lowercase();
        w.title.to_lowercase().contains(&needle)
            || w.class_name.to_lowercase().contains(&needle)
            || (!proc_stem.is_empty() && (proc_stem.contains(&needle) || needle.contains(&proc_stem)))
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

    // Hybrid WinRT OCR merge when UIA returns few elements or misses text/Edit inputs (CEF/Electron apps)
    let needs_ocr = nodes.len() < 28 || !nodes.iter().any(|n| n.control_type == "Edit");
    if needs_ocr && nodes.len() < cap {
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
                for cand in ocr_nodes {
                    if nodes.len() >= cap {
                        break;
                    }
                    let dup = nodes.iter().any(|existing| {
                        (existing.center_x - cand.center_x).abs() < 18
                            && (existing.center_y - cand.center_y).abs() < 14
                            && existing.name == cand.name
                    });
                    if !dup {
                        let mut item = cand;
                        item.index = nodes.len() + 1;
                        nodes.push(item);
                    }
                }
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
                    let len = children.Length().unwrap_or(0).min(96);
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
