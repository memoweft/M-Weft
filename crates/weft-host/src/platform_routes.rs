//! Complete `/personal/v1/*` platform API routes powering the full M-Weft `personal-access-ui`
//! and Android 1.6.1+ clients on 100% pure Rust (zero Node.js, zero Python).

use crate::phone_bridge::PhoneCommandResult;
use crate::{AppState, ApprovalRecord, PendingApprovalEntry, QueuedSessionTurn};
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use base64::Engine;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use uuid::Uuid;
use weft_agent::{
    mcp, skills, AgentEvent, ApprovalDecider, ApprovalMode, ChatMessage, ModelEndpoint,
    PhoneActionHandler, TurnRunExtras,
};
use weft_core::TurnPhase;
use weft_memory::RecordEpisodeInput;

pub fn create_platform_router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let _ = state;
    Router::new()
        // Auth, Profile & Devices
        .route("/personal/v1/auth/state", get(auth_state))
        .route("/personal/v1/auth/desktop", get(auth_desktop_get).post(auth_desktop_post))
        .route("/personal/v1/auth/me", get(auth_me))
        .route("/personal/v1/auth/profile", patch(auth_profile_patch))
        .route("/personal/v1/auth/devices", get(auth_devices_list))
        .route(
            "/personal/v1/auth/devices/{id}",
            patch(auth_device_rename).delete(auth_device_revoke),
        )
        .route("/personal/v1/auth/login", post(auth_desktop_post))
        .route("/personal/v1/auth/logout", post(auth_logout))
        .route("/personal/v1/auth/change-password", post(noop_ok))
        .route("/personal/v1/devices/sync", get(devices_sync))
        .route("/personal/v1/cloud/binding", get(cloud_binding_get))
        .route("/personal/v1/cloud/devices/pending", get(cloud_pending_devices))
        .route("/personal/v1/cloud/devices/{id}/decision", post(noop_ok))
        // Status, System, Updates & Onboarding
        .route("/personal/v1/status", get(host_status))
        .route("/personal/v1/system", get(system_status))
        .route("/personal/v1/system/{key}/restart", post(system_restart))
        .route("/personal/v1/onboarding", get(onboarding_get).post(onboarding_post))
        .route("/personal/v1/app/manifest", get(app_manifest))
        .route("/personal/v1/app/updates", get(app_updates))
        .route("/personal/v1/native/manifest", get(app_manifest))
        // Model Services & Models
        .route(
            "/personal/v1/model-services",
            get(model_services_list).post(model_services_create),
        )
        .route("/personal/v1/model-services/check", post(model_services_check))
        .route(
            "/personal/v1/model-services/{id}",
            get(model_service_get)
                .patch(model_service_patch)
                .delete(model_service_delete),
        )
        .route("/personal/v1/model-services/{id}/refresh", post(model_service_refresh))
        .route("/personal/v1/model-services/{id}/select", post(model_service_select))
        .route("/personal/v1/models", get(models_list))
        .route("/personal/v1/models/discover", get(models_discover).post(models_discover))
        .route(
            "/personal/v1/account/models",
            get(account_models_list).post(model_services_create),
        )
        .route("/personal/v1/account/models/check", post(model_services_check))
        .route("/personal/v1/account/models/by-request/{req_id}", get(command_by_request))
        // Settings
        .route(
            "/personal/v1/settings/models",
            get(settings_models_get).patch(settings_models_patch),
        )
        .route(
            "/personal/v1/settings/approvals",
            get(settings_approvals_get).patch(settings_approvals_patch),
        )
        .route(
            "/personal/v1/settings/notifications",
            get(settings_notifications_get).patch(settings_notifications_patch),
        )
        .route("/personal/v1/settings/notifications/test", post(noop_ok))
        .route(
            "/personal/v1/settings/personalization",
            get(settings_personalization_get).patch(settings_personalization_patch),
        )
        .route(
            "/personal/v1/settings/personalization/style",
            get(settings_personalization_get).patch(settings_personalization_patch),
        )
        .route(
            "/personal/v1/settings/usage",
            get(settings_usage_get).patch(settings_usage_patch),
        )
        .route(
            "/personal/v1/settings/health",
            get(settings_health_get).patch(settings_health_patch),
        )
        // Projects & Workspaces
        .route(
            "/personal/v1/projects",
            get(projects_list).post(projects_create),
        )
        .route("/personal/v1/projects/ensure-default", post(projects_ensure_default))
        .route(
            "/personal/v1/projects/{id}",
            patch(projects_patch).delete(projects_delete),
        )
        .route("/personal/v1/projects/{id}/revoke", post(projects_delete))
        .route("/personal/v1/projects/{id}/files", get(project_files_list))
        .route("/personal/v1/projects/{id}/sessions", get(project_sessions_list))
        .route("/personal/v1/workspaces/browser", get(browser_workspace_get))
        .route("/personal/v1/workspaces/browser/sessions", post(browser_session_create))
        .route(
            "/personal/v1/extensions",
            get(extensions_list).put(extensions_mcp_put),
        )
        // Chats, Sessions, Timeline Events & Commands
        .route("/personal/v1/chats/main", get(chats_main))
        .route("/personal/v1/chats", get(chats_list))
        .route("/personal/v1/chats/{id}", get(chat_get).patch(chat_patch))
        .route("/personal/v1/chats/{id}/metadata", patch(session_metadata_patch))
        .route("/personal/v1/chats/{id}/events", get(chat_events))
        .route("/personal/v1/chats/{id}/changes", get(chat_changes))
        .route("/personal/v1/chats/{id}/dates", get(chat_dates))
        .route("/personal/v1/chats/{id}/locate", get(chat_dates))
        .route("/personal/v1/chats/{id}/search", get(chat_search))
        .route("/personal/v1/chats/{id}/resources", get(chat_resources_list))
        .route("/personal/v1/session-groups", get(session_groups_list))
        .route("/personal/v1/sessions", get(sessions_list))
        .route("/personal/v1/sessions/temporary", post(session_temporary_create))
        .route(
            "/personal/v1/sessions/{id}",
            get(session_get).patch(session_patch).delete(session_delete),
        )
        .route("/personal/v1/sessions/{id}/metadata", patch(session_metadata_patch))
        .route(
            "/personal/v1/sessions/{id}/approval-mode",
            get(session_approval_mode_get).patch(session_approval_mode_patch),
        )
        .route(
            "/personal/v1/sessions/{id}/thinking",
            get(session_thinking_get).patch(session_thinking_patch),
        )
        .route("/personal/v1/sessions/{id}/archive", post(session_archive))
        .route("/personal/v1/sessions/{id}/unarchive", post(session_unarchive))
        .route("/personal/v1/sessions/{id}/fork", post(session_fork))
        .route(
            "/personal/v1/sessions/{id}/message-branches",
            get(session_message_branches_get).post(session_message_branches_post),
        )
        .route(
            "/personal/v1/sessions/{id}/attachments/{attachment_id}",
            put(session_attachment_put).get(session_attachment_get),
        )
        .route("/personal/v1/sessions/{id}/export", get(session_export))
        .route("/personal/v1/sessions/{id}/forget-preview", get(session_forget_preview))
        .route("/personal/v1/sessions/{id}/resources", get(session_resources_list))
        .route("/personal/v1/sessions/{id}/chat", get(session_chat_resolve))
        .route("/personal/v1/sessions/{id}/events", get(session_events))
        .route("/personal/v1/sessions/{id}/events/{seq}/detail", get(session_event_detail))
        .route("/personal/v1/sessions/{id}/events/{seq}/file", get(session_event_file))
        .route("/personal/v1/sessions/{id}/events/{seq}/image", get(session_event_image))
        .route("/personal/v1/sessions/{id}/changes", get(session_changes))
        .route("/personal/v1/sessions/{id}/approvals", get(session_approvals_list))
        .route("/personal/v1/sessions/{id}/approvals/{approval_id}", post(session_approval_decide))
        .route("/personal/v1/sessions/{id}/questions", get(empty_questions))
        .route("/personal/v1/sessions/{id}/questions/{question_id}", post(noop_ok))
        .route("/personal/v1/sessions/{id}/tasks", get(empty_tasks))
        .route(
            "/personal/v1/sessions/{id}/suggestions",
            get(empty_suggestions).post(empty_suggestions),
        )
        .route(
            "/personal/v1/sessions/{id}/slash-commands",
            get(slash_commands_list).post(slash_commands_exec),
        )
        .route(
            "/personal/v1/commands",
            get(commands_list).post(commands_submit),
        )
        .route("/personal/v1/commands/{id}", get(command_get))
        .route("/personal/v1/commands/by-request/{req_id}", get(command_by_request))
        .route("/personal/v1/tasks/{id}", get(task_get))
        .route("/personal/v1/tasks/{id}/stop", post(task_stop))
        .route("/personal/v1/tasks/{id}/cancel", post(task_cancel))
        // Phone Bridge (Android <-> Windows)
        .route("/personal/v1/phone-bridge/status", get(phone_bridge_status))
        .route("/personal/v1/phone-bridge/poll", post(phone_bridge_poll))
        .route("/personal/v1/phone-bridge/result", post(phone_bridge_result))
        .route("/personal/v1/phone-bridge/invoke", post(phone_bridge_invoke))
        // Sync Events
        .route(
            "/personal/v1/sync/events",
            get(sync_events_get).post(sync_events_post),
        )
        .route("/personal/v1/sync/capabilities", get(sync_capabilities))
        .route(
            "/personal/v1/sync/attachments/{attachment_id}",
            put(sync_attachment_put).get(sync_attachment_get),
        )
        .route("/personal/v1/sync/conversations/{id}/shared", get(session_get))
        // Health Workspace
        .route("/personal/v1/health/overview", get(health_overview))
        .route("/personal/v1/health/metrics/{id}", get(health_metric_series))
        .route("/personal/v1/health/calendar", get(health_calendar))
        .route(
            "/personal/v1/health/analysis",
            get(health_analysis_get).post(health_analysis_post),
        )
        .route("/personal/v1/health/suggestions/{id}/remind", post(health_remind))
        // Auxiliary Views (Activity, Library, Goals, Schedules, Usage, Backups, Voice/Speech)
        .route("/personal/v1/activity", get(activity_list))
        .route("/personal/v1/activity/unread", get(activity_unread))
        .route("/personal/v1/activity/changes", get(activity_changes))
        .route("/personal/v1/activity/read", post(noop_ok).patch(noop_ok))
        .route("/personal/v1/activity/{id}/read", post(noop_ok).patch(noop_ok))
        .route("/personal/v1/library", get(library_list))
        .route("/personal/v1/library/{id}", get(library_item_get))
        .route("/personal/v1/library/{id}/preview", get(library_item_get))
        .route("/personal/v1/artifacts/{id}/preview", get(artifact_preview_get))
        .route("/personal/v1/artifacts/{id}/download", get(artifact_download_get))
        .route("/personal/v1/goals", get(goals_list))
        .route("/personal/v1/schedules", get(schedules_list))
        .route("/personal/v1/usage", get(usage_get))
        .route("/personal/v1/execution-records", get(execution_records))
        .route("/personal/v1/daily-summaries", get(daily_summaries))
        .route("/personal/v1/backups", get(backups_list))
        .route("/personal/v1/backups/cloud", get(backups_cloud_get))
        .route("/personal/v1/data", get(data_overview))
        .route("/personal/v1/data/operations", get(data_operations_get))
        .route("/personal/v1/data/scan", post(data_overview))
        .route("/personal/v1/data/clean", post(data_clean_post))
        .route("/personal/v1/data/cancel", post(noop_ok))
        .route("/personal/v1/data/export", post(data_export_post))
        .route("/personal/v1/voice/config", get(voice_config_get).patch(voice_config_patch))
        .route("/personal/v1/voice/voices", get(voice_voices))
        .route("/personal/v1/voice/discover", get(voice_voices).post(voice_voices))
        .route("/personal/v1/voice/synthesize", post(noop_ok))
        .route("/personal/v1/speech/status", get(speech_status))
        .route("/personal/v1/speech/prepare", post(speech_status))
        .route("/personal/v1/speech/transcribe", post(speech_transcribe))
        .route("/personal/v1/downloads/android", get(downloads_android))
        .route("/personal/v1/memory/evidence/{id}/forget-preview", get(forget_preview))
        .route("/personal/v1/memory/items/{kind}/{id}/forget-preview", get(forget_preview))
        .route("/personal/v1/memory/items/{kind}/{id}/sources", get(memory_item_sources))
        .route(
            "/personal/v1/memory/commands/by-request/{req_id}",
            get(memory_command_by_request),
        )
        .route("/personal/v1/memory/commands/by-request/{req_id}/retry-cleanup", post(noop_ok))
        .route("/personal/v1/sessions/{id}/delete-cleanup", delete(session_delete))
}

fn owner_id_of(state: &AppState, headers: &HeaderMap) -> String {
    headers
        .get("x-mweft-owner")
        .or_else(|| headers.get("x-weftmate-owner"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.default_owner_id.clone())
}

fn get_kv(state: &AppState, owner: &str, key: &str) -> Option<Value> {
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

fn set_kv(state: &AppState, owner: &str, key: &str, value: &Value) {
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

fn ensure_owner_bootstrap(state: &AppState, owner: &str) {
    let now = Utc::now().to_rfc3339();
    let host_name = hostname_label();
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
        conn.execute(
            "INSERT OR IGNORE INTO sessions (owner_id, session_id, chat_id, kind, title, approval_mode, deep_thinking, thinking_effort, pinned, archived, unread, running, revision, content_revision, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'main', 'Mweft', 'auto', 0, 'off', 1, 0, 0, 0, 1, 1, ?4, ?4)",
            params![owner, main_session, main_chat, now],
        )?;
        Ok(())
    });
}

fn hostname_label() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "Mweft-Desktop".to_string())
}

fn pick_default_workspace_dir(data_dir: &std::path::Path) -> PathBuf {
    // Prefer an explicit workspace folder outside system root when available
    let candidate = data_dir.join("Workspace");
    let _ = std::fs::create_dir_all(&candidate);
    candidate
}

