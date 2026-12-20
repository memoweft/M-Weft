use crate::AppState;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::Json;
use chrono::{Datelike, NaiveDate, Utc};
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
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
    let filter_sid = q
        .get("sessionId")
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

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

    let default_model_id = super::models::load_model_settings(&state, &owner)
        .get("defaultModelProfileId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let services = super::models::load_model_services_raw(&state, &owner);
    let visible_models = super::models::load_visible_models(&state, &owner);

    #[derive(Default, Clone, Copy)]
    struct TokAgg {
        in_tok: i64,
        out_tok: i64,
        cached_tok: i64,
        known: i64,
    }
    impl TokAgg {
        fn add(&mut self, i: i64, o: i64, c: i64, has: bool) {
            self.in_tok += i;
            self.out_tok += o;
            self.cached_tok += c;
            if has {
                self.known += 1;
            }
        }
    }

    let (reqs, day_counts, sess_meta, model_counts, total_tok, day_tok, sess_tok, model_tok): (
        i64,
        HashMap<String, i64>,
        Vec<(String, String, String, i64)>,
        HashMap<String, i64>,
        TokAgg,
        HashMap<String, TokAgg>,
        HashMap<String, TokAgg>,
        HashMap<String, TokAgg>,
    ) = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT substr(created_at, 1, 10), COUNT(*) FROM session_events
                 WHERE owner_id = ?1 AND event_type = 'turn.ended' AND created_at LIKE ?2
                   AND (?3 = '' OR session_id = ?3)
                 GROUP BY substr(created_at, 1, 10)",
            )?;
            let mut total_reqs = 0i64;
            let mut map = HashMap::new();
            let rows = stmt.query_map(params![owner, format!("{month}%"), filter_sid], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })?;
            for row in rows.flatten() {
                total_reqs += row.1;
                map.insert(row.0, row.1);
            }

            let mut s_stmt = conn.prepare(
                "SELECT e.session_id, COALESCE(NULLIF(s.title, ''), '未命名对话'),
                        COALESCE(NULLIF(s.model_profile_id, ''), ?3), COUNT(*)
                 FROM session_events e
                 LEFT JOIN sessions s ON s.owner_id = e.owner_id AND s.session_id = e.session_id
                 WHERE e.owner_id = ?1 AND e.event_type = 'turn.ended' AND e.created_at LIKE ?2
                   AND (?4 = '' OR e.session_id = ?4)
                 GROUP BY e.session_id
                 ORDER BY COUNT(*) DESC LIMIT 20",
            )?;
            let mut sess_list = Vec::new();
            let mut mod_map: HashMap<String, i64> = HashMap::new();
            let s_rows = s_stmt.query_map(
                params![owner, format!("{month}%"), default_model_id, filter_sid],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                    ))
                },
            )?;
            for (sid, title, m_id, cnt) in s_rows.flatten() {
                *mod_map.entry(m_id.clone()).or_insert(0) += cnt;
                sess_list.push((sid, title, m_id, cnt));
            }

            let mut t_stmt = conn.prepare(
                "SELECT e.session_id, substr(e.created_at, 1, 10),
                        COALESCE(NULLIF(s.model_profile_id, ''), ?3), e.data_json
                 FROM session_events e
                 LEFT JOIN sessions s ON s.owner_id = e.owner_id AND s.session_id = e.session_id
                 WHERE e.owner_id = ?1 AND e.event_type = 'assistant.message' AND e.created_at LIKE ?2
                   AND (?4 = '' OR e.session_id = ?4)",
            )?;
            let mut tot = TokAgg::default();
            let mut d_tok: HashMap<String, TokAgg> = HashMap::new();
            let mut s_tok: HashMap<String, TokAgg> = HashMap::new();
            let mut m_tok: HashMap<String, TokAgg> = HashMap::new();
            let t_rows = t_stmt.query_map(
                params![owner, format!("{month}%"), default_model_id, filter_sid],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                },
            )?;
            for (sid, day, mid, raw) in t_rows.flatten() {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    let pt = v.get("promptTokens").and_then(Value::as_i64).unwrap_or(0);
                    let ct = v.get("completionTokens").and_then(Value::as_i64).unwrap_or(0);
                    let cached = v.get("cachedTokens").and_then(Value::as_i64).unwrap_or(0);
                    let ut = v.get("usageTokens").and_then(Value::as_i64).unwrap_or(0);
                    let has = pt > 0 || ct > 0 || ut > 0;
                    let eff_in = if pt > 0 { pt } else { ut.saturating_sub(ct) };
                    tot.add(eff_in, ct, cached, has);
                    d_tok.entry(day).or_default().add(eff_in, ct, cached, has);
                    s_tok.entry(sid).or_default().add(eff_in, ct, cached, has);
                    m_tok.entry(mid).or_default().add(eff_in, ct, cached, has);
                }
            }
            Ok((total_reqs, map, sess_list, mod_map, tot, d_tok, s_tok, m_tok))
        })
        .unwrap_or_else(|_| {
            (
                0,
                HashMap::new(),
                Vec::new(),
                HashMap::new(),
                TokAgg::default(),
                HashMap::new(),
                HashMap::new(),
                HashMap::new(),
            )
        });

    let mut total_cached = total_tok.cached_tok;
    let mut model_extra_cached: HashMap<String, i64> = HashMap::new();
    let session_rows: Vec<Value> = sess_meta
        .into_iter()
        .map(|(sid, title, m_id, cnt)| {
            let mut st = sess_tok.get(&sid).copied().unwrap_or_default();
            if st.cached_tok == 0 && st.in_tok > 0 {
                if let Some(tel) = get_kv(&state, &owner, &format!("session_telemetry:{sid}")) {
                    let kv_c = tel.get("cacheReadTokens").and_then(Value::as_i64).unwrap_or(0);
                    if kv_c > 0 {
                        let clamped = kv_c.min(st.in_tok);
                        st.cached_tok = clamped;
                        total_cached += clamped;
                        *model_extra_cached.entry(m_id.clone()).or_insert(0) += clamped;
                    }
                }
            }
            let unk = (cnt - st.known).max(0);
            json!({
                "sessionId": sid,
                "name": title,
                "local": false,
                "cost": 0.0,
                "requests": cnt,
                "unknownRequests": unk,
                "inputTokens": st.in_tok,
                "cachedInputTokens": st.cached_tok,
                "outputTokens": st.out_tok,
            })
        })
        .collect();

    let mut model_rows: Vec<Value> = model_counts
        .into_iter()
        .map(|(m_id, cnt)| {
            let found = visible_models.iter().find(|m| m["id"].as_str() == Some(m_id.as_str()));
            let svc_id = found.and_then(|m| m["serviceId"].as_str()).unwrap_or("");
            let base_url = services
                .iter()
                .find(|s| s["serviceId"].as_str() == Some(svc_id))
                .and_then(|s| s["baseUrl"].as_str())
                .unwrap_or("");
            let is_local = base_url.contains("127.0.0.1") || base_url.contains("localhost") || svc_id == "local";
            let label = found
                .and_then(|m| m["name"].as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(if m_id.is_empty() { "当前默认模型" } else { m_id.as_str() });
            let mt = model_tok.get(&m_id).copied().unwrap_or_default();
            let extra_c = model_extra_cached.get(&m_id).copied().unwrap_or(0);
            let unk = (cnt - mt.known).max(0);
            json!({
                "id": m_id,
                "profileId": m_id,
                "name": label,
                "local": is_local,
                "cost": 0.0,
                "requests": cnt,
                "unknownRequests": unk,
                "inputTokens": mt.in_tok,
                "cachedInputTokens": (mt.cached_tok + extra_c).min(mt.in_tok),
                "outputTokens": mt.out_tok,
            })
        })
        .collect();
    model_rows.sort_by(|a, b| {
        b["requests"]
            .as_i64()
            .unwrap_or(0)
            .cmp(&a["requests"].as_i64().unwrap_or(0))
    });

    let limit = get_kv(&state, &owner, "settings_usage")
        .and_then(|v| v.get("monthlyLimit").cloned())
        .filter(|v| v.is_number());

    let days: Vec<Value> = (1..=num_days)
        .map(|d| {
            let day_key = format!("{month}-{d:02}");
            let day_reqs = day_counts.get(&day_key).copied().unwrap_or(0);
            let dt = day_tok.get(&day_key).copied().unwrap_or_default();
            json!({
                "day": day_key,
                "cost": 0.0,
                "requests": day_reqs,
                "unknownRequests": (day_reqs - dt.known).max(0),
                "inputTokens": dt.in_tok,
                "cachedInputTokens": dt.cached_tok,
                "outputTokens": dt.out_tok
            })
        })
        .collect();

    let total_unknown = (reqs - total_tok.known).max(0);
    Json(json!({
        "month": month,
        "timeZone": tz,
        "total": {
            "cost": 0.0,
            "requests": reqs,
            "inputTokens": total_tok.in_tok,
            "outputTokens": total_tok.out_tok,
            "cachedInputTokens": total_cached.min(total_tok.in_tok),
            "unknownRequests": total_unknown,
            "unpricedRequests": reqs
        },
        "budget": {
            "effectiveLimit": limit,
            "state": "ok"
        },
        "categories": [],
        "days": days,
        "sessions": session_rows,
        "models": model_rows,
        "tokens": total_tok.in_tok + total_tok.out_tok,
        "costCny": 0.0,
        "limitCny": limit
    }))
}

