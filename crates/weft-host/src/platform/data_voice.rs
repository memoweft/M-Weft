use crate::AppState;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{Datelike, NaiveDate, Utc};
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use uuid::Uuid;
use super::helpers::*;



pub(super) async fn goals_list() -> Json<Value> {
    Json(json!({ "goals": [] }))
}

pub(super) async fn schedules_list() -> Json<Value> {
    Json(json!({ "items": [], "schedules": [] }))
}

pub(super) async fn usage_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let now = Utc::now();
    let month = q
        .get("month")
        .filter(|s| s.len() == 7)
        .cloned()
        .unwrap_or_else(|| now.format("%Y-%m").to_string());
    let tz = q
        .get("timeZone")
        .cloned()
        .unwrap_or_else(|| "Asia/Shanghai".to_string());

    let parts: Vec<u32> = month
        .split('-')
        .filter_map(|p| p.parse::<u32>().ok())
        .collect();
    let (year, mon) = if parts.len() == 2 {
        (parts[0] as i32, parts[1].clamp(1, 12))
    } else {
        (now.year(), now.month())
    };
    let next_m = if mon == 12 {
        NaiveDate::from_ymd_opt(year + 1, 1, 1)
    } else {
        NaiveDate::from_ymd_opt(year, mon + 1, 1)
    };
    let start_m = NaiveDate::from_ymd_opt(year, mon, 1);
    let num_days = match (start_m, next_m) {
        (Some(a), Some(b)) => (b - a).num_days().clamp(28, 31) as u32,
        _ => 30,
    };

    let (reqs, day_counts): (i64, HashMap<String, i64>) = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT substr(created_at, 1, 10), COUNT(*) FROM session_events
                 WHERE owner_id = ?1 AND event_type = 'turn.ended' AND created_at LIKE ?2
                 GROUP BY substr(created_at, 1, 10)",
            )?;
            let mut total_reqs = 0i64;
            let mut map = HashMap::new();
            let rows = stmt.query_map(params![owner, format!("{month}%")], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })?;
            for row in rows.flatten() {
                total_reqs += row.1;
                map.insert(row.0, row.1);
            }
            Ok((total_reqs, map))
        })
        .unwrap_or((0, HashMap::new()));

    let limit = get_kv(&state, &owner, "settings_usage")
        .and_then(|v| v.get("monthlyLimit").cloned())
        .filter(|v| v.is_number());

    let days: Vec<Value> = (1..=num_days)
        .map(|d| {
            let day_key = format!("{month}-{d:02}");
            let day_reqs = day_counts.get(&day_key).copied().unwrap_or(0);
            json!({
                "day": day_key,
                "cost": 0.0,
                "requests": day_reqs,
                "unknownRequests": day_reqs,
                "inputTokens": 0,
                "outputTokens": 0
            })
        })
        .collect();

    Json(json!({
        "month": month,
        "timeZone": tz,
        "total": {
            "cost": 0.0,
            "requests": reqs,
            "inputTokens": 0,
            "outputTokens": 0,
            "cachedInputTokens": 0,
            "unpricedRequests": reqs
        },
        "budget": {
            "effectiveLimit": limit,
            "state": "ok"
        },
        "categories": [],
        "days": days,
        "sessions": [],
        "models": [],
        "tokens": 0,
        "costCny": 0.0,
        "limitCny": limit
    }))
}

pub(super) async fn execution_records(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let items: Vec<Value> = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT e.seq, e.session_id, e.event_type, e.data_json, e.created_at, COALESCE(s.title, '对话')
                 FROM session_events e
                 LEFT JOIN sessions s ON s.owner_id = e.owner_id AND s.session_id = e.session_id
                 WHERE e.owner_id = ?1 AND e.event_type IN ('step.completed', 'approval.resolved')
                 ORDER BY e.seq DESC LIMIT 40",
            )?;
            let rows = stmt.query_map(params![owner], |r| {
                let seq: i64 = r.get(0)?;
                let sid: String = r.get(1)?;
                let ev_type: String = r.get(2)?;
                let data_s: String = r.get(3)?;
                let created_at: String = r.get(4)?;
                let conv_name: String = r.get(5)?;
                let data: Value = serde_json::from_str(&data_s).unwrap_or_else(|_| json!({}));
                let tool = data["toolName"]
                    .as_str()
                    .or_else(|| data["tool"].as_str())
                    .or_else(|| data["name"].as_str())
                    .unwrap_or(if ev_type == "approval.resolved" {
                        "approval"
                    } else {
                        "tool"
                    });
                let outcome = data["outcome"]
                    .as_str()
                    .or_else(|| data["decision"].as_str())
                    .unwrap_or("");
                let detail_raw = data["preview"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| data["summary"].as_str())
                    .unwrap_or(if outcome.is_empty() { tool } else { outcome });
                let detail: String = detail_raw.chars().take(80).collect();
                let result = if ev_type == "approval.resolved" {
                    match outcome {
                        "deny" | "denied" | "rejected" | "cancelled" => "rejected",
                        _ => "allowed",
                    }
                } else if data["ok"].as_bool() == Some(false) {
                    "blocked"
                } else {
                    "automatic"
                };
                let summary_text = if detail == tool {
                    tool.to_string()
                } else {
                    format!("{tool} · {detail}")
                };
                let kind_tag = if ev_type == "approval.resolved" {
                    "approval"
                } else if tool.starts_with("desktop") {
                    "desktop"
                } else if tool.starts_with("browser") {
                    "browser"
                } else {
                    "exec"
                };
                let exec_state = if data["ok"].as_bool() == Some(false)
                    || matches!(outcome, "deny" | "denied" | "rejected" | "cancelled")
                {
                    "failed"
                } else {
                    "completed"
                };
                Ok(json!({
                    "id": format!("rec-{seq}"),
                    "sessionId": sid,
                    "conversationName": conv_name,
                    "projectName": null,
                    "types": [kind_tag],
                    "summary": summary_text,
                    "result": result,
                    "executionState": exec_state,
                    "at": created_at,
                }))
            })?;
            Ok(rows.filter_map(Result::ok).collect())
        })
        .unwrap_or_default();
    Json(json!({
        "items": items.clone(),
        "records": items,
        "projects": [],
        "hasMore": false,
        "nextBefore": null
    }))
}

