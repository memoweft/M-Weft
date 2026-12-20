use crate::{AgentError, ApprovalDecider, ApprovalMode};
use base64::Engine;
use ignore::WalkBuilder;
use regex::Regex;
use rusqlite::params;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;
use weft_memory::{AddManualInput, MemoryService};
use weft_pilot::ScreenRect;
use weft_storage::WeftDb;

pub struct ToolContext {
    pub owner_id: String,
    pub conversation_id: String,
    pub workspace_root: PathBuf,
    pub memory: MemoryService,
    pub db: Option<WeftDb>,
    pub data_dir: Option<PathBuf>,
    pub approval_mode: ApprovalMode,
    pub approval_decider: Option<ApprovalDecider>,
}

pub struct ToolOutput {
    pub text: String,
    pub file_path: Option<String>,
    pub image_path: Option<String>,
    pub image_data_url: Option<String>,
    pub is_output_artifact: bool,
}

impl ToolOutput {
    fn plain(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            file_path: None,
            image_path: None,
            image_data_url: None,
            is_output_artifact: false,
        }
    }
}

pub fn tool_definitions_json() -> Value {
    json!([
        {
            "type": "function",
            "function": {
                "name": "list_files",
                "description": "List files and subdirectories in a workspace directory.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative or absolute directory path (omit for workspace root)." }
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a text file in the workspace (bounded line range).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "startLine": { "type": "integer" },
                        "endLine": { "type": "integer" }
                    },
                    "required": ["path"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "write_file",
                "description": "Create or overwrite a text file in the workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "content": { "type": "string" }
                    },
                    "required": ["path", "content"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "edit_file",
                "description": "Replace an exact target snippet in an existing workspace text file.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "target": { "type": "string" },
                        "replacement": { "type": "string" }
                    },
                    "required": ["path", "target", "replacement"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "search_files",
                "description": "Fast gitignore-aware regex search across workspace files.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string" },
                        "limit": { "type": "integer" }
                    },
                    "required": ["pattern"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "run_command",
                "description": "Execute a PowerShell command in the workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string" }
                    },
                    "required": ["command"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "memory_search",
                "description": "Search user long-term memories and conversation history timeline.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "limit": { "type": "integer" }
                    },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "memory_remember",
                "description": "Save a durable user preference, profile fact, or task memory.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "text": { "type": "string" },
                        "topic": { "type": "string" },
                        "pinned": { "type": "boolean" }
                    },
                    "required": ["text"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "memory_forget",
                "description": "Delete a user memory item by id (and optional kind) or matching text query.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string" },
                        "kind": { "type": "string" },
                        "query": { "type": "string" }
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_conversation",
                "description": "Read another conversation's transcript by sessionId / chatId, or pass 'list' to list recent conversations.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "conversationId": { "type": "string", "description": "Target sessionId or chatId, or 'list' to list recent conversations." },
                        "limit": { "type": "integer" }
                    },
                    "required": ["conversationId"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "open_app",
                "description": "Launch a Windows desktop application (e.g. 'notepad', 'calc', 'mspaint', 'explorer', 'msedge', 'settings', or executable name).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "app": { "type": "string" }
                    },
                    "required": ["app"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "desktop_list_windows",
                "description": "List all visible Windows desktop windows with title, class, PID, HWND, and screen bounds.",
                "parameters": {
                    "type": "object",
                    "properties": {}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "desktop_focus_window",
                "description": "Restore and bring a Windows desktop window to the foreground by title substring.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "titleHint": { "type": "string" }
                    },
                    "required": ["titleHint"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "desktop_capture",
                "description": "Capture a live Windows screen screenshot (JPEG) and attach it for visual inspection and UI preview.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "left": { "type": "integer" },
                        "top": { "type": "integer" },
                        "width": { "type": "integer" },
                        "height": { "type": "integer" }
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "desktop_observe",
                "description": "Inspect the active Windows foreground window and interactive UI Automation elements with clickable center coordinates.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "maxNodes": { "type": "integer" }
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "desktop_click",
                "description": "Click screen pixel coordinates (x, y) on Windows.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "x": { "type": "integer" },
                        "y": { "type": "integer" },
                        "right": { "type": "boolean" },
                        "doubleClick": { "type": "boolean" }
                    },
                    "required": ["x", "y"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "desktop_type",
                "description": "Type Unicode text (including Chinese and English) into the focused Windows control.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "text": { "type": "string" }
                    },
                    "required": ["text"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "desktop_hotkey",
                "description": "Send a keyboard shortcut or key press on Windows (e.g. ['ctrl','s'], ['alt','f4'], ['enter'], ['ctrl','a']).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "keys": {
                            "type": "array",
                            "items": { "type": "string" }
                        }
                    },
                    "required": ["keys"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "desktop_scroll",
                "description": "Scroll mouse wheel at (x, y) on Windows (positive delta = up, negative delta = down, e.g. -360).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "x": { "type": "integer" },
                        "y": { "type": "integer" },
                        "delta": { "type": "integer" }
                    },
                    "required": ["x", "y", "delta"]
                }
            }
        }
    ])
}

