//! Modular `/personal/v1/*` platform API routes powering M-Weft on 100% pure Rust.

mod activity_library;
mod approvals_tasks;
mod attachment_media;
mod attachments;
mod auth_sys;
mod capsule;
mod chats;
mod chats_helpers;
mod cloud_auth;
mod commands;
mod data_voice;
mod edge_tts;
mod helpers;
mod local_files;
mod models;
mod phone_sync;
mod projects;
mod records;
mod session_crud;
mod sessions;
mod settings;
mod speech_stt;
mod telemetry;
mod turn_finalize;
mod turn_history;
mod turn_runner;
mod turn_start;
mod turn_stream;

use crate::AppState;
use axum::routing::{delete, get, patch, post, put};
use axum::Router;
use std::sync::Arc;

use activity_library::*;
use approvals_tasks::*;
use attachments::*;
use auth_sys::*;
use capsule::*;
use chats::*;
use cloud_auth::*;
use commands::*;
use data_voice::*;
use models::*;
use phone_sync::*;
use projects::*;
use records::*;
use session_crud::*;
use sessions::*;
use settings::*;
use telemetry::*;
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
        .route("/personal/v1/auth/change-password", post(auth_change_password))
        .route("/personal/v1/auth/cloud-nonce", post(auth_cloud_nonce_post))
        .route("/personal/v1/auth/cloud-desktop", post(auth_cloud_desktop_post))
        .route("/personal/v1/auth/cloud-session", post(auth_cloud_desktop_post))
        .route("/personal/v1/devices/sync", get(devices_sync))
        .route("/personal/v1/cloud/config", get(cloud_config_get))
        .route("/personal/v1/cloud/claims", post(cloud_claims_post))
        .route(
            "/personal/v1/cloud/binding",
            get(cloud_binding_get)
                .post(cloud_binding_post)
                .delete(cloud_binding_delete),
        )
        .route("/personal/v1/cloud/devices/pending", get(cloud_pending_devices))
        .route("/personal/v1/cloud/devices/{id}/decision", post(cloud_device_decision))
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
        .route("/personal/v1/settings/notifications/test", post(settings_notifications_test))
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
        .route(
            "/personal/v1/projects/{id}/sessions",
            get(project_sessions_list).post(project_sessions_create),
        )
        .route("/personal/v1/workspaces/browser", get(browser_workspace_get))
        .route("/personal/v1/workspaces/browser/sessions", post(browser_session_create))
        .route("/personal/v1/capsule/state", get(capsule_state_get))
        .route("/personal/v1/capsule/control", post(capsule_control_post))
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
        .route("/personal/v1/sessions/{id}/local-file", get(local_files::session_local_file_get))
        .route("/personal/v1/sessions/{id}/changes", get(session_changes))
        .route("/personal/v1/sessions/{id}/approvals", get(session_approvals_list))
        .route("/personal/v1/sessions/{id}/approvals/{approval_id}", post(session_approval_decide))
        .route("/personal/v1/sessions/{id}/questions", get(empty_questions))
        .route("/personal/v1/sessions/{id}/questions/{question_id}", post(session_question_answer))
        .route("/personal/v1/sessions/{id}/tasks", get(session_tasks_list))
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
        .route("/personal/v1/activity/read", post(activity_read_all).patch(activity_read_all))
        .route("/personal/v1/activity/{id}/read", post(activity_read_one).patch(activity_read_one))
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
        .route("/personal/v1/data/cancel", post(data_cancel))
        .route("/personal/v1/data/export", post(data_export_post))
        .route("/personal/v1/voice/config", get(voice_config_get).put(voice_config_patch).patch(voice_config_patch))
        .route("/personal/v1/voice/voices", get(voice_voices))
        .route("/personal/v1/voice/discover", get(voice_voices).post(voice_discover))
        .route("/personal/v1/voice/synthesize", post(voice_synthesize))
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
        .route("/personal/v1/memory/commands/by-request/{req_id}/retry-cleanup", post(memory_retry_cleanup))
        .route("/personal/v1/sessions/{id}/delete-cleanup", delete(session_delete))
}
