use crate::AppState;
use base64::Engine;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use weft_agent::ApprovalMode;
use super::helpers::*;
use super::chats_helpers::*;
use super::session_crud::{attachments_dir, sanitize_attachment_id};
use super::turn_runner::*;

pub(super) fn resolve_chat_id_for_session(state: &AppState, owner: &str, session_id: &str) -> String {
    state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT chat_id FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) LIMIT 1",
                params![owner, session_id],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten()
        .unwrap_or_else(|| {
            if session_id == format!("sess-main-{owner}") || session_id == format!("chat-main-{owner}") {
                format!("chat-main-{owner}")
            } else {
                format!("chat-{session_id}")
            }
        })
}

pub(super) fn latest_turn_number(state: &AppState, owner: &str, session_id: &str) -> i64 {
    state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT count(*) FROM session_events WHERE owner_id = ?1 AND session_id = ?2 AND event_type = 'turn.started'",
                params![owner, session_id],
                |r| r.get::<_, i64>(0),
            )
            .map_err(Into::into)
        })
        .unwrap_or(0)
}

pub(super) fn start_durable_turn_now(
    state: Arc<AppState>,
    owner: String,
    session_id: String,
    chat_id: String,
    text: String,
    request_id: String,
    receipt_id: String,
    command_id: String,
    session_model_profile: Option<String>,
    body: Value,
) {
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "UPDATE sessions SET running = 1, updated_at = ?3 WHERE owner_id = ?1 AND session_id = ?2",
            params![owner, session_id, now],
        )?;
        Ok(())
    });
    let turn_num = latest_turn_number(&state, &owner, &session_id) + 1;
    let turn_task_id = format!("turn-{turn_num}");
    append_session_event(
        &state,
        &owner,
        &session_id,
        &chat_id,
        "task.started",
        json!({
            "turn": turn_num,
            "taskId": turn_task_id,
            "turnTaskId": turn_task_id,
            "requestId": request_id,
            "receiptId": receipt_id,
            "commandId": command_id,
            "text": text,
        }),
    );
    let turn_started_seq = append_session_event(
        &state,
        &owner,
        &session_id,
        &chat_id,
        "turn.started",
        json!({
            "turn": turn_num,
            "taskId": turn_task_id,
            "turnTaskId": turn_task_id,
            "requestId": request_id,
            "receiptId": receipt_id,
            "commandId": command_id,
        }),
    );
    let mut user_msg_data = json!({
        "turn": turn_num,
        "taskId": turn_task_id,
        "text": text,
        "requestId": request_id,
        "receiptId": receipt_id,
        "commandId": command_id,
    });
    if let Some(obj) = user_msg_data.as_object_mut() {
        for k in ["attachments", "originalAttachments", "attachmentMessageId", "images"] {
            if let Some(v) = body.get(k) {
                obj.insert(k.to_string(), v.clone());
            }
        }
    }
    append_session_event(
        &state,
        &owner,
        &session_id,
        &chat_id,
        "user.message",
        user_msg_data,
    );

    tokio::spawn(async move {
        run_background_agent_turn(
            state,
            owner,
            session_id,
            chat_id,
            text,
            turn_num,
            turn_started_seq,
            request_id,
            receipt_id,
            command_id,
            session_model_profile,
            body,
        )
        .await;
    });
}

pub(super) fn load_attachment_image_data_urls(state: &AppState, body: &Value) -> Option<Vec<String>> {
    let mut urls = Vec::new();
    let dir = attachments_dir(state);
    for key in ["originalAttachments", "attachments"] {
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
                    let safe_id = sanitize_attachment_id(att_id);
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
    if urls.is_empty() {
        None
    } else {
        Some(urls)
    }
}

pub(super) fn resolve_session_runtime_prefs(
    state: &AppState,
    owner: &str,
    session_id: &str,
) -> (ApprovalMode, bool, String, PathBuf) {
    let row = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT s.approval_mode, s.deep_thinking, s.thinking_effort, p.path
                 FROM sessions s
                 LEFT JOIN projects p ON p.owner_id = s.owner_id AND p.project_id = s.project_id
                 WHERE s.owner_id = ?1 AND s.session_id = ?2 LIMIT 1",
                params![owner, session_id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)? != 0,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                    ))
                },
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();

    let (def_deep, def_effort) = default_thinking_for_owner(state, owner);
    let (mode_str, deep, effort, proj_root) =
        row.unwrap_or_else(|| ("auto".to_string(), def_deep, def_effort, None));
    let approval_mode = match mode_str.as_str() {
        "allow-all" => ApprovalMode::AllowAll,
        "ask" => ApprovalMode::AskAlways,
        "plan" => ApprovalMode::PlanOnly,
        _ => ApprovalMode::AskDestructive,
    };
    let workspace = proj_root
        .filter(|p| !p.is_empty() && std::path::Path::new(p).is_dir())
        .map(PathBuf::from)
        .unwrap_or_else(|| pick_default_workspace_dir(&state.data_dir));
    (approval_mode, deep, effort, workspace)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostConfig;

    #[tokio::test]
    async fn deleted_session_never_leaks_to_main_chat_and_defaults_thinking_on() {
        let dir = std::env::temp_dir().join(format!(
            "weft-orphan-guard-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let host = crate::start_host(HostConfig {
            bind_addr: "127.0.0.1:0".to_string(),
            data_dir: dir.clone(),
            ui_root: None,
            ui_core_root: None,
            default_owner_id: "owner-orphan-test".to_string(),
        })
        .await
        .unwrap();

        let base = host.base_url();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let resp = client
            .post(format!("{base}/personal/v1/commands"))
            .json(&json!({
                "kind": "session.message",
                "sessionId": "sess-deleted-zombie-1234",
                "text": "hello zombie"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 404);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["code"], "CHAT_UNAVAILABLE");

        // Ensure main chat has ZERO leaked events
        let main_ev: Value = client
            .get(format!("{base}/personal/v1/chats/chat-main-owner-orphan-test/events"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(main_ev["events"].as_array().unwrap().len(), 0);

        // Missing session thinking endpoint defaults to enabled/high (never off)
        let think: Value = client
            .get(format!("{base}/personal/v1/sessions/sess-deleted-zombie-1234/thinking"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(think["deepThinking"], true);
        assert_eq!(think["effort"], "high");

        let _ = std::fs::remove_dir_all(&dir);
    }
}

