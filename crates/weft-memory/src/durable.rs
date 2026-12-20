use chrono::{Duration, Utc};
use rusqlite::{params, OptionalExtension, Row};
use uuid::Uuid;
use weft_core::{
    classify_memory_domain, default_stability_days, derive_topic_from_text,
    evaluate_memory_write_gate, is_secret_memory_text, refresh_retention_metrics,
    reinforced_stability_days, strip_internal_prompt_prefixes, truncate_chars, MemoryItem,
    MemoryLifecycle, MemoryRevision, MemorySource, RetentionStage,
};

use crate::{vectors, AddManualInput, MemoryError, MemoryService, PatchMemoryInput};

impl MemoryService {
    pub(crate) fn row_to_memory(row: &Row<'_>, now_ms: i64) -> rusqlite::Result<MemoryItem> {
        let layer_s: String = row.get("layer")?;
        let layer = weft_core::MemoryLayer::from_str_opt(&layer_s)
            .unwrap_or(weft_core::MemoryLayer::Profile);
        let revisions_json: String = row.get("revisions_json")?;
        let tags_json: String = row.get("tags_json")?;
        let source_json: String = row.get("source_json")?;
        let lifecycle_json: String = row.get("lifecycle_json")?;
        let source_convs_json: String = row.get("source_conversation_ids_json")?;

        let mut item = MemoryItem {
            id: row.get("id")?,
            kind: row.get("kind")?,
            layer,
            origin: row.get("origin")?,
            topic: row.get("topic")?,
            topic_key: row.get("topic_key")?,
            domain: row.get("domain")?,
            title: String::new(),
            text: row.get("text")?,
            user_quote: row.get("user_quote")?,
            assistant_outcome: row.get("assistant_outcome")?,
            version: row.get::<_, i64>("version")?.max(1) as u32,
            revisions: serde_json::from_str(&revisions_json).unwrap_or_default(),
            tags: serde_json::from_str(&tags_json).unwrap_or_default(),
            pinned: row.get::<_, i64>("pinned")? != 0,
            muted: row.get::<_, i64>("muted")? != 0,
            expired: row.get::<_, i64>("expired")? != 0,
            secret: row.get::<_, i64>("secret")? != 0,
            status: row.get("status")?,
            current_state: row.get("current_state")?,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
            occurred_at: row.get("occurred_at")?,
            expires_at: row.get("expires_at")?,
            last_accessed_at: row.get("last_accessed_at")?,
            recall_count: row.get::<_, i64>("recall_count")?.max(0) as u32,
            stability_days: row.get("stability_days")?,
            confidence: row.get("confidence")?,
            recency: 0.5,
            strength: 0.8,
            retention_stage: RetentionStage::Active,
            agent_note: row.get("agent_note")?,
            source: serde_json::from_str(&source_json).unwrap_or_default(),
            lifecycle: serde_json::from_str(&lifecycle_json).unwrap_or_default(),
            source_count: row.get::<_, i64>("source_count")?.max(0) as u32,
            source_conversation_ids: serde_json::from_str(&source_convs_json).unwrap_or_default(),
            links: Vec::new(),
        };
        if item.muted && item.lifecycle.muted_at.is_none() {
            item.lifecycle.muted_at = Some(item.updated_at.clone());
        }
        refresh_retention_metrics(&mut item, now_ms);
        Ok(item)
    }

