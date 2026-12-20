//! Pure-Rust M-Weft Cloud Service (`weft-cloud`, replacing Node.js `services/cloud`).
//! Provides `/healthz`, accounts/profiles, multi-host registry & heartbeats,
//! E2EE chunked cloud backups, offline task queues, push token registry, and feedback intake.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;
use tower_http::cors::{Any, CorsLayer};
use uuid::Uuid;
use weft_core::crypto::sha256_hex;

const CLOUD_SCHEMA_SQL: &str = r#"
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA secure_delete = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_accounts (
    account_id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    public_key_pem TEXT NOT NULL DEFAULT '',
    profile_json TEXT NOT NULL DEFAULT '{}',
    profile_revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_hosts (
    host_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    host_name TEXT NOT NULL,
    platform TEXT NOT NULL,
    version TEXT NOT NULL,
    relay_url TEXT NOT NULL DEFAULT '',
    capabilities_json TEXT NOT NULL DEFAULT '{}',
    last_heartbeat_at TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_backup_keys (
    account_id TEXT PRIMARY KEY,
    wrapped_key_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_backups (
    backup_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    status TEXT NOT NULL,
    total_chunks INTEGER NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    manifest_sha256 TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    completed_at TEXT
);

CREATE TABLE IF NOT EXISTS cloud_backup_chunks (
    backup_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    payload BLOB NOT NULL,
    PRIMARY KEY (backup_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS cloud_offline_tasks (
    task_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    target_host_id TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    created_at TEXT NOT NULL,
    acked_at TEXT
);

CREATE TABLE IF NOT EXISTS cloud_push_tokens (
    account_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    platform TEXT NOT NULL,
    token TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account_id, device_id)
);

CREATE TABLE IF NOT EXISTS cloud_feedback (
    feedback_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'general',
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
);
"#;

#[derive(Debug, Clone)]
pub struct CloudConfig {
    pub bind_addr: String,
    pub data_dir: PathBuf,
}

pub struct CloudState {
    conn: Mutex<Connection>,
}

impl CloudState {
    pub fn open(path: &std::path::Path) -> anyhow::Result<Self> {
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p)?;
        }
        let conn = Connection::open(path)?;
        conn.execute_batch(CLOUD_SCHEMA_SQL)?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (1, '001-rust-cloud-init', ?1)",
            params![now],
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn with_conn<T, F>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&mut Connection) -> Result<T, rusqlite::Error>,
    {
        let mut guard = self.conn.lock().map_err(|_| "db lock poisoned".to_string())?;
        f(&mut guard).map_err(|e| e.to_string())
    }
}

pub struct RunningCloud {
    pub addr: SocketAddr,
    pub state: Arc<CloudState>,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl RunningCloud {
    pub fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

pub fn build_cloud_router(state: Arc<CloudState>) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/personal/v1/cloud/accounts/register", post(account_register))
        .route(
            "/personal/v1/cloud/accounts/{id}/profile",
            get(account_profile_get).patch(account_profile_patch),
        )
        .route(
            "/personal/v1/cloud/hosts",
            get(hosts_list).post(host_register),
        )
        .route("/personal/v1/cloud/hosts/register", post(host_register))
        .route("/personal/v1/cloud/hosts/{id}/heartbeat", post(host_heartbeat))
        .route("/personal/v1/cloud/backups/key/write", post(backup_key_write))
        .route("/personal/v1/cloud/backups/key/read", get(backup_key_read))
        .route("/personal/v1/cloud/backups/start", post(backup_start))
        .route("/personal/v1/cloud/backups/chunk/upload", post(backup_chunk_upload))
        .route("/personal/v1/cloud/backups/complete", post(backup_complete))
        .route("/personal/v1/cloud/backups/list", get(backup_list))
        .route(
            "/personal/v1/cloud/backups/chunk/download/{backup_id}/{chunk_index}",
            get(backup_chunk_download),
        )
        .route(
            "/personal/v1/cloud/offline-tasks",
            get(offline_tasks_list).post(offline_tasks_create),
        )
        .route("/personal/v1/cloud/offline-tasks/{id}/ack", post(offline_task_ack))
        .route("/personal/v1/cloud/push/register", post(push_register))
        .route("/personal/v1/cloud/feedback", post(feedback_submit))
        .layer(
            CorsLayer::new()
                .allow_origin(Any)
                .allow_methods(Any)
                .allow_headers(Any),
        )
        .with_state(state)
}

pub async fn start_cloud(config: CloudConfig) -> anyhow::Result<RunningCloud> {
    std::fs::create_dir_all(&config.data_dir)?;
    let state = Arc::new(CloudState::open(&config.data_dir.join("weft-cloud.db"))?);
    let app = build_cloud_router(state.clone());
    let listener = TcpListener::bind(&config.bind_addr).await?;
    let addr = listener.local_addr()?;
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();

    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = rx.await;
            })
            .await;
    });

    Ok(RunningCloud {
        addr,
        state,
        shutdown_tx: Some(tx),
    })
}

