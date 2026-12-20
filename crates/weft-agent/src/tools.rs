//! Agent native tool registry, approval gate, and modular tool dispatcher.

use crate::mcp::McpToolSpec;
use crate::subagent::{exec_run_subagent, subagent_tool_def};
use crate::tools_ext::{execute_ext_tool, ext_tool_defs};
use crate::tools_pilot::{execute_pilot_tool, pilot_and_browser_tool_defs};
use crate::tools_web::{execute_web_or_utility_tool, web_and_utility_tool_defs};
use crate::{AgentError, ApprovalDecider, ApprovalMode, ModelEndpoint, PhoneActionHandler};
use ignore::WalkBuilder;
use regex::Regex;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use weft_memory::{AddManualInput, MemoryService};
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
    pub phone_handler: Option<PhoneActionHandler>,
    pub browser_panel_handler: Option<PhoneActionHandler>,
    pub mcp_tools: Vec<McpToolSpec>,
    pub endpoint: Option<ModelEndpoint>,
    pub is_subagent: bool,
    pub cancel_rx: Option<tokio::sync::watch::Receiver<bool>>,
    pub events_tx: Option<tokio::sync::broadcast::Sender<crate::AgentEvent>>,
    pub run_id: Option<String>,
}

#[derive(Debug)]
pub struct ToolOutput {
    pub text: String,
    pub file_path: Option<String>,
    pub image_path: Option<String>,
    pub image_data_url: Option<String>,
    pub is_output_artifact: bool,
}

impl ToolOutput {
    pub fn plain(text: impl Into<String>) -> Self {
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
    tool_definitions_json_with_mcp(&[])
}

pub fn tool_definitions_json_with_mcp(mcp_tools: &[McpToolSpec]) -> Value {
    let mut list = vec![
        json!({
            "type": "function",
            "function": {
                "name": "list_files",
                "description": "List files and subdirectories in a workspace directory.",
                "parameters": {
                    "type": "object",
                    "properties": { "path": { "type": "string", "description": "Relative or absolute directory path (omit for workspace root)." } }
                }
            }
        }),
        json!({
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
        }),
        json!({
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
        }),
        json!({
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
        }),
        json!({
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
        }),
        json!({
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
        }),
        json!({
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
        }),
        json!({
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
        }),
        json!({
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
        }),
    ];
    list.extend(ext_tool_defs());
    list.extend(web_and_utility_tool_defs());
    list.extend(pilot_and_browser_tool_defs());
    list.push(subagent_tool_def());
    for mt in mcp_tools {
        list.push(json!({
            "type": "function",
            "function": {
                "name": mt.full_name,
                "description": format!("[MCP:{}] {}", mt.server, mt.description),
                "parameters": mt.input_schema,
            }
        }));
    }
    Value::Array(list)
}

fn resolve_workspace_path(root: &Path, raw: &str) -> Result<PathBuf, AgentError> {
    let p = PathBuf::from(raw);
    Ok(if p.is_absolute() { p } else { root.join(p) })
}

fn classify_destructive_risk(tool: &str, raw_args: &str) -> Option<&'static str> {
    if tool != "run_command" && tool != "pty_terminal" {
        return None;
    }
    let lower = raw_args.to_ascii_lowercase();
    if lower.contains("format ") || lower.contains("diskpart") || lower.contains("bcdedit") {
        return Some("disk or boot partition modification");
    }
    if lower.contains("remove-item -recurse -force c:\\")
        || lower.contains("rd /s /q c:\\")
        || lower.contains("del /f /s /q c:\\")
        || lower.contains("rm -rf /")
    {
        return Some("recursive system drive deletion");
    }
    if lower.contains("shutdown ") || lower.contains("restart-computer") || lower.contains("stop-computer") {
        return Some("machine shutdown or restart");
    }
    if lower.contains("reg delete ") || lower.contains("netsh advfirewall") {
        return Some("OS registry or firewall security modification");
    }
    if lower.contains("git reset --hard") || lower.contains("git push --force") || lower.contains("git push -f ") {
        return Some("destructive git history overwrite");
    }
    None
}