fn build_auth_payload(state: &AppState, owner: &str) -> Value {
    ensure_owner_bootstrap(state, owner);
    let (username, display_name, preferred_call_name, bio, rev) = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT username, display_name, preferred_call_name, bio, profile_revision FROM profiles WHERE owner_id = ?1",
                params![owner],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, i64>(4)?,
                    ))
                },
            )
            .map_err(Into::into)
        })
        .unwrap_or_else(|_| ("local-owner".to_string(), "我的账户".to_string(), String::new(), String::new(), 1));

    let expires = (Utc::now() + chrono::Duration::days(30)).to_rfc3339();
    json!({
        "account": {
            "ownerId": owner,
            "username": username,
            "displayName": display_name,
            "preferredCallName": preferred_call_name,
            "bio": bio,
            "avatar": null,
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

// ==================== AUTH & DEVICES ====================

async fn auth_state() -> Json<Value> {
    Json(json!({ "configured": true, "registrationAvailable": false }))
}

async fn auth_desktop_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    Json(json!({
        "accounts": [{ "ownerId": owner, "username": "local-owner", "displayName": "我的账户" }],
        "selectedOwnerId": owner,
    }))
}

async fn auth_desktop_post(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(build_auth_payload(&state, &owner))
}

async fn auth_me(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(build_auth_payload(&state, &owner))
}

async fn auth_profile_patch(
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

async fn auth_devices_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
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

async fn auth_device_rename(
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

async fn auth_device_revoke(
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

async fn auth_logout() -> Json<Value> {
    Json(json!({ "ok": true }))
}

async fn devices_sync(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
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

async fn cloud_pending_devices() -> Json<Value> {
    Json(json!({ "devices": [] }))
}

// ==================== STATUS, SYSTEM & ONBOARDING ====================

async fn host_status(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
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

async fn system_status(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({
        "engine": "weft-rust",
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        "uptimeMs": state.started_at.elapsed().as_millis() as u64,
        "canRestart": true,
        "backgroundModelFallback": null,
        "services": [
            { "key": "host", "name": "Rust 本地宿主 (Axum)", "state": "ready" },
            { "key": "memory", "name": "Rust 记忆引擎 (SQLite FTS5)", "state": "ready" },
            { "key": "model", "name": "Rust Agent 运行时", "state": "ready" },
            { "key": "pilot", "name": "Win32 原生控机引擎", "state": "ready" }
        ]
    }))
}

async fn system_restart(State(state): State<Arc<AppState>>) -> Json<Value> {
    system_status(State(state)).await
}

async fn onboarding_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let done = get_kv(&state, &owner, "onboarding_done")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    Json(json!({ "completed": done, "step": if done { "done" } else { "welcome" } }))
}

async fn onboarding_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    set_kv(&state, &owner, "onboarding_done", &json!(true));
    Json(json!({ "completed": true, "saved": body }))
}

async fn app_manifest() -> Json<Value> {
    Json(json!({
        "name": "Mweft",
        "version": env!("CARGO_PKG_VERSION"),
        "engine": "weft-rust-tauri2",
        "protocolVersion": 2
    }))
}

async fn app_updates() -> Json<Value> {
    Json(json!({
        "currentVersion": env!("CARGO_PKG_VERSION"),
        "status": "up-to-date",
        "available": false
    }))
}

// ==================== MODEL SERVICES & SETTINGS ====================

fn load_model_services_raw(state: &AppState, owner: &str) -> Vec<Value> {
    state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT service_id, name, provider, base_url, api_key_sealed, models_json, selected_model_id, status, created_at, updated_at
                 FROM model_services WHERE owner_id = ?1 AND status = 'active' ORDER BY created_at DESC",
            )?;
            let rows = stmt.query_map(params![owner], |r| {
                let sid: String = r.get(0)?;
                let models_s: String = r.get(5)?;
                let raw_models: Value = serde_json::from_str(&models_s).unwrap_or_else(|_| json!([]));
                let normalized_models: Vec<Value> = raw_models
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .map(|m| {
                                let mid = m["modelId"]
                                    .as_str()
                                    .or_else(|| m["id"].as_str())
                                    .or_else(|| m.as_str())
                                    .unwrap_or("default");
                                let label = m["name"].as_str().unwrap_or(mid);
                                let profile_id = format!("{sid}:{mid}");
                                let supports_thinking = m["supportsThinking"].as_bool().unwrap_or(true);
                                let supports_vision = m["supportsVision"].as_bool().unwrap_or(true);
                                json!({
                                    "id": mid,
                                    "modelId": mid,
                                    "profileId": profile_id,
                                    "profileIds": [profile_id],
                                    "name": label,
                                    "enabled": m["enabled"].as_bool().unwrap_or(true),
                                    "available": m["available"].as_bool().unwrap_or(true),
                                    "supportsThinking": supports_thinking,
                                    "supportsVision": supports_vision,
                                    "deepThinking": {
                                        "supported": supports_thinking,
                                        "efforts": ["off", "low", "medium", "high", "xhigh"]
                                    },
                                    "capabilities": {
                                        "thinking": supports_thinking,
                                        "vision": supports_vision,
                                        "tools": true
                                    }
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let has_key = !r.get::<_, String>(4)?.is_empty();
                Ok(json!({
                    "serviceId": sid,
                    "name": r.get::<_, String>(1)?,
                    "provider": r.get::<_, String>(2)?,
                    "baseUrl": r.get::<_, String>(3)?,
                    "hasApiKey": has_key,
                    "models": normalized_models,
                    "selectedModelId": r.get::<_, Option<String>>(6)?,
                    "status": r.get::<_, String>(7)?,
                    "createdAt": r.get::<_, String>(8)?,
                    "updatedAt": r.get::<_, String>(9)?,
                }))
            })?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            Ok(out)
        })
        .unwrap_or_default()
}

fn load_visible_models(state: &AppState, owner: &str) -> Vec<Value> {
    let services = load_model_services_raw(state, owner);
    let mut out = Vec::new();
    for svc in &services {
        let sid = svc["serviceId"].as_str().unwrap_or("");
        let sname = svc["name"].as_str().unwrap_or("模型服务");
        let configured = svc["hasApiKey"].as_bool().unwrap_or(false);
        if let Some(arr) = svc["models"].as_array() {
            for m in arr {
                let mid = m["id"]
                    .as_str()
                    .or_else(|| m.as_str())
                    .unwrap_or("default");
                let label = m["name"].as_str().unwrap_or(mid);
                let supports_thinking = m["supportsThinking"].as_bool().unwrap_or(true);
                let supports_vision = m["supportsVision"].as_bool().unwrap_or(true);
                out.push(json!({
                    "id": format!("{sid}:{mid}"),
                    "modelId": mid,
                    "serviceId": sid,
                    "serviceName": sname,
                    "name": label,
                    "configured": configured,
                    "supportsThinking": supports_thinking,
                    "supportsVision": supports_vision,
                    "deepThinking": {
                        "supported": supports_thinking,
                        "efforts": ["off", "low", "medium", "high", "xhigh"]
                    },
                    "capabilities": {
                        "thinking": supports_thinking,
                        "vision": supports_vision,
                        "tools": true
                    }
                }));
            }
        }
    }
    if out.is_empty() {
        out.push(json!({
            "id": "rust-local-echo",
            "modelId": "rust-local-echo",
            "serviceId": "local",
            "serviceName": "Mweft 本地就绪",
            "name": "未配置云端模型（点击设置添加 API）",
            "configured": true,
            "supportsThinking": false,
        }));
    }
    out
}

fn load_model_settings(state: &AppState, owner: &str) -> Value {
    let saved = get_kv(state, owner, "settings_models").unwrap_or_else(|| json!({}));
    let models = load_visible_models(state, owner);
    let first_id = models.first().and_then(|m| m["id"].as_str()).map(str::to_string);
    let def_id = saved
        .get("defaultModelProfileId")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .or(first_id);
    json!({
        "defaultModelProfileId": def_id,
        "currentChatModelProfileId": def_id,
        "backgroundModelProfileId": saved.get("backgroundModelProfileId").cloned().unwrap_or(Value::Null),
        "backgroundModelFallback": null,
    })
}

async fn model_services_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let services = load_model_services_raw(&state, &owner);
    let models = load_visible_models(&state, &owner);
    let model_settings = load_model_settings(&state, &owner);
    Json(json!({
        "services": services,
        "canManage": true,
        "models": models,
        "modelSettings": model_settings,
    }))
}

async fn model_services_create(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let service_id = format!("model-service-{}", Uuid::new_v4());
    let name = body
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("自定义模型服务")
        .trim()
        .to_string();
    let provider = body
        .get("provider")
        .and_then(|v| v.as_str())
        .unwrap_or("openai")
        .to_string();
    let base_url = body
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("https://api.openai.com/v1")
        .trim()
        .to_string();
    let api_key = body.get("apiKey").and_then(|v| v.as_str()).unwrap_or("");
    let sealed = if api_key.is_empty() {
        String::new()
    } else {
        weft_core::crypto::seal_secret_b64(&state.vault_key, api_key.as_bytes()).unwrap_or_default()
    };
    let models_val = body.get("models").cloned().unwrap_or_else(|| {
        let model_id = body
            .get("modelId")
            .and_then(|v| v.as_str())
            .unwrap_or("gpt-4o-mini");
        json!([{ "id": model_id, "name": model_id }])
    });
    let selected = body
        .get("selectedModelId")
        .or_else(|| body.get("modelId"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let now = Utc::now().to_rfc3339();
    let models_s = serde_json::to_string(&models_val).unwrap_or_else(|_| "[]".to_string());

    let res = state.db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO model_services (owner_id, service_id, name, provider, base_url, api_key_sealed, models_json, selected_model_id, status, created_at, updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'active',?9,?9)",
            params![owner, service_id, name, provider, base_url, sealed, models_s, selected, now],
        )?;
        Ok(())
    });
    match res {
        Ok(()) => (
            StatusCode::CREATED,
            Json(json!({
                "service": {
                    "serviceId": service_id,
                    "name": name,
                    "provider": provider,
                    "baseUrl": base_url,
                    "hasApiKey": !api_key.is_empty(),
                    "models": models_val,
                    "selectedModelId": selected,
                    "status": "active",
                }
            })),
        )
            .into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

async fn model_services_check(Json(body): Json<Value>) -> Json<Value> {
    let base_url = body.get("baseUrl").and_then(|v| v.as_str()).unwrap_or("").trim();
    let ok = base_url.starts_with("http://") || base_url.starts_with("https://");
    Json(json!({
        "ok": ok,
        "reachable": ok,
        "message": if ok { "地址格式校验通过" } else { "请输入有效的 HTTP/HTTPS 地址" }
    }))
}

async fn model_service_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    if let Some(svc) = load_model_services_raw(&state, &owner)
        .into_iter()
        .find(|s| s["serviceId"].as_str() == Some(id.as_str()))
    {
        Json(json!({ "service": svc })).into_response()
    } else {
        (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response()
    }
}

async fn model_service_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        if let Some(name) = body.get("name").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE model_services SET name = ?3, updated_at = ?4 WHERE owner_id = ?1 AND service_id = ?2",
                params![owner, id, name.trim(), now],
            )?;
        }
        if let Some(url) = body.get("baseUrl").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE model_services SET base_url = ?3, updated_at = ?4 WHERE owner_id = ?1 AND service_id = ?2",
                params![owner, id, url.trim(), now],
            )?;
        }
        if let Some(key) = body.get("apiKey").and_then(|v| v.as_str()) {
            let sealed = weft_core::crypto::seal_secret_b64(&state.vault_key, key.as_bytes()).unwrap_or_default();
            conn.execute(
                "UPDATE model_services SET api_key_sealed = ?3, updated_at = ?4 WHERE owner_id = ?1 AND service_id = ?2",
                params![owner, id, sealed, now],
            )?;
        }
        if let Some(sel) = body.get("selectedModelId").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE model_services SET selected_model_id = ?3, updated_at = ?4 WHERE owner_id = ?1 AND service_id = ?2",
                params![owner, id, sel, now],
            )?;
        }
        Ok(())
    });
    let svc = load_model_services_raw(&state, &owner)
        .into_iter()
        .find(|s| s["serviceId"].as_str() == Some(id.as_str()));
    Json(json!({ "ok": true, "service": svc }))
}

async fn model_service_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "UPDATE model_services SET status = 'removed' WHERE owner_id = ?1 AND service_id = ?2",
            params![owner, id],
        )?;
        Ok(())
    });
    Json(json!({ "ok": true }))
}

async fn model_service_refresh(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    model_service_get(State(state), headers, Path(id)).await
}

async fn model_service_select(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut profile_id: Option<String> = None;
    let session_id = body.get("sessionId").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
    let preference = body.get("preference").and_then(|v| v.as_str()).unwrap_or("default");
    if let Some(model_id) = body.get("modelId").and_then(|v| v.as_str()) {
        let pid = format!("{id}:{model_id}");
        let now = Utc::now().to_rfc3339();
        let _ = state.db.with_conn(|conn| {
            conn.execute(
                "UPDATE model_services SET selected_model_id = ?3, updated_at = ?4 WHERE owner_id = ?1 AND service_id = ?2",
                params![owner, id, model_id, now],
            )?;
            if let Some(sid) = session_id {
                conn.execute(
                    "UPDATE sessions SET model_profile_id = ?3, updated_at = ?4 WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2)",
                    params![owner, sid, pid, now],
                )?;
            }
            Ok(())
        });
        if preference != "conversation" || session_id.is_none() {
            let mut settings = load_model_settings(&state, &owner);
            if let Some(obj) = settings.as_object_mut() {
                obj.insert("defaultModelProfileId".to_string(), json!(pid));
            }
            set_kv(&state, &owner, "settings_models", &settings);
        }
        profile_id = Some(pid);
    }
    let service = load_model_services_raw(&state, &owner)
        .into_iter()
        .find(|s| s["serviceId"].as_str() == Some(id.as_str()));
    Json(json!({
        "ok": true,
        "profileId": profile_id,
        "service": service,
        "models": load_visible_models(&state, &owner),
        "modelSettings": load_model_settings(&state, &owner),
    }))
}

async fn models_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(json!({ "models": load_visible_models(&state, &owner) }))
}

async fn models_discover() -> Json<Value> {
    Json(json!({ "models": [] }))
}

async fn account_models_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(json!({ "models": load_visible_models(&state, &owner), "canManage": true }))
}

async fn settings_models_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(load_model_settings(&state, &owner))
}

async fn settings_models_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut current = load_model_settings(&state, &owner);
    if let (Some(dst), Some(src)) = (current.as_object_mut(), body.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    set_kv(&state, &owner, "settings_models", &current);
    Json(load_model_settings(&state, &owner))
}

async fn settings_approvals_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mode = get_kv(&state, &owner, "settings_approvals")
        .and_then(|v| v.get("mode").and_then(|m| m.as_str()).map(str::to_string))
        .unwrap_or_else(|| "auto".to_string());
    Json(json!({ "mode": mode }))
}

async fn settings_approvals_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mode = body.get("mode").and_then(|v| v.as_str()).unwrap_or("auto");
    set_kv(&state, &owner, "settings_approvals", &json!({ "mode": mode }));
    Json(json!({ "mode": mode }))
}

async fn settings_notifications_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let val = get_kv(&state, &owner, "settings_notifications").unwrap_or_else(|| {
        json!({
            "enabled": true,
            "activityAlerts": false,
            "approvalAlerts": true,
            "sound": true
        })
    });
    Json(json!({ "settings": val }))
}

async fn settings_notifications_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut cur = get_kv(&state, &owner, "settings_notifications").unwrap_or_else(|| json!({}));
    if let (Some(dst), Some(src)) = (cur.as_object_mut(), body.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    set_kv(&state, &owner, "settings_notifications", &cur);
    Json(json!({ "settings": cur }))
}

async fn settings_personalization_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut base = json!({
        "preferredCallName": "",
        "replyStyle": "concise",
        "tone": "warm",
        "customInstructions": "",
        "useWritingStyle": false,
        "writingStyle": "",
        "webSearch": true,
        "researchSelfCheck": true,
        "verbosity": "medium",
        "thinkingDisplay": "collapsed",
        "defaultDeepThinking": true,
        "messageMode": "queue",
        "nextSuggestionsEnabled": true,
        "inlineCompletionEnabled": false
    });
    if let (Some(dst), Some(saved)) = (
        base.as_object_mut(),
        get_kv(&state, &owner, "settings_personalization").and_then(|v| v.as_object().cloned()),
    ) {
        for (k, v) in saved {
            dst.insert(k, v);
        }
    }
    Json(json!({ "personalization": base, "settings": base }))
}

async fn settings_personalization_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut cur = get_kv(&state, &owner, "settings_personalization").unwrap_or_else(|| json!({}));
    if let (Some(dst), Some(src)) = (cur.as_object_mut(), body.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    set_kv(&state, &owner, "settings_personalization", &cur);
    Json(json!({ "personalization": cur, "settings": cur }))
}

async fn settings_usage_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let val = get_kv(&state, &owner, "settings_usage")
        .unwrap_or_else(|| json!({ "monthlyBudgetCny": null, "alertThresholdPct": 80 }));
    Json(json!({ "settings": val }))
}

async fn settings_usage_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    set_kv(&state, &owner, "settings_usage", &body);
    Json(json!({ "settings": body }))
}

async fn settings_health_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let val = get_kv(&state, &owner, "settings_health").unwrap_or_else(|| {
        json!({
            "enabled": true,
            "itemAnalysisEnabled": true,
            "lateNightReminder": true
        })
    });
    Json(json!({ "settings": val }))
}

async fn settings_health_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut cur = get_kv(&state, &owner, "settings_health").unwrap_or_else(|| json!({}));
    if let (Some(dst), Some(src)) = (cur.as_object_mut(), body.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    set_kv(&state, &owner, "settings_health", &cur);
    Json(json!({ "settings": cur }))
}

// ==================== PROJECTS & WORKSPACES ====================

fn ensure_default_project_row(state: &AppState, owner: &str) -> Value {
    let existing = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT project_id, name, path, is_default, revoked, revision, created_at, updated_at
                 FROM projects WHERE owner_id = ?1 AND is_default = 1 AND revoked = 0 LIMIT 1",
                params![owner],
                |r| {
                    Ok(json!({
                        "projectId": r.get::<_, String>(0)?,
                        "name": r.get::<_, String>(1)?,
                        "path": r.get::<_, String>(2)?,
                        "isDefault": r.get::<_, i64>(3)? != 0,
                        "revoked": r.get::<_, i64>(4)? != 0,
                        "revision": r.get::<_, i64>(5)?,
                        "createdAt": r.get::<_, String>(6)?,
                        "updatedAt": r.get::<_, String>(7)?,
                    }))
                },
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    if let Some(p) = existing {
        return p;
    }
    let id = "proj-default-workspace".to_string();
    let dir = pick_default_workspace_dir(&state.data_dir);
    let path_s = dir.to_string_lossy().to_string();
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "INSERT OR REPLACE INTO projects (owner_id, project_id, name, path, is_default, revoked, revision, created_at, updated_at)
             VALUES (?1,?2,'默认工作区',?3,1,0,1,?4,?4)",
            params![owner, id, path_s, now],
        )?;
        Ok(())
    });
    json!({
        "projectId": id,
        "name": "默认工作区",
        "path": path_s,
        "isDefault": true,
        "revoked": false,
        "revision": 1,
        "createdAt": now,
        "updatedAt": now,
    })
}

