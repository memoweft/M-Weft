use crate::AppState;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use uuid::Uuid;
use weft_agent::ModelEndpoint;
use super::helpers::get_kv;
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

    let display_title = if kind == "main" {
        "Mweft"
    } else if title.is_empty() {
        "新对话"
    } else {
        &title
    };
    Ok(json!({
        "sessionId": session_id,
        "chatId": chat_id,
        "activeSessionId": session_id,
        "activeSegmentId": format!("seg-{session_id}"),
        "hostId": state.host_id,
        "kind": kind,
        "title": display_title,
        "displayTitle": display_title,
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
        "contextUsage": null,
        "telemetry": null,
        "revision": revision,
        "contentRevision": content_revision,
        "logicalHistory": kind == "main",
        "createdAt": created_at,
        "updatedAt": updated_at,
        "lastMessageAt": updated_at,
    }))
}

/// Populate `telemetry` and `contextUsage` AFTER `with_conn` releases the SQLite mutex (never nested!).
pub(super) fn attach_session_telemetry(state: &AppState, owner: &str, item: &mut Value) {
    let Some(sid) = item.get("sessionId").and_then(Value::as_str).map(str::to_string) else {
        return;
    };
    let is_running = item.get("running").and_then(Value::as_bool).unwrap_or(false);
    let tel = load_session_telemetry(state, owner, &sid);
    let ctx_usage = tel.get("contextUsage").cloned().unwrap_or(Value::Null);
    let processing = if is_running {
        let (live_evs, _) = read_live_stream_for_key(state, &sid);
        let phase = live_evs.last().map(|ev| {
            if ev.pointer("/data/thinkingActive").and_then(Value::as_bool).unwrap_or(false) { "reasoning" }
            else if ev.pointer("/data/text").and_then(Value::as_str).map(|s| !s.trim().is_empty()).unwrap_or(false) { "answering" }
            else { "waiting" }
        }).unwrap_or("reasoning");
        json!({ "phase": phase })
    } else {
        Value::Null
    };
    if let Some(map) = item.as_object_mut() {
        map.insert("contextUsage".to_string(), ctx_usage);
        map.insert("telemetry".to_string(), tel);
        map.insert("processing".to_string(), processing);
    }
}

pub(super) fn attach_sessions_telemetry(state: &AppState, owner: &str, items: &mut [Value]) {
    for item in items {
        attach_session_telemetry(state, owner, item);
    }
}

pub(super) fn load_session_telemetry(state: &AppState, owner: &str, session_id: &str) -> Value {
    get_kv(state, owner, &format!("session_telemetry:{session_id}")).unwrap_or_else(|| {
        json!({
            "turns": 0,
            "steps": 0,
            "totalTokens": 0,
            "promptTokens": 0,
            "completionTokens": 0,
            "cacheReadTokens": 0,
            "tokensPerSecond": null,
            "cacheHitRate": null,
            "contextUsage": { "usedTokens": 0, "contextWindow": 131072 }
        })
    })
}

