//! Extension & shell executors: bounded/background PowerShell commands, dynamic `load_skill`,
//! MCP server discovery & tool execution (`mcp_list_servers`, `mcp_call`, and `mcp__*`).

use crate::mcp;
use crate::skills;
use crate::tools::{check_approval, ToolContext, ToolOutput};
use crate::AgentError;
use rusqlite::params;
use serde_json::{json, Value};
use std::process::Stdio;
use std::time::Duration;
use uuid::Uuid;

pub fn ext_tool_defs() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "run_command",
                "description": "Execute a PowerShell command in the workspace (configurable timeoutSecs up to 180, or background=true to run detached and log to job_logs).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string" },
                        "timeoutSecs": { "type": "integer" },
                        "background": { "type": "boolean" }
                    },
                    "required": ["command"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "pty_terminal",
                "description": "Manage persistent interactive ConPTY terminal sessions across turns (start, write, read, list, close). Ideal for dev servers, interactive CLIs, or long-running tasks.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["start", "write", "read", "list", "close"] },
                        "sessionId": { "type": "string" },
                        "program": { "type": "string" },
                        "args": { "type": "array", "items": { "type": "string" } },
                        "input": { "type": "string" },
                        "appendNewline": { "type": "boolean" },
                        "waitMs": { "type": "integer" },
                        "fullBuffer": { "type": "boolean" }
                    },
                    "required": ["action"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "load_skill",
                "description": "Load full instructions from an available local Skill (`SKILL.md`) for specialized workflows like PDF/Office document parsing, Edge/Chrome browser automation, or MCP extensions.",
                "parameters": {
                    "type": "object",
                    "properties": { "name": { "type": "string" } },
                    "required": ["name"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "mcp_list_servers",
                "description": "Inspect configured external MCP servers (`mcp.json`) and list their discovered tools.",
                "parameters": { "type": "object", "properties": {} }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "mcp_call",
                "description": "Invoke a tool exposed by an external MCP server.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "server": { "type": "string" },
                        "tool": { "type": "string" },
                        "arguments": { "type": "object" }
                    },
                    "required": ["server", "tool"]
                }
            }
        }),
    ]
}

pub async fn execute_ext_tool(
    ctx: &ToolContext,
    name: &str,
    raw_args: &str,
    args: &Value,
) -> Option<Result<ToolOutput, AgentError>> {
    match name {
        "run_command" => Some(exec_run_command(ctx, raw_args, args).await),
        "pty_terminal" => Some(exec_pty_terminal(ctx, raw_args, args).await),
        "load_skill" => Some(exec_load_skill(ctx, args).await),
        "mcp_list_servers" => Some(exec_mcp_list(ctx).await),
        "mcp_call" => Some(exec_mcp_call(ctx, raw_args, args).await),
        "read_conversation" => Some(exec_read_conversation(ctx, args)),
        _ if name.starts_with("mcp__") => Some(exec_direct_mcp(ctx, name, raw_args, args).await),
        _ => None,
    }
}

