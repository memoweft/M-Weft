use crate::AppState;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;
use super::helpers::*;
use super::chats::{chat_get, chat_patch};
use super::chats_helpers::*;
use super::commands::commands_submit;

pub(super) async fn sessions_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    let archived_filter = q.get("archived").map(String::as_str).unwrap_or("false");
    let mut sessions = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT * FROM sessions WHERE owner_id = ?1 ORDER BY pinned DESC, updated_at DESC",
            )?;
            let rows = stmt.query_map(params![owner], |r| session_row_to_json(&state, r))?;
            let mut out = Vec::new();
            for row in rows {
                let item = row?;
                let is_arch = item["archived"].as_bool().unwrap_or(false);
                if archived_filter == "all"
                    || (archived_filter == "true" && is_arch)
                    || (archived_filter == "false" && !is_arch)
                {
                    out.push(item);
                }
            }
            Ok(out)
        })
        .unwrap_or_default();
    attach_sessions_telemetry(&state, &owner, &mut sessions);
    Json(json!({
        "sessions": sessions,
        "groups": [],
        "statusSummary": {},
        "snapshotAt": Utc::now().to_rfc3339(),
    }))
}

pub(super) async fn session_temporary_create(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mut wrapped = body;
    if let Some(obj) = wrapped.as_object_mut() {
        obj.insert("kind".to_string(), json!("session.create"));
        obj.insert("temporary".to_string(), json!(true));
    }
    commands_submit(State(state), headers, Json(wrapped)).await
}

pub(super) async fn session_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    chat_get(State(state), headers, Path(id)).await
}

pub(super) async fn session_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    chat_patch(State(state), headers, Path(id), Json(body)).await
}

pub(super) async fn session_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "DELETE FROM session_events WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2)",
            params![owner, id],
        )?;
        conn.execute(
            "DELETE FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) AND kind != 'main'",
            params![owner, id],
        )?;
        conn.execute(
            "DELETE FROM kv_settings WHERE owner_id = ?1 AND key = ?2",
            params![owner, format!("session_telemetry:{id}")],
        )?;
        Ok(())
    });
    let _ = state.change_tx.send(id);
    Json(json!({ "ok": true }))
}

pub(super) async fn session_chat_resolve(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let (chat_id, kind) = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT chat_id, kind FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) LIMIT 1",
                params![owner, id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten()
        .unwrap_or_else(|| (format!("chat-{id}"), "side".to_string()));
    Json(json!({ "sessionId": id, "chatId": chat_id, "kind": kind }))
}

pub(super) async fn session_message_branches_get() -> Json<Value> {
    Json(json!({ "groups": [] }))
}

pub(super) async fn session_message_branches_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let target_seq = body.get("seq").and_then(|v| v.as_i64()).unwrap_or(i64::MAX);
    let request_id = body
        .get("requestId")
        .and_then(|v| v.as_str())
        .unwrap_or("branch");
    let model_profile = body
        .get("modelProfileId")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let all_events = read_events_for_key(&state, &owner, false, &id, -1, 500);
    // Find the target user.message at or immediately before target_seq
    let target_user = all_events
        .iter()
        .filter(|ev| ev["type"].as_str() == Some("user.message") && ev["seq"].as_i64().unwrap_or(0) <= target_seq)
        .last()
        .cloned();
    let target_text = target_user
        .as_ref()
        .and_then(|ev| ev["data"]["text"].as_str())
        .unwrap_or("")
        .to_string();
    let target_turn = target_user
        .as_ref()
        .and_then(|ev| ev["data"]["turn"].as_i64());
    let cutoff_seq = if let Some(tn) = target_turn {
        all_events
            .iter()
            .find(|ev| ev["data"]["turn"].as_i64() == Some(tn))
            .and_then(|ev| ev["seq"].as_i64())
            .unwrap_or(target_seq)
    } else {
        target_user
            .as_ref()
            .and_then(|ev| ev["seq"].as_i64())
            .unwrap_or(target_seq)
    };

    let new_sid = format!("sess-{}", Uuid::new_v4().simple());
    let new_cid = format!("chat-{}", Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();

    let (def_deep, def_effort) = default_thinking_for_owner(&state, &owner);
    let _ = state.db.with_conn(|conn| {
        let (orig_title, orig_model, p_deep, p_effort): (String, Option<String>, i64, String) = conn
            .query_row(
                "SELECT title, model_profile_id, deep_thinking, thinking_effort FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) LIMIT 1",
                params![owner, id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap_or_else(|_| ("新对话".to_string(), None, i64::from(def_deep), def_effort.clone()));
        let chosen_model = model_profile.or(orig_model);
        conn.execute(
            "INSERT INTO sessions (owner_id, session_id, chat_id, kind, title, model_profile_id, approval_mode, deep_thinking, thinking_effort, pinned, archived, unread, running, revision, content_revision, created_at, updated_at)
             VALUES (?1,?2,?3,'side',?4,?5,'auto',?6,?7,0,0,0,0,1,1,?8,?8)",
            params![owner, new_sid, new_cid, orig_title, chosen_model, p_deep, p_effort, now],
        )?;
        for ev in all_events.iter().filter(|e| e["seq"].as_i64().unwrap_or(0) < cutoff_seq) {
            let et = ev["type"].as_str().unwrap_or("user.message");
            let data_s = serde_json::to_string(&ev["data"]).unwrap_or_else(|_| "{}".to_string());
            let eid = format!("ev-{}", Uuid::new_v4().simple());
            conn.execute(
                "INSERT INTO session_events (owner_id, session_id, chat_id, event_id, event_type, data_json, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![owner, new_sid, new_cid, eid, et, data_s, ev["at"].as_str().unwrap_or(&now)],
            )?;
        }
        Ok(())
    });

    Json(json!({
        "ok": true,
        "sessionId": new_sid,
        "chatId": new_cid,
        "sendRequestId": format!("{request_id}.send"),
        "text": target_text,
    }))
    .into_response()
}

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
    let dir = attachments_dir(state);
    if let Err(e) = std::fs::write(dir.join(format!("{safe_id}.bin")), &body) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": { "code": "WRITE_FAILED", "message": e.to_string() } })),
        )
            .into_response();
    }
    let meta = json!({
        "attachmentId": attachment_id,
        "name": name,
        "contentType": content_type,
        "size": size,
        "sha256": sha256,
    });
    let _ = std::fs::write(
        dir.join(format!("{safe_id}.json")),
        serde_json::to_vec(&meta).unwrap_or_default(),
    );
    Json(json!({ "ok": true, "attachment": meta })).into_response()
}

