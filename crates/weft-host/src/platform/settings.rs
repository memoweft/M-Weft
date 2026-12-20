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

fn approval_permission_types() -> Value {
    json!([
        { "id": "read", "label": "读取文件与资料", "description": "浏览工作区目录与读取文本或文档内容", "default": "allow", "restricted": false },
        { "id": "write", "label": "修改或写入文件", "description": "在工作区新建、编辑或删除文件", "default": "ask", "restricted": false },
        { "id": "exec", "label": "运行终端与脚本", "description": "执行 shell 命令、构建测试或自动化脚本", "default": "ask", "restricted": false },
        { "id": "desktop", "label": "电脑界面与键鼠操控", "description": "打开软件、点击屏幕元素或输入文本", "default": "ask", "restricted": false },
        { "id": "browser", "label": "浏览器页面操控", "description": "在 Edge/Chrome 中打开网页、填表或点击操作", "default": "ask", "restricted": false },
        { "id": "network", "label": "外部网络请求", "description": "向联网接口或扩展服务发起查询请求", "default": "allow", "restricted": false }
    ])
}

fn build_approvals_payload(state: &AppState, owner: &str) -> Value {
    let saved = get_kv(state, owner, "settings_approvals").unwrap_or_else(|| json!({}));
    let mode = saved.get("mode").and_then(|m| m.as_str()).unwrap_or("auto");
    let work_switch = saved
        .get("workSwitchMode")
        .and_then(|m| m.as_str())
        .filter(|m| matches!(*m, "seamless" | "ask"))
        .unwrap_or("seamless");
    let second_opinion = saved
        .get("secondOpinionEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let rules = saved
        .get("rules")
        .cloned()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}));
    json!({
        "mode": mode,
        "workSwitchMode": work_switch,
        "secondOpinionEnabled": second_opinion,
        "rules": rules,
        "types": approval_permission_types(),
    })
}

pub(super) async fn settings_approvals_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(build_approvals_payload(&state, &owner))
}

pub(super) async fn settings_approvals_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut cur = get_kv(&state, &owner, "settings_approvals").unwrap_or_else(|| json!({}));
    if let Some(dst) = cur.as_object_mut() {
        if let Some(m) = body.get("mode").and_then(|v| v.as_str()) {
            dst.insert("mode".to_string(), json!(m));
        }
        if let Some(w) = body.get("workSwitchMode").and_then(|v| v.as_str()) {
            dst.insert("workSwitchMode".to_string(), json!(w));
        }
        if let Some(s) = body.get("secondOpinionEnabled").and_then(|v| v.as_bool()) {
            dst.insert("secondOpinionEnabled".to_string(), json!(s));
        }
        if let Some(patch_rules) = body.get("rules").and_then(|v| v.as_object()) {
            let entry = dst
                .entry("rules".to_string())
                .or_insert_with(|| json!({}));
            if let Some(rules_obj) = entry.as_object_mut() {
                for (k, v) in patch_rules {
                    if v.is_null() {
                        rules_obj.remove(k);
                    } else {
                        rules_obj.insert(k.clone(), v.clone());
                    }
                }
            }
        }
    }
    set_kv(&state, &owner, "settings_approvals", &cur);
    Json(build_approvals_payload(&state, &owner))
}

fn default_notifications_settings() -> Value {
    json!({
        "enabled": true,
        "activityAlerts": false,
        "approvalAlerts": true,
        "sound": true,
        "approval": "sound",
        "question": "sound",
        "task": "notify",
        "reminder": "sound",
        "memory": "notify",
        "memoryReport": "activity",
        "system": "notify",
        "reviewEnabled": true,
        "computerUsageEnabled": false,
        "reviewRetentionDays": 90,
        "memoryDigestEnabled": true,
        "memoryDigestWeekday": 0,
        "memoryDigestTime": "21:00",
        "dndEnabled": false,
        "dndStart": "23:00",
        "dndEnd": "07:00",
        "approvalException": true,
        "dailyLimit": 5,
        "soundEnabled": true
    })
}

fn merge_with_defaults(mut defaults: Value, saved: Option<Value>) -> Value {
    if let (Some(dst), Some(src)) = (
        defaults.as_object_mut(),
        saved.as_ref().and_then(|v| v.as_object()),
    ) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    defaults
}

pub(super) async fn settings_notifications_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let val = merge_with_defaults(
        default_notifications_settings(),
        get_kv(&state, &owner, "settings_notifications"),
    );
    Json(json!({ "settings": val }))
}

pub(super) async fn settings_notifications_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut cur = merge_with_defaults(
        default_notifications_settings(),
        get_kv(&state, &owner, "settings_notifications"),
    );
    if let (Some(dst), Some(src)) = (cur.as_object_mut(), body.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    set_kv(&state, &owner, "settings_notifications", &cur);
    Json(json!({ "settings": cur }))
}

