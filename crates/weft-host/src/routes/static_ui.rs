use crate::AppState;
use axum::extract::{Path, State};
use axum::http::{header, StatusCode};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::Json;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use uuid::Uuid;

pub(super) async fn root_entry(State(state): State<Arc<AppState>>) -> Response {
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

pub(super) async fn landing_page(State(state): State<Arc<AppState>>) -> Html<String> {
    let owner = &state.default_owner_id;
    let html = format!(
        r#"<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8">
  <title>M-Weft · Rust Native Architecture</title>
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
  <div class="rust-badge" id="rust-telemetry">M-Weft Rust Core · 启动中…</div>
  <script>window.WeftUiCore={{factories:{{}}}};window.WeftUiComponents={{factories:{{}}}};</script>
  <script src="/personal/v1/ui/icons.js"></script>
  <script src="/personal/v1/ui/ui-core/memory.js"></script>
  <script src="/personal/v1/ui/components/memory-sphere.js"></script>
  <script>
    (async () => {{
      const h = await (await fetch('/personal/v1/health')).json();
      document.getElementById('rust-telemetry').textContent = `M-Weft Rust v${{h.version}} · PID ${{h.pid}} · SQLite FTS5 · 0 Node / 0 Python`;
      const core = {{
        memoryBase: '/personal/v1/memory',
        memoryKinds: {{ cognition: '理解', entity: '人物与事物', relationship: '关系', event: '经历', preference: '偏好', fact: '事实', core: '核心', manual: '手动记录', episode: '对话时间线' }},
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

pub(super) async fn serve_ui_index(State(state): State<Arc<AppState>>) -> Response {
    serve_ui_path(&state, "index.html").await
}

pub(super) async fn serve_ui_asset(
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

pub(super) async fn desktop_action_post(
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
