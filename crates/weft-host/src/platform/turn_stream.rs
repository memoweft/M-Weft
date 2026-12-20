use crate::AppState;
use chrono::Utc;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tokio::task::JoinHandle;
use weft_agent::AgentEvent;

use super::chats_helpers::{append_session_event, set_live_stream_for_turn};

pub(super) struct StreamBridgeArgs {
    pub state: Arc<AppState>,
    pub owner: String,
    pub session_id: String,
    pub chat_id: String,
    pub turn_num: i64,
    pub stream_seq: i64,
    pub live_order_key: String,
    pub turn_task_id: String,
    pub full_task_id: String,
    pub agent_rx: broadcast::Receiver<AgentEvent>,
}

pub(super) fn spawn_agent_stream_bridge(
    args: StreamBridgeArgs,
) -> (JoinHandle<()>, Arc<Mutex<(String, u64)>>) {
    let captured_thinking = Arc::new(Mutex::new((String::new(), 0u64)));
    let thinking_out = captured_thinking.clone();
    let handle = tokio::spawn(async move {
        let StreamBridgeArgs {
            state,
            owner,
            session_id,
            chat_id,
            turn_num,
            stream_seq,
            live_order_key,
            turn_task_id,
            full_task_id,
            mut agent_rx,
        } = args;

        let mut active_run_id: Option<String> = None;
        let mut acc_text = String::new();
        let mut round_thinking = String::new();
        let mut thinking_started_at: Option<Instant> = None;
        let mut round_thinking_ms: u64 = 0;
        let mut last_notify = Instant::now() - Duration::from_secs(1);
        let mut step_counter = 0usize;
        let mut think_round = 0usize;
        let mut active_step_id: Option<String> = None;
        let mut active_step_args: Option<Value> = None;
        let mut active_step_args_raw: Option<String> = None;
        let mut active_tool_live_line: Option<String> = None;
        let mut need_paragraph_sep = false;

        loop {
            let ev = match agent_rx.recv().await {
                Ok(ev) => ev,
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            };
            let thinking_active;
            match ev {
                AgentEvent::RunStarted { run_id, conversation_id } => {
                    if conversation_id == session_id {
                        active_run_id = Some(run_id);
                    }
                    continue;
                }
                AgentEvent::ToolStarted { run_id, tool, args_summary } => {
                    if active_run_id.as_deref() == Some(run_id.as_str()) {
                        let had_live_line = active_tool_live_line.take().is_some();
                        if !acc_text.trim().is_empty() {
                            need_paragraph_sep = true;
                        }
                        if let Some(t0) = thinking_started_at.take() {
                            round_thinking_ms += t0.elapsed().as_millis() as u64;
                        }
                        let mut cleared_live = false;
                        if !round_thinking.trim().is_empty() {
                            think_round += 1;
                            let th_step_id = format!("thinking-{turn_num}-{think_round}");
                            append_session_event(
                                &state,
                                &owner,
                                &session_id,
                                &chat_id,
                                "step.completed",
                                json!({
                                    "turn": turn_num,
                                    "taskId": full_task_id,
                                    "turnTaskId": full_task_id,
                                    "stepId": th_step_id,
                                    "callId": th_step_id,
                                    "toolName": "__thinking",
                                    "summary": "思考过程",
                                    "status": "completed",
                                    "ok": true,
                                    "modelThinking": round_thinking,
                                    "thinking": round_thinking,
                                    "thinkingMs": round_thinking_ms.max(100),
                                    "thinkingActive": false,
                                }),
                            );
                            round_thinking.clear();
                            round_thinking_ms = 0;
                            if let Ok(mut g) = thinking_out.lock() {
                                *g = (String::new(), 0);
                            }
                            cleared_live = true;
                        }
                        step_counter += 1;
                        let step_id = format!("step-{turn_num}-{step_counter}");
                        active_step_id = Some(step_id.clone());
                        if cleared_live || had_live_line {
                            let clear_live = build_live_event(
                                stream_seq,
                                &live_order_key,
                                &session_id,
                                &chat_id,
                                turn_num,
                                &turn_task_id,
                                &full_task_id,
                                &acc_text,
                                "",
                                0,
                                false,
                                active_step_id.as_deref(),
                                None,
                            );
                            let _ = set_live_stream_for_turn(&state, &session_id, &chat_id, clear_live);
                        }
                        let parsed_args = serde_json::from_str::<Value>(&args_summary)
                            .unwrap_or_else(|_| json!(args_summary));
                        active_step_args = Some(parsed_args.clone());
                        active_step_args_raw = Some(args_summary.clone());
                        append_session_event(
                            &state,
                            &owner,
                            &session_id,
                            &chat_id,
                            "step.started",
                            json!({
                                "turn": turn_num,
                                "taskId": full_task_id,
                                "turnTaskId": full_task_id,
                                "stepId": step_id,
                                "callId": step_id,
                                "toolName": tool,
                                "summary": format!("执行工具 {tool}"),
                                "status": "running",
                                "state": "running",
                                "arguments": parsed_args,
                                "argsSummary": args_summary,
                            }),
                        );
                    }
                    continue;
                }
                AgentEvent::ToolProgress { run_id, tool: _, live_line } => {
                    if active_run_id.as_deref() == Some(run_id.as_str()) {
                        let trimmed = live_line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        active_tool_live_line = Some(trimmed.to_string());
                        thinking_active = false;
                    } else {
                        continue;
                    }
                }
                AgentEvent::ToolFinished {
                    run_id,
                    tool,
                    ok,
                    preview,
                    file_path,
                    image_path,
                    is_output_artifact,
                } => {
                    if active_run_id.as_deref() == Some(run_id.as_str()) {
                        let had_live_line = active_tool_live_line.take().is_some();
                        if !acc_text.trim().is_empty() {
                            need_paragraph_sep = true;
                        }
                        let step_id = active_step_id
                            .take()
                            .unwrap_or_else(|| format!("step-{turn_num}-{step_counter}"));
                        if had_live_line {
                            let clear_live = build_live_event(
                                stream_seq,
                                &live_order_key,
                                &session_id,
                                &chat_id,
                                turn_num,
                                &turn_task_id,
                                &full_task_id,
                                &acc_text,
                                &round_thinking,
                                round_thinking_ms,
                                false,
                                None,
                                None,
                            );
                            let _ = set_live_stream_for_turn(&state, &session_id, &chat_id, clear_live);
                        }
                        let step_args = active_step_args.take().unwrap_or_else(|| json!({}));
                        let step_args_raw = active_step_args_raw.take().unwrap_or_default();
                        let has_image = image_path.is_some();
                        let state_str = if ok { "completed" } else { "failed" };
                        let file_changes = compute_file_changes(&tool, &step_args, file_path.as_deref());
                        let mut completed_data = json!({
                            "turn": turn_num,
                            "taskId": full_task_id,
                            "turnTaskId": full_task_id,
                            "stepId": step_id,
                            "callId": step_id,
                            "toolName": tool,
                            "summary": format!("执行工具 {tool}"),
                            "status": state_str,
                            "state": state_str,
                            "ok": ok,
                            "arguments": step_args,
                            "argsSummary": step_args_raw,
                            "output": preview,
                            "preview": preview,
                            "filePath": file_path,
                            "imagePath": image_path,
                            "hasImage": has_image,
                        });
                        if !file_changes.is_empty() {
                            if let Some(obj) = completed_data.as_object_mut() {
                                obj.insert("fileChanges".to_string(), json!(file_changes));
                            }
                        }
                        let completed_seq = append_session_event(
                            &state,
                            &owner,
                            &session_id,
                            &chat_id,
                            "step.completed",
                            completed_data,
                        );
                        if ok && is_output_artifact {
                            if let Some(ref fp) = file_path {
                                let fname = std::path::Path::new(fp)
                                    .file_name()
                                    .map(|n| n.to_string_lossy().to_string())
                                    .unwrap_or_else(|| fp.clone());
                                let size_bytes = std::fs::metadata(fp).map(|m| m.len()).unwrap_or(0);
                                let created_now = Utc::now().to_rfc3339();
                                append_session_event(
                                    &state,
                                    &owner,
                                    &session_id,
                                    &chat_id,
                                    "artifact.created",
                                    json!({
                                        "turn": turn_num,
                                        "taskId": full_task_id,
                                        "artifactId": format!("art-{completed_seq}"),
                                        "name": fname,
                                        "fileName": fname,
                                        "kind": if has_image { "image" } else { "file" },
                                        "location": fp,
                                        "filePath": fp,
                                        "path": fp,
                                        "size": size_bytes,
                                        "createdAt": created_now,
                                        "sessionId": session_id,
                                        "seq": completed_seq,
                                    }),
                                );
                            }
                        }
                    }
                    continue;
                }
                AgentEvent::ThinkingDelta { run_id, delta } => {
                    if active_run_id.as_deref() == Some(run_id.as_str()) {
                        let t0 = *thinking_started_at.get_or_insert_with(Instant::now);
                        round_thinking.push_str(&delta);
                        thinking_active = true;
                        let cur_ms = round_thinking_ms + t0.elapsed().as_millis() as u64;
                        if let Ok(mut g) = thinking_out.lock() {
                            *g = (round_thinking.clone(), cur_ms.max(100));
                        }
                    } else {
                        continue;
                    }
                }
                AgentEvent::TextDelta { run_id, delta } => {
                    if active_run_id.as_deref() == Some(run_id.as_str()) {
                        if let Some(t0) = thinking_started_at.take() {
                            round_thinking_ms += t0.elapsed().as_millis() as u64;
                            if let Ok(mut g) = thinking_out.lock() {
                                g.1 = round_thinking_ms.max(100);
                            }
                        }
                        if need_paragraph_sep && !delta.trim().is_empty() {
                            let trimmed_end = acc_text.trim_end_matches([' ', '\t']);
                            let trailing_nl = trimmed_end.chars().rev().take_while(|&c| c == '\n').count();
                            if !trimmed_end.is_empty() && trailing_nl < 2 {
                                acc_text.truncate(trimmed_end.len());
                                acc_text.push_str(if trailing_nl == 0 { "\n\n" } else { "\n" });
                            }
                            need_paragraph_sep = false;
                        }
                        acc_text.push_str(&delta);
                        thinking_active = false;
                    } else {
                        continue;
                    }
                }
                AgentEvent::RunFinished { run_id, .. }
                | AgentEvent::RunCancelled { run_id }
                | AgentEvent::RunError { run_id, .. } => {
                    if active_run_id.as_deref() == Some(run_id.as_str()) {
                        if let Some(t0) = thinking_started_at.take() {
                            round_thinking_ms += t0.elapsed().as_millis() as u64;
                            if let Ok(mut g) = thinking_out.lock() {
                                g.1 = round_thinking_ms.max(100);
                            }
                        }
                        break;
                    }
                    continue;
                }
                _ => continue,
            }

            let live_thinking_ms = round_thinking_ms
                + thinking_started_at
                    .map(|t0| t0.elapsed().as_millis() as u64)
                    .unwrap_or(0);
            let live_ev = build_live_event(
                stream_seq,
                &live_order_key,
                &session_id,
                &chat_id,
                turn_num,
                &turn_task_id,
                &full_task_id,
                &acc_text,
                &round_thinking,
                live_thinking_ms,
                thinking_active,
                active_step_id.as_deref(),
                active_tool_live_line.as_deref(),
            );
            let _ = set_live_stream_for_turn(&state, &session_id, &chat_id, live_ev);
            if last_notify.elapsed() >= Duration::from_millis(55) {
                last_notify = Instant::now();
                let _ = state.change_tx.send(session_id.clone());
                let _ = state.change_tx.send(chat_id.clone());
            }
        }
    });
    (handle, captured_thinking)
}

