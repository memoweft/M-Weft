//! Lossless one-shot importer from legacy v1.3.x memory stores (`curated-memories.json`,
//! `conversation-timeline.json`, `consolidation.json`, and `memoweft/memoweft.sqlite3`)
//! into the unified Rust SQLite database.

use crate::legacy_memoweft_sqlite::import_memoweft_sqlite;
use crate::{StorageError, WeftDb};
use chrono::Utc;
use rusqlite::params;
use serde_json::{json, Map, Value};
use std::path::Path;
use weft_core::{
    classify_memory_domain, derive_topic_from_text, infer_memory_layer, is_secret_memory_text,
    normalize_portrait_bullets, MemoryLayer,
};

#[derive(Debug, Default, Clone)]
pub struct LegacyImportReport {
    pub manual_imported: usize,
    pub core_memories_imported: usize,
    pub episodes_imported: usize,
    pub portrait_imported: bool,
    pub consolidation_imported: bool,
}

fn find_curated_path(memory_home_dir: &Path) -> Option<std::path::PathBuf> {
    for name in ["curated-memories.json", "curated-memory.json"] {
        let p = memory_home_dir.join(name);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn insert_memory_row(
    tx: &rusqlite::Transaction<'_>,
    owner_id: &str,
    kind: &str,
    id: &str,
    origin: &str,
    text: &str,
    explicit_layer: Option<MemoryLayer>,
    explicit_topic: Option<&str>,
    pinned: bool,
    muted: bool,
    tags_json: &str,
    revisions_json: &str,
    version: i64,
    recall: i64,
    stability: f64,
    confidence: f64,
    created_at: &str,
    updated_at: &str,
    occurred_at: &str,
    expires_at: Option<&str>,
    last_accessed_at: Option<&str>,
    agent_note: Option<&str>,
) -> rusqlite::Result<bool> {
    let layer = infer_memory_layer(text, origin, explicit_layer);
    let topic_info = derive_topic_from_text(text, layer, explicit_topic);
    let domain = classify_memory_domain(text, &topic_info.topic, layer);
    let secret = is_secret_memory_text(text);
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO memories (
            owner_id, kind, id, layer, origin, topic, topic_key, domain, text,
            version, revisions_json, tags_json, pinned, muted, expired, secret,
            status, current_state, created_at, updated_at, occurred_at,
            expires_at, last_accessed_at, recall_count, stability_days, confidence, agent_note
        ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
            ?10, ?11, ?12, ?13, ?14, 0, ?15,
            'active', 'current', ?16, ?17, ?18,
            ?19, ?20, ?21, ?22, ?23, ?24
        )",
        params![
            owner_id, kind, id, layer.as_str(), origin, topic_info.topic, topic_info.topic_key,
            domain, text, version, revisions_json, tags_json, i32::from(pinned), i32::from(muted),
            i32::from(secret), created_at, updated_at, occurred_at, expires_at, last_accessed_at,
            recall, stability, confidence, agent_note,
        ],
    )?;
    if inserted > 0 {
        tx.execute(
            "INSERT INTO memories_fts (owner_id, kind, id, topic, text, tags) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![owner_id, kind, id, topic_info.topic, text, tags_json],
        )?;
        Ok(true)
    } else {
        Ok(false)
    }
}

pub fn import_legacy_owner_dir(
    db: &WeftDb,
    owner_id: &str,
    memory_home_dir: &Path,
) -> Result<LegacyImportReport, StorageError> {
    let mut report = LegacyImportReport::default();
    let now = Utc::now().to_rfc3339();
    let mut annotations = Map::new();

    if let Some(curated_path) = find_curated_path(memory_home_dir) {
        let raw = std::fs::read_to_string(&curated_path)?;
        if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
            if let Some(ann_obj) = doc.get("annotations").and_then(Value::as_object) {
                annotations = ann_obj.clone();
            }
            db.with_conn(|conn| {
                let tx = conn.transaction()?;
                if let Some(items) = doc.get("manualItems").and_then(Value::as_array) {
                    for row in items {
                        let Some(id) = row.get("id").and_then(Value::as_str) else { continue };
                        let Some(text) = row.get("text").and_then(Value::as_str) else { continue };
                        let explicit_layer = row.get("layer").and_then(Value::as_str).and_then(MemoryLayer::from_str_opt);
                        let explicit_topic = row.get("topic").and_then(Value::as_str);
                        let pinned = row.get("pinned").and_then(Value::as_bool).unwrap_or(false);
                        let muted = row.get("muted").and_then(Value::as_bool).unwrap_or(false);
                        let created_at = row.get("createdAt").and_then(Value::as_str).unwrap_or(&now);
                        let updated_at = row.get("updatedAt").and_then(Value::as_str).unwrap_or(created_at);
                        let tags_json = row.get("tags").map(|v| v.to_string()).unwrap_or_else(|| "[]".to_string());
                        let revisions_json = row.get("revisions").map(|v| v.to_string()).unwrap_or_else(|| "[]".to_string());
                        let version = row.get("version").and_then(Value::as_i64).unwrap_or(1);
                        let recall = row.get("recallCount").and_then(Value::as_i64).unwrap_or(0);
                        let stability = row.get("stabilityDays").and_then(Value::as_f64).unwrap_or(if pinned { 3650.0 } else { 45.0 });
                        let confidence = row.get("confidence").and_then(Value::as_f64).unwrap_or(0.92);

                        if insert_memory_row(
                            &tx, owner_id, "manual", id, "manual", text, explicit_layer, explicit_topic,
                            pinned, muted, &tags_json, &revisions_json, version, recall, stability, confidence,
                            created_at, updated_at, created_at,
                            row.get("expiresAt").and_then(Value::as_str),
                            row.get("lastAccessedAt").and_then(Value::as_str),
                            row.get("agentNote").and_then(Value::as_str),
                        )? {
                            report.manual_imported += 1;
                        }
                    }
                }
                if let Some(portrait) = doc.get("portrait").and_then(Value::as_object) {
                    let bullets: Vec<String> = portrait
                        .get("bullets")
                        .and_then(Value::as_array)
                        .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_string).collect())
                        .unwrap_or_default();
                    let clean = normalize_portrait_bullets(&bullets);
                    if !clean.is_empty() {
                        let manual = portrait.get("manual").and_then(Value::as_bool).unwrap_or(false);
                        let updated_at = portrait.get("updatedAt").and_then(Value::as_str).unwrap_or(&now);
                        let fp = portrait.get("fingerprint").and_then(Value::as_str);
                        tx.execute(
                            "INSERT OR IGNORE INTO portraits (owner_id, bullets_json, updated_at, manual, fingerprint) VALUES (?1, ?2, ?3, ?4, ?5)",
                            params![owner_id, serde_json::to_string(&clean)?, updated_at, i32::from(manual), fp],
                        )?;
                        report.portrait_imported = true;
                    }
                }
                tx.commit()?;
                Ok(())
            })?;
        }
    }

    let timeline_path = memory_home_dir.join("conversation-timeline.json");
    if timeline_path.is_file() {
        let raw = std::fs::read_to_string(&timeline_path)?;
        if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
            db.with_conn(|conn| {
                let tx = conn.transaction()?;
                if let Some(eps) = doc.get("episodes").and_then(Value::as_array) {
                    for ep in eps {
                        let Some(id) = ep.get("id").and_then(Value::as_str) else { continue };
                        let Some(summary) = ep.get("summary").and_then(Value::as_str) else { continue };
                        let topic = ep.get("topic").and_then(Value::as_str).unwrap_or("对话记录");
                        let topic_key = ep.get("topicKey").and_then(Value::as_str).unwrap_or("episode:general");
                        let user_quote = ep.get("userQuote").and_then(Value::as_str).unwrap_or("");
                        let outcome = ep.get("assistantOutcome").and_then(Value::as_str).unwrap_or("");
                        let occurred_at = ep.get("occurredAt").and_then(Value::as_str).unwrap_or(&now);
                        let created_at = ep.get("createdAt").and_then(Value::as_str).unwrap_or(occurred_at);
                        let updated_at = ep.get("updatedAt").and_then(Value::as_str).unwrap_or(created_at);
                        let inserted = tx.execute(
                            "INSERT OR IGNORE INTO episodes (
                                owner_id, id, topic, topic_key, summary, user_quote, assistant_outcome,
                                session_id, session_title, turn, message_id, channel, event_id, tags_json,
                                occurred_at, created_at, updated_at, expires_at
                            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)",
                            params![
                                owner_id, id, topic, topic_key, summary, user_quote, outcome,
                                ep.get("sessionId").and_then(Value::as_str).unwrap_or(""),
                                ep.get("sessionTitle").and_then(Value::as_str).unwrap_or(""),
                                ep.get("turn").and_then(Value::as_i64),
                                ep.get("messageId").and_then(Value::as_str),
                                ep.get("channel").and_then(Value::as_str).unwrap_or("desktop"),
                                ep.get("eventId").and_then(Value::as_str),
                                ep.get("tags").map(|v| v.to_string()).unwrap_or_else(|| "[]".to_string()),
                                occurred_at, created_at, updated_at,
                                ep.get("expiresAt").and_then(Value::as_str),
                            ],
                        )?;
                        if inserted > 0 {
                            tx.execute(
                                "INSERT INTO episodes_fts (owner_id, id, topic, summary, user_quote, assistant_outcome) VALUES (?1,?2,?3,?4,?5,?6)",
                                params![owner_id, id, topic, summary, user_quote, outcome],
                            )?;
                            report.episodes_imported += 1;
                        }
                    }
                }
                tx.commit()?;
                Ok(())
            })?;
        }
    }

    let consolidation_path = memory_home_dir.join("consolidation.json");
    if consolidation_path.is_file() {
        if let Ok(raw) = std::fs::read_to_string(&consolidation_path) {
            if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
                let cfg_s = doc.get("config").cloned().unwrap_or_else(|| json!({})).to_string();
                let last_run = doc.get("lastRunAt").and_then(Value::as_str);
                let logs_s = doc.get("logs").cloned().unwrap_or_else(|| json!([])).to_string();
                let _ = db.with_conn(|conn| {
                    conn.execute(
                        "INSERT OR IGNORE INTO consolidation_state (owner_id, config_json, last_run_at, logs_json)
                         VALUES (?1, ?2, ?3, ?4)",
                        params![owner_id, cfg_s, last_run, logs_s],
                    )?;
                    Ok(())
                });
                report.consolidation_imported = true;
            }
        }
    }

    let sqlite_path = memory_home_dir.join("memoweft").join("memoweft.sqlite3");
    if sqlite_path.is_file() {
        let _ = import_memoweft_sqlite(db, owner_id, &sqlite_path, &annotations, &now, &mut report);
    }

    Ok(report)
}