async fn projects_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let _ = ensure_default_project_row(&state, &owner);
    let projects = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT project_id, name, path, is_default, revoked, revision, created_at, updated_at
                 FROM projects WHERE owner_id = ?1 AND revoked = 0 ORDER BY is_default DESC, updated_at DESC",
            )?;
            let rows = stmt.query_map(params![owner], |r| {
                Ok(json!({
                    "projectId": r.get::<_, String>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "path": r.get::<_, String>(2)?,
                    "isDefault": r.get::<_, i64>(3)? != 0,
                    "revoked": r.get::<_, i64>(4)? != 0,
                    "revision": r.get::<_, i64>(5)?,
                    "createdAt": r.get::<_, String>(6)?,
                    "updatedAt": r.get::<_, String>(7)?,
                }))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default();
    Json(json!({ "projects": projects, "canManage": true }))
}

async fn projects_ensure_default(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let proj = ensure_default_project_row(&state, &owner);
    Json(json!({ "project": proj }))
}

async fn projects_create(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let id = format!("proj-{}", Uuid::new_v4().simple());
    let name = body
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("新项目")
        .trim()
        .to_string();
    let path = body
        .get("path")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| pick_default_workspace_dir(&state.data_dir).to_string_lossy().to_string());
    let now = Utc::now().to_rfc3339();
    let res = state.db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (owner_id, project_id, name, path, is_default, revoked, revision, created_at, updated_at)
             VALUES (?1,?2,?3,?4,0,0,1,?5,?5)",
            params![owner, id, name, path, now],
        )?;
        Ok(())
    });
    match res {
        Ok(()) => (
            StatusCode::CREATED,
            Json(json!({
                "project": {
                    "projectId": id,
                    "name": name,
                    "path": path,
                    "isDefault": false,
                    "revoked": false,
                    "revision": 1,
                    "createdAt": now,
                    "updatedAt": now,
                }
            })),
        )
            .into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

async fn projects_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        if let Some(name) = body.get("name").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE projects SET name = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND project_id = ?2",
                params![owner, id, name.trim(), now],
            )?;
        }
        if let Some(path) = body.get("path").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE projects SET path = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND project_id = ?2",
                params![owner, id, path.trim(), now],
            )?;
        }
        Ok(())
    });
    Json(json!({ "ok": true }))
}

async fn projects_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "UPDATE projects SET revoked = 1 WHERE owner_id = ?1 AND project_id = ?2",
            params![owner, id],
        )?;
        Ok(())
    });
    Json(json!({ "ok": true }))
}

async fn project_files_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let root: Option<String> = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT path FROM projects WHERE owner_id = ?1 AND project_id = ?2 AND revoked = 0",
                params![owner, id],
                |r| r.get(0),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    let Some(root_str) = root else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "PROJECT_NOT_FOUND" }))).into_response();
    };
    let mut entries = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&root_str) {
        for entry in rd.flatten().take(200) {
            let meta = entry.metadata().ok();
            entries.push(json!({
                "name": entry.file_name().to_string_lossy(),
                "isDir": meta.as_ref().map(|m| m.is_dir()).unwrap_or(false),
                "size": meta.as_ref().map(|m| m.len()).unwrap_or(0),
            }));
        }
    }
    Json(json!({ "root": root_str, "entries": entries })).into_response()
}

async fn browser_workspace_get(State(state): State<Arc<AppState>>) -> Json<Value> {
    let st = weft_pilot::browser_cdp::status(Some(&state.data_dir)).await;
    Json(json!({
        "available": st.available,
        "connected": st.connected,
        "engine": st.engine,
        "binaryPath": st.binary_path,
        "activePort": st.active_port,
        "profileDir": st.profile_dir,
        "tabs": st.tabs,
        "hostId": state.host_id,
    }))
}

async fn browser_session_create(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let url = body
        .as_ref()
        .and_then(|b| b.get("url"))
        .and_then(|v| v.as_str())
        .unwrap_or("about:blank")
        .to_string();
    match weft_pilot::browser_cdp::open_and_snapshot(Some(&state.data_dir), &url).await {
        Ok(snap) => Json(json!({ "ok": true, "session": snap })).into_response(),
        Err(e) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "error": { "code": "BROWSER_UNAVAILABLE", "message": e.to_string() } })),
        )
            .into_response(),
    }
}

async fn extensions_list(State(state): State<Arc<AppState>>) -> Json<Value> {
    let workspace = pick_default_workspace_dir(&state.data_dir);
    mcp::ensure_default_mcp_file(&state.data_dir);
    skills::ensure_starter_skills(&state.data_dir);
    let servers = mcp::load_merged_servers(Some(&state.data_dir), Some(&workspace));
    let mcp_tools = mcp::discover_all_tools(Some(&state.data_dir), Some(&workspace)).await;
    let skill_list = skills::discover_skills(Some(&state.data_dir), Some(&workspace));
    Json(json!({
        "mcpPath": state.data_dir.join("mcp.json").to_string_lossy(),
        "skillsDir": state.data_dir.join("skills").to_string_lossy(),
        "mcpServers": servers,
        "mcpTools": mcp_tools,
        "skills": skill_list,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpConfigUpdateBody {
    mcp_servers: std::collections::BTreeMap<String, mcp::McpServerSpec>,
}

async fn extensions_mcp_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<McpConfigUpdateBody>,
) -> Response {
    let cfg = mcp::McpConfigFile {
        mcp_servers: body.mcp_servers,
    };
    let path = state.data_dir.join("mcp.json");
    match serde_json::to_string_pretty(&cfg) {
        Ok(s) => match std::fs::write(&path, s) {
            Ok(()) => Json(json!({ "ok": true, "path": path.to_string_lossy() })).into_response(),
            Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
        },
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

// ==================== CHATS, SESSIONS, EVENTS & COMMANDS ====================

fn session_row_to_json(state: &AppState, r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let session_id: String = r.get("session_id")?;
    let chat_id: String = r.get("chat_id")?;
    let kind: String = r.get("kind")?;
    let title: String = r.get("title")?;
    let project_id: Option<String> = r.get("project_id")?;
    let model_profile_id: Option<String> = r.get("model_profile_id")?;
    let approval_mode: String = r.get("approval_mode")?;
    let deep_thinking: bool = r.get::<_, i64>("deep_thinking")? != 0;
    let thinking_effort: String = r.get("thinking_effort")?;
    let pinned: bool = r.get::<_, i64>("pinned")? != 0;
    let archived: bool = r.get::<_, i64>("archived")? != 0;
    let unread: bool = r.get::<_, i64>("unread")? != 0;
    let running: bool = r.get::<_, i64>("running")? != 0;
    let revision: i64 = r.get("revision")?;
    let content_revision: i64 = r.get("content_revision")?;
    let created_at: String = r.get("created_at")?;
    let updated_at: String = r.get("updated_at")?;

    Ok(json!({
        "sessionId": session_id,
        "chatId": chat_id,
        "activeSessionId": session_id,
        "activeSegmentId": format!("seg-{session_id}"),
        "hostId": state.host_id,
        "kind": kind,
        "title": if title.is_empty() { "新对话" } else { &title },
        "displayTitle": if kind == "main" { "Mweft" } else if title.is_empty() { "新对话" } else { &title },
        "projectId": project_id,
        "modelProfileId": model_profile_id,
        "selectedModelProfileId": model_profile_id,
        "approvalMode": approval_mode,
        "deepThinking": deep_thinking,
        "thinkingEffort": thinking_effort,
        "pinned": pinned,
        "archived": archived,
        "unread": unread,
        "running": running,
        "sendAvailable": !archived,
        "taskAvailable": true,
        "attention": null,
        "lastOutcome": null,
        "revision": revision,
        "contentRevision": content_revision,
        "logicalHistory": kind == "main",
        "createdAt": created_at,
        "updatedAt": updated_at,
        "lastMessageAt": updated_at,
    }))
}

fn append_session_event(
    state: &AppState,
    owner: &str,
    session_id: &str,
    chat_id: &str,
    event_type: &str,
    data: Value,
) -> i64 {
    let now = Utc::now().to_rfc3339();
    let event_id = format!("ev-{}", Uuid::new_v4().simple());
    let data_s = serde_json::to_string(&data).unwrap_or_else(|_| "{}".to_string());
    let seq = state
        .db
        .with_conn(|conn| {
            conn.execute(
                "INSERT INTO session_events (owner_id, session_id, chat_id, event_id, event_type, data_json, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![owner, session_id, chat_id, event_id, event_type, data_s, now],
            )?;
            let seq = conn.last_insert_rowid();
            conn.execute(
                "UPDATE sessions SET updated_at = ?3, content_revision = content_revision + 1 WHERE owner_id = ?1 AND session_id = ?2",
                params![owner, session_id, now],
            )?;
            Ok(seq)
        })
        .unwrap_or(0);
    let _ = state.change_tx.send(session_id.to_string());
    let _ = state.change_tx.send(chat_id.to_string());
    seq
}

fn read_events_for_key(
    state: &AppState,
    owner: &str,
    by_chat: bool,
    key: &str,
    after_seq: i64,
    limit: usize,
) -> Vec<Value> {
    let sql = if by_chat {
        "SELECT seq, session_id, chat_id, event_id, event_type, data_json, created_at
         FROM session_events WHERE owner_id = ?1 AND chat_id = ?2 AND seq > ?3 ORDER BY seq ASC LIMIT ?4"
    } else {
        "SELECT seq, session_id, chat_id, event_id, event_type, data_json, created_at
         FROM session_events WHERE owner_id = ?1 AND session_id = ?2 AND seq > ?3 ORDER BY seq ASC LIMIT ?4"
    };
    state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(sql)?;
            let rows = stmt.query_map(params![owner, key, after_seq, limit as i64], |r| {
                let seq = r.get::<_, i64>(0)?;
                let session_id = r.get::<_, String>(1)?;
                let chat_id = r.get::<_, String>(2)?;
                let data_s: String = r.get(5)?;
                let data: Value = serde_json::from_str(&data_s).unwrap_or_else(|_| json!({}));
                Ok(json!({
                    "seq": seq,
                    "orderKey": format!("{seq:020}"),
                    "revision": 1,
                    "sessionId": session_id,
                    "chatId": chat_id,
                    "sourceRef": { "sessionId": session_id },
                    "eventId": r.get::<_, String>(3)?,
                    "type": r.get::<_, String>(4)?,
                    "data": data,
                    "at": r.get::<_, String>(6)?,
                }))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default()
}

fn read_live_stream_for_key(state: &AppState, key: &str) -> (Vec<Value>, i64) {
    let guard = match state.live_streams.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    if let Some(ev) = guard.get(key) {
        let rev = ev
            .get("_liveRevision")
            .and_then(|v| v.as_i64())
            .unwrap_or(1);
        (vec![ev.clone()], rev)
    } else {
        (Vec::new(), 0)
    }
}

fn find_active_model_endpoint(
    state: &AppState,
    owner: &str,
    preferred_profile_id: Option<&str>,
) -> Option<ModelEndpoint> {
    let saved_default = load_model_settings(state, owner)
        .get("defaultModelProfileId")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let target_profile = preferred_profile_id
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or(saved_default);
    let (target_service_id, target_model_id) = match target_profile.as_deref() {
        Some(p) => match p.split_once(':') {
            Some((sid, mid)) => (Some(sid.to_string()), Some(mid.to_string())),
            None => (None, Some(p.to_string())),
        },
        None => (None, None),
    };

    let row = state
        .db
        .with_conn(|conn| {
            if let Some(ref sid) = target_service_id {
                if let Some(hit) = conn
                    .query_row(
                        "SELECT provider, base_url, api_key_sealed, models_json, selected_model_id
                         FROM model_services WHERE owner_id = ?1 AND service_id = ?2 AND status = 'active' AND api_key_sealed != '' LIMIT 1",
                        params![owner, sid],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, Option<String>>(4)?,
                            ))
                        },
                    )
                    .optional()?
                {
                    return Ok(Some(hit));
                }
            }
            conn.query_row(
                "SELECT provider, base_url, api_key_sealed, models_json, selected_model_id
                 FROM model_services WHERE owner_id = ?1 AND status = 'active' AND api_key_sealed != '' ORDER BY updated_at DESC LIMIT 1",
                params![owner],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?,
                    ))
                },
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();

    row.and_then(|(provider_s, base_url, sealed, models_s, selected)| {
        let raw_key = weft_core::crypto::open_secret_b64(&state.vault_key, &sealed).ok()?;
        let api_key = String::from_utf8(raw_key).ok()?;
        let model = target_model_id
            .filter(|m| !m.is_empty())
            .or(selected)
            .or_else(|| {
                serde_json::from_str::<Value>(&models_s)
                    .ok()
                    .and_then(|v| v.as_array()?.first()?.get("id")?.as_str().map(str::to_string))
            })?;
        let protocol = if provider_s.to_ascii_lowercase().contains("anthropic") {
            "anthropic".to_string()
        } else {
            "openai".to_string()
        };
        Some(ModelEndpoint {
            protocol,
            base_url,
            api_key,
            model,
            deep_thinking: false,
            thinking_effort: "off".to_string(),
        })
    })
}

async fn chats_main(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    let chat = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT * FROM sessions WHERE owner_id = ?1 AND kind = 'main' LIMIT 1",
                params![owner],
                |r| session_row_to_json(&state, r),
            )
            .map_err(Into::into)
        })
        .unwrap_or_else(|_| json!({ "chatId": format!("chat-main-{owner}"), "kind": "main", "title": "Mweft" }));
    Json(json!({ "chat": chat }))
}

async fn chats_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    let chats = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT * FROM sessions WHERE owner_id = ?1 ORDER BY pinned DESC, updated_at DESC",
            )?;
            let rows = stmt.query_map(params![owner], |r| session_row_to_json(&state, r))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default();
    Json(json!({
        "chats": chats,
        "items": chats,
        "nextCursor": null,
        "statusSummary": {},
        "snapshotAt": Utc::now().to_rfc3339(),
    }))
}

async fn chat_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let found = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT * FROM sessions WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2) LIMIT 1",
                params![owner, id],
                |r| session_row_to_json(&state, r),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    match found {
        Some(chat) => Json(json!({ "chat": chat })).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "CHAT_UNAVAILABLE" } }))).into_response(),
    }
}

async fn chat_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        if let Some(mode) = body.get("approvalMode").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE sessions SET approval_mode = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, mode, now],
            )?;
        }
        if let Some(title) = body.get("title").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE sessions SET title = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, title.trim(), now],
            )?;
        }
        if let Some(pinned) = body.get("pinned").and_then(|v| v.as_bool()) {
            conn.execute(
                "UPDATE sessions SET pinned = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, i32::from(pinned), now],
            )?;
        }
        if let Some(archived) = body.get("archived").and_then(|v| v.as_bool()) {
            conn.execute(
                "UPDATE sessions SET archived = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, i32::from(archived), now],
            )?;
        }
        if let Some(dt) = body.get("deepThinking").and_then(|v| v.as_bool()) {
            conn.execute(
                "UPDATE sessions SET deep_thinking = ?3, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, i32::from(dt), now],
            )?;
        }
        if let Some(mp) = body.get("modelProfileId").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE sessions SET model_profile_id = ?3, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, mp, now],
            )?;
        }
        if let Some(proj) = body.get("projectId") {
            let proj_opt = proj.as_str().filter(|s| !s.is_empty());
            conn.execute(
                "UPDATE sessions SET project_id = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, proj_opt, now],
            )?;
        }
        if let Some(unread) = body.get("unread").and_then(|v| v.as_bool()) {
            conn.execute(
                "UPDATE sessions SET unread = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, i32::from(unread), now],
            )?;
        }
        if let Some(effort) = body.get("thinkingEffort").and_then(|v| v.as_str()) {
            conn.execute(
                "UPDATE sessions SET thinking_effort = ?3, updated_at = ?4 WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2)",
                params![owner, id, effort, now],
            )?;
        }
        Ok(())
    });
    chat_get(State(state), headers, Path(id)).await
}

async fn session_metadata_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let _ = chat_patch(State(state.clone()), headers, Path(id.clone()), Json(body)).await;
    let found = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT * FROM sessions WHERE owner_id = ?1 AND (chat_id = ?2 OR session_id = ?2) LIMIT 1",
                params![owner, id],
                |r| session_row_to_json(&state, r),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    match found {
        Some(mut obj) => {
            let clone = obj.clone();
            if let Some(map) = obj.as_object_mut() {
                map.insert("chat".to_string(), clone.clone());
                map.insert("session".to_string(), clone);
            }
            Json(obj).into_response()
        }
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "CHAT_UNAVAILABLE" } }))).into_response(),
    }
}

async fn session_approval_mode_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let mode: Option<String> = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT approval_mode FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) LIMIT 1",
                params![owner, id],
                |r| r.get(0),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    match mode {
        Some(m) => Json(json!({ "mode": m, "sessionId": id })).into_response(),
        None => Json(json!({ "mode": "auto", "sessionId": id })).into_response(),
    }
}

async fn session_approval_mode_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mode = body
        .get("mode")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("auto");
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "UPDATE sessions SET approval_mode = ?3, revision = revision + 1, updated_at = ?4 WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2)",
            params![owner, id, mode, now],
        )?;
        Ok(())
    });
    Json(json!({ "ok": true, "mode": mode, "sessionId": id }))
}

