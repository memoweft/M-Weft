use super::owner_from_headers;
use crate::AppState;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use futures_util::StreamExt;
use rusqlite::params;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;

pub(super) async fn conversations_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let owner = owner_from_headers(&state, &headers);
    let res = state.db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, title, workspace_path, model_id, archived, created_at, updated_at FROM conversations WHERE owner_id = ?1 AND archived = 0 ORDER BY updated_at DESC LIMIT 100",
        )?;
        let rows = stmt.query_map(params![owner], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "title": r.get::<_, String>(1)?,
                "workspacePath": r.get::<_, Option<String>>(2)?,
                "modelId": r.get::<_, Option<String>>(3)?,
                "archived": r.get::<_, i64>(4)? != 0,
                "createdAt": r.get::<_, String>(5)?,
                "updatedAt": r.get::<_, String>(6)?,
            }))
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    });
    match res {
        Ok(items) => Json(json!({ "conversations": items })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateConvBody {
    title: Option<String>,
    workspace_path: Option<String>,
    model_id: Option<String>,
}

pub(super) async fn conversations_create(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<CreateConvBody>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    let id = format!("conv-{}", Uuid::new_v4().simple());
    let title = body.title.unwrap_or_else(|| "新对话".to_string());
    let now = Utc::now().to_rfc3339();
    let res = state.db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO conversations (owner_id, id, title, workspace_path, model_id, archived, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,0,?6,?6)",
            params![owner, id, title, body.workspace_path, body.model_id, now],
        )?;
        Ok(())
    });
    match res {
        Ok(()) => (
            StatusCode::CREATED,
            Json(json!({ "conversation": { "id": id, "title": title, "createdAt": now, "updatedAt": now } })),
        )
            .into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

pub(super) async fn conversation_messages_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(conv_id): Path<String>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    let res = state.db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, role, content, reasoning, created_at FROM messages WHERE owner_id = ?1 AND conversation_id = ?2 ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map(params![owner, conv_id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "role": r.get::<_, String>(1)?,
                "content": r.get::<_, String>(2)?,
                "reasoning": r.get::<_, String>(3)?,
                "createdAt": r.get::<_, String>(4)?,
            }))
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    });
    match res {
        Ok(messages) => Json(json!({ "messages": messages })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

#[derive(Deserialize)]
pub(super) struct AppendMsgBody {
    role: String,
    content: String,
    reasoning: Option<String>,
}

pub(super) async fn conversation_messages_append(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(conv_id): Path<String>,
    Json(body): Json<AppendMsgBody>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    let id = format!("msg-{}", Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();
    let res = state.db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO messages (owner_id, conversation_id, id, role, content, reasoning, tool_calls_json, created_at) VALUES (?1,?2,?3,?4,?5,?6,'[]',?7)",
            params![owner, conv_id, id, body.role, body.content, body.reasoning.unwrap_or_default(), now],
        )?;
        conn.execute(
            "UPDATE conversations SET updated_at = ?3 WHERE owner_id = ?1 AND id = ?2",
            params![owner, conv_id, now],
        )?;
        Ok(())
    });
    match res {
        Ok(()) => (StatusCode::CREATED, Json(json!({ "id": id, "createdAt": now }))).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

pub(super) async fn agent_state(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(serde_json::to_value(state.agent.turn_snapshot()).unwrap_or_else(|_| json!({})))
}

#[derive(Deserialize)]
pub(super) struct TextActionBody {
    text: String,
}

pub(super) async fn agent_steer(State(state): State<Arc<AppState>>, Json(body): Json<TextActionBody>) -> Response {
    match state.agent.steer_active_run(body.text) {
        Ok(()) => Json(json!({ "ok": true, "state": state.agent.turn_snapshot() })).into_response(),
        Err(code) => (StatusCode::CONFLICT, Json(json!({ "error": code }))).into_response(),
    }
}

pub(super) async fn agent_queue(State(state): State<Arc<AppState>>, Json(body): Json<TextActionBody>) -> Response {
    match state.agent.enqueue_turn(body.text) {
        Ok(()) => Json(json!({ "ok": true, "state": state.agent.turn_snapshot() })).into_response(),
        Err(code) => (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))).into_response(),
    }
}

pub(super) async fn agent_cancel(State(state): State<Arc<AppState>>) -> Json<Value> {
    let cancelled = state.agent.cancel_active_run();
    Json(json!({ "ok": true, "cancelled": cancelled, "state": state.agent.turn_snapshot() }))
}

pub(super) async fn agent_events_ws(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_agent_ws(socket, state))
}

async fn handle_agent_ws(mut socket: WebSocket, state: Arc<AppState>) {
    let mut rx = state.agent.subscribe();
    loop {
        tokio::select! {
            Ok(ev) = rx.recv() => {
                if let Ok(text) = serde_json::to_string(&ev) {
                    if socket.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
            }
            msg = socket.next() => {
                if msg.is_none() {
                    break;
                }
            }
        }
    }
}
