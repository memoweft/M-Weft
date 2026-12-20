use crate::llm_helpers::drain_inline_think_or_text;
use crate::{AgentError, AgentEvent, ChatMessage, ModelEndpoint};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use tokio::sync::{broadcast, watch};

pub use crate::llm_helpers::generate_short_title;

#[derive(Debug, Clone)]
pub struct ToolCallRequest {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Default)]
pub struct StepCompletion {
    pub text: String,
    pub reasoning: String,
    pub tool_calls: Vec<ToolCallRequest>,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    pub cached_tokens: u64,
    pub reasoning_tokens: u64,
    pub elapsed_ms: u64,
    pub ttft_ms: u64,
    pub decode_ms: u64,
    pub prompt_tok_s: Option<f64>,
    pub decode_tok_s: Option<f64>,
    pub draft_total: u64,
    pub draft_accepted: u64,
}

pub(crate) fn build_http_client(base_url: &str, connect_secs: u64, total_secs: Option<u64>) -> Result<reqwest::Client, AgentError> {
    let is_loopback = base_url.starts_with("http://127.0.0.1")
        || base_url.starts_with("http://localhost")
        || base_url.starts_with("http://[::1]");
    let mut builder = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(connect_secs));
    if let Some(secs) = total_secs {
        builder = builder.timeout(std::time::Duration::from_secs(secs));
    }
    if is_loopback {
        builder = builder.no_proxy();
    }
    builder.build().map_err(|e| AgentError::Llm(e.to_string()))
}

fn format_transport_error(url: &str, err: &reqwest::Error) -> String {
    if err.is_timeout() {
        format!("模型接口超时（{url} 未响应，请检查模型服务是否正常运行）")
    } else if err.is_connect() {
        format!("无法连接模型服务（{url} 连接被拒绝或未启动）")
    } else {
        format!("模型请求传输失败（{url}）：{err}")
    }
}

pub(crate) fn resolve_completions_url(endpoint: &ModelEndpoint) -> String {
    let base = endpoint.base_url.trim_end_matches('/');
    if endpoint.protocol.eq_ignore_ascii_case("anthropic") {
        format!("{base}/messages")
    } else if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    }
}

