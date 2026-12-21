use crate::AppState;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::Json;
use rusqlite::params;
use serde_json::{json, Value};
use std::sync::Arc;
use super::helpers::*;

pub(super) async fn execution_records(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let items: Vec<Value> = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT e.seq, e.session_id, e.event_type, e.data_json, e.created_at, COALESCE(s.title, '对话')
                 FROM session_events e
                 LEFT JOIN sessions s ON s.owner_id = e.owner_id AND s.session_id = e.session_id
                 WHERE e.owner_id = ?1 AND e.event_type IN ('step.completed', 'approval.resolved')
                 ORDER BY e.seq DESC LIMIT 40",
            )?;
            let rows = stmt.query_map(params![owner], |r| {
                let seq: i64 = r.get(0)?;
                let sid: String = r.get(1)?;
                let ev_type: String = r.get(2)?;
                let data_s: String = r.get(3)?;
                let created_at: String = r.get(4)?;
                let conv_name: String = r.get(5)?;
                let data: Value = serde_json::from_str(&data_s).unwrap_or_else(|_| json!({}));
                let tool = data["toolName"]
                    .as_str()
                    .or_else(|| data["tool"].as_str())
                    .or_else(|| data["name"].as_str())
                    .unwrap_or(if ev_type == "approval.resolved" {
                        "approval"
                    } else {
                        "tool"
                    });
                if tool == "__thinking" {
                    return Ok(Value::Null);
                }
                let outcome = data["outcome"]
                    .as_str()
                    .or_else(|| data["decision"].as_str())
                    .unwrap_or("");
                let detail_raw = data["preview"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| data["summary"].as_str())
                    .unwrap_or(if outcome.is_empty() { tool } else { outcome });
                let args_raw = data["argsSummary"].as_str().unwrap_or("");
                let detail = humanize_tool_preview(tool, detail_raw, args_raw);
                let result = if ev_type == "approval.resolved" {
                    match outcome {
                        "deny" | "denied" | "rejected" | "cancelled" => "rejected",
                        _ => "allowed",
                    }
                } else if data["ok"].as_bool() == Some(false) {
                    "blocked"
                } else {
                    "automatic"
                };
                let summary_text = if detail == tool {
                    tool.to_string()
                } else {
                    format!("{tool} · {detail}")
                };
                let kind_tag = if ev_type == "approval.resolved" {
                    "approval"
                } else if tool.starts_with("desktop")
                    || matches!(tool, "open_app" | "request_user_takeover")
                {
                    "desktop"
                } else if tool.starts_with("browser") {
                    "browser"
                } else if matches!(
                    tool,
                    "read_file"
                        | "read_image"
                        | "list_files"
                        | "glob_files"
                        | "search_files"
                        | "read_conversation"
                        | "memory_search"
                        | "health_query"
                        | "load_skill"
                        | "mcp_list_servers"
                        | "todo_write"
                ) {
                    "read"
                } else if matches!(
                    tool,
                    "write_file" | "edit_file" | "memory_remember" | "memory_forget"
                ) {
                    "write"
                } else if matches!(tool, "web_search" | "web_fetch" | "phone" | "mcp_call")
                    || tool.starts_with("mcp__")
                {
                    "network"
                } else {
                    "exec"
                };
                let exec_state = if data["ok"].as_bool() == Some(false)
                    || matches!(outcome, "deny" | "denied" | "rejected" | "cancelled")
                {
                    "failed"
                } else {
                    "completed"
                };
                Ok(json!({
                    "id": format!("rec-{seq}"),
                    "sessionId": sid,
                    "conversationName": conv_name,
                    "projectName": null,
                    "types": [kind_tag],
                    "summary": summary_text,
                    "result": result,
                    "executionState": exec_state,
                    "at": created_at,
                }))
            })?;
            Ok(rows.filter_map(Result::ok).filter(|v| !v.is_null()).collect())
        })
        .unwrap_or_default();
    Json(json!({
        "items": items.clone(),
        "records": items,
        "projects": [],
        "hasMore": false,
        "nextBefore": null
    }))
}

fn extract_json_string_field(raw: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\":\"");
    let start = raw.find(&needle)? + needle.len();
    let rest = &raw[start..];
    let mut out = String::new();
    let mut escaped = false;
    for ch in rest.chars() {
        if escaped {
            out.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '"' {
            break;
        }
        out.push(ch);
    }
    let clean = out.trim().to_string();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

fn clean_short(s: &str, max_chars: usize) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_end_matches(|c: char| c == '.' || c == '…' || c == ' ')
        .chars()
        .take(max_chars)
        .collect::<String>()
        .trim_end_matches(|c: char| c == '.' || c == '…' || c == ' ')
        .to_string()
}

