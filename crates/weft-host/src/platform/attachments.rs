use crate::AppState;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use super::attachment_media::parse_image_dimensions;

pub(super) use super::attachment_media::enrich_user_message_attachments;

const MAX_TEXT_ATTACHMENT_BYTES: usize = 64 * 1024;

pub(super) fn attachments_dir(state: &AppState) -> PathBuf {
    let dir = state.data_dir.join("attachments");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub(super) fn sanitize_attachment_id(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(96)
        .collect()
}

pub(super) fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn sha256_ref_path(dir: &FsPath, sha256_hex: &str) -> PathBuf {
    dir.join(format!("sha256_{sha256_hex}.ref"))
}

pub(super) fn load_attachment_meta(dir: &FsPath, safe_id: &str) -> Option<Value> {
    let raw = std::fs::read_to_string(dir.join(format!("{safe_id}.json"))).ok()?;
    serde_json::from_str::<Value>(&raw).ok()
}

pub(super) fn resolve_attachment_safe_id(dir: &FsPath, attachment_id: &str) -> Option<String> {
    let direct = sanitize_attachment_id(attachment_id);
    if !direct.is_empty() && dir.join(format!("{direct}.bin")).is_file() {
        return Some(direct);
    }
    let hex_raw = attachment_id
        .strip_prefix("sha256:")
        .or_else(|| attachment_id.strip_prefix("SHA256:"))?;
    let hex = hex_raw.to_ascii_lowercase();
    if !is_sha256_hex(&hex) {
        return None;
    }
    let ref_file = sha256_ref_path(dir, &hex);
    if let Ok(target) = std::fs::read_to_string(&ref_file) {
        let safe = sanitize_attachment_id(target.trim());
        if !safe.is_empty() && dir.join(format!("{safe}.bin")).is_file() {
            return Some(safe);
        }
    }
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(meta) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if meta["sha256"]
            .as_str()
            .map(|s| s.eq_ignore_ascii_case(&hex))
            .unwrap_or(false)
        {
            if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                let safe = sanitize_attachment_id(stem);
                if !safe.is_empty() && dir.join(format!("{safe}.bin")).is_file() {
                    let _ = std::fs::write(&ref_file, &safe);
                    return Some(safe);
                }
            }
        }
    }
    None
}

pub(super) async fn store_attachment_blob(
    state: &AppState,
    attachment_id: &str,
    headers: &HeaderMap,
    q: &HashMap<String, String>,
    body: Bytes,
) -> Response {
    let safe_id = sanitize_attachment_id(attachment_id);
    if safe_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": { "code": "INVALID_ATTACHMENT_ID" } })),
        )
            .into_response();
    }
    let name = q.get("name").cloned().unwrap_or_else(|| safe_id.clone());
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    let sha256 = weft_core::crypto::sha256_hex(&body);
    let size = body.len();
    let dims = if content_type.starts_with("image/") {
        parse_image_dimensions(&body)
    } else {
        None
    };
    let dir = attachments_dir(state);
    if let Err(e) = std::fs::write(dir.join(format!("{safe_id}.bin")), &body) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": { "code": "WRITE_FAILED", "message": e.to_string() } })),
        )
            .into_response();
    }
    let mut meta = json!({
        "attachmentId": attachment_id,
        "name": name,
        "contentType": content_type,
        "size": size,
        "sha256": sha256,
    });
    if let Some((w, h)) = dims {
        if let Some(map) = meta.as_object_mut() {
            map.insert("width".to_string(), json!(w));
            map.insert("height".to_string(), json!(h));
        }
    }
    let _ = std::fs::write(
        dir.join(format!("{safe_id}.json")),
        serde_json::to_vec(&meta).unwrap_or_default(),
    );
    if is_sha256_hex(&sha256) {
        let _ = std::fs::write(sha256_ref_path(&dir, &sha256), &safe_id);
    }
    Json(json!({ "ok": true, "attachment": meta })).into_response()
}

pub(super) async fn read_attachment_blob(state: &AppState, attachment_id: &str) -> Response {
    let dir = attachments_dir(state);
    let Some(resolved_id) = resolve_attachment_safe_id(&dir, attachment_id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": { "code": "NOT_FOUND" } })),
        )
            .into_response();
    };
    let Ok(bytes) = std::fs::read(dir.join(format!("{resolved_id}.bin"))) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": { "code": "NOT_FOUND" } })),
        )
            .into_response();
    };
    let content_type = load_attachment_meta(&dir, &resolved_id)
        .and_then(|v| v["contentType"].as_str().map(str::to_string))
        .unwrap_or_else(|| "application/octet-stream".to_string());
    let cache = if attachment_id.starts_with("sha256:") || attachment_id.starts_with("SHA256:") {
        "private, max-age=31536000, immutable"
    } else {
        "private, max-age=300"
    };
    (
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, cache.to_string()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        ],
        bytes,
    )
        .into_response()
}

