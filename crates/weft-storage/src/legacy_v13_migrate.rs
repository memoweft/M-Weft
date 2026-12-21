//! Automatic one-shot lossless migration from legacy M-Weft 1.3.x data directories
//! (`personal-access/store.json`, `dsh-home/weftmate-history.sqlite`, `weftmate-settings.json`,
//! `weftmate-model.enc` + `Local State`, and `memory-home/*`) into `mweft.db`.
//!
//! Strictly non-destructive: original 1.3.x files are read-only and never modified or removed.

use crate::legacy_import::import_legacy_owner_dir;
use crate::legacy_v13_sessions::{load_history_events_by_session, migrate_sessions_and_events};
use crate::{StorageError, WeftDb};
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;

const MIGRATION_KEY: &str = "legacy_v13_migrated_v1";

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyV13MigrationReport {
    pub ran: bool,
    pub legacy_owner_id: String,
    pub projects_imported: usize,
    pub model_services_imported: usize,
    pub model_keys_migrated: usize,
    pub sessions_imported: usize,
    pub events_imported: usize,
    pub devices_imported: usize,
    pub manual_memories_imported: usize,
    pub core_memories_imported: usize,
    pub episodes_imported: usize,
    pub portrait_imported: bool,
}

fn load_legacy_credential_map(data_dir: &Path) -> HashMap<String, String> {
    let enc_path = data_dir.join("weftmate-model.enc");
    let Ok(bytes) = std::fs::read(&enc_path) else {
        return HashMap::new();
    };
    let Ok(plain) = weft_core::dpapi::decrypt_electron_safe_storage(data_dir, &bytes) else {
        return HashMap::new();
    };
    let Ok(doc) = serde_json::from_slice::<Value>(&plain) else {
        return HashMap::new();
    };
    let mut out = HashMap::new();
    if let Some(creds) = doc.get("credentials").and_then(Value::as_object) {
        for (k, v) in creds {
            if let Some(s) = v.as_str().filter(|s| !s.is_empty()) {
                out.insert(k.clone(), s.to_string());
            }
        }
    }
    out
}

fn map_legacy_provider(interface_type: &str) -> &'static str {
    if interface_type.to_ascii_lowercase().contains("anthropic") {
        "anthropic"
    } else {
        "openai"
    }
}

fn derive_legacy_env_keys(profile_id: &str) -> [String; 2] {
    let hex_digest = weft_core::crypto::sha256_hex(profile_id.as_bytes()).to_ascii_uppercase();
    [
        format!("WEFTMATE_{}_API_KEY", &hex_digest[..24]),
        format!("WEFTMATE_LLM_KEY_{}", &hex_digest[..32]),
    ]
}

fn lookup_profile_key<'a>(
    legacy_creds: &'a HashMap<String, String>,
    id: &str,
) -> Option<&'a String> {
    if let Some(v) = legacy_creds.get(id) {
        return Some(v);
    }
    for env_key in derive_legacy_env_keys(id) {
        if let Some(v) = legacy_creds.get(&env_key) {
            return Some(v);
        }
    }
    None
}

fn lookup_service_api_key<'a>(
    legacy_creds: &'a HashMap<String, String>,
    sid: &str,
    svc: &Value,
) -> Option<&'a String> {
    if let Some(cid) = svc.get("credentialProfileId").and_then(Value::as_str) {
        if let Some(v) = lookup_profile_key(legacy_creds, cid) {
            return Some(v);
        }
    }
    if let Some(v) = lookup_profile_key(legacy_creds, sid) {
        return Some(v);
    }
    if let Some(arr) = svc.get("models").and_then(Value::as_array) {
        for m in arr {
            for field in ["profileId", "credentialProfileId", "accountModelId", "id"] {
                if let Some(k) = m.get(field).and_then(Value::as_str) {
                    if let Some(v) = lookup_profile_key(legacy_creds, k) {
                        return Some(v);
                    }
                }
            }
        }
    }
    None
}