async fn healthz(State(state): State<Arc<CloudState>>) -> Response {
    let ver = state.with_conn(|conn| {
        conn.query_row(
            "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
            [],
            |r| r.get::<_, i64>(0),
        )
    });
    match ver {
        Ok(schema_version) => Json(json!({
            "status": "ok",
            "service": "weftmate-cloud",
            "engine": "rust-axum",
            "schemaVersion": schema_version,
            "capabilities": {
                "cloudBackup": 1,
                "offlineTasks": 1,
                "multiHost": 1,
                "accountKeyRegistry": 1,
                "userProfile": 1
            }
        }))
        .into_response(),
        Err(_) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "status": "unavailable", "service": "weftmate-cloud" })),
        )
            .into_response(),
    }
}

async fn account_register(
    State(state): State<Arc<CloudState>>,
    Json(body): Json<Value>,
) -> Response {
    let email = body
        .get("email")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if email.is_empty() || !email.contains('@') {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": { "code": "INVALID_EMAIL" } })),
        )
            .into_response();
    }
    let account_id = format!("acct-{}", Uuid::new_v4().simple());
    let display_name = body
        .get("displayName")
        .and_then(|v| v.as_str())
        .unwrap_or("M-Weft User")
        .trim()
        .to_string();
    let pub_pem = body
        .get("publicKeyPem")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let now = Utc::now().to_rfc3339();
    match state.with_conn(|conn| {
        conn.execute(
            "INSERT INTO cloud_accounts (account_id, email, display_name, public_key_pem, profile_json, profile_revision, created_at, updated_at)
             VALUES (?1,?2,?3,?4,'{}',1,?5,?5)",
            params![account_id, email, display_name, pub_pem, now],
        )?;
        Ok(())
    }) {
        Ok(()) => (
            StatusCode::CREATED,
            Json(json!({
                "account": {
                    "accountId": account_id,
                    "email": email,
                    "displayName": display_name,
                    "profileRevision": 1,
                    "createdAt": now
                }
            })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::CONFLICT,
            Json(json!({ "error": { "code": "ACCOUNT_EXISTS", "message": e } })),
        )
            .into_response(),
    }
}

async fn account_profile_get(
    State(state): State<Arc<CloudState>>,
    Path(id): Path<String>,
) -> Response {
    let res = state.with_conn(|conn| {
        conn.query_row(
            "SELECT account_id, email, display_name, profile_json, profile_revision, updated_at FROM cloud_accounts WHERE account_id = ?1",
            params![id],
            |r| {
                let p_s: String = r.get(3)?;
                let profile: Value = serde_json::from_str(&p_s).unwrap_or_else(|_| json!({}));
                Ok(json!({
                    "accountId": r.get::<_, String>(0)?,
                    "email": r.get::<_, String>(1)?,
                    "displayName": r.get::<_, String>(2)?,
                    "profile": profile,
                    "profileRevision": r.get::<_, i64>(4)?,
                    "updatedAt": r.get::<_, String>(5)?,
                }))
            },
        )
        .optional()
    });
    match res {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))).into_response(),
    }
}

async fn account_profile_patch(
    State(state): State<Arc<CloudState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let now = Utc::now().to_rfc3339();
    let display_name = body.get("displayName").and_then(|v| v.as_str()).map(str::trim);
    let profile_s = serde_json::to_string(&body).unwrap_or_else(|_| "{}".to_string());
    let _ = state.with_conn(|conn| {
        if let Some(dn) = display_name {
            conn.execute(
                "UPDATE cloud_accounts SET display_name = ?2, profile_json = ?3, profile_revision = profile_revision + 1, updated_at = ?4 WHERE account_id = ?1",
                params![id, dn, profile_s, now],
            )?;
        } else {
            conn.execute(
                "UPDATE cloud_accounts SET profile_json = ?2, profile_revision = profile_revision + 1, updated_at = ?3 WHERE account_id = ?1",
                params![id, profile_s, now],
            )?;
        }
        Ok(())
    });
    account_profile_get(State(state), Path(id)).await
}

