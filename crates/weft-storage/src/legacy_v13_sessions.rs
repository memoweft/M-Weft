//! Session & historical event migrator for legacy v1.3.x (`store.json` + `dsh-home/weftmate-history.sqlite`).

use crate::legacy_v13_migrate::LegacyV13MigrationReport;
use crate::StorageError;
use chrono::Utc;
use rusqlite::{params, Connection, OpenFlags, Transaction};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use uuid::Uuid;

fn derive_title_from_text(text: &str) -> String {
    let cleaned: String = text
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim()
        .chars()
        .take(28)
        .collect();
    if cleaned.is_empty() {
        "历史对话".to_string()
    } else {
        cleaned
    }
}

pub(crate) fn load_history_events_by_session(
    data_dir: &Path,
) -> HashMap<String, Vec<(i64, String, Value, String)>> {
    let mut map: HashMap<String, Vec<(i64, String, Value, String)>> = HashMap::new();
    let hist_path = data_dir.join("dsh-home").join("weftmate-history.sqlite");
    if !hist_path.is_file() {
        return map;
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = Connection::open_with_flags(&hist_path, flags) else {
        return map;
    };
    let Ok(mut stmt) = conn.prepare("SELECT session, seq, body FROM events ORDER BY session, seq ASC") else {
        return map;
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
        ))
    }) else {
        return map;
    };
    for (sess, seq, body) in rows.flatten() {
        let Ok(parsed) = serde_json::from_str::<Value>(&body) else {
            continue;
        };
        let ev_type = parsed
            .get("type")
            .or_else(|| parsed.get("kind"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if ev_type.is_empty() {
            continue;
        }
        let data = parsed.get("data").cloned().unwrap_or_else(|| json!({}));
        let at = parsed
            .get("at")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| Utc::now().to_rfc3339());
        map.entry(sess).or_default().push((seq, ev_type, data, at));
    }
    map
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn migrate_sessions_and_events(
    tx: &Transaction<'_>,
    owner_id: &str,
    acc: &Value,
    history_by_session: &HashMap<String, Vec<(i64, String, Value, String)>>,
    legacy_model_id_map: &HashMap<String, String>,
    mapped_default: &Option<String>,
    now: &str,
    report: &mut LegacyV13MigrationReport,
) -> Result<(), StorageError> {
    let session_segments = acc.pointer("/chatIdentity/sessionSegments").and_then(Value::as_object);
    let segments_obj = acc.pointer("/chatIdentity/segments").and_then(Value::as_object);
    let chats_obj = acc.pointer("/chatIdentity/chats").and_then(Value::as_object);
    let store_sessions = acc.get("sessions").and_then(Value::as_object);

    let mut all_session_ids: Vec<String> = Vec::new();
    if let Some(ss) = store_sessions {
        for k in ss.keys() {
            all_session_ids.push(k.clone());
        }
    }
    for k in history_by_session.keys() {
        if !all_session_ids.contains(k) {
            all_session_ids.push(k.clone());
        }
    }

    for sid in &all_session_ids {
        let s_meta = store_sessions.and_then(|m| m.get(sid));
        let seg_id = session_segments.and_then(|m| m.get(sid)).and_then(Value::as_str);
        let seg_meta = seg_id.and_then(|id| segments_obj.and_then(|m| m.get(id)));
        let chat_id = seg_meta
            .and_then(|m| m.get("chatId"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("chat-legacy-{sid}"));
        let chat_meta = chats_obj.and_then(|m| m.get(&chat_id));

        let evs = history_by_session.get(sid);
        if s_meta.is_none() && evs.map(|v| v.is_empty()).unwrap_or(true) {
            continue;
        }
        let kind = chat_meta.and_then(|c| c.get("kind")).and_then(Value::as_str).unwrap_or("side");
        let explicit_title = s_meta
            .and_then(|s| s.get("title"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty());
        let derived_title = explicit_title.map(str::to_string).unwrap_or_else(|| {
            if kind == "main" {
                "M-Weft".to_string()
            } else {
                evs.and_then(|list| {
                    list.iter()
                        .find(|(_, t, _, _)| t == "user.message")
                        .and_then(|(_, _, d, _)| d.get("text").and_then(Value::as_str))
                        .map(derive_title_from_text)
                })
                .unwrap_or_else(|| "历史对话".to_string())
            }
        });

        let project_id = s_meta.and_then(|s| s.get("projectId")).and_then(Value::as_str);
        let model_profile_id = s_meta
            .and_then(|s| s.get("modelProfileId"))
            .and_then(Value::as_str)
            .and_then(|old| legacy_model_id_map.get(old).cloned())
            .or_else(|| mapped_default.clone());
        let approval_mode = s_meta.and_then(|s| s.get("approvalMode")).and_then(Value::as_str).unwrap_or("auto");
        let deep_thinking = s_meta.and_then(|s| s.get("deepThinking")).and_then(Value::as_bool).unwrap_or(true);
        let thinking_effort = s_meta
            .and_then(|s| s.get("thinkingEffort"))
            .and_then(Value::as_str)
            .unwrap_or(if deep_thinking { "high" } else { "off" });
        let pinned = s_meta.and_then(|s| s.get("pinned")).and_then(Value::as_bool).unwrap_or(kind == "main");
        let archived = s_meta.and_then(|s| s.get("archived")).and_then(Value::as_bool).unwrap_or(false);
        let unread = s_meta.and_then(|s| s.get("unread")).and_then(Value::as_bool).unwrap_or(false);

        let created_at = evs
            .and_then(|v| v.first().map(|e| e.3.as_str()))
            .or_else(|| s_meta.and_then(|s| s.get("attachedAt")).and_then(Value::as_str))
            .or_else(|| chat_meta.and_then(|c| c.get("createdAt")).and_then(Value::as_str))
            .unwrap_or(now);
        let updated_at = evs.and_then(|v| v.last().map(|e| e.3.as_str())).unwrap_or(created_at);

        let inserted = tx.execute(
            "INSERT OR IGNORE INTO sessions (
                owner_id, session_id, chat_id, kind, title, project_id, model_profile_id,
                approval_mode, deep_thinking, thinking_effort, pinned, archived, unread,
                running, revision, content_revision, created_at, updated_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,0,1,1,?14,?15)",
            params![
                owner_id, sid, chat_id, kind, derived_title, project_id, model_profile_id,
                approval_mode, i32::from(deep_thinking), thinking_effort, i32::from(pinned),
                i32::from(archived), i32::from(unread), created_at, updated_at,
            ],
        )?;
        if inserted > 0 {
            report.sessions_imported += 1;
        }
        if let Some(list) = evs {
            for (orig_seq, ev_type, data, at) in list {
                let event_id = format!("ev-v13-{sid}-{orig_seq}-{}", &Uuid::new_v4().simple().to_string()[..6]);
                let data_s = serde_json::to_string(data)?;
                tx.execute(
                    "INSERT INTO session_events (owner_id, session_id, chat_id, event_id, event_type, data_json, created_at)
                     VALUES (?1,?2,?3,?4,?5,?6,?7)",
                    params![owner_id, sid, chat_id, event_id, ev_type, data_s, at],
                )?;
                report.events_imported += 1;
            }
        }
    }

    if report.sessions_imported > 0 {
        let placeholder_sid = format!("sess-main-{owner_id}");
        let has_events: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM session_events WHERE owner_id = ?1 AND session_id = ?2",
                params![owner_id, placeholder_sid],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let has_real_main: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM sessions WHERE owner_id = ?1 AND kind = 'main' AND session_id != ?2",
                params![owner_id, placeholder_sid],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if has_events == 0 && has_real_main > 0 {
            let _ = tx.execute(
                "DELETE FROM sessions WHERE owner_id = ?1 AND session_id = ?2",
                params![owner_id, placeholder_sid],
            );
        }
    }

    Ok(())
}