fn resolve_workspace_path(root: &Path, raw: &str) -> Result<PathBuf, AgentError> {
    let p = PathBuf::from(raw);
    let joined = if p.is_absolute() { p } else { root.join(p) };
    Ok(joined)
}

fn is_high_risk_command(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    lower.contains("format ")
        || lower.contains("diskpart")
        || lower.contains("remove-item -recurse -force c:\\")
        || lower.contains("rd /s /q c:\\")
        || lower.contains("del /f /s /q c:\\")
        || lower.contains("shutdown ")
        || lower.contains("restart-computer")
}

async fn check_approval(
    ctx: &ToolContext,
    tool: &str,
    raw_args: &str,
    mutating: bool,
) -> Result<(), AgentError> {
    if !mutating {
        return Ok(());
    }
    match ctx.approval_mode {
        ApprovalMode::AllowAll => Ok(()),
        ApprovalMode::PlanOnly => Err(AgentError::ApprovalDenied(format!(
            "{tool}（当前对话处于「先出计划」只读模式，请先向用户给出清晰方案，用户切回自动或允许后再执行修改/控机操作）"
        ))),
        ApprovalMode::DenyAll => Err(AgentError::ApprovalDenied(tool.to_string())),
        ApprovalMode::AskAlways => {
            if let Some(decider) = &ctx.approval_decider {
                if decider(tool.to_string(), raw_args.to_string()).await {
                    Ok(())
                } else {
                    Err(AgentError::ApprovalDenied(tool.to_string()))
                }
            } else {
                Ok(())
            }
        }
        ApprovalMode::AskDestructive => {
            if tool == "run_command" && is_high_risk_command(raw_args) {
                if let Some(decider) = &ctx.approval_decider {
                    if decider(tool.to_string(), raw_args.to_string()).await {
                        return Ok(());
                    }
                }
                return Err(AgentError::ApprovalDenied(format!(
                    "{tool}（高风险系统命令已被安全拦截）"
                )));
            }
            Ok(())
        }
    }
}

pub async fn execute_tool(ctx: &ToolContext, name: &str, raw_args: &str) -> Result<String, AgentError> {
    execute_tool_rich(ctx, name, raw_args).await.map(|o| o.text)
}

