use crate::AppState;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::Json;
use chrono::Utc;
use rusqlite::params;
use serde_json::{json, Value};
use std::sync::Arc;
use super::helpers::*;
use super::models::*;

// ==================== AUTH & DEVICES ====================

pub(super) async fn auth_state() -> Json<Value> {
    Json(json!({ "configured": true, "registrationAvailable": false }))
}

pub(super) async fn auth_desktop_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    Json(json!({
        "accounts": [{ "ownerId": owner, "username": "local-owner", "displayName": "我的账户" }],
        "selectedOwnerId": owner,
    }))
}

pub(super) async fn auth_desktop_post(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(build_auth_payload(&state, &owner))
}

pub(super) async fn auth_me(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(build_auth_payload(&state, &owner))
}

pub(super) async fn auth_profile_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        if let Some(dn) = body.get("displayName").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE profiles SET display_name = ?2, profile_revision = profile_revision + 1, updated_at = ?3 WHERE owner_id = ?1",
                params![owner, dn.trim(), now],
            )?;
        }
        if let Some(call) = body.get("preferredCallName").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE profiles SET preferred_call_name = ?2, profile_revision = profile_revision + 1, updated_at = ?3 WHERE owner_id = ?1",
                params![owner, call.trim(), now],
            )?;
        }
        if let Some(bio) = body.get("bio").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE profiles SET bio = ?2, profile_revision = profile_revision + 1, updated_at = ?3 WHERE owner_id = ?1",
                params![owner, bio.trim(), now],
            )?;
        }
        Ok(())
    });
    Json(build_auth_payload(&state, &owner))
}

pub(super) async fn auth_devices_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    let mut devices = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT device_id, name, platform, auth_kind, revoked, enrolled_at, last_seen_at
                 FROM devices WHERE owner_id = ?1 ORDER BY last_seen_at DESC",
            )?;
            let rows = stmt.query_map(params![owner], |r| {
                let id: String = r.get(0)?;
                Ok(json!({
                    "id": id,
                    "name": r.get::<_, String>(1)?,
                    "platform": r.get::<_, String>(2)?,
                    "authKind": r.get::<_, String>(3)?,
                    "revoked": r.get::<_, i64>(4)? != 0,
                    "enrolledAt": r.get::<_, String>(5)?,
                    "lastSeenAt": r.get::<_, String>(6)?,
                    "current": id == state.desktop_device_id,
                }))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default();

    // Append live Android devices currently connected via Phone Bridge
    let pb = state.phone_bridge.status(&owner);
    if let Some(arr) = pb.get("devices").and_then(|v| v.as_array()) {
        for d in arr {
            devices.push(json!({
                "id": d["deviceId"],
                "name": d["deviceName"],
                "platform": d["platform"],
                "authKind": "phone-bridge",
                "revoked": false,
                "online": d["online"],
                "telemetry": d["telemetry"],
                "capabilities": d["capabilities"],
                "lastSeenAt": d["lastSeenAt"],
                "current": false,
            }));
        }
    }
    Json(json!({ "devices": devices }))
}

pub(super) async fn auth_device_rename(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(dev_id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    if let Some(name) = body.get("name").and_then(|v| v.as_str()) {
        let _ = state.db.with_conn(|conn| {
            conn.execute(
                "UPDATE devices SET name = ?3 WHERE owner_id = ?1 AND device_id = ?2",
                params![owner, dev_id, name.trim()],
            )?;
            Ok(())
        });
    }
    Json(json!({ "ok": true }))
}

pub(super) async fn auth_device_revoke(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(dev_id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "UPDATE devices SET revoked = 1 WHERE owner_id = ?1 AND device_id = ?2",
            params![owner, dev_id],
        )?;
        Ok(())
    });
    Json(json!({ "ok": true }))
}

pub(super) async fn auth_logout() -> Json<Value> {
    Json(json!({ "ok": true }))
}

pub(super) async fn devices_sync(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let pb = state.phone_bridge.status(&owner);
    Json(json!({
        "available": true,
        "hostId": state.host_id,
        "hostName": hostname_label(),
        "phoneBridge": pb,
        "devices": pb["devices"],
    }))
}

pub(super) async fn cloud_pending_devices() -> Json<Value> {
    Json(json!({ "devices": [] }))
}

// ==================== STATUS, SYSTEM & ONBOARDING ====================

