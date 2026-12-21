//! Live state and control endpoints powering M-Weft's top floating capsule HUD
//! (SkyDive-style Dynamic Island for desktop/browser supervision, approvals, and voice/text steer).

use super::helpers::owner_id_of;
use crate::AppState;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use rusqlite::params;
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) async fn capsule_state_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(build_capsule_state_snapshot(&state, &owner))
}

pub(super) async fn capsule_control_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let handler_opt = state
        .desktop_action_handler
        .lock()
        .ok()
        .and_then(|g| g.clone());
    let Some(handler) = handler_opt else {
        return (
            StatusCode::OK,
            Json(json!({ "ok": true, "headless": true, "visible": false })),
        )
            .into_response();
    };
    match tokio::task::spawn_blocking(move || handler("capsule_control", &body)).await {
        Ok(Ok(val)) => Json(json!({ "ok": true, "result": val })).into_response(),
        Ok(Err(err)) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": err })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

pub(crate) fn build_capsule_state_snapshot(state: &AppState, owner: &str) -> Value {
    // 1. Check any pending approval across sessions first (highest urgency).
    let pending_approval = state.pending_approvals.lock().ok().and_then(|g| {
        g.values()
            .find(|e| e.record.status == "pending")
            .map(|e| {
                json!({
                    "approvalId": e.record.approval_id,
                    "sessionId": e.record.session_id,
                    "chatId": e.record.chat_id,
                    "toolName": e.record.tool_name,
                    "reason": e.record.reason,
                    "createdAt": e.record.created_at,
                })
            })
    });

    // 2. Pick active running session (or pending approval session, or most recently updated session).
    let preferred_sid = pending_approval
        .as_ref()
        .and_then(|a| a.get("sessionId").and_then(Value::as_str))
        .map(str::to_string);

    let session_row: Option<(String, String, String, bool, String)> = state
        .db
        .with_conn(|conn| {
            if let Some(ref sid) = preferred_sid {
                let mut st = conn.prepare(
                    "SELECT session_id, chat_id, title, running, updated_at
                     FROM sessions WHERE owner_id = ?1 AND session_id = ?2 LIMIT 1",
                )?;
                if let Ok(row) = st.query_row(params![owner, sid], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)? != 0,
                        r.get::<_, String>(4)?,
                    ))
                }) {
                    return Ok(Some(row));
                }
            }
            let mut st = conn.prepare(
                "SELECT session_id, chat_id, title, running, updated_at
                 FROM sessions
                 WHERE owner_id = ?1 AND archived = 0
                 ORDER BY running DESC, updated_at DESC
                 LIMIT 1",
            )?;
            match st.query_row(params![owner], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)? != 0,
                    r.get::<_, String>(4)?,
                ))
            }) {
                Ok(row) => Ok(Some(row)),
                Err(_) => Ok(None),
            }
        })
        .ok()
        .flatten();

    let Some((session_id, chat_id, session_title, running, updated_at)) = session_row else {
        return json!({
            "active": false,
            "phase": "idle",
            "isDesktopOrBrowser": false,
            "sessionId": null,
            "chatId": null,
            "sessionTitle": "M-Weft",
            "activeTool": null,
            "statusText": "M-Weft 待命中",
            "detailText": "随时语音或文字交办任务",
            "latestUserMessage": "",
            "latestReply": "",
            "pendingApproval": pending_approval,
            "updatedAt": Utc::now().to_rfc3339(),
        });
    };

    // 3. Inspect live streaming event if currently running.
    let live_ev = state
        .live_streams
        .lock()
        .ok()
        .and_then(|g| g.get(&session_id).or_else(|| g.get(&chat_id)).cloned());

    // 4. Inspect newest step & assistant message from session_events.
    let recent_events: Vec<(String, Value)> = state
        .db
        .with_conn(|conn| {
            let mut st = conn.prepare(
                "SELECT event_type, data_json
                 FROM session_events
                 WHERE owner_id = ?1 AND session_id = ?2
                   AND event_type IN ('step.started', 'step.completed', 'assistant.message', 'user.message')
                 ORDER BY seq DESC LIMIT 16",
            )?;
            let rows = st.query_map(params![owner, session_id], |r| {
                let et: String = r.get(0)?;
                let raw: String = r.get(1)?;
                let v: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
                Ok((et, v))
            })?;
            let mut out = Vec::new();
            for item in rows {
                out.push(item?);
            }
            Ok(out)
        })
        .unwrap_or_default();

    let mut running_tool: Option<(String, String)> = None;
    let mut latest_reply = String::new();
    let mut latest_user_message = String::new();
    let mut latest_step_detail = String::new();
    let mut completed_step_ids = std::collections::HashSet::<String>::new();
    let mut in_latest_turn = true;

    if let Some(ref lv) = live_ev {
        let t = lv["data"]["text"].as_str().unwrap_or("").trim();
        if !t.is_empty() {
            latest_reply = take_tail_chars(t, 1200);
        }
    }

    for (et, data) in &recent_events {
        if et == "user.message" {
            if latest_user_message.is_empty() {
                let ut = data["text"].as_str().unwrap_or("").trim();
                if !ut.is_empty() {
                    latest_user_message = take_tail_chars(ut, 160);
                }
            }
            // Stop scanning steps across earlier turns so old browser/tool steps never leak into a new turn!
            in_latest_turn = false;
            continue;
        }
        if in_latest_turn && et == "step.completed" {
            if let Some(sid) = data["stepId"].as_str().or_else(|| data["callId"].as_str()) {
                completed_step_ids.insert(sid.to_string());
            }
            if latest_step_detail.is_empty() {
                let tool = data["toolName"].as_str().unwrap_or("");
                if !tool.is_empty() && tool != "__thinking" {
                    let hint = extract_step_hint(tool, &data["arguments"]);
                    let label = humanize_completed_tool_action(tool);
                    latest_step_detail = if hint.is_empty() {
                        label.to_string()
                    } else {
                        format!("{label} · {hint}")
                    };
                }
            }
        }
        if in_latest_turn && et == "step.started" && running && running_tool.is_none() {
            let sid = data["stepId"].as_str().or_else(|| data["callId"].as_str()).unwrap_or("");
            if !sid.is_empty() && completed_step_ids.contains(sid) {
                continue;
            }
            let tool = data["toolName"].as_str().unwrap_or("").to_string();
            let args_hint = extract_step_hint(&tool, &data["arguments"]);
            if !tool.is_empty() && tool != "__thinking" {
                running_tool = Some((tool, args_hint));
            }
        }
        if et == "assistant.message" && latest_reply.is_empty() {
            let t = data["text"].as_str().unwrap_or("").trim();
            if !t.is_empty() {
                latest_reply = take_tail_chars(t, 1200);
            }
        }
    }

    let thinking_active = live_ev
        .as_ref()
        .and_then(|v| v["data"]["thinkingActive"].as_bool())
        .unwrap_or(false);
    let live_thinking_tail = live_ev
        .as_ref()
        .and_then(|v| v["data"]["thinking"].as_str())
        .map(|s| take_tail_chars(s.trim(), 120))
        .unwrap_or_default();
    let live_tool_line = live_ev
        .as_ref()
        .and_then(|v| v["data"]["activeToolLiveLine"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| take_tail_chars(s, 110))
        .unwrap_or_default();

    let active_tool_name = running_tool.as_ref().map(|(t, _)| t.as_str());
    let is_desktop_tool = active_tool_name
        .map(|t| t.starts_with("desktop_") || t == "open_app")
        .unwrap_or(false);
    let is_browser_tool = active_tool_name == Some("browser");

    let (phase, status_text, detail_text) = if let Some(ref appr) = pending_approval {
        let reason = appr["reason"].as_str().unwrap_or("需要你的确认");
        ("approval", "等待你的确认".to_string(), reason.to_string())
    } else if running {
        if let Some((ref tool, ref hint)) = running_tool {
            let label = humanize_tool_action(tool);
            let p = if is_desktop_tool {
                "desktop"
            } else if is_browser_tool {
                "browser"
            } else {
                "tool"
            };
            let detail = if !live_tool_line.is_empty() {
                format!("↳ {live_tool_line}")
            } else if hint.is_empty() {
                format!("正在执行 {tool}")
            } else {
                hint.clone()
            };
            (p, label.to_string(), detail)
        } else if thinking_active {
            (
                "thinking",
                "正在深入思考…".to_string(),
                if live_thinking_tail.is_empty() {
                    "正在推理下一步操作…".to_string()
                } else {
                    live_thinking_tail
                },
            )
        } else if !latest_reply.is_empty() {
            ("replying", "正在回复…".to_string(), latest_step_detail.clone())
        } else {
            ("thinking", "正在处理任务…".to_string(), latest_step_detail.clone())
        }
    } else {
        (
            "idle",
            if latest_reply.is_empty() {
                "M-Weft 待命中".to_string()
            } else {
                "已完成本轮任务".to_string()
            },
            if !latest_step_detail.is_empty() {
                latest_step_detail
            } else {
                "点击展开可继续语音或文字交办".to_string()
            },
        )
    };

    json!({
        "active": running || pending_approval.is_some(),
        "running": running,
        "phase": phase,
        "isDesktopOrBrowser": is_desktop_tool || is_browser_tool,
        "sessionId": session_id,
        "chatId": chat_id,
        "sessionTitle": if session_title.trim().is_empty() { "新对话" } else { session_title.as_str() },
        "activeTool": active_tool_name,
        "statusText": status_text,
        "detailText": detail_text,
        "latestUserMessage": latest_user_message,
        "latestReply": latest_reply,
        "pendingApproval": pending_approval,
        "updatedAt": updated_at,
    })
}

