//! Pure-Rust MemoWeft Memory Engine (replaces the 298 MB Python memory-runtime + Node personal-memory).
//! Provides SQLite WAL + FTS5 storage, three-layer memory model, Ebbinghaus retention & link graph,
//! secret isolation, auto-healing personal portraits, autonomous idle consolidation, and cleanup queue.

use chrono::{Duration, Utc};
use regex::Regex;
use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use thiserror::Error;
use uuid::Uuid;
use weft_core::crypto::sha256_hex;
use weft_core::{
    assess_memory_quality, build_memory_links, classify_memory_domain, compute_companion_stats,
    contains_secret_material, default_stability_days, derive_star_title, derive_topic_from_text,
    evaluate_memory_write_gate, is_ephemeral_status_chatter, is_isolated_url,
    is_secret_memory_text, mask_secret_text, normalize_portrait_bullets, refresh_retention_metrics,
    reinforced_stability_days, strip_internal_prompt_prefixes, strip_markdown_for_summary,
    strip_reference_file_excerpts, truncate_chars, CleanupQueueItem, CleanupQueueSnapshot,
    CleanupQueueSummary, ConsolidationLog, ConsolidationState,
    ConsolidationStats, MemoryItem, MemoryLayer, MemoryLifecycle, MemoryPortrait, MemoryRevision,
    MemorySource, MemorySphereResponse, RetentionStage, EPISODE_DEFAULT_TTL_DAYS, EPISODE_MAX_CHARS,
};
use weft_storage::{StorageError, WeftDb};