async fn host_register(State(state): State<Arc<CloudState>>, Json(body): Json<Value>) -> Response {
    let host_id = body
        .get("hostId")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| format!("host-{}", Uuid::new_v4().simple()));
    let account_id = body
        .get("accountId")
        .and_then(|v| v.as_str())
        .unwrap_or("default")
        .to_string();
    let host_name = body
        .get("hostName")
        .and_then(|v| v.as_str())
        .unwrap_or("M-Weft Host")
        .to_string();
    let platform = body
        .get("platform")
        .and_then(|v| v.as_str())
        .unwrap_or("windows")
        .to_string();
    let version = body
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("2.0.0")
        .to_string();
    let caps = body
        .get("capabilities")
        .map(|v| v.to_string())
        .unwrap_or_else(|| "{}".to_string());
    let now = Utc::now().to_rfc3339();
    match state.with_conn(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO cloud_hosts (host_id, account_id, host_name, platform, version, relay_url, capabilities_json, last_heartbeat_at, created_at)
             VALUES (?1,?2,?3,?4,?5,'',?6,?7,?7)",
            params![host_id, account_id, host_name, platform, version, caps, now],
        )?;
        Ok(())
    }) {
        Ok(()) => (
            StatusCode::CREATED,
            Json(json!({ "ok": true, "hostId": host_id, "lastHeartbeatAt": now })),
        )
            .into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))).into_response(),
    }
}

async fn hosts_list(
    State(state): State<Arc<CloudState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let account_id = q.get("accountId").cloned().unwrap_or_default();
    let hosts = state
        .with_conn(|conn| {
            let mut stmt = if account_id.is_empty() {
                conn.prepare(
                    "SELECT host_id, account_id, host_name, platform, version, capabilities_json, last_heartbeat_at FROM cloud_hosts ORDER BY last_heartbeat_at DESC",
                )?
            } else {
                conn.prepare(
                    "SELECT host_id, account_id, host_name, platform, version, capabilities_json, last_heartbeat_at FROM cloud_hosts WHERE account_id = ?1 ORDER BY last_heartbeat_at DESC",
                )?
            };
            let mapper = |r: &rusqlite::Row<'_>| {
                let c_s: String = r.get(5)?;
                Ok(json!({
                    "hostId": r.get::<_, String>(0)?,
                    "accountId": r.get::<_, String>(1)?,
                    "hostName": r.get::<_, String>(2)?,
                    "platform": r.get::<_, String>(3)?,
                    "version": r.get::<_, String>(4)?,
                    "capabilities": serde_json::from_str::<Value>(&c_s).unwrap_or_else(|_| json!({})),
                    "lastHeartbeatAt": r.get::<_, String>(6)?,
                }))
            };
            let mut out = Vec::new();
            if account_id.is_empty() {
                for row in stmt.query_map([], mapper)? {
                    out.push(row?);
                }
            } else {
                for row in stmt.query_map(params![account_id], mapper)? {
                    out.push(row?);
                }
            }
            Ok(out)
        })
        .unwrap_or_default();
    Json(json!({ "hosts": hosts }))
}

async fn host_heartbeat(
    State(state): State<Arc<CloudState>>,
    Path(host_id): Path<String>,
) -> Json<Value> {
    let now = Utc::now().to_rfc3339();
    let updated = state
        .with_conn(|conn| {
            conn.execute(
                "UPDATE cloud_hosts SET last_heartbeat_at = ?2 WHERE host_id = ?1",
                params![host_id, now],
            )
        })
        .unwrap_or(0);
    Json(json!({ "ok": updated > 0, "lastHeartbeatAt": now }))
}