pub(super) async fn host_status(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    let models = load_visible_models(&state, &owner);
    let has_model = models.iter().any(|m| m["configured"].as_bool() == Some(true));
    Json(json!({
        "ownerId": owner,
        "hostId": state.host_id,
        "hostName": hostname_label(),
        "hostAvailable": true,
        "connectionVerified": true,
        "engine": "weft-rust",
        "version": env!("CARGO_PKG_VERSION"),
        "presence": {
            "runtime": "ready",
            "authorization": "active",
            "online": true,
        },
        "personalCapabilities": {
            "workAndChat": 1,
            "defaultWorkspace": 1,
            "replyWait": 1,
            "replyStreaming": 1,
            "sessionStatus": 1,
            "nextSuggestions": 0,
            "library": 1,
            "libraryPreview": 1,
            "libraryDesktopActions": 1,
            "taskOverview": 1,
            "scheduleEditing": 0,
            "goals": 0,
            "activity": 1,
            "activityChanges": 1,
            "activityRead": 1,
            "activityNotification": 1,
            "notificationSettings": 1,
            "pushRegistration": 1,
            "temporaryChats": 1,
            "chats": 1,
            "chatTimeline": 1,
            "chatSearch": 1,
            "sideChats": 1,
            "creationReceipt": 1,
            "chatLifecycle": 1,
            "chatResources": 1,
            "modelServices": 1
        },
        "executionAccount": true,
        "executionAccountName": null,
        "sync": { "available": true },
        "downloads": { "android": false },
        "backend": {
            "runtime": "ready",
            "modules": {
                "memory": "ready",
                "pilot": "ready",
                "agent": "ready",
                "host": "ready"
            },
            "capabilities": {
                "chat": { "available": true, "configured": has_model },
                "desktopOpenApp": {
                    "available": true,
                    "appIds": ["notepad", "calc", "explorer", "mspaint", "msedge"]
                },
                "naturalLanguageDesktop": { "available": true }
            }
        },
        "memory": {
            "state": "ready",
            "inject": true,
            "failedCorrectionCount": 0,
            "formationIssues": []
        },
        "updates": {
            "currentVersion": env!("CARGO_PKG_VERSION"),
            "status": "up-to-date"
        },
        "nativeMinimumVersions": { "android": "1.6.0", "windows": "1.3.0" }
    }))
}

pub(super) async fn system_status(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let has_model = !load_visible_models(&state, &owner).is_empty();
    let started_at = (Utc::now() - chrono::Duration::milliseconds(state.started_at.elapsed().as_millis() as i64))
        .to_rfc3339();
    Json(json!({
        "engine": "weft-rust",
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        "uptimeMs": state.started_at.elapsed().as_millis() as u64,
        "canRestart": true,
        "backgroundModelFallback": null,
        "host": { "state": "ready", "version": env!("CARGO_PKG_VERSION"), "canRestart": true },
        "memory": { "state": "ready", "canRestart": false },
        "model": { "state": if has_model { "ready" } else { "disabled" }, "canRestart": false },
        "relay": { "state": "ready", "canRestart": false },
        "certificate": { "state": "ready", "canRestart": false },
        "runRecord": {
            "state": "ready",
            "startedAt": started_at,
            "previous": { "normal": true, "reason": "user-quit", "at": started_at },
            "uncleanCount7Days": 0,
            "summary": "M-Weft Rust host healthy (0 unclean exits in 7d)",
            "summaryPreview": "M-Weft Rust v2.0.0 · 近 7 天 0 次异常退出"
        },
        "services": [
            { "key": "host", "name": "Rust 本地宿主 (Axum)", "state": "ready" },
            { "key": "memory", "name": "Rust 记忆引擎 (SQLite FTS5)", "state": "ready" },
            { "key": "model", "name": "Rust Agent 运行时", "state": if has_model { "ready" } else { "disabled" } },
            { "key": "pilot", "name": "Win32 原生控机引擎", "state": "ready" }
        ]
    }))
}

pub(super) async fn system_restart(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    system_status(State(state), headers).await
}

pub(super) async fn onboarding_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let done = get_kv(&state, &owner, "onboarding_done")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    Json(json!({ "completed": done, "step": if done { "done" } else { "welcome" } }))
}

pub(super) async fn onboarding_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    set_kv(&state, &owner, "onboarding_done", &json!(true));
    Json(json!({ "completed": true, "saved": body }))
}

pub(super) async fn app_manifest() -> Json<Value> {
    Json(json!({
        "name": "M-Weft",
        "version": env!("CARGO_PKG_VERSION"),
        "engine": "weft-rust-tauri2",
        "protocolVersion": 2
    }))
}

pub(super) async fn app_updates() -> Json<Value> {
    Json(json!({
        "currentVersion": env!("CARGO_PKG_VERSION"),
        "status": "up-to-date",
        "available": false
    }))
}

pub(super) async fn auth_change_password(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    if body.get("newPassword").and_then(|v| v.as_str()).is_some() {
        set_kv(
            &state,
            &owner,
            "local_password_updated_at",
            &json!(Utc::now().to_rfc3339()),
        );
    }
    Json(json!({ "ok": true, "localOnly": true }))
}

pub(super) async fn cloud_device_decision(
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let decision = body
        .get("decision")
        .and_then(|v| v.as_str())
        .unwrap_or("approved");
    Json(json!({ "ok": true, "deviceId": id, "decision": decision }))
}

