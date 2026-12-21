//! Agent context-window hygiene: keeps recent visual screenshots fresh, isolates saved memory
//! snapshots from compacted summaries (preventing stale preference amplification), and compacts
//! long conversation histories without splitting assistant(tool_calls) -> tool pairs.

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

/// Remove `<user_memory_snapshot>...</user_memory_snapshot>` and `<runtime_context>...</runtime_context>`
/// blocks so saved preferences and stale timestamps never get baked into compacted conversation summaries.
fn strip_ephemeral_context_blocks(input: &str) -> String {
    let mut out = input.to_string();
    for (open_tag, close_tag) in [
        ("<user_memory_snapshot>", "</user_memory_snapshot>"),
        ("<runtime_context>", "</runtime_context>"),
    ] {
        while let Some(start) = out.find(open_tag) {
            if let Some(rel_end) = out[start..].find(close_tag) {
                let end = start + rel_end + close_tag.len();
                out.replace_range(start..end, "");
            } else {
                out.truncate(start);
                break;
            }
        }
    }
    out
}

/// Compact overly long middle history while strictly preserving leading system prompt(s),
/// tool_call/tool pairing, and the most recent tail turns, while isolating saved memory payloads.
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

    let mut summary = String::from(
        "[Auto-compacted summary of earlier conversation and tool steps — continue smoothly from here without restarting from scratch or redoing completed work]\n",
    );
    for m in middle {
        // Memory isolation: never copy raw memory tool payloads into compacted chat summaries.
        if m.role == "tool"
            && matches!(
                m.name.as_deref(),
                Some("memory_search" | "memory_remember" | "memory_forget")
            )
        {
            let tname = m.name.as_deref().unwrap_or("memory");
            summary.push_str(&format!("- [{tname}] (memory tool invoked; omitted from summary for isolation)\n"));
            continue;
        }
        let cleaned = strip_ephemeral_context_blocks(&m.content);
        let snippet: String = cleaned
            .lines()
            .filter(|l| !l.trim().is_empty())
            .take(2)
            .collect::<Vec<_>>()
            .join(" / ")
            .chars()
            .take(150)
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

/// Cap oversized tool output using head + explicit `<truncated>` notice + tail so one verbose command
/// or web page never blows out context or degrades local-model attention.
pub fn truncate_tool_output(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars || max_chars < 512 {
        return text.to_string();
    }
    let head_len = (max_chars * 7) / 10;
    let tail_len = max_chars - head_len;
    let head: String = text.chars().take(head_len).collect();
    let tail: String = text.chars().skip(total - tail_len).collect();
    let omitted = total.saturating_sub(head_len + tail_len);
    format!("{head}\n\n<truncated {omitted} chars of tool output; use targeted search/line ranges if needed>\n\n{tail}")
}

/// Keep tool-call JSON arguments structurally valid when emitting UI timeline events so fields like
/// `command`, `path`, `content`, `target`, `replacement`, and `items` never break mid-JSON.
pub fn sanitize_args_for_event(tool: &str, raw_args: &str) -> String {
    let max_bytes = if matches!(tool, "write_file" | "edit_file" | "run_command" | "todo_write") {
        32_000
    } else {
        4_000
    };
    if raw_args.len() <= max_bytes {
        return raw_args.to_string();
    }
    if let Ok(mut v) = serde_json::from_str::<serde_json::Value>(raw_args) {
        if let Some(obj) = v.as_object_mut() {
            let field_cap = if matches!(tool, "write_file" | "edit_file") { 24_000 } else { 1_500 };
            for val in obj.values_mut() {
                if let Some(s) = val.as_str() {
                    if s.chars().count() > field_cap {
                        let clipped: String = s.chars().take(field_cap).collect();
                        *val = serde_json::Value::String(format!("{clipped}\n... (truncated)"));
                    }
                }
            }
        }
        return v.to_string();
    }
    raw_args.chars().take(2000).collect()
}

/// Injects periodic structured progress check-ins during long autonomous tasks (every 12 tool steps)
/// so the user gets concise mid-run updates and the agent converges instead of over-exploring.
pub fn maybe_inject_milestone_nudge(
    history: &mut Vec<ChatMessage>,
    tool_calls_count: usize,
    next_milestone: &mut usize,
    max_steps: usize,
) {
    if tool_calls_count < *next_milestone {
        return;
    }
    let hit = *next_milestone;
    while *next_milestone <= tool_calls_count {
        *next_milestone += 12;
    }
    let prompt = if hit >= 36 || tool_calls_count + 12 >= max_steps {
        format!(
            "[System milestone — {tool_calls_count} tool steps completed]: Before calling any more tools, write a crisp 2–3 bullet progress checkpoint for the user in their language (what you have confirmed so far + any remaining blocker). Strongly prefer wrapping up and delivering your actionable conclusion right now unless one final targeted step is strictly necessary."
        )
    } else {
        format!(
            "[System milestone — {tool_calls_count} tool steps completed]: Before running more tools, give the user a short 2–3 bullet milestone update in their language (what you already found/completed + what you are checking next). If you already have enough solid evidence to answer the user's request well, stop exploring and present your final answer now."
        )
    };
    history.push(ChatMessage {
        role: "user".to_string(),
        content: prompt,
        ..Default::default()
    });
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

    #[test]
    fn compaction_isolates_saved_memory_snapshots() {
        let mut msgs = vec![
            ChatMessage { role: "system".to_string(), content: "sys".to_string(), ..Default::default() },
            ChatMessage {
                role: "user".to_string(),
                content: "<runtime_context>\n- Local Time: 2026-12-21 19:00\n</runtime_context>\nCheck my preferences <user_memory_snapshot>- SECRET_PREF_NEVER_COPY</user_memory_snapshot>".to_string(),
                ..Default::default()
            },
            ChatMessage {
                role: "assistant".to_string(),
                content: String::new(),
                tool_calls: Some(vec![serde_json::json!({
                    "id": "call_mem",
                    "type": "function",
                    "function": { "name": "memory_search", "arguments": "{\"query\":\"pref\"}" }
                })]),
                ..Default::default()
            },
            ChatMessage {
                role: "tool".to_string(),
                content: "RAW_MEMORY_PAYLOAD_DO_NOT_BAKE".to_string(),
                tool_call_id: Some("call_mem".to_string()),
                name: Some("memory_search".to_string()),
                ..Default::default()
            },
        ];
        for i in 0..20 {
            msgs.push(ChatMessage {
                role: if i % 2 == 0 { "user" } else { "assistant" }.to_string(),
                content: format!("filler-{i} {}", "z".repeat(250)),
                ..Default::default()
            });
        }
        assert!(compact_history_if_needed(&mut msgs, 2000));
        assert!(!msgs[1].content.contains("SECRET_PREF_NEVER_COPY"));
        assert!(!msgs[1].content.contains("Local Time: 2026-12-21 19:00"));
        assert!(!msgs[1].content.contains("RAW_MEMORY_PAYLOAD_DO_NOT_BAKE"));
        assert!(msgs[1].content.contains("omitted from summary for isolation"));
    }

    #[test]
    fn tool_output_truncation_keeps_head_and_tail_cleanly() {
        let short = "hello world";
        assert_eq!(truncate_tool_output(short, 1000), short);
        let long = format!("START_{}_END", "A".repeat(20_000));
        let capped = truncate_tool_output(&long, 2000);
        assert!(capped.starts_with("START_"));
        assert!(capped.ends_with("_END"));
        assert!(capped.contains("<truncated "));
        assert!(capped.chars().count() < 2200);
    }

    #[test]
    fn sanitize_args_preserves_valid_json_for_large_write_file() {
        let payload = serde_json::json!({
            "path": "codex-re/export.js",
            "content": "console.log('hi');\n".repeat(2500),
        })
        .to_string();
        let out = sanitize_args_for_event("write_file", &payload);
        let parsed: serde_json::Value = serde_json::from_str(&out).expect("must remain valid JSON");
        assert_eq!(parsed["path"], "codex-re/export.js");
        assert!(parsed["content"].as_str().unwrap().starts_with("console.log"));
    }
}
