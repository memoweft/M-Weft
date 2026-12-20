//! Agent context-window hygiene: keeps recent visual screenshots fresh while pruning
//! older heavyweight image attachments and compacting overly long conversation histories.

use crate::ChatMessage;

/// Retain `images` only on the newest `keep_image_turns` messages so multi-step desktop/browser
/// loops do not resend 15+ full-resolution JPEGs on every single reasoning step.
pub fn prune_old_images(history: &mut [ChatMessage], keep_image_turns: usize) {
    let img_indices: Vec<usize> = history
        .iter()
        .enumerate()
        .filter(|(_, m)| m.images.as_ref().map(|v| !v.is_empty()).unwrap_or(false))
        .map(|(i, _)| i)
        .collect();
    if img_indices.len() <= keep_image_turns {
        return;
    }
    let cutoff = img_indices.len() - keep_image_turns;
    for &idx in &img_indices[..cutoff] {
        history[idx].images = None;
    }
}

/// Compact overly long middle history while strictly preserving leading system prompt(s)
/// and the most recent tail turns, avoiding context-window exhaustion on 20+ step tasks.
pub fn compact_history_if_needed(history: &mut Vec<ChatMessage>, max_chars: usize) -> bool {
    prune_old_images(history, 2);
    let total_chars: usize = history.iter().map(|m| m.content.chars().count()).sum();
    if total_chars <= max_chars && history.len() <= 46 {
        return false;
    }

    // Preserve leading system messages and last 14 messages untouched.
    let head_end = history
        .iter()
        .take_while(|m| m.role == "system")
        .count();
    let tail_keep = 14usize;
    if history.len() <= head_end + tail_keep + 2 {
        return false;
    }
    let mut middle_end = history.len() - tail_keep;
    // Never split an assistant(tool_calls) -> tool (+ attached vision user) sequence.
    while middle_end > head_end {
        let cur = &history[middle_end];
        let prev = &history[middle_end - 1];
        let is_orphan_tool = cur.role == "tool";
        let is_vision_after_tool = cur.role == "user"
            && cur.images.as_ref().map(|v| !v.is_empty()).unwrap_or(false)
            && prev.role == "tool";
        let splits_tool_call = prev.role == "assistant"
            && prev
                .tool_calls
                .as_ref()
                .map(|v| !v.is_empty())
                .unwrap_or(false);
        if is_orphan_tool || is_vision_after_tool || splits_tool_call {
            middle_end -= 1;
        } else {
            break;
        }
    }
    let middle = &history[head_end..middle_end];
    if middle.len() < 2 {
        return false;
    }

    let mut summary = String::from("[Auto-compacted summary of earlier conversation and tool steps]\n");
    for m in middle {
        let snippet: String = m
            .content
            .lines()
            .filter(|l| !l.trim().is_empty())
            .take(2)
            .collect::<Vec<_>>()
            .join(" / ")
            .chars()
            .take(140)
            .collect();
        if snippet.is_empty() {
            continue;
        }
        let tag = match m.role.as_str() {
            "user" => "user",
            "assistant" => "assistant",
            "tool" => m.name.as_deref().unwrap_or("tool"),
            other => other,
        };
        summary.push_str(&format!("- [{tag}] {snippet}\n"));
        if summary.chars().count() > 2800 {
            summary.push_str("- ...\n");
            break;
        }
    }

    let mut next = Vec::with_capacity(head_end + 1 + tail_keep);
    next.extend_from_slice(&history[..head_end]);
    next.push(ChatMessage {
        role: "user".to_string(),
        content: summary,
        ..Default::default()
    });
    next.extend_from_slice(&history[middle_end..]);
    *history = next;
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prunes_old_screenshots_and_compacts_long_middle_turns() {
        let mut msgs = vec![ChatMessage {
            role: "system".to_string(),
            content: "sys".to_string(),
            ..Default::default()
        }];
        for i in 0..30 {
            msgs.push(ChatMessage {
                role: if i % 2 == 0 { "user" } else { "assistant" }.to_string(),
                content: format!("turn-{i}: {}", "x".repeat(400)),
                images: if i % 5 == 0 {
                    Some(vec!["data:image/jpeg;base64,AAA".to_string()])
                } else {
                    None
                },
                ..Default::default()
            });
        }
        let compacted = compact_history_if_needed(&mut msgs, 5000);
        assert!(compacted);
        let remaining_imgs = msgs.iter().filter(|m| m.images.is_some()).count();
        assert!(remaining_imgs <= 2);
        assert_eq!(msgs[0].role, "system");
        assert!(msgs[1].content.contains("Auto-compacted"));
    }

    #[test]
    fn compaction_never_orphans_tool_call_pairs() {
        let mut msgs = vec![ChatMessage {
            role: "system".to_string(),
            content: "sys".to_string(),
            ..Default::default()
        }];
        for i in 0..12 {
            msgs.push(ChatMessage {
                role: "user".to_string(),
                content: format!("step {i} {}", "u".repeat(300)),
                ..Default::default()
            });
            msgs.push(ChatMessage {
                role: "assistant".to_string(),
                content: String::new(),
                tool_calls: Some(vec![serde_json::json!({
                    "id": format!("call_{i}"),
                    "type": "function",
                    "function": { "name": "read_file", "arguments": "{}" }
                })]),
                ..Default::default()
            });
            msgs.push(ChatMessage {
                role: "tool".to_string(),
                content: format!("tool-out-{i} {}", "t".repeat(300)),
                tool_call_id: Some(format!("call_{i}")),
                name: Some("read_file".to_string()),
                ..Default::default()
            });
        }
        let compacted = compact_history_if_needed(&mut msgs, 2000);
        assert!(compacted);
        for idx in 1..msgs.len() {
            if msgs[idx].role == "tool" {
                let prev = &msgs[idx - 1];
                let valid_prev = prev.role == "tool"
                    || (prev.role == "assistant"
                        && prev.tool_calls.as_ref().map(|v| !v.is_empty()).unwrap_or(false));
                assert!(valid_prev, "orphaned tool message at index {idx} after role {}", prev.role);
            }
        }
    }
}