async fn backup_key_write(
    State(state): State<Arc<CloudState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let account_id = body
        .get("accountId")
        .and_then(|v| v.as_str())
        .unwrap_or("default");
    let now = Utc::now().to_rfc3339();
    let s = serde_json::to_string(&body).unwrap_or_else(|_| "{}".to_string());
    let _ = state.with_conn(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO cloud_backup_keys (account_id, wrapped_key_json, updated_at) VALUES (?1,?2,?3)",
            params![account_id, s, now],
        )?;
        Ok(())
    });
    Json(json!({ "ok": true, "updatedAt": now }))
}

async fn backup_key_read(
    State(state): State<Arc<CloudState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let account_id = q.get("accountId").map(String::as_str).unwrap_or("default");
    let found = state
        .with_conn(|conn| {
            conn.query_row(
                "SELECT wrapped_key_json, updated_at FROM cloud_backup_keys WHERE account_id = ?1",
                params![account_id],
                |r| {
                    let s: String = r.get(0)?;
                    let updated: String = r.get(1)?;
                    Ok(json!({
                        "wrappedKey": serde_json::from_str::<Value>(&s).unwrap_or_else(|_| json!({})),
                        "updatedAt": updated,
                    }))
                },
            )
            .optional()
        })
        .ok()
        .flatten();
    match found {
        Some(v) => Json(v).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response(),
    }
}

async fn backup_start(State(state): State<Arc<CloudState>>, Json(body): Json<Value>) -> Response {
    let account_id = body
        .get("accountId")
        .and_then(|v| v.as_str())
        .unwrap_or("default");
    let backup_id = format!("bkp-{}", Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();
    match state.with_conn(|conn| {
        conn.execute(
            "INSERT INTO cloud_backups (backup_id, account_id, status, total_chunks, total_bytes, manifest_sha256, created_at)
             VALUES (?1,?2,'uploading',0,0,'',?3)",
            params![backup_id, account_id, now],
        )?;
        Ok(())
    }) {
        Ok(()) => (
            StatusCode::CREATED,
            Json(json!({ "backupId": backup_id, "status": "uploading", "createdAt": now })),
        )
            .into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))).into_response(),
    }
}

async fn backup_chunk_upload(
    State(state): State<Arc<CloudState>>,
    Json(body): Json<Value>,
) -> Response {
    let backup_id = body.get("backupId").and_then(|v| v.as_str()).unwrap_or("");
    let chunk_index = body.get("chunkIndex").and_then(|v| v.as_i64()).unwrap_or(0);
    let data_b64 = body.get("dataBase64").and_then(|v| v.as_str()).unwrap_or("");
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data_b64) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": { "code": "INVALID_BASE64" } })),
        )
            .into_response();
    };
    let digest = sha256_hex(&bytes);
    let size = bytes.len() as i64;
    match state.with_conn(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO cloud_backup_chunks (backup_id, chunk_index, sha256, size_bytes, payload)
             VALUES (?1,?2,?3,?4,?5)",
            params![backup_id, chunk_index, digest, size, bytes],
        )?;
        Ok(())
    }) {
        Ok(()) => Json(json!({ "ok": true, "sha256": digest, "sizeBytes": size })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))).into_response(),
    }
}

async fn backup_complete(State(state): State<Arc<CloudState>>, Json(body): Json<Value>) -> Response {
    let backup_id = body.get("backupId").and_then(|v| v.as_str()).unwrap_or("");
    let manifest_sha = body
        .get("manifestSha256")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let now = Utc::now().to_rfc3339();
    match state.with_conn(|conn| {
        let (chunks, bytes): (i64, i64) = conn.query_row(
            "SELECT count(*), coalesce(sum(size_bytes), 0) FROM cloud_backup_chunks WHERE backup_id = ?1",
            params![backup_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        conn.execute(
            "UPDATE cloud_backups SET status = 'completed', total_chunks = ?2, total_bytes = ?3, manifest_sha256 = ?4, completed_at = ?5 WHERE backup_id = ?1",
            params![backup_id, chunks, bytes, manifest_sha, now],
        )?;
        Ok((chunks, bytes))
    }) {
        Ok((chunks, bytes)) => Json(json!({
            "ok": true,
            "backupId": backup_id,
            "status": "completed",
            "totalChunks": chunks,
            "totalBytes": bytes,
            "completedAt": now
        }))
        .into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))).into_response(),
    }
}

