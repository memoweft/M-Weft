use crate::AppState;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::Json;
use chrono::{Datelike, NaiveDate, Utc};
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use super::helpers::*;

pub(super) async fn goals_list() -> Json<Value> {
    Json(json!({ "goals": [] }))
}

pub(super) async fn schedules_list() -> Json<Value> {
    Json(json!({ "items": [], "schedules": [] }))
}

pub(super) async fn usage_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let now = Utc::now();
    let month = q
        .get("month")
        .filter(|s| s.len() == 7)
        .cloned()
        .unwrap_or_else(|| now.format("%Y-%m").to_string());
    let tz = q
        .get("timeZone")
        .cloned()
        .unwrap_or_else(|| "Asia/Shanghai".to_string());

    let parts: Vec<u32> = month
        .split('-')
        .filter_map(|p| p.parse::<u32>().ok())
        .collect();
    let (year, mon) = if parts.len() == 2 {
        (parts[0] as i32, parts[1].clamp(1, 12))
    } else {
        (now.year(), now.month())
    };
    let next_m = if mon == 12 {
        NaiveDate::from_ymd_opt(year + 1, 1, 1)
    } else {
        NaiveDate::from_ymd_opt(year, mon + 1, 1)
    };
    let start_m = NaiveDate::from_ymd_opt(year, mon, 1);
    let num_days = match (start_m, next_m) {
        (Some(a), Some(b)) => (b - a).num_days().clamp(28, 31) as u32,
        _ => 30,
    };

    let default_model_id = super::models::load_model_settings(&state, &owner)
        .get("defaultModelProfileId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let services = super::models::load_model_services_raw(&state, &owner);
    let visible_models = super::models::load_visible_models(&state, &owner);

    let (reqs, day_counts, session_rows, model_counts): (
        i64,
        HashMap<String, i64>,
        Vec<Value>,
        HashMap<String, i64>,
    ) = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT substr(created_at, 1, 10), COUNT(*) FROM session_events
                 WHERE owner_id = ?1 AND event_type = 'turn.ended' AND created_at LIKE ?2
                 GROUP BY substr(created_at, 1, 10)",
            )?;
            let mut total_reqs = 0i64;
            let mut map = HashMap::new();
            let rows = stmt.query_map(params![owner, format!("{month}%")], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })?;
            for row in rows.flatten() {
                total_reqs += row.1;
                map.insert(row.0, row.1);
            }

            let mut s_stmt = conn.prepare(
                "SELECT e.session_id, COALESCE(NULLIF(s.title, ''), '未命名对话'),
                        COALESCE(NULLIF(s.model_profile_id, ''), ?3), COUNT(*)
                 FROM session_events e
                 LEFT JOIN sessions s ON s.owner_id = e.owner_id AND s.session_id = e.session_id
                 WHERE e.owner_id = ?1 AND e.event_type = 'turn.ended' AND e.created_at LIKE ?2
                 GROUP BY e.session_id
                 ORDER BY COUNT(*) DESC LIMIT 20",
            )?;
            let mut sess_out = Vec::new();
            let mut mod_map: HashMap<String, i64> = HashMap::new();
            let s_rows = s_stmt.query_map(
                params![owner, format!("{month}%"), default_model_id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                    ))
                },
            )?;
            for (sid, title, m_id, cnt) in s_rows.flatten() {
                *mod_map.entry(m_id).or_insert(0) += cnt;
                sess_out.push(json!({
                    "sessionId": sid,
                    "name": title,
                    "local": false,
                    "cost": 0.0,
                    "requests": cnt,
                    "unknownRequests": cnt,
                    "inputTokens": 0,
                    "cachedInputTokens": 0,
                    "outputTokens": 0,
                }));
            }
            Ok((total_reqs, map, sess_out, mod_map))
        })
        .unwrap_or_else(|_| (0, HashMap::new(), Vec::new(), HashMap::new()));

    let mut model_rows: Vec<Value> = model_counts
        .into_iter()
        .map(|(m_id, cnt)| {
            let found = visible_models.iter().find(|m| m["id"].as_str() == Some(m_id.as_str()));
            let svc_id = found.and_then(|m| m["serviceId"].as_str()).unwrap_or("");
            let base_url = services
                .iter()
                .find(|s| s["serviceId"].as_str() == Some(svc_id))
                .and_then(|s| s["baseUrl"].as_str())
                .unwrap_or("");
            let is_local = base_url.contains("127.0.0.1") || base_url.contains("localhost") || svc_id == "local";
            let label = found
                .and_then(|m| m["name"].as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(if m_id.is_empty() { "当前默认模型" } else { m_id.as_str() });
            json!({
                "id": m_id,
                "profileId": m_id,
                "name": label,
                "local": is_local,
                "cost": 0.0,
                "requests": cnt,
                "unknownRequests": cnt,
                "inputTokens": 0,
                "cachedInputTokens": 0,
                "outputTokens": 0,
            })
        })
        .collect();
    model_rows.sort_by(|a, b| {
        b["requests"]
            .as_i64()
            .unwrap_or(0)
            .cmp(&a["requests"].as_i64().unwrap_or(0))
    });

    let limit = get_kv(&state, &owner, "settings_usage")
        .and_then(|v| v.get("monthlyLimit").cloned())
        .filter(|v| v.is_number());

    let days: Vec<Value> = (1..=num_days)
        .map(|d| {
            let day_key = format!("{month}-{d:02}");
            let day_reqs = day_counts.get(&day_key).copied().unwrap_or(0);
            json!({
                "day": day_key,
                "cost": 0.0,
                "requests": day_reqs,
                "unknownRequests": day_reqs,
                "inputTokens": 0,
                "outputTokens": 0
            })
        })
        .collect();

    let (total_in_tok, total_out_tok): (i64, i64) = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT data_json FROM session_events
                 WHERE owner_id = ?1 AND event_type = 'assistant.message' AND created_at LIKE ?2",
            )?;
            let mut tin = 0i64;
            let mut tout = 0i64;
            let rows = stmt.query_map(params![owner, format!("{month}%")], |r| r.get::<_, String>(0))?;
            for raw in rows.flatten() {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    tin += v.get("promptTokens").and_then(Value::as_i64).unwrap_or(0);
                    tout += v.get("completionTokens").and_then(Value::as_i64).unwrap_or(0);
                }
            }
            Ok((tin, tout))
        })
        .unwrap_or((0, 0));

    Json(json!({
        "month": month,
        "timeZone": tz,
        "total": {
            "cost": 0.0,
            "requests": reqs,
            "inputTokens": total_in_tok,
            "outputTokens": total_out_tok,
            "cachedInputTokens": 0,
            "unknownRequests": reqs,
            "unpricedRequests": reqs
        },
        "budget": {
            "effectiveLimit": limit,
            "state": "ok"
        },
        "categories": [],
        "days": days,
        "sessions": session_rows,
        "models": model_rows,
        "tokens": total_in_tok + total_out_tok,
        "costCny": 0.0,
        "limitCny": limit
    }))
}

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
                let detail = humanize_tool_preview(tool, detail_raw);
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
                } else if tool.starts_with("desktop") || matches!(tool, "open_app" | "request_user_takeover") {
                    "desktop"
                } else if tool.starts_with("browser") {
                    "browser"
                } else if matches!(
                    tool,
                    "read_file" | "read_image" | "list_files" | "glob_files" | "search_files"
                        | "read_conversation" | "memory_search" | "health_query" | "load_skill"
                        | "mcp_list_servers" | "todo_write"
                ) {
                    "read"
                } else if matches!(tool, "write_file" | "edit_file" | "memory_remember" | "memory_forget") {
                    "write"
                } else if matches!(tool, "web_search" | "web_fetch" | "phone" | "mcp_call") || tool.starts_with("mcp__") {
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
    if clean.is_empty() { None } else { Some(clean) }
}

