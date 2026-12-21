use super::memory_extra::{memory_delete_item, memory_patch_item};
use super::{memory_err_response, owner_from_headers};
use crate::AppState;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use weft_memory::{AddManualInput, MemoryError, PatchMemoryInput};

pub(super) async fn memory_status(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_from_headers(&state, &headers);
    let formed_count: usize = state
        .memory
        .list_durable_items(&owner, 5000, Utc::now().timestamp_millis())
        .map(|items| items.len())
        .unwrap_or(0);
    Json(json!({
        "ownerId": owner,
        "state": "ready",
        "worldRevision": 1,
        "formedMemoryCount": formed_count,
        "engine": "weft-memory-rust-sqlite-fts5",
        "capabilities": {
            "list": true,
            "search": true,
            "manual": true,
            "correct": true,
            "mute": true,
            "deleteWorldItem": true,
            "consolidation": true,
            "cleanupQueue": true,
            "export": true
        },
        "diagnostics": [],
        "pendingBoundaryCount": 0,
        "pendingFormationCount": 0,
        "failedFormationCount": 0,
        "blockedBoundaryCount": 0,
        "pendingCleanup": []
    }))
}

pub(super) async fn memory_sphere(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    let limit = q
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(2500)
        .clamp(1, 5000);
    let include_episodes = q.get("includeEpisodes").map(|s| s != "false").unwrap_or(true);
    match state.memory.build_sphere(&owner, limit, include_episodes) {
        Ok(sphere) => {
            let mut v = serde_json::to_value(sphere).unwrap_or_else(|_| json!({}));
            if let Some(obj) = v.as_object_mut() {
                obj.insert("ownerId".to_string(), json!(owner));
            }
            Json(v).into_response()
        }
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_items_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    let limit = q
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(100)
        .clamp(1, 500);
    let after = q.get("after").and_then(|s| s.parse::<usize>().ok()).unwrap_or(0);
    let kind = q.get("kind").map(String::as_str).unwrap_or("all");
    let query = q.get("q").or_else(|| q.get("query")).map(String::as_str).unwrap_or("");
    let fetch_n = after.saturating_add(limit).saturating_add(1).min(5000);
    let raw = if kind == "episode" {
        state.memory.search_history(&owner, query, fetch_n)
    } else {
        state.memory.search_memories(&owner, query, fetch_n)
    };
    match raw {
        Ok(all_items) => {
            let filtered: Vec<_> = all_items
                .into_iter()
                .filter(|it| kind == "all" || kind.is_empty() || it.kind == kind)
                .collect();
            let total = filtered.len();
            let end = after.saturating_add(limit).min(total);
            let page_items = if after < total { filtered[after..end].to_vec() } else { Vec::new() };
            let has_more = end < total;
            let next_cursor = if has_more { Some(end.to_string()) } else { None };
            Json(json!({
                "ownerId": owner,
                "items": page_items,
                "worldRevision": 1,
                "searchScope": "account_snapshot",
                "hasMore": has_more,
                "nextCursor": next_cursor
            }))
            .into_response()
        }
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_add_manual(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<AddManualInput>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.add_manual(&owner, input) {
        Ok(item) => (StatusCode::CREATED, Json(json!({ "ownerId": owner, "item": item }))).into_response(),
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_get_item(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((kind, id)): Path<(String, String)>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    let now_ms = Utc::now().timestamp_millis();
    let list = if kind == "episode" {
        state.memory.list_episodes(&owner, 1000)
    } else {
        state.memory.list_durable_items(&owner, 5000, now_ms)
    };
    match list {
        Ok(items) => match items.into_iter().find(|it| it.id == id) {
            Some(item) => Json(json!({
                "ownerId": owner,
                "worldRevision": 1,
                "item": item,
                "availableActions": {
                    "correct": { "available": true },
                    "mute": { "available": true },
                    "unmute": { "available": true },
                    "delete": { "available": true }
                }
            }))
            .into_response(),
            None => memory_err_response(MemoryError::NotFound),
        },
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_patch_manual(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(patch): Json<PatchMemoryInput>,
) -> Response {
    memory_patch_item(State(state), headers, Path(("manual".to_string(), id)), Json(patch)).await
}

pub(super) async fn memory_delete_manual(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    memory_delete_item(State(state), headers, Path(("manual".to_string(), id))).await
}

pub(super) async fn memory_item_operation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((kind, id, operation)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    if operation == "correct" {
        let patch = PatchMemoryInput {
            text: body.get("text").and_then(Value::as_str).map(str::to_string),
            tags: None,
            topic: body.get("topic").and_then(Value::as_str).map(str::to_string),
            pinned: None,
            muted: None,
            agent_note: Some("纠正记忆".to_string()),
        };
        return match state.memory.patch_item(&owner, &kind, &id, patch) {
            Ok(item) => Json(json!({ "ownerId": owner, "worldRevision": 1, "item": item, "ok": true })).into_response(),
            Err(e) => memory_err_response(e),
        };
    }
    if operation == "mute" || operation == "unmute" {
        let patch = PatchMemoryInput {
            text: None,
            tags: None,
            topic: None,
            pinned: None,
            muted: Some(operation == "mute"),
            agent_note: None,
        };
        return match state.memory.patch_item(&owner, &kind, &id, patch) {
            Ok(item) => Json(json!({ "ownerId": owner, "worldRevision": 1, "item": item, "ok": true })).into_response(),
            Err(e) => memory_err_response(e),
        };
    }
    Json(json!({ "ownerId": owner, "worldRevision": 1, "ok": true, "operation": operation })).into_response()
}

pub(super) async fn memory_batch_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    let mut deleted_ids = Vec::new();
    if let Some(arr) = body.get("items").and_then(Value::as_array) {
        for entry in arr {
            let kind = entry.get("kind").and_then(Value::as_str).unwrap_or("manual");
            if let Some(id) = entry.get("id").and_then(Value::as_str) {
                if let Ok(true) = state.memory.delete_item(&owner, kind, id) {
                    deleted_ids.push(id.to_string());
                }
            }
        }
    }
    Json(json!({
        "ownerId": owner,
        "ok": true,
        "deletedCount": deleted_ids.len(),
        "deleted": deleted_ids,
    }))
    .into_response()
}

pub(super) async fn memory_backfill_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_from_headers(&state, &headers);
    let eps = state.memory.list_episodes(&owner, 500).map(|v| v.len()).unwrap_or(0);
    Json(json!({
        "ownerId": owner,
        "ready": true,
        "eligibleSessions": eps,
        "estimatedConversations": eps,
    }))
}

pub(super) async fn memory_backfill_post(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let owner = owner_from_headers(&state, &headers);
    let _ = state.memory.run_consolidation_now(&owner, true);
    Json(json!({ "ownerId": owner, "ok": true, "processed": 1 })).into_response()
}

pub(super) async fn memory_diagnostics_recover(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_from_headers(&state, &headers);
    Json(json!({ "ownerId": owner, "ok": true, "recovered": 0 }))
}
