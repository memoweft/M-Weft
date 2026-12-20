//! Pure-Rust local personal host (Axum HTTP + WebSocket).
//! Serves 100% contract-compatible `/personal/v1/*` endpoints for Windows UI & Android 1.6.1+
//! plus zero-Node static asset hosting for `/personal/v1/ui/*`.

pub mod routes;

use axum::Router;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;
use tokio::net::TcpListener;
use tower_http::cors::{Any, CorsLayer};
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
            data_dir: std::env::temp_dir().join("m-weft-rust-data"),
            ui_root: None,
            ui_core_root: None,
            default_owner_id: "owner-local-default".to_string(),
        }
    }
}

pub struct AppState {
    pub db: WeftDb,
    pub memory: MemoryService,
    pub agent: Arc<AgentRuntime>,
    pub ui_root: Option<PathBuf>,
    pub ui_core_root: Option<PathBuf>,
    pub default_owner_id: String,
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
    routes::create_router(state).layer(
        CorsLayer::new()
            .allow_origin(Any)
            .allow_methods(Any)
            .allow_headers(Any),
    )
}

pub async fn start_host(config: HostConfig) -> anyhow::Result<RunningHost> {
    std::fs::create_dir_all(&config.data_dir)?;
    let db_path = config.data_dir.join("weftmate.db");
    let db = WeftDb::open(&db_path)?;
    let memory = MemoryService::new(db.clone());
    let agent = Arc::new(AgentRuntime::new(memory.clone()));

    let state = Arc::new(AppState {
        db,
        memory,
        agent,
        ui_root: config.ui_root,
        ui_core_root: config.ui_core_root,
        default_owner_id: config.default_owner_id,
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

        host.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
