use crate::{AppState, QueuedSessionTurn};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Arc;
use super::helpers::*;
use super::chats_helpers::*;
use super::commands::command_row_to_json;
use super::turn_start::*;

pub(super) async fn task_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let found = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at
                 FROM commands WHERE owner_id = ?1 AND command_id = ?2",
                params![owner, id],
                command_row_to_json,
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    if let Some(cmd) = found {
        let sid = cmd["sessionId"].as_str().unwrap_or("");
        let txt = cmd["text"].as_str().unwrap_or("");
        let real_state = cmd["state"].as_str().unwrap_or("completed");
        return Json(json!({
            "taskId": id,
            "sessionId": sid,
            "state": real_state,
            "sourceText": txt,
            "source": cmd,
            "supplements": [],
            "resumes": [],
            "artifacts": [],
            "sources": [],
            "task": { "taskId": id, "sessionId": sid, "state": real_state }
        }));
    }
    Json(json!({
        "taskId": id,
        "state": "completed",
        "artifacts": [],
        "sources": [],
        "task": { "taskId": id, "state": "completed" }
    }))
}

pub(super) fn cancel_pending_approvals(state: &AppState, owner: &str, session_filter: Option<&str>) {
    let now = Utc::now().to_rfc3339();
    let mut cancelled_events = Vec::new();
    {
        let mut g = match state.pending_approvals.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        for entry in g.values_mut() {
            let matches_session = session_filter
                .map(|sf| entry.record.session_id == sf || entry.record.chat_id == sf)
                .unwrap_or(true);
            if matches_session && entry.record.status == "pending" {
                if let Some(tx) = entry.responder.take() {
                    let _ = tx.send(false);
                }
                entry.record.status = "unavailable".to_string();
                entry.record.outcome = Some("cancelled".to_string());
                entry.record.resolved_at = Some(now.clone());
                cancelled_events.push((
                    entry.record.approval_id.clone(),
                    entry.record.session_id.clone(),
                    entry.record.chat_id.clone(),
                    entry.record.turn,
                    entry.record.call_id.clone(),
                ));
            }
        }
    }
    for (aid, sid, cid, turn, call_id) in cancelled_events {
        append_session_event(
            state,
            owner,
            &sid,
            &cid,
            "approval.resolved",
            json!({
                "approvalId": aid,
                "sessionId": sid,
                "turn": turn,
                "callId": call_id,
                "outcome": "cancelled",
                "resolvedAt": now,
            }),
        );
    }
}

pub(super) async fn task_stop(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    cancel_pending_approvals(&state, &owner, None);
    let cancelled = state.agent.cancel_active_run();
    Json(json!({ "ok": true, "cancelled": cancelled }))
}

pub(super) async fn task_cancel(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut removed_item: Option<QueuedSessionTurn> = None;
    {
        let mut q_guard = match state.queued_turns.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        for list in q_guard.values_mut() {
            if let Some(pos) = list.iter().position(|q| {
                q.command_id == id || q.receipt_id == id || q.request_id == id
            }) {
                removed_item = Some(list.remove(pos));
                break;
            }
        }
    }
    if let Some(q) = removed_item {
        append_session_event(
            &state,
            &owner,
            &q.session_id,
            &q.chat_id,
            "task.ended",
            json!({
                "taskId": q.command_id,
                "commandId": q.command_id,
                "receiptId": q.receipt_id,
                "requestId": q.request_id,
                "reason": "cancelled",
            }),
        );
        return Json(json!({ "ok": true, "cancelled": true, "text": q.text }));
    }
    cancel_pending_approvals(&state, &owner, None);
    let cancelled = state.agent.cancel_active_run();
    Json(json!({ "ok": true, "cancelled": cancelled }))
}