pub fn migrate_legacy_v13_data_dir(
    db: &WeftDb,
    data_dir: &Path,
    owner_id: &str,
    vault_key: &[u8; 32],
) -> Result<LegacyV13MigrationReport, StorageError> {
    let mut report = LegacyV13MigrationReport::default();

    let already_done: Option<String> = db.with_conn(|conn| {
        conn.query_row(
            "SELECT value_json FROM kv_settings WHERE owner_id = ?1 AND key = ?2",
            params![owner_id, MIGRATION_KEY],
            |r| r.get(0),
        )
        .optional()
        .map_err(Into::into)
    })?;
    if already_done.is_some() {
        return Ok(report);
    }

    let store_path = data_dir.join("personal-access").join("store.json");
    if !store_path.is_file() {
        return Ok(report);
    }
    let raw_store = std::fs::read_to_string(&store_path)?;
    let Ok(store) = serde_json::from_str::<Value>(&raw_store) else {
        return Ok(report);
    };
    let Some(accounts) = store.get("accounts").and_then(Value::as_object) else {
        return Ok(report);
    };
    let desktop_owner = store
        .get("desktopOwnerId")
        .and_then(Value::as_str)
        .filter(|id| accounts.contains_key(*id))
        .or_else(|| accounts.keys().next().map(String::as_str));
    let Some(legacy_owner_id) = desktop_owner else {
        return Ok(report);
    };
    let Some(acc) = accounts.get(legacy_owner_id) else {
        return Ok(report);
    };

    report.ran = true;
    report.legacy_owner_id = legacy_owner_id.to_string();
    let now = Utc::now().to_rfc3339();
    let legacy_creds = load_legacy_credential_map(data_dir);
    let history_by_session = load_history_events_by_session(data_dir);
    let legacy_appearance = std::fs::read_to_string(data_dir.join("weftmate-settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("appearance").cloned());

    let mut legacy_model_id_map: HashMap<String, String> = HashMap::new();
    let mut first_active_model_profile: Option<String> = None;

    db.with_conn(|conn| {
        let tx = conn.transaction()?;

        // 1. Account profile & avatar ({ mimeType, dataBase64 } JSON preserved verbatim)
        if let Some(acct_obj) = acc.get("account").and_then(Value::as_object) {
            let username = acct_obj.get("username").and_then(Value::as_str).unwrap_or("local-owner");
            let display_name = acct_obj
                .get("displayName")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("我的账户");
            let avatar_data = acct_obj.get("avatar").filter(|v| !v.is_null()).map(|v| {
                if let Some(s) = v.as_str() {
                    s.to_string()
                } else {
                    v.to_string()
                }
            });
            let rev = acct_obj.get("profileRevision").and_then(Value::as_i64).unwrap_or(1);
            let preferred_name = acc.pointer("/personalization/preferredName").and_then(Value::as_str).unwrap_or("");
            let bio = acc.pointer("/personalization/bio").and_then(Value::as_str).unwrap_or("");
            tx.execute(
                "INSERT INTO profiles (owner_id, username, display_name, preferred_call_name, bio, avatar_data, profile_revision, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(owner_id) DO UPDATE SET
                   username = excluded.username,
                   display_name = excluded.display_name,
                   preferred_call_name = excluded.preferred_call_name,
                   bio = excluded.bio,
                   avatar_data = COALESCE(excluded.avatar_data, profiles.avatar_data),
                   profile_revision = excluded.profile_revision,
                   updated_at = excluded.updated_at",
                params![owner_id, username, display_name, preferred_name, bio, avatar_data, rev, now],
            )?;
        }

        // 2. Personalization, notifications, approvals, appearance
        if let Some(pers) = acc.get("personalization").filter(|v| v.is_object()) {
            tx.execute(
                "INSERT OR REPLACE INTO kv_settings (owner_id, key, value_json, updated_at) VALUES (?1, 'settings_personalization', ?2, ?3)",
                params![owner_id, pers.to_string(), now],
            )?;
        }
        if let Some(notif) = acc.get("notificationSettings").filter(|v| v.is_object()) {
            tx.execute(
                "INSERT OR REPLACE INTO kv_settings (owner_id, key, value_json, updated_at) VALUES (?1, 'settings_notifications', ?2, ?3)",
                params![owner_id, notif.to_string(), now],
            )?;
        }
        let approvals = json!({
            "mode": acc.get("defaultApprovalMode").and_then(Value::as_str).unwrap_or("auto"),
            "workSwitchMode": acc.get("workSwitchMode").and_then(Value::as_str).unwrap_or("seamless"),
            "rules": acc.get("permissionRules").cloned().unwrap_or_else(|| json!({})),
        });
        tx.execute(
            "INSERT OR REPLACE INTO kv_settings (owner_id, key, value_json, updated_at) VALUES (?1, 'settings_approvals', ?2, ?3)",
            params![owner_id, approvals.to_string(), now],
        )?;
        if let Some(app_val) = &legacy_appearance {
            tx.execute(
                "INSERT OR REPLACE INTO kv_settings (owner_id, key, value_json, updated_at) VALUES (?1, 'settings_appearance', ?2, ?3)",
                params![owner_id, app_val.to_string(), now],
            )?;
        }

        // 3. Projects
        if let Some(projects) = acc.get("projects").and_then(Value::as_object) {
            for (pid, proj) in projects {
                if proj.get("removed").and_then(Value::as_bool).unwrap_or(false)
                    || proj.get("revoked").and_then(Value::as_bool).unwrap_or(false)
                {
                    continue;
                }
                let name = proj.get("name").and_then(Value::as_str).unwrap_or("项目");
                let path = proj.get("rootFinalPath").or_else(|| proj.get("rootPath")).and_then(Value::as_str).unwrap_or("");
                if path.is_empty() {
                    continue;
                }
                let rev = proj.get("revision").and_then(Value::as_i64).unwrap_or(1);
                let created_at = proj.get("createdAt").and_then(Value::as_str).unwrap_or(&now);
                let updated_at = proj.get("updatedAt").and_then(Value::as_str).unwrap_or(created_at);
                let inserted = tx.execute(
                    "INSERT OR IGNORE INTO projects (owner_id, project_id, name, path, is_default, revoked, revision, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, 0, 0, ?5, ?6, ?7)",
                    params![owner_id, pid, name, path, rev, created_at, updated_at],
                )?;
                if inserted > 0 {
                    report.projects_imported += 1;
                }
            }
        }

        // 4. Active model services + re-sealed API keys
        if let Some(services) = acc.get("modelServices").and_then(Value::as_object) {
            for (sid, svc) in services {
                if svc.get("status").and_then(Value::as_str).unwrap_or("active") != "active" {
                    continue;
                }
                let name = svc.get("name").and_then(Value::as_str).unwrap_or("模型服务");
                let base_url = svc.get("baseUrl").and_then(Value::as_str).unwrap_or("");
                if base_url.is_empty() {
                    continue;
                }
                let provider = map_legacy_provider(
                    svc.get("interfaceType").and_then(Value::as_str).unwrap_or("openai-compatible"),
                );
                let selected_mid = svc.get("selectedModelId").and_then(Value::as_str);
                let api_key_sealed = lookup_service_api_key(&legacy_creds, sid, svc)
                    .and_then(|plain| weft_core::crypto::seal_secret_b64(vault_key, plain.as_bytes()).ok())
                    .unwrap_or_default();
                if !api_key_sealed.is_empty() {
                    report.model_keys_migrated += 1;
                }
                let mut models_norm: Vec<Value> = Vec::new();
                if let Some(arr) = svc.get("models").and_then(Value::as_array) {
                    for m in arr {
                        let mid = m.get("modelId").or_else(|| m.get("id")).and_then(Value::as_str)
                            .or_else(|| m.as_str()).unwrap_or("").trim();
                        if mid.is_empty() {
                            continue;
                        }
                        let mname = m.get("name").and_then(Value::as_str).unwrap_or(mid);
                        let combined = format!("{sid}:{mid}");
                        if let Some(old_pid) = m.get("profileId").and_then(Value::as_str) {
                            legacy_model_id_map.insert(old_pid.to_string(), combined.clone());
                        }
                        if let Some(old_aid) = m.get("accountModelId").and_then(Value::as_str) {
                            legacy_model_id_map.insert(old_aid.to_string(), combined.clone());
                        }
                        if first_active_model_profile.is_none() || selected_mid == Some(mid) {
                            first_active_model_profile = Some(combined);
                        }
                        models_norm.push(json!({
                            "id": mid,
                            "modelId": mid,
                            "name": mname,
                            "enabled": m.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                            "supportsThinking": m.get("supportsThinking").and_then(Value::as_bool).unwrap_or(true),
                            "supportsVision": m.get("supportsVision").and_then(Value::as_bool).unwrap_or(true),
                        }));
                    }
                }
                if models_norm.is_empty() {
                    if let Some(sel) = selected_mid {
                        first_active_model_profile.get_or_insert(format!("{sid}:{sel}"));
                        models_norm.push(json!({ "id": sel, "modelId": sel, "name": sel, "enabled": true, "supportsThinking": true, "supportsVision": true }));
                    }
                }
                let created_at = svc.get("createdAt").and_then(Value::as_str).unwrap_or(&now);
                let updated_at = svc.get("updatedAt").and_then(Value::as_str).unwrap_or(created_at);
                let inserted = tx.execute(
                    "INSERT OR IGNORE INTO model_services
                        (owner_id, service_id, name, provider, base_url, api_key_sealed, models_json, selected_model_id, status, created_at, updated_at)
                     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'active',?9,?10)",
                    params![
                        owner_id, sid, name, provider, base_url, api_key_sealed,
                        serde_json::to_string(&models_norm)?, selected_mid, created_at, updated_at,
                    ],
                )?;
                if inserted > 0 {
                    report.model_services_imported += 1;
                }
            }
        }

        let mapped_default = acc
            .get("lastChatModelProfileId")
            .or_else(|| acc.get("defaultModelProfileId"))
            .and_then(Value::as_str)
            .and_then(|old| legacy_model_id_map.get(old).cloned())
            .or(first_active_model_profile.clone());
        if let Some(def_id) = &mapped_default {
            let bg_id = acc.get("backgroundModelProfileId").and_then(Value::as_str)
                .and_then(|old| legacy_model_id_map.get(old).cloned());
            tx.execute(
                "INSERT OR REPLACE INTO kv_settings (owner_id, key, value_json, updated_at) VALUES (?1, 'settings_models', ?2, ?3)",
                params![owner_id, json!({ "defaultModelProfileId": def_id, "backgroundModelProfileId": bg_id }).to_string(), now],
            )?;
        }

        // 5. Active devices
        if let Some(devices) = acc.get("devices").and_then(Value::as_object) {
            let mut active_devs: Vec<(&String, &Value)> = devices
                .iter()
                .filter(|(_, d)| !d.get("revoked").and_then(Value::as_bool).unwrap_or(false))
                .collect();
            active_devs.sort_by(|a, b| {
                b.1.get("lastSeenAt").and_then(Value::as_str).unwrap_or("")
                    .cmp(a.1.get("lastSeenAt").and_then(Value::as_str).unwrap_or(""))
            });
            for (did, d) in active_devs.into_iter().take(24) {
                let dname = d.get("name").and_then(Value::as_str).unwrap_or("设备");
                let auth_kind = d.get("authKind").and_then(Value::as_str).unwrap_or("phone");
                let platform = if auth_kind == "desktop" { "windows" } else { "mobile" };
                let enrolled = d.get("enrolledAt").and_then(Value::as_str).unwrap_or(&now);
                let seen = d.get("lastSeenAt").and_then(Value::as_str).unwrap_or(enrolled);
                let inserted = tx.execute(
                    "INSERT OR IGNORE INTO devices (owner_id, device_id, name, platform, auth_kind, revoked, enrolled_at, last_seen_at)
                     VALUES (?1,?2,?3,?4,?5,0,?6,?7)",
                    params![owner_id, did, dname, platform, auth_kind, enrolled, seen],
                )?;
                if inserted > 0 {
                    report.devices_imported += 1;
                }
            }
        }

        // 6. Sessions & historical events
        migrate_sessions_and_events(
            &tx, owner_id, acc, &history_by_session, &legacy_model_id_map,
            &mapped_default, &now, &mut report,
        )?;

        tx.commit()?;
        Ok(())
    })?;

    // 7. Long-term memories, portrait, consolidation & timeline
    let mem_home = data_dir.join("personal-access").join("accounts").join(legacy_owner_id).join("memory-home");
    if mem_home.is_dir() {
        if let Ok(mrep) = import_legacy_owner_dir(db, owner_id, &mem_home) {
            report.manual_memories_imported = mrep.manual_imported;
            report.core_memories_imported = mrep.core_memories_imported;
            report.episodes_imported = mrep.episodes_imported;
            report.portrait_imported = mrep.portrait_imported;
        }
    }

    let marker = serde_json::to_string(&report)?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO kv_settings (owner_id, key, value_json, updated_at) VALUES (?1, ?2, ?3, ?4)",
            params![owner_id, MIGRATION_KEY, marker, now],
        )?;
        Ok(())
    })?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use uuid::Uuid;

    #[test]
    fn migrates_legacy_v13_store_history_and_memories_idempotently() {
        let dir = std::env::temp_dir().join(format!("mweft-v13-mig-{}", Uuid::new_v4().simple()));
        let pa = dir.join("personal-access");
        let mem = pa.join("accounts").join("owner-legacy-1").join("memory-home");
        let dsh = dir.join("dsh-home");
        std::fs::create_dir_all(mem.join("memoweft")).unwrap();
        std::fs::create_dir_all(&dsh).unwrap();

        let store = json!({
            "version": 1,
            "desktopOwnerId": "owner-legacy-1",
            "accounts": {
                "owner-legacy-1": {
                    "account": { "username": "alice", "displayName": "Alice", "avatar": { "mimeType": "image/jpeg", "dataBase64": "AAAA" }, "profileRevision": 3 },
                    "personalization": { "preferredName": "Ali", "bio": "Engineer", "defaultDeepThinking": true },
                    "projects": { "proj-1": { "name": "Demo", "rootPath": "C:/Demo", "revoked": false, "removed": false } },
                    "modelServices": {
                        "svc-1": { "name": "Local", "baseUrl": "http://127.0.0.1:8081/v1", "interfaceType": "openai-compatible", "status": "active", "selectedModelId": "qwen", "models": [{ "id": "qwen", "name": "Qwen" }] }
                    },
                    "sessions": { "sess-old-1": { "title": "Old Chat", "pinned": true, "archived": false, "deepThinking": true } },
                    "chatIdentity": {
                        "chats": { "chat-old-1": { "chatId": "chat-old-1", "kind": "side", "createdAt": "2026-12-01T00:00:00Z" } },
                        "segments": { "seg-1": { "chatId": "chat-old-1", "sessionId": "sess-old-1" } },
                        "sessionSegments": { "sess-old-1": "seg-1" }
                    }
                }
            }
        });
        std::fs::write(pa.join("store.json"), store.to_string()).unwrap();

        let hconn = Connection::open(dsh.join("weftmate-history.sqlite")).unwrap();
        hconn.execute_batch("CREATE TABLE events (session TEXT, seq INTEGER, body TEXT);").unwrap();
        hconn.execute("INSERT INTO events VALUES (?1, 1, ?2)", params!["sess-old-1", json!({"seq":1,"type":"user.message","data":{"text":"hello"},"at":"2026-12-01T00:01:00Z"}).to_string()]).unwrap();
        hconn.execute("INSERT INTO events VALUES (?1, 2, ?2)", params!["sess-old-1", json!({"seq":2,"type":"assistant.message","data":{"text":"hi there","modelThinking":"plan"},"at":"2026-12-01T00:01:05Z"}).to_string()]).unwrap();
        drop(hconn);

        std::fs::write(mem.join("curated-memories.json"), json!({ "manualItems": [{ "id": "m1", "text": "Prefers concise replies", "pinned": true }], "portrait": { "bullets": ["Born in 1995"] } }).to_string()).unwrap();

        let db = WeftDb::open(&dir.join("mweft.db")).unwrap();
        let key = [1u8; 32];
        let r1 = migrate_legacy_v13_data_dir(&db, &dir, "owner-local-default", &key).unwrap();
        assert!(r1.ran);
        assert_eq!(r1.projects_imported, 1);
        assert_eq!(r1.model_services_imported, 1);
        assert_eq!(r1.sessions_imported, 1);
        assert_eq!(r1.events_imported, 2);
        assert_eq!(r1.manual_memories_imported, 1);
        assert!(r1.portrait_imported);

        let r2 = migrate_legacy_v13_data_dir(&db, &dir, "owner-local-default", &key).unwrap();
        assert!(!r2.ran);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