async fn exec_run_command(
    ctx: &ToolContext,
    raw_args: &str,
    args: &Value,
) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "run_command", raw_args, true).await?;
    let cmd_str = args
        .get("command")
        .and_then(Value::as_str)
        .ok_or_else(|| AgentError::Tool("missing command".into()))?;
    let background = args.get("background").and_then(Value::as_bool).unwrap_or(false);
    let timeout_secs = args
        .get("timeoutSecs")
        .and_then(Value::as_u64)
        .unwrap_or(60)
        .clamp(5, 180);

    if background {
        let log_dir = ctx
            .data_dir
            .as_ref()
            .map(|d| d.join("job_logs"))
            .unwrap_or_else(|| std::env::temp_dir().join("mweft-jobs"));
        let _ = std::fs::create_dir_all(&log_dir);
        let job_id = format!("job-{}", &Uuid::new_v4().simple().to_string()[..10]);
        let log_path = log_dir.join(format!("{job_id}.log"));
        let out_file = std::fs::File::create(&log_path).map_err(|e| AgentError::Tool(e.to_string()))?;
        let err_file = out_file.try_clone().map_err(|e| AgentError::Tool(e.to_string()))?;

        #[cfg(windows)]
        let mut cmd = {
            let mut c = tokio::process::Command::new("powershell.exe");
            c.args(["-NoProfile", "-NonInteractive", "-Command", cmd_str]);
            c.creation_flags(0x0800_0000);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = tokio::process::Command::new("sh");
            c.args(["-c", cmd_str]);
            c
        };
        cmd.current_dir(&ctx.workspace_root)
            .stdout(Stdio::from(out_file))
            .stderr(Stdio::from(err_file));
        let child = cmd.spawn().map_err(|e| AgentError::Tool(e.to_string()))?;
        let pid = child.id().unwrap_or(0);
        return Ok(ToolOutput::plain(
            json!({
                "background": true,
                "jobId": job_id,
                "pid": pid,
                "logPath": log_path.to_string_lossy(),
            })
            .to_string(),
        ));
    }

    #[cfg(windows)]
    let mut cmd = {
        let mut c = tokio::process::Command::new("powershell.exe");
        c.args(["-NoProfile", "-NonInteractive", "-Command", cmd_str])
            .current_dir(&ctx.workspace_root)
            .creation_flags(0x0800_0000);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = tokio::process::Command::new("sh");
        c.args(["-c", cmd_str]).current_dir(&ctx.workspace_root);
        c
    };
    cmd.kill_on_drop(true)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = cmd.spawn().map_err(|e| AgentError::Tool(e.to_string()))?;
    let mut cancel_watch = ctx.cancel_rx.clone();
    if cancel_watch.as_ref().map(|rx| *rx.borrow()).unwrap_or(false) {
        return Err(AgentError::Cancelled);
    }
    let wait_fut = child.wait_with_output();
    let output = tokio::select! {
        _ = async {
            if let Some(ref mut rx) = cancel_watch {
                while rx.changed().await.is_ok() {
                    if *rx.borrow() {
                        return;
                    }
                }
            }
            std::future::pending::<()>().await;
        } => {
            return Err(AgentError::Cancelled);
        }
        res = tokio::time::timeout(Duration::from_secs(timeout_secs), wait_fut) => {
            res.map_err(|_| AgentError::Tool(format!("command timed out after {timeout_secs}s")))?
                .map_err(|e| AgentError::Tool(e.to_string()))?
        }
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let combined = format!(
        "exit={}\n{}{}",
        output.status.code().unwrap_or(-1),
        stdout.chars().take(10000).collect::<String>(),
        if stderr.is_empty() {
            String::new()
        } else {
            format!("\nSTDERR:\n{}", stderr.chars().take(2500).collect::<String>())
        }
    );
    Ok(ToolOutput::plain(combined))
}

async fn exec_pty_terminal(
    ctx: &ToolContext,
    raw_args: &str,
    args: &Value,
) -> Result<ToolOutput, AgentError> {
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| AgentError::Tool("missing pty_terminal action".into()))?;
    let is_mut = !matches!(action, "list" | "read");
    check_approval(ctx, "pty_terminal", raw_args, is_mut).await?;

    let ws_str = ctx.workspace_root.to_string_lossy().to_string();
    let args_owned = args.clone();
    let act = action.to_string();
    let val = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        match act.as_str() {
            "start" => {
                let prog = args_owned.get("program").and_then(Value::as_str);
                let argv: Vec<String> = args_owned
                    .get("args")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                    .unwrap_or_default();
                let info = weft_pilot::pty::pty_start(prog, &argv, Some(&ws_str), None, None)
                    .map_err(|e| e.to_string())?;
                Ok(serde_json::to_value(info).unwrap_or_else(|_| json!({})))
            }
            "write" => {
                let sid = args_owned
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing sessionId".to_string())?;
                let input = args_owned.get("input").and_then(Value::as_str).unwrap_or("");
                let nl = args_owned
                    .get("appendNewline")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let written = weft_pilot::pty::pty_write(sid, input, nl)
                    .map_err(|e| e.to_string())?;
                let wait_ms = args_owned.get("waitMs").and_then(Value::as_u64).unwrap_or(250);
                let read = weft_pilot::pty::pty_read(sid, wait_ms, false)
                    .map_err(|e| e.to_string())?;
                Ok(json!({ "writtenBytes": written, "alive": read.alive, "output": read.output }))
            }
            "read" => {
                let sid = args_owned
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing sessionId".to_string())?;
                let wait_ms = args_owned.get("waitMs").and_then(Value::as_u64).unwrap_or(200);
                let full = args_owned.get("fullBuffer").and_then(Value::as_bool).unwrap_or(false);
                let read = weft_pilot::pty::pty_read(sid, wait_ms, full)
                    .map_err(|e| e.to_string())?;
                Ok(serde_json::to_value(read).unwrap_or_else(|_| json!({})))
            }
            "list" => Ok(json!({ "sessions": weft_pilot::pty::pty_list() })),
            "close" => {
                let sid = args_owned
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing sessionId".to_string())?;
                let closed = weft_pilot::pty::pty_close(sid).map_err(|e| e.to_string())?;
                Ok(json!({ "closed": closed, "sessionId": sid }))
            }
            other => Err(format!("unsupported pty_terminal action: {other}")),
        }
    })
    .await
    .map_err(|e| AgentError::Tool(e.to_string()))?
    .map_err(AgentError::Tool)?;

    Ok(ToolOutput::plain(
        serde_json::to_string_pretty(&val).unwrap_or_default(),
    ))
}