async fn backup_list(
    State(state): State<Arc<CloudState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let account_id = q.get("accountId").map(String::as_str).unwrap_or("default");
    let backups = state
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT backup_id, status, total_chunks, total_bytes, manifest_sha256, created_at, completed_at
                 FROM cloud_backups WHERE account_id = ?1 ORDER BY created_at DESC LIMIT 30",
            )?;
            let rows = stmt.query_map(params![account_id], |r| {
                Ok(json!({
                    "backupId": r.get::<_, String>(0)?,
                    "status": r.get::<_, String>(1)?,
                    "totalChunks": r.get::<_, i64>(2)?,
                    "totalBytes": r.get::<_, i64>(3)?,
                    "manifestSha256": r.get::<_, String>(4)?,
                    "createdAt": r.get::<_, String>(5)?,
                    "completedAt": r.get::<_, Option<String>>(6)?,
                }))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default();
    Json(json!({ "backups": backups }))
}

async fn backup_chunk_download(
    State(state): State<Arc<CloudState>>,
    Path((backup_id, chunk_index)): Path<(String, i64)>,
) -> Response {
    let found = state
        .with_conn(|conn| {
            conn.query_row(
                "SELECT sha256, size_bytes, payload FROM cloud_backup_chunks WHERE backup_id = ?1 AND chunk_index = ?2",
                params![backup_id, chunk_index],
                |r| {
                    let sha: String = r.get(0)?;
                    let size: i64 = r.get(1)?;
                    let bytes: Vec<u8> = r.get(2)?;
                    Ok((sha, size, bytes))
                },
            )
            .optional()
        })
        .ok()
        .flatten();
    match found {
        Some((sha, size, bytes)) => Json(json!({
            "backupId": backup_id,
            "chunkIndex": chunk_index,
            "sha256": sha,
            "sizeBytes": size,
            "dataBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
        }))
        .into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response(),
    }
}

async fn offline_tasks_create(
    State(state): State<Arc<CloudState>>,
    Json(body): Json<Value>,
) -> Response {
    let task_id = format!("ot-{}", Uuid::new_v4().simple());
    let account_id = body
        .get("accountId")
        .and_then(|v| v.as_str())
        .unwrap_or("default");
    let target_host = body
        .get("targetHostId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let kind = body.get("kind").and_then(|v| v.as_str()).unwrap_or("sync");
    let payload_s = body
        .get("payload")
        .map(|v| v.to_string())
        .unwrap_or_else(|| "{}".to_string());
    let now = Utc::now().to_rfc3339();
    match state.with_conn(|conn| {
        conn.execute(
            "INSERT INTO cloud_offline_tasks (task_id, account_id, target_host_id, kind, payload_json, status, created_at)
             VALUES (?1,?2,?3,?4,?5,'queued',?6)",
            params![task_id, account_id, target_host, kind, payload_s, now],
        )?;
        Ok(())
    }) {
        Ok(()) => (
            StatusCode::CREATED,
            Json(json!({ "taskId": task_id, "status": "queued", "createdAt": now })),
        )
            .into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))).into_response(),
    }
}

async fn offline_tasks_list(
    State(state): State<Arc<CloudState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let account_id = q.get("accountId").map(String::as_str).unwrap_or("default");
    let tasks = state
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT task_id, target_host_id, kind, payload_json, status, created_at
                 FROM cloud_offline_tasks WHERE account_id = ?1 AND status = 'queued' ORDER BY created_at ASC LIMIT 100",
            )?;
            let rows = stmt.query_map(params![account_id], |r| {
                let p_s: String = r.get(3)?;
                Ok(json!({
                    "taskId": r.get::<_, String>(0)?,
                    "targetHostId": r.get::<_, String>(1)?,
                    "kind": r.get::<_, String>(2)?,
                    "payload": serde_json::from_str::<Value>(&p_s).unwrap_or_else(|_| json!({})),
                    "status": r.get::<_, String>(4)?,
                    "createdAt": r.get::<_, String>(5)?,
                }))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default();
    Json(json!({ "tasks": tasks }))
}

async fn offline_task_ack(
    State(state): State<Arc<CloudState>>,
    Path(task_id): Path<String>,
) -> Json<Value> {
    let now = Utc::now().to_rfc3339();
    let updated = state
        .with_conn(|conn| {
            conn.execute(
                "UPDATE cloud_offline_tasks SET status = 'acked', acked_at = ?2 WHERE task_id = ?1",
                params![task_id, now],
            )
        })
        .unwrap_or(0);
    Json(json!({ "ok": updated > 0 }))
}

async fn push_register(State(state): State<Arc<CloudState>>, Json(body): Json<Value>) -> Json<Value> {
    let account_id = body.get("accountId").and_then(|v| v.as_str()).unwrap_or("default");
    let device_id = body.get("deviceId").and_then(|v| v.as_str()).unwrap_or("dev-1");
    let platform = body.get("platform").and_then(|v| v.as_str()).unwrap_or("android");
    let token = body.get("token").and_then(|v| v.as_str()).unwrap_or("");
    let now = Utc::now().to_rfc3339();
    let _ = state.with_conn(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO cloud_push_tokens (account_id, device_id, platform, token, updated_at) VALUES (?1,?2,?3,?4,?5)",
            params![account_id, device_id, platform, token, now],
        )?;
        Ok(())
    });
    Json(json!({ "ok": true }))
}

