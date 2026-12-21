use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use weft_core::crypto::sha256_hex;
use weft_core::{
    assess_memory_quality, build_memory_links, compute_companion_stats, contains_secret_material,
    derive_star_title, is_secret_memory_text, mask_secret_text, normalize_portrait_bullets,
    truncate_chars, MemoryItem, MemoryLayer, MemoryPortrait, MemorySphereResponse, RetentionStage,
};

use crate::{MemoryError, MemoryService, TRUNCATED_YEAR_RE};

impl MemoryService {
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

    pub fn generate_portrait(
        &self,
        owner_id: &str,
        force: bool,
    ) -> Result<MemoryPortrait, MemoryError> {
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
                    || (existing.fingerprint.as_deref() == Some(fp.as_str())
                        && !has_truncated_year))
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
