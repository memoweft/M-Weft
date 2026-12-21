//! Unified SQLite (WAL + FTS5) persistence layer for M-Weft Rust architecture.
//! Replaces fragmented per-owner JSON files and the 298 MB Python MemoWeft Core storage backend.

pub mod legacy_import;
mod legacy_memoweft_sqlite;
pub mod legacy_v13_migrate;
mod legacy_v13_sessions;

use rusqlite::{Connection, OpenFlags};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("lock poisoned")]
    LockPoisoned,
}

#[derive(Clone)]
pub struct WeftDb {
    path: PathBuf,
    conn: Arc<Mutex<Connection>>,
}

const SCHEMA_SQL: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS memories (
    owner_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    layer TEXT NOT NULL,
    origin TEXT NOT NULL,
    topic TEXT NOT NULL,
    topic_key TEXT NOT NULL,
    domain TEXT NOT NULL,
    text TEXT NOT NULL,
    user_quote TEXT NOT NULL DEFAULT '',
    assistant_outcome TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    revisions_json TEXT NOT NULL DEFAULT '[]',
    tags_json TEXT NOT NULL DEFAULT '[]',
    pinned INTEGER NOT NULL DEFAULT 0,
    muted INTEGER NOT NULL DEFAULT 0,
    expired INTEGER NOT NULL DEFAULT 0,
    secret INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    current_state TEXT NOT NULL DEFAULT 'current',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    expires_at TEXT,
    last_accessed_at TEXT,
    recall_count INTEGER NOT NULL DEFAULT 0,
    stability_days REAL NOT NULL DEFAULT 26.0,
    confidence REAL NOT NULL DEFAULT 0.85,
    agent_note TEXT,
    source_json TEXT NOT NULL DEFAULT '{}',
    lifecycle_json TEXT NOT NULL DEFAULT '{}',
    source_count INTEGER NOT NULL DEFAULT 0,
    source_conversation_ids_json TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (owner_id, kind, id)
);

CREATE INDEX IF NOT EXISTS idx_memories_owner_layer
    ON memories (owner_id, layer, pinned DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memories_owner_topic
    ON memories (owner_id, topic_key);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    owner_id UNINDEXED,
    kind UNINDEXED,
    id UNINDEXED,
    topic,
    text,
    tags,
    tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS episodes (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    topic TEXT NOT NULL,
    topic_key TEXT NOT NULL,
    summary TEXT NOT NULL,
    user_quote TEXT NOT NULL DEFAULT '',
    assistant_outcome TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL DEFAULT '',
    session_title TEXT NOT NULL DEFAULT '',
    turn INTEGER,
    message_id TEXT,
    channel TEXT NOT NULL DEFAULT 'desktop',
    event_id TEXT,
    tags_json TEXT NOT NULL DEFAULT '[]',
    occurred_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT,
    PRIMARY KEY (owner_id, id)
);

CREATE INDEX IF NOT EXISTS idx_episodes_owner_time
    ON episodes (owner_id, occurred_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(
    owner_id UNINDEXED,
    id UNINDEXED,
    topic,
    summary,
    user_quote,
    assistant_outcome,
    tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS portraits (
    owner_id TEXT PRIMARY KEY,
    bullets_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT,
    manual INTEGER NOT NULL DEFAULT 0,
    fingerprint TEXT
);

CREATE TABLE IF NOT EXISTS consolidation_state (
    owner_id TEXT PRIMARY KEY,
    config_json TEXT NOT NULL,
    last_run_at TEXT,
    logs_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS cleanup_queue (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    status TEXT NOT NULL,
    text_preview TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    delete_conversation_snippets INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, id)
);

CREATE TABLE IF NOT EXISTS conversations (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    workspace_path TEXT,
    model_id TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, id)
);

CREATE INDEX IF NOT EXISTS idx_conversations_owner_updated
    ON conversations (owner_id, archived, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
    owner_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    reasoning TEXT NOT NULL DEFAULT '',
    tool_calls_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, conversation_id, id)
);

CREATE INDEX IF NOT EXISTS idx_messages_conv_time
    ON messages (owner_id, conversation_id, created_at ASC);

CREATE TABLE IF NOT EXISTS kv_settings (
    owner_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, key)
);