fn humanize_tool_action(tool: &str) -> &'static str {
    match tool {
        "browser" => "正在操控浏览器",
        "open_app" => "正在打开桌面应用",
        "desktop_observe" | "desktop_capture" | "desktop_list_windows" => "正在观察桌面界面",
        "desktop_focus_window" => "正在切换桌面窗口",
        "desktop_click" => "正在点击桌面控件",
        "desktop_type" | "desktop_hotkey" => "正在桌面输入内容",
        "desktop_scroll" => "正在滚动桌面页面",
        "run_command" | "pty_terminal" => "正在运行本地命令",
        "read_file" | "list_files" | "glob_files" | "search_files" => "正在查阅工作区文件",
        "write_file" | "edit_file" => "正在修改文件",
        "web_search" | "web_fetch" => "正在检索网页资料",
        "phone" => "正在协同控制手机",
        "memory_search" | "memory_remember" | "memory_forget" => "正在检索与更新记忆",
        _ => "正在调用工具",
    }
}

fn humanize_completed_tool_action(tool: &str) -> &'static str {
    match tool {
        "browser" => "已访问网页",
        "open_app" => "已打开桌面应用",
        "desktop_observe" | "desktop_capture" | "desktop_list_windows" => "已观察桌面界面",
        "desktop_focus_window" => "已切换桌面窗口",
        "desktop_click" => "已点击桌面控件",
        "desktop_type" | "desktop_hotkey" => "已在桌面输入",
        "desktop_scroll" => "已滚动桌面页面",
        "run_command" | "pty_terminal" => "已执行本地命令",
        "read_file" | "list_files" | "glob_files" | "search_files" => "已查阅工作区文件",
        "write_file" | "edit_file" => "已更新文件",
        "web_search" | "web_fetch" => "已检索网页资料",
        "phone" => "已完成手机协同",
        "memory_search" | "memory_remember" | "memory_forget" => "已更新记忆",
        _ => "已完成工具操作",
    }
}