fn humanize_tool_preview(tool: &str, raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("WINDOW: \"") {
        if let Some(end_q) = rest.find('"') {
            let title: String = rest[..end_q].chars().take(48).collect();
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
            if let Some(title) = v.pointer("/window/title").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                let nodes = v.get("nodes").and_then(Value::as_array).map(|a| a.len()).unwrap_or(0);
                let short: String = title.chars().take(48).collect();
                return if nodes > 0 {
                    format!("窗口「{short}」({nodes} 个元素)")
                } else {
                    format!("窗口「{short}」")
                };
            }
            if let Some(url) = v.get("url").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                return url.chars().take(68).collect();
            }
            for key in ["message", "summary", "title", "path", "error", "status"] {
                if let Some(s) = v.get(key).and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                    return s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(68).collect();
                }
            }
        }
        // Fallback for truncated JSON previews (e.g. desktop_observe > 220 chars)
        for key in ["title", "url", "path", "summary", "message", "error", "app"] {
            if let Some(val) = extract_json_string_field(trimmed, key) {
                let short: String = val.chars().take(52).collect();
                return if key == "title" { format!("窗口「{short}」") } else { short };
            }
        }
        if tool == "desktop_observe" {
            return "识别当前窗口控件与文字".to_string();
        }
    }
    trimmed
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(68)
        .collect()
}