CREATE TABLE IF NOT EXISTS profiles (
    owner_id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    display_name TEXT NOT NULL,
    preferred_call_name TEXT NOT NULL DEFAULT '',
    bio TEXT NOT NULL DEFAULT '',
    avatar_data TEXT,
    profile_revision INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
    owner_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    name TEXT NOT NULL,
    platform TEXT NOT NULL DEFAULT 'windows',
    auth_kind TEXT NOT NULL DEFAULT 'desktop',
    revoked INTEGER NOT NULL DEFAULT 0,
    enrolled_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, device_id)
);

CREATE TABLE IF NOT EXISTS projects (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, project_id)
);

CREATE TABLE IF NOT EXISTS sessions (
    owner_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'side',
    title TEXT NOT NULL DEFAULT '',
    project_id TEXT,
    model_profile_id TEXT,
    approval_mode TEXT NOT NULL DEFAULT 'auto',
    deep_thinking INTEGER NOT NULL DEFAULT 0,
    thinking_effort TEXT NOT NULL DEFAULT 'off',
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    unread INTEGER NOT NULL DEFAULT 0,
    running INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    content_revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_sessions_owner_updated
    ON sessions (owner_id, archived, pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS session_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    data_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_events_session_seq
    ON session_events (owner_id, session_id, seq ASC);

CREATE INDEX IF NOT EXISTS idx_session_events_chat_seq
    ON session_events (owner_id, chat_id, seq ASC);

CREATE TABLE IF NOT EXISTS model_services (
    owner_id TEXT NOT NULL,
    service_id TEXT NOT NULL,
    name TEXT NOT NULL,
    provider TEXT NOT NULL,
    base_url TEXT NOT NULL,
    api_key_sealed TEXT NOT NULL DEFAULT '',
    models_json TEXT NOT NULL DEFAULT '[]',
    selected_model_id TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, service_id)
);

CREATE TABLE IF NOT EXISTS commands (
    owner_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    session_id TEXT,
    state TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    result_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, command_id)
);

CREATE INDEX IF NOT EXISTS idx_commands_owner_request
    ON commands (owner_id, request_id);

CREATE TABLE IF NOT EXISTS health_metrics (
    owner_id TEXT NOT NULL,
    day TEXT NOT NULL,
    metric_id TEXT NOT NULL,
    value REAL NOT NULL,
    low REAL,
    high REAL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, day, metric_id)
);

CREATE TABLE IF NOT EXISTS sync_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL,
    device_id TEXT NOT NULL DEFAULT '',
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_events_owner_seq
    ON sync_events (owner_id, seq ASC);
"#;

impl WeftDb {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, StorageError> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )?;
        conn.execute_batch(SCHEMA_SQL)?;
        Ok(Self {
            path,
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn open_in_memory() -> Result<Self, StorageError> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(SCHEMA_SQL)?;
        Ok(Self {
            path: PathBuf::from(":memory:"),
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn lock(&self) -> Result<MutexGuard<'_, Connection>, StorageError> {
        self.conn.lock().map_err(|_| StorageError::LockPoisoned)
    }

    pub fn with_conn<T, F>(&self, f: F) -> Result<T, StorageError>
    where
        F: FnOnce(&mut Connection) -> Result<T, StorageError>,
    {
        let mut guard = self.lock()?;
        f(&mut guard)
    }

    pub fn integrity_check(&self) -> Result<bool, StorageError> {
        self.with_conn(|conn| {
            let status: String = conn.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
            Ok(status.eq_ignore_ascii_case("ok"))
        })
    }

    pub fn checkpoint_wal(&self) -> Result<(), StorageError> {
        self.with_conn(|conn| {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initializes_sqlite_schema_and_fts5() {
        let db = WeftDb::open_in_memory().unwrap();
        db.with_conn(|conn| {
            let count: i64 = conn.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type IN ('table','virtual table') AND name IN ('memories','memories_fts','episodes','episodes_fts','conversations','messages')",
                [],
                |r| r.get(0),
            )?;
            assert!(count >= 4);
            Ok(())
        })
        .unwrap();
    }
}
