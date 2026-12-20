use crate::AppState;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use rusqlite::params;
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;
use super::helpers::*;

// ==================== MODEL SERVICES & SETTINGS ====================

pub(super) fn load_model_services_raw(state: &AppState, owner: &str) -> Vec<Value> {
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

pub(super) fn load_visible_models(state: &AppState, owner: &str) -> Vec<Value> {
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

pub(super) fn load_model_settings(state: &AppState, owner: &str) -> Value {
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

pub(super) async fn model_services_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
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

pub(super) async fn model_services_create(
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

pub(super) async fn model_services_check(Json(body): Json<Value>) -> Json<Value> {
    let base_url = body.get("baseUrl").and_then(|v| v.as_str()).unwrap_or("").trim();
    let ok = base_url.starts_with("http://") || base_url.starts_with("https://");
    Json(json!({
        "ok": ok,
        "reachable": ok,
        "message": if ok { "地址格式校验通过" } else { "请输入有效的 HTTP/HTTPS 地址" }
    }))
}

pub(super) async fn model_service_get(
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

pub(super) async fn model_service_patch(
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

pub(super) async fn model_service_delete(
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

pub(super) async fn model_service_refresh(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    model_service_get(State(state), headers, Path(id)).await
}

pub(super) async fn model_service_select(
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

pub(super) async fn models_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(json!({ "models": load_visible_models(&state, &owner) }))
}

pub(super) async fn models_discover() -> Json<Value> {
    Json(json!({ "models": [] }))
}

pub(super) async fn account_models_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(json!({ "models": load_visible_models(&state, &owner), "canManage": true }))
}

