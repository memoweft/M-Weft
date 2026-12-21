//! Importer for legacy `memoweft/memoweft.sqlite3` cognition, relationship, world_event,
//! and evidence rows into the unified Rust SQLite database.

use crate::legacy_import::{insert_memory_row, LegacyImportReport};
use crate::{StorageError, WeftDb};
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::path::Path;
use weft_core::MemoryLayer;

pub(crate) fn import_memoweft_sqlite(
    db: &WeftDb,
    owner_id: &str,
    sqlite_path: &Path,
    annotations: &Map<String, Value>,
    now: &str,
    report: &mut LegacyImportReport,
) -> Result<(), StorageError> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(src) = Connection::open_with_flags(sqlite_path, flags) else {
        return Ok(());
    };

    let mut deleted_keys: HashSet<String> = HashSet::new();
    if let Ok(mut stmt) = src.prepare("SELECT object_kind, item_id FROM world_delete_marker") {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        }) {
            for row in rows.flatten() {
                deleted_keys.insert(format!("{}:{}", row.0, row.1));
            }
        }
    }

    let mut mem_rows: Vec<(String, String, String, f64, bool, String, String, String)> = Vec::new();
    if let Ok(mut stmt) = src.prepare(
        "SELECT id, content, content_type, confidence, muted_at, created_at, updated_at
         FROM cognition WHERE invalid_at IS NULL AND archived_at IS NULL",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3).unwrap_or(80),
                r.get::<_, Option<String>>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
            ))
        }) {
            for (id, content, ctype, conf, muted_at, created_at, updated_at) in rows.flatten() {
                if content.trim().is_empty() || deleted_keys.contains(&format!("cognition:{id}")) {
                    continue;
                }
                let kind = if ctype == "preference" { "preference" } else { "cognition" };
                let conf_f = ((conf.clamp(10, 100)) as f64) / 100.0;
                mem_rows.push((
                    kind.to_string(),
                    id,
                    content,
                    conf_f,
                    muted_at.is_some(),
                    created_at.clone(),
                    updated_at,
                    created_at,
                ));
            }
        }
    }
    if let Ok(mut stmt) = src.prepare(
        "SELECT id, content, confidence, created_at, updated_at FROM relationship WHERE invalid_at IS NULL",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2).unwrap_or(80),
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        }) {
            for (id, content, conf, created_at, updated_at) in rows.flatten() {
                if content.trim().is_empty() || deleted_keys.contains(&format!("relationship:{id}")) {
                    continue;
                }
                let conf_f = ((conf.clamp(10, 100)) as f64) / 100.0;
                mem_rows.push((
                    "relationship".to_string(),
                    id,
                    content,
                    conf_f,
                    false,
                    created_at.clone(),
                    updated_at,
                    created_at,
                ));
            }
        }
    }
    if let Ok(mut stmt) = src.prepare(
        "SELECT id, content, confidence, occurred_at, created_at, updated_at FROM world_event WHERE invalid_at IS NULL",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2).unwrap_or(80),
                r.get::<_, Option<String>>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
            ))
        }) {
            for (id, content, conf, occurred_at, created_at, updated_at) in rows.flatten() {
                if content.trim().is_empty() || deleted_keys.contains(&format!("world_event:{id}")) {
                    continue;
                }
                let conf_f = ((conf.clamp(10, 100)) as f64) / 100.0;
                let occ = occurred_at.unwrap_or_else(|| created_at.clone());
                mem_rows.push((
                    "world_event".to_string(),
                    id,
                    content,
                    conf_f,
                    false,
                    created_at,
                    updated_at,
                    occ,
                ));
            }
        }
    }

    let mut ev_rows: Vec<(String, String, String, String, String)> = Vec::new();
    if let Ok(mut stmt) = src.prepare(
        "SELECT id, summary, raw_content, occurred_at, recorded_at FROM evidence
         WHERE deleted_at IS NULL ORDER BY occurred_at DESC LIMIT 300",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        }) {
            for r in rows.flatten() {
                if !r.1.trim().is_empty() || !r.2.trim().is_empty() {
                    ev_rows.push(r);
                }
            }
        }
    }

    db.with_conn(|conn| {
        let tx = conn.transaction()?;
        for (kind, id, content, conf, muted_row, created_at, updated_at, occurred_at) in &mem_rows {
            let ann = annotations
                .get(&format!("cognition:{id}"))
                .or_else(|| annotations.get(&format!("{kind}:{id}")))
                .and_then(Value::as_object);
            let pinned = ann.and_then(|a| a.get("pinned")).and_then(Value::as_bool).unwrap_or(false);
            let muted = *muted_row || ann.and_then(|a| a.get("muted")).and_then(Value::as_bool).unwrap_or(false);
            let explicit_layer = ann
                .and_then(|a| a.get("layer"))
                .and_then(Value::as_str)
                .and_then(MemoryLayer::from_str_opt);
            let explicit_topic = ann.and_then(|a| a.get("topic")).and_then(Value::as_str);
            let tags_json = ann.and_then(|a| a.get("tags")).map(|v| v.to_string()).unwrap_or_else(|| "[]".to_string());
            let recall = ann.and_then(|a| a.get("recallCount")).and_then(Value::as_i64).unwrap_or(0);
            let stability = ann
                .and_then(|a| a.get("stabilityDays"))
                .and_then(Value::as_f64)
                .unwrap_or(if pinned { 3650.0 } else { 45.0 });
            let expires_at = ann.and_then(|a| a.get("expiresAt")).and_then(Value::as_str);
            let last_accessed = ann.and_then(|a| a.get("lastAccessedAt")).and_then(Value::as_str);
            let agent_note = ann.and_then(|a| a.get("agentNote")).and_then(Value::as_str);

            if insert_memory_row(
                &tx, owner_id, kind, id, "core", content, explicit_layer, explicit_topic,
                pinned, muted, &tags_json, "[]", 1, recall, stability, *conf,
                created_at, updated_at, occurred_at, expires_at, last_accessed, agent_note,
            )? {
                report.core_memories_imported += 1;
            }
        }

        for (id, summary, raw_content, occurred_at, recorded_at) in &ev_rows {
            let sum_text = if summary.trim().is_empty() {
                raw_content.chars().take(160).collect::<String>()
            } else {
                summary.clone()
            };
            let quote = raw_content.chars().take(400).collect::<String>();
            let occ = if occurred_at.trim().is_empty() { now } else { occurred_at.as_str() };
            let rec = if recorded_at.trim().is_empty() { occ } else { recorded_at.as_str() };
            let ep_id = format!("ev-legacy-{id}");
            let inserted = tx.execute(
                "INSERT OR IGNORE INTO episodes (
                    owner_id, id, topic, topic_key, summary, user_quote, assistant_outcome,
                    session_id, session_title, turn, message_id, channel, event_id, tags_json,
                    occurred_at, created_at, updated_at, expires_at
                ) VALUES (?1,?2,'对话记忆','episode:legacy',?3,?4,'','','',NULL,NULL,'desktop',?5,'[]',?6,?7,?7,NULL)",
                params![owner_id, ep_id, sum_text, quote, id, occ, rec],
            )?;
            if inserted > 0 {
                tx.execute(
                    "INSERT INTO episodes_fts (owner_id, id, topic, summary, user_quote, assistant_outcome)
                     VALUES (?1,?2,'对话记忆',?3,?4,'')",
                    params![owner_id, ep_id, sum_text, quote],
                )?;
                report.episodes_imported += 1;
            }
        }
        tx.commit()?;
        Ok(())
    })?;
    Ok(())
}
