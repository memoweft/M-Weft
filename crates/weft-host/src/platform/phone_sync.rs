use crate::phone_bridge::PhoneCommandResult;
use crate::AppState;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use rusqlite::params;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use uuid::Uuid;
use super::helpers::*;

// ==================== PHONE BRIDGE ENDPOINTS ====================

pub(super) async fn phone_bridge_status(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(state.phone_bridge.status(&owner))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PhonePollBody {
    device_id: Option<String>,
    device_name: Option<String>,
    platform: Option<String>,
    app_version: Option<String>,
    capabilities: Option<Value>,
    telemetry: Option<Value>,
    wait_ms: Option<u64>,
}

pub(super) async fn phone_bridge_poll(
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
pub(super) struct PhoneResultBody {
    call_id: String,
    ok: Option<bool>,
    summary: Option<String>,
    data: Option<Value>,
    error: Option<String>,
}

pub(super) async fn phone_bridge_result(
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
pub(super) struct PhoneInvokeBody {
    action: String,
    args: Option<Value>,
    device_id: Option<String>,
    timeout_ms: Option<u64>,
}

pub(super) async fn phone_bridge_invoke(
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

pub(super) async fn sync_capabilities() -> Json<Value> {
    Json(json!({ "available": true, "protocol": 2, "attachments": true }))
}

pub(super) async fn sync_events_get(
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

pub(super) async fn sync_events_post(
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

pub(super) async fn health_overview(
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

pub(super) async fn health_metric_series(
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

pub(super) async fn health_calendar(Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let month = q
        .get("month")
        .cloned()
        .unwrap_or_else(|| Utc::now().format("%Y-%m").to_string());
    Json(json!({ "month": month, "days": [] }))
}

pub(super) async fn health_analysis_get(Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let day = q
        .get("day")
        .cloned()
        .unwrap_or_else(|| Utc::now().format("%Y-%m-%d").to_string());
    Json(json!({ "day": day, "items": [] }))
}

pub(super) async fn health_analysis_post(Json(body): Json<Value>) -> Json<Value> {
    Json(json!({
        "day": body.get("day").cloned().unwrap_or_else(|| json!(Utc::now().format("%Y-%m-%d").to_string())),
        "scope": body.get("scope").cloned().unwrap_or_else(|| json!("recovery")),
        "summary": "暂无足够历史健康样本，同步 3 天以上数据后将自动生成趋势解读。"
    }))
}

pub(super) async fn health_remind() -> Json<Value> {
    Json(json!({ "ok": true, "item": { "id": format!("rem-{}", Uuid::new_v4().simple()), "status": "scheduled" } }))
}