static EPISODE_PREFIX_STRIP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^「[^」]{1,40}」(?:中提到|说过)[:：]\s*").unwrap());
static SAID_PREFIX_STRIP_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^说过[:：]\s*").unwrap());
static TRUNCATED_YEAR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^年生(?:[，,、\s]|$)").unwrap());
static SIM_CLEAN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"[\s，。！？,.!?、；;：:（）()【】\[\]《》「」“”"'`~～·\-—/]+"#).unwrap());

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

    fn row_to_memory(row: &Row<'_>, now_ms: i64) -> rusqlite::Result<MemoryItem> {
        let layer_s: String = row.get("layer")?;
        let layer = MemoryLayer::from_str_opt(&layer_s).unwrap_or(MemoryLayer::Profile);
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

    pub fn add_manual(&self, owner_id: &str, input: AddManualInput) -> Result<MemoryItem, MemoryError> {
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
                message: gate.reason.unwrap_or_else(|| "内容不符合记忆质量要求。".to_string()),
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

        self.db.with_conn(|conn| {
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
                params![owner_id, id, gate.topic, gate.normalized_text, tags.join(" ")],
            )?;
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

    pub fn search_memories(
        &self,
        owner_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<MemoryItem>, MemoryError> {
        let now_ms = Utc::now().timestamp_millis();
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return self.list_durable_items(owner_id, limit, now_ms);
        }
        // Try FTS5 first for sub-millisecond indexed search; fall back to substring/bigram scoring for short CJK fragments.
        let safe_fts = trimmed
            .replace('"', "")
            .split_whitespace()
            .filter(|w| !w.is_empty())
            .map(|w| format!("\"{w}\""))
            .collect::<Vec<_>>()
            .join(" OR ");

        let fts_ids: Vec<(String, String)> = if !safe_fts.is_empty() {
            self.db.with_conn(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT kind, id FROM memories_fts WHERE owner_id = ?1 AND memories_fts MATCH ?2 ORDER BY bm25(memories_fts) LIMIT ?3",
                )?;
                let rows = stmt.query_map(params![owner_id, safe_fts, limit as i64], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?;
                let mut out = Vec::new();
                for row in rows {
                    if let Ok(pair) = row {
                        out.push(pair);
                    }
                }
                Ok(out)
            })
            .unwrap_or_default()
        } else {
            Vec::new()
        };

        if !fts_ids.is_empty() {
            let mut hits = Vec::with_capacity(fts_ids.len());
            for (kind, id) in fts_ids {
                if let Some(item) = self.get_item(owner_id, &kind, &id, now_ms)? {
                    hits.push(item);
                }
            }
            return Ok(hits);
        }

        // CJK bigram + substring fallback when FTS unicode61 doesn't split continuous Han runs
        let all = self.list_durable_items(owner_id, 600, now_ms)?;
        let q_lower = trimmed.to_lowercase();
        let mut scored: Vec<(u32, MemoryItem)> = all
            .into_iter()
            .filter_map(|item| {
                let hay = format!("{} {} {}", item.topic, item.text, item.tags.join(" ")).to_lowercase();
                let sc = score_text_match(&hay, &q_lower);
                if sc > 0 { Some((sc, item)) } else { None }
            })
            .collect();
        scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.strength.total_cmp(&a.1.strength)));
        Ok(scored.into_iter().take(limit).map(|(_, it)| it).collect())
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
                return Err(MemoryError::InvalidRequest("text cannot be empty".to_string()));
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
            item.agent_note = if note.trim().is_empty() { None } else { Some(truncate_chars(note.trim(), 160)) };
        }
        item.updated_at = now_iso;
        refresh_retention_metrics(&mut item, now_ms);

        let rev_json = serde_json::to_string(&item.revisions)?;
        let tags_json = serde_json::to_string(&item.tags)?;
        let life_json = serde_json::to_string(&item.lifecycle)?;
        let tags_fts = item.tags.join(" ");

        self.db.with_conn(|conn| {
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
            tx.commit()?;
            Ok(())
        })?;

        Ok(item)
    }

    pub fn activate_item(&self, owner_id: &str, kind: &str, id: &str) -> Result<MemoryItem, MemoryError> {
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
            let tx = conn.transaction()?;
            let n = tx.execute(
                "DELETE FROM memories WHERE owner_id = ?1 AND kind = ?2 AND id = ?3",
                params![owner_id, kind, id],
            )?;
            tx.execute(
                "DELETE FROM memories_fts WHERE owner_id = ?1 AND kind = ?2 AND id = ?3",
                params![owner_id, kind, id],
            )?;
            tx.commit()?;
            Ok(n > 0)
        })?;
        Ok(removed)
    }

    // ==================== CONVERSATION TIMELINE (EPISODE LAYER) ====================

    pub fn record_episode(
        &self,
        owner_id: &str,
        input: RecordEpisodeInput,
    ) -> Result<Option<MemoryItem>, MemoryError> {
        let clean_user = strip_internal_prompt_prefixes(&strip_reference_file_excerpts(&input.user_text));
        let compact: String = clean_user
            .chars()
            .filter(|c| !c.is_whitespace() && !matches!(c, '，' | '。' | '！' | '？' | ',' | '.' | '!' | '?'))
            .collect();
        if compact.chars().count() < 4
            || is_ephemeral_status_chatter(&clean_user)
            || is_isolated_url(&clean_user)
            || contains_secret_material(&clean_user)
        {
            return Ok(None);
        }

        let now = Utc::now();
        let occurred_at = input
            .occurred_at
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| now.to_rfc3339());
        let created_at = now.to_rfc3339();
        let expires_at = (now + Duration::days(EPISODE_DEFAULT_TTL_DAYS)).to_rfc3339();
        let topic_info = derive_topic_from_text(&clean_user, MemoryLayer::Episode, None);
        let summary = if clean_user.chars().count() > 130 {
            format!("{}…", truncate_chars(&clean_user, 128))
        } else {
            truncate_chars(&clean_user, EPISODE_MAX_CHARS)
        };
        let user_quote = truncate_chars(&clean_user, 280);
        let outcome = input
            .assistant_text
            .as_deref()
            .map(|a| strip_markdown_for_summary(&mask_secret_text(a).text, 140))
            .unwrap_or_default();
        let stable_seed = format!(
            "{}|{}|{}",
            input.session_id,
            input.event_id.as_deref().unwrap_or(&occurred_at),
            truncate_chars(&clean_user, 80)
        );
        let id = format!("ep-{}", &sha256_hex(stable_seed.as_bytes())[..20]);
        let channel = input.channel.unwrap_or_else(|| "desktop".to_string());
        let tags_json = serde_json::to_string(&topic_info.tags)?;

        self.db.with_conn(|conn| {
            let tx = conn.transaction()?;
            tx.execute(
                "INSERT OR REPLACE INTO episodes (
                    owner_id, id, topic, topic_key, summary, user_quote, assistant_outcome,
                    session_id, session_title, turn, message_id, channel, event_id, tags_json,
                    occurred_at, created_at, updated_at, expires_at
                ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,NULL,NULL,?10,?11,?12,?13,?14,?14,?15)",
                params![
                    owner_id,
                    id,
                    topic_info.topic,
                    topic_info.topic_key,
                    summary,
                    user_quote,
                    outcome,
                    input.session_id,
                    input.session_title.unwrap_or_default(),
                    channel,
                    input.event_id,
                    tags_json,
                    occurred_at,
                    created_at,
                    expires_at,
                ],
            )?;
            tx.execute(
                "DELETE FROM episodes_fts WHERE owner_id = ?1 AND id = ?2",
                params![owner_id, id],
            )?;
            tx.execute(
                "INSERT INTO episodes_fts (owner_id, id, topic, summary, user_quote, assistant_outcome) VALUES (?1,?2,?3,?4,?5,?6)",
                params![owner_id, id, topic_info.topic, summary, user_quote, outcome],
            )?;
            tx.commit()?;
            Ok(())
        })?;

        let list = self.list_episodes(owner_id, 10)?;
        Ok(list.into_iter().find(|e| e.id == id))
    }

    fn row_to_episode(row: &Row<'_>, now_ms: i64) -> rusqlite::Result<Option<MemoryItem>> {
        let raw_summary: String = row.get("summary")?;
        let raw_quote: String = row.get("user_quote")?;
        let raw_outcome: String = row.get("assistant_outcome")?;

        let cleaned_quote = SAID_PREFIX_STRIP_RE
            .replace(&EPISODE_PREFIX_STRIP_RE.replace(if raw_quote.is_empty() { &raw_summary } else { &raw_quote }, ""), "")
            .trim()
            .to_string();
        if cleaned_quote.is_empty()
            || is_isolated_url(&cleaned_quote)
            || is_ephemeral_status_chatter(&cleaned_quote)
        {
            return Ok(None);
        }

        let clean_summary = SAID_PREFIX_STRIP_RE
            .replace(&EPISODE_PREFIX_STRIP_RE.replace(&raw_summary, ""), "")
            .trim()
            .to_string();
        let masked_summary = mask_secret_text(if clean_summary.is_empty() { &raw_summary } else { &clean_summary }).text;
        let masked_quote = mask_secret_text(&cleaned_quote).text;
        let clean_outcome = strip_markdown_for_summary(&mask_secret_text(&raw_outcome).text, 140);
        let session_id: String = row.get("session_id")?;
        let session_title: String = row.get("session_title")?;
        let occurred_at: String = row.get("occurred_at")?;
        let tags_json: String = row.get("tags_json")?;
        let expires_at: Option<String> = row.get("expires_at")?;

        let mut item = MemoryItem {
            id: row.get("id")?,
            kind: "episode".to_string(),
            layer: MemoryLayer::Episode,
            origin: "timeline".to_string(),
            topic: row.get("topic")?,
            topic_key: row.get("topic_key")?,
            domain: "日常记录".to_string(),
            title: String::new(),
            text: masked_summary,
            user_quote: masked_quote,
            assistant_outcome: clean_outcome,
            version: 1,
            revisions: Vec::new(),
            tags: serde_json::from_str(&tags_json).unwrap_or_default(),
            pinned: false,
            muted: false,
            expired: false,
            secret: false,
            status: "active".to_string(),
            current_state: "current".to_string(),
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
            occurred_at: occurred_at.clone(),
            expires_at: expires_at.clone(),
            last_accessed_at: None,
            recall_count: 0,
            stability_days: 16.0,
            confidence: 0.75,
            recency: 0.5,
            strength: 0.75,
            retention_stage: RetentionStage::Active,
            agent_note: None,
            source: MemorySource {
                session_id: if session_id.is_empty() { None } else { Some(session_id.clone()) },
                session_title: if session_title.is_empty() { None } else { Some(session_title) },
                message_id: row.get("message_id")?,
                channel: row.get("channel")?,
                captured_at: Some(occurred_at),
            },
            lifecycle: MemoryLifecycle {
                expires_at,
                ..Default::default()
            },
            source_count: u32::from(!session_id.is_empty()),
            source_conversation_ids: if session_id.is_empty() { Vec::new() } else { vec![session_id] },
            links: Vec::new(),
        };
        refresh_retention_metrics(&mut item, now_ms);
        if item.secret {
            return Ok(None);
        }
        Ok(Some(item))
    }

    pub fn list_episodes(&self, owner_id: &str, limit: usize) -> Result<Vec<MemoryItem>, MemoryError> {
        let now_ms = Utc::now().timestamp_millis();
        self.db.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT * FROM episodes WHERE owner_id = ?1 ORDER BY occurred_at DESC LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![owner_id, (limit * 2).max(40) as i64], |r| {
                Self::row_to_episode(r, now_ms)
            })?;
            let mut out = Vec::new();
            for r in rows {
                if let Some(ep) = r? {
                    if !ep.expired {
                        out.push(ep);
                        if out.len() >= limit {
                            break;
                        }
                    }
                }
            }
            Ok(out)
        })
        .map_err(Into::into)
    }

    pub fn search_history(
        &self,
        owner_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<MemoryItem>, MemoryError> {
        let eps = self.list_episodes(owner_id, 200)?;
        let q = query.trim().to_lowercase();
        if q.is_empty() || matches!(q.as_str(), "我之前说过什么" | "之前说过什么" | "最近聊了什么" | "对话历史") {
            return Ok(eps.into_iter().take(limit).collect());
        }
        let mut ranked: Vec<(u32, MemoryItem)> = eps
            .into_iter()
            .filter_map(|ep| {
                let hay = format!("{} {} {} {}", ep.topic, ep.text, ep.user_quote, ep.assistant_outcome).to_lowercase();
                let sc = score_text_match(&hay, &q);
                if sc > 0 { Some((sc, ep)) } else { None }
            })
            .collect();
        ranked.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.occurred_at.cmp(&a.1.occurred_at)));
        Ok(ranked.into_iter().take(limit).map(|(_, ep)| ep).collect())
    }

    pub fn delete_episode(&self, owner_id: &str, id: &str) -> Result<bool, MemoryError> {
        let removed = self.db.with_conn(|conn| {
            let tx = conn.transaction()?;
            let n = tx.execute(
                "DELETE FROM episodes WHERE owner_id = ?1 AND id = ?2",
                params![owner_id, id],
            )?;
            tx.execute(
                "DELETE FROM episodes_fts WHERE owner_id = ?1 AND id = ?2",
                params![owner_id, id],
            )?;
            tx.commit()?;
            Ok(n > 0)
        })?;
        Ok(removed)
    }

    pub fn prune_timeline_noise(&self, owner_id: &str) -> Result<usize, MemoryError> {
        let bad_ids: Vec<String> = self.db.with_conn(|conn| {
            let mut stmt = conn.prepare("SELECT id, summary, user_quote FROM episodes WHERE owner_id = ?1")?;
            let rows = stmt.query_map(params![owner_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?;
            let mut ids = Vec::new();
            for row in rows {
                let (id, summary, quote) = row?;
                let raw = if quote.is_empty() { summary } else { quote };
                let cleaned = SAID_PREFIX_STRIP_RE
                    .replace(&EPISODE_PREFIX_STRIP_RE.replace(&raw, ""), "")
                    .trim()
                    .to_string();
                if cleaned.is_empty()
                    || is_isolated_url(&cleaned)
                    || is_ephemeral_status_chatter(&cleaned)
                    || contains_secret_material(&cleaned)
                {
                    ids.push(id);
                }
            }
            Ok(ids)
        })?;
        for id in &bad_ids {
            let _ = self.delete_episode(owner_id, id);
        }
        Ok(bad_ids.len())
    }

    // ==================== PORTRAIT (AUTO-HEALING + SECRET-FREE) ====================

    pub fn get_portrait(&self, owner_id: &str) -> Result<Option<MemoryPortrait>, MemoryError> {
        self.db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT bullets_json, updated_at, manual, fingerprint FROM portraits WHERE owner_id = ?1",
                    params![owner_id],
                    |r| {
                        let bullets_json: String = r.get(0)?;
                        Ok(MemoryPortrait {
                            bullets: serde_json::from_str(&bullets_json).unwrap_or_default(),
                            updated_at: r.get(1)?,
                            manual: r.get::<_, i64>(2)? != 0,
                            fingerprint: r.get(3)?,
                            source_count: 0,
                        })
                    },
                )
                .optional()
                .map_err(Into::into)
            })
            .map_err(Into::into)
    }

    pub fn save_portrait(
        &self,
        owner_id: &str,
        bullets: &[String],
        manual: bool,
        fingerprint: Option<String>,
    ) -> Result<MemoryPortrait, MemoryError> {
        let clean = normalize_portrait_bullets(bullets);
        let now_iso = Utc::now().to_rfc3339();
        let json = serde_json::to_string(&clean)?;
        self.db.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO portraits (owner_id, bullets_json, updated_at, manual, fingerprint) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![owner_id, json, now_iso, i32::from(manual), fingerprint],
            )?;
            Ok(())
        })?;
        Ok(MemoryPortrait {
            bullets: clean,
            updated_at: Some(now_iso),
            manual,
            fingerprint,
            source_count: 0,
        })
    }

    pub fn generate_portrait(&self, owner_id: &str, force: bool) -> Result<MemoryPortrait, MemoryError> {
        let now_ms = Utc::now().timestamp_millis();
        let all = self.list_durable_items(owner_id, 400, now_ms)?;
        let eligible: Vec<&MemoryItem> = all
            .iter()
            .filter(|it| {
                it.current_state == "current"
                    && !it.expired
                    && !it.muted
                    && it.retention_stage != RetentionStage::Dormant
                    && it.confidence >= 0.55
                    && it.layer == MemoryLayer::Profile
                    && !it.secret
                    && !is_secret_memory_text(&it.text)
                    && !contains_secret_material(&it.text)
                    && (it.pinned || !assess_memory_quality(&it.text, it.layer, it.pinned).suspect)
            })
            .collect();

        let fp_input = eligible
            .iter()
            .map(|i| format!("{}:{}:{}:{}", i.kind, i.id, i.version, i.text))
            .collect::<Vec<_>>()
            .join("\n");
        let fp = sha256_hex(fp_input.as_bytes())[..16].to_string();

        if let Some(existing) = self.get_portrait(owner_id)? {
            let has_truncated_year = !existing.manual
                && existing
                    .bullets
                    .iter()
                    .any(|b| TRUNCATED_YEAR_RE.is_match(b.trim()));
            if !force
                && (existing.manual
                    || (existing.fingerprint.as_deref() == Some(fp.as_str()) && !has_truncated_year))
            {
                return Ok(MemoryPortrait {
                    source_count: eligible.len(),
                    ..existing
                });
            }
        }

        if eligible.is_empty() {
            return Ok(MemoryPortrait::default());
        }

        let bullets: Vec<String> = eligible
            .iter()
            .take(6)
            .map(|it| truncate_chars(it.text.trim(), 110))
            .collect();
        let mut saved = self.save_portrait(owner_id, &bullets, false, Some(fp))?;
        saved.source_count = eligible.len();
        Ok(saved)
    }

    // ==================== SPHERE PAYLOAD (ITEMS + SEPARATE EPISODES) ====================

    pub fn build_sphere(
        &self,
        owner_id: &str,
        limit: usize,
        include_episodes: bool,
    ) -> Result<MemorySphereResponse, MemoryError> {
        let now_ms = Utc::now().timestamp_millis();
        let mut items = self.list_durable_items(owner_id, limit, now_ms)?;
        let link_map = build_memory_links(&items);
        for item in &mut items {
            if let Some(links) = link_map.get(&item.composite_key()) {
                item.links = links.clone();
            }
        }
        let episodes = if include_episodes {
            self.list_episodes(owner_id, 120)?
        } else {
            Vec::new()
        };
        let stats = compute_companion_stats(&items, now_ms);
        let portrait = Some(self.generate_portrait(owner_id, false)?);
        let consolidation = self.get_consolidation_state(owner_id)?;
        let cleanup_queue = self.list_cleanup_queue(owner_id)?;
        Ok(MemorySphereResponse {
            items,
            episodes,
            world_revision: 1,
            stats,
            portrait,
            consolidation,
            cleanup_queue,
        })
    }

    // ==================== AUTONOMOUS IDLE CONSOLIDATION ====================

    pub fn get_consolidation_state(&self, owner_id: &str) -> Result<ConsolidationState, MemoryError> {
        let found = self.db.with_conn(|conn| {
            conn.query_row(
                "SELECT config_json, last_run_at, logs_json FROM consolidation_state WHERE owner_id = ?1",
                params![owner_id],
                |r| {
                    let cfg_s: String = r.get(0)?;
                    let last_run: Option<String> = r.get(1)?;
                    let logs_s: String = r.get(2)?;
                    Ok(ConsolidationState {
                        config: serde_json::from_str(&cfg_s).unwrap_or_default(),
                        last_run_at: last_run,
                        logs: serde_json::from_str(&logs_s).unwrap_or_default(),
                        running: false,
                    })
                },
            )
            .optional()
            .map_err(Into::into)
        })?;
        Ok(found.unwrap_or_default())
    }

    pub fn update_consolidation_config(
        &self,
        owner_id: &str,
        patch: serde_json::Value,
    ) -> Result<ConsolidationState, MemoryError> {
        let mut st = self.get_consolidation_state(owner_id)?;
        if let Some(v) = patch.get("enabled").and_then(|v| v.as_bool()) {
            st.config.enabled = v;
        }
        if let Some(w) = patch.get("windowMode").and_then(|v| v.as_str()) {
            if matches!(w, "idle_30m" | "night_02_05" | "night_23_06") {
                st.config.window_mode = w.to_string();
            }
        }
        if let Some(v) = patch.get("autoPolish").and_then(|v| v.as_bool()) {
            st.config.auto_polish = v;
        }
        if let Some(v) = patch.get("autoMerge").and_then(|v| v.as_bool()) {
            st.config.auto_merge = v;
        }
        if let Some(v) = patch.get("autoCleanNoise").and_then(|v| v.as_bool()) {
            st.config.auto_clean_noise = v;
        }
        if let Some(v) = patch.get("archiveOnly").and_then(|v| v.as_bool()) {
            st.config.archive_only = v;
        }
        self.save_consolidation_state(owner_id, &st)?;
        Ok(st)
    }

    fn save_consolidation_state(&self, owner_id: &str, st: &ConsolidationState) -> Result<(), MemoryError> {
        let cfg_s = serde_json::to_string(&st.config)?;
        let logs_s = serde_json::to_string(&st.logs)?;
        self.db.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO consolidation_state (owner_id, config_json, last_run_at, logs_json) VALUES (?1, ?2, ?3, ?4)",
                params![owner_id, cfg_s, st.last_run_at, logs_s],
            )?;
            Ok(())
        })?;
        Ok(())
    }

    pub fn run_consolidation_now(
        &self,
        owner_id: &str,
        manual: bool,
    ) -> Result<ConsolidationRunResult, MemoryError> {
        let mut st = self.get_consolidation_state(owner_id)?;
        let cfg = st.config.clone();
        let now = Utc::now();
        let now_ms = now.timestamp_millis();
        let now_iso = now.to_rfc3339();

        let items = self.list_durable_items(owner_id, 500, now_ms)?;
        let mut stats = ConsolidationStats {
            scanned: items.len(),
            ..Default::default()
        };

        // 1. Auto-polish colloquial wording
        if cfg.auto_polish {
            for it in &items {
                if it.pinned || it.muted || it.expired {
                    continue;
                }
                let v = assess_memory_quality(&it.text, it.layer, it.pinned);
                if let Some(rewritten) = v.suggested_text.filter(|s| s != &it.text) {
                    if v.suspect {
                        let _ = self.patch_item(
                            owner_id,
                            &it.kind,
                            &it.id,
                            PatchMemoryInput {
                                text: Some(rewritten),
                                agent_note: Some("空闲整理已润色口语表达".to_string()),
                                ..Default::default()
                            },
                        );
                        stats.polished += 1;
                    }
                }
            }
        }

        // 2. Auto-merge near-duplicate same-topic entries
        if cfg.auto_merge {
            let refreshed = self.list_durable_items(owner_id, 500, now_ms)?;
            let mut by_topic: HashMap<String, Vec<MemoryItem>> = HashMap::new();
            for it in refreshed {
                if it.pinned || it.muted || it.expired || it.secret || it.topic_key.ends_with(":general") {
                    continue;
                }
                by_topic.entry(it.topic_key.clone()).or_default().push(it);
            }
            for (_, mut bucket) in by_topic {
                if bucket.len() < 2 {
                    continue;
                }
                bucket.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
                let mut kept: Vec<MemoryItem> = Vec::new();
                for cand in bucket {
                    if kept.iter().any(|k| are_near_duplicate(&k.text, &cand.text)) {
                        let _ = self.patch_item(
                            owner_id,
                            &cand.kind,
                            &cand.id,
                            PatchMemoryInput {
                                muted: Some(true),
                                agent_note: Some("同主题去重已归档".to_string()),
                                ..Default::default()
                            },
                        );
                        stats.merged += 1;
                    } else {
                        kept.push(cand);
                    }
                }
            }
        }

        // 3. Auto-clean pure noise & expired items + timeline noise
        if cfg.auto_clean_noise {
            let refreshed = self.list_durable_items(owner_id, 500, now_ms)?;
            for it in refreshed {
                if it.pinned || it.muted {
                    continue;
                }
                let v = assess_memory_quality(&it.text, it.layer, it.pinned);
                let pure_noise = v.suspect && v.suggested_text.is_none();
                if !pure_noise && !it.expired {
                    continue;
                }
                if cfg.archive_only {
                    let _ = self.patch_item(
                        owner_id,
                        &it.kind,
                        &it.id,
                        PatchMemoryInput {
                            muted: Some(true),
                            agent_note: Some(if it.expired {
                                "超过有效期已归档休眠".to_string()
                            } else {
                                "空闲整理已归档碎片".to_string()
                            }),
                            ..Default::default()
                        },
                    );
                } else {
                    let _ = self.delete_item(owner_id, &it.kind, &it.id);
                }
                stats.archived += 1;
            }
            stats.archived += self.prune_timeline_noise(owner_id)?;
        }

        let after = self.list_durable_items(owner_id, 500, now_ms)?;
        stats.dormant = after
            .iter()
            .filter(|i| i.retention_stage == RetentionStage::Dormant)
            .count();

        let existing_manual = self
            .get_portrait(owner_id)?
            .map(|p| p.manual)
            .unwrap_or(false);
        if !existing_manual {
            let _ = self.generate_portrait(owner_id, true)?;
            stats.portrait_refreshed = true;
        }

        let mut parts = Vec::new();
        if stats.polished > 0 {
            parts.push(format!("润色 {} 条", stats.polished));
        }
        if stats.merged > 0 {
            parts.push(format!("合并去重 {} 条", stats.merged));
        }
        if stats.archived > 0 {
            parts.push(format!("归档碎片 {} 条", stats.archived));
        }
        if stats.portrait_refreshed {
            parts.push("已更新画像".to_string());
        }
        let summary = if parts.is_empty() {
            format!("巡检 {} 条记忆，状态良好", stats.scanned)
        } else {
            parts.join(" · ")
        };

        let log = ConsolidationLog {
            id: format!("cons-{}", Uuid::new_v4().simple()),
            at: now_iso.clone(),
            trigger: if manual { "manual" } else { "idle" }.to_string(),
            summary,
            stats: Some(stats),
        };
        st.last_run_at = Some(now_iso);
        st.logs.push(log.clone());
        if st.logs.len() > 30 {
            let excess = st.logs.len() - 30;
            st.logs.drain(0..excess);
        }
        self.save_consolidation_state(owner_id, &st)?;
        Ok(ConsolidationRunResult {
            report: log,
            consolidation: st,
        })
    }

    // ==================== BATCH CLEANUP QUEUE & SMART CLEAN ====================

    pub fn list_cleanup_queue(&self, owner_id: &str) -> Result<CleanupQueueSnapshot, MemoryError> {
        let items = self.db.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, kind, target_id, status, text_preview, reason, delete_conversation_snippets, attempts, last_error_message, created_at, updated_at
                 FROM cleanup_queue WHERE owner_id = ?1 ORDER BY updated_at DESC",
            )?;
            let rows = stmt.query_map(params![owner_id], |r| {
                Ok(CleanupQueueItem {
                    id: r.get(0)?,
                    kind: r.get(1)?,
                    target_id: r.get(2)?,
                    status: r.get(3)?,
                    text_preview: r.get(4)?,
                    reason: r.get(5)?,
                    delete_conversation_snippets: r.get::<_, i64>(6)? != 0,
                    attempts: r.get::<_, i64>(7)?.max(0) as u32,
                    last_error_message: r.get(8)?,
                    created_at: r.get(9)?,
                    updated_at: r.get(10)?,
                })
            })?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            Ok(out)
        })?;

        let mut summary = CleanupQueueSummary {
            total: items.len(),
            ..Default::default()
        };
        for it in &items {
            match it.status.as_str() {
                "queued" => summary.queued += 1,
                "running" => summary.running += 1,
                "awaiting_approval" => summary.awaiting_approval += 1,
                "failed_retryable" => summary.failed_retryable += 1,
                "failed_terminal" => summary.failed_terminal += 1,
                "succeeded" => summary.succeeded += 1,
                _ => {}
            }
        }
        Ok(CleanupQueueSnapshot { summary, items })
    }

    pub fn enqueue_cleanup(
        &self,
        owner_id: &str,
        targets: Vec<(String, String, String, String)>, // (kind, target_id, preview, reason)
        require_approval: bool,
    ) -> Result<CleanupQueueSnapshot, MemoryError> {
        let now_iso = Utc::now().to_rfc3339();
        let status = if require_approval { "awaiting_approval" } else { "queued" };
        self.db.with_conn(|conn| {
            let tx = conn.transaction()?;
            for (kind, target_id, raw_preview, reason) in targets {
                let preview = if raw_preview.trim().is_empty() {
                    "已标记清理的记忆条目".to_string()
                } else {
                    truncate_chars(&mask_secret_text(&raw_preview).text, 100)
                };
                let qid = format!("cq-{}", Uuid::new_v4().simple());
                tx.execute(
                    "INSERT INTO cleanup_queue (owner_id, id, kind, target_id, status, text_preview, reason, delete_conversation_snippets, attempts, last_error_message, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, NULL, ?8, ?8)",
                    params![owner_id, qid, kind, target_id, status, preview, reason, now_iso],
                )?;
            }
            tx.commit()?;
            Ok(())
        })?;
        if !require_approval {
            self.drain_cleanup_queue(owner_id)?;
        }
        self.list_cleanup_queue(owner_id)
    }

    pub fn drain_cleanup_queue(&self, owner_id: &str) -> Result<usize, MemoryError> {
        let snap = self.list_cleanup_queue(owner_id)?;
        let now_iso = Utc::now().to_rfc3339();
        let mut done = 0usize;
        for row in snap.items {
            if row.status != "queued" && row.status != "failed_retryable" {
                continue;
            }
            let _ = self.delete_item(owner_id, &row.kind, &row.target_id);
            self.db.with_conn(|conn| {
                conn.execute(
                    "UPDATE cleanup_queue SET status = 'succeeded', attempts = attempts + 1, updated_at = ?3 WHERE owner_id = ?1 AND id = ?2",
                    params![owner_id, row.id, now_iso],
                )?;
                Ok(())
            })?;
            done += 1;
        }
        Ok(done)
    }

    pub fn approve_cleanup_queue(&self, owner_id: &str) -> Result<CleanupQueueSnapshot, MemoryError> {
        let now_iso = Utc::now().to_rfc3339();
        self.db.with_conn(|conn| {
            conn.execute(
                "UPDATE cleanup_queue SET status = 'queued', updated_at = ?2 WHERE owner_id = ?1 AND status = 'awaiting_approval'",
                params![owner_id, now_iso],
            )?;
            Ok(())
        })?;
        self.drain_cleanup_queue(owner_id)?;
        self.list_cleanup_queue(owner_id)
    }

    pub fn clear_completed_cleanup_queue(&self, owner_id: &str) -> Result<CleanupQueueSnapshot, MemoryError> {
        self.db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM cleanup_queue WHERE owner_id = ?1 AND status = 'succeeded'",
                params![owner_id],
            )?;
            Ok(())
        })?;
        self.list_cleanup_queue(owner_id)
    }

    pub fn remove_cleanup_items(&self, owner_id: &str, ids: &[String]) -> Result<CleanupQueueSnapshot, MemoryError> {
        self.db.with_conn(|conn| {
            for id in ids {
                conn.execute(
                    "DELETE FROM cleanup_queue WHERE owner_id = ?1 AND id = ?2",
                    params![owner_id, id],
                )?;
            }
            Ok(())
        })?;
        self.list_cleanup_queue(owner_id)
    }

    pub fn smart_clean_scan(&self, owner_id: &str) -> Result<Vec<SmartCleanCandidate>, MemoryError> {
        let now_ms = Utc::now().timestamp_millis();
        let items = self.list_durable_items(owner_id, 500, now_ms)?;
        let mut out = Vec::new();
        for it in items {
            if it.pinned || it.muted {
                continue;
            }
            let verdict = assess_memory_quality(&it.text, it.layer, it.pinned);
            if verdict.suspect {
                out.push(SmartCleanCandidate {
                    id: it.id,
                    kind: it.kind,
                    text: mask_secret_text(&it.text).text,
                    reason: verdict.reason.unwrap_or_else(|| "低质量碎片".to_string()),
                    suggested_text: verdict.suggested_text,
                });
            }
        }
        Ok(out)
    }

    pub fn export_markdown(&self, owner_id: &str) -> Result<String, MemoryError> {
        let sphere = self.build_sphere(owner_id, 500, true)?;
        let mut md = String::from("# M-Weft 记忆导出\n\n");
        if let Some(p) = &sphere.portrait {
            if !p.bullets.is_empty() {
                md.push_str("## 个人画像\n\n");
                for b in &p.bullets {
                    md.push_str(&format!("- {}\n", mask_secret_text(b).text));
                }
                md.push('\n');
            }
        }
        md.push_str("## 长期记忆\n\n");
        for it in &sphere.items {
            md.push_str(&format!(
                "- **[{} · {}]** {}\n",
                it.domain,
                derive_star_title(&it.text, &it.topic, it.secret),
                mask_secret_text(&it.text).text
            ));
        }
        if !sphere.episodes.is_empty() {
            md.push_str("\n## 对话时间线\n\n");
            for ep in &sphere.episodes {
                md.push_str(&format!("- `{}` {}\n", ep.occurred_at, ep.user_quote));
            }
        }
        Ok(md)
    }
}

