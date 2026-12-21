//! Bounded isolated subagent delegation (`run_subagent`).
//! Runs a focused sub-turn with its own context budget and reports concise findings back.

use crate::compaction;
use crate::llm;
use crate::skills;
use crate::tools::{check_approval, execute_tool_rich, tool_definitions_json_with_mcp, ToolContext, ToolOutput};
use crate::{AgentError, ChatMessage};
use serde_json::{json, Value};
use tokio::sync::{broadcast, watch};
use uuid::Uuid;

pub fn subagent_tool_def() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": "run_subagent",
            "description": "Delegate an isolated sub-task (research, multi-file audit, script test, verification) to an independent subagent with its own context window and up to 16 steps.",
            "parameters": {
                "type": "object",
                "properties": {
                    "goal": { "type": "string", "description": "Self-contained goal and expected return format." },
                    "role": { "type": "string", "description": "Short role label (e.g. 'Code Auditor', 'QA Tester')." }
                },
                "required": ["goal"]
            }
        }
    })
}

pub async fn exec_run_subagent(
    ctx: &ToolContext,
    raw_args: &str,
    args: &Value,
) -> Result<ToolOutput, AgentError> {
    if ctx.is_subagent {
        return Err(AgentError::Tool(
            "nested run_subagent calls are disabled to prevent recursion".into(),
        ));
    }
    check_approval(ctx, "run_subagent", raw_args, false).await?;
    let endpoint = ctx
        .endpoint
        .clone()
        .ok_or_else(|| AgentError::Tool("no active model endpoint available for subagent".into()))?;
    let goal = args
        .get("goal")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AgentError::Tool("missing goal".into()))?;
    let role = args
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("Specialist Subagent");

    let mut sys_prompt = format!(
        "你是 M-Weft（织忆）子任务执行器（角色：{role}）。专注完成父任务委派的单一目标，不要擅自扩大范围，完成后直接返回准确、有事实依据的简洁结果。"
    );
    sys_prompt.push_str(&skills::catalog_prompt_section(
        ctx.data_dir.as_deref(),
        Some(&ctx.workspace_root),
    ));

    let mut history = vec![
        ChatMessage {
            role: "system".to_string(),
            content: sys_prompt,
            ..Default::default()
        },
        ChatMessage {
            role: "user".to_string(),
            content: goal.to_string(),
            ..Default::default()
        },
    ];

    // Filter out `run_subagent` from child tool list to prevent recursion
    let mut tool_defs = tool_definitions_json_with_mcp(&ctx.mcp_tools);
    if let Some(arr) = tool_defs.as_array_mut() {
        arr.retain(|v| v.pointer("/function/name").and_then(Value::as_str) != Some("run_subagent"));
    }

    let child_ctx = ToolContext {
        owner_id: ctx.owner_id.clone(),
        conversation_id: ctx.conversation_id.clone(),
        workspace_root: ctx.workspace_root.clone(),
        memory: ctx.memory.clone(),
        db: ctx.db.clone(),
        data_dir: ctx.data_dir.clone(),
        approval_mode: ctx.approval_mode,
        approval_decider: ctx.approval_decider.clone(),
        phone_handler: ctx.phone_handler.clone(),
        browser_panel_handler: ctx.browser_panel_handler.clone(),
        mcp_tools: ctx.mcp_tools.clone(),
        endpoint: ctx.endpoint.clone(),
        is_subagent: true,
        cancel_rx: ctx.cancel_rx.clone(),
        events_tx: None,
        run_id: None,
    };

    let (events_tx, _) = broadcast::channel(64);
    let (_cancel_tx, mut cancel_rx) = watch::channel(false);
    let sub_run_id = format!("subrun-{}", Uuid::new_v4().simple());
    let mut final_text = String::new();
    let max_steps = 16usize;

    for _ in 0..max_steps {
        compaction::compact_history_if_needed(&mut history, 28_000);
        let step_out = llm::stream_completion(
            &endpoint,
            &history,
            &tool_defs,
            &sub_run_id,
            &events_tx,
            &mut cancel_rx,
        )
        .await?;

        if step_out.tool_calls.is_empty() {
            final_text = step_out.text;
            break;
        }
        let tc_json: Vec<Value> = step_out
            .tool_calls
            .iter()
            .map(|tc| {
                json!({
                    "id": tc.id,
                    "type": "function",
                    "function": { "name": tc.name, "arguments": tc.arguments }
                })
            })
            .collect();
        history.push(ChatMessage {
            role: "assistant".to_string(),
            content: step_out.text,
            tool_calls: Some(tc_json),
            ..Default::default()
        });

        let mut images = Vec::new();
        for tc in step_out.tool_calls {
            let out_txt = match execute_tool_rich(&child_ctx, &tc.name, &tc.arguments).await {
                Ok(o) => {
                    if let Some(img) = o.image_data_url {
                        images.push(img);
                    }
                    o.text
                }
                Err(e) => format!("ERROR: {e}"),
            };
            history.push(ChatMessage {
                role: "tool".to_string(),
                content: out_txt,
                tool_call_id: Some(tc.id),
                name: Some(tc.name),
                ..Default::default()
            });
        }
        if !images.is_empty() {
            history.push(ChatMessage {
                role: "user".to_string(),
                content: "【子任务实时截图】".to_string(),
                images: Some(images),
                ..Default::default()
            });
        }
    }

    if final_text.is_empty() {
        history.push(ChatMessage {
            role: "user".to_string(),
            content: "请直接总结目前子任务的发现与结论（不再调工具）。".to_string(),
            ..Default::default()
        });
        if let Ok(wrap) = llm::stream_completion(
            &endpoint,
            &history,
            &json!([]),
            &sub_run_id,
            &events_tx,
            &mut cancel_rx,
        )
        .await
        {
            final_text = wrap.text;
        }
    }

    Ok(ToolOutput::plain(json!({
        "role": role,
        "report": final_text,
    }).to_string()))
}