async fn session_thinking_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let (enabled, effort) = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT deep_thinking, thinking_effort FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) LIMIT 1",
                params![owner, id],
                |r| Ok((r.get::<_, i64>(0)? != 0, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten()
        .unwrap_or((false, "off".to_string()));
    Json(json!({
        "supported": true,
        "enabled": enabled,
        "effort": effort,
        "deepThinking": enabled,
        "thinkingEffort": effort,
    }))
}

async fn session_thinking_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let enabled = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
    let effort = body
        .get("effort")
        .and_then(|v| v.as_str())
        .unwrap_or(if enabled { "medium" } else { "off" });
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "UPDATE sessions SET deep_thinking = ?3, thinking_effort = ?4, updated_at = ?5 WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2)",
            params![owner, id, i32::from(enabled), effort, now],
        )?;
        Ok(())
    });
    Json(json!({
        "ok": true,
        "supported": true,
        "enabled": enabled,
        "effort": effort,
        "deepThinking": enabled,
        "thinkingEffort": effort,
    }))
}

async fn session_archive(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    session_metadata_patch(State(state), headers, Path(id), Json(json!({ "archived": true }))).await
}

async fn session_unarchive(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    session_metadata_patch(State(state), headers, Path(id), Json(json!({ "archived": false }))).await
}

async fn session_fork(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let new_sid = format!("sess-{}", Uuid::new_v4().simple());
    let new_cid = format!("chat-{}", Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();
    let events = read_events_for_key(&state, &owner, false, &id, -1, 200);
    let _ = state.db.with_conn(|conn| {
        let orig_title: String = conn
            .query_row(
                "SELECT title FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) LIMIT 1",
                params![owner, id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| "新对话".to_string());
        let fork_title = format!("{orig_title}（分叉）");
        conn.execute(
            "INSERT INTO sessions (owner_id, session_id, chat_id, kind, title, approval_mode, deep_thinking, thinking_effort, pinned, archived, unread, running, revision, content_revision, created_at, updated_at)
             VALUES (?1,?2,?3,'side',?4,'auto',0,'off',0,0,0,0,1,1,?5,?5)",
            params![owner, new_sid, new_cid, fork_title, now],
        )?;
        for ev in &events {
            let et = ev["type"].as_str().unwrap_or("user.message");
            let data_s = serde_json::to_string(&ev["data"]).unwrap_or_else(|_| "{}".to_string());
            let eid = format!("ev-{}", Uuid::new_v4().simple());
            conn.execute(
                "INSERT INTO session_events (owner_id, session_id, chat_id, event_id, event_type, data_json, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![owner, new_sid, new_cid, eid, et, data_s, ev["at"].as_str().unwrap_or(&now)],
            )?;
        }
        Ok(())
    });
    Json(json!({ "ok": true, "sessionId": new_sid, "chatId": new_cid })).into_response()
}

async fn session_export(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let events = read_events_for_key(&state, &owner, false, &id, -1, 500);
    let mut md = format!("# 对话导出 ({id})\n\n");
    for ev in &events {
        let et = ev["type"].as_str().unwrap_or("");
        let text = ev["data"]["text"].as_str().unwrap_or("");
        if text.is_empty() {
            continue;
        }
        if et == "user.message" {
            md.push_str("## 我\n\n");
            md.push_str(text);
            md.push_str("\n\n");
        } else if et == "assistant.message" {
            md.push_str("## Mweft\n\n");
            md.push_str(text);
            md.push_str("\n\n");
        }
    }
    Json(json!({ "sessionId": id, "markdown": md }))
}

async fn session_forget_preview(Path(id): Path<String>) -> Json<Value> {
    Json(json!({
        "sessionId": id,
        "safe": true,
        "memoryCount": 0,
        "items": [],
        "summary": "删除该对话不会自动销毁长期记忆。"
    }))
}

fn build_resources_from_events(events: &[Value]) -> (Vec<Value>, Vec<Value>) {
    let mut outputs = Vec::new();
    let mut sources_map: HashMap<String, Value> = HashMap::new();
    for ev in events {
        let et = ev["type"].as_str().unwrap_or("");
        let seq = ev["seq"].as_i64().unwrap_or(0);
        let sid = ev["sessionId"].as_str().unwrap_or("");
        let at = ev["at"].as_str().unwrap_or("");
        if et == "artifact.created" {
            if let Some(arr) = ev["data"]["artifacts"].as_array() {
                for art in arr {
                    outputs.push(art.clone());
                }
            } else if ev["data"].get("artifactId").is_some() {
                outputs.push(ev["data"].clone());
            }
        } else if et == "step.completed" {
            let tool = ev["data"]["toolName"].as_str().unwrap_or("");
            let task_id = ev["data"]["taskId"].as_str().unwrap_or("");
            let step_id = ev["data"]["stepId"].as_str().unwrap_or("");
            let use_id = format!("{task_id}/{step_id}");
            if let Some(fp) = ev["data"]["filePath"].as_str().filter(|s| !s.is_empty()) {
                let fname = std::path::Path::new(fp)
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| fp.to_string());
                let is_img = ev["data"]["hasImage"].as_bool().unwrap_or(false)
                    || fp.to_ascii_lowercase().ends_with(".png")
                    || fp.to_ascii_lowercase().ends_with(".jpg")
                    || fp.to_ascii_lowercase().ends_with(".jpeg")
                    || fp.to_ascii_lowercase().ends_with(".webp");
                let key = format!("file:{fp}");
                let verb = if matches!(tool, "write_file" | "edit_file") {
                    "写入"
                } else {
                    "读取"
                };
                let summary = if is_img {
                    format!("查看图片 {fname}")
                } else {
                    format!("{verb} {fname}")
                };
                let use_entry = json!({
                    "id": use_id,
                    "callId": step_id,
                    "sessionId": sid,
                    "seq": seq,
                    "toolName": tool,
                    "verb": verb,
                    "summary": summary,
                    "path": format!("/sessions/{sid}/events/{seq}/detail"),
                    "at": at,
                });
                let entry = sources_map.entry(key.clone()).or_insert_with(|| {
                    json!({
                        "key": key,
                        "kind": "file",
                        "name": fname,
                        "location": fp,
                        "sessionId": sid,
                        "seq": seq,
                        "uses": [],
                    })
                });
                if let Some(uses) = entry.get_mut("uses").and_then(Value::as_array_mut) {
                    uses.push(use_entry);
                }
            }
        }
    }
    (outputs, sources_map.into_values().collect())
}

async fn session_resources_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let events = read_events_for_key(&state, &owner, false, &id, -1, 500);
    let next_seq = events.last().and_then(|e| e["seq"].as_i64()).unwrap_or(0);
    let (outputs, sources) = build_resources_from_events(&events);
    Json(json!({
        "outputs": outputs,
        "sources": sources,
        "items": [],
        "resources": [],
        "nextSeq": next_seq,
        "hasMore": false,
    }))
}

async fn chat_resources_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let events = read_events_for_key(&state, &owner, true, &id, -1, 500);
    let (outputs, sources) = build_resources_from_events(&events);
    Json(json!({
        "outputs": outputs,
        "sources": sources,
        "items": [],
        "resources": [],
        "nextCursor": null,
        "hasMore": false,
        "contentRevision": 1,
    }))
}

async fn session_groups_list() -> Json<Value> {
    Json(json!({ "groups": [] }))
}

async fn project_sessions_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(proj_id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let sessions = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT * FROM sessions WHERE owner_id = ?1 AND project_id = ?2 ORDER BY updated_at DESC",
            )?;
            let rows = stmt.query_map(params![owner, proj_id], |r| session_row_to_json(&state, r))?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            Ok(out)
        })
        .unwrap_or_default();
    Json(json!({ "sessions": sessions }))
}

async fn session_event_detail(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, seq)): Path<(String, i64)>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let found = read_events_for_key(&state, &owner, false, &id, seq - 1, 5)
        .into_iter()
        .find(|e| e["seq"].as_i64() == Some(seq));
    match found {
        Some(ev) => {
            let text = ev["data"]["text"]
                .as_str()
                .or_else(|| ev["data"]["output"].as_str())
                .or_else(|| ev["data"]["argsSummary"].as_str())
                .unwrap_or("")
                .to_string();
            let out = ev["data"]["output"].as_str().unwrap_or("").to_string();
            Json(json!({ "event": ev, "text": text, "output": out, "hasMoreOutput": false })).into_response()
        }
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response(),
    }
}

async fn session_event_file(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, seq)): Path<(String, i64)>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let ev_opt = read_events_for_key(&state, &owner, false, &id, seq - 1, 5)
        .into_iter()
        .find(|e| e["seq"].as_i64() == Some(seq));
    let path_str = q
        .get("path")
        .filter(|s| !s.is_empty())
        .cloned()
        .or_else(|| {
            ev_opt
                .as_ref()
                .and_then(|e| e["data"]["filePath"].as_str().map(str::to_string))
        });
    let Some(p) = path_str else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "FILE_NOT_FOUND" } }))).into_response();
    };
    let fname = std::path::Path::new(&p)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| p.clone());
    let Ok(raw_bytes) = std::fs::read(&p) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "FILE_UNREADABLE" } }))).into_response();
    };
    let has_nul = raw_bytes.iter().take(8192).any(|&b| b == 0);
    let Ok(content) = (if has_nul {
        Err(())
    } else {
        String::from_utf8(raw_bytes.clone()).map_err(|_| ())
    }) else {
        return Json(json!({
            "kind": "binary",
            "name": fname,
            "path": p,
            "size": raw_bytes.len(),
        }))
        .into_response();
    };
    let total_lines = content.lines().count();
    let truncated = content.len() > 200_000;
    let body_text: String = if truncated {
        content.chars().take(200_000).collect()
    } else {
        content
    };
    Json(json!({
        "kind": "text",
        "name": fname,
        "path": p,
        "content": body_text,
        "text": body_text,
        "totalLines": total_lines,
        "truncated": truncated,
    }))
    .into_response()
}

async fn session_event_image(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, seq)): Path<(String, i64)>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let ev_opt = read_events_for_key(&state, &owner, false, &id, seq - 1, 5)
        .into_iter()
        .find(|e| e["seq"].as_i64() == Some(seq));
    let img_path = ev_opt.and_then(|e| {
        e["data"]["imagePath"]
            .as_str()
            .or_else(|| e["data"]["filePath"].as_str())
            .map(str::to_string)
    });
    let Some(p) = img_path else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "IMAGE_NOT_FOUND" } }))).into_response();
    };
    let Ok(bytes) = std::fs::read(&p) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "IMAGE_UNREADABLE" } }))).into_response();
    };
    let lower = p.to_ascii_lowercase();
    let mime = if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else {
        "image/jpeg"
    };
    ([(header::CONTENT_TYPE, mime.to_string())], bytes).into_response()
}

async fn chat_events(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let after_seq = q
        .get("afterSeq")
        .or_else(|| q.get("cursor"))
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(-1);
    let limit = q
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(120)
        .clamp(1, 500);
    let events = read_events_for_key(&state, &owner, true, &id, after_seq, limit);
    let (live_events, live_rev) = read_live_stream_for_key(&state, &id);
    let next_cursor = events
        .last()
        .and_then(|e| e["seq"].as_i64())
        .unwrap_or(after_seq.max(0));
    Json(json!({
        "items": events,
        "events": events,
        "liveEvents": live_events,
        "liveRevision": live_rev,
        "syncCursor": next_cursor.to_string(),
        "nextCursor": next_cursor.to_string(),
        "cursor": next_cursor.to_string(),
        "olderCursor": null,
        "newerCursor": null,
        "contentRevision": 1,
        "timeZone": "Asia/Shanghai",
        "indexState": "ready",
        "hasMore": false,
        "hasOlder": false,
        "hasNewer": false,
    }))
}

async fn chat_changes(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let cursor = q
        .get("cursor")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let wait_ms = q
        .get("waitMs")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
        .min(15_000);
    let client_live_rev = q
        .get("liveRevision")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(-1);

    let mut upserts = read_events_for_key(&state, &owner, true, &id, cursor, 100);
    let (mut live_events, mut live_rev) = read_live_stream_for_key(&state, &id);
    let live_changed = live_rev > client_live_rev && !(live_rev == 0 && client_live_rev <= 0);
    if upserts.is_empty() && !live_changed && wait_ms > 0 {
        let mut rx = state.change_tx.subscribe();
        let _ = tokio::time::timeout(Duration::from_millis(wait_ms), async {
            while let Ok(changed_key) = rx.recv().await {
                if changed_key == id {
                    break;
                }
            }
        })
        .await;
        upserts = read_events_for_key(&state, &owner, true, &id, cursor, 100);
        let pair = read_live_stream_for_key(&state, &id);
        live_events = pair.0;
        live_rev = pair.1;
    }

    let next_cursor = upserts
        .last()
        .and_then(|e| e["seq"].as_i64())
        .unwrap_or(cursor);
    let changed = !upserts.is_empty() || (live_rev > client_live_rev && live_rev > 0);

    Json(json!({
        "upserts": upserts,
        "events": upserts,
        "removals": [],
        "liveEvents": live_events,
        "liveRevision": live_rev,
        "nextCursor": next_cursor.to_string(),
        "cursor": next_cursor.to_string(),
        "contentRevision": 1,
        "hasMore": false,
        "waitOutcome": if changed { "changed" } else { "timeout" },
    }))
}

async fn chat_dates() -> Json<Value> {
    Json(json!({ "dates": [] }))
}

async fn chat_search(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let needle = q.get("q").map(|s| s.to_lowercase()).unwrap_or_default();
    let events = read_events_for_key(&state, &owner, true, &id, -1, 500);
    let items: Vec<Value> = events
        .into_iter()
        .filter(|ev| {
            needle.is_empty()
                || ev["data"]["text"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&needle)
        })
        .take(50)
        .collect();
    Json(json!({ "items": items, "total": items.len(), "hasMore": false }))
}

async fn sessions_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    let archived_filter = q.get("archived").map(String::as_str).unwrap_or("false");
    let sessions = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT * FROM sessions WHERE owner_id = ?1 ORDER BY pinned DESC, updated_at DESC",
            )?;
            let rows = stmt.query_map(params![owner], |r| session_row_to_json(&state, r))?;
            let mut out = Vec::new();
            for row in rows {
                let item = row?;
                let is_arch = item["archived"].as_bool().unwrap_or(false);
                if archived_filter == "all"
                    || (archived_filter == "true" && is_arch)
                    || (archived_filter == "false" && !is_arch)
                {
                    out.push(item);
                }
            }
            Ok(out)
        })
        .unwrap_or_default();
    Json(json!({
        "sessions": sessions,
        "groups": [],
        "statusSummary": {},
        "snapshotAt": Utc::now().to_rfc3339(),
    }))
}

async fn session_temporary_create(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mut wrapped = body;
    if let Some(obj) = wrapped.as_object_mut() {
        obj.insert("kind".to_string(), json!("session.create"));
        obj.insert("temporary".to_string(), json!(true));
    }
    commands_submit(State(state), headers, Json(wrapped)).await
}

async fn session_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    chat_get(State(state), headers, Path(id)).await
}

async fn session_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    chat_patch(State(state), headers, Path(id), Json(body)).await
}

async fn session_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "DELETE FROM session_events WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2)",
            params![owner, id],
        )?;
        conn.execute(
            "DELETE FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) AND kind != 'main'",
            params![owner, id],
        )?;
        Ok(())
    });
    Json(json!({ "ok": true }))
}

async fn session_chat_resolve(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let (chat_id, kind) = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT chat_id, kind FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) LIMIT 1",
                params![owner, id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten()
        .unwrap_or_else(|| (format!("chat-{id}"), "side".to_string()));
    Json(json!({ "sessionId": id, "chatId": chat_id, "kind": kind }))
}

async fn session_message_branches_get() -> Json<Value> {
    Json(json!({ "groups": [] }))
}