fn score_text_match(hay: &str, q_lower: &str) -> u32 {
    let mut score = 0u32;
    if hay.contains(q_lower) {
        score += 12;
    }
    let chars: Vec<char> = q_lower.chars().filter(|c| !c.is_whitespace()).collect();
    let mut seen = HashSet::new();
    for win in chars.windows(2) {
        let bi: String = win.iter().collect();
        if seen.insert(bi.clone()) && hay.contains(&bi) {
            score += 2;
        }
    }
    score
}

fn are_near_duplicate(a: &str, b: &str) -> bool {
    let ac = SIM_CLEAN_RE.replace_all(&a.to_lowercase(), "").into_owned();
    let bc = SIM_CLEAN_RE.replace_all(&b.to_lowercase(), "").into_owned();
    if ac.is_empty() || bc.is_empty() {
        return false;
    }
    if ac == bc {
        return true;
    }
    if ac.chars().count() >= 8 && bc.chars().count() >= 8 && (ac.contains(&bc) || bc.contains(&ac)) {
        return true;
    }
    let ag: HashSet<String> = ac.chars().collect::<Vec<_>>().windows(2).map(|w| w.iter().collect()).collect();
    let bg: HashSet<String> = bc.chars().collect::<Vec<_>>().windows(2).map(|w| w.iter().collect()).collect();
    if ag.is_empty() || bg.is_empty() {
        return false;
    }
    let inter = ag.intersection(&bg).count();
    let union = ag.len() + bg.len() - inter;
    union > 0 && (inter as f64 / union as f64) >= 0.52
}

