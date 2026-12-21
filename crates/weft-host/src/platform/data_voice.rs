use crate::AppState;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;
use super::chats_helpers::find_active_model_endpoint;
use super::edge_tts;
use super::helpers::*;
use super::speech_stt;
use base64::Engine;
use std::time::Duration;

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

pub(super) async fn speech_transcribe(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let raw_b64 = body
        .get("audioBase64")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let language = body.get("language").and_then(|v| v.as_str());
    let partial = body.get("partial").and_then(|v| v.as_bool()).unwrap_or(false);
    let llm_polish = body.get("llmPolish").and_then(|v| v.as_bool()).unwrap_or(!partial);
    let session_id = body.get("sessionId").and_then(|v| v.as_str());

    let wav_bytes = match speech_stt::decode_audio_base64(raw_b64) {
        Ok(b) => b,
        Err(_) => return Json(json!({ "ok": true, "text": "", "engine": "empty" })),
    };

    // 1. Custom OpenAI-compatible STT API if enabled by user
    let mut raw_text = String::new();
    let mut engine = "windows_speech".to_string();
    let cfg = get_kv(&state, &owner, "voice_config").unwrap_or_else(|| json!({}));
    let stt_enabled = cfg.get("sttEnabled").and_then(|v| v.as_bool()).unwrap_or(false);
    let base_url = cfg.get("baseUrl").and_then(|v| v.as_str()).unwrap_or("").trim();
    let mut used_custom = false;
    if stt_enabled && !base_url.is_empty() {
        let api_key = cfg.get("apiKey").and_then(|v| v.as_str()).unwrap_or("");
        let model = cfg
            .get("sttModel")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("whisper-1");
        if let Ok(text) =
            speech_stt::transcribe_via_custom_api(base_url, api_key, model, &wav_bytes, language)
                .await
        {
            raw_text = text;
            engine = "custom_api".to_string();
            used_custom = true;
        }
    }

    // 2. Built-in offline Windows Speech Recognition (zh-CN)
    if !used_custom {
        match speech_stt::transcribe_windows_offline_wav(wav_bytes).await {
            Ok(text) => raw_text = text,
            Err(err) => {
                tracing::warn!("Windows offline STT failed: {err}");
                return Json(json!({ "ok": true, "text": "", "engine": "windows_speech_error" }));
            }
        }
    }

    // 3. Fast local LLM homophone & slurred-speech polish on final transcripts
    if !partial && llm_polish && !raw_text.trim().is_empty() {
        if let Some(endpoint) = find_active_model_endpoint(&state, &owner, None) {
            let ctx = speech_stt::load_recent_speech_context(&state, &owner, session_id);
            if let Ok(polished) =
                speech_stt::polish_transcript_with_llm(&endpoint, &raw_text, &ctx).await
            {
                return Json(json!({
                    "ok": true,
                    "text": polished,
                    "rawText": raw_text,
                    "polished": true,
                    "engine": format!("{engine}+llm")
                }));
            }
        }
    }

    Json(json!({
        "ok": true,
        "text": raw_text,
        "partial": partial,
        "engine": engine
    }))
}

pub(super) async fn memory_command_by_request(State(state): State<Arc<AppState>>, headers: HeaderMap, Path(req_id): Path<String>) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(json!({ "ownerId": owner, "worldRevision": 1, "command": { "requestId": req_id, "state": "completed" } }))
}

fn sanitize_voice_config(raw: &Value) -> Value {
    let api_key = raw.get("apiKey").and_then(|v| v.as_str()).unwrap_or("").trim();
    let has_key = !api_key.is_empty();
    let hint = if api_key.len() >= 8 {
        format!("{}…{}", &api_key[..3], &api_key[api_key.len() - 4..])
    } else if has_key {
        "••••".to_string()
    } else {
        String::new()
    };
    json!({
        "enabled": raw.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
        "voiceId": raw.get("voiceId").and_then(|v| v.as_str()).unwrap_or("xiaoxiao-natural"),
        "speed": raw.get("speed").and_then(|v| v.as_f64()).unwrap_or(1.0),
        "baseUrl": raw.get("baseUrl").and_then(|v| v.as_str()).unwrap_or(""),
        "reuseServiceId": raw.get("reuseServiceId").and_then(|v| v.as_str()).unwrap_or(""),
        "hasApiKey": has_key,
        "apiKeyHint": hint,
        "sttEnabled": raw.get("sttEnabled").and_then(|v| v.as_bool()).unwrap_or(false),
        "sttModel": raw.get("sttModel").and_then(|v| v.as_str()).unwrap_or(""),
        "ttsEnabled": raw.get("ttsEnabled").and_then(|v| v.as_bool()).unwrap_or(false),
        "ttsModel": raw.get("ttsModel").and_then(|v| v.as_str()).unwrap_or(""),
        "ttsVoice": raw.get("ttsVoice").and_then(|v| v.as_str()).unwrap_or(""),
    })
}

