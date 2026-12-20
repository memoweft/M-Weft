use crate::AppState;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use base64::Engine;
use chrono::Utc;
use futures_util::StreamExt;
use rusqlite::params;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use uuid::Uuid;
use weft_memory::{AddManualInput, MemoryError, PatchMemoryInput, RecordEpisodeInput};
use weft_pilot::ScreenRect;

pub fn create_router(state: Arc<AppState>) -> Router {
    let platform = crate::platform_routes::create_platform_router(state.clone());
    Router::new()
        .route("/", get(root_entry))
        .route("/sphere-preview", get(landing_page))
        .route("/personal/v1/health", get(health_check))
        // Memory API (100% compatible with Windows UI & Android 1.6.1)
        .route("/personal/v1/memory/status", get(memory_status))
        .route("/personal/v1/memory/sphere", get(memory_sphere))
        .route("/personal/v1/memory/items", get(memory_items_list))
        .route("/personal/v1/memory/manual", post(memory_add_manual))
        .route(
            "/personal/v1/memory/manual/{id}",
            patch(memory_patch_manual).delete(memory_delete_manual),
        )
        .route(
            "/personal/v1/memory/items/{kind}/{id}",
            get(memory_get_item)
                .patch(memory_patch_item)
                .delete(memory_delete_item),
        )
        .route(
            "/personal/v1/memory/items/{kind}/{id}/activate",
            post(memory_activate_item),
        )
        .route(
            "/personal/v1/memory/items/{kind}/{id}/{operation}",
            post(memory_item_operation),
        )
        .route(
            "/personal/v1/memory/items/manual/{id}/restore-revision",
            post(memory_restore_revision),
        )
        .route("/personal/v1/memory/batch-delete", post(memory_batch_delete))
        .route("/personal/v1/memory/backfill", get(memory_backfill_get).post(memory_backfill_post))
        .route("/personal/v1/memory/diagnostics/recover", post(memory_diagnostics_recover))
        .route("/personal/v1/memory/formation/{id}/retry", post(memory_diagnostics_recover))
        .route("/personal/v1/memory/history", get(memory_history))
        .route("/personal/v1/memory/episodes", post(memory_record_episode))
        .route(
            "/personal/v1/memory/portrait",
            get(memory_get_portrait).post(memory_post_portrait),
        )
        .route(
            "/personal/v1/memory/consolidation",
            get(memory_get_consolidation).patch(memory_patch_consolidation),
        )
        .route(
            "/personal/v1/memory/consolidation/run",
            post(memory_run_consolidation),
        )
        .route(
            "/personal/v1/memory/cleanup-queue",
            get(memory_get_cleanup_queue).post(memory_post_cleanup_queue),
        )
        .route("/personal/v1/memory/smart-clean", post(memory_smart_clean))
        .route("/personal/v1/memory/export", get(memory_export))
        // Native Win32 Desktop Pilot API
        .route("/personal/v1/pilot/windows", get(pilot_windows))
        .route("/personal/v1/pilot/observe", get(pilot_observe))
        .route("/personal/v1/pilot/capture", post(pilot_capture))
        .route("/personal/v1/pilot/click", post(pilot_click))
        .route("/personal/v1/pilot/type", post(pilot_type))
        .route("/personal/v1/pilot/hotkey", post(pilot_hotkey))
        .route("/personal/v1/pilot/scroll", post(pilot_scroll))
        // Conversations & Turn Coordinator / Live Agent Events WS
        .route(
            "/personal/v1/conversations",
            get(conversations_list).post(conversations_create),
        )
        .route(
            "/personal/v1/conversations/{id}/messages",
            get(conversation_messages_list).post(conversation_messages_append),
        )
        .route("/personal/v1/agent/state", get(agent_state))
        .route("/personal/v1/agent/steer", post(agent_steer))
        .route("/personal/v1/agent/queue", post(agent_queue))
        .route("/personal/v1/agent/cancel", post(agent_cancel))
        .route("/personal/v1/agent/events", get(agent_events_ws))
        // In-process desktop window action bridge (fallback when Tauri remote IPC is unavailable)
        .route("/personal/v1/desktop/action", post(desktop_action_post))
        // Static UI Asset Server (serves existing personal-access-ui + ui-core with 0 Node.js)
        .route("/personal/v1/ui", get(serve_ui_index))
        .route("/personal/v1/ui/", get(serve_ui_index))
        .route("/personal/v1/ui/{*path}", get(serve_ui_asset))
        .merge(platform)
        .with_state(state)
}