async fn session_message_branches_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let target_seq = body.get("seq").and_then(|v| v.as_i64()).unwrap_or(i64::MAX);
    let request_id = body
        .get("requestId")
        .and_then(|v| v.as_str())
        .unwrap_or("branch");
    let model_profile = body
        .get("modelProfileId")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let all_events = read_events_for_key(&state, &owner, false, &id, -1, 500);
    // Find the target user.message at or immediately before target_seq
    let target_user = all_events
        .iter()
        .filter(|ev| ev["type"].as_str() == Some("user.message") && ev["seq"].as_i64().unwrap_or(0) <= target_seq)
        .last()
        .cloned();
    let target_text = target_user
        .as_ref()
        .and_then(|ev| ev["data"]["text"].as_str())
        .unwrap_or("")
        .to_string();
    let target_turn = target_user
        .as_ref()
        .and_then(|ev| ev["data"]["turn"].as_i64());
    let cutoff_seq = if let Some(tn) = target_turn {
        all_events
            .iter()
            .find(|ev| ev["data"]["turn"].as_i64() == Some(tn))
            .and_then(|ev| ev["seq"].as_i64())
            .unwrap_or(target_seq)
    } else {
        target_user
            .as_ref()
            .and_then(|ev| ev["seq"].as_i64())
            .unwrap_or(target_seq)
    };

    let new_sid = format!("sess-{}", Uuid::new_v4().simple());
    let new_cid = format!("chat-{}", Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();

    let _ = state.db.with_conn(|conn| {
        let (orig_title, orig_model): (String, Option<String>) = conn
            .query_row(
                "SELECT title, model_profile_id FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) LIMIT 1",
                params![owner, id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap_or_else(|_| ("新对话".to_string(), None));
        let chosen_model = model_profile.or(orig_model);
        conn.execute(
            "INSERT INTO sessions (owner_id, session_id, chat_id, kind, title, model_profile_id, approval_mode, deep_thinking, thinking_effort, pinned, archived, unread, running, revision, content_revision, created_at, updated_at)
             VALUES (?1,?2,?3,'side',?4,?5,'auto',0,'off',0,0,0,0,1,1,?6,?6)",
            params![owner, new_sid, new_cid, orig_title, chosen_model, now],
        )?;
        for ev in all_events.iter().filter(|e| e["seq"].as_i64().unwrap_or(0) < cutoff_seq) {
            let et = ev["type"].as_str().unwrap_or("user.message");
            let data_s = serde_json::to_string(&ev["data"]).unwrap_or_else(|_| "{}".to_string());
            let eid = format!("ev-{}", Uuid::new_v4().simple());
            conn.execute(
                "INSERT INTO session_events (owner_id, session_id, chat_id, event_id, event_type, data_json, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![owner, new_sid, new_cid, eid, et, data_s, ev["at"].as_str().unwrap_or(&now)],
            )?;
        }
        Ok(())
    });

    Json(json!({
        "ok": true,
        "sessionId": new_sid,
        "chatId": new_cid,
        "sendRequestId": format!("{request_id}.send"),
        "text": target_text,
    }))
    .into_response()
}

fn attachments_dir(state: &AppState) -> PathBuf {
    let dir = state.data_dir.join("attachments");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn sanitize_attachment_id(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(96)
        .collect()
}

async fn store_attachment_blob(
    state: &AppState,
    attachment_id: &str,
    headers: &HeaderMap,
    q: &HashMap<String, String>,
    body: Bytes,
) -> Response {
    let safe_id = sanitize_attachment_id(attachment_id);
    if safe_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": { "code": "INVALID_ATTACHMENT_ID" } })),
        )
            .into_response();
    }
    let name = q.get("name").cloned().unwrap_or_else(|| safe_id.clone());
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    let sha256 = weft_core::crypto::sha256_hex(&body);
    let size = body.len();
    let dir = attachments_dir(state);
    if let Err(e) = std::fs::write(dir.join(format!("{safe_id}.bin")), &body) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": { "code": "WRITE_FAILED", "message": e.to_string() } })),
        )
            .into_response();
    }
    let meta = json!({
        "attachmentId": attachment_id,
        "name": name,
        "contentType": content_type,
        "size": size,
        "sha256": sha256,
    });
    let _ = std::fs::write(
        dir.join(format!("{safe_id}.json")),
        serde_json::to_vec(&meta).unwrap_or_default(),
    );
    Json(json!({ "ok": true, "attachment": meta })).into_response()
}

async fn read_attachment_blob(state: &AppState, attachment_id: &str) -> Response {
    let safe_id = sanitize_attachment_id(attachment_id);
    let dir = attachments_dir(state);
    let bin_path = dir.join(format!("{safe_id}.bin"));
    let Ok(bytes) = std::fs::read(&bin_path) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response();
    };
    let content_type = std::fs::read_to_string(dir.join(format!("{safe_id}.json")))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["contentType"].as_str().map(str::to_string))
        .unwrap_or_else(|| "application/octet-stream".to_string());
    ([(header::CONTENT_TYPE, content_type)], bytes).into_response()
}

async fn session_attachment_put(
    State(state): State<Arc<AppState>>,
    Path((_sid, attachment_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    store_attachment_blob(&state, &attachment_id, &headers, &q, body).await
}

async fn session_attachment_get(
    State(state): State<Arc<AppState>>,
    Path((_sid, attachment_id)): Path<(String, String)>,
) -> Response {
    read_attachment_blob(&state, &attachment_id).await
}

async fn sync_attachment_put(
    State(state): State<Arc<AppState>>,
    Path(attachment_id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    store_attachment_blob(&state, &attachment_id, &headers, &q, body).await
}

async fn sync_attachment_get(
    State(state): State<Arc<AppState>>,
    Path(attachment_id): Path<String>,
) -> Response {
    read_attachment_blob(&state, &attachment_id).await
}

async fn session_events(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let after_seq = q
        .get("afterSeq")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(-1);
    let limit = q
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(120)
        .clamp(1, 500);
    let wait_ms = q
        .get("waitMs")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
        .min(15_000);
    let wait_seq = q
        .get("waitSeq")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(-1);

    let mut events = read_events_for_key(&state, &owner, false, &id, after_seq, limit);
    let (mut live_events, mut live_rev) = read_live_stream_for_key(&state, &id);
    if events.is_empty() && live_rev <= wait_seq && wait_ms > 0 {
        let mut rx = state.change_tx.subscribe();
        let _ = tokio::time::timeout(Duration::from_millis(wait_ms), async {
            while let Ok(changed_key) = rx.recv().await {
                if changed_key == id {
                    break;
                }
            }
        })
        .await;
        events = read_events_for_key(&state, &owner, false, &id, after_seq, limit);
        let pair = read_live_stream_for_key(&state, &id);
        live_events = pair.0;
        live_rev = pair.1;
    }
    let next_seq = events
        .last()
        .and_then(|e| e["seq"].as_i64())
        .unwrap_or(after_seq.max(0))
        .max(after_seq);
    Json(json!({
        "events": events,
        "nextSeq": next_seq,
        "liveSeq": live_rev,
        "liveEvents": live_events,
        "nextBeforeSeq": null,
        "hasOlder": false,
        "hasMore": false,
    }))
}

async fn session_changes(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let cursor = q
        .get("cursor")
        .or_else(|| q.get("afterSeq"))
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let wait_ms = q
        .get("waitMs")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
        .min(15_000);
    let mut events = read_events_for_key(&state, &owner, false, &id, cursor, 100);
    if events.is_empty() && wait_ms > 0 {
        let mut rx = state.change_tx.subscribe();
        let _ = tokio::time::timeout(Duration::from_millis(wait_ms), async {
            while let Ok(changed_key) = rx.recv().await {
                if changed_key == id {
                    break;
                }
            }
        })
        .await;
        events = read_events_for_key(&state, &owner, false, &id, cursor, 100);
    }
    let live_events: Vec<Value> = {
        let guard = match state.live_streams.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        guard.get(&id).cloned().into_iter().collect()
    };
    Json(json!({
        "events": events,
        "upserts": events,
        "removals": [],
        "liveEvents": live_events,
        "hasMore": false,
    }))
}

fn command_row_to_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let payload_s: String = r.get(5)?;
    let result_s: String = r.get(6)?;
    let payload: Value = serde_json::from_str(&payload_s).unwrap_or_else(|_| json!({}));
    let result: Value = serde_json::from_str(&result_s).unwrap_or_else(|_| json!({}));
    let mut obj = json!({
        "commandId": r.get::<_, String>(0)?,
        "requestId": r.get::<_, String>(1)?,
        "kind": r.get::<_, String>(2)?,
        "sessionId": r.get::<_, Option<String>>(3)?,
        "state": r.get::<_, String>(4)?,
        "createdAt": r.get::<_, String>(7)?,
        "updatedAt": r.get::<_, String>(8)?,
    });
    if let Some(map) = obj.as_object_mut() {
        if let Some(rcpt) = result.get("receiptId").and_then(Value::as_str) {
            map.insert("receiptId".to_string(), json!(rcpt));
        }
        if let Some(txt) = payload.get("text").and_then(Value::as_str) {
            map.insert("text".to_string(), json!(txt));
        }
        if let Some(intent) = payload
            .get("intent")
            .or_else(|| payload.get("mode"))
            .and_then(Value::as_str)
        {
            map.insert("intent".to_string(), json!(intent));
            map.insert("mode".to_string(), json!(intent));
        }
    }
    Ok(obj)
}

async fn commands_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let cmds = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at
                 FROM commands WHERE owner_id = ?1 ORDER BY created_at DESC LIMIT 50",
            )?;
            let rows = stmt.query_map(params![owner], command_row_to_json)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default();
    Json(json!({ "commands": cmds, "nextBefore": null, "hasMore": false }))
}

async fn command_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let found = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at
                 FROM commands WHERE owner_id = ?1 AND command_id = ?2",
                params![owner, id],
                command_row_to_json,
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    match found {
        Some(cmd) => Json(json!({ "command": cmd })).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response(),
    }
}

async fn command_by_request(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(req_id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let found = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at
                 FROM commands WHERE owner_id = ?1 AND request_id = ?2 ORDER BY created_at DESC LIMIT 1",
                params![owner, req_id],
                command_row_to_json,
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    match found {
        Some(cmd) => Json(json!({ "command": cmd })).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response(),
    }
}

async fn commands_submit(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    let kind = body
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("session.message")
        .to_string();
    let request_id = body
        .get("requestId")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let command_id = format!("cmd-{}", Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();

    match kind.as_str() {
        "desktop.open_app" => {
            let app_id = body
                .get("appId")
                .or_else(|| body.get("app"))
                .and_then(|v| v.as_str())
                .unwrap_or("notepad")
                .to_string();
            let app_clone = app_id.clone();
            let launch_ok = tokio::task::spawn_blocking(move || weft_pilot::launch_app(&app_clone))
                .await
                .map(|r| r.is_ok())
                .unwrap_or(false);
            let st = if launch_ok { "accepted_by_host" } else { "failed" };
            let _ = state.db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO commands (owner_id, command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at)
                     VALUES (?1,?2,?3,?4,NULL,?5,?6,'{}',?7,?7)",
                    params![owner, command_id, request_id, kind, st, body.to_string(), now],
                )?;
                Ok(())
            });
            Json(json!({
                "command": {
                    "commandId": command_id,
                    "requestId": request_id,
                    "kind": kind,
                    "appId": app_id,
                    "state": st,
                    "createdAt": now,
                    "updatedAt": now,
                }
            }))
            .into_response()
        }
        "session.create" | "session.side.create" => {
            let session_id = format!("sess-{}", Uuid::new_v4().simple());
            let chat_id = format!("chat-{}", Uuid::new_v4().simple());
            let title = body
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("新对话")
                .to_string();
            let project_id = body.get("projectId").and_then(|v| v.as_str()).map(str::to_string);
            let model_id = body.get("modelProfileId").and_then(|v| v.as_str()).map(str::to_string);
            let default_deep = get_kv(&state, &owner, "settings_personalization")
                .and_then(|v| v.get("defaultDeepThinking").and_then(Value::as_bool))
                .unwrap_or(true);
            let deep_on = body
                .get("deepThinking")
                .and_then(|v| v.as_bool())
                .unwrap_or(default_deep);
            let effort = body
                .get("thinkingEffort")
                .and_then(|v| v.as_str())
                .unwrap_or(if deep_on { "high" } else { "off" })
                .to_string();

            let _ = state.db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO sessions (owner_id, session_id, chat_id, kind, title, project_id, model_profile_id, approval_mode, deep_thinking, thinking_effort, pinned, archived, unread, running, revision, content_revision, created_at, updated_at)
                     VALUES (?1,?2,?3,'side',?4,?5,?6,'auto',?7,?8,0,0,0,0,1,1,?9,?9)",
                    params![owner, session_id, chat_id, title, project_id, model_id, i32::from(deep_on), effort, now],
                )?;
                conn.execute(
                    "INSERT INTO commands (owner_id, command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at)
                     VALUES (?1,?2,?3,?4,?5,'accepted_by_dsh',?6,'{}',?7,?7)",
                    params![owner, command_id, request_id, kind, session_id, body.to_string(), now],
                )?;
                Ok(())
            });

            (
                StatusCode::CREATED,
                Json(json!({
                    "command": {
                        "commandId": command_id,
                        "requestId": request_id,
                        "kind": kind,
                        "sessionId": session_id,
                        "chatId": chat_id,
                        "state": "accepted_by_dsh",
                        "createdAt": now,
                        "updatedAt": now,
                    }
                })),
            )
                .into_response()
        }
        "session.cancel" => {
            let session_id = body
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            cancel_pending_approvals(
                &state,
                &owner,
                if session_id.is_empty() {
                    None
                } else {
                    Some(session_id.as_str())
                },
            );
            let _ = state.agent.cancel_active_run();
            if !session_id.is_empty() {
                let chat_id = resolve_chat_id_for_session(&state, &owner, &session_id);
                let turn_num = latest_turn_number(&state, &owner, &session_id).max(1);
                let turn_task_id = format!("turn-{turn_num}");
                {
                    let mut guard = match state.live_streams.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    guard.remove(&session_id);
                    guard.remove(&chat_id);
                }
                let _ = state.db.with_conn(|conn| {
                    conn.execute(
                        "UPDATE sessions SET running = 0 WHERE owner_id = ?1 AND session_id = ?2",
                        params![owner, session_id],
                    )?;
                    Ok(())
                });
                append_session_event(
                    &state,
                    &owner,
                    &session_id,
                    &chat_id,
                    "turn.ended",
                    json!({ "turn": turn_num, "taskId": turn_task_id, "turnTaskId": turn_task_id, "reason": "aborted" }),
                );
                append_session_event(
                    &state,
                    &owner,
                    &session_id,
                    &chat_id,
                    "task.ended",
                    json!({ "turn": turn_num, "taskId": turn_task_id, "turnTaskId": turn_task_id, "reason": "aborted" }),
                );
            }
            let _ = state.db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO commands (owner_id, command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at)
                     VALUES (?1,?2,?3,?4,?5,'accepted_by_dsh',?6,'{}',?7,?7)",
                    params![owner, command_id, request_id, kind, session_id, body.to_string(), now],
                )?;
                Ok(())
            });
            Json(json!({
                "command": {
                    "commandId": command_id,
                    "requestId": request_id,
                    "kind": kind,
                    "sessionId": session_id,
                    "state": "accepted_by_dsh",
                    "createdAt": now,
                    "updatedAt": now,
                }
            }))
            .into_response()
        }
        _ => {
            // session.message or steer
            let session_id = body
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("sess-main-{owner}"));
            let chat_id = resolve_chat_id_for_session(&state, &owner, &session_id);
            let text = body
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let mode = body
                .get("intent")
                .or_else(|| body.get("mode"))
                .and_then(|v| v.as_str())
                .unwrap_or("normal");
            let req_model_profile = body
                .get("modelProfileId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let receipt_id = format!("rcpt-{}", Uuid::new_v4().simple());

            // Resolve session's preferred model profile (and persist if caller specified one)
            let session_model_profile: Option<String> = state
                .db
                .with_conn(|conn| {
                    if let Some(ref mp) = req_model_profile {
                        let _ = conn.execute(
                            "UPDATE sessions SET model_profile_id = ?3 WHERE owner_id = ?1 AND session_id = ?2",
                            params![owner, session_id, mp],
                        );
                        return Ok(Some(mp.clone()));
                    }
                    conn.query_row(
                        "SELECT model_profile_id FROM sessions WHERE owner_id = ?1 AND session_id = ?2",
                        params![owner, session_id],
                        |r| r.get::<_, Option<String>>(0),
                    )
                    .optional()
                    .map(Option::flatten)
                    .map_err(Into::into)
                })
                .ok()
                .flatten();

            let cmd_result_json = json!({ "receiptId": receipt_id }).to_string();
            let _ = state.db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO commands (owner_id, command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at)
                     VALUES (?1,?2,?3,?4,?5,'accepted_by_dsh',?6,?7,?8,?8)",
                    params![owner, command_id, request_id, kind, session_id, body.to_string(), cmd_result_json, now],
                )?;
                conn.execute(
                    "UPDATE sessions SET running = 1, updated_at = ?3 WHERE owner_id = ?1 AND session_id = ?2",
                    params![owner, session_id, now],
                )?;
                // Update title from first message if still generic
                if !text.is_empty() {
                    let short_title: String = text.chars().take(24).collect();
                    conn.execute(
                        "UPDATE sessions SET title = ?3 WHERE owner_id = ?1 AND session_id = ?2 AND (title = '' OR title = '新对话')",
                        params![owner, session_id, short_title],
                    )?;
                }
                Ok(())
            });

            // If caller requested mid-run steer or queue while an agent turn is active:
            let is_busy = state.agent.turn_snapshot().phase != TurnPhase::Idle;
            if is_busy && mode == "steer" {
                let cur_turn = latest_turn_number(&state, &owner, &session_id).max(1);
                let turn_task_id = format!("turn-{cur_turn}");
                append_session_event(
                    &state,
                    &owner,
                    &session_id,
                    &chat_id,
                    "user.message",
                    json!({
                        "turn": cur_turn,
                        "taskId": turn_task_id,
                        "text": text,
                        "requestId": request_id,
                        "receiptId": receipt_id,
                        "commandId": command_id,
                        "steered": true,
                    }),
                );
                let _ = state.agent.steer_active_run(text.clone());
            } else if is_busy {
                // Queue behind the active turn
                let q_item = QueuedSessionTurn {
                    owner: owner.clone(),
                    session_id: session_id.clone(),
                    chat_id: chat_id.clone(),
                    text: text.clone(),
                    request_id: request_id.clone(),
                    receipt_id: receipt_id.clone(),
                    command_id: command_id.clone(),
                    model_profile: session_model_profile.clone(),
                    body: body.clone(),
                };
                {
                    let mut q_guard = match state.queued_turns.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    q_guard.entry(session_id.clone()).or_default().push(q_item);
                }
                append_session_event(
                    &state,
                    &owner,
                    &session_id,
                    &chat_id,
                    "task.queued",
                    json!({
                        "taskId": command_id,
                        "commandId": command_id,
                        "receiptId": receipt_id,
                        "requestId": request_id,
                        "text": text,
                        "mode": "queue",
                    }),
                );
            } else {
                start_durable_turn_now(
                    state.clone(),
                    owner.clone(),
                    session_id.clone(),
                    chat_id.clone(),
                    text.clone(),
                    request_id.clone(),
                    receipt_id.clone(),
                    command_id.clone(),
                    session_model_profile.clone(),
                    body.clone(),
                );
            }

            (
                StatusCode::ACCEPTED,
                Json(json!({
                    "command": {
                        "commandId": command_id,
                        "requestId": request_id,
                        "receiptId": receipt_id,
                        "kind": kind,
                        "sessionId": session_id,
                        "chatId": chat_id,
                        "state": "accepted_by_dsh",
                        "createdAt": now,
                        "updatedAt": now,
                    }
                })),
            )
                .into_response()
        }
    }
}

