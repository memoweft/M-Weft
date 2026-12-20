//! Lightweight zero-dependency semantic vector index inside SQLite.
//! Computes deterministic 256-dim normalized character-ngram + token-hash projections
//! for CJK & Latin text and stores compact f32 BLOBs in `memory_vectors` for hybrid recall.

use rusqlite::{params, Connection};
use std::collections::HashMap;

const DIM: usize = 256;

pub fn ensure_vectors_table(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS memory_vectors (
            owner_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            id TEXT NOT NULL,
            dim INTEGER NOT NULL,
            vec_blob BLOB NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (owner_id, kind, id)
        );
        "#,
    )
}

fn fnv1a_hash(bytes: &[u8], seed: u64) -> u64 {
    let mut h = 0xcbf29ce484222325u64 ^ seed;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Embed Chinese/English text into a unit-normalized 256-dim feature vector
/// capturing character unigrams (CJK), character bigrams/trigrams, and word stems.
pub fn embed_text_256(text: &str) -> [f32; DIM] {
    let mut vec = [0.0f32; DIM];
    let lower = text.trim().to_lowercase();
    if lower.is_empty() {
        return vec;
    }

    let chars: Vec<char> = lower
        .chars()
        .filter(|c| c.is_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(c))
        .collect();

    // 1. CJK unigrams + bigrams + trigrams
    for (i, &ch) in chars.iter().enumerate() {
        if ('\u{4e00}'..='\u{9fff}').contains(&ch) {
            let mut b = [0u8; 4];
            let s = ch.encode_utf8(&mut b);
            let h = fnv1a_hash(s.as_bytes(), 0x11);
            let idx = (h as usize) % DIM;
            let sign = if (h >> 8) & 1 == 0 { 1.0 } else { -1.0 };
            vec[idx] += sign * 0.9;
        }
        if i + 1 < chars.len() {
            let pair: String = chars[i..=i + 1].iter().collect();
            let h = fnv1a_hash(pair.as_bytes(), 0x22);
            let idx = (h as usize) % DIM;
            let sign = if (h >> 8) & 1 == 0 { 1.0 } else { -1.0 };
            vec[idx] += sign * 1.4;
        }
        if i + 2 < chars.len() {
            let tri: String = chars[i..=i + 2].iter().collect();
            let h = fnv1a_hash(tri.as_bytes(), 0x33);
            let idx = (h as usize) % DIM;
            let sign = if (h >> 8) & 1 == 0 { 1.0 } else { -1.0 };
            vec[idx] += sign * 1.7;
        }
    }

    // 2. Latin/alphanumeric whole tokens
    for tok in lower.split(|c: char| !c.is_ascii_alphanumeric()) {
        if tok.len() >= 2 {
            let h = fnv1a_hash(tok.as_bytes(), 0x44);
            let idx = (h as usize) % DIM;
            let sign = if (h >> 8) & 1 == 0 { 1.0 } else { -1.0 };
            vec[idx] += sign * 2.0;
        }
    }

    // L2 normalize
    let norm: f32 = vec.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 1e-6 {
        for x in &mut vec {
            *x /= norm;
        }
    }
    vec
}

pub fn encode_f32_le(v: &[f32; DIM]) -> Vec<u8> {
    let mut out = Vec::with_capacity(DIM * 4);
    for &x in v {
        out.extend_from_slice(&x.to_le_bytes());
    }
    out
}

pub fn cosine_blob(query_vec: &[f32; DIM], blob: &[u8]) -> f32 {
    if blob.len() != DIM * 4 {
        return 0.0;
    }
    let mut dot = 0.0f32;
    for (i, chunk) in blob.chunks_exact(4).enumerate() {
        let val = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        dot += query_vec[i] * val;
    }
    dot.clamp(0.0, 1.0)
}

pub fn upsert_memory_vector(
    conn: &Connection,
    owner_id: &str,
    kind: &str,
    id: &str,
    text: &str,
    updated_at: &str,
) {
    let _ = ensure_vectors_table(conn);
    let vec = embed_text_256(text);
    let blob = encode_f32_le(&vec);
    let _ = conn.execute(
        "INSERT OR REPLACE INTO memory_vectors (owner_id, kind, id, dim, vec_blob, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![owner_id, kind, id, DIM as i64, blob, updated_at],
    );
}

pub fn delete_memory_vector(conn: &Connection, owner_id: &str, kind: &str, id: &str) {
    let _ = ensure_vectors_table(conn);
    let _ = conn.execute(
        "DELETE FROM memory_vectors WHERE owner_id = ?1 AND kind = ?2 AND id = ?3",
        params![owner_id, kind, id],
    );
}

pub fn semantic_scores_for_owner(
    conn: &Connection,
    owner_id: &str,
    query: &str,
) -> HashMap<(String, String), f32> {
    let mut out = HashMap::new();
    let q = query.trim();
    if q.is_empty() {
        return out;
    }
    let _ = ensure_vectors_table(conn);
    let q_vec = embed_text_256(q);
    if let Ok(mut stmt) = conn.prepare(
        "SELECT kind, id, vec_blob FROM memory_vectors WHERE owner_id = ?1",
    ) {
        if let Ok(rows) = stmt.query_map(params![owner_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Vec<u8>>(2)?,
            ))
        }) {
            for row in rows.flatten() {
                let score = cosine_blob(&q_vec, &row.2);
                if score > 0.14 {
                    out.insert((row.0, row.1), score);
                }
            }
        }
    }
    out
}

