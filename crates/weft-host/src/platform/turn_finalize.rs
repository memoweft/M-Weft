use crate::AppState;
use chrono::Utc;
use rusqlite::params;
use serde_json::json;
use std::sync::Arc;
use weft_agent::{ModelEndpoint, TurnUsage};
use weft_memory::RecordEpisodeInput;

use super::chats_helpers::{append_session_event, clear_live_stream_for_turn, record_session_telemetry};
use super::turn_start::start_durable_turn_now;

pub(super) struct FinalizeTurnArgs {
    pub state: Arc<AppState>,
    pub owner: String,
    pub session_id: String,
    pub chat_id: String,
    pub turn_num: i64,
    pub turn_task_id: String,
    pub request_id: String,
    pub receipt_id: String,
    pub command_id: String,
    pub user_text: String,
    pub reply_text: String,
    pub final_thinking: String,
    pub final_thinking_ms: u64,
    pub stream_seq: i64,
    pub end_reason: &'static str,
    pub endpoint_for_title: Option<ModelEndpoint>,
    pub turn_steps: usize,
    pub turn_usage: TurnUsage,
}

pub(super) fn finalize_and_drain_turn(args: FinalizeTurnArgs) {
    let FinalizeTurnArgs {
        state,
        owner,
        session_id,
        chat_id,
        turn_num,
        turn_task_id,
        request_id,
        receipt_id,
        command_id,
        user_text,
        reply_text,
        final_thinking,
        final_thinking_ms,
        stream_seq,
        end_reason,
        endpoint_for_title,
        turn_steps,
        turn_usage,
    } = args;

    clear_live_stream_for_turn(&state, &session_id, &chat_id);
    if turn_usage.total_tokens > 0 {
        record_session_telemetry(&state, &owner, &session_id, turn_steps, &turn_usage);
    }

    let full_task_id = format!("{session_id}:{turn_task_id}");
    let mut msg_data = json!({
        "turn": turn_num,
        "taskId": turn_task_id,
        "turnTaskId": full_task_id,
        "text": reply_text,
        "streaming": false,
        "streamSeq": stream_seq,
        "usageTokens": turn_usage.total_tokens,
        "promptTokens": turn_usage.prompt_tokens,
        "completionTokens": turn_usage.completion_tokens,
    });
    if !final_thinking.trim().is_empty() {
        if let Some(obj) = msg_data.as_object_mut() {
            obj.insert("modelThinking".to_string(), json!(final_thinking));
            obj.insert("thinking".to_string(), json!(final_thinking));
            obj.insert("thinkingMs".to_string(), json!(final_thinking_ms.max(100)));
            obj.insert("thinkingActive".to_string(), json!(false));
        }
    }

    let next_queued = {
        let mut q_guard = match state.queued_turns.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let list = q_guard.entry(session_id.clone()).or_default();
        if !list.is_empty() {
            Some(list.remove(0))
        } else {
            None
        }
    };

    if next_queued.is_none() {
        let _ = state.db.with_conn(|conn| {
            conn.execute(
                "UPDATE sessions SET running = 0 WHERE owner_id = ?1 AND session_id = ?2",
                params![owner, session_id],
            )?;
            Ok(())
        });
    }

    append_session_event(
        &state,
        &owner,
        &session_id,
        &chat_id,
        "assistant.message",
        msg_data,
    );
    append_session_event(
        &state,
        &owner,
        &session_id,
        &chat_id,
        "turn.ended",
        json!({
            "turn": turn_num,
            "taskId": turn_task_id,
            "turnTaskId": turn_task_id,
            "reason": end_reason,
        }),
    );
    append_session_event(
        &state,
        &owner,
        &session_id,
        &chat_id,
        "task.ended",
        json!({
            "turn": turn_num,
            "taskId": turn_task_id,
            "turnTaskId": turn_task_id,
            "requestId": request_id,
            "receiptId": receipt_id,
            "commandId": command_id,
            "reason": end_reason,
        }),
    );

    let _ = state.memory.record_episode(
        &owner,
        RecordEpisodeInput {
            session_id: session_id.clone(),
            session_title: None,
            user_text: user_text.clone(),
            assistant_text: Some(reply_text.clone()),
            channel: Some("desktop".to_string()),
            occurred_at: None,
            event_id: None,
        },
    );

    if turn_num == 1 && end_reason == "completed" {
        if let Some(ep) = endpoint_for_title {
            let state_title = state.clone();
            let owner_title = owner.clone();
            let sid_title = session_id.clone();
            let cid_title = chat_id.clone();
            let u_title = user_text.clone();
            let a_title = reply_text.clone();
            tokio::spawn(async move {
                if let Some(ai_title) =
                    weft_agent::llm::generate_short_title(&ep, &u_title, &a_title).await
                {
                    let now_t = Utc::now().to_rfc3339();
                    let _ = state_title.db.with_conn(|conn| {
                        conn.execute(
                            "UPDATE sessions SET title = ?3, revision = revision + 1, updated_at = ?4
                             WHERE owner_id = ?1 AND session_id = ?2 AND kind != 'main'",
                            params![owner_title, sid_title, ai_title, now_t],
                        )?;
                        Ok(())
                    });
                    let _ = state_title.change_tx.send(sid_title);
                    let _ = state_title.change_tx.send(cid_title);
                }
            });
        }
    }

    if let Some(q) = next_queued {
        start_durable_turn_now(
            state,
            q.owner,
            q.session_id,
            q.chat_id,
            q.text,
            q.request_id,
            q.receipt_id,
            q.command_id,
            q.model_profile,
            q.body,
        );
    }
}
