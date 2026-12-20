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
        return Json(json!({
            "taskId": id,
            "sessionId": sid,
            "state": "running",
            "sourceText": txt,
            "source": cmd,
            "supplements": [],
            "resumes": [],
            "artifacts": [],
            "sources": [],
            "task": { "taskId": id, "sessionId": sid, "state": "completed" }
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

pub(super) async fn empty_tasks() -> Json<Value> {
    Json(json!({ "tasks": [], "nextBefore": null, "hasMore": false }))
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

pub(super) async fn slash_commands_exec(Json(body): Json<Value>) -> Json<Value> {
    let line = body.get("line").and_then(|v| v.as_str()).unwrap_or("");
    Json(json!({ "ok": true, "output": format!("已执行斜杠指令：{line}") }))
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