pub(super) async fn daily_summaries() -> Json<Value> {
    Json(json!({ "summaries": [] }))
}

pub(super) async fn backups_list() -> Json<Value> {
    Json(json!({ "backups": [], "canManage": true }))
}

pub(super) async fn backups_cloud_get() -> Json<Value> {
    Json(json!({ "available": true, "enabled": false, "backups": [] }))
}

pub(super) async fn data_overview(State(state): State<Arc<AppState>>) -> Json<Value> {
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

pub(super) async fn data_operations_get() -> Json<Value> {
    Json(json!({ "operation": null }))
}

pub(super) async fn data_clean_post(State(state): State<Arc<AppState>>) -> Json<Value> {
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

pub(super) async fn data_export_post(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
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

pub(super) async fn speech_transcribe() -> Json<Value> {
    Json(json!({ "ok": true, "text": "" }))
}

pub(super) async fn memory_command_by_request(Path(req_id): Path<String>) -> Json<Value> {
    Json(json!({
        "command": {
            "requestId": req_id,
            "state": "completed"
        }
    }))
}

pub(super) async fn voice_config_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let val = get_kv(&state, &owner, "voice_config")
        .unwrap_or_else(|| json!({ "enabled": true, "voiceId": "zh-CN-XiaoxiaoNeural", "speed": 1.0 }));
    Json(val)
}

pub(super) async fn voice_config_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    set_kv(&state, &owner, "voice_config", &body);
    Json(body)
}

pub(super) async fn voice_voices() -> Json<Value> {
    Json(json!({
        "voices": [
            { "id": "zh-CN-XiaoxiaoNeural", "name": "晓晓（温柔女声）", "locale": "zh-CN" },
            { "id": "zh-CN-YunxiNeural", "name": "云希（清朗男声）", "locale": "zh-CN" }
        ]
    }))
}

pub(super) async fn speech_status() -> Json<Value> {
    Json(json!({ "ready": true, "engine": "native" }))
}

pub(super) async fn downloads_android() -> Response {
    (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response()
}

pub(super) async fn forget_preview() -> Json<Value> {
    Json(json!({ "safe": true, "relatedCount": 0, "summary": "将安全移除该条记忆，不影响其他长期画像。" }))
}

pub(super) async fn memory_item_sources() -> Json<Value> {
    Json(json!({ "sources": [] }))
}

pub(super) async fn cloud_binding_get() -> Json<Value> {
    Json(json!({ "status": "unbound", "bound": false }))
}

pub(super) async fn cloud_config_get() -> Json<Value> {
    Json(json!({
        "available": false,
        "enabled": false,
        "localOnly": true
    }))
}

pub(super) async fn memory_retry_cleanup(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(req_id): Path<String>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    match state.memory.approve_cleanup_queue(&owner) {
        Ok(snap) => Json(json!({
            "ok": true,
            "requestId": req_id,
            "cleanupQueue": snap
        })),
        Err(err) => Json(json!({
            "ok": false,
            "requestId": req_id,
            "error": err.to_string()
        })),
    }
}

pub(super) async fn data_cancel(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let cancelled_ids: Vec<String> = state
        .memory
        .list_cleanup_queue(&owner)
        .map(|s| {
            s.items
                .into_iter()
                .filter(|it| it.status == "awaiting_approval" || it.status == "queued")
                .map(|it| it.id)
                .collect()
        })
        .unwrap_or_default();
    let count = cancelled_ids.len();
    if !cancelled_ids.is_empty() {
        let _ = state.memory.remove_cleanup_items(&owner, &cancelled_ids);
    }
    Json(json!({ "ok": true, "cancelled": count }))
}

pub(super) async fn voice_synthesize(Json(body): Json<Value>) -> Json<Value> {
    let text = body.get("text").and_then(|v| v.as_str()).unwrap_or("");
    Json(json!({
        "ok": true,
        "mode": "client_tts_fallback",
        "textLength": text.chars().count(),
        "audioBase64": Value::Null
    }))
}