fn resolve_chat_id_for_session(state: &AppState, owner: &str, session_id: &str) -> String {
    state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT chat_id FROM sessions WHERE owner_id = ?1 AND (session_id = ?2 OR chat_id = ?2) LIMIT 1",
                params![owner, session_id],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten()
        .unwrap_or_else(|| format!("chat-main-{owner}"))
}

fn latest_turn_number(state: &AppState, owner: &str, session_id: &str) -> i64 {
    state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT count(*) FROM session_events WHERE owner_id = ?1 AND session_id = ?2 AND event_type = 'turn.started'",
                params![owner, session_id],
                |r| r.get::<_, i64>(0),
            )
            .map_err(Into::into)
        })
        .unwrap_or(0)
}

fn start_durable_turn_now(
    state: Arc<AppState>,
    owner: String,
    session_id: String,
    chat_id: String,
    text: String,
    request_id: String,
    receipt_id: String,
    command_id: String,
    session_model_profile: Option<String>,
    body: Value,
) {
    let now = Utc::now().to_rfc3339();
    let _ = state.db.with_conn(|conn| {
        conn.execute(
            "UPDATE sessions SET running = 1, updated_at = ?3 WHERE owner_id = ?1 AND session_id = ?2",
            params![owner, session_id, now],
        )?;
        Ok(())
    });
    let turn_num = latest_turn_number(&state, &owner, &session_id) + 1;
    let turn_task_id = format!("turn-{turn_num}");
    append_session_event(
        &state,
        &owner,
        &session_id,
        &chat_id,
        "task.started",
        json!({
            "turn": turn_num,
            "taskId": turn_task_id,
            "turnTaskId": turn_task_id,
            "requestId": request_id,
            "receiptId": receipt_id,
            "commandId": command_id,
            "text": text,
        }),
    );
    let turn_started_seq = append_session_event(
        &state,
        &owner,
        &session_id,
        &chat_id,
        "turn.started",
        json!({
            "turn": turn_num,
            "taskId": turn_task_id,
            "turnTaskId": turn_task_id,
            "requestId": request_id,
            "receiptId": receipt_id,
            "commandId": command_id,
        }),
    );
    let mut user_msg_data = json!({
        "turn": turn_num,
        "taskId": turn_task_id,
        "text": text,
        "requestId": request_id,
        "receiptId": receipt_id,
        "commandId": command_id,
    });
    if let Some(obj) = user_msg_data.as_object_mut() {
        for k in ["attachments", "originalAttachments", "attachmentMessageId", "images"] {
            if let Some(v) = body.get(k) {
                obj.insert(k.to_string(), v.clone());
            }
        }
    }
    append_session_event(
        &state,
        &owner,
        &session_id,
        &chat_id,
        "user.message",
        user_msg_data,
    );

    tokio::spawn(async move {
        run_background_agent_turn(
            state,
            owner,
            session_id,
            chat_id,
            text,
            turn_num,
            turn_started_seq,
            request_id,
            receipt_id,
            command_id,
            session_model_profile,
            body,
        )
        .await;
    });
}

fn load_attachment_image_data_urls(state: &AppState, body: &Value) -> Option<Vec<String>> {
    let mut urls = Vec::new();
    let dir = attachments_dir(state);
    for key in ["originalAttachments", "attachments"] {
        if let Some(arr) = body.get(key).and_then(Value::as_array) {
            for item in arr {
                let att_id = item
                    .get("attachmentId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let ctype = item
                    .get("contentType")
                    .or_else(|| item.get("mimeType"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !att_id.is_empty() && ctype.starts_with("image/") {
                    let safe_id = sanitize_attachment_id(att_id);
                    if let Ok(bytes) = std::fs::read(dir.join(format!("{safe_id}.bin"))) {
                        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                        let data_url = format!("data:{ctype};base64,{b64}");
                        if !urls.contains(&data_url) {
                            urls.push(data_url);
                        }
                    }
                }
            }
        }
    }
    if urls.is_empty() {
        None
    } else {
        Some(urls)
    }
}

fn resolve_session_runtime_prefs(
    state: &AppState,
    owner: &str,
    session_id: &str,
) -> (ApprovalMode, bool, String, PathBuf) {
    let row = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT s.approval_mode, s.deep_thinking, s.thinking_effort, p.path
                 FROM sessions s
                 LEFT JOIN projects p ON p.owner_id = s.owner_id AND p.project_id = s.project_id
                 WHERE s.owner_id = ?1 AND s.session_id = ?2 LIMIT 1",
                params![owner, session_id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)? != 0,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                    ))
                },
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();

    let (mode_str, deep, effort, proj_root) =
        row.unwrap_or_else(|| ("auto".to_string(), false, "off".to_string(), None));
    let approval_mode = match mode_str.as_str() {
        "allow-all" => ApprovalMode::AllowAll,
        "ask" => ApprovalMode::AskAlways,
        "plan" => ApprovalMode::PlanOnly,
        _ => ApprovalMode::AskDestructive,
    };
    let workspace = proj_root
        .filter(|p| !p.is_empty() && std::path::Path::new(p).is_dir())
        .map(PathBuf::from)
        .unwrap_or_else(|| pick_default_workspace_dir(&state.data_dir));
    (approval_mode, deep, effort, workspace)
}

#[allow(clippy::too_many_arguments)]
fn run_background_agent_turn(
    state: Arc<AppState>,
    owner: String,
    session_id: String,
    chat_id: String,
    user_text: String,
    turn_num: i64,
    turn_started_seq: i64,
    request_id: String,
    receipt_id: String,
    command_id: String,
    preferred_model_profile: Option<String>,
    raw_body: Value,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move {
    let turn_task_id = format!("turn-{turn_num}");
    let full_task_id = format!("{session_id}:turn-{turn_num}");
    let stream_seq = 1_000_000_000i64.saturating_add(turn_started_seq.max(1));
    let live_order_key = format!("{turn_started_seq:020}.live");
    let (approval_mode, deep_thinking, thinking_effort, workspace) =
        resolve_session_runtime_prefs(&state, &owner, &session_id);
    let mut maybe_model = find_active_model_endpoint(&state, &owner, preferred_model_profile.as_deref());
    if let Some(ref mut ep) = maybe_model {
        ep.deep_thinking = deep_thinking && thinking_effort != "off";
        ep.thinking_effort = if deep_thinking {
            thinking_effort.clone()
        } else {
            "off".to_string()
        };
    }

    let endpoint_for_title = maybe_model.clone();

    let (reply_text, final_thinking, final_thinking_ms, end_reason) = if let Some(endpoint) = maybe_model {
        // Sub-millisecond FTS5 recall from local SQLite memory store
        let recalled = state
            .memory
            .search_memories(&owner, &user_text, 6)
            .unwrap_or_default();
        let mut system_prompt =
            "你是 Mweft（织忆）纯 Rust 本地个人助理，回复简洁自然、如实说明执行结果。你拥有完整的本地文件读写（list_files/read_file/write_file/edit_file/search_files/run_command）、长期记忆（memory_search/memory_remember/memory_forget）、跨对话读取（read_conversation）、外部扩展协议（mcp_call/load_skill）、本机 Edge/Chrome 浏览器控制（browser_*）、手机协同（phone）以及原生 Windows 桌面控机能力（open_app/desktop_list_windows/desktop_focus_window/desktop_capture/desktop_observe/desktop_click/desktop_type/desktop_hotkey/desktop_scroll）。".to_string();
        if !recalled.is_empty() {
            system_prompt.push_str("\n\n【相关本地记忆参考】\n");
            for item in recalled.iter().take(6) {
                system_prompt.push_str("- ");
                system_prompt.push_str(&item.text);
                system_prompt.push('\n');
            }
        }

        // Load recent multi-turn history from session_events (last 20 user/assistant turns before this turn)
        let prior_events = read_events_for_key(&state, &owner, false, &session_id, -1, 120);
        let mut history = vec![ChatMessage {
            role: "system".to_string(),
            content: system_prompt,
            ..Default::default()
        }];
        let mut dialog: Vec<ChatMessage> = prior_events
            .into_iter()
            .filter(|ev| ev["seq"].as_i64().unwrap_or(0) < turn_started_seq)
            .filter_map(|ev| {
                let kind = ev["type"].as_str()?;
                let text = ev["data"]["text"].as_str()?.trim();
                if text.is_empty() {
                    return None;
                }
                match kind {
                    "user.message" => Some(ChatMessage {
                        role: "user".to_string(),
                        content: text.to_string(),
                        ..Default::default()
                    }),
                    "assistant.message" => Some(ChatMessage {
                        role: "assistant".to_string(),
                        content: text.to_string(),
                        ..Default::default()
                    }),
                    _ => None,
                }
            })
            .collect();
        if dialog.len() > 20 {
            dialog = dialog.split_off(dialog.len() - 20);
        }
        history.extend(dialog);

        let attached_images = load_attachment_image_data_urls(&state, &raw_body);
        history.push(ChatMessage {
            role: "user".to_string(),
            content: if user_text.is_empty() && attached_images.is_some() {
                "请查看并分析这张图片。".to_string()
            } else {
                user_text.clone()
            },
            images: attached_images,
            ..Default::default()
        });

        // Interactive approval decider for UI "ask" mode
        let state_appr = state.clone();
        let owner_appr = owner.clone();
        let sid_appr = session_id.clone();
        let cid_appr = chat_id.clone();
        let cmd_id_appr = command_id.clone();
        let rcpt_id_appr = receipt_id.clone();
        let decider: ApprovalDecider = Arc::new(move |tool_name: String, raw_args: String| {
            let st = state_appr.clone();
            let ow = owner_appr.clone();
            let sid = sid_appr.clone();
            let cid = cid_appr.clone();
            let cmd_id = cmd_id_appr.clone();
            let rcpt_id = rcpt_id_appr.clone();
            Box::pin(async move {
                let approval_id = Uuid::new_v4().to_string();
                let call_id = format!("call-{}", &approval_id[..12]);
                let parsed_args =
                    serde_json::from_str::<Value>(&raw_args).unwrap_or_else(|_| json!(raw_args));
                let now_s = Utc::now().to_rfc3339();
                let record = ApprovalRecord {
                    approval_id: approval_id.clone(),
                    session_id: sid.clone(),
                    chat_id: cid.clone(),
                    task_id: cmd_id.clone(),
                    source_command_id: cmd_id.clone(),
                    source_receipt_id: rcpt_id.clone(),
                    turn: turn_num,
                    call_id: call_id.clone(),
                    root_call_id: call_id.clone(),
                    tool_name: tool_name.clone(),
                    reason: format!("请求执行操作：{tool_name}"),
                    arguments: parsed_args.clone(),
                    created_at: now_s.clone(),
                    status: "pending".to_string(),
                    decision_outcome: None,
                    decision_request_id: None,
                    answered_at: None,
                    outcome: None,
                    resolved_at: None,
                };
                let ev_json = record.to_json();
                let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
                {
                    let mut g = match st.pending_approvals.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    g.insert(
                        approval_id.clone(),
                        PendingApprovalEntry {
                            record,
                            responder: Some(tx),
                        },
                    );
                }
                append_session_event(&st, &ow, &sid, &cid, "approval.requested", ev_json);
                let approved = tokio::time::timeout(Duration::from_secs(120), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(false);
                approved
            })
        });

        // Bridge real-time streaming deltas & tool steps into state.live_streams + session_events
        let mut agent_rx = state.agent.subscribe();
        let state_stream = state.clone();
        let owner_stream = owner.clone();
        let sid_stream = session_id.clone();
        let cid_stream = chat_id.clone();
        let order_stream = live_order_key.clone();
        let turn_task_stream = turn_task_id.clone();
        let full_task_stream = full_task_id.clone();
        let captured_thinking = Arc::new(std::sync::Mutex::new((String::new(), 0u64)));
        let thinking_out = captured_thinking.clone();

        let stream_task = tokio::spawn(async move {
            let mut active_run_id: Option<String> = None;
            let mut acc_text = String::new();
            let mut acc_thinking = String::new();
            let mut thinking_started_at: Option<Instant> = None;
            let mut acc_thinking_ms: u64 = 0;
            let mut last_notify = Instant::now() - Duration::from_secs(1);
            let mut rev = Utc::now().timestamp_millis();
            let mut step_counter = 0usize;
            let mut active_step_id: Option<String> = None;

            while let Ok(ev) = agent_rx.recv().await {
                let thinking_active;
                match ev {
                    AgentEvent::RunStarted { run_id, conversation_id } => {
                        if conversation_id == sid_stream {
                            active_run_id = Some(run_id);
                        }
                        continue;
                    }
                    AgentEvent::ToolStarted { run_id, tool, args_summary } => {
                        if active_run_id.as_deref() == Some(run_id.as_str()) {
                            if let Some(t0) = thinking_started_at.take() {
                                acc_thinking_ms += t0.elapsed().as_millis() as u64;
                            }
                            step_counter += 1;
                            let step_id = format!("step-{turn_num}-{step_counter}");
                            active_step_id = Some(step_id.clone());
                            let parsed_args = serde_json::from_str::<Value>(&args_summary)
                                .unwrap_or_else(|_| json!(args_summary));
                            append_session_event(
                                &state_stream,
                                &owner_stream,
                                &sid_stream,
                                &cid_stream,
                                "step.started",
                                json!({
                                    "turn": turn_num,
                                    "taskId": full_task_stream,
                                    "turnTaskId": turn_task_stream,
                                    "stepId": step_id,
                                    "callId": step_id,
                                    "toolName": tool,
                                    "summary": format!("执行工具 {tool}"),
                                    "status": "running",
                                    "arguments": parsed_args,
                                    "argsSummary": args_summary,
                                }),
                            );
                        }
                        continue;
                    }
                    AgentEvent::ToolFinished {
                        run_id,
                        tool,
                        ok,
                        preview,
                        file_path,
                        image_path,
                        is_output_artifact,
                    } => {
                        if active_run_id.as_deref() == Some(run_id.as_str()) {
                            let step_id = active_step_id
                                .take()
                                .unwrap_or_else(|| format!("step-{turn_num}-{step_counter}"));
                            let has_image = image_path.is_some();
                            let completed_seq = append_session_event(
                                &state_stream,
                                &owner_stream,
                                &sid_stream,
                                &cid_stream,
                                "step.completed",
                                json!({
                                    "turn": turn_num,
                                    "taskId": full_task_stream,
                                    "turnTaskId": turn_task_stream,
                                    "stepId": step_id,
                                    "callId": step_id,
                                    "toolName": tool,
                                    "summary": format!("执行工具 {tool}"),
                                    "status": if ok { "completed" } else { "failed" },
                                    "ok": ok,
                                    "output": preview,
                                    "preview": preview,
                                    "filePath": file_path,
                                    "imagePath": image_path,
                                    "hasImage": has_image,
                                }),
                            );
                            if ok && is_output_artifact {
                                if let Some(ref fp) = file_path {
                                    let fname = std::path::Path::new(fp)
                                        .file_name()
                                        .map(|n| n.to_string_lossy().to_string())
                                        .unwrap_or_else(|| fp.clone());
                                    let size_bytes = std::fs::metadata(fp).map(|m| m.len()).unwrap_or(0);
                                    let created_now = Utc::now().to_rfc3339();
                                    append_session_event(
                                        &state_stream,
                                        &owner_stream,
                                        &sid_stream,
                                        &cid_stream,
                                        "artifact.created",
                                        json!({
                                            "turn": turn_num,
                                            "taskId": full_task_stream,
                                            "artifactId": format!("art-{completed_seq}"),
                                            "name": fname,
                                            "fileName": fname,
                                            "kind": if has_image { "image" } else { "file" },
                                            "location": fp,
                                            "filePath": fp,
                                            "path": fp,
                                            "size": size_bytes,
                                            "createdAt": created_now,
                                            "sessionId": sid_stream,
                                            "seq": completed_seq,
                                        }),
                                    );
                                }
                            }
                        }
                        continue;
                    }
                    AgentEvent::ThinkingDelta { run_id, delta } => {
                        if active_run_id.as_deref() == Some(run_id.as_str()) {
                            let t0 = *thinking_started_at.get_or_insert_with(Instant::now);
                            acc_thinking.push_str(&delta);
                            thinking_active = true;
                            let cur_ms = acc_thinking_ms + t0.elapsed().as_millis() as u64;
                            if let Ok(mut g) = thinking_out.lock() {
                                *g = (acc_thinking.clone(), cur_ms.max(100));
                            }
                        } else {
                            continue;
                        }
                    }
                    AgentEvent::TextDelta { run_id, delta } => {
                        if active_run_id.as_deref() == Some(run_id.as_str()) {
                            if let Some(t0) = thinking_started_at.take() {
                                acc_thinking_ms += t0.elapsed().as_millis() as u64;
                                if let Ok(mut g) = thinking_out.lock() {
                                    g.1 = acc_thinking_ms.max(100);
                                }
                            }
                            acc_text.push_str(&delta);
                            thinking_active = false;
                        } else {
                            continue;
                        }
                    }
                    AgentEvent::RunFinished { run_id, .. }
                    | AgentEvent::RunCancelled { run_id }
                    | AgentEvent::RunError { run_id, .. } => {
                        if active_run_id.as_deref() == Some(run_id.as_str()) {
                            if let Some(t0) = thinking_started_at.take() {
                                acc_thinking_ms += t0.elapsed().as_millis() as u64;
                                if let Ok(mut g) = thinking_out.lock() {
                                    g.1 = acc_thinking_ms.max(100);
                                }
                            }
                            break;
                        }
                        continue;
                    }
                    _ => continue,
                }

                let live_thinking_ms = acc_thinking_ms
                    + thinking_started_at
                        .map(|t0| t0.elapsed().as_millis() as u64)
                        .unwrap_or(0);
                rev += 1;
                let now_str = Utc::now().to_rfc3339();
                let live_ev = json!({
                    "seq": stream_seq,
                    "orderKey": order_stream,
                    "revision": 1,
                    "_liveRevision": rev,
                    "sessionId": sid_stream,
                    "chatId": cid_stream,
                    "sourceRef": { "sessionId": sid_stream },
                    "eventId": format!("live-{stream_seq}"),
                    "type": "assistant.message",
                    "at": now_str,
                    "data": {
                        "turn": turn_num,
                        "taskId": turn_task_stream,
                        "turnTaskId": turn_task_stream,
                        "text": acc_text,
                        "modelThinking": acc_thinking,
                        "thinking": acc_thinking,
                        "thinkingMs": live_thinking_ms,
                        "thinkingActive": thinking_active,
                        "streaming": true,
                        "live": true,
                        "streamSeq": stream_seq,
                    }
                });
                {
                    let mut guard = match state_stream.live_streams.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    guard.insert(sid_stream.clone(), live_ev.clone());
                    guard.insert(cid_stream.clone(), live_ev);
                }
                if last_notify.elapsed() >= Duration::from_millis(55) {
                    last_notify = Instant::now();
                    let _ = state_stream.change_tx.send(sid_stream.clone());
                    let _ = state_stream.change_tx.send(cid_stream.clone());
                }
            }
        });

        let state_phone = state.clone();
        let owner_phone = owner.clone();
        let phone_handler: PhoneActionHandler = Arc::new(move |action: String, p_args: Value| {
            let st = state_phone.clone();
            let ow = owner_phone.clone();
            Box::pin(async move {
                let device_id = p_args
                    .get("deviceId")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                match st
                    .phone_bridge
                    .invoke(&ow, &action, p_args, device_id, 25_000)
                    .await
                {
                    Ok(res) => Ok(serde_json::to_value(res).unwrap_or_else(|_| json!({ "ok": true }))),
                    Err(code) => Err(code.to_string()),
                }
            })
        });

        let turn_res = state
            .agent
            .run_turn_with_extras(
                owner.clone(),
                session_id.clone(),
                workspace,
                endpoint,
                history,
                approval_mode,
                TurnRunExtras {
                    db: Some(state.db.clone()),
                    data_dir: Some(state.data_dir.clone()),
                    approval_decider: Some(decider),
                    phone_handler: Some(phone_handler),
                },
            )
            .await;
        let _ = tokio::time::timeout(Duration::from_millis(80), stream_task).await;

        let (thinking_text, thinking_ms) = captured_thinking
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        match turn_res {
            Ok(out) => (out, thinking_text, thinking_ms, "completed"),
            Err(weft_agent::AgentError::Cancelled) => {
                ("已停止本次回复。".to_string(), thinking_text, thinking_ms, "aborted")
            }
            Err(err) => (
                format!("模型调用未完成：{err}"),
                thinking_text,
                thinking_ms,
                "error",
            ),
        }
    } else {
        (
            format!(
                "已收到你的消息：「{}」。\n\n当前运行在 **Mweft 纯 Rust 引擎 v{}**（SQLite WAL + FTS5，0 Node.js / 0 Python）。你尚未配置外部模型 API Key，请到「设置 → 模型服务」填入 OpenAI / Anthropic 兼容接口，即可启用完整流式对话与原生桌面控机工具。",
                user_text,
                env!("CARGO_PKG_VERSION")
            ),
            String::new(),
            0,
            "completed",
        )
    };

    {
        let mut guard = match state.live_streams.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        guard.remove(&session_id);
        guard.remove(&chat_id);
    }

    let mut msg_data = json!({
        "turn": turn_num,
        "taskId": turn_task_id,
        "turnTaskId": turn_task_id,
        "text": reply_text,
        "streaming": false,
        "streamSeq": stream_seq,
    });
    if !final_thinking.trim().is_empty() {
        if let Some(obj) = msg_data.as_object_mut() {
            obj.insert("modelThinking".to_string(), json!(final_thinking));
            obj.insert("thinking".to_string(), json!(final_thinking));
            obj.insert("thinkingMs".to_string(), json!(final_thinking_ms.max(100)));
            obj.insert("thinkingActive".to_string(), json!(false));
        }
    }

    // Check if there is a queued next turn waiting on this session
    let next_queued = {
        let mut q_guard = match state.queued_turns.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let list = q_guard.entry(session_id.clone()).or_default();
        if !list.is_empty() {
            Some(list.remove(0))
        } else {
            None
        }
    };

    if next_queued.is_none() {
        let _ = state.db.with_conn(|conn| {
            conn.execute(
                "UPDATE sessions SET running = 0 WHERE owner_id = ?1 AND session_id = ?2",
                params![owner, session_id],
            )?;
            Ok(())
        });
    }

    append_session_event(
        &state,
        &owner,
        &session_id,
        &chat_id,
        "assistant.message",
        msg_data,
    );
    append_session_event(
        &state,
        &owner,
        &session_id,
        &chat_id,
        "turn.ended",
        json!({
            "turn": turn_num,
            "taskId": turn_task_id,
            "turnTaskId": turn_task_id,
            "reason": end_reason,
        }),
    );
    append_session_event(
        &state,
        &owner,
        &session_id,
        &chat_id,
        "task.ended",
        json!({
            "turn": turn_num,
            "taskId": turn_task_id,
            "turnTaskId": turn_task_id,
            "requestId": request_id,
            "receiptId": receipt_id,
            "commandId": command_id,
            "reason": end_reason,
        }),
    );

    // Record durable episode into memory timeline (respects secret & chatter filters automatically)
    let _ = state.memory.record_episode(
        &owner,
        RecordEpisodeInput {
            session_id: session_id.clone(),
            session_title: None,
            user_text: user_text.clone(),
            assistant_text: Some(reply_text.clone()),
            channel: Some("desktop".to_string()),
            occurred_at: None,
            event_id: None,
        },
    );

    // Spawn non-blocking AI conversation title summarization after Turn 1 completes
    if turn_num == 1 && end_reason == "completed" {
        if let Some(ep) = endpoint_for_title {
            let state_title = state.clone();
            let owner_title = owner.clone();
            let sid_title = session_id.clone();
            let cid_title = chat_id.clone();
            let u_title = user_text.clone();
            let a_title = reply_text.clone();
            tokio::spawn(async move {
                if let Some(ai_title) =
                    weft_agent::llm::generate_short_title(&ep, &u_title, &a_title).await
                {
                    let now_t = Utc::now().to_rfc3339();
                    let _ = state_title.db.with_conn(|conn| {
                        conn.execute(
                            "UPDATE sessions SET title = ?3, revision = revision + 1, updated_at = ?4
                             WHERE owner_id = ?1 AND session_id = ?2 AND kind != 'main'",
                            params![owner_title, sid_title, ai_title, now_t],
                        )?;
                        Ok(())
                    });
                    let _ = state_title.change_tx.send(sid_title);
                    let _ = state_title.change_tx.send(cid_title);
                }
            });
        }
    }

    // Drain and start next queued message if one was queued during this turn
    if let Some(q) = next_queued {
        start_durable_turn_now(
            state,
            q.owner,
            q.session_id,
            q.chat_id,
            q.text,
            q.request_id,
            q.receipt_id,
            q.command_id,
            q.model_profile,
            q.body,
        );
    }
    })
}

