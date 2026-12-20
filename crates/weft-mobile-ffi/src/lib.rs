//! Cross-platform C-ABI native bridge exposing M-Weft pure-Rust core & SQLite FTS5 memory engine
//! to Android (JNI/NDK), iOS/watchOS (Swift C interop), and external native hosts.
//! Every extern "C" entrypoint is panic-isolated (`catch_unwind`) and null-pointer checked.

use serde_json::json;
use std::ffi::{CStr, CString};
use std::os::raw::c_char;
use std::panic::catch_unwind;
use std::ptr;
use weft_core::{assess_memory_quality, mask_secret_text, MemoryLayer};
use weft_memory::{AddManualInput, MemoryService};
use weft_storage::WeftDb;

pub struct WeftMemoryHandle {
    service: MemoryService,
}

fn to_c_string(s: String) -> *mut c_char {
    let clean = s.replace('\0', "");
    CString::new(clean)
        .map(CString::into_raw)
        .unwrap_or(ptr::null_mut())
}

unsafe fn from_c_str(ptr_c: *const c_char) -> Option<String> {
    if ptr_c.is_null() {
        return None;
    }
    CStr::from_ptr(ptr_c).to_str().ok().map(str::to_string)
}

#[no_mangle]
pub extern "C" fn weft_ffi_version() -> *mut c_char {
    to_c_string(env!("CARGO_PKG_VERSION").to_string())
}

#[no_mangle]
pub unsafe extern "C" fn weft_ffi_free_string(s: *mut c_char) {
    if !s.is_null() {
        let _ = CString::from_raw(s);
    }
}

#[no_mangle]
pub unsafe extern "C" fn weft_ffi_mask_secret_json(input: *const c_char) -> *mut c_char {
    let res = catch_unwind(|| {
        let Some(text) = from_c_str(input) else {
            return json!({ "ok": false, "error": "NULL_INPUT" }).to_string();
        };
        let masked = mask_secret_text(&text);
        json!({ "ok": true, "text": masked.text, "masked": masked.masked }).to_string()
    })
    .unwrap_or_else(|_| json!({ "ok": false, "error": "PANIC" }).to_string());
    to_c_string(res)
}

#[no_mangle]
pub unsafe extern "C" fn weft_ffi_assess_quality_json(
    input: *const c_char,
    layer: *const c_char,
) -> *mut c_char {
    let res = catch_unwind(|| {
        let Some(text) = from_c_str(input) else {
            return json!({ "ok": false, "error": "NULL_INPUT" }).to_string();
        };
        let layer_parsed = from_c_str(layer)
            .as_deref()
            .and_then(MemoryLayer::from_str_opt)
            .unwrap_or(MemoryLayer::Profile);
        let verdict = assess_memory_quality(&text, layer_parsed, false);
        json!({
            "ok": true,
            "suspect": verdict.suspect,
            "reason": verdict.reason,
            "suggestedText": verdict.suggested_text,
        })
        .to_string()
    })
    .unwrap_or_else(|_| json!({ "ok": false, "error": "PANIC" }).to_string());
    to_c_string(res)
}

#[no_mangle]
pub unsafe extern "C" fn weft_ffi_open_memory_db(db_path: *const c_char) -> *mut WeftMemoryHandle {
    catch_unwind(|| {
        let Some(path) = from_c_str(db_path) else {
            return ptr::null_mut();
        };
        let db = if path == ":memory:" {
            WeftDb::open_in_memory()
        } else {
            WeftDb::open(path)
        };
        match db {
            Ok(d) => Box::into_raw(Box::new(WeftMemoryHandle {
                service: MemoryService::new(d),
            })),
            Err(_) => ptr::null_mut(),
        }
    })
    .unwrap_or(ptr::null_mut())
}

#[no_mangle]
pub unsafe extern "C" fn weft_ffi_close_memory_db(handle: *mut WeftMemoryHandle) {
    if !handle.is_null() {
        let _ = catch_unwind(|| {
            drop(Box::from_raw(handle));
        });
    }
}

#[no_mangle]
pub unsafe extern "C" fn weft_ffi_add_manual_memory_json(
    handle: *mut WeftMemoryHandle,
    owner_id: *const c_char,
    payload_json: *const c_char,
) -> *mut c_char {
    let res = catch_unwind(|| {
        if handle.is_null() {
            return json!({ "ok": false, "error": "NULL_HANDLE" }).to_string();
        }
        let Some(owner) = from_c_str(owner_id) else {
            return json!({ "ok": false, "error": "NULL_OWNER" }).to_string();
        };
        let Some(raw) = from_c_str(payload_json) else {
            return json!({ "ok": false, "error": "NULL_PAYLOAD" }).to_string();
        };
        let Ok(input) = serde_json::from_str::<AddManualInput>(&raw) else {
            return json!({ "ok": false, "error": "INVALID_JSON" }).to_string();
        };
        let svc = &(*handle).service;
        match svc.add_manual(&owner, input) {
            Ok(item) => json!({ "ok": true, "item": item }).to_string(),
            Err(e) => json!({ "ok": false, "error": e.to_string() }).to_string(),
        }
    })
    .unwrap_or_else(|_| json!({ "ok": false, "error": "PANIC" }).to_string());
    to_c_string(res)
}

