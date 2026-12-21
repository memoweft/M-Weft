use super::{memory_err_response, owner_from_headers};
use crate::AppState;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use weft_memory::{PatchMemoryInput, RecordEpisodeInput};

pub(super) async fn memory_patch_item(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((kind, id)): Path<(String, String)>,
    Json(patch): Json<PatchMemoryInput>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.patch_item(&owner, &kind, &id, patch) {
        Ok(item) => Json(json!({ "ownerId": owner, "worldRevision": 1, "item": item })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_delete_item(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((kind, id)): Path<(String, String)>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.delete_item(&owner, &kind, &id) {
        Ok(deleted) => Json(json!({ "ownerId": owner, "worldRevision": 1, "deleted": deleted })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_activate_item(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((kind, id)): Path<(String, String)>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.activate_item(&owner, &kind, &id) {
        Ok(item) => Json(json!({ "ownerId": owner, "item": item })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

#[derive(Deserialize)]
pub(super) struct RestoreBody {
    version: u32,
}

pub(super) async fn memory_restore_revision(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<RestoreBody>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.restore_revision(&owner, &id, body.version) {
        Ok(item) => Json(json!({ "ownerId": owner, "item": item })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_history(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    let query = q.get("query").map(String::as_str).unwrap_or("");
    let limit = q
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(20)
        .clamp(1, 100);
    match state.memory.search_history(&owner, query, limit) {
        Ok(hits) => Json(json!({ "ownerId": owner, "hits": hits, "total": hits.len() })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_record_episode(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<RecordEpisodeInput>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.record_episode(&owner, input) {
        Ok(ep) => Json(json!({ "ownerId": owner, "episode": ep })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_get_portrait(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.generate_portrait(&owner, false) {
        Ok(portrait) => Json(json!({ "ownerId": owner, "portrait": portrait })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_post_portrait(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    if let Some(arr) = body.get("bullets").and_then(Value::as_array) {
        let bullets: Vec<String> = arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect();
        match state.memory.save_portrait(&owner, &bullets, true, None) {
            Ok(portrait) => Json(json!({ "ownerId": owner, "portrait": portrait })).into_response(),
            Err(e) => memory_err_response(e),
        }
    } else {
        match state.memory.generate_portrait(&owner, true) {
            Ok(portrait) => Json(json!({ "ownerId": owner, "portrait": portrait })).into_response(),
            Err(e) => memory_err_response(e),
        }
    }
}

pub(super) async fn memory_get_consolidation(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.get_consolidation_state(&owner) {
        Ok(consolidation) => Json(json!({ "ownerId": owner, "consolidation": consolidation })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_patch_consolidation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(patch): Json<Value>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.update_consolidation_config(&owner, patch) {
        Ok(consolidation) => Json(json!({ "ownerId": owner, "consolidation": consolidation })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_run_consolidation(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.run_consolidation_now(&owner, true) {
        Ok(res) => {
            let mut v = serde_json::to_value(res).unwrap_or_else(|_| json!({}));
            if let Some(obj) = v.as_object_mut() {
                obj.insert("ownerId".to_string(), json!(owner));
            }
            Json(v).into_response()
        }
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_get_cleanup_queue(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.list_cleanup_queue(&owner) {
        Ok(q) => {
            let mut v = serde_json::to_value(q).unwrap_or_else(|_| json!({}));
            if let Some(obj) = v.as_object_mut() {
                obj.insert("ownerId".to_string(), json!(owner));
            }
            Json(v).into_response()
        }
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_post_cleanup_queue(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    let action = body.get("action").and_then(Value::as_str).unwrap_or("");
    let res = match action {
        "approve" => state.memory.approve_cleanup_queue(&owner),
        "clear_completed" => state.memory.clear_completed_cleanup_queue(&owner),
        "remove" => {
            let ids: Vec<String> = body
                .get("ids")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default();
            state.memory.remove_cleanup_items(&owner, &ids)
        }
        "enqueue" => {
            let targets: Vec<(String, String, String, String)> = body
                .get("items")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|row| {
                            Some((
                                row.get("kind")?.as_str()?.to_string(),
                                row.get("id")?.as_str()?.to_string(),
                                row.get("textPreview").and_then(Value::as_str).unwrap_or("").to_string(),
                                row.get("reason").and_then(Value::as_str).unwrap_or("批量清理").to_string(),
                            ))
                        })
                        .collect()
                })
                .unwrap_or_default();
            state.memory.enqueue_cleanup(&owner, targets, false)
        }
        _ => state.memory.list_cleanup_queue(&owner),
    };
    match res {
        Ok(q) => {
            let mut v = serde_json::to_value(q).unwrap_or_else(|_| json!({}));
            if let Some(obj) = v.as_object_mut() {
                obj.insert("ownerId".to_string(), json!(owner));
            }
            Json(v).into_response()
        }
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_smart_clean(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.smart_clean_scan(&owner) {
        Ok(candidates) => Json(json!({ "ownerId": owner, "candidates": candidates })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

pub(super) async fn memory_export(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    let date_tag = Utc::now().format("%Y-%m-%d").to_string();
    if q.get("format").map(String::as_str) == Some("json") {
        match state.memory.build_sphere(&owner, 5000, true) {
            Ok(sphere) => {
                let content = serde_json::to_string_pretty(&sphere).unwrap_or_else(|_| "{}".to_string());
                Json(json!({
                    "ownerId": owner,
                    "format": "json",
                    "filename": format!("mweft-memories-{date_tag}.json"),
                    "contentType": "application/json",
                    "content": content,
                }))
                .into_response()
            }
            Err(e) => memory_err_response(e),
        }
    } else {
        match state.memory.export_markdown(&owner) {
            Ok(md) => Json(json!({
                "ownerId": owner,
                "format": "markdown",
                "filename": format!("mweft-memories-{date_tag}.md"),
                "contentType": "text/markdown",
                "content": md,
            }))
            .into_response(),
            Err(e) => memory_err_response(e),
        }
    }
}
