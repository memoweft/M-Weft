use crate::AppState;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use uuid::Uuid;
use weft_agent::ModelEndpoint;
use super::models::*;

// ==================== CHATS, SESSIONS, EVENTS & COMMANDS ====================

pub(super) fn session_row_to_json(state: &AppState, r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let session_id: String = r.get("session_id")?;
    let chat_id: String = r.get("chat_id")?;
    let kind: String = r.get("kind")?;
    let title: String = r.get("title")?;
    let project_id: Option<String> = r.get("project_id")?;
    let model_profile_id: Option<String> = r.get("model_profile_id")?;
    let approval_mode: String = r.get("approval_mode")?;
    let deep_thinking: bool = r.get::<_, i64>("deep_thinking")? != 0;
    let thinking_effort: String = r.get("thinking_effort")?;
    let pinned: bool = r.get::<_, i64>("pinned")? != 0;
    let archived: bool = r.get::<_, i64>("archived")? != 0;
    let unread: bool = r.get::<_, i64>("unread")? != 0;
    let running: bool = r.get::<_, i64>("running")? != 0;
    let revision: i64 = r.get("revision")?;
    let content_revision: i64 = r.get("content_revision")?;
    let created_at: String = r.get("created_at")?;
    let updated_at: String = r.get("updated_at")?;

    Ok(json!({
        "sessionId": session_id,
        "chatId": chat_id,
        "activeSessionId": session_id,
        "activeSegmentId": format!("seg-{session_id}"),
        "hostId": state.host_id,
        "kind": kind,
        "title": if title.is_empty() { "新对话" } else { &title },
        "displayTitle": if kind == "main" { "Mweft" } else if title.is_empty() { "新对话" } else { &title },
        "projectId": project_id,
        "modelProfileId": model_profile_id,
        "selectedModelProfileId": model_profile_id,
        "approvalMode": approval_mode,
        "deepThinking": deep_thinking,
        "thinkingEffort": thinking_effort,
        "pinned": pinned,
        "archived": archived,
        "unread": unread,
        "running": running,
        "sendAvailable": !archived,
        "taskAvailable": true,
        "attention": null,
        "lastOutcome": null,
        "revision": revision,
        "contentRevision": content_revision,
        "logicalHistory": kind == "main",
        "createdAt": created_at,
        "updatedAt": updated_at,
        "lastMessageAt": updated_at,
    }))
}

pub(super) fn append_session_event(
    state: &AppState,
    owner: &str,
    session_id: &str,
    chat_id: &str,
    event_type: &str,
    data: Value,
) -> i64 {
    let now = Utc::now().to_rfc3339();
    let event_id = format!("ev-{}", Uuid::new_v4().simple());
    let data_s = serde_json::to_string(&data).unwrap_or_else(|_| "{}".to_string());
    let seq = state
        .db
        .with_conn(|conn| {
            conn.execute(
                "INSERT INTO session_events (owner_id, session_id, chat_id, event_id, event_type, data_json, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![owner, session_id, chat_id, event_id, event_type, data_s, now],
            )?;
            let seq = conn.last_insert_rowid();
            conn.execute(
                "UPDATE sessions SET updated_at = ?3, content_revision = content_revision + 1 WHERE owner_id = ?1 AND session_id = ?2",
                params![owner, session_id, now],
            )?;
            Ok(seq)
        })
        .unwrap_or(0);
    let _ = state.change_tx.send(session_id.to_string());
    let _ = state.change_tx.send(chat_id.to_string());
    seq
}