async fn exec_load_skill(ctx: &ToolContext, args: &Value) -> Result<ToolOutput, AgentError> {
    let skill_name = args
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| AgentError::Tool("missing skill name".into()))?;
    let (meta, content) =
        skills::load_skill(skill_name, ctx.data_dir.as_deref(), Some(&ctx.workspace_root))
            .map_err(AgentError::Tool)?;
    let skill_dir = std::path::Path::new(&meta.path)
        .parent()
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    Ok(ToolOutput::plain(format!(
        "# Skill: {}\nSkill File: {}\nSkill Directory: {} (resolve relative links like references/*.md against this directory)\n\n{}",
        meta.name, meta.path, skill_dir, content
    )))
}

async fn exec_mcp_list(ctx: &ToolContext) -> Result<ToolOutput, AgentError> {
    let servers = mcp::load_merged_servers(ctx.data_dir.as_deref(), Some(&ctx.workspace_root));
    let mut rows = Vec::new();
    for (name, spec) in servers {
        match mcp::list_server_tools(&name, &spec).await {
            Ok(tools) => rows.push(json!({ "server": name, "ok": true, "tools": tools })),
            Err(e) => rows.push(json!({ "server": name, "ok": false, "error": e })),
        }
    }
    Ok(ToolOutput::plain(
        serde_json::to_string_pretty(&json!({ "servers": rows })).unwrap_or_default(),
    ))
}

async fn exec_mcp_call(
    ctx: &ToolContext,
    raw_args: &str,
    args: &Value,
) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "mcp_call", raw_args, true).await?;
    let server = args
        .get("server")
        .and_then(Value::as_str)
        .ok_or_else(|| AgentError::Tool("missing server".into()))?;
    let tool = args
        .get("tool")
        .and_then(Value::as_str)
        .ok_or_else(|| AgentError::Tool("missing tool".into()))?;
    let tool_args = args.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let servers = mcp::load_merged_servers(ctx.data_dir.as_deref(), Some(&ctx.workspace_root));
    let spec = servers
        .get(server)
        .ok_or_else(|| AgentError::Tool(format!("MCP server `{server}` not configured")))?;
    let text = mcp::call_server_tool(server, spec, tool, tool_args)
        .await
        .map_err(AgentError::Tool)?;
    Ok(ToolOutput::plain(text))
}

async fn exec_direct_mcp(
    ctx: &ToolContext,
    full_name: &str,
    raw_args: &str,
    args: &Value,
) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, full_name, raw_args, true).await?;
    let spec_ref = ctx
        .mcp_tools
        .iter()
        .find(|t| t.full_name == full_name)
        .cloned()
        .ok_or_else(|| AgentError::Tool(format!("unknown dynamic MCP tool: {full_name}")))?;
    let servers = mcp::load_merged_servers(ctx.data_dir.as_deref(), Some(&ctx.workspace_root));
    let server_spec = servers
        .get(&spec_ref.server)
        .ok_or_else(|| AgentError::Tool(format!("MCP server `{}` not found", spec_ref.server)))?;
    let text = mcp::call_server_tool(&spec_ref.server, server_spec, &spec_ref.tool_name, args.clone())
        .await
        .map_err(AgentError::Tool)?;
    Ok(ToolOutput::plain(text))
}