pub(super) fn record_session_telemetry(
    state: &AppState,
    owner: &str,
    session_id: &str,
    steps_added: usize,
    usage: &weft_agent::TurnUsage,
) {
    let mut cur = load_session_telemetry(state, owner, session_id);
    let turns = cur["turns"].as_u64().unwrap_or(0) + 1;
    let steps = cur["steps"].as_u64().unwrap_or(0) + (steps_added.max(1) as u64);
    let total_tokens = cur["totalTokens"].as_u64().unwrap_or(0) + usage.total_tokens;
    let prompt_tokens = cur["promptTokens"].as_u64().unwrap_or(0) + usage.prompt_tokens;
    let completion_tokens = cur["completionTokens"].as_u64().unwrap_or(0) + usage.completion_tokens;
    let cache_read_tokens = cur["cacheReadTokens"].as_u64().unwrap_or(0) + usage.cached_tokens;
    let tps = if usage.elapsed_ms > 50 && usage.completion_tokens > 0 {
        Some(((usage.completion_tokens as f64) * 1000.0 / (usage.elapsed_ms as f64)).round() as u64)
    } else {
        cur["tokensPerSecond"].as_u64()
    };
    let cache_rate = if prompt_tokens > 0 && cache_read_tokens > 0 {
        Some(((cache_read_tokens as f64 / prompt_tokens as f64) * 100.0).round() as u64)
    } else {
        None
    };
    let used_tokens = if usage.last_prompt_tokens > 0 {
        usage.last_prompt_tokens + usage.completion_tokens
    } else {
        usage.total_tokens
    };
    let context_window = cur
        .pointer("/contextUsage/contextWindow")
        .and_then(Value::as_u64)
        .unwrap_or(131_072);
    cur = json!({
        "turns": turns,
        "steps": steps,
        "totalTokens": total_tokens,
        "promptTokens": prompt_tokens,
        "completionTokens": completion_tokens,
        "cacheReadTokens": cache_read_tokens,
        "tokensPerSecond": tps,
        "cacheHitRate": cache_rate,
        "contextUsage": {
            "usedTokens": used_tokens,
            "contextWindow": context_window,
        }
    });
    super::helpers::set_kv(state, owner, &format!("session_telemetry:{session_id}"), &cur);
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

pub(super) fn read_recent_dialog_events(
    state: &AppState,
    owner: &str,
    session_id: &str,
    before_seq: i64,
    limit: usize,
) -> Vec<Value> {
    let mut rows = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT seq, event_type, data_json
                 FROM session_events
                 WHERE owner_id = ?1 AND session_id = ?2 AND seq < ?3
                   AND event_type IN ('user.message', 'assistant.message')
                 ORDER BY seq DESC LIMIT ?4",
            )?;
            let mapped = stmt.query_map(params![owner, session_id, before_seq, limit as i64], |r| {
                let seq = r.get::<_, i64>(0)?;
                let et = r.get::<_, String>(1)?;
                let data_s: String = r.get(2)?;
                let data: Value = serde_json::from_str(&data_s).unwrap_or_else(|_| json!({}));
                Ok(json!({ "seq": seq, "type": et, "data": data }))
            })?;
            let mut out = Vec::new();
            for row in mapped {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default();
    rows.reverse();
    rows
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

pub(super) fn set_live_stream_for_turn(
    state: &AppState,
    session_id: &str,
    chat_id: &str,
    mut live_ev: Value,
) -> i64 {
    let rev = state.live_rev_seq.fetch_add(1, Ordering::Relaxed) + 1;
    if let Some(obj) = live_ev.as_object_mut() {
        obj.insert("_liveRevision".to_string(), json!(rev));
    }
    {
        let mut guard = match state.live_streams.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        guard.insert(session_id.to_string(), live_ev.clone());
        guard.insert(chat_id.to_string(), live_ev);
    }
    {
        let mut rev_guard = match state.live_revisions.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        rev_guard.insert(session_id.to_string(), rev);
        rev_guard.insert(chat_id.to_string(), rev);
    }
    rev
}

pub(super) fn clear_live_stream_for_turn(state: &AppState, session_id: &str, chat_id: &str) -> i64 {
    let had_entry = {
        let mut guard = match state.live_streams.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        guard.remove(session_id).is_some() | guard.remove(chat_id).is_some()
    };
    let rev = state.live_rev_seq.fetch_add(1, Ordering::Relaxed) + 1;
    {
        let mut rev_guard = match state.live_revisions.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        rev_guard.insert(session_id.to_string(), rev);
        rev_guard.insert(chat_id.to_string(), rev);
    }
    if had_entry {
        let _ = state.change_tx.send(session_id.to_string());
        let _ = state.change_tx.send(chat_id.to_string());
    }
    rev
}

pub(super) fn read_live_stream_for_key(state: &AppState, key: &str) -> (Vec<Value>, i64) {
    let live_ev = {
        let guard = match state.live_streams.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        guard.get(key).cloned()
    };
    if let Some(ev) = live_ev {
        let rev = ev
            .get("_liveRevision")
            .and_then(|v| v.as_i64())
            .unwrap_or(1);
        (vec![ev], rev)
    } else {
        let rev = match state.live_revisions.lock() {
            Ok(g) => g.get(key).copied().unwrap_or(0),
            Err(p) => p.into_inner().get(key).copied().unwrap_or(0),
        };
        (Vec::new(), rev)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{start_host, HostConfig};

    #[tokio::test]
    async fn live_revision_increases_monotonically_when_cleared() {
        let dir = std::env::temp_dir().join(format!("weft-live-rev-{}", Uuid::new_v4().simple()));
        let host = start_host(HostConfig {
            data_dir: dir.clone(),
            ..HostConfig::default()
        })
        .await
        .unwrap();

        let (init_evs, init_rev) = read_live_stream_for_key(&host.state, "chat-main");
        assert!(init_evs.is_empty());
        assert_eq!(init_rev, 0);

        let rev1 = set_live_stream_for_turn(
            &host.state,
            "sess-main",
            "chat-main",
            json!({ "seq": 1_000_000_001i64, "data": { "text": "hello", "streaming": true } }),
        );
        let (evs1, got_rev1) = read_live_stream_for_key(&host.state, "chat-main");
        assert_eq!(evs1.len(), 1);
        assert_eq!(got_rev1, rev1);

        let rev2 = clear_live_stream_for_turn(&host.state, "sess-main", "chat-main");
        assert!(rev2 > rev1, "clear revision {rev2} must exceed stream revision {rev1}");
        let (evs2, got_rev2) = read_live_stream_for_key(&host.state, "chat-main");
        assert!(evs2.is_empty());
        assert_eq!(got_rev2, rev2);

        host.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }
}


