use crate::AppState;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::FixedOffset;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;
use super::helpers::*;
use super::chats_helpers::*;

pub(super) fn build_resources_from_events(events: &[Value]) -> (Vec<Value>, Vec<Value>) {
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

pub(super) async fn session_resources_list(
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

pub(super) async fn chat_resources_list(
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

pub(super) async fn session_groups_list() -> Json<Value> {
    Json(json!({ "groups": [] }))
}

pub(super) async fn session_event_detail(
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
            let args_val = ev.pointer("/data/arguments").cloned().unwrap_or(Value::Null);
            let out = ev["data"]["output"]
                .as_str()
                .or_else(|| ev["data"]["preview"].as_str())
                .unwrap_or("")
                .to_string();
            let command = args_val
                .get("command")
                .or_else(|| args_val.get("cmd"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let text = if args_val.is_object() {
                json!({ "arguments": args_val, "output": out }).to_string()
            } else {
                ev["data"]["text"]
                    .as_str()
                    .or_else(|| ev["data"]["output"].as_str())
                    .or_else(|| ev["data"]["argsSummary"].as_str())
                    .unwrap_or("")
                    .to_string()
            };
            Json(json!({
                "event": ev,
                "text": text,
                "output": out,
                "command": command,
                "truncated": false,
                "hasMoreOutput": false,
            }))
            .into_response()
        }
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response(),
    }
}

pub(super) async fn session_event_file(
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

pub(super) async fn session_event_image(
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
            .or_else(|| e.pointer("/data/arguments/path").and_then(Value::as_str))
            .or_else(|| e.pointer("/data/arguments/file_path").and_then(Value::as_str))
            .map(str::to_string)
    });
    let Some(p) = img_path else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "IMAGE_NOT_FOUND" } }))).into_response();
    };
    let Ok(bytes) = std::fs::read(&p) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "IMAGE_UNREADABLE" } }))).into_response();
    };
    let mime = super::local_files::image_mime_for_path(std::path::Path::new(&p))
        .unwrap_or("image/jpeg");
    (
        [
            (header::CONTENT_TYPE, mime.to_string()),
            (header::CACHE_CONTROL, "private, max-age=300".to_string()),
        ],
        bytes,
    )
        .into_response()
}

pub(super) async fn chat_events(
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
    let sid_for_tel = events
        .last()
        .and_then(|e| e["sessionId"].as_str())
        .map(str::to_string)
        .unwrap_or_else(|| id.replace("chat-", "sess-"));
    let telemetry = load_session_telemetry(&state, &owner, &sid_for_tel);
    let next_cursor = events
        .last()
        .and_then(|e| e["seq"].as_i64())
        .unwrap_or(after_seq.max(0));
    Json(json!({
        "items": events,
        "events": events,
        "liveEvents": live_events,
        "liveRevision": live_rev,
        "telemetry": telemetry,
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

pub(super) async fn chat_changes(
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

    let sid_for_tel = upserts
        .last()
        .and_then(|e| e["sessionId"].as_str())
        .map(str::to_string)
        .unwrap_or_else(|| id.replace("chat-", "sess-"));
    let telemetry = load_session_telemetry(&state, &owner, &sid_for_tel);

    Json(json!({
        "upserts": upserts,
        "events": upserts,
        "removals": [],
        "liveEvents": live_events,
        "liveRevision": live_rev,
        "telemetry": telemetry,
        "nextCursor": next_cursor.to_string(),
        "cursor": next_cursor.to_string(),
        "contentRevision": 1,
        "hasMore": false,
        "waitOutcome": if changed { "changed" } else { "timeout" },
    }))
}

fn local_day_shanghai(iso: &str) -> String {
    let tz = FixedOffset::east_opt(8 * 3600).unwrap();
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(iso) {
        dt.with_timezone(&tz).format("%Y-%m-%d").to_string()
    } else {
        iso.chars().take(10).collect()
    }
}

pub(super) async fn chat_dates(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let events = read_events_for_key(&state, &owner, true, &id, -1, 500);
    if let Some(target_date) = q.get("date").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let hit = events
            .iter()
            .find(|ev| local_day_shanghai(ev["at"].as_str().unwrap_or("")) == target_date);
        return Json(json!({
            "date": target_date,
            "eventId": hit.and_then(|e| e["eventId"].as_str()),
            "indexState": "ready",
            "contentRevision": 1,
            "timeZone": "Asia/Shanghai",
        }));
    }
    let from = q.get("from").map(String::as_str).unwrap_or("");
    let to = q.get("to").map(String::as_str).unwrap_or("9999-12-31");
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for ev in &events {
        let et = ev["type"].as_str().unwrap_or("");
        if !matches!(et, "user.message" | "assistant.message") {
            continue;
        }
        let day = local_day_shanghai(ev["at"].as_str().unwrap_or(""));
        if day.as_str() >= from && day.as_str() <= to {
            *counts.entry(day).or_insert(0) += 1;
        }
    }
    let dates: Vec<Value> = counts
        .into_iter()
        .map(|(date, count)| json!({ "date": date, "count": count }))
        .collect();
    Json(json!({
        "dates": dates,
        "days": dates,
        "contentRevision": 1,
        "indexState": "ready",
        "timeZone": "Asia/Shanghai",
    }))
}

pub(super) async fn chat_search(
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