pub(super) async fn voice_config_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let raw = get_kv(&state, &owner, "voice_config").unwrap_or_else(|| json!({}));
    Json(sanitize_voice_config(&raw))
}

pub(super) async fn voice_config_patch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let mut merged = get_kv(&state, &owner, "voice_config").unwrap_or_else(|| json!({}));
    if let (Some(dst), Some(src)) = (merged.as_object_mut(), body.as_object()) {
        for (k, v) in src {
            if k == "apiKey" && v.as_str().map(|s| s.trim().is_empty()).unwrap_or(true) {
                continue;
            }
            dst.insert(k.clone(), v.clone());
        }
    }
    set_kv(&state, &owner, "voice_config", &merged);
    Json(sanitize_voice_config(&merged))
}

pub(super) async fn voice_voices() -> Json<Value> {
    Json(json!({
        "voices": [
            {
                "id": "xiaoxiao-natural",
                "shortName": edge_tts::BUILTIN_NEURAL_VOICE,
                "name": "晓晓 · 自然女声",
                "locale": "zh-CN"
            }
        ]
    }))
}

pub(super) async fn voice_discover(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let saved = get_kv(&state, &owner, "voice_config").unwrap_or_else(|| json!({}));
    let base_url = body.get("baseUrl").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty())
        .or_else(|| saved.get("baseUrl").and_then(|v| v.as_str()))
        .unwrap_or("")
        .trim_end_matches('/')
        .to_string();
    let api_key = body.get("apiKey").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty())
        .or_else(|| saved.get("apiKey").and_then(|v| v.as_str()))
        .unwrap_or("")
        .trim()
        .to_string();
    if base_url.is_empty() {
        return Json(json!({ "baseUrl": "", "allModels": [], "sttModels": [], "ttsModels": [], "voices": [] }));
    }
    let client = reqwest::Client::builder().timeout(Duration::from_secs(10)).build().ok();
    let mut all_models = Vec::new();
    if let Some(cli) = client {
        let mut req = cli.get(format!("{base_url}/models"));
        if !api_key.is_empty() { req = req.bearer_auth(&api_key); }
        if let Ok(resp) = req.send().await {
            if let Ok(val) = resp.json::<Value>().await {
                if let Some(arr) = val.get("data").and_then(|v| v.as_array()) {
                    for item in arr {
                        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                            all_models.push(id.to_string());
                        }
                    }
                }
            }
        }
    }
    let stt_models: Vec<String> = all_models.iter().filter(|m| {
        let l = m.to_lowercase();
        l.contains("whisper") || l.contains("stt") || l.contains("asr") || l.contains("sensevoice") || l.contains("transcri")
    }).cloned().collect();
    let tts_models: Vec<String> = all_models.iter().filter(|m| {
        let l = m.to_lowercase();
        l.contains("tts") || l.contains("speech") || l.contains("cosyvoice") || l.contains("kokoro") || l.contains("fish")
    }).cloned().collect();
    Json(json!({
        "baseUrl": base_url,
        "allModels": all_models,
        "sttModels": stt_models,
        "ttsModels": tts_models,
        "voices": []
    }))
}

pub(super) async fn speech_status() -> Json<Value> {
    Json(json!({
        "available": true,
        "ready": true,
        "phase": "ready",
        "engine": "windows_speech",
        "maxDurationSeconds": 120
    }))
}