fn exec_read_conversation(ctx: &ToolContext, args: &Value) -> Result<ToolOutput, AgentError> {
    let Some(ref db) = ctx.db else {
        return Err(AgentError::Tool("conversation database unavailable".into()));
    };
    let target = args.get("conversationId").and_then(Value::as_str).unwrap_or("list").trim();
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(30).clamp(1, 100) as i64;
    let owner = ctx.owner_id.clone();

    if target.eq_ignore_ascii_case("list") || target.is_empty() {
        let rows = db
            .with_conn(|conn| {
                let mut stmt = conn.prepare("SELECT session_id, chat_id, title, updated_at FROM sessions WHERE owner_id = ?1 ORDER BY updated_at DESC LIMIT 20")?;
                let iter = stmt.query_map(params![owner], |r| {
                    Ok(json!({ "sessionId": r.get::<_, String>(0)?, "chatId": r.get::<_, String>(1)?, "title": r.get::<_, String>(2)?, "updatedAt": r.get::<_, String>(3)? }))
                })?;
                let mut out = Vec::new();
                for row in iter { out.push(row?); }
                Ok(out)
            })
            .map_err(|e| AgentError::Tool(e.to_string()))?;
        return Ok(ToolOutput::plain(serde_json::to_string_pretty(&json!({ "conversations": rows })).unwrap_or_default()));
    }

    let target_str = target.to_string();
    let result = db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT event_type, data_json, created_at FROM session_events
                 WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2)
                 AND event_type IN ('user.message', 'assistant.message')
                 ORDER BY seq ASC LIMIT ?3",
            )?;
            let iter = stmt.query_map(params![owner, target_str, limit], |r| {
                let et: String = r.get(0)?;
                let ds: String = r.get(1)?;
                let at: String = r.get(2)?;
                let dv: Value = serde_json::from_str(&ds).unwrap_or_else(|_| json!({}));
                Ok(json!({
                    "role": if et == "user.message" { "user" } else { "assistant" },
                    "text": dv["text"].as_str().unwrap_or(""),
                    "at": at,
                }))
            })?;
            let mut msgs = Vec::new();
            for row in iter { msgs.push(row?); }
            Ok(msgs)
        })
        .map_err(|e| AgentError::Tool(e.to_string()))?;

    Ok(ToolOutput::plain(
        serde_json::to_string_pretty(&json!({
            "conversationId": target,
            "messageCount": result.len(),
            "messages": result,
        }))
        .unwrap_or_default(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ApprovalMode;

    #[tokio::test]
    async fn run_command_aborts_immediately_on_cancel() {
        let dir = std::env::temp_dir().join(format!("weft-cancel-test-{}", Uuid::new_v4().simple()));
        let _ = std::fs::create_dir_all(&dir);
        let db = weft_storage::WeftDb::open(dir.join("test.db")).unwrap();
        let mem = weft_memory::MemoryService::new(db);
        let (tx, rx) = tokio::sync::watch::channel(false);
        let ctx = ToolContext {
            owner_id: "o".into(),
            conversation_id: "c".into(),
            workspace_root: dir.clone(),
            memory: mem,
            db: None,
            data_dir: Some(dir.clone()),
            approval_mode: ApprovalMode::AllowAll,
            approval_decider: None,
            phone_handler: None,
            browser_panel_handler: None,
            mcp_tools: vec![],
            endpoint: None,
            is_subagent: false,
            cancel_rx: Some(rx),
        };
        let sleep_cmd = if cfg!(windows) { "Start-Sleep -Seconds 10; Write-Output done" } else { "sleep 10" };
        let args = json!({ "command": sleep_cmd, "timeoutSecs": 20 });
        let raw = args.to_string();
        let t0 = std::time::Instant::now();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let _ = tx.send(true);
        });
        let res = exec_run_command(&ctx, &raw, &args).await;
        assert!(matches!(res, Err(AgentError::Cancelled)), "expected Cancelled, got {res:?}");
        assert!(t0.elapsed() < Duration::from_millis(2000), "abort took too long: {:?}", t0.elapsed());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
