mod conversations;
mod memory;
mod memory_extra;
mod pilot;
mod static_ui;

use crate::AppState;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::sync::Arc;
use weft_memory::MemoryError;

pub(crate) fn is_allowed_local_origin(origin: &str) -> bool {
    let lower = origin.trim().to_ascii_lowercase();
    if lower.is_empty()
        || lower == "null"
        || lower.starts_with("file://")
        || lower.starts_with("tauri://")
    {
        return true;
    }
    for prefix in [
        "http://127.0.0.1",
        "https://127.0.0.1",
        "http://localhost",
        "https://localhost",
        "http://[::1]",
        "https://[::1]",
        "http://tauri.localhost",
        "https://tauri.localhost",
    ] {
        if lower == prefix || lower.starts_with(&format!("{prefix}:")) {
            return true;
        }
    }
    false
}

pub(crate) async fn origin_guard_middleware(req: Request, next: Next) -> Response {
    let is_mutating = matches!(
        *req.method(),
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    );
    if is_mutating {
        if let Some(origin) = req.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
            if !is_allowed_local_origin(origin) {
                return (
                    StatusCode::FORBIDDEN,
                    Json(json!({
                        "error": { "code": "FORBIDDEN_ORIGIN", "message": "Cross-origin write blocked" }
                    })),
                )
                    .into_response();
            }
        }
    }
    next.run(req).await
}

pub fn create_router(state: Arc<AppState>) -> Router {
    let platform = crate::platform::create_platform_router(state.clone());
    Router::new()
        .route("/", get(static_ui::root_entry))
        .route("/sphere-preview", get(static_ui::landing_page))
        .route("/personal/v1/health", get(health_check))
        // Memory API (100% compatible with Windows UI & Android 1.6.1+)
        .route("/personal/v1/memory/status", get(memory::memory_status))
        .route("/personal/v1/memory/sphere", get(memory::memory_sphere))
        .route("/personal/v1/memory/items", get(memory::memory_items_list))
        .route("/personal/v1/memory/manual", post(memory::memory_add_manual))
        .route(
            "/personal/v1/memory/manual/{id}",
            patch(memory::memory_patch_manual).delete(memory::memory_delete_manual),
        )
        .route(
            "/personal/v1/memory/items/{kind}/{id}",
            get(memory::memory_get_item)
                .patch(memory_extra::memory_patch_item)
                .delete(memory_extra::memory_delete_item),
        )
        .route(
            "/personal/v1/memory/items/{kind}/{id}/activate",
            post(memory_extra::memory_activate_item),
        )
        .route(
            "/personal/v1/memory/items/{kind}/{id}/{operation}",
            post(memory::memory_item_operation),
        )
        .route(
            "/personal/v1/memory/items/manual/{id}/restore-revision",
            post(memory_extra::memory_restore_revision),
        )
        .route("/personal/v1/memory/batch-delete", post(memory::memory_batch_delete))
        .route(
            "/personal/v1/memory/backfill",
            get(memory::memory_backfill_get).post(memory::memory_backfill_post),
        )
        .route("/personal/v1/memory/diagnostics/recover", post(memory::memory_diagnostics_recover))
        .route("/personal/v1/memory/formation/{id}/retry", post(memory::memory_diagnostics_recover))
        .route("/personal/v1/memory/history", get(memory_extra::memory_history))
        .route("/personal/v1/memory/episodes", post(memory_extra::memory_record_episode))
        .route(
            "/personal/v1/memory/portrait",
            get(memory_extra::memory_get_portrait).post(memory_extra::memory_post_portrait),
        )
        .route(
            "/personal/v1/memory/consolidation",
            get(memory_extra::memory_get_consolidation).patch(memory_extra::memory_patch_consolidation),
        )
        .route("/personal/v1/memory/consolidation/run", post(memory_extra::memory_run_consolidation))
        .route(
            "/personal/v1/memory/cleanup-queue",
            get(memory_extra::memory_get_cleanup_queue).post(memory_extra::memory_post_cleanup_queue),
        )
        .route("/personal/v1/memory/smart-clean", post(memory_extra::memory_smart_clean))
        .route("/personal/v1/memory/export", get(memory_extra::memory_export))
        // Native Win32 Desktop Pilot API
        .route("/personal/v1/pilot/windows", get(pilot::pilot_windows))
        .route("/personal/v1/pilot/observe", get(pilot::pilot_observe))
        .route("/personal/v1/pilot/capture", post(pilot::pilot_capture))
        .route("/personal/v1/pilot/click", post(pilot::pilot_click))
        .route("/personal/v1/pilot/type", post(pilot::pilot_type))
        .route("/personal/v1/pilot/hotkey", post(pilot::pilot_hotkey))
        .route("/personal/v1/pilot/scroll", post(pilot::pilot_scroll))
        // Conversations & Turn Coordinator / Live Agent Events WS
        .route(
            "/personal/v1/conversations",
            get(conversations::conversations_list).post(conversations::conversations_create),
        )
        .route(
            "/personal/v1/conversations/{id}/messages",
            get(conversations::conversation_messages_list)
                .post(conversations::conversation_messages_append),
        )
        .route("/personal/v1/agent/state", get(conversations::agent_state))
        .route("/personal/v1/agent/steer", post(conversations::agent_steer))
        .route("/personal/v1/agent/queue", post(conversations::agent_queue))
        .route("/personal/v1/agent/cancel", post(conversations::agent_cancel))
        .route("/personal/v1/agent/events", get(conversations::agent_events_ws))
        // In-process desktop window action bridge
        .route("/personal/v1/desktop/action", post(static_ui::desktop_action_post))
        // Static UI Asset Server (serves personal-access-ui + ui-core with 0 Node.js)
        .route("/personal/v1/ui", get(static_ui::serve_ui_index))
        .route("/personal/v1/ui/", get(static_ui::serve_ui_index))
        .route("/personal/v1/ui/{*path}", get(static_ui::serve_ui_asset))
        .merge(platform)
        .with_state(state)
}

pub(super) fn owner_from_headers(state: &AppState, headers: &HeaderMap) -> String {
    headers
        .get("x-mweft-owner")
        .or_else(|| headers.get("x-weftmate-owner"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.default_owner_id.clone())
}

pub(super) fn memory_err_response(err: MemoryError) -> Response {
    match err {
        MemoryError::NotFound => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": { "code": "NOT_FOUND", "message": "memory item not found" } })),
        )
            .into_response(),
        MemoryError::QualityRejected { code, message } => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": { "code": code, "message": message } })),
        )
            .into_response(),
        MemoryError::InvalidRequest(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": { "code": "INVALID_REQUEST", "message": msg } })),
        )
            .into_response(),
        other => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": { "code": "MEMORY_ERROR", "message": other.to_string() } })),
        )
            .into_response(),
    }
}

async fn health_check(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "status": "ok",
        "engine": "rust",
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        "uptimeMs": state.started_at.elapsed().as_millis() as u64,
        "nodeRuntime": false,
        "pythonRuntime": false,
    }))
}
