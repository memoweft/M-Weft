use crate::AppState;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;
use super::helpers::*;
use super::chats_helpers::*;

pub(super) async fn chats_main(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    let mut chat = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT * FROM sessions WHERE owner_id = ?1 AND kind = 'main' LIMIT 1",
                params![owner],
                |r| session_row_to_json(&state, r),
            )
            .map_err(Into::into)
        })
        .unwrap_or_else(|_| json!({ "chatId": format!("chat-main-{owner}"), "kind": "main", "title": "Mweft" }));
    attach_session_telemetry(&state, &owner, &mut chat);
    Json(json!({ "chat": chat }))
}

pub(super) async fn chats_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    let mut chats = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT * FROM sessions WHERE owner_id = ?1 ORDER BY pinned DESC, updated_at DESC",
            )?;
            let rows = stmt.query_map(params![owner], |r| session_row_to_json(&state, r))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default();
    attach_sessions_telemetry(&state, &owner, &mut chats);
    Json(json!({
        "chats": chats,
        "items": chats,
        "nextCursor": null,
        "statusSummary": {},
        "snapshotAt": Utc::now().to_rfc3339(),
    }))
}

pub(super) async fn chat_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let found = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT * FROM sessions WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2) LIMIT 1",
                params![owner, id],
                |r| session_row_to_json(&state, r),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    match found {
        Some(mut chat) => {
            attach_session_telemetry(&state, &owner, &mut chat);
            Json(json!({ "chat": chat })).into_response()
        }
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "CHAT_UNAVAILABLE" } }))).into_response(),
    }
}

pub(super) async fn chat_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        if let Some(mode) = body.get("approvalMode").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE sessions SET approval_mode = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, mode, now],
            )?;
        }
        if let Some(title) = body.get("title").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE sessions SET title = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, title.trim(), now],
            )?;
        }
        if let Some(pinned) = body.get("pinned").and_then(|v| v.as_bool()) {
            conn.execute(
                "UPDATE sessions SET pinned = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, i32::from(pinned), now],
            )?;
        }
        if let Some(archived) = body.get("archived").and_then(|v| v.as_bool()) {
            conn.execute(
                "UPDATE sessions SET archived = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, i32::from(archived), now],
            )?;
        }
        if let Some(dt) = body.get("deepThinking").and_then(|v| v.as_bool()) {
            conn.execute(
                "UPDATE sessions SET deep_thinking = ?3, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, i32::from(dt), now],
            )?;
        }
        if let Some(mp) = body.get("modelProfileId").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE sessions SET model_profile_id = ?3, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, mp, now],
            )?;
        }
        if let Some(proj) = body.get("projectId") {
            let proj_opt = proj.as_str().filter(|s| !s.is_empty());
            conn.execute(
                "UPDATE sessions SET project_id = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, proj_opt, now],
            )?;
        }
        if let Some(unread) = body.get("unread").and_then(|v| v.as_bool()) {
            conn.execute(
                "UPDATE sessions SET unread = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, i32::from(unread), now],
            )?;
        }
        if let Some(effort) = body.get("thinkingEffort").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE sessions SET thinking_effort = ?3, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, effort, now],
            )?;
        }
        Ok(())
    });
    chat_get(State(state), headers, Path(id)).await
}

pub(super) async fn session_metadata_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let _ = chat_patch(State(state.clone()), headers, Path(id.clone()), Json(body)).await;
    let found = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT * FROM sessions WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2) LIMIT 1",
                params![owner, id],
                |r| session_row_to_json(&state, r),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    match found {
        Some(mut obj) => {
            attach_session_telemetry(&state, &owner, &mut obj);
            let clone = obj.clone();
            if let Some(map) = obj.as_object_mut() {
                map.insert("chat".to_string(), clone.clone());
                map.insert("session".to_string(), clone);
            }
            Json(obj).into_response()
        }
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "CHAT_UNAVAILABLE" } }))).into_response(),
    }
}

pub(super) async fn session_approval_mode_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let mode: Option<String> = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT approval_mode FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) LIMIT 1",
                params![owner, id],
                |r| r.get(0),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    match mode {
        Some(m) => Json(json!({ "mode": m, "sessionId": id })).into_response(),
        None => Json(json!({ "mode": "auto", "sessionId": id })).into_response(),
    }
}

