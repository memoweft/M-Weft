use crate::{AgentEvent, ModelEndpoint};
use crate::llm::{build_http_client, resolve_completions_url, StepCompletion};
use serde_json::{json, Value};
use tokio::sync::broadcast;

pub(crate) fn drain_inline_think_or_text(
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
