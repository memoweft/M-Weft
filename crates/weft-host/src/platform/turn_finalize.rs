use crate::{AppState, QueuedSessionTurn};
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
        record_session_telemetry(
            &state,
            &owner,
            &session_id,
            turn_steps,
            &turn_usage,
            endpoint_for_title.as_ref(),
        );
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
        "cachedTokens": turn_usage.cached_tokens,
    });
    if !final_thinking.trim().is_empty() {
        if let Some(obj) = msg_data.as_object_mut() {
            obj.insert("modelThinking".to_string(), json!(final_thinking));
            obj.insert("thinking".to_string(), json!(final_thinking));
            obj.insert("thinkingMs".to_string(), json!(final_thinking_ms.max(100)));
            obj.insert("thinkingActive".to_string(), json!(false));
        }
    }

    let (next_queued, same_session_next) = pop_next_queued_turn(&state, &session_id);

    if !same_session_next {
        let _ = state.db.with_conn(|conn| {
            conn.execute(
                "UPDATE sessions SET running = 0 WHERE owner_id = ?1 AND session_id = ?2",
                params![owner, session_id],
            )?;
            Ok(())
        });
    }

    let skip_empty_abort_msg = end_reason == "aborted"
        && (reply_text.trim().is_empty() || reply_text.trim() == "已停止本次回复。");
    if !skip_empty_abort_msg {
        append_session_event(
            &state,
            &owner,
            &session_id,
            &chat_id,
            "assistant.message",
            msg_data,
        );
    }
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

/// Drain the next queued turn: prefer the same session first, then FIFO across any other
/// waiting session so cross-session queued turns are NEVER orphaned forever.
pub(super) fn pop_next_queued_turn(
    state: &AppState,
    preferred_session_id: &str,
) -> (Option<QueuedSessionTurn>, bool) {
    let mut q_guard = match state.queued_turns.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    if let Some(list) = q_guard.get_mut(preferred_session_id) {
        if !list.is_empty() {
            let item = list.remove(0);
            if list.is_empty() {
                q_guard.remove(preferred_session_id);
            }
            return (Some(item), true);
        }
        q_guard.remove(preferred_session_id);
    }
    let other_key = q_guard
        .iter()
        .find(|(_, v)| !v.is_empty())
        .map(|(k, _)| k.clone());
    if let Some(k) = other_key {
        if let Some(list) = q_guard.get_mut(&k) {
            let item = list.remove(0);
            if list.is_empty() {
                q_guard.remove(&k);
            }
            return (Some(item), false);
        }
    }
    (None, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{start_host, HostConfig};

    #[tokio::test]
    async fn cross_session_queued_turn_drains_when_active_session_finishes() {
        let dir = std::env::temp_dir().join(format!("weft-qdrain-{}", uuid::Uuid::new_v4().simple()));
        let host = start_host(HostConfig { data_dir: dir.clone(), ..HostConfig::default() }).await.unwrap();
        let make_item = |sid: &str, txt: &str| QueuedSessionTurn {
            owner: "owner-local-default".into(),
            session_id: sid.into(),
            chat_id: format!("chat-{sid}"),
            text: txt.into(),
            request_id: "req".into(),
            receipt_id: "rcpt".into(),
            command_id: "cmd".into(),
            model_profile: None,
            body: json!({}),
        };
        {
            let mut g = host.state.queued_turns.lock().unwrap();
            g.entry("sess-b".into()).or_default().push(make_item("sess-b", "from-b"));
        }
        // Session A finishes with no same-session items: must still drain sess-b!
        let (next, same) = pop_next_queued_turn(&host.state, "sess-a");
        assert!(!same);
        let item = next.expect("must drain queued turn from sess-b");
        assert_eq!(item.session_id, "sess-b");
        assert_eq!(item.text, "from-b");
        assert!(host.state.queued_turns.lock().unwrap().is_empty());
        host.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