pub(super) async fn session_approval_mode_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mode = body
        .get("mode")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("auto");
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "UPDATE sessions SET approval_mode = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2)",
            params![owner, id, mode, now],
        )?;
        Ok(())
    });
    Json(json!({ "ok": true, "mode": mode, "sessionId": id }))
}

pub(super) async fn session_thinking_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let (enabled, effort) = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT deep_thinking, thinking_effort FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) LIMIT 1",
                params![owner, id],
                |r| Ok((r.get::<_, i64>(0)? != 0, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten()
        .unwrap_or_else(|| default_thinking_for_owner(&state, &owner));
    Json(json!({
        "supported": true,
        "enabled": enabled,
        "effort": effort,
        "deepThinking": enabled,
        "thinkingEffort": effort,
    }))
}

pub(super) async fn session_thinking_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let enabled = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
    let effort = body
        .get("effort")
        .and_then(|v| v.as_str())
        .unwrap_or(if enabled { "medium" } else { "off" });
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "UPDATE sessions SET deep_thinking = ?3, thinking_effort = ?4, updated_at = ?5 WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2)",
            params![owner, id, i32::from(enabled), effort, now],
        )?;
        Ok(())
    });
    Json(json!({
        "ok": true,
        "supported": true,
        "enabled": enabled,
        "effort": effort,
        "deepThinking": enabled,
        "thinkingEffort": effort,
    }))
}

pub(super) async fn session_archive(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    session_metadata_patch(State(state), headers, Path(id), Json(json!({ "archived": true }))).await
}

pub(super) async fn session_unarchive(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    session_metadata_patch(State(state), headers, Path(id), Json(json!({ "archived": false }))).await
}

pub(super) async fn session_fork(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let new_sid = format!("sess-{}", Uuid::new_v4().simple());
    let new_cid = format!("chat-{}", Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();
    let events = read_events_for_key(&state, &owner, false, &id, -1, 200);
    let (def_deep, def_effort) = default_thinking_for_owner(&state, &owner);
    let _ = state.db.with_conn(|conn| {
        let (orig_title, p_deep, p_effort): (String, i64, String) = conn
            .query_row(
                "SELECT title, deep_thinking, thinking_effort FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) LIMIT 1",
                params![owner, id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap_or_else(|_| ("新对话".to_string(), i64::from(def_deep), def_effort.clone()));
        let fork_title = format!("{orig_title}（分叉）");
        conn.execute(
            "INSERT INTO sessions (owner_id, session_id, chat_id, kind, title, approval_mode, deep_thinking, thinking_effort, pinned, archived, unread, running, revision, content_revision, created_at, updated_at)
             VALUES (?1,?2,?3,'side',?4,'auto',?5,?6,0,0,0,0,1,1,?7,?7)",
            params![owner, new_sid, new_cid, fork_title, p_deep, p_effort, now],
        )?;
        for ev in &events {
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
    Json(json!({ "ok": true, "sessionId": new_sid, "chatId": new_cid })).into_response()
}

pub(super) async fn session_export(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let events = read_events_for_key(&state, &owner, false, &id, -1, 500);
    let mut md = format!("# 对话导出 ({id})\n\n");
    for ev in &events {
        let et = ev["type"].as_str().unwrap_or("");
        let text = ev["data"]["text"].as_str().unwrap_or("");
        if text.is_empty() {
            continue;
        }
        if et == "user.message" {
            md.push_str("## 我\n\n");
            md.push_str(text);
            md.push_str("\n\n");
        } else if et == "assistant.message" {
            md.push_str("## Mweft\n\n");
            md.push_str(text);
            md.push_str("\n\n");
        }
    }
    Json(json!({ "sessionId": id, "markdown": md }))
}

pub(super) async fn session_forget_preview(Path(id): Path<String>) -> Json<Value> {
    Json(json!({
        "sessionId": id,
        "safe": true,
        "memoryCount": 0,
        "items": [],
        "summary": "删除该对话不会自动销毁长期记忆。"
    }))
}