#[cfg(test)]
mod tests {
    use super::*;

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
                    text: "私有订阅 https://example.invalid/s/FakeTokenAbCd1234/shadowrocket".to_string(),
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(m_secret.secret);

        // Noisy episodes dropped; clean episode recorded & markdown stripped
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
                    assistant_text: Some("## ✅ 方案\n| 模块 | 状态 |\n|---|---|\n| **weft-memory** | 完成 |".to_string()),
                    ..Default::default()
                },
            )
            .unwrap()
            .unwrap();
        assert!(!ep.assistant_outcome.contains("|---|"));
        assert!(!ep.assistant_outcome.contains("**"));

        // Sphere separates durable items from episodes & portrait keeps "2000年生" while excluding secret
        let sphere = svc.build_sphere(OWNER, 400, true).unwrap();
        assert_eq!(sphere.items.len(), 3);
        assert_eq!(sphere.episodes.len(), 1);
        let bullets = &sphere.portrait.as_ref().unwrap().bullets;
        assert!(bullets.iter().any(|b| b.contains("2000年生")));
        assert!(bullets.iter().all(|b| !b.contains("FakeTokenAbCd1234")));

        // Search works across CJK & English
        let hits = svc.search_memories(OWNER, "Rust", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, m2.id);

        // Mute & reactivate restores active stage and reinforces stability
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

        // Consolidation runs and logs cleanly
        let cons = svc.run_consolidation_now(OWNER, true).unwrap();
        assert_eq!(cons.consolidation.logs.len(), 1);

        // Cleanup queue masks secret preview even after completion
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
    }
}