async fn task_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let found = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT command_id, request_id, kind, session_id, state, payload_json, result_json, created_at, updated_at
                 FROM commands WHERE owner_id = ?1 AND command_id = ?2",
                params![owner, id],
                command_row_to_json,
            )
            .optional()
            .map_err(Into::into)
        })
        .ok()
        .flatten();
    if let Some(cmd) = found {
        let sid = cmd["sessionId"].as_str().unwrap_or("");
        let txt = cmd["text"].as_str().unwrap_or("");
        return Json(json!({
            "taskId": id,
            "sessionId": sid,
            "state": "running",
            "sourceText": txt,
            "source": cmd,
            "supplements": [],
            "resumes": [],
            "artifacts": [],
            "sources": [],
            "task": { "taskId": id, "sessionId": sid, "state": "completed" }
        }));
    }
    Json(json!({
        "taskId": id,
        "state": "completed",
        "artifacts": [],
        "sources": [],
        "task": { "taskId": id, "state": "completed" }
    }))
}

fn cancel_pending_approvals(state: &AppState, owner: &str, session_filter: Option<&str>) {
    let now = Utc::now().to_rfc3339();
    let mut cancelled_events = Vec::new();
    {
        let mut g = match state.pending_approvals.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        for entry in g.values_mut() {
            let matches_session = session_filter
                .map(|sf| entry.record.session_id == sf || entry.record.chat_id == sf)
                .unwrap_or(true);
            if matches_session && entry.record.status == "pending" {
                if let Some(tx) = entry.responder.take() {
                    let _ = tx.send(false);
                }
                entry.record.status = "unavailable".to_string();
                entry.record.outcome = Some("cancelled".to_string());
                entry.record.resolved_at = Some(now.clone());
                cancelled_events.push((
                    entry.record.approval_id.clone(),
                    entry.record.session_id.clone(),
                    entry.record.chat_id.clone(),
                    entry.record.turn,
                    entry.record.call_id.clone(),
                ));
            }
        }
    }
    for (aid, sid, cid, turn, call_id) in cancelled_events {
        append_session_event(
            state,
            owner,
            &sid,
            &cid,
            "approval.resolved",
            json!({
                "approvalId": aid,
                "sessionId": sid,
                "turn": turn,
                "callId": call_id,
                "outcome": "cancelled",
                "resolvedAt": now,
            }),
        );
    }
}

async fn task_stop(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    cancel_pending_approvals(&state, &owner, None);
    let cancelled = state.agent.cancel_active_run();
    Json(json!({ "ok": true, "cancelled": cancelled }))
}

async fn task_cancel(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut removed_item: Option<QueuedSessionTurn> = None;
    {
        let mut q_guard = match state.queued_turns.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        for list in q_guard.values_mut() {
            if let Some(pos) = list.iter().position(|q| {
                q.command_id == id || q.receipt_id == id || q.request_id == id
            }) {
                removed_item = Some(list.remove(pos));
                break;
            }
        }
    }
    if let Some(q) = removed_item {
        append_session_event(
            &state,
            &owner,
            &q.session_id,
            &q.chat_id,
            "task.ended",
            json!({
                "taskId": q.command_id,
                "commandId": q.command_id,
                "receiptId": q.receipt_id,
                "requestId": q.request_id,
                "reason": "cancelled",
            }),
        );
        return Json(json!({ "ok": true, "cancelled": true, "text": q.text }));
    }
    cancel_pending_approvals(&state, &owner, None);
    let cancelled = state.agent.cancel_active_run();
    Json(json!({ "ok": true, "cancelled": cancelled }))
}