async fn feedback_submit(State(state): State<Arc<CloudState>>, Json(body): Json<Value>) -> Json<Value> {
    let id = format!("fb-{}", Uuid::new_v4().simple());
    let account_id = body.get("accountId").and_then(|v| v.as_str()).unwrap_or("");
    let category = body.get("category").and_then(|v| v.as_str()).unwrap_or("general");
    let message = body.get("message").and_then(|v| v.as_str()).unwrap_or("");
    let now = Utc::now().to_rfc3339();
    let _ = state.with_conn(|conn| {
        conn.execute(
            "INSERT INTO cloud_feedback (feedback_id, account_id, category, message, created_at) VALUES (?1,?2,?3,?4,?5)",
            params![id, account_id, category, message, now],
        )?;
        Ok(())
    });
    Json(json!({ "ok": true, "feedbackId": id }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cloud_server_handles_accounts_hosts_e2ee_backups_and_offline_tasks() {
        let dir = std::env::temp_dir().join(format!("weft-cloud-test-{}", Uuid::new_v4().simple()));
        let running = start_cloud(CloudConfig {
            bind_addr: "127.0.0.1:0".to_string(),
            data_dir: dir.clone(),
        })
        .await
        .unwrap();
        let base = running.base_url();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        let hz: Value = client
            .get(format!("{base}/healthz"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(hz["status"], "ok");

        let reg: Value = client
            .post(format!("{base}/personal/v1/cloud/accounts/register"))
            .json(&json!({ "email": "demo@example.invalid", "displayName": "Demo" }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let acct = reg["account"]["accountId"].as_str().unwrap().to_string();

        client
            .post(format!("{base}/personal/v1/cloud/hosts/register"))
            .json(&json!({ "accountId": acct, "hostId": "host-win-1", "hostName": "WinPC", "platform": "windows", "version": "2.0.0" }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();

        // E2EE Backup chunk upload -> complete -> download verify
        let bstart: Value = client
            .post(format!("{base}/personal/v1/cloud/backups/start"))
            .json(&json!({ "accountId": acct }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let bkp_id = bstart["backupId"].as_str().unwrap().to_string();
        let raw_chunk = b"ENCRYPTED_WEFT_BACKUP_CHUNK_PAYLOAD";
        let b64 = base64::engine::general_purpose::STANDARD.encode(raw_chunk);

        client
            .post(format!("{base}/personal/v1/cloud/backups/chunk/upload"))
            .json(&json!({ "backupId": bkp_id, "chunkIndex": 0, "dataBase64": b64 }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();

        let done: Value = client
            .post(format!("{base}/personal/v1/cloud/backups/complete"))
            .json(&json!({ "backupId": bkp_id, "manifestSha256": sha256_hex(raw_chunk) }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(done["totalChunks"], 1);

        let dl: Value = client
            .get(format!("{base}/personal/v1/cloud/backups/chunk/download/{bkp_id}/0"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(dl["dataBase64"], b64);

        // Offline task enqueue & ack
        let ot: Value = client
            .post(format!("{base}/personal/v1/cloud/offline-tasks"))
            .json(&json!({ "accountId": acct, "kind": "memory.sync", "payload": { "rev": 2 } }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let tid = ot["taskId"].as_str().unwrap();
        let ack: Value = client
            .post(format!("{base}/personal/v1/cloud/offline-tasks/{tid}/ack"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ack["ok"], true);

        running.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
