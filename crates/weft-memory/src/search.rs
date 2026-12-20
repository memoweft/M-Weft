use chrono::Utc;
use rusqlite::params;
use std::collections::{HashMap, HashSet};
use weft_core::MemoryItem;

use crate::{vectors, MemoryError, MemoryService};

impl MemoryService {
    /// Hybrid FTS5 + CJK bigram + SQLite semantic cosine vector search over durable memories.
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

        let safe_fts = trimmed
            .replace('"', "")
            .split_whitespace()
            .filter(|w| !w.is_empty())
            .map(|w| format!("\"{w}\""))
            .collect::<Vec<_>>()
            .join(" OR ");

        let (fts_ids, vec_scores): (Vec<(String, String)>, HashMap<(String, String), f32>) =
            self.db.with_conn(|conn| {
                let _ = vectors::backfill_missing_vectors(conn, owner_id);
                let vec_map = vectors::semantic_scores_for_owner(conn, owner_id, trimmed);
                let mut fts_out = Vec::new();
                if !safe_fts.is_empty() {
                    if let Ok(mut stmt) = conn.prepare(
                        "SELECT kind, id FROM memories_fts WHERE owner_id = ?1 AND memories_fts MATCH ?2 ORDER BY bm25(memories_fts) LIMIT ?3",
                    ) {
                        if let Ok(rows) = stmt.query_map(
                            params![owner_id, safe_fts, (limit * 2).max(20) as i64],
                            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                        ) {
                            for row in rows.flatten() {
                                fts_out.push(row);
                            }
                        }
                    }
                }
                Ok((fts_out, vec_map))
            })?;

        let mut fts_rank: HashMap<(String, String), f64> = HashMap::new();
        for (idx, pair) in fts_ids.into_iter().enumerate() {
            fts_rank
                .entry(pair)
                .or_insert(28.0 - (idx as f64 * 0.5).min(12.0));
        }

        let all = self.list_durable_items(owner_id, 600, now_ms)?;
        let q_lower = trimmed.to_lowercase();
        let mut scored: Vec<(f64, MemoryItem)> = all
            .into_iter()
            .filter_map(|item| {
                let key = (item.kind.clone(), item.id.clone());
                let fts_bonus = fts_rank.get(&key).copied().unwrap_or(0.0);
                let hay = format!("{} {} {}", item.topic, item.text, item.tags.join(" "))
                    .to_lowercase();
                let lex = score_text_match(&hay, &q_lower) as f64;
                let sem = vec_scores.get(&key).copied().unwrap_or(0.0) as f64;
                // Strict keyword recall stays sharp while true paraphrases without exact words still match
                if fts_bonus <= 0.0 && lex <= 0.0 && sem < 0.24 {
                    return None;
                }
                let total = fts_bonus
                    + lex
                    + sem * 18.0
                    + item.strength * 2.0
                    + if item.pinned { 1.5 } else { 0.0 };
                Some((total, item))
            })
            .collect();

        scored.sort_by(|a, b| {
            b.0.total_cmp(&a.0)
                .then_with(|| b.1.strength.total_cmp(&a.1.strength))
        });
        Ok(scored.into_iter().take(limit).map(|(_, it)| it).collect())
    }
}

pub(crate) fn score_text_match(hay: &str, q_lower: &str) -> u32 {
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