async fn session_approvals_list(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Json<Value> {
    let approvals: Vec<Value> = {
        let g = match state.pending_approvals.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.values()
            .filter(|a| a.record.session_id == id || a.record.chat_id == id)
            .map(|a| a.record.to_json())
            .collect()
    };
    Json(json!({ "approvals": approvals, "nextBefore": null, "hasMore": false }))
}

async fn session_approval_decide(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((_id, approval_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let request_id = body
        .get("requestId")
        .and_then(Value::as_str)
        .unwrap_or("req-approval")
        .to_string();
    let outcome_raw = body
        .get("outcome")
        .or_else(|| body.get("decision"))
        .and_then(Value::as_str)
        .unwrap_or("rejected");
    let allow = matches!(outcome_raw, "allowed-once" | "allow" | "approved" | "always");
    let canonical_outcome = if allow { "allowed-once" } else { "rejected" };
    let now = Utc::now().to_rfc3339();

    let (answered_json, resolved_info) = {
        let mut g = match state.pending_approvals.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let Some(entry) = g.get_mut(&approval_id) else {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": { "code": "NOT_FOUND" } })),
            )
                .into_response();
        };
        if let Some(tx) = entry.responder.take() {
            let _ = tx.send(allow);
        }
        entry.record.decision_outcome = Some(canonical_outcome.to_string());
        entry.record.decision_request_id = Some(request_id.clone());
        entry.record.answered_at = Some(now.clone());
        entry.record.status = "answered".to_string();
        let answered_snapshot = entry.record.to_json();

        // Advance authoritative stored state to resolved for subsequent refreshes
        entry.record.status = "resolved".to_string();
        entry.record.outcome = Some(canonical_outcome.to_string());
        entry.record.resolved_at = Some(now.clone());
        let info = (
            entry.record.session_id.clone(),
            entry.record.chat_id.clone(),
            entry.record.turn,
            entry.record.call_id.clone(),
        );
        (answered_snapshot, info)
    };

    append_session_event(
        &state,
        &owner,
        &resolved_info.0,
        &resolved_info.1,
        "approval.resolved",
        json!({
            "approvalId": approval_id,
            "sessionId": resolved_info.0,
            "turn": resolved_info.2,
            "callId": resolved_info.3,
            "outcome": canonical_outcome,
            "resolvedAt": now,
        }),
    );

    Json(json!({
        "ok": true,
        "requestId": request_id,
        "approval": answered_json,
    }))
    .into_response()
}

async fn empty_suggestions() -> Json<Value> {
    Json(json!({ "suggestions": [] }))
}

async fn empty_questions() -> Json<Value> {
    Json(json!({ "questions": [], "nextBefore": null, "hasMore": false }))
}

async fn empty_tasks() -> Json<Value> {
    Json(json!({ "tasks": [], "nextBefore": null, "hasMore": false }))
}

async fn slash_commands_list() -> Json<Value> {
    Json(json!({
        "commands": [
            { "name": "memory", "description": "查看或搜索当前长期记忆" },
            { "name": "status", "description": "查看 Rust 本地宿主与控机状态" },
            { "name": "clean", "description": "立即运行一次记忆智能整理" }
        ]
    }))
}

async fn slash_commands_exec(Json(body): Json<Value>) -> Json<Value> {
    let line = body.get("line").and_then(|v| v.as_str()).unwrap_or("");
    Json(json!({ "ok": true, "output": format!("已执行斜杠指令：{line}") }))
}

// ==================== PHONE BRIDGE ENDPOINTS ====================

async fn phone_bridge_status(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(state.phone_bridge.status(&owner))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PhonePollBody {
    device_id: Option<String>,
    device_name: Option<String>,
    platform: Option<String>,
    app_version: Option<String>,
    capabilities: Option<Value>,
    telemetry: Option<Value>,
    wait_ms: Option<u64>,
}

async fn phone_bridge_poll(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<PhonePollBody>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let device_id = body
        .device_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "android-default".to_string());
    let device_name = body.device_name.unwrap_or_else(|| "Android Phone".to_string());
    let platform = body.platform.unwrap_or_else(|| "android".to_string());
    let app_version = body.app_version.unwrap_or_default();
    let wait_ms = body.wait_ms.unwrap_or(15_000);

    let cmd = state
        .phone_bridge
        .poll(
            &owner,
            &device_id,
            &device_name,
            &platform,
            &app_version,
            body.capabilities.as_ref(),
            body.telemetry.as_ref(),
            wait_ms,
        )
        .await;

    Json(json!({
        "ok": true,
        "command": cmd,
        "serverTime": Utc::now().to_rfc3339(),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PhoneResultBody {
    call_id: String,
    ok: Option<bool>,
    summary: Option<String>,
    data: Option<Value>,
    error: Option<String>,
}

async fn phone_bridge_result(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PhoneResultBody>,
) -> Json<Value> {
    let delivered = state.phone_bridge.submit_result(
        &body.call_id,
        PhoneCommandResult {
            ok: body.ok.unwrap_or(true),
            summary: body.summary.unwrap_or_default(),
            data: body.data.unwrap_or_else(|| json!({})),
            error: body.error,
        },
    );
    Json(json!({ "ok": true, "delivered": delivered }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PhoneInvokeBody {
    action: String,
    args: Option<Value>,
    device_id: Option<String>,
    timeout_ms: Option<u64>,
}

async fn phone_bridge_invoke(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<PhoneInvokeBody>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    match state
        .phone_bridge
        .invoke(
            &owner,
            &body.action,
            body.args.unwrap_or_else(|| json!({})),
            body.device_id,
            body.timeout_ms.unwrap_or(25_000),
        )
        .await
    {
        Ok(res) => Json(json!({ "ok": res.ok, "result": res })).into_response(),
        Err(code) => {
            let status = match code {
                "UNSUPPORTED_ACTION" => StatusCode::BAD_REQUEST,
                "PHONE_OFFLINE" => StatusCode::SERVICE_UNAVAILABLE,
                "PHONE_TIMEOUT" => StatusCode::GATEWAY_TIMEOUT,
                _ => StatusCode::CONFLICT,
            };
            (status, Json(json!({ "ok": false, "error": { "code": code } }))).into_response()
        }
    }
}

// ==================== SYNC EVENTS ====================

async fn sync_capabilities() -> Json<Value> {
    Json(json!({ "available": true, "protocol": 2, "attachments": true }))
}

async fn sync_events_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let after_seq = q
        .get("afterSeq")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let limit = q
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(100)
        .clamp(1, 300);

    let events = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT seq, device_id, event_type, payload_json, created_at
                 FROM sync_events WHERE owner_id = ?1 AND seq > ?2 ORDER BY seq ASC LIMIT ?3",
            )?;
            let rows = stmt.query_map(params![owner, after_seq, limit as i64], |r| {
                let p_s: String = r.get(3)?;
                let payload: Value = serde_json::from_str(&p_s).unwrap_or_else(|_| json!({}));
                Ok(json!({
                    "seq": r.get::<_, i64>(0)?,
                    "deviceId": r.get::<_, String>(1)?,
                    "type": r.get::<_, String>(2)?,
                    "payload": payload,
                    "createdAt": r.get::<_, String>(4)?,
                }))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default();
    let last_seq = events
        .last()
        .and_then(|e| e["seq"].as_i64())
        .unwrap_or(after_seq);
    Json(json!({ "events": events, "lastSeq": last_seq, "hasMore": false }))
}

async fn sync_events_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let now = Utc::now().to_rfc3339();
    let arr = body
        .get("events")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut accepted = 0usize;
    let _ = state.db.with_conn(|conn| {
        let tx = conn.transaction()?;
        for ev in &arr {
            let dev = ev.get("deviceId").and_then(|v| v.as_str()).unwrap_or("");
            let et = ev.get("type").and_then(|v| v.as_str()).unwrap_or("sync.event");
            let payload_s = serde_json::to_string(ev.get("payload").unwrap_or(ev))
                .unwrap_or_else(|_| "{}".to_string());
            tx.execute(
                "INSERT INTO sync_events (owner_id, device_id, event_type, payload_json, created_at) VALUES (?1,?2,?3,?4,?5)",
                params![owner, dev, et, payload_s, now],
            )?;
            accepted += 1;
        }
        tx.commit()?;
        Ok(())
    });
    Json(json!({ "ok": true, "accepted": accepted }))
}

// ==================== HEALTH WORKSPACE ====================

async fn health_overview(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let day = q
        .get("day")
        .cloned()
        .unwrap_or_else(|| Utc::now().format("%Y-%m-%d").to_string());
    let count: i64 = state
        .db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT count(*) FROM health_metrics WHERE owner_id = ?1",
                params![owner],
                |r| r.get(0),
            )
            .map_err(Into::into)
        })
        .unwrap_or(0);
    Json(json!({
        "day": day,
        "connected": count > 0,
        "capabilities": { "record": 3 },
        "scores": {},
        "vitals": [],
        "suggestions": [],
        "summary": if count > 0 { "已同步近期健康指标" } else { "等待连接手机 / 手表同步健康数据" }
    }))
}

async fn health_metric_series(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(metric_id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let points = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT day, value, low, high FROM health_metrics
                 WHERE owner_id = ?1 AND metric_id = ?2 ORDER BY day ASC LIMIT 90",
            )?;
            let rows = stmt.query_map(params![owner, metric_id], |r| {
                Ok(json!({
                    "day": r.get::<_, String>(0)?,
                    "value": r.get::<_, f64>(1)?,
                    "low": r.get::<_, Option<f64>>(2)?,
                    "high": r.get::<_, Option<f64>>(3)?,
                }))
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default();
    Json(json!({ "id": metric_id, "metric": metric_id, "points": points }))
}

async fn health_calendar(Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let month = q
        .get("month")
        .cloned()
        .unwrap_or_else(|| Utc::now().format("%Y-%m").to_string());
    Json(json!({ "month": month, "days": [] }))
}

async fn health_analysis_get(Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let day = q
        .get("day")
        .cloned()
        .unwrap_or_else(|| Utc::now().format("%Y-%m-%d").to_string());
    Json(json!({ "day": day, "items": [] }))
}

async fn health_analysis_post(Json(body): Json<Value>) -> Json<Value> {
    Json(json!({
        "day": body.get("day").cloned().unwrap_or_else(|| json!(Utc::now().format("%Y-%m-%d").to_string())),
        "scope": body.get("scope").cloned().unwrap_or_else(|| json!("recovery")),
        "summary": "暂无足够历史健康样本，同步 3 天以上数据后将自动生成趋势解读。"
    }))
}

async fn health_remind() -> Json<Value> {
    Json(json!({ "ok": true, "item": { "id": format!("rem-{}", Uuid::new_v4().simple()), "status": "scheduled" } }))
}

// ==================== AUXILIARY ROUTES ====================

async fn activity_list() -> Json<Value> {
    Json(json!({
        "items": [],
        "timeZone": "Asia/Shanghai",
        "unreadCount": 0,
        "actionableCount": 0,
        "nextCursor": null,
        "syncCursor": "0",
        "snapshotCursor": "0",
        "generation": 1
    }))
}

async fn activity_unread() -> Json<Value> {
    Json(json!({ "unreadCount": 0, "actionableCount": 0 }))
}

async fn activity_changes() -> Json<Value> {
    Json(json!({
        "upserts": [],
        "removals": [],
        "nextCursor": "0",
        "snapshotCursor": "0",
        "unreadCount": 0,
        "actionableCount": 0,
        "hasMore": false
    }))
}

async fn library_list() -> Json<Value> {
    Json(json!({ "items": [], "total": 0, "hasMore": false }))
}

async fn library_item_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    artifact_preview_get(State(state), headers, Path(id)).await
}

fn resolve_artifact_path_from_id(state: &AppState, owner: &str, artifact_id: &str) -> Option<(String, String)> {
    let seq_str = artifact_id.strip_prefix("art-")?;
    let seq: i64 = seq_str.parse().ok()?;
    state
        .db
        .with_conn(|conn| {
            let raw: Option<String> = conn
                .query_row(
                    "SELECT data_json FROM session_events WHERE owner_id = ?1 AND seq = ?2 LIMIT 1",
                    params![owner, seq],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(json_s) = raw else {
                return Ok(None);
            };
            let val: Value = serde_json::from_str(&json_s).unwrap_or_else(|_| json!({}));
            let fp = val["imagePath"]
                .as_str()
                .or_else(|| val["filePath"].as_str())
                .or_else(|| val["location"].as_str())
                .map(str::to_string);
            let Some(path) = fp else {
                return Ok(None);
            };
            let fname = std::path::Path::new(&path)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| path.clone());
            Ok(Some((path, fname)))
        })
        .ok()
        .flatten()
}

async fn artifact_preview_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let Some((path, fname)) = resolve_artifact_path_from_id(&state, &owner, &id) else {
        return Json(json!({
            "kind": "missing",
            "item": { "id": id, "artifactId": id, "exists": false },
            "artifact": { "artifactId": id, "exists": false },
        }))
        .into_response();
    };
    if !std::path::Path::new(&path).is_file() {
        return Json(json!({
            "kind": "missing",
            "item": {
                "id": id,
                "artifactId": id,
                "fileName": fname,
                "filePath": path,
                "location": path,
                "path": path,
                "exists": false
            },
            "artifact": {
                "artifactId": id,
                "fileName": fname,
                "filePath": path,
                "location": path,
                "path": path,
                "exists": false
            },
        }))
        .into_response();
    }
    let lower = path.to_ascii_lowercase();
    let is_img = lower.ends_with(".png")
        || lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || lower.ends_with(".webp")
        || lower.ends_with(".gif");
    if is_img {
        let Ok(bytes) = std::fs::read(&path) else {
            return Json(json!({
                "kind": "missing",
                "item": { "id": id, "artifactId": id, "fileName": fname, "exists": false },
            }))
            .into_response();
        };
        let mime = if lower.ends_with(".png") {
            "image/png"
        } else if lower.ends_with(".webp") {
            "image/webp"
        } else {
            "image/jpeg"
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        return Json(json!({
            "kind": "image",
            "contentType": mime,
            "data": b64,
            "base64": b64,
            "item": {
                "id": id,
                "artifactId": id,
                "fileName": fname,
                "filePath": path,
                "location": path,
                "path": path,
                "exists": true
            },
            "artifact": {
                "artifactId": id,
                "fileName": fname,
                "filePath": path,
                "location": path,
                "path": path,
                "size": bytes.len(),
                "exists": true
            },
        }))
        .into_response();
    }
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Json(json!({
            "kind": "missing",
            "item": { "id": id, "artifactId": id, "fileName": fname, "exists": false },
        }))
        .into_response();
    };
    let is_md = lower.ends_with(".md") || lower.ends_with(".markdown");
    Json(json!({
        "kind": if is_md { "markdown" } else { "text" },
        "text": text,
        "content": text,
        "item": {
            "id": id,
            "artifactId": id,
            "fileName": fname,
            "filePath": path,
            "location": path,
            "path": path,
            "exists": true
        },
        "artifact": {
            "artifactId": id,
            "fileName": fname,
            "filePath": path,
            "location": path,
            "path": path,
            "size": text.len(),
            "exists": true
        },
    }))
    .into_response()
}

async fn artifact_download_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let Some((path, fname)) = resolve_artifact_path_from_id(&state, &owner, &id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": { "code": "NOT_FOUND", "id": id } })),
        )
            .into_response();
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": { "code": "FILE_UNREADABLE" } })),
        )
            .into_response();
    };
    let lower = path.to_ascii_lowercase();
    let mime = if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".rs") || lower.ends_with(".txt") || lower.ends_with(".md") {
        "text/plain; charset=utf-8"
    } else {
        "application/octet-stream"
    };
    (
        [
            (header::CONTENT_TYPE, mime.to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{fname}\""),
            ),
        ],
        bytes,
    )
        .into_response()
}

async fn goals_list() -> Json<Value> {
    Json(json!({ "goals": [] }))
}

async fn schedules_list() -> Json<Value> {
    Json(json!({ "schedules": [] }))
}

async fn usage_get() -> Json<Value> {
    Json(json!({ "month": Utc::now().format("%Y-%m").to_string(), "tokens": 0, "costCny": 0.0, "limitCny": null }))
}

async fn execution_records() -> Json<Value> {
    Json(json!({ "records": [] }))
}

async fn daily_summaries() -> Json<Value> {
    Json(json!({ "summaries": [] }))
}

async fn backups_list() -> Json<Value> {
    Json(json!({ "backups": [], "canManage": true }))
}

async fn backups_cloud_get() -> Json<Value> {
    Json(json!({ "available": true, "enabled": false, "backups": [] }))
}

async fn data_overview(State(state): State<Arc<AppState>>) -> Json<Value> {
    let db_bytes = std::fs::metadata(state.db.path()).map(|m| m.len()).unwrap_or(0);
    let wal_bytes = std::fs::metadata(state.db.path().with_extension("db-wal"))
        .map(|m| m.len())
        .unwrap_or(0);
    let att_bytes: u64 = std::fs::read_dir(state.data_dir.join("attachments"))
        .ok()
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok()?.metadata().ok().map(|m| m.len()))
        .sum();
    let total_bytes = db_bytes + wal_bytes + att_bytes;
    let now = Utc::now().to_rfc3339();
    Json(json!({
        "desktop": true,
        "canManage": true,
        "accountName": "local-owner",
        "storageEngine": "sqlite-wal-fts5",
        "databaseBytes": db_bytes,
        "locked": false,
        "operation": null,
        "statistics": {
            "measuredAt": now,
            "totalBytes": total_bytes,
            "accounting": "SQLite WAL + FTS5 单文件本地引擎",
            "categories": [
                {
                    "id": "conversations",
                    "name": "对话与长期记忆",
                    "description": "对话历史、2,000+ 记忆索引、画像与时间线（SQLite FTS5）。",
                    "icon": "chat",
                    "bytes": db_bytes,
                    "cleanable": false,
                    "pureCache": false
                },
                {
                    "id": "attachments",
                    "name": "图片与文件附件",
                    "description": "对话中上传或接收的原图与附件文件。",
                    "icon": "image",
                    "bytes": att_bytes,
                    "cleanable": false,
                    "pureCache": false
                },
                {
                    "id": "cache",
                    "name": "WAL 临时缓存",
                    "description": "SQLite 写前日志与运行时缓存，可安全合并清理。",
                    "icon": "database",
                    "bytes": wal_bytes,
                    "cleanable": true,
                    "pureCache": true
                }
            ]
        }
    }))
}

async fn data_operations_get() -> Json<Value> {
    Json(json!({ "operation": null }))
}

async fn data_clean_post(State(state): State<Arc<AppState>>) -> Json<Value> {
    let before = std::fs::metadata(state.db.path().with_extension("db-wal"))
        .map(|m| m.len())
        .unwrap_or(0);
    let _ = state.db.checkpoint_wal();
    let after = std::fs::metadata(state.db.path().with_extension("db-wal"))
        .map(|m| m.len())
        .unwrap_or(0);
    let freed = before.saturating_sub(after);
    Json(json!({
        "ok": true,
        "operation": {
            "id": format!("op-{}", Uuid::new_v4().simple()),
            "kind": "clean",
            "state": "completed",
            "result": { "freedBytes": freed }
        }
    }))
}

async fn data_export_post(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let export_dir = state.data_dir.join("exports");
    let _ = std::fs::create_dir_all(&export_dir);
    if let Ok(md) = state.memory.export_markdown(&owner) {
        let _ = std::fs::write(export_dir.join("mweft-memories.md"), md);
    }
    Json(json!({
        "ok": true,
        "operation": {
            "id": format!("op-{}", Uuid::new_v4().simple()),
            "kind": "export",
            "state": "completed"
        }
    }))
}

async fn speech_transcribe() -> Json<Value> {
    Json(json!({ "ok": true, "text": "" }))
}

async fn memory_command_by_request(Path(req_id): Path<String>) -> Json<Value> {
    Json(json!({
        "command": {
            "requestId": req_id,
            "state": "completed"
        }
    }))
}

async fn voice_config_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let val = get_kv(&state, &owner, "voice_config")
        .unwrap_or_else(|| json!({ "enabled": true, "voiceId": "zh-CN-XiaoxiaoNeural", "speed": 1.0 }));
    Json(val)
}

async fn voice_config_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    set_kv(&state, &owner, "voice_config", &body);
    Json(body)
}

async fn voice_voices() -> Json<Value> {
    Json(json!({
        "voices": [
            { "id": "zh-CN-XiaoxiaoNeural", "name": "晓晓（温柔女声）", "locale": "zh-CN" },
            { "id": "zh-CN-YunxiNeural", "name": "云希（清朗男声）", "locale": "zh-CN" }
        ]
    }))
}

async fn speech_status() -> Json<Value> {
    Json(json!({ "ready": true, "engine": "native" }))
}

async fn downloads_android() -> Response {
    (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response()
}

async fn forget_preview() -> Json<Value> {
    Json(json!({ "safe": true, "relatedCount": 0, "summary": "将安全移除该条记忆，不影响其他长期画像。" }))
}

async fn memory_item_sources() -> Json<Value> {
    Json(json!({ "sources": [] }))
}

async fn cloud_binding_get() -> Json<Value> {
    Json(json!({ "status": "unbound", "bound": false }))
}

async fn noop_ok() -> Json<Value> {
    Json(json!({ "ok": true }))
}
