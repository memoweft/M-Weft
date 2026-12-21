//! Pure-Rust M-Weft Memory Engine (SQLite WAL + FTS5 + 256-dim semantic vector recall).
//! Provides three-layer memory storage, Ebbinghaus retention & link graph, secret isolation,
//! auto-healing personal portraits, autonomous idle consolidation, and cleanup queue.

mod consolidation;
mod durable;
mod episodes;
mod search;
mod sphere;
pub mod vectors;

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;
use thiserror::Error;
use weft_core::{ConsolidationLog, ConsolidationState, MemoryLayer};
use weft_storage::{StorageError, WeftDb};

pub(crate) static EPISODE_PREFIX_STRIP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^「[^」]{1,40}」(?:中提到|说过)[:：]\s*").unwrap());
pub(crate) static SAID_PREFIX_STRIP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^说过[:：]\s*").unwrap());
pub(crate) static TRUNCATED_YEAR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^年生(?:[，,、\s]|$)").unwrap());
pub(crate) static SIM_CLEAN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"[\s，。！？,.!?、；;：:（）()【】\[\]《》「」“”"'`~～·\-—/]+"#).unwrap()
});

#[derive(Debug, Error)]
pub enum MemoryError {
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("rejected by quality gate ({code}): {message}")]
    QualityRejected { code: &'static str, message: String },
    #[error("memory item not found")]
    NotFound,
    #[error("invalid request: {0}")]
    InvalidRequest(String),
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddManualInput {
    pub text: String,
    pub layer: Option<MemoryLayer>,
    pub topic: Option<String>,
    pub pinned: Option<bool>,
    pub tags: Option<Vec<String>>,
    pub explicit: Option<bool>,
    pub source_session_id: Option<String>,
    pub source_channel: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchMemoryInput {
    pub text: Option<String>,
    pub pinned: Option<bool>,
    pub muted: Option<bool>,
    pub tags: Option<Vec<String>>,
    pub topic: Option<String>,
    pub agent_note: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordEpisodeInput {
    pub session_id: String,
    pub session_title: Option<String>,
    pub user_text: String,
    pub assistant_text: Option<String>,
    pub channel: Option<String>,
    pub occurred_at: Option<String>,
    pub event_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartCleanCandidate {
    pub id: String,
    pub kind: String,
    pub text: String,
    pub reason: String,
    pub suggested_text: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidationRunResult {
    pub report: ConsolidationLog,
    pub consolidation: ConsolidationState,
}

#[derive(Clone)]
pub struct MemoryService {
    db: WeftDb,
}

impl MemoryService {
    pub fn new(db: WeftDb) -> Self {
        Self { db }
    }

    pub fn db(&self) -> &WeftDb {
        &self.db
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use weft_core::RetentionStage;

    const OWNER: &str = "owner-rust-test-1";

    #[test]
    fn memory_engine_full_lifecycle_sphere_consolidation_and_secret_isolation() {
        let db = WeftDb::open_in_memory().unwrap();
        let svc = MemoryService::new(db);

        let m1 = svc
            .add_manual(
                OWNER,
                AddManualInput {
                    text: "2000年生，偏爱纯白克制审美与深空沉浸模式".to_string(),
                    pinned: Some(true),
                    tags: Some(vec!["偏好".to_string()]),
                    ..Default::default()
                },
            )
            .unwrap();
        let m2 = svc
            .add_manual(
                OWNER,
                AddManualInput {
                    text: "M-Weft 架构重构采用纯 Rust 引擎与 Tauri 2 桌面壳".to_string(),
                    tags: Some(vec!["工作".to_string()]),
                    ..Default::default()
                },
            )
            .unwrap();
        let m_secret = svc
            .add_manual(
                OWNER,
                AddManualInput {
                    text: "私有订阅 https://example.invalid/s/FakeTokenAbCd1234/shadowrocket"
                        .to_string(),
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(m_secret.secret);

        assert!(svc
            .record_episode(
                OWNER,
                RecordEpisodeInput {
                    session_id: "s1".to_string(),
                    user_text: "点错了，你继续".to_string(),
                    ..Default::default()
                },
            )
            .unwrap()
            .is_none());

        let ep = svc
            .record_episode(
                OWNER,
                RecordEpisodeInput {
                    session_id: "s1".to_string(),
                    session_title: Some("架构讨论".to_string()),
                    user_text: "把整个项目用 Rust 重构并在独立分支做性能对比".to_string(),
                    assistant_text: Some(
                        "## ✅ 方案\n| 模块 | 状态 |\n|---|---|\n| **weft-memory** | 完成 |"
                            .to_string(),
                    ),
                    ..Default::default()
                },
            )
            .unwrap()
            .unwrap();
        assert!(!ep.assistant_outcome.contains("|---|"));
        assert!(!ep.assistant_outcome.contains("**"));

        let sphere = svc.build_sphere(OWNER, 400, true).unwrap();
        assert_eq!(sphere.items.len(), 3);
        assert_eq!(sphere.episodes.len(), 1);
        let bullets = &sphere.portrait.as_ref().unwrap().bullets;
        assert!(bullets.iter().any(|b| b.contains("2000年生")));
        assert!(bullets.iter().all(|b| !b.contains("FakeTokenAbCd1234")));

        let hits = svc.search_memories(OWNER, "Rust", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, m2.id);

        // Semantic paraphrase recall finds white-UI preference even without exact substring
        let sem_hits = svc.search_memories(OWNER, "纯白极简界面喜好", 10).unwrap();
        assert!(!sem_hits.is_empty());
        assert_eq!(sem_hits[0].id, m1.id);

        svc.patch_item(
            OWNER,
            "manual",
            &m2.id,
            PatchMemoryInput {
                muted: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        let active = svc.activate_item(OWNER, "manual", &m2.id).unwrap();
        assert_eq!(active.retention_stage, RetentionStage::Active);
        assert!(active.recall_count >= 1);

        let cons = svc.run_consolidation_now(OWNER, true).unwrap();
        assert_eq!(cons.consolidation.logs.len(), 1);

        let q = svc
            .enqueue_cleanup(
                OWNER,
                vec![(
                    "manual".to_string(),
                    m1.id.clone(),
                    "测试节点 root / SuperSecret88!".to_string(),
                    "清理测试".to_string(),
                )],
                false,
            )
            .unwrap();
        assert_eq!(q.summary.succeeded, 1);
        assert!(!q.items[0].text_preview.contains("SuperSecret88!"));

        // Vector cleanup verified: deleted m1 is no longer indexed
        let count: i64 = svc
            .db()
            .with_conn(|c| {
                c.query_row(
                    "SELECT COUNT(*) FROM memory_vectors WHERE owner_id = ?1 AND id = ?2",
                    rusqlite::params![OWNER, m1.id],
                    |r| r.get(0),
                )
                .map_err(Into::into)
            })
            .unwrap();
        assert_eq!(count, 0);
    }
}