fn default_personalization_settings() -> Value {
    json!({
        "preferredName": "",
        "preferredCallName": "",
        "bio": "",
        "replyStyle": "concise",
        "tone": "natural",
        "toneInstructions": "",
        "fixedInstructions": "",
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
    })
}

fn normalize_personalization_aliases(val: &mut Value) {
    if let Some(obj) = val.as_object_mut() {
        let pname = obj.get("preferredName").and_then(|v| v.as_str()).unwrap_or("");
        let cname = obj.get("preferredCallName").and_then(|v| v.as_str()).unwrap_or("");
        if pname.is_empty() && !cname.is_empty() {
            let s = cname.to_string();
            obj.insert("preferredName".to_string(), json!(s));
        } else if cname.is_empty() && !pname.is_empty() {
            let s = pname.to_string();
            obj.insert("preferredCallName".to_string(), json!(s));
        }
        if let Some(t) = obj.get("tone").and_then(|v| v.as_str()) {
            if !matches!(t, "natural" | "concise" | "detailed" | "formal" | "casual") {
                obj.insert("tone".to_string(), json!("natural"));
            }
        }
    }
}

pub(super) async fn settings_personalization_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut base = merge_with_defaults(
        default_personalization_settings(),
        get_kv(&state, &owner, "settings_personalization"),
    );
    normalize_personalization_aliases(&mut base);
    Json(json!({
        "synced": true,
        "updatedAt": Utc::now().to_rfc3339(),
        "personalization": base,
        "settings": base,
    }))
}

pub(super) async fn settings_personalization_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut cur = merge_with_defaults(
        default_personalization_settings(),
        get_kv(&state, &owner, "settings_personalization"),
    );
    if let (Some(dst), Some(src)) = (cur.as_object_mut(), body.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
        if let Some(v) = src.get("preferredName") {
            dst.insert("preferredCallName".to_string(), v.clone());
        } else if let Some(v) = src.get("preferredCallName") {
            dst.insert("preferredName".to_string(), v.clone());
        }
    }
    normalize_personalization_aliases(&mut cur);
    set_kv(&state, &owner, "settings_personalization", &cur);
    Json(json!({
        "synced": true,
        "updatedAt": Utc::now().to_rfc3339(),
        "personalization": cur,
        "settings": cur,
    }))
}

fn default_usage_settings() -> Value {
    json!({
        "timeZone": "Asia/Shanghai",
        "canManage": true,
        "monthlyLimit": null,
        "temporaryLimit": null,
        "models": [],
        "monthlyBudgetCny": null,
        "alertThresholdPct": 80
    })
}

pub(super) async fn settings_usage_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut val = merge_with_defaults(default_usage_settings(), get_kv(&state, &owner, "settings_usage"));
    let services = super::models::load_model_services_raw(&state, &owner);
    let visible = super::models::load_visible_models(&state, &owner);
    let model_list: Vec<Value> = visible
        .into_iter()
        .map(|m| {
            let sid = m["serviceId"].as_str().unwrap_or("");
            let base = services
                .iter()
                .find(|s| s["serviceId"].as_str() == Some(sid))
                .and_then(|s| s["baseUrl"].as_str())
                .unwrap_or("");
            let is_local = base.contains("127.0.0.1") || base.contains("localhost") || sid == "local";
            json!({
                "id": m["id"],
                "name": m["name"],
                "local": is_local,
            })
        })
        .collect();
    if let Some(obj) = val.as_object_mut() {
        obj.insert("models".to_string(), json!(model_list));
    }
    let mut out = val.clone();
    if let Some(obj) = out.as_object_mut() {
        obj.insert("settings".to_string(), val);
    }
    Json(out)
}

pub(super) async fn settings_usage_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut cur = merge_with_defaults(default_usage_settings(), get_kv(&state, &owner, "settings_usage"));
    if let (Some(dst), Some(src)) = (cur.as_object_mut(), body.as_object()) {
        for (k, v) in src {
            if k != "settings" {
                dst.insert(k.clone(), v.clone());
            }
        }
    }
    set_kv(&state, &owner, "settings_usage", &cur);
    let mut out = cur.clone();
    if let Some(obj) = out.as_object_mut() {
        obj.insert("settings".to_string(), cur);
    }
    Json(out)
}

fn default_health_settings() -> Value {
    json!({
        "enabled": true,
        "modelInsightsEnabled": true,
        "itemAnalysisEnabled": true,
        "lateNightReminder": true,
        "sleepTargetMinutes": 480,
        "retentionDays": 180
    })
}

pub(super) async fn settings_health_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let val = merge_with_defaults(default_health_settings(), get_kv(&state, &owner, "settings_health"));
    Json(json!({ "settings": val }))
}

pub(super) async fn settings_health_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut cur = merge_with_defaults(default_health_settings(), get_kv(&state, &owner, "settings_health"));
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

