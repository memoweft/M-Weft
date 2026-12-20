use crate::AppState;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Arc;
use super::helpers::*;

// ==================== AUXILIARY ROUTES ====================

pub(super) async fn activity_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let items: Vec<Value> = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT session_id, title, unread, updated_at FROM sessions
                 WHERE owner_id = ?1 AND unread > 0 AND deleted_at IS NULL
                 ORDER BY updated_at DESC LIMIT 50",
            )?;
            let rows = stmt.query_map(params![owner], |r| {
                let sid: String = r.get(0)?;
                let title: String = r.get(1)?;
                let unread: i64 = r.get(2)?;
                let updated_at: String = r.get(3)?;
                Ok(json!({
                    "id": sid,
                    "sessionId": sid,
                    "title": title,
                    "unread": unread,
                    "updatedAt": updated_at,
                }))
            })?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .unwrap_or_default();
    let unread_count: i64 = items
        .iter()
        .filter_map(|v| v["unread"].as_i64())
        .sum();
    Json(json!({
        "items": items,
        "timeZone": "Asia/Shanghai",
        "unreadCount": unread_count,
        "actionableCount": 0,
        "nextCursor": null,
        "syncCursor": "0",
        "snapshotCursor": "0",
        "generation": 1
    }))
}

pub(super) async fn activity_unread(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let unread_count: i64 = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT COALESCE(SUM(unread), 0) FROM sessions WHERE owner_id = ?1 AND deleted_at IS NULL",
                params![owner],
                |r| r.get(0),
            )
            .map_err(Into::into)
        })
        .unwrap_or(0);
    Json(json!({ "unreadCount": unread_count, "actionableCount": 0 }))
}

pub(super) async fn activity_read_all(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let updated = state
        .db
        .with_conn(|conn| {
            conn.execute(
                "UPDATE sessions SET unread = 0 WHERE owner_id = ?1 AND unread > 0",
                params![owner],
            )
            .map_err(Into::into)
        })
        .unwrap_or(0);
    let _ = state.change_tx.send(format!("activity:{owner}"));
    Json(json!({ "ok": true, "unreadCount": 0, "updated": updated }))
}

pub(super) async fn activity_read_one(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let updated = state
        .db
        .with_conn(|conn| {
            conn.execute(
                "UPDATE sessions SET unread = 0 WHERE owner_id = ?1 AND session_id = ?2 AND unread > 0",
                params![owner, id],
            )
            .map_err(Into::into)
        })
        .unwrap_or(0);
    let _ = state.change_tx.send(id);
    Json(json!({ "ok": true, "updated": updated }))
}

pub(super) async fn activity_changes() -> Json<Value> {
    Json(json!({
        "upserts": [],
        "removals": [],
        "nextCursor": "0",
        "snapshotCursor": "0",
        "unreadCount": 0,
        "actionableCount": 0,
        "hasMore": false
    }))
}

pub(super) async fn library_list() -> Json<Value> {
    Json(json!({ "items": [], "total": 0, "hasMore": false }))
}

pub(super) async fn library_item_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    artifact_preview_get(State(state), headers, Path(id)).await
}

pub(super) fn resolve_artifact_path_from_id(state: &AppState, owner: &str, artifact_id: &str) -> Option<(String, String)> {
    let seq_str = artifact_id.strip_prefix("art-")?;
    let seq: i64 = seq_str.parse().ok()?;
    state
        .db
        .with_conn(|conn| {
            let raw: Option<String> = conn
                .query_row(
                    "SELECT data_json FROM session_events WHERE owner_id = ?1 AND seq = ?2 LIMIT 1",
                    params![owner, seq],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(json_s) = raw else {
                return Ok(None);
            };
            let val: Value = serde_json::from_str(&json_s).unwrap_or_else(|_| json!({}));
            let fp = val["imagePath"]
                .as_str()
                .or_else(|| val["filePath"].as_str())
                .or_else(|| val["location"].as_str())
                .map(str::to_string);
            let Some(path) = fp else {
                return Ok(None);
            };
            let fname = std::path::Path::new(&path)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| path.clone());
            Ok(Some((path, fname)))
        })
        .ok()
        .flatten()
}

pub(super) async fn artifact_preview_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let Some((path, fname)) = resolve_artifact_path_from_id(&state, &owner, &id) else {
        return Json(json!({
            "kind": "missing",
            "item": { "id": id, "artifactId": id, "exists": false },
            "artifact": { "artifactId": id, "exists": false },
        }))
        .into_response();
    };
    if !std::path::Path::new(&path).is_file() {
        return Json(json!({
            "kind": "missing",
            "item": {
                "id": id,
                "artifactId": id,
                "fileName": fname,
                "filePath": path,
                "location": path,
                "path": path,
                "exists": false
            },
            "artifact": {
                "artifactId": id,
                "fileName": fname,
                "filePath": path,
                "location": path,
                "path": path,
                "exists": false
            },
        }))
        .into_response();
    }
    let lower = path.to_ascii_lowercase();
    let is_img = lower.ends_with(".png")
        || lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || lower.ends_with(".webp")
        || lower.ends_with(".gif");
    if is_img {
        let Ok(bytes) = std::fs::read(&path) else {
            return Json(json!({
                "kind": "missing",
                "item": { "id": id, "artifactId": id, "fileName": fname, "exists": false },
            }))
            .into_response();
        };
        let mime = if lower.ends_with(".png") {
            "image/png"
        } else if lower.ends_with(".webp") {
            "image/webp"
        } else {
            "image/jpeg"
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        return Json(json!({
            "kind": "image",
            "contentType": mime,
            "data": b64,
            "base64": b64,
            "item": {
                "id": id,
                "artifactId": id,
                "fileName": fname,
                "filePath": path,
                "location": path,
                "path": path,
                "exists": true
            },
            "artifact": {
                "artifactId": id,
                "fileName": fname,
                "filePath": path,
                "location": path,
                "path": path,
                "size": bytes.len(),
                "exists": true
            },
        }))
        .into_response();
    }
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Json(json!({
            "kind": "missing",
            "item": { "id": id, "artifactId": id, "fileName": fname, "exists": false },
        }))
        .into_response();
    };
    let is_md = lower.ends_with(".md") || lower.ends_with(".markdown");
    Json(json!({
        "kind": if is_md { "markdown" } else { "text" },
        "text": text,
        "content": text,
        "item": {
            "id": id,
            "artifactId": id,
            "fileName": fname,
            "filePath": path,
            "location": path,
            "path": path,
            "exists": true
        },
        "artifact": {
            "artifactId": id,
            "fileName": fname,
            "filePath": path,
            "location": path,
            "path": path,
            "size": text.len(),
            "exists": true
        },
    }))
    .into_response()
}

pub(super) async fn artifact_download_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let Some((path, fname)) = resolve_artifact_path_from_id(&state, &owner, &id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": { "code": "NOT_FOUND", "id": id } })),
        )
            .into_response();
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": { "code": "FILE_UNREADABLE" } })),
        )
            .into_response();
    };
    let lower = path.to_ascii_lowercase();
    let mime = if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".rs") || lower.ends_with(".txt") || lower.ends_with(".md") {
        "text/plain; charset=utf-8"
    } else {
        "application/octet-stream"
    };
    (
        [
            (header::CONTENT_TYPE, mime.to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{fname}\""),
            ),
        ],
        bytes,
    )
        .into_response()
}
