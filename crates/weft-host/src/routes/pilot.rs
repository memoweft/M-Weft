use axum::extract::Query;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use weft_pilot::ScreenRect;

pub(super) async fn pilot_windows() -> Response {
    match tokio::task::spawn_blocking(weft_pilot::list_visible_windows).await {
        Ok(Ok(wins)) => Json(json!({ "windows": wins })).into_response(),
        Ok(Err(e)) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

pub(super) async fn pilot_observe(Query(q): Query<HashMap<String, String>>) -> Response {
    let max_nodes = q
        .get("maxNodes")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(80);
    match tokio::task::spawn_blocking(move || weft_pilot::observe_ui_tree(max_nodes)).await {
        Ok(Ok(tree)) => Json(tree).into_response(),
        Ok(Err(e)) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CaptureBody {
    region: Option<ScreenRect>,
    jpeg_quality: Option<u8>,
    include_base64: Option<bool>,
}

pub(super) async fn pilot_capture(Json(body): Json<CaptureBody>) -> Response {
    match tokio::task::spawn_blocking(move || {
        weft_pilot::capture_screen(body.region, body.jpeg_quality.or(Some(80)))
    })
    .await
    {
        Ok(Ok(cap)) => {
            let b64 = if body.include_base64.unwrap_or(false) {
                Some(base64::engine::general_purpose::STANDARD.encode(&cap.bytes))
            } else {
                None
            };
            Json(json!({
                "width": cap.width,
                "height": cap.height,
                "format": cap.format,
                "sha256": cap.sha256,
                "elapsedMs": cap.elapsed_ms,
                "bytesLen": cap.bytes_len,
                "dataBase64": b64,
            }))
            .into_response()
        }
        Ok(Err(e)) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ClickBody {
    x: i32,
    y: i32,
    right: Option<bool>,
    double_click: Option<bool>,
}

pub(super) async fn pilot_click(Json(body): Json<ClickBody>) -> Response {
    match weft_pilot::click_at(
        body.x,
        body.y,
        body.right.unwrap_or(false),
        body.double_click.unwrap_or(false),
    ) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

#[derive(Deserialize)]
pub(super) struct TypeBody {
    text: String,
}

pub(super) async fn pilot_type(Json(body): Json<TypeBody>) -> Response {
    match weft_pilot::type_unicode_text(&body.text) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

#[derive(Deserialize)]
pub(super) struct HotkeyBody {
    keys: Vec<String>,
}

pub(super) async fn pilot_hotkey(Json(body): Json<HotkeyBody>) -> Response {
    match weft_pilot::send_hotkey(&body.keys) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

#[derive(Deserialize)]
pub(super) struct ScrollBody {
    x: i32,
    y: i32,
    delta: i32,
}

pub(super) async fn pilot_scroll(Json(body): Json<ScrollBody>) -> Response {
    match weft_pilot::scroll_at(body.x, body.y, body.delta) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}
