use crate::AppState;
use axum::http::HeaderMap;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::path::PathBuf;

pub(super) fn owner_id_of(state: &AppState, headers: &HeaderMap) -> String {
    headers
        .get("x-mweft-owner")
        .or_else(|| headers.get("x-weftmate-owner"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.default_owner_id.clone())
}

pub(super) fn get_kv(state: &AppState, owner: &str, key: &str) -> Option<Value> {
    state
        .db
        .with_conn(|conn| {
            let s: Option<String> = conn
                .query_row(
                    "SELECT value_json FROM kv_settings WHERE owner_id = ?1 AND key = ?2",
                    params![owner, key],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(s.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()))
        })
        .ok()
        .flatten()
}

pub(super) fn set_kv(state: &AppState, owner: &str, key: &str, value: &Value) {
    let now = Utc::now().to_rfc3339();
    let json_s = serde_json::to_string(value).unwrap_or_else(|_| "{}".to_string());
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO kv_settings (owner_id, key, value_json, updated_at) VALUES (?1,?2,?3,?4)",
            params![owner, key, json_s, now],
        )?;
        Ok(())
    });
}

pub(super) fn default_thinking_for_owner(state: &AppState, owner: &str) -> (bool, String) {
    let default_deep = get_kv(state, owner, "settings_personalization")
        .and_then(|v| v.get("defaultDeepThinking").and_then(Value::as_bool))
        .unwrap_or(true);
    let effort = if default_deep { "high" } else { "off" };
    (default_deep, effort.to_string())
}

pub(super) fn ensure_owner_bootstrap(state: &AppState, owner: &str) {
    let now = Utc::now().to_rfc3339();
    let host_name = hostname_label();
    let (default_deep, default_effort) = default_thinking_for_owner(state, owner);
    let deep_i = i32::from(default_deep);
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "INSERT OR IGNORE INTO profiles (owner_id, username, display_name, preferred_call_name, bio, profile_revision, updated_at)
             VALUES (?1, 'local-owner', '我的账户', '', '', 1, ?2)",
            params![owner, now],
        )?;
        conn.execute(
            "INSERT OR IGNORE INTO devices (owner_id, device_id, name, platform, auth_kind, revoked, enrolled_at, last_seen_at)
             VALUES (?1, ?2, ?3, 'windows', 'desktop', 0, ?4, ?4)",
            params![owner, state.desktop_device_id, host_name, now],
        )?;
        // Ensure a main chat exists for the owner
        let main_session = format!("sess-main-{owner}");
        let main_chat = format!("chat-main-{owner}");
        let has_any_main: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sessions WHERE owner_id = ?1 AND kind = 'main'",
                params![owner],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if has_any_main == 0 {
            conn.execute(
                "INSERT OR IGNORE INTO sessions (owner_id, session_id, chat_id, kind, title, approval_mode, deep_thinking, thinking_effort, pinned, archived, unread, running, revision, content_revision, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'main', 'M-Weft', 'auto', ?4, ?5, 1, 0, 0, 0, 1, 1, ?6, ?6)",
                params![owner, main_session, main_chat, deep_i, default_effort, now],
            )?;
        }
        let _ = conn.execute(
            "UPDATE sessions SET title = 'M-Weft' WHERE owner_id = ?1 AND kind = 'main' AND title IN ('Mweft', 'WeftMate', '')",
            params![owner],
        );
        if default_deep {
            let has_events: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM session_events WHERE owner_id = ?1 AND session_id = ?2",
                    params![owner, main_session],
                    |r| r.get(0),
                )
                .unwrap_or(1);
            if has_events == 0 {
                let _ = conn.execute(
                    "UPDATE sessions SET deep_thinking = 1, thinking_effort = 'high'
                     WHERE owner_id = ?1 AND session_id = ?2 AND deep_thinking = 0 AND thinking_effort = 'off'",
                    params![owner, main_session],
                );
            }
        }
        Ok(())
    });
}

pub(super) fn hostname_label() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "M-Weft-Desktop".to_string())
}

pub(super) fn pick_default_workspace_dir(data_dir: &std::path::Path) -> PathBuf {
    // Prefer an explicit workspace folder outside system root when available
    let candidate = data_dir.join("Workspace");
    let _ = std::fs::create_dir_all(&candidate);
    candidate
}

pub(super) fn build_auth_payload(state: &AppState, owner: &str) -> Value {
    ensure_owner_bootstrap(state, owner);
    let (username, display_name, preferred_call_name, bio, avatar_data, rev) = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT username, display_name, preferred_call_name, bio, avatar_data, profile_revision FROM profiles WHERE owner_id = ?1",
                params![owner],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, i64>(5)?,
                    ))
                },
            )
            .map_err(Into::into)
        })
        .unwrap_or_else(|_| ("local-owner".to_string(), "我的账户".to_string(), String::new(), String::new(), None, 1));

    let avatar_val = avatar_data
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            if s.starts_with('{') {
                serde_json::from_str::<Value>(s).unwrap_or(Value::Null)
            } else {
                Value::String(s.to_string())
            }
        })
        .unwrap_or(Value::Null);

    let expires = (Utc::now() + chrono::Duration::days(30)).to_rfc3339();
    json!({
        "account": {
            "ownerId": owner,
            "username": username,
            "displayName": display_name,
            "preferredCallName": preferred_call_name,
            "bio": bio,
            "avatar": avatar_val,
            "profileRevision": rev,
        },
        "device": {
            "id": state.desktop_device_id,
            "name": hostname_label(),
            "authKind": "desktop",
            "expiresAt": expires,
            "scopes": ["sessions:read", "commands:write", "account:manage"],
        },
        "local": true,
        "csrfToken": state.csrf_token,
    })
}