pub(super) async fn downloads_android() -> Response {
    (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "NOT_FOUND" } }))).into_response()
}

pub(super) async fn forget_preview(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(json!({
        "ownerId": owner, "worldRevision": 1, "safe": true, "relatedCount": 0,
        "itemCount": 1, "evidenceCount": 0, "items": [],
        "summary": "将安全移除该条记忆，不影响其他长期画像。"
    }))
}

pub(super) async fn memory_item_sources(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    Json(json!({ "ownerId": owner, "worldRevision": 1, "sources": [] }))
}

pub(super) async fn memory_retry_cleanup(State(state): State<Arc<AppState>>, headers: HeaderMap, Path(req_id): Path<String>) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    match state.memory.approve_cleanup_queue(&owner) {
        Ok(snap) => Json(json!({ "ownerId": owner, "worldRevision": 1, "ok": true, "requestId": req_id, "cleanupQueue": snap })),
        Err(err) => Json(json!({ "ownerId": owner, "worldRevision": 1, "ok": false, "requestId": req_id, "error": err.to_string() })),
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

pub(super) async fn voice_synthesize(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let owner = owner_id_of(&state, &headers);
    let text = body.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
    if text.is_empty() {
        return Json(json!({ "ok": false, "mode": "empty", "audioBase64": Value::Null }));
    }
    let speed = body.get("speed").and_then(|v| v.as_f64()).unwrap_or(1.0).clamp(0.6, 1.6);
    let use_builtin = body.get("useBuiltin").and_then(|v| v.as_bool()).unwrap_or(false);

    // 1. Custom OpenAI-compatible TTS API if enabled by user
    if !use_builtin {
        let cfg = get_kv(&state, &owner, "voice_config").unwrap_or_else(|| json!({}));
        let tts_enabled = cfg.get("ttsEnabled").and_then(|v| v.as_bool()).unwrap_or(false);
        let base_url = cfg.get("baseUrl").and_then(|v| v.as_str()).unwrap_or("").trim().trim_end_matches('/');
        if tts_enabled && !base_url.is_empty() {
            let api_key = cfg.get("apiKey").and_then(|v| v.as_str()).unwrap_or("").trim();
            let model = cfg.get("ttsModel").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()).unwrap_or("tts-1");
            let voice = body.get("voiceId").and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty() && *s != "xiaoxiao-natural")
                .or_else(|| cfg.get("ttsVoice").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()))
                .unwrap_or("alloy");
            if let Ok(cli) = reqwest::Client::builder().timeout(Duration::from_secs(18)).build() {
                let mut req = cli.post(format!("{base_url}/audio/speech")).json(&json!({
                    "model": model,
                    "input": edge_tts::clean_text_for_speech(text),
                    "voice": voice,
                    "speed": speed,
                    "response_format": "mp3"
                }));
                if !api_key.is_empty() { req = req.bearer_auth(api_key); }
                if let Ok(resp) = req.send().await {
                    if resp.status().is_success() {
                        if let Ok(bytes) = resp.bytes().await {
                            if !bytes.is_empty() {
                                return Json(json!({
                                    "ok": true,
                                    "mode": "custom_api",
                                    "voice": voice,
                                    "contentType": "audio/mpeg",
                                    "textLength": text.chars().count(),
                                    "audioBase64": base64::engine::general_purpose::STANDARD.encode(&bytes)
                                }));
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Built-in natural neural voice (Microsoft Edge zh-CN-XiaoxiaoNeural)
    match edge_tts::synthesize_xiaoxiao_mp3(text, speed).await {
        Ok(mp3_bytes) => Json(json!({
            "ok": true,
            "mode": "edge_neural",
            "voice": edge_tts::BUILTIN_NEURAL_VOICE,
            "contentType": "audio/mpeg",
            "textLength": text.chars().count(),
            "audioBase64": base64::engine::general_purpose::STANDARD.encode(&mp3_bytes)
        })),
        Err(err) => {
            tracing::warn!("Edge neural TTS unavailable, falling back to browser TTS: {err}");
            Json(json!({
                "ok": true,
                "mode": "client_tts_fallback",
                "textLength": text.chars().count(),
                "audioBase64": Value::Null
            }))
        }
    }
}
