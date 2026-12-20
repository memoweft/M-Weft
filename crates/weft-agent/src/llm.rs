use crate::{AgentError, AgentEvent, ChatMessage, ModelEndpoint};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use tokio::sync::{broadcast, watch};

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
    pub elapsed_ms: u64,
}

fn build_http_client(base_url: &str, connect_secs: u64, total_secs: Option<u64>) -> Result<reqwest::Client, AgentError> {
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

fn resolve_completions_url(endpoint: &ModelEndpoint) -> String {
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
            }
            if let Some(delta) = v.pointer("/choices/0/delta") {
                let rc_opt = delta
                    .get("reasoning_content")
                    .and_then(Value::as_str)
                    .or_else(|| delta.get("reasoning").and_then(Value::as_str));
                if let Some(rc) = rc_opt {
                    if !rc.is_empty() {
                        out.reasoning.push_str(rc);
                        let _ = events_tx.send(AgentEvent::ThinkingDelta {
                            run_id: run_id.to_string(),
                            delta: rc.to_string(),
                        });
                    }
                }
                if let Some(c) = delta.get("content").and_then(Value::as_str) {
                    if !c.is_empty() {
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
    Ok(out)
}

fn drain_inline_think_or_text(
    buf: &mut String,
    in_think: &mut bool,
    flush_all: bool,
    out: &mut StepCompletion,
    run_id: &str,
    events_tx: &broadcast::Sender<AgentEvent>,
) {
    loop {
        if *in_think {
            if let Some(end_idx) = buf.find("</think>") {
                let piece = buf[..end_idx].to_string();
                buf.drain(..end_idx + "</think>".len());
                *in_think = false;
                if !piece.is_empty() {
                    out.reasoning.push_str(&piece);
                    let _ = events_tx.send(AgentEvent::ThinkingDelta {
                        run_id: run_id.to_string(),
                        delta: piece,
                    });
                }
                // Trim immediate leading newline after </think>
                while buf.starts_with('\n') || buf.starts_with('\r') {
                    buf.remove(0);
                }
                continue;
            }
            if flush_all {
                let piece = std::mem::take(buf);
                if !piece.is_empty() {
                    out.reasoning.push_str(&piece);
                    let _ = events_tx.send(AgentEvent::ThinkingDelta {
                        run_id: run_id.to_string(),
                        delta: piece,
                    });
                }
            } else if buf.len() > 16 {
                // Keep last 8 bytes in case "</think>" straddles chunk boundary
                let safe_end = floor_char_boundary_str(buf, buf.len() - 8);
                if safe_end > 0 {
                    let piece = buf[..safe_end].to_string();
                    buf.drain(..safe_end);
                    out.reasoning.push_str(&piece);
                    let _ = events_tx.send(AgentEvent::ThinkingDelta {
                        run_id: run_id.to_string(),
                        delta: piece,
                    });
                }
            }
            break;
        } else {
            if let Some(start_idx) = buf.find("<think>") {
                let before = buf[..start_idx].to_string();
                buf.drain(..start_idx + "<think>".len());
                *in_think = true;
                if !before.is_empty() {
                    out.text.push_str(&before);
                    let _ = events_tx.send(AgentEvent::TextDelta {
                        run_id: run_id.to_string(),
                        delta: before,
                    });
                }
                continue;
            }
            if !flush_all && "<think>".starts_with(buf.as_str()) {
                break;
            }
            if flush_all {
                let piece = std::mem::take(buf);
                if !piece.is_empty() {
                    out.text.push_str(&piece);
                    let _ = events_tx.send(AgentEvent::TextDelta {
                        run_id: run_id.to_string(),
                        delta: piece,
                    });
                }
            } else if buf.contains('<') {
                let lt = buf.rfind('<').unwrap_or(0);
                if buf.len() - lt < 8 {
                    if lt > 0 {
                        let piece = buf[..lt].to_string();
                        buf.drain(..lt);
                        out.text.push_str(&piece);
                        let _ = events_tx.send(AgentEvent::TextDelta {
                            run_id: run_id.to_string(),
                            delta: piece,
                        });
                    }
                    break;
                } else {
                    let piece = std::mem::take(buf);
                    out.text.push_str(&piece);
                    let _ = events_tx.send(AgentEvent::TextDelta {
                        run_id: run_id.to_string(),
                        delta: piece,
                    });
                }
            } else {
                let piece = std::mem::take(buf);
                if !piece.is_empty() {
                    out.text.push_str(&piece);
                    let _ = events_tx.send(AgentEvent::TextDelta {
                        run_id: run_id.to_string(),
                        delta: piece,
                    });
                }
            }
            break;
        }
    }
}

fn floor_char_boundary_str(s: &str, mut idx: usize) -> usize {
    if idx >= s.len() {
        return s.len();
    }
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

/// Non-blocking short AI conversation title generator (4–14 chars, thinking disabled).
pub async fn generate_short_title(
    endpoint: &ModelEndpoint,
    user_text: &str,
    assistant_text: &str,
) -> Option<String> {
    if endpoint.protocol.eq_ignore_ascii_case("anthropic") {
        return None;
    }
    let client = build_http_client(&endpoint.base_url, 5, Some(10)).ok()?;
    let url = resolve_completions_url(endpoint);
    let user_snip: String = user_text.chars().take(180).collect();
    let asst_snip: String = assistant_text.chars().take(180).collect();
    let body = json!({
        "model": endpoint.model,
        "stream": false,
        "max_tokens": 28,
        "temperature": 0.2,
        "chat_template_kwargs": { "enable_thinking": false },
        "messages": [
            {
                "role": "system",
                "content": "Summarize the conversation into a concise, natural title in the user's language (4 to 14 characters for Chinese, or 3 to 6 words for English). Output ONLY the title text without quotes, punctuation, prefixes, or explanation."
            },
            {
                "role": "user",
                "content": format!("User: {user_snip}\nAssistant: {asst_snip}")
            }
        ]
    });
    let mut req = client.post(&url).json(&body);
    if !endpoint.api_key.is_empty() {
        req = req.bearer_auth(&endpoint.api_key);
    }
    let resp = req.send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: Value = resp.json().await.ok()?;
    let raw = v.pointer("/choices/0/message/content")?.as_str()?;
    // Strip any accidental <think>...</think> or quotes/newlines
    let cleaned = if let Some(idx) = raw.find("</think>") {
        &raw[idx + "</think>".len()..]
    } else {
        raw
    };
    let title: String = cleaned
        .trim()
        .trim_matches(|c: char| {
            matches!(
                c,
                '"' | '\'' | '“' | '”' | '「' | '」' | '《' | '》' | '。' | '！' | '？' | '#' | '*'
            )
        })
        .lines()
        .next()?
        .trim()
        .chars()
        .take(20)
        .collect();
    if title.chars().count() >= 2 {
        Some(title)
    } else {
        None
    }
}