pub(super) fn read_events_for_key(
    state: &AppState,
    owner: &str,
    by_chat: bool,
    key: &str,
    after_seq: i64,
    limit: usize,
) -> Vec<Value> {
    let sql = if by_chat {
        "SELECT seq, session_id, chat_id, event_id, event_type, data_json, created_at
         FROM session_events WHERE owner_id = ?1 AND chat_id = ?2 AND seq > ?3 ORDER BY seq ASC LIMIT ?4"
    } else {
        "SELECT seq, session_id, chat_id, event_id, event_type, data_json, created_at
         FROM session_events WHERE owner_id = ?1 AND session_id = ?2 AND seq > ?3 ORDER BY seq ASC LIMIT ?4"
    };
    state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(sql)?;
            let rows = stmt.query_map(params![owner, key, after_seq, limit as i64], |r| {
                let seq = r.get::<_, i64>(0)?;
                let session_id = r.get::<_, String>(1)?;
                let chat_id = r.get::<_, String>(2)?;
                let data_s: String = r.get(5)?;
                let data: Value = serde_json::from_str(&data_s).unwrap_or_else(|_| json!({}));
                Ok(json!({
                    "seq": seq,
                    "orderKey": format!("{seq:020}"),
                    "revision": 1,
                    "sessionId": session_id,
                    "chatId": chat_id,
                    "sourceRef": { "sessionId": session_id },
                    "eventId": r.get::<_, String>(3)?,
                    "type": r.get::<_, String>(4)?,
                    "data": data,
                    "at": r.get::<_, String>(6)?,
                }))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default()
}

pub(super) fn read_live_stream_for_key(state: &AppState, key: &str) -> (Vec<Value>, i64) {
    let guard = match state.live_streams.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    if let Some(ev) = guard.get(key) {
        let rev = ev
            .get("_liveRevision")
            .and_then(|v| v.as_i64())
            .unwrap_or(1);
        (vec![ev.clone()], rev)
    } else {
        (Vec::new(), 0)
    }
}

pub(super) fn find_active_model_endpoint(
    state: &AppState,
    owner: &str,
    preferred_profile_id: Option<&str>,
) -> Option<ModelEndpoint> {
    let saved_default = load_model_settings(state, owner)
        .get("defaultModelProfileId")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let target_profile = preferred_profile_id
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or(saved_default);
    let (target_service_id, target_model_id) = match target_profile.as_deref() {
        Some(p) => match p.split_once(':') {
            Some((sid, mid)) => (Some(sid.to_string()), Some(mid.to_string())),
            None => (None, Some(p.to_string())),
        },
        None => (None, None),
    };

    let row = state
        .db
        .with_conn(|conn| {
            if let Some(ref sid) = target_service_id {
                if let Some(hit) = conn
                    .query_row(
                        "SELECT provider, base_url, api_key_sealed, models_json, selected_model_id
                         FROM model_services WHERE owner_id = ?1 AND service_id = ?2 AND status = 'active' AND api_key_sealed != '' LIMIT 1",
                        params![owner, sid],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, Option<String>>(4)?,
                            ))
                        },
                    )
                    .optional()?
                {
                    return Ok(Some(hit));
                }
            }
            conn.query_row(
                "SELECT provider, base_url, api_key_sealed, models_json, selected_model_id
                 FROM model_services WHERE owner_id = ?1 AND status = 'active' AND api_key_sealed != '' ORDER BY updated_at DESC LIMIT 1",
                params![owner],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?,
                    ))
                },
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();

    row.and_then(|(provider_s, base_url, sealed, models_s, selected)| {
        let raw_key = weft_core::crypto::open_secret_b64(&state.vault_key, &sealed).ok()?;
        let api_key = String::from_utf8(raw_key).ok()?;
        let model = target_model_id
            .filter(|m| !m.is_empty())
            .or(selected)
            .or_else(|| {
                serde_json::from_str::<Value>(&models_s)
                    .ok()
                    .and_then(|v| v.as_array()?.first()?.get("id")?.as_str().map(str::to_string))
            })?;
        let protocol = if provider_s.to_ascii_lowercase().contains("anthropic") {
            "anthropic".to_string()
        } else {
            "openai".to_string()
        };
        Some(ModelEndpoint {
            protocol,
            base_url,
            api_key,
            model,
            deep_thinking: false,
            thinking_effort: "off".to_string(),
        })
    })
}

