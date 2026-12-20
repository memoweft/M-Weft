use crate::{AgentError, ApprovalMode};
use ignore::WalkBuilder;
use regex::Regex;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use weft_memory::{AddManualInput, MemoryService};

pub struct ToolContext {
    pub owner_id: String,
    pub workspace_root: PathBuf,
    pub memory: MemoryService,
    pub approval_mode: ApprovalMode,
}

pub fn tool_definitions_json() -> Value {
    json!([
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
                "description": "Execute a shell command in the workspace.",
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
                "name": "memory_recall",
                "description": "Search user long-term memories and conversation history.",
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
                        "pinned": { "type": "boolean" }
                    },
                    "required": ["text"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "desktop_observe",
                "description": "Inspect the active Windows window and interactive UI Automation elements.",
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
                "description": "Click screen pixel coordinates on Windows.",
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
                "description": "Type Unicode text (including Chinese) natively into the focused Windows control.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "text": { "type": "string" }
                    },
                    "required": ["text"]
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

fn check_approval(mode: ApprovalMode, tool: &str, mutating: bool) -> Result<(), AgentError> {
    match mode {
        ApprovalMode::AllowAll => Ok(()),
        ApprovalMode::AskDestructive => {
            if mutating && tool == "run_command" {
                Ok(())
            } else {
                Ok(())
            }
        }
        ApprovalMode::DenyAll => {
            if mutating {
                Err(AgentError::ApprovalDenied(tool.to_string()))
            } else {
                Ok(())
            }
        }
    }
}

pub async fn execute_tool(ctx: &ToolContext, name: &str, raw_args: &str) -> Result<String, AgentError> {
    let args: Value = serde_json::from_str(raw_args).unwrap_or_else(|_| json!({}));

    match name {
        "read_file" => {
            let rel = args.get("path").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing path".into()))?;
            let path = resolve_workspace_path(&ctx.workspace_root, rel)?;
            let content = tokio::fs::read_to_string(&path)
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            let start = args.get("startLine").and_then(Value::as_u64).unwrap_or(1).max(1) as usize;
            let end = args.get("endLine").and_then(Value::as_u64).unwrap_or(200) as usize;
            let lines: Vec<String> = content
                .lines()
                .enumerate()
                .filter(|(i, _)| {
                    let ln = i + 1;
                    ln >= start && ln <= end
                })
                .map(|(i, l)| format!("{}: {}", i + 1, l))
                .collect();
            Ok(lines.join("\n"))
        }
        "search_files" => {
            let pat = args.get("pattern").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing pattern".into()))?;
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
                            out.push(format!("{}:{}: {}", rel.display(), idx + 1, line.chars().take(160).collect::<String>()));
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
            Ok(if hits.is_empty() { "No matches.".to_string() } else { hits.join("\n") })
        }
        "run_command" => {
            check_approval(ctx.approval_mode, name, true)?;
            let cmd_str = args.get("command").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing command".into()))?;
            #[cfg(windows)]
            let output = tokio::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command", cmd_str])
                .current_dir(&ctx.workspace_root)
                .output()
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            #[cfg(not(windows))]
            let output = tokio::process::Command::new("sh")
                .args(["-c", cmd_str])
                .current_dir(&ctx.workspace_root)
                .output()
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            let combined = format!(
                "exit={}\n{}{}",
                output.status.code().unwrap_or(-1),
                stdout.chars().take(8000).collect::<String>(),
                if stderr.is_empty() { String::new() } else { format!("\nSTDERR:\n{}", stderr.chars().take(2000).collect::<String>()) }
            );
            Ok(combined)
        }
        "memory_recall" => {
            let q = args.get("query").and_then(Value::as_str).unwrap_or("");
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(10) as usize;
            let mems = ctx.memory.search_memories(&ctx.owner_id, q, limit).map_err(|e| AgentError::Tool(e.to_string()))?;
            let hist = ctx.memory.search_history(&ctx.owner_id, q, 5).map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(serde_json::to_string_pretty(&json!({ "memories": mems, "history": hist })).unwrap_or_default())
        }
        "memory_remember" => {
            let text = args.get("text").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing text".into()))?;
            let pinned = args.get("pinned").and_then(Value::as_bool);
            let saved = ctx
                .memory
                .add_manual(
                    &ctx.owner_id,
                    AddManualInput {
                        text: text.to_string(),
                        pinned,
                        explicit: Some(true),
                        ..Default::default()
                    },
                )
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(serde_json::to_string(&saved).unwrap_or_default())
        }
        "desktop_observe" => {
            let max_nodes = args.get("maxNodes").and_then(Value::as_u64).unwrap_or(80) as usize;
            let tree = tokio::task::spawn_blocking(move || weft_pilot::observe_ui_tree(max_nodes))
                .await
                .map_err(|e| AgentError::Tool(e.to_string()))?
                .map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(serde_json::to_string(&tree).unwrap_or_default())
        }
        "desktop_click" => {
            check_approval(ctx.approval_mode, name, true)?;
            let x = args.get("x").and_then(Value::as_i64).ok_or_else(|| AgentError::Tool("missing x".into()))? as i32;
            let y = args.get("y").and_then(Value::as_i64).ok_or_else(|| AgentError::Tool("missing y".into()))? as i32;
            let right = args.get("right").and_then(Value::as_bool).unwrap_or(false);
            let dbl = args.get("doubleClick").and_then(Value::as_bool).unwrap_or(false);
            weft_pilot::click_at(x, y, right, dbl).map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(format!("clicked ({x}, {y})"))
        }
        "desktop_type" => {
            check_approval(ctx.approval_mode, name, true)?;
            let text = args.get("text").and_then(Value::as_str).ok_or_else(|| AgentError::Tool("missing text".into()))?;
            weft_pilot::type_unicode_text(text).map_err(|e| AgentError::Tool(e.to_string()))?;
            Ok(format!("typed {} chars", text.chars().count()))
        }
        other => Err(AgentError::Tool(format!("unknown tool: {other}"))),
    }
}
