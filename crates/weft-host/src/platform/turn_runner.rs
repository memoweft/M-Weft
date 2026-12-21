use crate::{AppState, ApprovalRecord, PendingApprovalEntry};
use chrono::{FixedOffset, Utc};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;
use weft_agent::prompt::{build_agent_system_prompt, PromptContext};
use weft_agent::{ApprovalDecider, ChatMessage, PhoneActionHandler, TurnRunExtras, TurnUsage};
use super::attachments::{load_attachment_image_data_urls, load_attachment_text_context};
use super::chats_helpers::*;
use super::turn_finalize::finalize_and_drain_turn;
use super::turn_start::*;
use super::turn_stream::{spawn_agent_stream_bridge, StreamBridgeArgs};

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
    let live_order_key = format!("{stream_seq:020}");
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

    let (reply_text, final_thinking, final_thinking_ms, end_reason, turn_steps, turn_usage) = if let Some(endpoint) = maybe_model {
        // Sub-millisecond FTS5 + semantic vector recall from local SQLite memory store
        let recalled: Vec<String> = state
            .memory
            .search_memories(&owner, &user_text, 6)
            .unwrap_or_default()
            .into_iter()
            .map(|item| format!("[{}] {}", item.topic, item.text))
            .collect();

        weft_agent::mcp::ensure_default_mcp_file(&state.data_dir);
        weft_agent::skills::ensure_starter_skills(&state.data_dir);
        let skill_catalog = weft_agent::skills::catalog_prompt_section(
            Some(&state.data_dir),
            Some(&workspace),
        );
        let mcp_servers: Vec<String> = weft_agent::mcp::load_merged_servers(
            Some(&state.data_dir),
            Some(&workspace),
        )
        .into_keys()
        .collect();
        let phone_connected = state
            .phone_bridge
            .status(&owner)
            .get("connected")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let tz = FixedOffset::east_opt(8 * 3600).unwrap();
        let local_time = Utc::now().with_timezone(&tz).format("%Y-%m-%d %H:%M:%S (UTC+8)").to_string();

        let workspace_agents_md = weft_agent::prompt::load_workspace_agents_md(&workspace);
        let system_prompt = build_agent_system_prompt(&PromptContext {
            workspace_root: &workspace,
            approval_mode,
            local_time: &local_time,
            recalled_memories: &recalled,
            skill_catalog: &skill_catalog,
            mcp_servers: &mcp_servers,
            deferred_mcp_catalog: "",
            workspace_agents_md: &workspace_agents_md,
            phone_connected,
        });

        // Load latest multi-turn history (newest 24 messages BEFORE this turn — never drops recent turns!)
        let prior_events = read_recent_dialog_events(&state, &owner, &session_id, turn_started_seq, 24);
        let mut history = vec![ChatMessage {
            role: "system".to_string(),
            content: system_prompt,
            ..Default::default()
        }];
        let mut dialog: Vec<ChatMessage> = Vec::new();
        for ev in prior_events {
            let Some(kind) = ev["type"].as_str() else { continue };
            let raw_text = ev["data"]["text"].as_str().map(str::trim).unwrap_or("");
            let fallback_media = if raw_text.is_empty() && kind == "user.message" {
                let names: Vec<&str> = ev["data"]["originalAttachments"]
                    .as_array()
                    .or_else(|| ev["data"]["images"].as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|item| item["name"].as_str())
                            .collect()
                    })
                    .unwrap_or_default();
                if names.is_empty() {
                    None
                } else {
                    Some(format!("[User attached: {}]", names.join(", ")))
                }
            } else {
                None
            };
            let text_owned = if !raw_text.is_empty() {
                raw_text.to_string()
            } else if let Some(m) = fallback_media {
                m
            } else {
                continue;
            };
            match kind {
                "user.message" => {
                    if dialog.last().map(|m| m.role == "user").unwrap_or(false) {
                        dialog.push(ChatMessage {
                            role: "assistant".to_string(),
                            content: "[Previous turn was interrupted by the user before completion. Do NOT execute or continue that cancelled request unless the user explicitly asks to resume it.]".to_string(),
                            ..Default::default()
                        });
                    }
                    dialog.push(ChatMessage {
                        role: "user".to_string(),
                        content: text_owned,
                        ..Default::default()
                    });
                }
                "assistant.message" => {
                    dialog.push(ChatMessage {
                        role: "assistant".to_string(),
                        content: text_owned,
                        ..Default::default()
                    });
                }
                _ => {}
            }
        }
        if dialog.last().map(|m| m.role == "user").unwrap_or(false) {
            dialog.push(ChatMessage {
                role: "assistant".to_string(),
                content: "[Previous turn was interrupted by the user before completion. Do NOT execute or continue that cancelled request unless the user explicitly asks to resume it.]".to_string(),
                ..Default::default()
            });
        }
        history.extend(dialog);

        let attached_images = load_attachment_image_data_urls(&state, &raw_body);
        let attached_text = load_attachment_text_context(&state, &raw_body);
        let combined_user_content = match (user_text.is_empty(), attached_text) {
            (true, Some(files)) => files,
            (false, Some(files)) => format!("{user_text}\n\n{files}"),
            (true, None) if attached_images.is_some() => {
                "Please inspect and analyze the attached image.".to_string()
            }
            _ => user_text.clone(),
        };
        history.push(ChatMessage {
            role: "user".to_string(),
            content: combined_user_content,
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
                    reason: format_approval_reason(&tool_name, &parsed_args),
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
        let (stream_task, captured_thinking) = spawn_agent_stream_bridge(StreamBridgeArgs {
            state: state.clone(),
            owner: owner.clone(),
            session_id: session_id.clone(),
            chat_id: chat_id.clone(),
            turn_num,
            stream_seq,
            live_order_key: live_order_key.clone(),
            turn_task_id: turn_task_id.clone(),
            full_task_id: full_task_id.clone(),
            agent_rx: state.agent.subscribe(),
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

        let state_browser = state.clone();
        let browser_panel_handler: Option<PhoneActionHandler> = {
            let has_desktop = state_browser
                .desktop_action_handler
                .lock()
                .ok()
                .map(|g| g.is_some())
                .unwrap_or(false);
            if has_desktop {
                Some(Arc::new(move |action: String, mut b_args: Value| {
                    let st = state_browser.clone();
                    Box::pin(async move {
                        let handler = st
                            .desktop_action_handler
                            .lock()
                            .ok()
                            .and_then(|g| g.clone())
                            .ok_or_else(|| "desktop browser panel unavailable".to_string())?;
                        if let Some(obj) = b_args.as_object_mut() {
                            obj.insert("action".to_string(), json!(action));
                        } else {
                            b_args = json!({ "action": action });
                        }
                        tokio::task::spawn_blocking(move || handler("browser_panel", &b_args))
                            .await
                            .map_err(|e| e.to_string())?
                    })
                }))
            } else {
                None
            }
        };

        let turn_res = state
            .agent
            .run_turn_with_metrics(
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
                    browser_panel_handler,
                },
            )
            .await;
        let _ = tokio::time::timeout(Duration::from_millis(500), stream_task).await;

        let (thinking_text, thinking_ms) = captured_thinking
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        match turn_res {
            Ok(tr) => {
                let (best_thinking, best_ms) = if tr.final_thinking.trim().len() >= thinking_text.trim().len()
                    && !tr.final_thinking.trim().is_empty()
                {
                    (tr.final_thinking, tr.final_thinking_ms.max(thinking_ms))
                } else {
                    (thinking_text, thinking_ms)
                };
                (tr.final_text, best_thinking, best_ms, "completed", tr.steps, tr.usage)
            }
            Err(weft_agent::AgentError::Cancelled) => {
                ("已停止本次回复。".to_string(), thinking_text, thinking_ms, "aborted", 1, TurnUsage::default())
            }
            Err(err) => (
                format!("模型调用未完成：{err}"),
                thinking_text,
                thinking_ms,
                "error",
                1,
                TurnUsage::default(),
            ),
        }
    } else {
        (
            format!(
                "已收到你的消息：「{}」。\n\n当前运行在 **M-Weft 纯 Rust 引擎 v{}**（SQLite WAL + FTS5，0 Node.js / 0 Python）。你尚未配置外部模型 API Key，请到「设置 → 模型服务」填入 OpenAI / Anthropic 兼容接口，即可启用完整流式对话与原生桌面控机工具。",
                user_text,
                env!("CARGO_PKG_VERSION")
            ),
            String::new(),
            0,
            "completed",
            1,
            TurnUsage::default(),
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
        turn_steps,
        turn_usage,
    });
    })
}

fn format_approval_reason(tool: &str, args: &Value) -> String {
    let target = args
        .get("command")
        .or_else(|| args.get("path"))
        .or_else(|| args.get("app"))
        .or_else(|| args.get("titleHint"))
        .or_else(|| args.get("url"))
        .or_else(|| args.get("action"))
        .and_then(Value::as_str)
        .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
        .map(|s| s.chars().take(72).collect::<String>())
        .unwrap_or_default();
    let label = match tool {
        "run_command" => "执行终端命令",
        "pty_terminal" => "操作交互终端",
        "write_file" => "写入文件",
        "edit_file" => "修改文件",
        "open_app" => "启动桌面应用",
        "desktop_click" => "点击桌面界面",
        "desktop_type" => "向桌面窗口输入内容",
        "desktop_hotkey" => "发送桌面快捷键",
        "desktop_scroll" => "滚动桌面界面",
        "browser" => "操作浏览器页面",
        "phone" => "执行手机指令",
        "memory_forget" => "删除长期记忆",
        _ => tool,
    };
    if target.is_empty() {
        format!("请确认是否允许「{label}」")
    } else {
        format!("请确认是否允许「{label}」：{target}")
    }
}