pub(crate) fn humanize_tool_preview(tool: &str, raw: &str, args_raw: &str) -> String {
    let trimmed = raw.trim();
    if tool == "web_fetch" {
        if let Some(u) = extract_json_string_field(args_raw, "url")
            .or_else(|| extract_json_string_field(trimmed, "url"))
        {
            return clean_short(&u, 52);
        }
        return "读取网页内容".to_string();
    }
    if let Some(rest) = trimmed.strip_prefix("WINDOW: \"") {
        if let Some(end_q) = rest.find('"') {
            let title = clean_short(&rest[..end_q], 34);
            return if title.is_empty() {
                "识别当前窗口控件与文字".to_string()
            } else {
                format!("窗口「{title}」")
            };
        }
    }
    if trimmed.starts_with('{') {
        if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
            if tool == "desktop_capture" || v.get("captured").is_some() {
                let w = v.get("width").and_then(Value::as_i64);
                let h = v.get("height").and_then(Value::as_i64);
                return match (w, h) {
                    (Some(w), Some(h)) => format!("截取桌面区域 ({w}×{h})"),
                    _ => "截取桌面区域".to_string(),
                };
            }
            if let Some(title) = v
                .pointer("/window/title")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                let nodes = v
                    .get("nodes")
                    .and_then(Value::as_array)
                    .map(|a| a.len())
                    .unwrap_or(0);
                let short = clean_short(title, 34);
                return if nodes > 0 {
                    format!("窗口「{short}」({nodes} 个元素)")
                } else {
                    format!("窗口「{short}」")
                };
            }
            for key in ["url", "title", "path", "summary", "message", "error", "status"] {
                if let Some(s) = v
                    .get(key)
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    return clean_short(s, 48);
                }
            }
        }
        for key in ["url", "title", "path", "summary", "message", "error", "app"] {
            if let Some(val) = extract_json_string_field(trimmed, key) {
                let short = clean_short(&val, 34);
                return if key == "title" {
                    format!("窗口「{short}」")
                } else {
                    short
                };
            }
        }
        return match tool {
            "desktop_observe" => "识别当前窗口控件与文字".to_string(),
            "web_fetch" | "web_search" => "读取网络内容".to_string(),
            _ => "完成操作".to_string(),
        };
    }
    if let Some(rest) = trimmed.strip_prefix("clicked ") {
        return format!("点击 {}", clean_short(rest, 36));
    }
    if let Some(rest) = trimmed.strip_prefix("double-clicked ") {
        return format!("双击 {}", clean_short(rest, 36));
    }
    if let Some(rest) = trimmed.strip_prefix("sent hotkey ") {
        return format!("快捷键 {}", clean_short(rest, 30));
    }
    if trimmed.starts_with("typed ") || trimmed.starts_with("pasted ") {
        return "向窗口输入内容".to_string();
    }
    if trimmed.starts_with("scrolled ") {
        return "滚动页面".to_string();
    }
    if let Some(rest) = trimmed.strip_prefix("exit=0") {
        let brief = clean_short(rest, 38);
        return if brief.is_empty() {
            "命令执行完成".to_string()
        } else {
            format!("完成 · {brief}")
        };
    }
    clean_short(trimmed, 46)
}

#[cfg(test)]
mod tests {
    use super::humanize_tool_preview;

    #[test]
    fn web_fetch_prefers_url_over_raw_json_body() {
        let raw = r#"{"content":"{\"backend\":\"weft-rust-host\",\"ok\":true...""#;
        let args = r#"{"url":"http://127.0.0.1:18820/personal/v1/status"}"#;
        let res = humanize_tool_preview("web_fetch", raw, args);
        assert_eq!(res, "http://127.0.0.1:18820/personal/v1/status");
        assert!(!res.contains('{'));
    }

    #[test]
    fn strips_trailing_dots_and_localizes_english_actions() {
        assert_eq!(
            humanize_tool_preview("desktop_click", "clicked (640, 480).....", ""),
            "点击 (640, 480)"
        );
        assert_eq!(
            humanize_tool_preview("desktop_hotkey", "sent hotkey ctrl+a...", ""),
            "快捷键 ctrl+a"
        );
        assert_eq!(
            humanize_tool_preview("run_command", "exit=0", ""),
            "命令执行完成"
        );
        assert_eq!(
            humanize_tool_preview("desktop_observe", "WINDOW: \"M-Weft\" [100,100]", ""),
            "窗口「M-Weft」"
        );
    }
}