pub(super) async fn session_approvals_list(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Json<Value> {
    let approvals: Vec<Value> = {
        let g = match state.pending_approvals.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.values()
            .filter(|a| a.record.session_id == id || a.record.chat_id == id)
            .map(|a| a.record.to_json())
            .collect()
    };
    Json(json!({ "approvals": approvals, "nextBefore": null, "hasMore": false }))
}

pub(super) async fn session_approval_decide(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((_id, approval_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let request_id = body
        .get("requestId")
        .and_then(Value::as_str)
        .unwrap_or("req-approval")
        .to_string();
    let outcome_raw = body
        .get("outcome")
        .or_else(|| body.get("decision"))
        .and_then(Value::as_str)
        .unwrap_or("rejected");
    let allow = matches!(outcome_raw, "allowed-once" | "allow" | "approved" | "always");
    let canonical_outcome = if allow { "allowed-once" } else { "rejected" };
    let now = Utc::now().to_rfc3339();

    let (answered_json, resolved_info) = {
        let mut g = match state.pending_approvals.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let Some(entry) = g.get_mut(&approval_id) else {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": { "code": "NOT_FOUND" } })),
            )
                .into_response();
        };
        if let Some(tx) = entry.responder.take() {
            let _ = tx.send(allow);
        }
        entry.record.decision_outcome = Some(canonical_outcome.to_string());
        entry.record.decision_request_id = Some(request_id.clone());
        entry.record.answered_at = Some(now.clone());
        entry.record.status = "answered".to_string();
        let answered_snapshot = entry.record.to_json();

        // Advance authoritative stored state to resolved for subsequent refreshes
        entry.record.status = "resolved".to_string();
        entry.record.outcome = Some(canonical_outcome.to_string());
        entry.record.resolved_at = Some(now.clone());
        let info = (
            entry.record.session_id.clone(),
            entry.record.chat_id.clone(),
            entry.record.turn,
            entry.record.call_id.clone(),
        );
        (answered_snapshot, info)
    };

    append_session_event(
        &state,
        &owner,
        &resolved_info.0,
        &resolved_info.1,
        "approval.resolved",
        json!({
            "approvalId": approval_id,
            "sessionId": resolved_info.0,
            "turn": resolved_info.2,
            "callId": resolved_info.3,
            "outcome": canonical_outcome,
            "resolvedAt": now,
        }),
    );

    Json(json!({
        "ok": true,
        "requestId": request_id,
        "approval": answered_json,
    }))
    .into_response()
}

pub(super) async fn empty_suggestions() -> Json<Value> {
    Json(json!({ "suggestions": [] }))
}

pub(super) async fn empty_questions() -> Json<Value> {
    Json(json!({ "questions": [], "nextBefore": null, "hasMore": false }))
}

pub(super) async fn session_tasks_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut tasks: Vec<Value> = Vec::new();
    {
        let q_guard = match state.queued_turns.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        if let Some(list) = q_guard.get(&id) {
            for q in list {
                tasks.push(json!({
                    "taskId": q.command_id,
                    "commandId": q.command_id,
                    "receiptId": q.receipt_id,
                    "requestId": q.request_id,
                    "sessionId": q.session_id,
                    "state": "queued",
                    "text": q.text,
                }));
            }
        }
    }
    let db_cmds = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at
                 FROM commands WHERE owner_id = ?1 AND session_id = ?2 AND state IN ('running', 'queued') ORDER BY created_at DESC LIMIT 20",
            )?;
            let rows = stmt.query_map(params![owner, id], command_row_to_json)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default();
    for cmd in db_cmds {
        let cid = cmd["commandId"].as_str().unwrap_or("").to_string();
        if !cid.is_empty() && !tasks.iter().any(|t| t["taskId"].as_str() == Some(cid.as_str())) {
            tasks.push(json!({
                "taskId": cid,
                "commandId": cmd["commandId"],
                "requestId": cmd["requestId"],
                "sessionId": cmd["sessionId"],
                "state": cmd["state"],
                "text": cmd["text"],
            }));
        }
    }
    Json(json!({ "tasks": tasks, "nextBefore": null, "hasMore": false }))
}

pub(super) async fn slash_commands_list() -> Json<Value> {
    Json(json!({
        "commands": [
            { "name": "memory", "description": "查看或搜索当前长期记忆" },
            { "name": "status", "description": "查看 Rust 本地宿主与控机状态" },
            { "name": "clean", "description": "立即运行一次记忆智能整理" }
        ]
    }))
}

pub(super) async fn slash_commands_exec(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let line = body.get("line").and_then(|v| v.as_str()).unwrap_or("").trim();
    let stripped = line.strip_prefix('/').unwrap_or(line).trim();
    let (cmd_name, arg) = match stripped.split_once(char::is_whitespace) {
        Some((c, rest)) => (c.to_lowercase(), rest.trim()),
        None => (stripped.to_lowercase(), ""),
    };
    let output = match cmd_name.as_str() {
        "status" => {
            let mem_count = state
                .memory
                .list_durable_items(&owner, 5000, Utc::now().timestamp_millis())
                .map(|v| v.len())
                .unwrap_or(0);
            let uptime_s = state.started_at.elapsed().as_secs();
            format!(
                "M-Weft 纯 Rust 宿主运行正常（v{}，PID {}，已运行 {} 秒，长期记忆 {} 条）",
                env!("CARGO_PKG_VERSION"),
                std::process::id(),
                uptime_s,
                mem_count
            )
        }
        "memory" => match state.memory.search_memories(&owner, arg, 8) {
            Ok(items) if !items.is_empty() => {
                let mut lines = vec![format!("找到 {} 条相关长期记忆：", items.len())];
                for it in items {
                    lines.push(format!("- [{}] {}", it.topic, it.text));
                }
                lines.join("\n")
            }
            Ok(_) => "未匹配到相关长期记忆。".to_string(),
            Err(e) => format!("记忆查询失败：{e}"),
        },
        "clean" => match state.memory.run_consolidation_now(&owner, true) {
            Ok(res) => format!("已完成记忆智能整理：{}", res.report.summary),
            Err(e) => format!("记忆整理失败：{e}"),
        },
        _ => format!("未知斜杠指令：{line}（支持 /status、/memory [关键词]、/clean）"),
    };
    Json(json!({ "ok": true, "output": output }))
}

pub(super) async fn session_question_answer(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((session_id, question_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let chat_id = resolve_chat_id_for_session(&state, &owner, &session_id);
    set_kv(
        &state,
        &owner,
        &format!("question_answer:{session_id}:{question_id}"),
        &body,
    );
    append_session_event(
        &state,
        &owner,
        &session_id,
        &chat_id,
        "question.answered",
        json!({
            "questionId": question_id,
            "answer": body.get("answer").cloned().unwrap_or(body.clone()),
        }),
    );
    Json(json!({
        "ok": true,
        "sessionId": session_id,
        "questionId": question_id
    }))
}

