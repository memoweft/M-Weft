use crate::{AppState, ApprovalRecord, PendingApprovalEntry};
use chrono::Utc;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};
use uuid::Uuid;
use weft_agent::{
    AgentEvent, ApprovalDecider, ChatMessage,
    PhoneActionHandler, TurnRunExtras,
};
use super::chats_helpers::*;
use super::turn_start::*;
use super::turn_finalize::finalize_and_drain_turn;

#[allow(clippy::too_many_arguments)]
pub(super) fn run_background_agent_turn(
    state: Arc<AppState>,
    owner: String,
    session_id: String,
    chat_id: String,
    user_text: String,
    turn_num: i64,
    turn_started_seq: i64,
    request_id: String,
    receipt_id: String,
    command_id: String,
    preferred_model_profile: Option<String>,
    raw_body: Value,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move {
    let turn_task_id = format!("turn-{turn_num}");
    let full_task_id = format!("{session_id}:turn-{turn_num}");
    let stream_seq = 1_000_000_000i64.saturating_add(turn_started_seq.max(1));
    let live_order_key = format!("{turn_started_seq:020}.live");
    let (approval_mode, deep_thinking, thinking_effort, workspace) =
        resolve_session_runtime_prefs(&state, &owner, &session_id);
    let mut maybe_model = find_active_model_endpoint(&state, &owner, preferred_model_profile.as_deref());
    if let Some(ref mut ep) = maybe_model {
        ep.deep_thinking = deep_thinking && thinking_effort != "off";
        ep.thinking_effort = if deep_thinking {
            thinking_effort.clone()
        } else {
            "off".to_string()
        };
    }

    let endpoint_for_title = maybe_model.clone();

    let (reply_text, final_thinking, final_thinking_ms, end_reason) = if let Some(endpoint) = maybe_model {
        // Sub-millisecond FTS5 recall from local SQLite memory store
        let recalled = state
            .memory
            .search_memories(&owner, &user_text, 6)
            .unwrap_or_default();
        let mut system_prompt =
            "你是 Mweft（织忆）纯 Rust 本地个人助理，回复简洁自然、如实说明执行结果。你拥有完整的本地文件读写（list_files/read_file/write_file/edit_file/search_files/run_command）、长期记忆（memory_search/memory_remember/memory_forget）、跨对话读取（read_conversation）、外部扩展协议（mcp_call/load_skill）、本机 Edge/Chrome 浏览器控制（browser_*）、手机协同（phone）以及原生 Windows 桌面控机能力（open_app/desktop_list_windows/desktop_focus_window/desktop_capture/desktop_observe/desktop_click/desktop_type/desktop_hotkey/desktop_scroll）。".to_string();
        if !recalled.is_empty() {
            system_prompt.push_str("\n\n【相关本地记忆参考】\n");
            for item in recalled.iter().take(6) {
                system_prompt.push_str("- ");
                system_prompt.push_str(&item.text);
                system_prompt.push('\n');
            }
        }

        // Load recent multi-turn history from session_events (last 20 user/assistant turns before this turn)
        let prior_events = read_events_for_key(&state, &owner, false, &session_id, -1, 120);
        let mut history = vec![ChatMessage {
            role: "system".to_string(),
            content: system_prompt,
            ..Default::default()
        }];
        let mut dialog: Vec<ChatMessage> = prior_events
            .into_iter()
            .filter(|ev| ev["seq"].as_i64().unwrap_or(0) < turn_started_seq)
            .filter_map(|ev| {
                let kind = ev["type"].as_str()?;
                let text = ev["data"]["text"].as_str()?.trim();
                if text.is_empty() {
                    return None;
                }
                match kind {
                    "user.message" => Some(ChatMessage {
                        role: "user".to_string(),
                        content: text.to_string(),
                        ..Default::default()
                    }),
                    "assistant.message" => Some(ChatMessage {
                        role: "assistant".to_string(),
                        content: text.to_string(),
                        ..Default::default()
                    }),
                    _ => None,
                }
            })
            .collect();
        if dialog.len() > 20 {
            dialog = dialog.split_off(dialog.len() - 20);
        }
        history.extend(dialog);

        let attached_images = load_attachment_image_data_urls(&state, &raw_body);
        history.push(ChatMessage {
            role: "user".to_string(),
            content: if user_text.is_empty() && attached_images.is_some() {
                "请查看并分析这张图片。".to_string()
            } else {
                user_text.clone()
            },
            images: attached_images,
            ..Default::default()
        });

        // Interactive approval decider for UI "ask" mode
        let state_appr = state.clone();
        let owner_appr = owner.clone();
        let sid_appr = session_id.clone();
        let cid_appr = chat_id.clone();
        let cmd_id_appr = command_id.clone();
        let rcpt_id_appr = receipt_id.clone();
        let decider: ApprovalDecider = Arc::new(move |tool_name: String, raw_args: String| {
            let st = state_appr.clone();
            let ow = owner_appr.clone();
            let sid = sid_appr.clone();
            let cid = cid_appr.clone();
            let cmd_id = cmd_id_appr.clone();
            let rcpt_id = rcpt_id_appr.clone();
            Box::pin(async move {
                let approval_id = Uuid::new_v4().to_string();
                let call_id = format!("call-{}", &approval_id[..12]);
                let parsed_args =
                    serde_json::from_str::<Value>(&raw_args).unwrap_or_else(|_| json!(raw_args));
                let now_s = Utc::now().to_rfc3339();
                let record = ApprovalRecord {
                    approval_id: approval_id.clone(),
                    session_id: sid.clone(),
                    chat_id: cid.clone(),
                    task_id: cmd_id.clone(),
                    source_command_id: cmd_id.clone(),
                    source_receipt_id: rcpt_id.clone(),
                    turn: turn_num,
                    call_id: call_id.clone(),
                    root_call_id: call_id.clone(),
                    tool_name: tool_name.clone(),
                    reason: format!("请求执行操作：{tool_name}"),
                    arguments: parsed_args.clone(),
                    created_at: now_s.clone(),
                    status: "pending".to_string(),
                    decision_outcome: None,
                    decision_request_id: None,
                    answered_at: None,
                    outcome: None,
                    resolved_at: None,
                };
                let ev_json = record.to_json();
                let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
                {
                    let mut g = match st.pending_approvals.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    g.insert(
                        approval_id.clone(),
                        PendingApprovalEntry {
                            record,
                            responder: Some(tx),
                        },
                    );
                }
                append_session_event(&st, &ow, &sid, &cid, "approval.requested", ev_json);
                let approved = tokio::time::timeout(Duration::from_secs(120), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(false);
                approved
            })
        });

        // Bridge real-time streaming deltas & tool steps into state.live_streams + session_events
        let mut agent_rx = state.agent.subscribe();
        let state_stream = state.clone();
        let owner_stream = owner.clone();
        let sid_stream = session_id.clone();
        let cid_stream = chat_id.clone();
        let order_stream = live_order_key.clone();
        let turn_task_stream = turn_task_id.clone();
        let full_task_stream = full_task_id.clone();
        let captured_thinking = Arc::new(std::sync::Mutex::new((String::new(), 0u64)));
        let thinking_out = captured_thinking.clone();

        let stream_task = tokio::spawn(async move {
            let mut active_run_id: Option<String> = None;
            let mut acc_text = String::new();
            let mut acc_thinking = String::new();
            let mut thinking_started_at: Option<Instant> = None;
            let mut acc_thinking_ms: u64 = 0;
            let mut last_notify = Instant::now() - Duration::from_secs(1);
            let mut rev = Utc::now().timestamp_millis();
            let mut step_counter = 0usize;
            let mut active_step_id: Option<String> = None;

            while let Ok(ev) = agent_rx.recv().await {
                let thinking_active;
                match ev {
                    AgentEvent::RunStarted { run_id, conversation_id } => {
                        if conversation_id == sid_stream {
                            active_run_id = Some(run_id);
                        }
                        continue;
                    }
                    AgentEvent::ToolStarted { run_id, tool, args_summary } => {
                        if active_run_id.as_deref() == Some(run_id.as_str()) {
                            if let Some(t0) = thinking_started_at.take() {
                                acc_thinking_ms += t0.elapsed().as_millis() as u64;
                            }
                            step_counter += 1;
                            let step_id = format!("step-{turn_num}-{step_counter}");
                            active_step_id = Some(step_id.clone());
                            let parsed_args = serde_json::from_str::<Value>(&args_summary)
                                .unwrap_or_else(|_| json!(args_summary));
                            append_session_event(
                                &state_stream,
                                &owner_stream,
                                &sid_stream,
                                &cid_stream,
                                "step.started",
                                json!({
                                    "turn": turn_num,
                                    "taskId": full_task_stream,
                                    "turnTaskId": turn_task_stream,
                                    "stepId": step_id,
                                    "callId": step_id,
                                    "toolName": tool,
                                    "summary": format!("执行工具 {tool}"),
                                    "status": "running",
                                    "arguments": parsed_args,
                                    "argsSummary": args_summary,
                                }),
                            );
                        }
                        continue;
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
                            let step_id = active_step_id
                                .take()
                                .unwrap_or_else(|| format!("step-{turn_num}-{step_counter}"));
                            let has_image = image_path.is_some();
                            let completed_seq = append_session_event(
                                &state_stream,
                                &owner_stream,
                                &sid_stream,
                                &cid_stream,
                                "step.completed",
                                json!({
                                    "turn": turn_num,
                                    "taskId": full_task_stream,
                                    "turnTaskId": turn_task_stream,
                                    "stepId": step_id,
                                    "callId": step_id,
                                    "toolName": tool,
                                    "summary": format!("执行工具 {tool}"),
                                    "status": if ok { "completed" } else { "failed" },
                                    "ok": ok,
                                    "output": preview,
                                    "preview": preview,
                                    "filePath": file_path,
                                    "imagePath": image_path,
                                    "hasImage": has_image,
                                }),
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
                                        &state_stream,
                                        &owner_stream,
                                        &sid_stream,
                                        &cid_stream,
                                        "artifact.created",
                                        json!({
                                            "turn": turn_num,
                                            "taskId": full_task_stream,
                                            "artifactId": format!("art-{completed_seq}"),
                                            "name": fname,
                                            "fileName": fname,
                                            "kind": if has_image { "image" } else { "file" },
                                            "location": fp,
                                            "filePath": fp,
                                            "path": fp,
                                            "size": size_bytes,
                                            "createdAt": created_now,
                                            "sessionId": sid_stream,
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
                            acc_thinking.push_str(&delta);
                            thinking_active = true;
                            let cur_ms = acc_thinking_ms + t0.elapsed().as_millis() as u64;
                            if let Ok(mut g) = thinking_out.lock() {
                                *g = (acc_thinking.clone(), cur_ms.max(100));
                            }
                        } else {
                            continue;
                        }
                    }
                    AgentEvent::TextDelta { run_id, delta } => {
                        if active_run_id.as_deref() == Some(run_id.as_str()) {
                            if let Some(t0) = thinking_started_at.take() {
                                acc_thinking_ms += t0.elapsed().as_millis() as u64;
                                if let Ok(mut g) = thinking_out.lock() {
                                    g.1 = acc_thinking_ms.max(100);
                                }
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
                                acc_thinking_ms += t0.elapsed().as_millis() as u64;
                                if let Ok(mut g) = thinking_out.lock() {
                                    g.1 = acc_thinking_ms.max(100);
                                }
                            }
                            break;
                        }
                        continue;
                    }
                    _ => continue,
                }

                let live_thinking_ms = acc_thinking_ms
                    + thinking_started_at
                        .map(|t0| t0.elapsed().as_millis() as u64)
                        .unwrap_or(0);
                rev += 1;
                let now_str = Utc::now().to_rfc3339();
                let live_ev = json!({
                    "seq": stream_seq,
                    "orderKey": order_stream,
                    "revision": 1,
                    "_liveRevision": rev,
                    "sessionId": sid_stream,
                    "chatId": cid_stream,
                    "sourceRef": { "sessionId": sid_stream },
                    "eventId": format!("live-{stream_seq}"),
                    "type": "assistant.message",
                    "at": now_str,
                    "data": {
                        "turn": turn_num,
                        "taskId": turn_task_stream,
                        "turnTaskId": turn_task_stream,
                        "text": acc_text,
                        "modelThinking": acc_thinking,
                        "thinking": acc_thinking,
                        "thinkingMs": live_thinking_ms,
                        "thinkingActive": thinking_active,
                        "streaming": true,
                        "live": true,
                        "streamSeq": stream_seq,
                    }
                });
                {
                    let mut guard = match state_stream.live_streams.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    guard.insert(sid_stream.clone(), live_ev.clone());
                    guard.insert(cid_stream.clone(), live_ev);
                }
                if last_notify.elapsed() >= Duration::from_millis(55) {
                    last_notify = Instant::now();
                    let _ = state_stream.change_tx.send(sid_stream.clone());
                    let _ = state_stream.change_tx.send(cid_stream.clone());
                }
            }
        });

        let state_phone = state.clone();
        let owner_phone = owner.clone();
        let phone_handler: PhoneActionHandler = Arc::new(move |action: String, p_args: Value| {
            let st = state_phone.clone();
            let ow = owner_phone.clone();
            Box::pin(async move {
                let device_id = p_args
                    .get("deviceId")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                match st
                    .phone_bridge
                    .invoke(&ow, &action, p_args, device_id, 25_000)
                    .await
                {
                    Ok(res) => Ok(serde_json::to_value(res).unwrap_or_else(|_| json!({ "ok": true }))),
                    Err(code) => Err(code.to_string()),
                }
            })
        });

        let turn_res = state
            .agent
            .run_turn_with_extras(
                owner.clone(),
                session_id.clone(),
                workspace,
                endpoint,
                history,
                approval_mode,
                TurnRunExtras {
                    db: Some(state.db.clone()),
                    data_dir: Some(state.data_dir.clone()),
                    approval_decider: Some(decider),
                    phone_handler: Some(phone_handler),
                },
            )
            .await;
        let _ = tokio::time::timeout(Duration::from_millis(80), stream_task).await;

        let (thinking_text, thinking_ms) = captured_thinking
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        match turn_res {
            Ok(out) => (out, thinking_text, thinking_ms, "completed"),
            Err(weft_agent::AgentError::Cancelled) => {
                ("已停止本次回复。".to_string(), thinking_text, thinking_ms, "aborted")
            }
            Err(err) => (
                format!("模型调用未完成：{err}"),
                thinking_text,
                thinking_ms,
                "error",
            ),
        }
    } else {
        (
            format!(
                "已收到你的消息：「{}」。\n\n当前运行在 **Mweft 纯 Rust 引擎 v{}**（SQLite WAL + FTS5，0 Node.js / 0 Python）。你尚未配置外部模型 API Key，请到「设置 → 模型服务」填入 OpenAI / Anthropic 兼容接口，即可启用完整流式对话与原生桌面控机工具。",
                user_text,
                env!("CARGO_PKG_VERSION")
            ),
            String::new(),
            0,
            "completed",
        )
    };

    finalize_and_drain_turn(super::turn_finalize::FinalizeTurnArgs {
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
    });
    })
}