#[no_mangle]
pub unsafe extern "C" fn weft_ffi_search_memories_json(
    handle: *mut WeftMemoryHandle,
    owner_id: *const c_char,
    query: *const c_char,
    limit: u32,
) -> *mut c_char {
    let res = catch_unwind(|| {
        if handle.is_null() {
            return json!({ "ok": false, "error": "NULL_HANDLE" }).to_string();
        }
        let Some(owner) = from_c_str(owner_id) else {
            return json!({ "ok": false, "error": "NULL_OWNER" }).to_string();
        };
        let q = from_c_str(query).unwrap_or_default();
        let svc = &(*handle).service;
        match svc.search_memories(&owner, &q, (limit as usize).clamp(1, 200)) {
            Ok(items) => json!({ "ok": true, "items": items }).to_string(),
            Err(e) => json!({ "ok": false, "error": e.to_string() }).to_string(),
        }
    })
    .unwrap_or_else(|_| json!({ "ok": false, "error": "PANIC" }).to_string());
    to_c_string(res)
}

#[no_mangle]
pub unsafe extern "C" fn weft_ffi_build_sphere_json(
    handle: *mut WeftMemoryHandle,
    owner_id: *const c_char,
    limit: u32,
) -> *mut c_char {
    let res = catch_unwind(|| {
        if handle.is_null() {
            return json!({ "ok": false, "error": "NULL_HANDLE" }).to_string();
        }
        let Some(owner) = from_c_str(owner_id) else {
            return json!({ "ok": false, "error": "NULL_OWNER" }).to_string();
        };
        let svc = &(*handle).service;
        match svc.build_sphere(&owner, (limit as usize).clamp(1, 1000), true) {
            Ok(sphere) => json!({ "ok": true, "sphere": sphere }).to_string(),
            Err(e) => json!({ "ok": false, "error": e.to_string() }).to_string(),
        }
    })
    .unwrap_or_else(|_| json!({ "ok": false, "error": "PANIC" }).to_string());
    to_c_string(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    unsafe fn take_string(ptr_c: *mut c_char) -> String {
        assert!(!ptr_c.is_null());
        let s = CStr::from_ptr(ptr_c).to_str().unwrap().to_string();
        weft_ffi_free_string(ptr_c);
        s
    }

    #[test]
    fn c_abi_lifecycle_masking_and_null_safety() {
        unsafe {
            let ver = take_string(weft_ffi_version());
            assert!(ver.starts_with("2.0"));

            // Null safety
            let null_mask: serde_json::Value =
                serde_json::from_str(&take_string(weft_ffi_mask_secret_json(ptr::null()))).unwrap();
            assert_eq!(null_mask["ok"], false);

            // Secret mask
            let raw = CString::new("服务器登录密码：DemoSecret2026!").unwrap();
            let masked: serde_json::Value =
                serde_json::from_str(&take_string(weft_ffi_mask_secret_json(raw.as_ptr()))).unwrap();
            assert_eq!(masked["masked"], true);
            assert!(!masked["text"].as_str().unwrap().contains("DemoSecret2026!"));

            // Full SQLite FTS5 memory DB via opaque C handle
            let db_path = CString::new(":memory:").unwrap();
            let h = weft_ffi_open_memory_db(db_path.as_ptr());
            assert!(!h.is_null());

            let owner = CString::new("mobile-owner").unwrap();
            let payload = CString::new(
                r#"{"text":"2000年生，喜欢深空星云和纯白克制界面","topic":"生活偏好","pinned":true}"#,
            )
            .unwrap();
            let added: serde_json::Value = serde_json::from_str(&take_string(
                weft_ffi_add_manual_memory_json(h, owner.as_ptr(), payload.as_ptr()),
            ))
            .unwrap();
            assert_eq!(added["ok"], true);

            let q = CString::new("深空星云").unwrap();
            let hits: serde_json::Value = serde_json::from_str(&take_string(
                weft_ffi_search_memories_json(h, owner.as_ptr(), q.as_ptr(), 10),
            ))
            .unwrap();
            assert_eq!(hits["items"].as_array().unwrap().len(), 1);

            let sphere: serde_json::Value = serde_json::from_str(&take_string(
                weft_ffi_build_sphere_json(h, owner.as_ptr(), 100),
            ))
            .unwrap();
            assert_eq!(sphere["sphere"]["items"].as_array().unwrap().len(), 1);

            weft_ffi_close_memory_db(h);
        }
    }
}