#[allow(clippy::too_many_arguments)]
fn build_live_event(
    stream_seq: i64,
    live_order_key: &str,
    session_id: &str,
    chat_id: &str,
    turn_num: i64,
    turn_task_id: &str,
    full_task_id: &str,
    acc_text: &str,
    round_thinking: &str,
    live_thinking_ms: u64,
    thinking_active: bool,
    active_step_id: Option<&str>,
    active_tool_live_line: Option<&str>,
) -> Value {
    json!({
        "seq": stream_seq,
        "orderKey": live_order_key,
        "revision": 1,
        "sessionId": session_id,
        "chatId": chat_id,
        "sourceRef": { "sessionId": session_id },
        "eventId": format!("live-{stream_seq}"),
        "type": "assistant.message",
        "at": Utc::now().to_rfc3339(),
        "data": {
            "turn": turn_num,
            "taskId": turn_task_id,
            "turnTaskId": full_task_id,
            "text": acc_text,
            "modelThinking": round_thinking,
            "thinking": round_thinking,
            "thinkingMs": live_thinking_ms,
            "thinkingActive": thinking_active,
            "activeToolStepId": active_step_id,
            "activeToolLiveLine": active_tool_live_line.unwrap_or(""),
            "streaming": true,
            "live": true,
            "streamSeq": stream_seq,
        }
    })
}

fn compute_file_changes(tool: &str, args: &Value, file_path: Option<&str>) -> Vec<Value> {
    let Some(path) = file_path
        .or_else(|| args.get("path").and_then(Value::as_str))
        .filter(|s| !s.trim().is_empty())
    else {
        return Vec::new();
    };
    match tool {
        "write_file" => {
            let added = args
                .get("content")
                .and_then(Value::as_str)
                .map(|s| if s.is_empty() { 0 } else { s.lines().count() })
                .unwrap_or(0);
            vec![json!({ "path": path, "added": added, "removed": 0 })]
        }
        "edit_file" => {
            let removed = args
                .get("target")
                .and_then(Value::as_str)
                .map(|s| if s.is_empty() { 0 } else { s.lines().count() })
                .unwrap_or(0);
            let added = args
                .get("replacement")
                .and_then(Value::as_str)
                .map(|s| if s.is_empty() { 0 } else { s.lines().count() })
                .unwrap_or(0);
            vec![json!({ "path": path, "added": added, "removed": removed })]
        }
        _ => Vec::new(),
    }
}