    pub fn add_manual(
        &self,
        owner_id: &str,
        input: AddManualInput,
    ) -> Result<MemoryItem, MemoryError> {
        let explicit = input.explicit.unwrap_or(true);
        let gate = evaluate_memory_write_gate(
            &input.text,
            input.layer,
            input.topic.as_deref(),
            explicit,
        );
        if !gate.accept {
            return Err(MemoryError::QualityRejected {
                code: gate.reason_code.unwrap_or("REJECTED"),
                message: gate
                    .reason
                    .unwrap_or_else(|| "内容不符合记忆质量要求。".to_string()),
            });
        }

        let now = Utc::now();
        let now_iso = now.to_rfc3339();
        let now_ms = now.timestamp_millis();
        let pinned = input.pinned.unwrap_or(false);
        let id = format!("man-{}", Uuid::new_v4().simple());
        let mut tags = input.tags.unwrap_or_default();
        for sug in gate.suggested_tags {
            if !tags.iter().any(|t| t == &sug) {
                tags.push(sug);
            }
        }
        tags.truncate(8);
        let domain = classify_memory_domain(&gate.normalized_text, &gate.topic, gate.layer);
        let stability = default_stability_days(gate.layer, "manual", pinned);
        let expires_at = if pinned {
            None
        } else {
            gate.default_ttl_days
                .map(|d| (now + Duration::days(d)).to_rfc3339())
        };
        let secret = gate.contains_secret || is_secret_memory_text(&gate.normalized_text);
        let source = MemorySource {
            session_id: input.source_session_id.clone(),
            session_title: None,
            message_id: None,
            channel: input.source_channel.unwrap_or_else(|| "manual".to_string()),
            captured_at: Some(now_iso.clone()),
        };
        let source_convs: Vec<String> = input.source_session_id.into_iter().collect();
        let lifecycle = MemoryLifecycle {
            expires_at: expires_at.clone(),
            ..Default::default()
        };

        let tags_json = serde_json::to_string(&tags)?;
        let source_json = serde_json::to_string(&source)?;
        let lifecycle_json = serde_json::to_string(&lifecycle)?;
        let source_convs_json = serde_json::to_string(&source_convs)?;
        let tags_fts = tags.join(" ");
        let embed_input = format!("{} {} {}", gate.topic, gate.normalized_text, tags_fts);

        self.db.with_conn(|conn| {
            vectors::ensure_vectors_table(conn)?;
            let tx = conn.transaction()?;
            tx.execute(
                "INSERT INTO memories (
                    owner_id, kind, id, layer, origin, topic, topic_key, domain, text,
                    version, revisions_json, tags_json, pinned, muted, expired, secret,
                    status, current_state, created_at, updated_at, occurred_at,
                    expires_at, last_accessed_at, recall_count, stability_days, confidence,
                    agent_note, source_json, lifecycle_json, source_count, source_conversation_ids_json
                ) VALUES (
                    ?1, 'manual', ?2, ?3, 'manual', ?4, ?5, ?6, ?7,
                    1, '[]', ?8, ?9, 0, 0, ?10,
                    'active', 'current', ?11, ?11, ?11,
                    ?12, NULL, 0, ?13, ?14,
                    NULL, ?15, ?16, ?17, ?18
                )",
                params![
                    owner_id,
                    id,
                    gate.layer.as_str(),
                    gate.topic,
                    gate.topic_key,
                    domain,
                    gate.normalized_text,
                    tags_json,
                    i32::from(pinned),
                    i32::from(secret),
                    now_iso,
                    expires_at,
                    stability,
                    if pinned { 0.98 } else { 0.92 },
                    source_json,
                    lifecycle_json,
                    source_convs.len() as i64,
                    source_convs_json,
                ],
            )?;
            tx.execute(
                "INSERT INTO memories_fts (owner_id, kind, id, topic, text, tags) VALUES (?1, 'manual', ?2, ?3, ?4, ?5)",
                params![owner_id, id, gate.topic, gate.normalized_text, tags_fts],
            )?;
            vectors::upsert_memory_vector(&tx, owner_id, "manual", &id, &embed_input, &now_iso);
            tx.commit()?;
            Ok(())
        })?;