pub(super) async fn read_attachment_blob(state: &AppState, attachment_id: &str) -> Response {
    let safe_id = sanitize_attachment_id(attachment_id);
    let dir = attachments_dir(state);
    let bin_path = dir.join(format!("{safe_id}.bin"));
    let Ok(bytes) = std::fs::read(&bin_path) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response();
    };
    let content_type = std::fs::read_to_string(dir.join(format!("{safe_id}.json")))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["contentType"].as_str().map(str::to_string))
        .unwrap_or_else(|| "application/octet-stream".to_string());
    ([(header::CONTENT_TYPE, content_type)], bytes).into_response()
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

pub(super) async fn session_events(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let after_seq = q
        .get("afterSeq")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(-1);
    let limit = q
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(120)
        .clamp(1, 500);
    let wait_ms = q
        .get("waitMs")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
        .min(15_000);
    let wait_seq = q
        .get("waitSeq")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(-1);

    let mut events = read_events_for_key(&state, &owner, false, &id, after_seq, limit);
    let (mut live_events, mut live_rev) = read_live_stream_for_key(&state, &id);
    if events.is_empty() && live_rev <= wait_seq && wait_ms > 0 {
        let mut rx = state.change_tx.subscribe();
        let _ = tokio::time::timeout(Duration::from_millis(wait_ms), async {
            while let Ok(changed_key) = rx.recv().await {
                if changed_key == id {
                    break;
                }
            }
        })
        .await;
        events = read_events_for_key(&state, &owner, false, &id, after_seq, limit);
        let pair = read_live_stream_for_key(&state, &id);
        live_events = pair.0;
        live_rev = pair.1;
    }
    let next_seq = events
        .last()
        .and_then(|e| e["seq"].as_i64())
        .unwrap_or(after_seq.max(0))
        .max(after_seq);
    let telemetry = load_session_telemetry(&state, &owner, &id);
    Json(json!({
        "events": events,
        "nextSeq": next_seq,
        "liveSeq": live_rev,
        "liveEvents": live_events,
        "telemetry": telemetry,
        "nextBeforeSeq": null,
        "hasOlder": false,
        "hasMore": false,
    }))
}

pub(super) async fn session_changes(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let cursor = q
        .get("cursor")
        .or_else(|| q.get("afterSeq"))
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let wait_ms = q
        .get("waitMs")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
        .min(15_000);
    let mut events = read_events_for_key(&state, &owner, false, &id, cursor, 100);
    if events.is_empty() && wait_ms > 0 {
        let mut rx = state.change_tx.subscribe();
        let _ = tokio::time::timeout(Duration::from_millis(wait_ms), async {
            while let Ok(changed_key) = rx.recv().await {
                if changed_key == id {
                    break;
                }
            }
        })
        .await;
        events = read_events_for_key(&state, &owner, false, &id, cursor, 100);
    }
    let (live_events, live_rev) = read_live_stream_for_key(&state, &id);
    Json(json!({
        "events": events,
        "upserts": events,
        "removals": [],
        "liveEvents": live_events,
        "liveRevision": live_rev,
        "liveSeq": live_rev,
        "hasMore": false,
    }))
}

