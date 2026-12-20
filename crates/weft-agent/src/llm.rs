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
}

pub async fn stream_completion(
    endpoint: &ModelEndpoint,
    messages: &[ChatMessage],
    tools: &Value,
    run_id: &str,
    events_tx: &broadcast::Sender<AgentEvent>,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<StepCompletion, AgentError> {
    let is_loopback = endpoint.base_url.starts_with("http://127.0.0.1")
        || endpoint.base_url.starts_with("http://localhost")
        || endpoint.base_url.starts_with("http://[::1]");
    let mut builder = reqwest::Client::builder().timeout(std::time::Duration::from_secs(180));
    if is_loopback {
        builder = builder.no_proxy();
    }
    let client = builder
        .build()
        .map_err(|e| AgentError::Llm(e.to_string()))?;

    let base = endpoint.base_url.trim_end_matches('/');
    let url = if endpoint.protocol.eq_ignore_ascii_case("anthropic") {
        format!("{base}/messages")
    } else if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    };

    let msg_json: Vec<Value> = messages
        .iter()
        .map(|m| {
            let content_val = if m.role == "assistant" && m.tool_calls.is_some() && m.content.is_empty() {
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

    let body = json!({
        "model": endpoint.model,
        "messages": msg_json,
        "tools": tools,
        "stream": true,
    });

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

    let resp = tokio::select! {
        _ = cancel_rx.changed() => return Err(AgentError::Cancelled),
        r = req.send() => r.map_err(|e| AgentError::Llm(e.to_string()))?,
    };
    if !resp.status().is_success() {
        let code = resp.status();
        let err_body = resp.text().await.unwrap_or_default();
        return Err(AgentError::Llm(format!("HTTP {code}: {}", err_body.chars().take(300).collect::<String>())));
    }

    let mut stream = resp.bytes_stream();
    let mut buf = String::new();
    let mut out = StepCompletion::default();
    let mut pending_calls: BTreeMap<usize, ToolCallRequest> = BTreeMap::new();

    loop {
        let chunk_opt = tokio::select! {
            _ = cancel_rx.changed() => {
                if *cancel_rx.borrow() { return Err(AgentError::Cancelled); }
                continue;
            }
            next = stream.next() => next,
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
            if let Some(delta) = v.pointer("/choices/0/delta") {
                if let Some(rc) = delta.get("reasoning_content").and_then(Value::as_str) {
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
                        out.text.push_str(c);
                        let _ = events_tx.send(AgentEvent::TextDelta {
                            run_id: run_id.to_string(),
                            delta: c.to_string(),
                        });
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

    out.tool_calls = pending_calls.into_values().filter(|t| !t.name.is_empty()).collect();
    Ok(out)
}