pub(super) fn load_session_telemetry(state: &AppState, owner: &str, session_id: &str) -> Value {
    get_kv(state, owner, &format!("session_telemetry:{session_id}")).unwrap_or_else(|| {
        json!({
            "turns": 0,
            "steps": 0,
            "totalTokens": 0,
            "promptTokens": 0,
            "completionTokens": 0,
            "cacheReadTokens": 0,
            "reasoningTokens": 0,
            "tokensPerSecond": null,
            "promptTokPerSec": null,
            "ttftMs": null,
            "decodeMs": null,
            "lastTurnMs": null,
            "draftAcceptRate": null,
            "cacheHitRate": null,
            "modelName": null,
            "modelIsLocal": null,
            "contextUsage": { "usedTokens": 0, "contextWindow": 262144 }
        })
    })
}

pub(super) fn record_session_telemetry(
    state: &AppState,
    owner: &str,
    session_id: &str,
    steps_added: usize,
    usage: &weft_agent::TurnUsage,
    endpoint: Option<&weft_agent::ModelEndpoint>,
) {
    let mut cur = load_session_telemetry(state, owner, session_id);
    let turns = cur["turns"].as_u64().unwrap_or(0) + 1;
    let steps = cur["steps"].as_u64().unwrap_or(0) + (steps_added.max(1) as u64);
    let total_tokens = cur["totalTokens"].as_u64().unwrap_or(0) + usage.total_tokens;
    let prompt_tokens = cur["promptTokens"].as_u64().unwrap_or(0) + usage.prompt_tokens;
    let completion_tokens = cur["completionTokens"].as_u64().unwrap_or(0) + usage.completion_tokens;
    let cache_read_tokens = cur["cacheReadTokens"].as_u64().unwrap_or(0) + usage.cached_tokens;
    let reasoning_tokens = cur["reasoningTokens"].as_u64().unwrap_or(0) + usage.reasoning_tokens;
    let tps = usage
        .decode_tok_s
        .filter(|v| *v > 0.0)
        .map(|v| v.round().max(1.0) as u64)
        .or_else(|| {
            if usage.decode_ms >= 25 && usage.completion_tokens > 0 {
                Some(((usage.completion_tokens as f64) * 1000.0 / (usage.decode_ms as f64)).round().max(1.0) as u64)
            } else if usage.elapsed_ms > 50 && usage.completion_tokens > 0 {
                Some(((usage.completion_tokens as f64) * 1000.0 / (usage.elapsed_ms as f64)).round().max(1.0) as u64)
            } else {
                cur["tokensPerSecond"].as_u64()
            }
        });
    let prompt_tps = usage
        .prompt_tok_s
        .filter(|v| *v > 0.0)
        .map(|v| v.round().max(1.0) as u64)
        .or_else(|| cur["promptTokPerSec"].as_u64());
    let draft_rate = if usage.draft_total > 0 {
        Some(((usage.draft_accepted as f64 / usage.draft_total as f64) * 100.0).round() as u64)
    } else {
        cur["draftAcceptRate"].as_u64()
    };
    let cache_rate = if prompt_tokens > 0 && cache_read_tokens > 0 {
        Some(((cache_read_tokens as f64 / prompt_tokens as f64) * 100.0).round() as u64)
    } else {
        None
    };
    let used_tokens = if usage.last_prompt_tokens > 0 {
        usage.last_prompt_tokens + usage.completion_tokens
    } else {
        usage.total_tokens
    };
    let model_name = endpoint
        .map(|ep| ep.model.clone())
        .or_else(|| cur["modelName"].as_str().map(str::to_string));
    let model_is_local = endpoint
        .map(|ep| {
            ep.base_url.contains("127.0.0.1")
                || ep.base_url.contains("localhost")
                || ep.base_url.contains("[::1]")
        })
        .or_else(|| cur["modelIsLocal"].as_bool());
    let default_ctx = match model_name.as_deref() {
        Some(m) if m.to_lowercase().contains("qwen4") || m.to_lowercase().contains("qwen3") => 262_144,
        _ => 131_072,
    };
    let context_window = cur
        .pointer("/contextUsage/contextWindow")
        .and_then(Value::as_u64)
        .filter(|w| *w >= default_ctx)
        .unwrap_or(default_ctx);
    cur = json!({
        "turns": turns,
        "steps": steps,
        "totalTokens": total_tokens,
        "promptTokens": prompt_tokens,
        "completionTokens": completion_tokens,
        "cacheReadTokens": cache_read_tokens,
        "reasoningTokens": reasoning_tokens,
        "lastPromptTokens": usage.last_prompt_tokens,
        "lastCompletionTokens": usage.completion_tokens,
        "tokensPerSecond": tps,
        "promptTokPerSec": prompt_tps,
        "ttftMs": if usage.ttft_ms > 0 { json!(usage.ttft_ms) } else { cur["ttftMs"].clone() },
        "decodeMs": if usage.decode_ms > 0 { json!(usage.decode_ms) } else { cur["decodeMs"].clone() },
        "lastTurnMs": if usage.elapsed_ms > 0 { json!(usage.elapsed_ms) } else { cur["lastTurnMs"].clone() },
        "draftTotal": usage.draft_total,
        "draftAccepted": usage.draft_accepted,
        "draftAcceptRate": draft_rate,
        "cacheHitRate": cache_rate,
        "modelName": model_name,
        "modelIsLocal": model_is_local,
        "contextUsage": {
            "usedTokens": used_tokens,
            "contextWindow": context_window,
        }
    });
    set_kv(state, owner, &format!("session_telemetry:{session_id}"), &cur);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{start_host, HostConfig};
    use weft_agent::{ModelEndpoint, TurnUsage};

    #[tokio::test]
    async fn record_session_telemetry_preserves_true_decode_speed_and_strata_metrics() {
        let dir = std::env::temp_dir().join(format!(
            "mweft-telemetry-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let host = start_host(HostConfig {
            bind_addr: "127.0.0.1:0".into(),
            data_dir: dir.clone(),
            ..Default::default()
        })
        .await
        .expect("start host");
        let owner = host.state.default_owner_id.clone();
        let ep = ModelEndpoint {
            protocol: "openai".into(),
            base_url: "http://127.0.0.1:8080/v1".into(),
            api_key: String::new(),
            model: "qwen4-35b-a3b-uncensored".into(),
            deep_thinking: true,
            thinking_effort: "high".into(),
        };
        let usage = TurnUsage {
            prompt_tokens: 12_000,
            completion_tokens: 480,
            total_tokens: 12_480,
            cached_tokens: 9_600,
            reasoning_tokens: 180,
            last_prompt_tokens: 12_000,
            elapsed_ms: 8_000, // wall time would falsely give 60 tok/s
            ttft_ms: 5_100,
            decode_ms: 2_860,
            prompt_tok_s: Some(470.5),
            decode_tok_s: Some(167.8),
            draft_total: 40,
            draft_accepted: 18,
        };
        record_session_telemetry(&host.state, &owner, "sess-test-t1", 2, &usage, Some(&ep));
        let loaded = load_session_telemetry(&host.state, &owner, "sess-test-t1");
        assert_eq!(loaded["tokensPerSecond"], json!(168));
        assert_eq!(loaded["promptTokPerSec"], json!(471));
        assert_eq!(loaded["ttftMs"], json!(5100));
        assert_eq!(loaded["reasoningTokens"], json!(180));
        assert_eq!(loaded["draftAcceptRate"], json!(45));
        assert_eq!(loaded["cacheHitRate"], json!(80));
        assert_eq!(loaded["modelIsLocal"], json!(true));
        assert_eq!(loaded["contextUsage"]["contextWindow"], json!(262144));
        host.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
