use crate::AppState;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::Json;
use chrono::Utc;
use serde_json::{json, Value};
use std::sync::Arc;
use super::helpers::*;
use super::models::*;

pub(super) async fn settings_models_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(load_model_settings(&state, &owner))
}

pub(super) async fn settings_models_patch(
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

pub(super) async fn settings_approvals_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mode = get_kv(&state, &owner, "settings_approvals")
        .and_then(|v| v.get("mode").and_then(|m| m.as_str()).map(str::to_string))
        .unwrap_or_else(|| "auto".to_string());
    Json(json!({ "mode": mode }))
}

pub(super) async fn settings_approvals_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mode = body.get("mode").and_then(|v| v.as_str()).unwrap_or("auto");
    set_kv(&state, &owner, "settings_approvals", &json!({ "mode": mode }));
    Json(json!({ "mode": mode }))
}

pub(super) async fn settings_notifications_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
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

pub(super) async fn settings_notifications_patch(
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

pub(super) async fn settings_personalization_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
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

pub(super) async fn settings_personalization_patch(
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

pub(super) async fn settings_usage_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let val = get_kv(&state, &owner, "settings_usage")
        .unwrap_or_else(|| json!({ "monthlyBudgetCny": null, "alertThresholdPct": 80 }));
    Json(json!({ "settings": val }))
}

pub(super) async fn settings_usage_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    set_kv(&state, &owner, "settings_usage", &body);
    Json(json!({ "settings": body }))
}

pub(super) async fn settings_health_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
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

pub(super) async fn settings_health_patch(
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

pub(super) async fn settings_notifications_test(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let prefs = get_kv(&state, &owner, "settings_notifications").unwrap_or_else(|| json!({}));
    let sent_at = Utc::now().to_rfc3339();
    set_kv(&state, &owner, "last_test_notification_at", &json!(sent_at));
    let _ = state.change_tx.send(format!("notifications:{owner}"));
    Json(json!({
        "ok": true,
        "delivered": true,
        "desktopEnabled": prefs.get("desktopEnabled").and_then(|v| v.as_bool()).unwrap_or(false),
        "sentAt": sent_at,
    }))
}