pub(super) async fn session_attachment_put(
    State(state): State<Arc<AppState>>,
    Path((_sid, attachment_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    store_attachment_blob(&state, &attachment_id, &headers, &q, body).await
}

pub(super) async fn session_attachment_get(
    State(state): State<Arc<AppState>>,
    Path((_sid, attachment_id)): Path<(String, String)>,
) -> Response {
    read_attachment_blob(&state, &attachment_id).await
}

pub(super) async fn sync_attachment_put(
    State(state): State<Arc<AppState>>,
    Path(attachment_id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    store_attachment_blob(&state, &attachment_id, &headers, &q, body).await
}

pub(super) async fn sync_attachment_get(
    State(state): State<Arc<AppState>>,
    Path(attachment_id): Path<String>,
) -> Response {
    read_attachment_blob(&state, &attachment_id).await
}

pub(super) fn load_attachment_image_data_urls(state: &AppState, body: &Value) -> Option<Vec<String>> {
    let mut urls = Vec::new();
    let dir = attachments_dir(state);
    for key in ["originalAttachments", "attachments", "images"] {
        if let Some(arr) = body.get(key).and_then(Value::as_array) {
            for item in arr {
                let att_id = item
                    .get("attachmentId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let ctype = item
                    .get("contentType")
                    .or_else(|| item.get("mimeType"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !att_id.is_empty() && ctype.starts_with("image/") {
                    if let Some(safe_id) = resolve_attachment_safe_id(&dir, att_id) {
                        if let Ok(bytes) = std::fs::read(dir.join(format!("{safe_id}.bin"))) {
                            let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                            let data_url = format!("data:{ctype};base64,{b64}");
                            if !urls.contains(&data_url) {
                                urls.push(data_url);
                            }
                        }
                    }
                }
            }
        }
    }
    if urls.is_empty() {
        None
    } else {
        Some(urls)
    }
}

fn is_text_like_attachment(content_type: &str, name: &str) -> bool {
    let ct = content_type.to_ascii_lowercase();
    if ct.starts_with("text/")
        || matches!(
            ct.as_str(),
            "application/json"
                | "application/xml"
                | "application/javascript"
                | "application/x-yaml"
                | "application/toml"
        )
    {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    [
        ".txt", ".md", ".json", ".csv", ".tsv", ".xml", ".yaml", ".yml", ".log", ".rs", ".ts",
        ".tsx", ".js", ".jsx", ".py", ".go", ".java", ".kt", ".swift", ".c", ".cpp", ".h", ".html",
        ".css", ".sql", ".sh", ".ps1", ".toml", ".ini", ".conf",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

pub(super) fn load_attachment_text_context(state: &AppState, body: &Value) -> Option<String> {
    let dir = attachments_dir(state);
    let mut blocks = Vec::new();
    let mut seen = HashSet::new();
    let mut total_bytes = 0usize;
    for key in ["attachments", "originalAttachments"] {
        let Some(arr) = body.get(key).and_then(Value::as_array) else {
            continue;
        };
        for item in arr {
            let att_id = item
                .get("attachmentId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let ctype = item
                .get("contentType")
                .or_else(|| item.get("mimeType"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(att_id);
            if att_id.is_empty() || ctype.starts_with("image/") || !is_text_like_attachment(ctype, name) {
                continue;
            }
            if !seen.insert(att_id.to_string()) {
                continue;
            }
            let Some(safe_id) = resolve_attachment_safe_id(&dir, att_id) else {
                continue;
            };
            let Ok(bytes) = std::fs::read(dir.join(format!("{safe_id}.bin"))) else {
                continue;
            };
            let remaining = MAX_TEXT_ATTACHMENT_BYTES.saturating_sub(total_bytes);
            if remaining == 0 {
                break;
            }
            let slice = &bytes[..bytes.len().min(remaining)];
            let text = String::from_utf8_lossy(slice);
            if text.trim().is_empty() {
                continue;
            }
            total_bytes += slice.len();
            let truncated_note = if bytes.len() > slice.len() {
                "\n... [truncated]"
            } else {
                ""
            };
            blocks.push(format!(
                "<attached_file name=\"{name}\">\n{text}{truncated_note}\n</attached_file>"
            ));
        }
    }
    if blocks.is_empty() {
        None
    } else {
        Some(blocks.join("\n\n"))
    }
}
