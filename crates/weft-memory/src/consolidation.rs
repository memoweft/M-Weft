use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;
use weft_core::{
    assess_memory_quality, mask_secret_text, truncate_chars, CleanupQueueItem, CleanupQueueSnapshot,
    CleanupQueueSummary, ConsolidationLog, ConsolidationState, ConsolidationStats, MemoryItem,
    RetentionStage,
};

use crate::{
    ConsolidationRunResult, MemoryError, MemoryService, PatchMemoryInput, SmartCleanCandidate,
    SIM_CLEAN_RE,
};

impl MemoryService {
    pub fn get_consolidation_state(
        &self,
        owner_id: &str,
    ) -> Result<ConsolidationState, MemoryError> {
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

    fn save_consolidation_state(
        &self,
        owner_id: &str,
        st: &ConsolidationState,
    ) -> Result<(), MemoryError> {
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
        targets: Vec<(String, String, String, String)>,
        require_approval: bool,
    ) -> Result<CleanupQueueSnapshot, MemoryError> {
        let now_iso = Utc::now().to_rfc3339();
        let status = if require_approval {
            "awaiting_approval"
        } else {
            "queued"
        };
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

    pub fn approve_cleanup_queue(
        &self,
        owner_id: &str,
    ) -> Result<CleanupQueueSnapshot, MemoryError> {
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

    pub fn clear_completed_cleanup_queue(
        &self,
        owner_id: &str,
    ) -> Result<CleanupQueueSnapshot, MemoryError> {
        self.db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM cleanup_queue WHERE owner_id = ?1 AND status = 'succeeded'",
                params![owner_id],
            )?;
            Ok(())
        })?;
        self.list_cleanup_queue(owner_id)
    }

    pub fn remove_cleanup_items(
        &self,
        owner_id: &str,
        ids: &[String],
    ) -> Result<CleanupQueueSnapshot, MemoryError> {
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

    pub fn smart_clean_scan(
        &self,
        owner_id: &str,
    ) -> Result<Vec<SmartCleanCandidate>, MemoryError> {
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
}

fn are_near_duplicate(a: &str, b: &str) -> bool {
    let ac = SIM_CLEAN_RE
        .replace_all(&a.to_lowercase(), "")
        .into_owned();
    let bc = SIM_CLEAN_RE
        .replace_all(&b.to_lowercase(), "")
        .into_owned();
    if ac.is_empty() || bc.is_empty() {
        return false;
    }
    if ac == bc {
        return true;
    }
    if ac.chars().count() >= 8
        && bc.chars().count() >= 8
        && (ac.contains(&bc) || bc.contains(&ac))
    {
        return true;
    }
    let ag: HashSet<String> = ac
        .chars()
        .collect::<Vec<_>>()
        .windows(2)
        .map(|w| w.iter().collect())
        .collect();
    let bg: HashSet<String> = bc
        .chars()
        .collect::<Vec<_>>()
        .windows(2)
        .map(|w| w.iter().collect())
        .collect();
    if ag.is_empty() || bg.is_empty() {
        return false;
    }
    let inter = ag.intersection(&bg).count();
    let union = ag.len() + bg.len() - inter;
    union > 0 && (inter as f64 / union as f64) >= 0.52
}