        self.get_item(owner_id, "manual", &id, now_ms)?
            .ok_or(MemoryError::NotFound)
    }

    pub fn get_item(
        &self,
        owner_id: &str,
        kind: &str,
        id: &str,
        now_ms: i64,
    ) -> Result<Option<MemoryItem>, MemoryError> {
        let out = self.db.with_conn(|conn| {
            let row = conn
                .query_row(
                    "SELECT * FROM memories WHERE owner_id = ?1 AND kind = ?2 AND id = ?3",
                    params![owner_id, kind, id],
                    |r| Self::row_to_memory(r, now_ms),
                )
                .optional()?;
            Ok(row)
        })?;
        Ok(out)
    }

    pub fn list_durable_items(
        &self,
        owner_id: &str,
        limit: usize,
        now_ms: i64,
    ) -> Result<Vec<MemoryItem>, MemoryError> {
        let mut items = self.db.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT * FROM memories WHERE owner_id = ?1 AND kind != 'episode' ORDER BY pinned DESC, updated_at DESC LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![owner_id, limit as i64], |r| {
                Self::row_to_memory(r, now_ms)
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })?;
        items.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then_with(|| b.strength.total_cmp(&a.strength))
                .then_with(|| b.updated_at.cmp(&a.updated_at))
        });
        Ok(items)
    }

    pub fn patch_item(
        &self,
        owner_id: &str,
        kind: &str,
        id: &str,
        patch: PatchMemoryInput,
    ) -> Result<MemoryItem, MemoryError> {
        let now = Utc::now();
        let now_iso = now.to_rfc3339();
        let now_ms = now.timestamp_millis();
        let mut item = self
            .get_item(owner_id, kind, id, now_ms)?
            .ok_or(MemoryError::NotFound)?;

        if let Some(new_text) = patch.text {
            let clean = strip_internal_prompt_prefixes(&new_text);
            if clean.is_empty() {
                return Err(MemoryError::InvalidRequest(
                    "text cannot be empty".to_string(),
                ));
            }
            if clean != item.text {
                item.revisions.push(MemoryRevision {
                    version: item.version,
                    text: item.text.clone(),
                    updated_at: item.updated_at.clone(),
                    reason: "edited".to_string(),
                });
                if item.revisions.len() > 20 {
                    item.revisions.drain(0..(item.revisions.len() - 20));
                }
                item.version += 1;
                item.text = clean;
                item.secret = is_secret_memory_text(&item.text);
                item.domain = classify_memory_domain(&item.text, &item.topic, item.layer);
            }
        }
        if let Some(pinned) = patch.pinned {
            item.pinned = pinned;
            if pinned {
                item.stability_days = 3650.0;
                item.expires_at = None;
                item.lifecycle.expires_at = None;
            }
        }
        if let Some(muted) = patch.muted {
            item.muted = muted;
            item.lifecycle.muted_at = if muted { Some(now_iso.clone()) } else { None };
        }
        if let Some(tags) = patch.tags {
            item.tags = tags;
        }
        if let Some(topic) = patch.topic {
            let info = derive_topic_from_text(&item.text, item.layer, Some(&topic));
            item.topic = info.topic;
            item.topic_key = info.topic_key;
        }
        if let Some(note) = patch.agent_note {
            item.agent_note = if note.trim().is_empty() {
                None
            } else {
                Some(truncate_chars(note.trim(), 160))
            };
        }
        item.updated_at = now_iso;
        refresh_retention_metrics(&mut item, now_ms);

        let rev_json = serde_json::to_string(&item.revisions)?;
        let tags_json = serde_json::to_string(&item.tags)?;
        let life_json = serde_json::to_string(&item.lifecycle)?;
        let tags_fts = item.tags.join(" ");
        let embed_input = format!("{} {} {}", item.topic, item.text, tags_fts);

        self.db.with_conn(|conn| {
            vectors::ensure_vectors_table(conn)?;
            let tx = conn.transaction()?;
            tx.execute(
                "UPDATE memories SET
                    text = ?4, topic = ?5, topic_key = ?6, domain = ?7,
                    version = ?8, revisions_json = ?9, tags_json = ?10,
                    pinned = ?11, muted = ?12, secret = ?13, updated_at = ?14,
                    expires_at = ?15, stability_days = ?16, agent_note = ?17,
                    lifecycle_json = ?18
                 WHERE owner_id = ?1 AND kind = ?2 AND id = ?3",
                params![
                    owner_id,
                    kind,
                    id,
                    item.text,
                    item.topic,
                    item.topic_key,
                    item.domain,
                    item.version as i64,
                    rev_json,
                    tags_json,
                    i32::from(item.pinned),
                    i32::from(item.muted),
                    i32::from(item.secret),
                    item.updated_at,
                    item.expires_at,
                    item.stability_days,
                    item.agent_note,
                    life_json,
                ],
            )?;
            tx.execute(
                "DELETE FROM memories_fts WHERE owner_id = ?1 AND kind = ?2 AND id = ?3",
                params![owner_id, kind, id],
            )?;
            tx.execute(
                "INSERT INTO memories_fts (owner_id, kind, id, topic, text, tags) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![owner_id, kind, id, item.topic, item.text, tags_fts],
            )?;
            vectors::upsert_memory_vector(&tx, owner_id, kind, id, &embed_input, &item.updated_at);
            tx.commit()?;
            Ok(())
        })?;

        Ok(item)
    }

    pub fn activate_item(
        &self,
        owner_id: &str,
        kind: &str,
        id: &str,
    ) -> Result<MemoryItem, MemoryError> {
        let now = Utc::now();
        let now_iso = now.to_rfc3339();
        let now_ms = now.timestamp_millis();
        let mut item = self
            .get_item(owner_id, kind, id, now_ms)?
            .ok_or(MemoryError::NotFound)?;

        item.muted = false;
        item.expired = false;
        item.lifecycle.muted_at = None;
        item.lifecycle.archived_at = None;
        item.recall_count += 1;
        item.stability_days = reinforced_stability_days(
            item.stability_days,
            item.recall_count,
            item.layer,
            &item.origin,
        );
        item.last_accessed_at = Some(now_iso.clone());
        item.updated_at = now_iso;
        refresh_retention_metrics(&mut item, now_ms);

        let life_json = serde_json::to_string(&item.lifecycle)?;
        self.db.with_conn(|conn| {
            conn.execute(
                "UPDATE memories SET muted = 0, expired = 0, recall_count = ?4, stability_days = ?5, last_accessed_at = ?6, updated_at = ?7, lifecycle_json = ?8 WHERE owner_id = ?1 AND kind = ?2 AND id = ?3",
                params![
                    owner_id,
                    kind,
                    id,
                    item.recall_count as i64,
                    item.stability_days,
                    item.last_accessed_at,
                    item.updated_at,
                    life_json,
                ],
            )?;
            Ok(())
        })?;
        Ok(item)
    }

    pub fn restore_revision(
        &self,
        owner_id: &str,
        id: &str,
        target_version: u32,
    ) -> Result<MemoryItem, MemoryError> {
        let now_ms = Utc::now().timestamp_millis();
        let item = self
            .get_item(owner_id, "manual", id, now_ms)?
            .ok_or(MemoryError::NotFound)?;
        let rev = item
            .revisions
            .iter()
            .find(|r| r.version == target_version)
            .ok_or(MemoryError::NotFound)?
            .clone();
        self.patch_item(
            owner_id,
            "manual",
            id,
            PatchMemoryInput {
                text: Some(rev.text),
                agent_note: Some(format!("已回滚至 v{target_version}")),
                ..Default::default()
            },
        )
    }

    pub fn delete_item(&self, owner_id: &str, kind: &str, id: &str) -> Result<bool, MemoryError> {
        if kind == "episode" {
            return self.delete_episode(owner_id, id);
        }
        let removed = self.db.with_conn(|conn| {
            vectors::ensure_vectors_table(conn)?;
            let tx = conn.transaction()?;
            let n = tx.execute(
                "DELETE FROM memories WHERE owner_id = ?1 AND kind = ?2 AND id = ?3",
                params![owner_id, kind, id],
            )?;
            tx.execute(
                "DELETE FROM memories_fts WHERE owner_id = ?1 AND kind = ?2 AND id = ?3",
                params![owner_id, kind, id],
            )?;
            vectors::delete_memory_vector(&tx, owner_id, kind, id);
            tx.commit()?;
            Ok(n > 0)
        })?;
        Ok(removed)
    }
}
