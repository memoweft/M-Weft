use crate::{AppState, QueuedSessionTurn};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;
use weft_core::TurnPhase;
use super::helpers::*;
use super::chats_helpers::*;
use super::approvals_tasks::cancel_pending_approvals;
use super::turn_start::*;

pub(super) fn command_row_to_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let payload_s: String = r.get(5)?;
    let result_s: String = r.get(6)?;
    let payload: Value = serde_json::from_str(&payload_s).unwrap_or_else(|_| json!({}));
    let result: Value = serde_json::from_str(&result_s).unwrap_or_else(|_| json!({}));
    let mut obj = json!({
        "commandId": r.get::<_, String>(0)?,
        "requestId": r.get::<_, String>(1)?,
        "kind": r.get::<_, String>(2)?,
        "sessionId": r.get::<_, Option<String>>(3)?,
        "state": r.get::<_, String>(4)?,
        "createdAt": r.get::<_, String>(7)?,
        "updatedAt": r.get::<_, String>(8)?,
    });
    if let Some(map) = obj.as_object_mut() {
        if let Some(rcpt) = result.get("receiptId").and_then(Value::as_str) {
            map.insert("receiptId".to_string(), json!(rcpt));
        }
        if let Some(txt) = payload.get("text").and_then(Value::as_str) {
            map.insert("text".to_string(), json!(txt));
        }
        if let Some(intent) = payload
            .get("intent")
            .or_else(|| payload.get("mode"))
            .and_then(Value::as_str)
        {
            map.insert("intent".to_string(), json!(intent));
            map.insert("mode".to_string(), json!(intent));
        }
    }
    Ok(obj)
}

pub(super) async fn commands_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let cmds = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at
                 FROM commands WHERE owner_id = ?1 ORDER BY created_at DESC LIMIT 50",
            )?;
            let rows = stmt.query_map(params![owner], command_row_to_json)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default();
    Json(json!({ "commands": cmds, "nextBefore": null, "hasMore": false }))
}

pub(super) async fn command_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let found = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at
                 FROM commands WHERE owner_id = ?1 AND command_id = ?2",
                params![owner, id],
                command_row_to_json,
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    match found {
        Some(cmd) => Json(json!({ "command": cmd })).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response(),
    }
}