fn extract_step_hint(tool: &str, args: &Value) -> String {
    let raw = match tool {
        "browser" => args
            .get("url")
            .or_else(|| args.get("text"))
            .or_else(|| args.get("action"))
            .and_then(Value::as_str),
        "open_app" => args.get("app").and_then(Value::as_str),
        "desktop_focus_window" => args.get("titleHint").and_then(Value::as_str),
        "desktop_observe" => args.get("app").and_then(Value::as_str),
        "desktop_type" => args.get("text").and_then(Value::as_str),
        "run_command" => args.get("command").and_then(Value::as_str),
        "write_file" | "edit_file" | "read_file" => args.get("path").and_then(Value::as_str),
        "web_search" => args
            .get("queries")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_str),
        "web_fetch" => args.get("url").and_then(Value::as_str),
        _ => None,
    };
    raw.unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(54)
        .collect()
}

fn take_tail_chars(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        return s.to_string();
    }
    let skip = count - max_chars;
    let tail: String = s.chars().skip(skip).collect();
    format!("…{tail}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{start_host, HostConfig};

    #[tokio::test]
    async fn capsule_state_snapshot_returns_valid_idle_shape() {
        let dir = std::env::temp_dir().join(format!(
            "mweft-capsule-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let host = start_host(HostConfig {
            bind_addr: "127.0.0.1:0".into(),
            data_dir: dir.clone(),
            ..Default::default()
        })
        .await
        .expect("start host");
        let snap = build_capsule_state_snapshot(&host.state, &host.state.default_owner_id);
        assert_eq!(snap["active"], json!(false));
        assert_eq!(snap["phase"], json!("idle"));
        assert!(snap["statusText"].as_str().unwrap_or("").contains("M-Weft"));
        let typed: weft_core::contracts::CapsuleStateSnapshot =
            serde_json::from_value(snap).expect("capsule snapshot must conform to Rust->TS contract");
        assert_eq!(typed.phase, weft_core::contracts::CapsulePhase::Idle);
        host.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