pub fn backfill_missing_vectors(conn: &Connection, owner_id: &str) -> usize {
    let _ = ensure_vectors_table(conn);
    let mut inserted = 0usize;

    let durable_missing: Vec<(String, String, String, String)> = conn
        .prepare(
            "SELECT m.kind, m.id, m.topic || ' ' || m.text || ' ' || COALESCE(m.tags_json, ''), m.updated_at
             FROM memories m
             WHERE m.owner_id = ?1
               AND m.kind != 'episode'
               AND NOT EXISTS (
                   SELECT 1 FROM memory_vectors v
                   WHERE v.owner_id = m.owner_id AND v.kind = m.kind AND v.id = m.id
               )
             LIMIT 500",
        )
        .and_then(|mut st| {
            let rows = st.query_map(params![owner_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .unwrap_or_default();

    for (kind, id, text, updated_at) in durable_missing {
        upsert_memory_vector(conn, owner_id, &kind, &id, &text, &updated_at);
        inserted += 1;
    }

    let ep_missing: Vec<(String, String, String)> = conn
        .prepare(
            "SELECT e.id, e.topic || ' ' || e.user_quote || ' ' || e.summary, e.updated_at
             FROM episodes e
             WHERE e.owner_id = ?1
               AND NOT EXISTS (
                   SELECT 1 FROM memory_vectors v
                   WHERE v.owner_id = e.owner_id AND v.kind = 'episode' AND v.id = e.id
               )
             LIMIT 500",
        )
        .and_then(|mut st| {
            let rows = st.query_map(params![owner_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .unwrap_or_default();

    for (id, text, updated_at) in ep_missing {
        upsert_memory_vector(conn, owner_id, "episode", &id, &text, &updated_at);
        inserted += 1;
    }
    inserted
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semantic_vectors_score_related_cjk_and_latin_higher() {
        let a = embed_text_256("平时喜欢用纯白极简界面看记忆星图");
        let b = encode_f32_le(&embed_text_256("纯白界面记忆星图偏好"));
        let c = encode_f32_le(&embed_text_256("明天上午十点机场航班登机口"));
        let sim_related = cosine_blob(&a, &b);
        let sim_unrelated = cosine_blob(&a, &c);
        assert!(sim_related > sim_unrelated + 0.15);
    }
}