pub(super) async fn command_by_request(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(req_id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let found = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at
                 FROM commands WHERE owner_id = ?1 AND request_id = ?2 ORDER BY created_at DESC LIMIT 1",
                params![owner, req_id],
                command_row_to_json,
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    match found {
        Some(cmd) => Json(json!({ "command": cmd })).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response(),
    }
}

pub(super) async fn commands_submit(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    let kind = body
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("session.message")
        .to_string();
    let request_id = body
        .get("requestId")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let command_id = format!("cmd-{}", Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();

    match kind.as_str() {
        "desktop.open_app" => {
            let app_id = body
                .get("appId")
                .or_else(|| body.get("app"))
                .and_then(|v| v.as_str())
                .unwrap_or("notepad")
                .to_string();
            let app_clone = app_id.clone();
            let launch_ok = tokio::task::spawn_blocking(move || weft_pilot::launch_app(&app_clone))
                .await
                .map(|r| r.is_ok())
                .unwrap_or(false);
            let st = if launch_ok { "accepted_by_host" } else { "failed" };
            let _ = state.db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO commands (owner_id, command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at)
                     VALUES (?1,?2,?3,?4,NULL,?5,?6,'{}',?7,?7)",
                    params![owner, command_id, request_id, kind, st, body.to_string(), now],
                )?;
                Ok(())
            });
            Json(json!({
                "command": {
                    "commandId": command_id,
                    "requestId": request_id,
                    "kind": kind,
                    "appId": app_id,
                    "state": st,
                    "createdAt": now,
                    "updatedAt": now,
                }
            }))
            .into_response()
        }
        "session.create" | "session.side.create" => {
            let session_id = format!("sess-{}", Uuid::new_v4().simple());
            let chat_id = format!("chat-{}", Uuid::new_v4().simple());
            let title = body
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("新对话")
                .to_string();
            let project_id = body.get("projectId").and_then(|v| v.as_str()).map(str::to_string);
            let model_id = body.get("modelProfileId").and_then(|v| v.as_str()).map(str::to_string);
            let default_deep = get_kv(&state, &owner, "settings_personalization")
                .and_then(|v| v.get("defaultDeepThinking").and_then(Value::as_bool))
                .unwrap_or(true);
            let deep_on = body
                .get("deepThinking")
                .and_then(|v| v.as_bool())
                .unwrap_or(default_deep);
            let effort = body
                .get("thinkingEffort")
                .and_then(|v| v.as_str())
                .unwrap_or(if deep_on { "high" } else { "off" })
                .to_string();

            let _ = state.db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO sessions (owner_id, session_id, chat_id, kind, title, project_id, model_profile_id, approval_mode, deep_thinking, thinking_effort, pinned, archived, unread, running, revision, content_revision, created_at, updated_at)
                     VALUES (?1,?2,?3,'side',?4,?5,?6,'auto',?7,?8,0,0,0,0,1,1,?9,?9)",
                    params![owner, session_id, chat_id, title, project_id, model_id, i32::from(deep_on), effort, now],
                )?;
                conn.execute(
                    "INSERT INTO commands (owner_id, command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at)
                     VALUES (?1,?2,?3,?4,?5,'accepted_by_dsh',?6,'{}',?7,?7)",
                    params![owner, command_id, request_id, kind, session_id, body.to_string(), now],
                )?;
                Ok(())
            });

            (
                StatusCode::CREATED,
                Json(json!({
                    "command": {
                        "commandId": command_id,
                        "requestId": request_id,
                        "kind": kind,
                        "sessionId": session_id,
                        "chatId": chat_id,
                        "state": "accepted_by_dsh",
                        "createdAt": now,
                        "updatedAt": now,
                    }
                })),
            )
                .into_response()
        }
        "session.cancel" => {
            let session_id = body
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            cancel_pending_approvals(
                &state,
                &owner,
                if session_id.is_empty() {
                    None
                } else {
                    Some(session_id.as_str())
                },
            );
            let cleared_queued: Vec<QueuedSessionTurn> = if !session_id.is_empty() {
                let mut q_guard = match state.queued_turns.lock() {
                    Ok(g) => g,
                    Err(p) => p.into_inner(),
                };
                q_guard.remove(&session_id).unwrap_or_default()
            } else {
                Vec::new()
            };
            for q in cleared_queued {
                append_session_event(
                    &state,
                    &owner,
                    &q.session_id,
                    &q.chat_id,
                    "task.ended",
                    json!({
                        "taskId": q.command_id,
                        "commandId": q.command_id,
                        "receiptId": q.receipt_id,
                        "requestId": q.request_id,
                        "reason": "cancelled",
                    }),
                );
            }
            let cancelled_active = state.agent.cancel_active_run();
            if !session_id.is_empty() && !cancelled_active {
                let chat_id = resolve_chat_id_for_session(&state, &owner, &session_id);
                let turn_num = latest_turn_number(&state, &owner, &session_id).max(1);
                let turn_task_id = format!("turn-{turn_num}");
                clear_live_stream_for_turn(&state, &session_id, &chat_id);
                let _ = state.db.with_conn(|conn| {
                    conn.execute(
                        "UPDATE sessions SET running = 0 WHERE owner_id = ?1 AND session_id = ?2",
                        params![owner, session_id],
                    )?;
                    Ok(())
                });
                append_session_event(&state, &owner, &session_id, &chat_id, "turn.ended", json!({ "turn": turn_num, "taskId": turn_task_id, "turnTaskId": turn_task_id, "reason": "aborted" }));
                append_session_event(&state, &owner, &session_id, &chat_id, "task.ended", json!({ "turn": turn_num, "taskId": turn_task_id, "turnTaskId": turn_task_id, "reason": "aborted" }));
            }
            let _ = state.db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO commands (owner_id, command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at)
                     VALUES (?1,?2,?3,?4,?5,'accepted_by_dsh',?6,'{}',?7,?7)",
                    params![owner, command_id, request_id, kind, session_id, body.to_string(), now],
                )?;
                Ok(())
            });
            Json(json!({
                "command": {
                    "commandId": command_id,
                    "requestId": request_id,
                    "kind": kind,
                    "sessionId": session_id,
                    "state": "accepted_by_dsh",
                    "createdAt": now,
                    "updatedAt": now,
                }
            }))
            .into_response()
        }
        _ => {
            // session.message or steer
            let raw_session_id = body
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("sess-main-{owner}"));
            let session_row: Option<(String, String)> = state
                .db
                .with_conn(|conn| {
                    conn.query_row(
                        "SELECT session_id, chat_id FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) LIMIT 1",
                        params![owner, raw_session_id],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                    )
                    .optional()
                    .map_err(Into::into)
                })
                .ok()
                .flatten();
            let Some((session_id, chat_id)) = session_row else {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({
                        "error": {
                            "code": "CHAT_UNAVAILABLE",
                            "message": "该对话不存在或已被删除，请刷新列表或新建对话。"
                        }
                    })),
                )
                    .into_response();
            };
            let text = body
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let mode = body
                .get("intent")
                .or_else(|| body.get("mode"))
                .and_then(|v| v.as_str())
                .unwrap_or("normal");
            let req_model_profile = body
                .get("modelProfileId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let receipt_id = format!("rcpt-{}", Uuid::new_v4().simple());

            // Resolve session's preferred model profile (and persist if caller specified one)
            let session_model_profile: Option<String> = state
                .db
                .with_conn(|conn| {
                    if let Some(ref mp) = req_model_profile {
                        let _ = conn.execute(
                            "UPDATE sessions SET model_profile_id = ?3 WHERE owner_id = ?1 AND session_id = ?2",
                            params![owner, session_id, mp],
                        );
                        return Ok(Some(mp.clone()));
                    }
                    conn.query_row(
                        "SELECT model_profile_id FROM sessions WHERE owner_id = ?1 AND session_id = ?2",
                        params![owner, session_id],
                        |r| r.get::<_, Option<String>>(0),
                    )
                    .optional()
                    .map(Option::flatten)
                    .map_err(Into::into)
                })
                .ok()
                .flatten();

            let cmd_result_json = json!({ "receiptId": receipt_id }).to_string();
            let _ = state.db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO commands (owner_id, command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at)
                     VALUES (?1,?2,?3,?4,?5,'accepted_by_dsh',?6,?7,?8,?8)",
                    params![owner, command_id, request_id, kind, session_id, body.to_string(), cmd_result_json, now],
                )?;
                conn.execute(
                    "UPDATE sessions SET running = 1, updated_at = ?3 WHERE owner_id = ?1 AND session_id = ?2",
                    params![owner, session_id, now],
                )?;
                // Update title from first message if still generic
                if !text.is_empty() {
                    let short_title: String = text.chars().take(24).collect();
                    conn.execute(
                        "UPDATE sessions SET title = ?3 WHERE owner_id = ?1 AND session_id = ?2 AND (title = '' OR title = '新对话')",
                        params![owner, session_id, short_title],
                    )?;
                }
                Ok(())
            });

            // If caller requested mid-run steer or queue while an agent turn is active:
            let is_busy = state.agent.turn_snapshot().phase != TurnPhase::Idle;
            if is_busy && mode == "steer" {
                let cur_turn = latest_turn_number(&state, &owner, &session_id).max(1);
                let turn_task_id = format!("turn-{cur_turn}");
                append_session_event(
                    &state,
                    &owner,
                    &session_id,
                    &chat_id,
                    "user.message",
                    json!({
                        "turn": cur_turn,
                        "taskId": turn_task_id,
                        "text": text,
                        "requestId": request_id,
                        "receiptId": receipt_id,
                        "commandId": command_id,
                        "steered": true,
                    }),
                );
                let _ = state.agent.steer_active_run(text.clone());
            } else if is_busy {
                // Queue behind the active turn
                let q_item = QueuedSessionTurn {
                    owner: owner.clone(),
                    session_id: session_id.clone(),
                    chat_id: chat_id.clone(),
                    text: text.clone(),
                    request_id: request_id.clone(),
                    receipt_id: receipt_id.clone(),
                    command_id: command_id.clone(),
                    model_profile: session_model_profile.clone(),
                    body: body.clone(),
                };
                {
                    let mut q_guard = match state.queued_turns.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    q_guard.entry(session_id.clone()).or_default().push(q_item);
                }
                append_session_event(
                    &state,
                    &owner,
                    &session_id,
                    &chat_id,
                    "task.queued",
                    json!({
                        "taskId": command_id,
                        "commandId": command_id,
                        "receiptId": receipt_id,
                        "requestId": request_id,
                        "text": text,
                        "mode": "queue",
                    }),
                );
            } else {
                start_durable_turn_now(
                    state.clone(),
                    owner.clone(),
                    session_id.clone(),
                    chat_id.clone(),
                    text.clone(),
                    request_id.clone(),
                    receipt_id.clone(),
                    command_id.clone(),
                    session_model_profile.clone(),
                    body.clone(),
                );
            }

            (
                StatusCode::ACCEPTED,
                Json(json!({
                    "command": {
                        "commandId": command_id,
                        "requestId": request_id,
                        "receiptId": receipt_id,
                        "kind": kind,
                        "sessionId": session_id,
                        "chatId": chat_id,
                        "state": "accepted_by_dsh",
                        "createdAt": now,
                        "updatedAt": now,
                    }
                })),
            )
                .into_response()
        }
    }
}

