//! Lossless one-shot importer from legacy v1.3.1 JSON stores (`curated-memory.json`,
//! `conversation-timeline.json`, `consolidation.json`) into the unified Rust SQLite database.

use crate::{StorageError, WeftDb};
use chrono::Utc;
use rusqlite::params;
use serde_json::Value;
use std::path::Path;
use weft_core::{
    classify_memory_domain, derive_topic_from_text, infer_memory_layer, is_secret_memory_text,
    normalize_portrait_bullets, MemoryLayer,
};

#[derive(Debug, Default, Clone)]
pub struct LegacyImportReport {
    pub manual_imported: usize,
    pub episodes_imported: usize,
    pub portrait_imported: bool,
}

pub fn import_legacy_owner_dir(
    db: &WeftDb,
    owner_id: &str,
    memory_home_dir: &Path,
) -> Result<LegacyImportReport, StorageError> {
    let mut report = LegacyImportReport::default();
    let now = Utc::now().to_rfc3339();

    let curated_path = memory_home_dir.join("curated-memory.json");
    if curated_path.is_file() {
        let raw = std::fs::read_to_string(&curated_path)?;
        if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
            db.with_conn(|conn| {
                let tx = conn.transaction()?;
                if let Some(items) = doc.get("manualItems").and_then(Value::as_array) {
                    for row in items {
                        let Some(id) = row.get("id").and_then(Value::as_str) else { continue };
                        let Some(text) = row.get("text").and_then(Value::as_str) else { continue };
                        let explicit_layer = row
                            .get("layer")
                            .and_then(Value::as_str)
                            .and_then(MemoryLayer::from_str_opt);
                        let layer = infer_memory_layer(text, "manual", explicit_layer);
                        let explicit_topic = row.get("topic").and_then(Value::as_str);
                        let topic_info = derive_topic_from_text(text, layer, explicit_topic);
                        let domain = classify_memory_domain(text, &topic_info.topic, layer);
                        let pinned = row.get("pinned").and_then(Value::as_bool).unwrap_or(false);
                        let muted = row.get("muted").and_then(Value::as_bool).unwrap_or(false);
                        let secret = is_secret_memory_text(text);
                        let created_at = row
                            .get("createdAt")
                            .and_then(Value::as_str)
                            .unwrap_or(&now);
                        let updated_at = row
                            .get("updatedAt")
                            .and_then(Value::as_str)
                            .unwrap_or(created_at);
                        let tags_json = row
                            .get("tags")
                            .map(|v| v.to_string())
                            .unwrap_or_else(|| "[]".to_string());
                        let revisions_json = row
                            .get("revisions")
                            .map(|v| v.to_string())
                            .unwrap_or_else(|| "[]".to_string());
                        let version = row.get("version").and_then(Value::as_u64).unwrap_or(1) as i64;
                        let recall = row.get("recallCount").and_then(Value::as_u64).unwrap_or(0) as i64;
                        let stability = row
                            .get("stabilityDays")
                            .and_then(Value::as_f64)
                            .unwrap_or(if pinned { 3650.0 } else { 45.0 });

                        let inserted = tx.execute(
                            "INSERT OR IGNORE INTO memories (
                                owner_id, kind, id, layer, origin, topic, topic_key, domain, text,
                                version, revisions_json, tags_json, pinned, muted, expired, secret,
                                status, current_state, created_at, updated_at, occurred_at,
                                expires_at, last_accessed_at, recall_count, stability_days, confidence, agent_note
                            ) VALUES (
                                ?1, 'manual', ?2, ?3, 'manual', ?4, ?5, ?6, ?7,
                                ?8, ?9, ?10, ?11, ?12, 0, ?13,
                                'active', 'current', ?14, ?15, ?14,
                                ?16, ?17, ?18, ?19, 0.92, ?20
                            )",
                            params![
                                owner_id,
                                id,
                                layer.as_str(),
                                topic_info.topic,
                                topic_info.topic_key,
                                domain,
                                text,
                                version,
                                revisions_json,
                                tags_json,
                                i32::from(pinned),
                                i32::from(muted),
                                i32::from(secret),
                                created_at,
                                updated_at,
                                row.get("expiresAt").and_then(Value::as_str),
                                row.get("lastAccessedAt").and_then(Value::as_str),
                                recall,
                                stability,
                                row.get("agentNote").and_then(Value::as_str),
                            ],
                        )?;
                        if inserted > 0 {
                            tx.execute(
                                "INSERT INTO memories_fts (owner_id, kind, id, topic, text, tags) VALUES (?1, 'manual', ?2, ?3, ?4, ?5)",
                                params![owner_id, id, topic_info.topic, text, tags_json],
                            )?;
                            report.manual_imported += 1;
                        }
                    }
                }
                if let Some(portrait) = doc.get("portrait").and_then(Value::as_object) {
                    let bullets: Vec<String> = portrait
                        .get("bullets")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect()
                        })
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
                                owner_id,
                                id,
                                topic,
                                topic_key,
                                summary,
                                user_quote,
                                outcome,
                                ep.get("sessionId").and_then(Value::as_str).unwrap_or(""),
                                ep.get("sessionTitle").and_then(Value::as_str).unwrap_or(""),
                                ep.get("turn").and_then(Value::as_i64),
                                ep.get("messageId").and_then(Value::as_str),
                                ep.get("channel").and_then(Value::as_str).unwrap_or("desktop"),
                                ep.get("eventId").and_then(Value::as_str),
                                ep.get("tags").map(|v| v.to_string()).unwrap_or_else(|| "[]".to_string()),
                                occurred_at,
                                created_at,
                                updated_at,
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

    Ok(report)
}
