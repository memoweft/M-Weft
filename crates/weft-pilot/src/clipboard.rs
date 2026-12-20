//! Native Win32 clipboard-preserving text paste for reliable CJK, multiline, and search-box input.
//! Saves the user's existing Unicode clipboard content, pastes via Ctrl+V, and restores it cleanly.

use crate::win32_input::{send_hotkey, type_unicode_text};
use crate::PilotError;
use std::ptr::copy_nonoverlapping;
use std::thread;
use std::time::Duration;
use windows::Win32::Foundation::{HANDLE, HGLOBAL, HWND};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

const CF_UNICODETEXT_FMT: u32 = 13;

fn open_clipboard_with_retry() -> bool {
    for _ in 0..6 {
        if unsafe { OpenClipboard(HWND::default()).is_ok() } {
            return true;
        }
        thread::sleep(Duration::from_millis(15));
    }
    false
}

/// Read current UTF-16 text from the Windows clipboard without altering ownership.
pub fn read_clipboard_text() -> Option<String> {
    if !open_clipboard_with_retry() {
        return None;
    }
    let result = unsafe {
        if IsClipboardFormatAvailable(CF_UNICODETEXT_FMT).is_err() {
            None
        } else if let Ok(handle) = GetClipboardData(CF_UNICODETEXT_FMT) {
            let hglobal = HGLOBAL(handle.0);
            let ptr = GlobalLock(hglobal) as *const u16;
            if ptr.is_null() {
                None
            } else {
                let mut len = 0usize;
                while len < 1_048_576 && *ptr.add(len) != 0 {
                    len += 1;
                }
                let slice = std::slice::from_raw_parts(ptr, len);
                let text = String::from_utf16_lossy(slice);
                let _ = GlobalUnlock(hglobal);
                Some(text)
            }
        } else {
            None
        }
    };
    unsafe {
        let _ = CloseClipboard();
    }
    result
}

/// Write UTF-16 text into the Windows clipboard.
pub fn write_clipboard_text(text: &str) -> Result<(), PilotError> {
    if !open_clipboard_with_retry() {
        return Err(PilotError::Win32("clipboard locked by another application".into()));
    }
    let write_res = unsafe {
        let _ = EmptyClipboard();
        let mut units: Vec<u16> = text.encode_utf16().collect();
        units.push(0);
        let byte_len = units.len() * std::mem::size_of::<u16>();
        let Ok(hmem) = GlobalAlloc(GMEM_MOVEABLE, byte_len) else {
            return Err(PilotError::Win32("GlobalAlloc failed for clipboard".into()));
        };
        let dst = GlobalLock(hmem) as *mut u16;
        if dst.is_null() {
            return Err(PilotError::Win32("GlobalLock failed for clipboard".into()));
        }
        copy_nonoverlapping(units.as_ptr(), dst, units.len());
        let _ = GlobalUnlock(hmem);
        SetClipboardData(CF_UNICODETEXT_FMT, HANDLE(hmem.0))
            .map(|_| ())
            .map_err(|e| PilotError::Win32(format!("SetClipboardData failed: {e}")))
    };
    unsafe {
        let _ = CloseClipboard();
    }
    write_res
}

/// Paste Unicode text into the focused Windows control while preserving the user's previous clipboard.
/// Falls back to direct Unicode SendInput typing if the clipboard cannot be acquired.
pub fn paste_text_preserving_clipboard(text: &str, clear_first: bool) -> Result<bool, PilotError> {
    if clear_first {
        let _ = send_hotkey(&["ctrl".to_string(), "a".to_string()]);
        thread::sleep(Duration::from_millis(40));
        let _ = send_hotkey(&["backspace".to_string()]);
        thread::sleep(Duration::from_millis(40));
    }
    if text.is_empty() {
        return Ok(true);
    }

    let previous = read_clipboard_text();
    if write_clipboard_text(text).is_err() {
        type_unicode_text(text)?;
        return Ok(false);
    }
    thread::sleep(Duration::from_millis(25));
    let paste_res = send_hotkey(&["ctrl".to_string(), "v".to_string()]);
    thread::sleep(Duration::from_millis(75));

    if let Some(prev) = previous {
        let _ = write_clipboard_text(&prev);
    }
    paste_res?;
    Ok(true)
}
