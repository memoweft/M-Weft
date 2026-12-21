//! Pure-Rust local personal host (Axum HTTP + WebSocket).
//! Serves 100% contract-compatible `/personal/v1/*` endpoints for Windows UI & Android 1.6.1+
//! plus zero-Node static asset hosting for `/personal/v1/ui/*`.

pub mod phone_bridge;
pub mod platform;
pub mod routes;

use axum::middleware;
use axum::Router;
use phone_bridge::PhoneBridge;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::AtomicI64;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tower_http::cors::{AllowOrigin, Any, CorsLayer};
use uuid::Uuid;
use weft_agent::AgentRuntime;
use weft_memory::MemoryService;
use weft_storage::WeftDb;

#[derive(Debug, Clone)]
pub struct HostConfig {
    pub bind_addr: String,
    pub data_dir: PathBuf,
    pub ui_root: Option<PathBuf>,
    pub ui_core_root: Option<PathBuf>,
    pub default_owner_id: String,
}

impl Default for HostConfig {
    fn default() -> Self {
        Self {
            bind_addr: "127.0.0.1:0".to_string(),
            data_dir: std::env::temp_dir().join("mweft-data"),
            ui_root: None,
            ui_core_root: None,
            default_owner_id: "owner-local-default".to_string(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ApprovalRecord {
    pub approval_id: String,
    pub session_id: String,
    pub chat_id: String,
    pub task_id: String,
    pub source_command_id: String,
    pub source_receipt_id: String,
    pub turn: i64,
    pub call_id: String,
    pub root_call_id: String,
    pub tool_name: String,
    pub reason: String,
    pub arguments: serde_json::Value,
    pub created_at: String,
    pub status: String,
    pub decision_outcome: Option<String>,
    pub decision_request_id: Option<String>,
    pub answered_at: Option<String>,
    pub outcome: Option<String>,
    pub resolved_at: Option<String>,
}

impl ApprovalRecord {
    pub fn to_json(&self) -> serde_json::Value {
        let mut obj = serde_json::json!({
            "approvalId": self.approval_id,
            "sessionId": self.session_id,
            "taskId": self.task_id,
            "sourceCommandId": self.source_command_id,
            "sourceReceiptId": self.source_receipt_id,
            "turn": self.turn,
            "callId": self.call_id,
            "rootCallId": self.root_call_id,
            "toolName": self.tool_name,
            "reason": self.reason,
            "arguments": self.arguments,
            "status": self.status,
            "createdAt": self.created_at,
        });
        if let Some(map) = obj.as_object_mut() {
            if let Some(ref v) = self.decision_outcome {
                map.insert("decisionOutcome".to_string(), serde_json::json!(v));
            }
            if let Some(ref v) = self.decision_request_id {
                map.insert("decisionRequestId".to_string(), serde_json::json!(v));
            }
            if let Some(ref v) = self.answered_at {
                map.insert("answeredAt".to_string(), serde_json::json!(v));
            }
            if let Some(ref v) = self.outcome {
                map.insert("outcome".to_string(), serde_json::json!(v));
            }
            if let Some(ref v) = self.resolved_at {
                map.insert("resolvedAt".to_string(), serde_json::json!(v));
            }
        }
        obj
    }
}

#[derive(Debug)]
pub struct PendingApprovalEntry {
    pub record: ApprovalRecord,
    pub responder: Option<tokio::sync::oneshot::Sender<bool>>,
}

#[derive(Debug, Clone)]
pub struct QueuedSessionTurn {
    pub owner: String,
    pub session_id: String,
    pub chat_id: String,
    pub text: String,
    pub request_id: String,
    pub receipt_id: String,
    pub command_id: String,
    pub model_profile: Option<String>,
    pub body: serde_json::Value,
}

pub type DesktopActionHandler =
    Arc<dyn Fn(&str, &serde_json::Value) -> Result<serde_json::Value, String> + Send + Sync>;

pub struct AppState {
    pub db: WeftDb,
    pub memory: MemoryService,
    pub agent: Arc<AgentRuntime>,
    pub phone_bridge: PhoneBridge,
    pub data_dir: PathBuf,
    pub ui_root: Option<PathBuf>,
    pub ui_core_root: Option<PathBuf>,
    pub default_owner_id: String,
    pub host_id: String,
    pub desktop_device_id: String,
    pub csrf_token: String,
    pub vault_key: [u8; 32],
    pub change_tx: broadcast::Sender<String>,
    pub live_streams: Arc<Mutex<HashMap<String, serde_json::Value>>>,
    pub live_revisions: Arc<Mutex<HashMap<String, i64>>>,
    pub live_rev_seq: Arc<AtomicI64>,
    pub pending_approvals: Arc<Mutex<HashMap<String, PendingApprovalEntry>>>,
    pub queued_turns: Arc<Mutex<HashMap<String, Vec<QueuedSessionTurn>>>>,
    pub desktop_action_handler: Arc<Mutex<Option<DesktopActionHandler>>>,
    pub started_at: Instant,
}

pub struct RunningHost {
    pub addr: SocketAddr,
    pub state: Arc<AppState>,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl RunningHost {
    pub fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin, _| {
            origin
                .to_str()
                .map(routes::is_allowed_local_origin)
                .unwrap_or(false)
        }))
        .allow_methods(Any)
        .allow_headers(Any);
    routes::create_router(state)
        .layer(middleware::from_fn(routes::origin_guard_middleware))
        .layer(cors)
}

fn load_or_create_vault_key(data_dir: &std::path::Path) -> [u8; 32] {
    use base64::Engine;
    let dpapi_path = data_dir.join(".weft-vault.dpapi");
    if let Ok(sealed) = std::fs::read_to_string(&dpapi_path) {
        if let Ok(b64) = weft_core::dpapi::unprotect_secret(sealed.trim()) {
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64.trim()) {
                if bytes.len() == 32 {
                    let mut key = [0u8; 32];
                    key.copy_from_slice(&bytes);
                    return key;
                }
            }
        }
    }
    let legacy_path = data_dir.join(".weft-vault.key");
    if let Ok(bytes) = std::fs::read(&legacy_path) {
        if bytes.len() == 32 {
            let mut key = [0u8; 32];
            key.copy_from_slice(&bytes);
            return key;
        }
    }
    let key = weft_core::crypto::generate_key_32();
    let b64 = base64::engine::general_purpose::STANDARD.encode(key);
    if let Ok(sealed) = weft_core::dpapi::protect_secret(&b64) {
        let _ = std::fs::write(&dpapi_path, sealed);
    } else {
        let _ = std::fs::write(&legacy_path, key);
    }
    key
}

pub async fn start_host(config: HostConfig) -> anyhow::Result<RunningHost> {
    std::fs::create_dir_all(&config.data_dir)?;
    let preferred_db = config.data_dir.join("mweft.db");
    let legacy_db = config.data_dir.join("weftmate.db");
    let db_path = if preferred_db.exists() || !legacy_db.exists() {
        preferred_db
    } else {
        legacy_db
    };
    let db = WeftDb::open(&db_path)?;
    // Clear any stale `running = 1` markers left behind by a prior unclean exit/restart.
    let _ = db.with_conn(|conn| {
        conn.execute("UPDATE sessions SET running = 0 WHERE running != 0", [])?;
        Ok(())
    });
    let memory = MemoryService::new(db.clone());
    let agent = Arc::new(AgentRuntime::new(memory.clone()));
    let phone_bridge = PhoneBridge::new();
    let vault_key = load_or_create_vault_key(&config.data_dir);
    // Automatic non-destructive one-shot migration from legacy 1.3.x data directories
    match weft_storage::legacy_v13_migrate::migrate_legacy_v13_data_dir(
        &db,
        &config.data_dir,
        &config.default_owner_id,
        &vault_key,
    ) {
        Ok(rep) if rep.ran => {
            tracing::info!(
                "Migrated legacy 1.3.x data (owner={}): projects={}, services={}, keys={}, sessions={}, events={}, memories={}+{}, episodes={}",
                rep.legacy_owner_id,
                rep.projects_imported,
                rep.model_services_imported,
                rep.model_keys_migrated,
                rep.sessions_imported,
                rep.events_imported,
                rep.manual_memories_imported,
                rep.core_memories_imported,
                rep.episodes_imported,
            );
        }
        Ok(_) => {}
        Err(e) => {
            tracing::warn!("Legacy 1.3.x auto-migration skipped due to error: {e}");
        }
    }
    let host_id = db
        .with_conn(|conn| {
            let existing: Option<String> = conn
                .query_row(
                    "SELECT value_json FROM kv_settings WHERE owner_id = '__system__' AND key = 'host_id'",
                    [],
                    |r| r.get(0),
                )
                .ok()
                .and_then(|s: String| serde_json::from_str::<serde_json::Value>(&s).ok())
                .and_then(|v| v.as_str().map(str::to_string))
                .filter(|s| !s.is_empty());
            if let Some(id) = existing {
                return Ok(id);
            }
            let fresh = format!("host-rust-{}", &Uuid::new_v4().simple().to_string()[..12]);
            let now = chrono::Utc::now().to_rfc3339();
            let _ = conn.execute(
                "INSERT INTO kv_settings (owner_id, key, value_json, updated_at) VALUES ('__system__', 'host_id', ?1, ?2)
                 ON CONFLICT(owner_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
                rusqlite::params![serde_json::to_string(&fresh).unwrap_or_default(), now],
            );
            Ok(fresh)
        })
        .unwrap_or_else(|_| format!("host-rust-{}", &Uuid::new_v4().simple().to_string()[..12]));
    let desktop_device_id = "device-desktop-local".to_string();
    let csrf_token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let (change_tx, _) = broadcast::channel(256);

    let state = Arc::new(AppState {
        db,
        memory,
        agent,
        phone_bridge,
        data_dir: config.data_dir.clone(),
        ui_root: config.ui_root,
        ui_core_root: config.ui_core_root,
        default_owner_id: config.default_owner_id,
        host_id,
        desktop_device_id,
        csrf_token,
        vault_key,
        change_tx,
        live_streams: Arc::new(Mutex::new(HashMap::new())),
        live_revisions: Arc::new(Mutex::new(HashMap::new())),
        live_rev_seq: Arc::new(AtomicI64::new(chrono::Utc::now().timestamp_millis())),
        pending_approvals: Arc::new(Mutex::new(HashMap::new())),
        queued_turns: Arc::new(Mutex::new(HashMap::new())),
        desktop_action_handler: Arc::new(Mutex::new(None)),
        started_at: Instant::now(),
    });

    let app = build_router(state.clone());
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

    Ok(RunningHost {
        addr,
        state,
        shutdown_tx: Some(tx),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn host_http_endpoints_serve_memory_sphere_episodes_and_conversations() {
        let dir = std::env::temp_dir().join(format!(
            "weft-host-inttest-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let host = start_host(HostConfig {
            bind_addr: "127.0.0.1:0".to_string(),
            data_dir: dir.clone(),
            ui_root: None,
            ui_core_root: None,
            default_owner_id: "owner-test".to_string(),
        })
        .await
        .unwrap();

        let base = host.base_url();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 1. Health check
        let health: serde_json::Value = client
            .get(format!("{base}/personal/v1/health"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(health["status"], "ok");

        // 2. Add durable manual memory
        let added: serde_json::Value = client
            .post(format!("{base}/personal/v1/memory/manual"))
            .json(&serde_json::json!({
                "text": "2000年生，喜欢简洁深空星云风格界面",
                "topic": "生活偏好",
                "pinned": true
            }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(added["item"]["id"].as_str().unwrap_or("").starts_with("man-"));

        // 3. Record conversation episode and confirm sphere separates durable vs episode
        client
            .post(format!("{base}/personal/v1/memory/episodes"))
            .json(&serde_json::json!({
                "sessionId": "conv-1",
                "sessionTitle": "Rust 架构讨论",
                "userText": "我们要把整个后端用 Rust 重构并跑真机基准对比",
                "assistantText": "好的，先建独立分支做全套测试与基准对比"
            }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();

        let sphere: serde_json::Value = client
            .get(format!("{base}/personal/v1/memory/sphere"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sphere["items"].as_array().unwrap().len(), 1);
        assert_eq!(sphere["episodes"].as_array().unwrap().len(), 1);

        // 4. Create & list conversations
        let created: serde_json::Value = client
            .post(format!("{base}/personal/v1/conversations"))
            .json(&serde_json::json!({ "title": "新对话测试" }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(created["conversation"]["title"], "新对话测试");

        // 5. Full platform API surface (Auth, Status, Projects, Models, Commands/Chat, Phone Bridge, Health, Sync)
        let me: serde_json::Value = client
            .get(format!("{base}/personal/v1/auth/me"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(me["account"]["ownerId"], "owner-test");
        assert!(!me["csrfToken"].as_str().unwrap_or("").is_empty());

        let st: serde_json::Value = client
            .get(format!("{base}/personal/v1/status"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(st["backend"]["runtime"], "ready");
        assert_eq!(st["personalCapabilities"]["modelServices"], 1);

        let projects: serde_json::Value = client
            .get(format!("{base}/personal/v1/projects"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(!projects["projects"].as_array().unwrap().is_empty());

        let cmd_create: serde_json::Value = client
            .post(format!("{base}/personal/v1/commands"))
            .json(&serde_json::json!({
                "kind": "session.create",
                "requestId": "req-create-1",
                "title": "Rust 全量联调"
            }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let sid = cmd_create["command"]["sessionId"].as_str().unwrap().to_string();

        client
            .post(format!("{base}/personal/v1/commands"))
            .json(&serde_json::json!({
                "kind": "session.message",
                "requestId": "req-msg-1",
                "sessionId": sid,
                "text": "你好 Rust 织忆"
            }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();

        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        let evs: serde_json::Value = client
            .get(format!("{base}/personal/v1/sessions/{sid}/events"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let ev_arr = evs["events"].as_array().unwrap();
        assert!(ev_arr.iter().any(|e| e["type"] == "user.message"));
        let assistant_ev = ev_arr
            .iter()
            .find(|e| e["type"] == "assistant.message")
            .expect("assistant.message persisted");
        assert!(assistant_ev["data"]["streamSeq"].as_i64().is_some());
        assert_eq!(assistant_ev["data"]["streaming"], serde_json::json!(false));
        assert!(ev_arr.iter().any(|e| e["type"] == "turn.ended"));

        let pb_status: serde_json::Value = client
            .get(format!("{base}/personal/v1/phone-bridge/status"))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(pb_status["connected"], false);

        let health_ov: serde_json::Value = client
            .get(format!("{base}/personal/v1/health/overview"))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(health_ov["capabilities"]["record"], 3);

        // Regression test: main chat + sessions list + chat dates must never deadlock SQLite mutex
        let main_chat: serde_json::Value = client
            .get(format!("{base}/personal/v1/chats/main"))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(main_chat["chat"]["title"], "M-Weft");
        let mcid = main_chat["chat"]["chatId"].as_str().unwrap();
        let dates: serde_json::Value = client
            .get(format!("{base}/personal/v1/chats/{mcid}/dates?from=2026-01-01&to=2026-12-31"))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(dates["contentRevision"], 1);
        let sess_list: serde_json::Value = client
            .get(format!("{base}/personal/v1/sessions"))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert!(!sess_list["sessions"].as_array().unwrap().is_empty());

        // Cross-origin browser mutations from untrusted public origins must be blocked with 403
        let blocked = client
            .post(format!("{base}/personal/v1/desktop/action"))
            .header("Origin", "https://evil.example")
            .json(&serde_json::json!({ "cmd": "open_data_folder", "args": {} }))
            .send().await.unwrap();
        assert_eq!(blocked.status(), axum::http::StatusCode::FORBIDDEN);

        host.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