async fn root_entry(State(state): State<Arc<AppState>>) -> Response {
    if state
        .ui_root
        .as_deref()
        .map(|r| r.join("index.html").is_file())
        .unwrap_or(false)
    {
        return Redirect::temporary("/personal/v1/ui/").into_response();
    }
    landing_page(State(state)).await.into_response()
}

fn owner_from_headers(state: &AppState, headers: &HeaderMap) -> String {
    headers
        .get("x-mweft-owner")
        .or_else(|| headers.get("x-weftmate-owner"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.default_owner_id.clone())
}

fn memory_err_response(err: MemoryError) -> Response {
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

async fn landing_page(State(state): State<Arc<AppState>>) -> Html<String> {
    let owner = &state.default_owner_id;
    let html = format!(
        r#"<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8">
  <title>Mweft · Rust Native Architecture</title>
  <link rel="stylesheet" href="/personal/v1/ui/tokens.css">
  <link rel="stylesheet" href="/personal/v1/ui/styles.css">
  <link rel="stylesheet" href="/personal/v1/ui/pages.css">
  <link rel="stylesheet" href="/personal/v1/ui/studio.css">
  <link rel="stylesheet" href="/personal/v1/ui/memory-sphere.css">
  <style>
    html, body {{ margin: 0; padding: 0; width: 100vw; height: 100vh; overflow: hidden; background: #03050a; color: #eef2f7; font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }}
    .rust-badge {{ position: fixed; left: 16px; bottom: 16px; z-index: 1400; padding: 6px 12px; border-radius: 999px; font-size: 11.5px; background: rgba(15,23,42,0.78); color: #93c5fd; border: 1px solid rgba(147,197,253,0.22); backdrop-filter: blur(12px); pointer-events: none; }}
  </style>
</head>
<body>
  <div id="toast" class="toast" hidden></div>
  <section id="memory-view" class="auxiliary-memory-page is-sphere-mode"></section>
  <div class="rust-badge" id="rust-telemetry">Mweft Rust Core · 启动中…</div>
  <script>window.WeftUiCore={{factories:{{}}}};window.WeftUiComponents={{factories:{{}}}};</script>
  <script src="/personal/v1/ui/icons.js"></script>
  <script src="/personal/v1/ui/ui-core/memory.js"></script>
  <script src="/personal/v1/ui/components/memory-sphere.js"></script>
  <script>
    (async () => {{
      const h = await (await fetch('/personal/v1/health')).json();
      document.getElementById('rust-telemetry').textContent = `Mweft Rust v${{h.version}} · PID ${{h.pid}} · SQLite FTS5 · 0 Node / 0 Python`;
      const core = {{
        memoryBase: '/personal/v1/memory',
        memoryKinds: {{ cognition: '理解', entity: '人物与事物', relationship: '关系', event: '经历', manual: '手动记录', episode: '对话时间线' }},
        state: {{ identityGeneration: 1, account: {{ ownerId: '{owner}' }}, device: {{ id: 'win-rust' }}, csrfToken: 'rust-local', currentView: 'memory', hostId: 'rust-host' }},
        memory: {{ viewGeneration: 1, items: [], drafts: new Map() }},
        formatDate: iso => iso ? String(iso).slice(0, 10) : '',
      }};
      Object.assign(core, window.WeftUiCore.factories.memory(core, {{
        memoryStatus() {{}}, detailStatus() {{}}, detailError() {{}}, paintMemoryReceipt() {{}},
        renderMemoryItems() {{}}, renderMemorySources() {{}}, renderMemoryMode() {{}},
        resetMemoryControls() {{}}, clearMemoryList() {{}}, setMemoryMoreBusy() {{}},
        beginMemoryDetail() {{}}, paintMemoryDetail() {{}}, memoryCommandText() {{ return ''; }},
        setMemoryConfirmBusy() {{}}, setMemoryCleanupBusy() {{}}, readMemoryReceiptId() {{ return ''; }},
        clearMemoryDetailView() {{}}, closeRail() {{}},
        toast(msg) {{ const t = document.getElementById('toast'); t.textContent = msg; t.hidden = false; setTimeout(() => t.hidden = true, 2600); }},
      }}, {{ fetch: window.fetch.bind(window), storage: window.localStorage, crypto: window.crypto }}));
      const ui = {{
        element(tag, cls = '', text = '') {{ const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; }},
        toast(msg) {{ const t = document.getElementById('toast'); t.textContent = msg; t.hidden = false; setTimeout(() => t.hidden = true, 2600); }},
      }};
      const host = document.getElementById('memory-view');
      const refreshAll = async () => {{
        const data = await core.loadMemorySphere({{ limit: 400, includeEpisodes: true }});
        const status = await core.memoryRequest('/status');
        sphere.setData({{ ...data, status }});
      }};
      const sphere = window.WeftMemorySphere.create({{ host, core, ui, callbacks: {{ onRefreshAll: refreshAll }} }});
      await refreshAll();
      sphere.setVisible(true);
    }})();
  </script>
</body>
</html>"#
    );
    Html(html)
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

async fn memory_status(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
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

async fn memory_sphere(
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

async fn memory_items_list(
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
    let after = q
        .get("after")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);
    let kind = q.get("kind").map(String::as_str).unwrap_or("all");
    let query = q
        .get("q")
        .or_else(|| q.get("query"))
        .map(String::as_str)
        .unwrap_or("");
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
            let page_items = if after < total {
                filtered[after..end].to_vec()
            } else {
                Vec::new()
            };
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

async fn memory_add_manual(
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

async fn memory_get_item(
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
            Some(item) => Json(json!({ "ownerId": owner, "item": item })).into_response(),
            None => memory_err_response(MemoryError::NotFound),
        },
        Err(e) => memory_err_response(e),
    }
}

async fn memory_patch_manual(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(patch): Json<PatchMemoryInput>,
) -> Response {
    memory_patch_item(State(state), headers, Path(("manual".to_string(), id)), Json(patch)).await
}

async fn memory_delete_manual(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    memory_delete_item(State(state), headers, Path(("manual".to_string(), id))).await
}

async fn memory_item_operation(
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
            Ok(item) => Json(json!({ "ownerId": owner, "item": item, "ok": true })).into_response(),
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
            Ok(item) => Json(json!({ "ownerId": owner, "item": item, "ok": true })).into_response(),
            Err(e) => memory_err_response(e),
        };
    }
    Json(json!({ "ownerId": owner, "ok": true, "operation": operation })).into_response()
}

async fn memory_batch_delete(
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

async fn memory_backfill_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_from_headers(&state, &headers);
    let eps = state.memory.list_episodes(&owner, 500).map(|v| v.len()).unwrap_or(0);
    Json(json!({
        "ownerId": owner,
        "ready": true,
        "eligibleSessions": eps,
        "estimatedConversations": eps,
    }))
}

async fn memory_backfill_post(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let owner = owner_from_headers(&state, &headers);
    let _ = state.memory.run_consolidation_now(&owner, true);
    Json(json!({ "ownerId": owner, "ok": true, "processed": 1 })).into_response()
}

async fn memory_diagnostics_recover(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_from_headers(&state, &headers);
    Json(json!({ "ownerId": owner, "ok": true, "recovered": 0 }))
}

async fn memory_patch_item(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((kind, id)): Path<(String, String)>,
    Json(patch): Json<PatchMemoryInput>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.patch_item(&owner, &kind, &id, patch) {
        Ok(item) => Json(json!({ "ownerId": owner, "item": item })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

async fn memory_delete_item(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((kind, id)): Path<(String, String)>,
) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.delete_item(&owner, &kind, &id) {
        Ok(deleted) => Json(json!({ "ownerId": owner, "deleted": deleted })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

async fn memory_activate_item(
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
struct RestoreBody {
    version: u32,
}

async fn memory_restore_revision(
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

async fn memory_history(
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

async fn memory_record_episode(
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

async fn memory_get_portrait(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.generate_portrait(&owner, false) {
        Ok(portrait) => Json(json!({ "ownerId": owner, "portrait": portrait })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

async fn memory_post_portrait(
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

async fn memory_get_consolidation(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.get_consolidation_state(&owner) {
        Ok(consolidation) => Json(json!({ "ownerId": owner, "consolidation": consolidation })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

async fn memory_patch_consolidation(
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

async fn memory_run_consolidation(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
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

async fn memory_get_cleanup_queue(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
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

async fn memory_post_cleanup_queue(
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

async fn memory_smart_clean(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let owner = owner_from_headers(&state, &headers);
    match state.memory.smart_clean_scan(&owner) {
        Ok(candidates) => Json(json!({ "ownerId": owner, "candidates": candidates })).into_response(),
        Err(e) => memory_err_response(e),
    }
}

async fn memory_export(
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

// ==================== NATIVE WIN32 DESKTOP PILOT ROUTES ====================

async fn pilot_windows() -> Response {
    match tokio::task::spawn_blocking(weft_pilot::list_visible_windows).await {
        Ok(Ok(wins)) => Json(json!({ "windows": wins })).into_response(),
        Ok(Err(e)) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

async fn pilot_observe(Query(q): Query<HashMap<String, String>>) -> Response {
    let max_nodes = q
        .get("maxNodes")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(80);
    match tokio::task::spawn_blocking(move || weft_pilot::observe_ui_tree(max_nodes)).await {
        Ok(Ok(tree)) => Json(tree).into_response(),
        Ok(Err(e)) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaptureBody {
    region: Option<ScreenRect>,
    jpeg_quality: Option<u8>,
    include_base64: Option<bool>,
}

async fn pilot_capture(Json(body): Json<CaptureBody>) -> Response {
    match tokio::task::spawn_blocking(move || weft_pilot::capture_screen(body.region, body.jpeg_quality.or(Some(80)))).await {
        Ok(Ok(cap)) => {
            let b64 = if body.include_base64.unwrap_or(false) {
                Some(base64::engine::general_purpose::STANDARD.encode(&cap.bytes))
            } else {
                None
            };
            Json(json!({
                "width": cap.width,
                "height": cap.height,
                "format": cap.format,
                "sha256": cap.sha256,
                "elapsedMs": cap.elapsed_ms,
                "bytesLen": cap.bytes_len,
                "dataBase64": b64,
            }))
            .into_response()
        }
        Ok(Err(e)) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClickBody {
    x: i32,
    y: i32,
    right: Option<bool>,
    double_click: Option<bool>,
}

async fn pilot_click(Json(body): Json<ClickBody>) -> Response {
    match weft_pilot::click_at(body.x, body.y, body.right.unwrap_or(false), body.double_click.unwrap_or(false)) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

#[derive(Deserialize)]
struct TypeBody {
    text: String,
}

async fn pilot_type(Json(body): Json<TypeBody>) -> Response {
    match weft_pilot::type_unicode_text(&body.text) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

#[derive(Deserialize)]
struct HotkeyBody {
    keys: Vec<String>,
}

async fn pilot_hotkey(Json(body): Json<HotkeyBody>) -> Response {
    match weft_pilot::send_hotkey(&body.keys) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

#[derive(Deserialize)]
struct ScrollBody {
    x: i32,
    y: i32,
    delta: i32,
}

async fn pilot_scroll(Json(body): Json<ScrollBody>) -> Response {
    match weft_pilot::scroll_at(body.x, body.y, body.delta) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

// ==================== CONVERSATIONS & TURN COORDINATOR ====================

async fn conversations_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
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
struct CreateConvBody {
    title: Option<String>,
    workspace_path: Option<String>,
    model_id: Option<String>,
}

async fn conversations_create(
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

async fn conversation_messages_list(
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
struct AppendMsgBody {
    role: String,
    content: String,
    reasoning: Option<String>,
}

async fn conversation_messages_append(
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

async fn agent_state(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(serde_json::to_value(state.agent.turn_snapshot()).unwrap_or_else(|_| json!({})))
}

#[derive(Deserialize)]
struct TextActionBody {
    text: String,
}

async fn agent_steer(State(state): State<Arc<AppState>>, Json(body): Json<TextActionBody>) -> Response {
    match state.agent.steer_active_run(body.text) {
        Ok(()) => Json(json!({ "ok": true, "state": state.agent.turn_snapshot() })).into_response(),
        Err(code) => (StatusCode::CONFLICT, Json(json!({ "error": code }))).into_response(),
    }
}

async fn agent_queue(State(state): State<Arc<AppState>>, Json(body): Json<TextActionBody>) -> Response {
    match state.agent.enqueue_turn(body.text) {
        Ok(()) => Json(json!({ "ok": true, "state": state.agent.turn_snapshot() })).into_response(),
        Err(code) => (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))).into_response(),
    }
}

async fn agent_cancel(State(state): State<Arc<AppState>>) -> Json<Value> {
    let cancelled = state.agent.cancel_active_run();
    Json(json!({ "ok": true, "cancelled": cancelled, "state": state.agent.turn_snapshot() }))
}

async fn agent_events_ws(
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

// ==================== ZERO-NODE STATIC UI ASSET SERVER ====================

fn content_type_for(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "json" => "application/json; charset=utf-8",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        "md" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn safe_join(root: &std::path::Path, rel: &str) -> Option<PathBuf> {
    if rel.contains("..") || rel.contains('\\') || rel.contains(':') || rel.starts_with('/') {
        return None;
    }
    Some(root.join(rel))
}

async fn serve_ui_index(State(state): State<Arc<AppState>>) -> Response {
    serve_ui_path(&state, "index.html").await
}

async fn serve_ui_asset(
    State(state): State<Arc<AppState>>,
    Path(rel): Path<String>,
) -> Response {
    serve_ui_path(&state, &rel).await
}

async fn serve_ui_path(state: &AppState, rel: &str) -> Response {
    let full = if let Some(rest) = rel.strip_prefix("ui-core/") {
        state
            .ui_core_root
            .as_deref()
            .and_then(|root| safe_join(root, rest))
    } else {
        state.ui_root.as_deref().and_then(|root| {
            let direct = safe_join(root, rel)?;
            if direct.is_file() {
                return Some(direct);
            }
            if !rel.contains('.') {
                let with_js = safe_join(root, &format!("{rel}.js"))?;
                if with_js.is_file() {
                    return Some(with_js);
                }
            }
            Some(direct)
        })
    };

    let Some(path) = full else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match tokio::fs::read(&path).await {
        Ok(mut bytes) => {
            if rel == "index.html" {
                if let Ok(text) = String::from_utf8(bytes.clone()) {
                    let nonce = Uuid::new_v4().simple().to_string();
                    bytes = text.replace("__WEFT_STYLE_NONCE__", &nonce).into_bytes();
                }
            }
            (
                [
                    (header::CONTENT_TYPE, content_type_for(&path)),
                    (header::CACHE_CONTROL, "no-store"),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                ],
                bytes,
            )
                .into_response()
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn desktop_action_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let cmd = body
        .get("cmd")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let args = body.get("args").cloned().unwrap_or_else(|| json!({}));
    let handler_opt = state
        .desktop_action_handler
        .lock()
        .ok()
        .and_then(|g| g.clone());
    let Some(handler) = handler_opt else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "error": "NO_DESKTOP_WINDOW" })),
        )
            .into_response();
    };
    match tokio::task::spawn_blocking(move || handler(&cmd, &args)).await {
        Ok(Ok(val)) => Json(json!({ "ok": true, "result": val })).into_response(),
        Ok(Err(err)) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": err })),
        )
            .into_response(),
        Err(join_err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": join_err.to_string() })),
        )
            .into_response(),
    }
}