pub async fn execute_tool_rich(
    ctx: &ToolContext,
    name: &str,
    raw_args: &str,
) -> Result<ToolOutput, AgentError> {
    let args: Value = serde_json::from_str(raw_args).unwrap_or_else(|_| json!({}));

    match name {
        "list_files" => {
            let rel = args.get("path").and_then(Value::as_str).unwrap_or(".");
            let path = resolve_workspace_path(&ctx.workspace_root, rel)?;
            let mut dir = tokio::fs::read_dir(&path)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            let mut entries = Vec::new();
            while let Ok(Some(entry)) = dir.next_entry().await {
                let is_dir = entry.file_type().await.map(|t| t.is_dir()).unwrap_or(false);
                let fname = entry.file_name().to_string_lossy().to_string();
                entries.push(if is_dir { format!("{fname}/") } else { fname });
                if entries.len() >= 200 {
                    break;
                }
            }
            entries.sort();
            Ok(ToolOutput::plain(if entries.is_empty() {
                "(empty directory)".to_string()
            } else {
                entries.join("\n")
            }))
        }
        "read_file" => {
            let rel = args
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing path".into()))?;
            let path = resolve_workspace_path(&ctx.workspace_root, rel)?;
            let content = tokio::fs::read_to_string(&path)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            let start = args.get("startLine").and_then(Value::as_u64).unwrap_or(1).max(1) as usize;
            let end = args.get("endLine").and_then(Value::as_u64).unwrap_or(250) as usize;
            let lines: Vec<String> = content
                .lines()
                .enumerate()
                .filter(|(i, _)| {
                    let ln = i + 1;
                    ln >= start && ln <= end
                })
                .map(|(i, l)| format!("{}: {}", i + 1, l))
                .collect();
            Ok(ToolOutput {
                text: lines.join("\n"),
                file_path: Some(path.to_string_lossy().to_string()),
                image_path: None,
                image_data_url: None,
                is_output_artifact: false,
            })
        }
        "write_file" => {
            check_approval(ctx, name, raw_args, true).await?;
            let rel = args
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing path".into()))?;
            let content = args
                .get("content")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing content".into()))?;
            let path = resolve_workspace_path(&ctx.workspace_root, rel)?;
            if let Some(parent) = path.parent() {
                let _ = tokio::fs::create_dir_all(parent).await;
            }
            tokio::fs::write(&path, content)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            let full = path.to_string_lossy().to_string();
            Ok(ToolOutput {
                text: format!("wrote {} bytes to {}", content.len(), full),
                file_path: Some(full),
                image_path: None,
                image_data_url: None,
                is_output_artifact: true,
            })
        }
        "edit_file" => {
            check_approval(ctx, name, raw_args, true).await?;
            let rel = args
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing path".into()))?;
            let target = args
                .get("target")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing target".into()))?;
            let replacement = args
                .get("replacement")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing replacement".into()))?;
            let path = resolve_workspace_path(&ctx.workspace_root, rel)?;
            let existing = tokio::fs::read_to_string(&path)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            if !existing.contains(target) {
                return Err(AgentError::Tool("target snippet not found in file".into()));
            }
            let updated = existing.replacen(target, replacement, 1);
            tokio::fs::write(&path, &updated)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            let full = path.to_string_lossy().to_string();
            Ok(ToolOutput {
                text: format!("updated {full}"),
                file_path: Some(full),
                image_path: None,
                image_data_url: None,
                is_output_artifact: true,
            })
        }
        "search_files" => {
            let pat = args
                .get("pattern")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing pattern".into()))?;
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(40) as usize;
            let re = Regex::new(pat).map_err(|e| AgentError::Tool(format!("invalid regex: {e}")))?;
            let root = ctx.workspace_root.clone();
            let hits = tokio::task::spawn_blocking(move || {
                let mut out = Vec::new();
                for entry in WalkBuilder::new(&root).hidden(true).build().flatten() {
                    if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                        continue;
                    }
                    let Ok(text) = std::fs::read_to_string(entry.path()) else { continue };
                    for (idx, line) in text.lines().enumerate() {
                        if re.is_match(line) {
                            let rel = entry.path().strip_prefix(&root).unwrap_or(entry.path());
                            out.push(format!(
                                "{}:{}: {}",
                                rel.display(),
                                idx + 1,
                                line.chars().take(160).collect::<String>()
                            ));
                            if out.len() >= limit {
                                return out;
                            }
                        }
                    }
                }
                out
            })
            .await
            .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(if hits.is_empty() {
                "No matches.".to_string()
            } else {
                hits.join("\n")
            }))
        }
        "run_command" => {
            check_approval(ctx, name, raw_args, true).await?;
            let cmd_str = args
                .get("command")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing command".into()))?;
            #[cfg(windows)]
            let fut = tokio::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command", cmd_str])
                .current_dir(&ctx.workspace_root)
                .output();
            #[cfg(not(windows))]
            let fut = tokio::process::Command::new("sh")
                .args(["-c", cmd_str])
                .current_dir(&ctx.workspace_root)
                .output();
            let output = tokio::time::timeout(Duration::from_secs(30), fut)
                .await
                .map_err(|_| AgentError::Tool("command timed out after 30s".into()))?
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            let combined = format!(
                "exit={}\n{}{}",
                output.status.code().unwrap_or(-1),
                stdout.chars().take(8000).collect::<String>(),
                if stderr.is_empty() {
                    String::new()
                } else {
                    format!("\nSTDERR:\n{}", stderr.chars().take(2000).collect::<String>())
                }
            );
            Ok(ToolOutput::plain(combined))
        }
        "memory_search" | "memory_recall" => {
            let q = args.get("query").and_then(Value::as_str).unwrap_or("");
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(10) as usize;
            let mems = ctx
                .memory
                .search_memories(&ctx.owner_id, q, limit)
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            let hist = ctx
                .memory
                .search_history(&ctx.owner_id, q, 5)
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(
                serde_json::to_string_pretty(&json!({ "memories": mems, "history": hist }))
                    .unwrap_or_default(),
            ))
        }
        "memory_remember" => {
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing text".into()))?;
            let topic = args.get("topic").and_then(Value::as_str).map(str::to_string);
            let pinned = args.get("pinned").and_then(Value::as_bool);
            let saved = ctx
                .memory
                .add_manual(
                    &ctx.owner_id,
                    AddManualInput {
                        text: text.to_string(),
                        topic,
                        pinned,
                        explicit: Some(true),
                        ..Default::default()
                    },
                )
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(
                serde_json::to_string(&saved).unwrap_or_default(),
            ))
        }
        "memory_forget" => {
            check_approval(ctx, name, raw_args, true).await?;
            if let Some(id) = args.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                let kind = args.get("kind").and_then(Value::as_str).unwrap_or("manual");
                let deleted = ctx
                    .memory
                    .delete_item(&ctx.owner_id, kind, id)
                    .map_err(|e| AgentError::Tool(e.to_string()))?;
                return Ok(ToolOutput::plain(json!({ "deleted": deleted, "id": id }).to_string()));
            }
            if let Some(q) = args.get("query").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                let hits = ctx
                    .memory
                    .search_memories(&ctx.owner_id, q, 1)
                    .map_err(|e| AgentError::Tool(e.to_string()))?;
                if let Some(first) = hits.first() {
                    let deleted = ctx
                        .memory
                        .delete_item(&ctx.owner_id, &first.kind, &first.id)
                        .map_err(|e| AgentError::Tool(e.to_string()))?;
                    return Ok(ToolOutput::plain(
                        json!({ "deleted": deleted, "id": first.id, "text": first.text }).to_string(),
                    ));
                }
            }
            Ok(ToolOutput::plain(json!({ "deleted": false, "reason": "not_found" }).to_string()))
        }
        "read_conversation" => {
            let Some(ref db) = ctx.db else {
                return Err(AgentError::Tool("conversation database unavailable".into()));
            };
            let target = args
                .get("conversationId")
                .and_then(Value::as_str)
                .unwrap_or("list")
                .trim();
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(30).clamp(1, 100) as i64;
            let owner = ctx.owner_id.clone();

            if target.eq_ignore_ascii_case("list") || target.is_empty() {
                let rows = db
                    .with_conn(|conn| {
                        let mut stmt = conn.prepare(
                            "SELECT session_id, chat_id, title, updated_at FROM sessions WHERE owner_id = ?1 ORDER BY updated_at DESC LIMIT 20",
                        )?;
                        let iter = stmt.query_map(params![owner], |r| {
                            Ok(json!({
                                "sessionId": r.get::<_, String>(0)?,
                                "chatId": r.get::<_, String>(1)?,
                                "title": r.get::<_, String>(2)?,
                                "updatedAt": r.get::<_, String>(3)?,
                            }))
                        })?;
                        let mut out = Vec::new();
                        for row in iter {
                            out.push(row?);
                        }
                        Ok(out)
                    })
                    .map_err(|e| AgentError::Tool(e.to_string()))?;
                return Ok(ToolOutput::plain(
                    serde_json::to_string_pretty(&json!({ "conversations": rows })).unwrap_or_default(),
                ));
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
                    for row in iter {
                        msgs.push(row?);
                    }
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
        "open_app" => {
            check_approval(ctx, name, raw_args, true).await?;
            let app = args
                .get("app")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing app".into()))?
                .to_string();
            let launched = tokio::task::spawn_blocking(move || weft_pilot::launch_app(&app))
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(format!("launched {launched}")))
        }
        "desktop_list_windows" => {
            let wins = tokio::task::spawn_blocking(weft_pilot::list_visible_windows)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(
                serde_json::to_string_pretty(&json!({ "count": wins.len(), "windows": wins }))
                    .unwrap_or_default(),
            ))
        }
        "desktop_focus_window" => {
            check_approval(ctx, name, raw_args, true).await?;
            let hint = args
                .get("titleHint")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing titleHint".into()))?
                .to_string();
            let focused = tokio::task::spawn_blocking(move || weft_pilot::focus_window_by_hint(&hint))
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(match focused {
                Some(w) => serde_json::to_string(&json!({ "focused": true, "window": w })).unwrap_or_default(),
                None => json!({ "focused": false, "reason": "no matching visible window" }).to_string(),
            }))
        }
        "desktop_capture" => {
            let region = match (
                args.get("left").and_then(Value::as_i64),
                args.get("top").and_then(Value::as_i64),
                args.get("width").and_then(Value::as_i64),
                args.get("height").and_then(Value::as_i64),
            ) {
                (Some(l), Some(t), Some(w), Some(h)) if w > 0 && h > 0 => Some(ScreenRect {
                    left: l as i32,
                    top: t as i32,
                    width: w as i32,
                    height: h as i32,
                }),
                _ => None,
            };
            let cap = tokio::task::spawn_blocking(move || weft_pilot::capture_screen(region, Some(78)))
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?
                .map_err(|e| AgentError::Tool(e.to_string()))?;

            let mut saved_img_path = None;
            if let Some(ref base_dir) = ctx.data_dir {
                let img_dir = base_dir.join("step_images");
                let _ = std::fs::create_dir_all(&img_dir);
                let file_path = img_dir.join(format!("cap-{}.jpg", Uuid::new_v4().simple()));
                if std::fs::write(&file_path, &cap.bytes).is_ok() {
                    saved_img_path = Some(file_path.to_string_lossy().to_string());
                }
            }
            let b64 = base64::engine::general_purpose::STANDARD.encode(&cap.bytes);
            let data_url = format!("data:image/jpeg;base64,{b64}");

            Ok(ToolOutput {
                text: json!({
                    "captured": true,
                    "width": cap.width,
                    "height": cap.height,
                    "format": cap.format,
                    "bytes": cap.bytes_len,
                    "elapsedMs": cap.elapsed_ms,
                })
                .to_string(),
                file_path: saved_img_path.clone(),
                image_path: saved_img_path,
                image_data_url: Some(data_url),
                is_output_artifact: true,
            })
        }
        "desktop_observe" => {
            let max_nodes = args.get("maxNodes").and_then(Value::as_u64).unwrap_or(80) as usize;
            let tree = tokio::task::spawn_blocking(move || weft_pilot::observe_ui_tree(max_nodes))
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(
                serde_json::to_string(&tree).unwrap_or_default(),
            ))
        }
        "desktop_click" => {
            check_approval(ctx, name, raw_args, true).await?;
            let x = args
                .get("x")
                .and_then(Value::as_i64)
                .ok_or_else(|| AgentError::Tool("missing x".into()))? as i32;
            let y = args
                .get("y")
                .and_then(Value::as_i64)
                .ok_or_else(|| AgentError::Tool("missing y".into()))? as i32;
            let right = args.get("right").and_then(Value::as_bool).unwrap_or(false);
            let dbl = args.get("doubleClick").and_then(Value::as_bool).unwrap_or(false);
            tokio::task::spawn_blocking(move || weft_pilot::click_at(x, y, right, dbl))
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(format!("clicked ({x}, {y})")))
        }
        "desktop_type" => {
            check_approval(ctx, name, raw_args, true).await?;
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| AgentError::Tool("missing text".into()))?
                .to_string();
            let count = text.chars().count();
            tokio::task::spawn_blocking(move || weft_pilot::type_unicode_text(&text))
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(format!("typed {count} chars")))
        }
        "desktop_hotkey" => {
            check_approval(ctx, name, raw_args, true).await?;
            let keys: Vec<String> = args
                .get("keys")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            if keys.is_empty() {
                return Err(AgentError::Tool("missing keys array".into()));
            }
            let joined = keys.join("+");
            tokio::task::spawn_blocking(move || weft_pilot::send_hotkey(&keys))
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(format!("sent hotkey {joined}")))
        }
        "desktop_scroll" => {
            check_approval(ctx, name, raw_args, true).await?;
            let x = args.get("x").and_then(Value::as_i64).unwrap_or(600) as i32;
            let y = args.get("y").and_then(Value::as_i64).unwrap_or(500) as i32;
            let delta = args.get("delta").and_then(Value::as_i64).unwrap_or(-240) as i32;
            tokio::task::spawn_blocking(move || weft_pilot::scroll_at(x, y, delta))
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(format!("scrolled delta={delta} at ({x}, {y})")))
        }
        other => Err(AgentError::Tool(format!("unknown tool: {other}"))),
    }
}