pub async fn stream_completion(
    endpoint: &ModelEndpoint,
    messages: &[ChatMessage],
    tools: &Value,
    run_id: &str,
    events_tx: &broadcast::Sender<AgentEvent>,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<StepCompletion, AgentError> {
    let client = build_http_client(&endpoint.base_url, 10, None)?;
    let url = resolve_completions_url(endpoint);

    let msg_json: Vec<Value> = messages
        .iter()
        .map(|m| {
            let content_val = if let Some(imgs) = &m.images {
                if !imgs.is_empty() {
                    let mut parts = Vec::with_capacity(1 + imgs.len());
                    if !m.content.is_empty() {
                        parts.push(json!({ "type": "text", "text": m.content }));
                    }
                    for img_url in imgs {
                        parts.push(json!({
                            "type": "image_url",
                            "image_url": { "url": img_url }
                        }));
                    }
                    Value::Array(parts)
                } else {
                    json!(m.content)
                }
            } else if m.role == "assistant" && m.tool_calls.is_some() && m.content.is_empty() {
                Value::Null
            } else {
                json!(m.content)
            };

            let mut obj = json!({
                "role": m.role,
                "content": content_val,
            });
            if let Some(tcs) = &m.tool_calls {
                obj["tool_calls"] = json!(tcs);
            }
            if let Some(tcid) = &m.tool_call_id {
                obj["tool_call_id"] = json!(tcid);
            }
            if let Some(name) = &m.name {
                obj["name"] = json!(name);
            }
            obj
        })
        .collect();

    let t_req = std::time::Instant::now();
    let input_chars_est: u64 = messages
        .iter()
        .map(|m| m.content.chars().count() as u64 + 12)
        .sum::<u64>()
        + tools.to_string().chars().count() as u64 / 2;

    let mut body = json!({
        "model": endpoint.model,
        "messages": msg_json,
        "stream": true,
        "stream_options": { "include_usage": true },
        "chat_template_kwargs": {
            "enable_thinking": endpoint.deep_thinking,
        }
    });
    if tools.as_array().map(|a| !a.is_empty()).unwrap_or(false) {
        body["tools"] = tools.clone();
    }
    if endpoint.deep_thinking && !endpoint.thinking_effort.is_empty() && endpoint.thinking_effort != "off" {
        let normalized_effort = match endpoint.thinking_effort.as_str() {
            "low" => "low",
            "medium" => "medium",
            "high" => "high",
            "xhigh" => "xhigh",
            _ => "high",
        };
        body["reasoning_effort"] = json!(normalized_effort);
    }

    let mut req = client.post(&url).json(&body);
    if !endpoint.api_key.is_empty() {
        if endpoint.protocol.eq_ignore_ascii_case("anthropic") {
            req = req
                .header("x-api-key", &endpoint.api_key)
                .header("anthropic-version", "2023-06-01");
        } else {
            req = req.bearer_auth(&endpoint.api_key);
        }
    }

    const FIRST_BYTE_TIMEOUT_SECS: u64 = 60;
    let mut resp = tokio::select! {
        _ = cancel_rx.changed() => return Err(AgentError::Cancelled),
        r = tokio::time::timeout(std::time::Duration::from_secs(FIRST_BYTE_TIMEOUT_SECS), req.send()) => {
            match r {
                Ok(Ok(resp)) => resp,
                Ok(Err(e)) => return Err(AgentError::Llm(format_transport_error(&url, &e))),
                Err(_) => return Err(AgentError::Llm(format!(
                    "模型首字节响应超时（已等待 {FIRST_BYTE_TIMEOUT_SECS}s，{url} 无响应，请检查本机或云端模型服务状态）"
                ))),
            }
        }
    };
    // Graceful fallback: if a provider rejects stream_options / xhigh / multimodal images with 400, retry cleanly
    if resp.status().as_u16() == 400 {
        let mut fb_body = body.clone();
        if let Some(obj) = fb_body.as_object_mut() {
            obj.remove("stream_options");
            if obj.get("reasoning_effort").and_then(Value::as_str) == Some("xhigh") {
                obj.insert("reasoning_effort".to_string(), json!("high"));
            }
        }
        if messages.iter().any(|m| m.images.as_ref().map(|v| !v.is_empty()).unwrap_or(false)) {
            let fallback_msgs: Vec<Value> = messages
                .iter()
                .map(|m| {
                    let mut obj = json!({
                        "role": m.role,
                        "content": if m.role == "assistant" && m.tool_calls.is_some() && m.content.is_empty() { Value::Null } else { json!(m.content) },
                    });
                    if let Some(tcs) = &m.tool_calls { obj["tool_calls"] = json!(tcs); }
                    if let Some(tcid) = &m.tool_call_id { obj["tool_call_id"] = json!(tcid); }
                    if let Some(name) = &m.name { obj["name"] = json!(name); }
                    obj
                })
                .collect();
            fb_body["messages"] = Value::Array(fallback_msgs);
        }
        let mut fb_req = client.post(&url).json(&fb_body);
        if !endpoint.api_key.is_empty() {
            fb_req = fb_req.bearer_auth(&endpoint.api_key);
        }
        if let Ok(r2) = fb_req.send().await {
            resp = r2;
        }
    }
    if !resp.status().is_success() {
        let code = resp.status();
        let err_body = resp.text().await.unwrap_or_default();
        return Err(AgentError::Llm(format!(
            "HTTP {code}: {}",
            err_body.chars().take(300).collect::<String>()
        )));
    }

    let mut stream = resp.bytes_stream();
    let mut buf = String::new();
    let mut out = StepCompletion::default();
    let mut pending_calls: BTreeMap<usize, ToolCallRequest> = BTreeMap::new();
    let mut in_inline_think = false;
    let mut content_tag_buf = String::new();
    let mut first_token_ms: Option<u64> = None;
    let mut server_prompt_ms: Option<f64> = None;
    let mut server_predicted_ms: Option<f64> = None;
    let mut server_prompt_tps: Option<f64> = None;
    let mut server_decode_tps: Option<f64> = None;

    const STREAM_IDLE_TIMEOUT_SECS: u64 = 90;
    loop {
        let chunk_opt = tokio::select! {
            _ = cancel_rx.changed() => {
                if *cancel_rx.borrow() { return Err(AgentError::Cancelled); }
                continue;
            }
            next = tokio::time::timeout(std::time::Duration::from_secs(STREAM_IDLE_TIMEOUT_SECS), stream.next()) => {
                match next {
                    Ok(opt) => opt,
                    Err(_) => return Err(AgentError::Llm(format!(
                        "模型流式输出中断（连续 {STREAM_IDLE_TIMEOUT_SECS}s 未收到新数据）"
                    ))),
                }
            }
        };
        let Some(chunk_res) = chunk_opt else { break };
        let chunk = chunk_res.map_err(|e| AgentError::Llm(e.to_string()))?;
        buf.push_str(&String::from_utf8_lossy(&chunk));

        while let Some(nl) = buf.find('\n') {
            let line = buf[..nl].trim().to_string();
            buf.drain(..=nl);
            if !line.starts_with("data:") {
                continue;
            }
            let payload = line.trim_start_matches("data:").trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(payload) else { continue };
            if let Some(usage) = v.get("usage").filter(|u| u.is_object()) {
                if let Some(pt) = usage.get("prompt_tokens").and_then(Value::as_u64) {
                    out.prompt_tokens = pt;
                }
                if let Some(ct) = usage.get("completion_tokens").and_then(Value::as_u64) {
                    out.completion_tokens = ct;
                }
                if let Some(tt) = usage.get("total_tokens").and_then(Value::as_u64) {
                    out.total_tokens = tt;
                }
                if let Some(cached) = usage
                    .pointer("/prompt_tokens_details/cached_tokens")
                    .or_else(|| usage.get("prompt_cache_hit_tokens"))
                    .and_then(Value::as_u64)
                {
                    out.cached_tokens = cached;
                }
                if let Some(rt) = usage
                    .pointer("/completion_tokens_details/reasoning_tokens")
                    .and_then(Value::as_u64)
                {
                    out.reasoning_tokens = rt;
                }
            }
            if let Some(timings) = v.get("timings").filter(|t| t.is_object()) {
                if let Some(pm) = timings.get("prompt_ms").and_then(Value::as_f64) {
                    server_prompt_ms = Some(pm);
                }
                if let Some(dm) = timings.get("predicted_ms").and_then(Value::as_f64) {
                    server_predicted_ms = Some(dm);
                }
                if let Some(ps) = timings.get("prompt_per_second").and_then(Value::as_f64).filter(|x| *x > 0.0) {
                    server_prompt_tps = Some(ps);
                }
                if let Some(ds) = timings.get("predicted_per_second").and_then(Value::as_f64).filter(|x| *x > 0.0) {
                    server_decode_tps = Some(ds);
                }
                if let Some(dn) = timings.get("draft_n").and_then(Value::as_u64) {
                    out.draft_total = dn;
                }
                if let Some(da) = timings.get("draft_n_accepted").and_then(Value::as_u64) {
                    out.draft_accepted = da;
                }
                if out.cached_tokens == 0 {
                    if let Some(cn) = timings.get("cache_n").and_then(Value::as_u64) {
                        out.cached_tokens = cn;
                    }
                }
            }
            if let Some(delta) = v.pointer("/choices/0/delta") {
                let rc_opt = delta
                    .get("reasoning_content")
                    .and_then(Value::as_str)
                    .or_else(|| delta.get("reasoning").and_then(Value::as_str));
                if let Some(rc) = rc_opt {
                    if !rc.is_empty() {
                        first_token_ms.get_or_insert_with(|| t_req.elapsed().as_millis() as u64);
                        out.reasoning.push_str(rc);
                        let _ = events_tx.send(AgentEvent::ThinkingDelta {
                            run_id: run_id.to_string(),
                            delta: rc.to_string(),
                        });
                    }
                }
                if let Some(c) = delta.get("content").and_then(Value::as_str) {
                    if !c.is_empty() {
                        first_token_ms.get_or_insert_with(|| t_req.elapsed().as_millis() as u64);
                        content_tag_buf.push_str(c);
                        drain_inline_think_or_text(
                            &mut content_tag_buf,
                            &mut in_inline_think,
                            false,
                            &mut out,
                            run_id,
                            events_tx,
                        );
                    }
                }
                if let Some(arr) = delta.get("tool_calls").and_then(Value::as_array) {
                    if !arr.is_empty() {
                        first_token_ms.get_or_insert_with(|| t_req.elapsed().as_millis() as u64);
                    }
                    for tc in arr {
                        let idx = tc.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                        let entry = pending_calls.entry(idx).or_insert_with(|| ToolCallRequest {
                            id: format!("call_{idx}"),
                            name: String::new(),
                            arguments: String::new(),
                        });
                        if let Some(id) = tc.get("id").and_then(Value::as_str) {
                            if !id.is_empty() {
                                entry.id = id.to_string();
                            }
                        }
                        if let Some(name) = tc.pointer("/function/name").and_then(Value::as_str) {
                            entry.name.push_str(name);
                        }
                        if let Some(args) = tc.pointer("/function/arguments").and_then(Value::as_str) {
                            entry.arguments.push_str(args);
                        }
                    }
                }
            }
        }
    }

    if !content_tag_buf.is_empty() {
        drain_inline_think_or_text(
            &mut content_tag_buf,
            &mut in_inline_think,
            true,
            &mut out,
            run_id,
            events_tx,
        );
    }

    out.tool_calls = pending_calls
        .into_values()
        .filter(|tc| !tc.name.is_empty())
        .collect();
    out.elapsed_ms = t_req.elapsed().as_millis() as u64;
    if out.prompt_tokens == 0 {
        out.prompt_tokens = (input_chars_est / 3).max(16);
    }
    if out.completion_tokens == 0 {
        let out_chars = out.text.chars().count() as u64
            + out.reasoning.chars().count() as u64
            + out
                .tool_calls
                .iter()
                .map(|tc| (tc.name.len() + tc.arguments.len()) as u64)
                .sum::<u64>();
        out.completion_tokens = (out_chars / 3).max(1);
    }
    if out.total_tokens == 0 {
        out.total_tokens = out.prompt_tokens + out.completion_tokens;
    }
    if out.reasoning_tokens == 0 && !out.reasoning.is_empty() {
        out.reasoning_tokens = ((out.reasoning.chars().count() as u64) / 3).min(out.completion_tokens);
    }
    out.ttft_ms = server_prompt_ms
        .map(|m| m.round().max(0.0) as u64)
        .or(first_token_ms)
        .unwrap_or(out.elapsed_ms);
    out.decode_ms = server_predicted_ms
        .map(|m| m.round().max(0.0) as u64)
        .unwrap_or_else(|| out.elapsed_ms.saturating_sub(out.ttft_ms));
    out.decode_tok_s = server_decode_tps.or_else(|| {
        if out.decode_ms >= 25 && out.completion_tokens > 0 {
            Some((out.completion_tokens as f64) * 1000.0 / (out.decode_ms as f64))
        } else {
            None
        }
    });
    out.prompt_tok_s = server_prompt_tps.or_else(|| {
        let uncached = out.prompt_tokens.saturating_sub(out.cached_tokens);
        if out.ttft_ms >= 25 && uncached > 0 {
            Some((uncached as f64) * 1000.0 / (out.ttft_ms as f64))
        } else {
            None
        }
    });
    Ok(out)
}
