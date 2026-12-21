//! Cloud account configuration, DPoP nonce issuance, and local host cloud binding
//! compatible with `https://api.weftmate.com/personal/v1/cloud/oidc`.

use super::helpers::*;
use crate::AppState;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine as _;
use chrono::Utc;
use rand::RngCore;
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;

const DEFAULT_CLOUD_ISSUER: &str = "https://api.weftmate.com/personal/v1/cloud/oidc";
const DEFAULT_CLIENT_ID: &str = "weftmate-desktop";

fn cloud_issuer() -> String {
    std::env::var("WEFTMATE_CLOUD_ISSUER")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_CLOUD_ISSUER.to_string())
}

fn decode_jwt_payload(token: &str) -> Option<Value> {
    let mut parts = token.split('.');
    let _header = parts.next()?;
    let payload_b64 = parts.next()?;
    let _sig = parts.next()?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload_b64)
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub(super) async fn cloud_config_get(State(state): State<Arc<AppState>>) -> Json<Value> {
    let local_only = matches!(
        std::env::var("WEFTMATE_CLOUD_LOCAL_ONLY").ok().as_deref(),
        Some("1" | "true" | "yes")
    );
    if local_only {
        return Json(json!({
            "available": false,
            "enabled": false,
            "localOnly": true,
            "hostId": state.host_id,
        }));
    }
    Json(json!({
        "available": true,
        "enabled": true,
        "localOnly": false,
        "issuer": cloud_issuer(),
        "hostId": state.host_id,
        "clientId": DEFAULT_CLIENT_ID,
        "nativeEmailCodeLogin": true,
        "capabilities": {
            "cloudChannel": 1,
            "offlinePhoneFirst": 1
        }
    }))
}

pub(super) async fn cloud_binding_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    if let Some(binding) = get_kv(&state, &owner, "cloud_binding") {
        let status = binding["status"].as_str().unwrap_or("unbound");
        if status == "active" {
            return Json(json!({
                "status": "active",
                "bound": true,
                "canManage": true,
                "hostId": state.host_id,
                "issuer": binding["issuer"].as_str().unwrap_or(DEFAULT_CLOUD_ISSUER),
                "sub": binding["sub"],
                "email": binding["email"],
                "boundAt": binding["boundAt"],
            }));
        }
    }
    Json(json!({
        "status": "unbound",
        "bound": false,
        "canManage": true,
        "hostId": state.host_id,
    }))
}

pub(super) async fn cloud_claims_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let claim_id = Uuid::new_v4().to_string();
    let mut challenge_bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut challenge_bytes);
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(challenge_bytes);
    set_kv(
        &state,
        &owner,
        "cloud_pending_claim",
        &json!({
            "claimId": claim_id,
            "challenge": challenge,
            "createdAt": Utc::now().to_rfc3339(),
        }),
    );
    Json(json!({
        "claimId": claim_id,
        "hostId": state.host_id,
        "challenge": challenge,
    }))
}

pub(super) async fn cloud_binding_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    let token = body
        .get("accessToken")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let Some(claims) = decode_jwt_payload(token) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": { "code": "CLOUD_TOKEN_INVALID", "message": "Invalid access token" } })),
        )
            .into_response();
    };
    let sub = claims["sub"].as_str().unwrap_or("").trim();
    if sub.is_empty() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": { "code": "CLOUD_TOKEN_INVALID", "message": "Missing subject" } })),
        )
            .into_response();
    }
    let email = claims["email"]
        .as_str()
        .or_else(|| body.get("email").and_then(Value::as_str))
        .unwrap_or("");
    let binding = json!({
        "status": "active",
        "bound": true,
        "issuer": cloud_issuer(),
        "sub": sub,
        "email": email,
        "hostId": state.host_id,
        "boundAt": Utc::now().to_rfc3339(),
    });
    set_kv(&state, &owner, "cloud_binding", &binding);
    Json(binding).into_response()
}

pub(super) async fn cloud_binding_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    set_kv(
        &state,
        &owner,
        "cloud_binding",
        &json!({ "status": "unbound", "bound": false }),
    );
    Json(json!({ "status": "unbound", "bound": false, "hostId": state.host_id }))
}

pub(super) async fn auth_cloud_nonce_post() -> Response {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    let nonce = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
    let mut resp = Json(json!({ "nonce": nonce, "expiresIn": 120 })).into_response();
    if let Ok(val) = HeaderValue::from_str(&nonce) {
        resp.headers_mut().insert(
            header::HeaderName::from_static("dpop-nonce"),
            val,
        );
    }
    resp
}

pub(super) async fn auth_cloud_desktop_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let owner = owner_id_of(&state, &headers);
    ensure_owner_bootstrap(&state, &owner);
    let token = body
        .get("accessToken")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let dpop = headers
        .get("dpop")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim();
    if token.is_empty() || dpop.is_empty() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": { "code": "DPOP_INVALID", "message": "Missing access token or DPoP proof" } })),
        )
            .into_response();
    }
    let Some(claims) = decode_jwt_payload(token) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": { "code": "CLOUD_TOKEN_INVALID", "message": "Malformed token" } })),
        )
            .into_response();
    };
    let sub = claims["sub"].as_str().unwrap_or("").trim();
    let exp = claims["exp"].as_i64().unwrap_or(0);
    if sub.is_empty() || (exp > 0 && exp <= Utc::now().timestamp()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": { "code": "CLOUD_TOKEN_INVALID", "message": "Expired or invalid subject" } })),
        )
            .into_response();
    }
    let device_name = body
        .get("deviceName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("这台电脑");
    let email = claims["email"].as_str().unwrap_or("");

    set_kv(
        &state,
        &owner,
        "cloud_binding",
        &json!({
            "status": "active",
            "bound": true,
            "desktop": true,
            "issuer": cloud_issuer(),
            "sub": sub,
            "email": email,
            "deviceName": device_name,
            "hostId": state.host_id,
            "boundAt": Utc::now().to_rfc3339(),
        }),
    );

    let mut payload = build_auth_payload(&state, &owner);
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("cloudAuthenticated".into(), json!(true));
    }
    Json(payload).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_standard_jwt_payload() {
        let header = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256"}"#);
        let body = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(r#"{"sub":"acct-123","email":"test@example.com","exp":4102444800}"#);
        let tok = format!("{header}.{body}.sig");
        let parsed = decode_jwt_payload(&tok).expect("decode jwt");
        assert_eq!(parsed["sub"], "acct-123");
        assert_eq!(parsed["email"], "test@example.com");
    }
}