pub async fn check_approval(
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
            "{tool} (blocked: conversation is in read-only Plan mode — present a concrete plan first and wait for the user to switch modes)"
        ))),
        ApprovalMode::DenyAll => Err(AgentError::ApprovalDenied(format!(
            "{tool} (blocked: tool execution is disabled by deny_all policy)"
        ))),
        ApprovalMode::AskAlways => {
            if let Some(decider) = &ctx.approval_decider {
                if decider(tool.to_string(), raw_args.to_string()).await {
                    Ok(())
                } else {
                    Err(AgentError::ApprovalDenied(format!(
                        "{tool} (user declined confirmation)"
                    )))
                }
            } else {
                Ok(())
            }
        }
        ApprovalMode::AskDestructive => {
            if let Some(risk) = classify_destructive_risk(tool, raw_args) {
                if let Some(decider) = &ctx.approval_decider {
                    if decider(tool.to_string(), raw_args.to_string()).await {
                        return Ok(());
                    }
                }
                return Err(AgentError::ApprovalDenied(format!(
                    "{tool} (high-risk action blocked by destructive guard: {risk})"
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

    if name == "run_subagent" {
        return Box::pin(exec_run_subagent(ctx, raw_args, &args)).await;
    }
    if let Some(res) = execute_ext_tool(ctx, name, raw_args, &args).await {
        return res;
    }
    if let Some(res) = execute_web_or_utility_tool(ctx, name, raw_args, &args).await {
        return res;
    }
    if let Some(res) = execute_pilot_tool(ctx, name, raw_args, &args).await {
        return res;
    }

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
            let rel = args.get("path").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing path".into()))?;
            let path = resolve_workspace_path(&ctx.workspace_root, rel)?;
            let content = tokio::fs::read_to_string(&path).await.map_err(|e| AgentError::Tool(e.to_string()))?;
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
            let rel = args.get("path").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing path".into()))?;
            let content = args.get("content").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing content".into()))?;
            let path = resolve_workspace_path(&ctx.workspace_root, rel)?;
            if let Some(parent) = path.parent() {
                let _ = tokio::fs::create_dir_all(parent).await;
            }
            tokio::fs::write(&path, content).await.map_err(|e| AgentError::Tool(e.to_string()))?;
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
            let rel = args.get("path").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing path".into()))?;
            let target = args.get("target").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing target".into()))?;
            let replacement = args.get("replacement").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing replacement".into()))?;
            let path = resolve_workspace_path(&ctx.workspace_root, rel)?;
            let existing = tokio::fs::read_to_string(&path).await.map_err(|e| AgentError::Tool(e.to_string()))?;
            if !existing.contains(target) {
                return Err(AgentError::Tool("target snippet not found in file".into()));
            }
            let updated = existing.replacen(target, replacement, 1);
            tokio::fs::write(&path, &updated).await.map_err(|e| AgentError::Tool(e.to_string()))?;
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
            let pat = args.get("pattern").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing pattern".into()))?;
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(40) as usize;
            let re = Regex::new(pat).map_err(|e| AgentError::Tool(format!("invalid regex: {e}")))?;
            let root = ctx.workspace_root.clone();
            let hits = tokio::task::spawn_blocking(move || {
                let mut out = Vec::new();
                for entry in WalkBuilder::new(&root).hidden(true).build().flatten() {
                    if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) { continue; }
                    let Ok(text) = std::fs::read_to_string(entry.path()) else { continue };
                    for (idx, line) in text.lines().enumerate() {
                        if re.is_match(line) {
                            let rel = entry.path().strip_prefix(&root).unwrap_or(entry.path());
                            out.push(format!("{}:{}: {}", rel.display(), idx + 1, line.chars().take(160).collect::<String>()));
                            if out.len() >= limit { return out; }
                        }
                    }
                }
                out
            })
            .await
            .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(if hits.is_empty() { "No matches.".to_string() } else { hits.join("\n") }))
        }
        "memory_search" | "memory_recall" => {
            let q = args.get("query").and_then(Value::as_str).unwrap_or("");
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(10) as usize;
            let mems = ctx.memory.search_memories(&ctx.owner_id, q, limit).map_err(|e| AgentError::Tool(e.to_string()))?;
            let hist = ctx.memory.search_history(&ctx.owner_id, q, 5).map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(serde_json::to_string_pretty(&json!({ "memories": mems, "history": hist })).unwrap_or_default()))
        }
        "memory_remember" => {
            let text = args.get("text").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing text".into()))?;
            let topic = args.get("topic").and_then(Value::as_str).map(str::to_string);
            let pinned = args.get("pinned").and_then(Value::as_bool);
            let saved = ctx.memory.add_manual(&ctx.owner_id, AddManualInput { text: text.to_string(), topic, pinned, explicit: Some(true), ..Default::default() }).map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(ToolOutput::plain(serde_json::to_string(&saved).unwrap_or_default()))
        }
        "memory_forget" => {
            check_approval(ctx, name, raw_args, true).await?;
            if let Some(id) = args.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                let kind = args.get("kind").and_then(Value::as_str).unwrap_or("manual");
                let deleted = ctx.memory.delete_item(&ctx.owner_id, kind, id).map_err(|e| AgentError::Tool(e.to_string()))?;
                return Ok(ToolOutput::plain(json!({ "deleted": deleted, "id": id }).to_string()));
            }
            if let Some(q) = args.get("query").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                let hits = ctx.memory.search_memories(&ctx.owner_id, q, 1).map_err(|e| AgentError::Tool(e.to_string()))?;
                if let Some(first) = hits.first() {
                    let deleted = ctx.memory.delete_item(&ctx.owner_id, &first.kind, &first.id).map_err(|e| AgentError::Tool(e.to_string()))?;
                    return Ok(ToolOutput::plain(json!({ "deleted": deleted, "id": first.id, "text": first.text }).to_string()));
                }
            }
            Ok(ToolOutput::plain(json!({ "deleted": false, "reason": "not_found" }).to_string()))
        }
        other => Err(AgentError::Tool(format!("unknown tool: {other}"))),
    }
}
