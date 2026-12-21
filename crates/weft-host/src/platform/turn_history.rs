//! Faithful multi-turn dialog + tool-call history reconstruction from `session_events`.
//!
//! Aligned with DSH 0.2.2 (`session.surface`), Codex rollouts, and Claude Code transcripts:
//! - Preserves genuine `assistant(tool_calls)` -> `tool(result)` pairs across recent turns so
//!   models see tool usage as the norm instead of being few-shot biased into plain-text bluffing.
//! - Retains bounded tool output on the newest turns and clears older tool payloads to
//!   `[Old tool result content cleared]` while preserving structural tool-call skeletons.
//! - Isolates memory tool payloads from replayed history so stale memory outputs are never amplified.

use crate::AppState;
use rusqlite::params;
use serde_json::{json, Value};
use weft_agent::ChatMessage;

const DEFAULT_RECENT_TOOL_OUTPUT_TURNS: usize = 3;
const RECENT_TOOL_OUTPUT_MAX_CHARS: usize = 1_200;
const MAX_STEPS_PER_HISTORICAL_TURN: usize = 12;

const INTERRUPTED_PLACEHOLDER: &str =
    "[Previous turn was interrupted by the user before completion. Do NOT execute or continue that cancelled request unless the user explicitly asks to resume it.]";

#[derive(Debug, Clone)]
struct ReplayStep {
    call_id: String,
    tool_name: String,
    args_json: String,
    output: String,
    ok: bool,
}

/// Load the last `max_user_turns` chronological turns (including `user.message`, `assistant.message`,
/// and `step.completed`) strictly before `before_seq`, capped at `max_events` rows.
pub(super) fn read_recent_history_events(
    state: &AppState,
    owner: &str,
    session_id: &str,
    before_seq: i64,
    max_user_turns: usize,
    max_events: usize,
) -> Vec<Value> {
    state
        .db
        .with_conn(|conn| {
            let mut turn_stmt = conn.prepare(
                "SELECT seq FROM session_events
                 WHERE owner_id = ?1 AND session_id = ?2 AND seq < ?3
                   AND event_type = 'user.message'
                 ORDER BY seq DESC LIMIT ?4",
            )?;
            let turn_seqs: Vec<i64> = turn_stmt
                .query_map(params![owner, session_id, before_seq, max_user_turns as i64], |r| {
                    r.get::<_, i64>(0)
                })?
                .filter_map(Result::ok)
                .collect();
            let Some(&start_seq) = turn_seqs.last() else {
                return Ok(Vec::new());
            };

            let mut ev_stmt = conn.prepare(
                "SELECT seq, event_type, data_json
                 FROM session_events
                 WHERE owner_id = ?1 AND session_id = ?2 AND seq >= ?3 AND seq < ?4
                   AND event_type IN ('user.message', 'assistant.message', 'step.completed')
                 ORDER BY seq ASC LIMIT ?5",
            )?;
            let mapped = ev_stmt.query_map(
                params![owner, session_id, start_seq, before_seq, max_events as i64],
                |r| {
                    let seq = r.get::<_, i64>(0)?;
                    let et = r.get::<_, String>(1)?;
                    let data_s: String = r.get(2)?;
                    let data: Value = serde_json::from_str(&data_s).unwrap_or_else(|_| json!({}));
                    Ok(json!({ "seq": seq, "type": et, "data": data }))
                },
            )?;
            let mut out = Vec::new();
            for row in mapped {
                out.push(row?);
            }
            Ok(out)
        })
        .unwrap_or_default()
}

/// Convert chronological session events into protocol-valid `ChatMessage` history with paired
/// `assistant(tool_calls)` -> `tool` turns and age-based clearing of older tool outputs.
pub(super) fn build_dialog_history_messages(events: &[Value]) -> Vec<ChatMessage> {
    let total_user_turns = events
        .iter()
        .filter(|e| e["type"].as_str() == Some("user.message"))
        .count();
    let keep_output_from_turn = total_user_turns.saturating_sub(DEFAULT_RECENT_TOOL_OUTPUT_TURNS);

    let mut dialog: Vec<ChatMessage> = Vec::new();
    let mut pending_steps: Vec<ReplayStep> = Vec::new();
    let mut current_user_turn_idx: usize = 0;

    for ev in events {
        let Some(kind) = ev["type"].as_str() else { continue };
        let seq = ev["seq"].as_i64().unwrap_or(0);
        let data = &ev["data"];

        match kind {
            "user.message" => {
                if !pending_steps.is_empty() {
                    let keep_output = current_user_turn_idx > keep_output_from_turn;
                    flush_tool_steps(&mut dialog, &mut pending_steps, keep_output);
                    dialog.push(ChatMessage {
                        role: "assistant".to_string(),
                        content: INTERRUPTED_PLACEHOLDER.to_string(),
                        ..Default::default()
                    });
                } else if dialog.last().map(|m| m.role == "user").unwrap_or(false) {
                    dialog.push(ChatMessage {
                        role: "assistant".to_string(),
                        content: INTERRUPTED_PLACEHOLDER.to_string(),
                        ..Default::default()
                    });
                }
                if let Some(content) = extract_user_message_text(data) {
                    current_user_turn_idx += 1;
                    dialog.push(ChatMessage {
                        role: "user".to_string(),
                        content,
                        ..Default::default()
                    });
                }
            }
            "step.completed" => {
                if dialog.is_empty() {
                    continue;
                }
                if let Some(step) = extract_replay_step(seq, pending_steps.len(), data) {
                    pending_steps.push(step);
                }
            }
            "assistant.message" => {
                let text = data["text"].as_str().map(str::trim).unwrap_or("");
                let keep_output = current_user_turn_idx > keep_output_from_turn;
                if !pending_steps.is_empty() {
                    flush_tool_steps(&mut dialog, &mut pending_steps, keep_output);
                }
                if !text.is_empty() {
                    dialog.push(ChatMessage {
                        role: "assistant".to_string(),
                        content: text.to_string(),
                        ..Default::default()
                    });
                }
            }
            _ => {}
        }
    }

    if !pending_steps.is_empty() {
        let keep_output = current_user_turn_idx > keep_output_from_turn;
        flush_tool_steps(&mut dialog, &mut pending_steps, keep_output);
        dialog.push(ChatMessage {
            role: "assistant".to_string(),
            content: INTERRUPTED_PLACEHOLDER.to_string(),
            ..Default::default()
        });
    } else if dialog.last().map(|m| m.role == "user").unwrap_or(false) {
        dialog.push(ChatMessage {
            role: "assistant".to_string(),
            content: INTERRUPTED_PLACEHOLDER.to_string(),
            ..Default::default()
        });
    }

    dialog
}

fn extract_user_message_text(data: &Value) -> Option<String> {
    let raw = data["text"].as_str().map(str::trim).unwrap_or("");
    if !raw.is_empty() {
        return Some(raw.to_string());
    }
    let names: Vec<&str> = data["originalAttachments"]
        .as_array()
        .or_else(|| data["images"].as_array())
        .map(|arr| arr.iter().filter_map(|item| item["name"].as_str()).collect())
        .unwrap_or_default();
    if names.is_empty() {
        None
    } else {
        Some(format!("[User attached: {}]", names.join(", ")))
    }
}

fn extract_replay_step(seq: i64, idx: usize, data: &Value) -> Option<ReplayStep> {
    let tool_name = data["toolName"]
        .as_str()
        .or_else(|| data["tool"].as_str())
        .map(str::trim)
        .unwrap_or("");
    if tool_name.is_empty() || tool_name == "__thinking" {
        return None;
    }
    let raw_id = data["callId"]
        .as_str()
        .or_else(|| data["stepId"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let call_id = match raw_id {
        Some(id) => format!("{id}_s{seq}"),
        None => format!("hist_{seq}_{idx}"),
    };
    let args_json = normalize_args_json(data.get("arguments"), data.get("argsSummary"));
    let output = data["output"]
        .as_str()
        .or_else(|| data["preview"].as_str())
        .unwrap_or("")
        .to_string();
    let ok = data["ok"]
        .as_bool()
        .unwrap_or_else(|| data["status"].as_str() != Some("failed"));
    Some(ReplayStep {
        call_id,
        tool_name: tool_name.to_string(),
        args_json,
        output,
        ok,
    })
}

fn normalize_args_json(arguments: Option<&Value>, args_summary: Option<&Value>) -> String {
    if let Some(v) = arguments {
        if v.is_object() {
            return v.to_string();
        }
        if let Some(s) = v.as_str() {
            if serde_json::from_str::<Value>(s).map(|p| p.is_object()).unwrap_or(false) {
                return s.to_string();
            }
        }
    }
    if let Some(s) = args_summary.and_then(Value::as_str) {
        if serde_json::from_str::<Value>(s).map(|p| p.is_object()).unwrap_or(false) {
            return s.to_string();
        }
    }
    "{}".to_string()
}

fn format_historical_tool_output(step: &ReplayStep, keep_output: bool) -> String {
    if matches!(
        step.tool_name.as_str(),
        "memory_search" | "memory_remember" | "memory_forget"
    ) {
        return "[Old tool result content cleared — memory tool output omitted for isolation]"
            .to_string();
    }
    if !keep_output {
        return if step.ok {
            "[Old tool result content cleared]".to_string()
        } else {
            "[Old tool result content cleared — call failed]".to_string()
        };
    }
    let trimmed = step.output.trim();
    if trimmed.is_empty() {
        return if step.ok {
            "(empty output)".to_string()
        } else {
            "(tool call failed with empty output)".to_string()
        };
    }
    let char_count = trimmed.chars().count();
    if char_count <= RECENT_TOOL_OUTPUT_MAX_CHARS {
        trimmed.to_string()
    } else {
        let head: String = trimmed.chars().take(RECENT_TOOL_OUTPUT_MAX_CHARS).collect();
        let omitted = char_count - RECENT_TOOL_OUTPUT_MAX_CHARS;
        format!("{head}\n<truncated {omitted} chars from prior turn>")
    }
}

fn flush_tool_steps(
    dialog: &mut Vec<ChatMessage>,
    pending_steps: &mut Vec<ReplayStep>,
    keep_output: bool,
) {
    if pending_steps.is_empty() {
        return;
    }
    let start = pending_steps.len().saturating_sub(MAX_STEPS_PER_HISTORICAL_TURN);
    let kept: Vec<ReplayStep> = pending_steps.drain(start..).collect();
    pending_steps.clear();

    let tc_values: Vec<Value> = kept
        .iter()
        .map(|s| {
            json!({
                "id": s.call_id,
                "type": "function",
                "function": {
                    "name": s.tool_name,
                    "arguments": s.args_json,
                }
            })
        })
        .collect();
    dialog.push(ChatMessage {
        role: "assistant".to_string(),
        content: String::new(),
        tool_calls: Some(tc_values),
        ..Default::default()
    });
    for step in kept {
        let content = format_historical_tool_output(&step, keep_output);
        dialog.push(ChatMessage {
            role: "tool".to_string(),
            content,
            tool_call_id: Some(step.call_id),
            name: Some(step.tool_name),
            ..Default::default()
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replays_tool_calls_with_strict_pairing_and_clears_old_outputs() {
        let mut events = Vec::new();
        let mut seq = 1i64;
        for turn in 1..=5 {
            events.push(json!({ "seq": seq, "type": "user.message", "data": { "text": format!("search topic {turn}") } }));
            seq += 1;
            events.push(json!({ "seq": seq, "type": "step.completed", "data": { "toolName": "__thinking", "output": "hidden" } }));
            seq += 1;
            events.push(json!({
                "seq": seq,
                "type": "step.completed",
                "data": {
                    "callId": format!("step-{turn}-1"),
                    "toolName": "web_search",
                    "arguments": { "queries": [format!("topic {turn}")] },
                    "output": format!("REAL_RESULT_{turn}"),
                    "ok": true
                }
            }));
            seq += 1;
            events.push(json!({ "seq": seq, "type": "assistant.message", "data": { "text": format!("answer {turn}") } }));
            seq += 1;
        }

        let msgs = build_dialog_history_messages(&events);
        // 5 turns * 4 messages (user, assistant[tool_calls], tool, assistant[text]) = 20
        assert_eq!(msgs.len(), 20);
        // Turn 1 & 2 (older than 3 recent turns) have cleared tool output
        assert_eq!(msgs[2].role, "tool");
        assert_eq!(msgs[2].content, "[Old tool result content cleared]");
        assert_eq!(msgs[6].content, "[Old tool result content cleared]");
        // Turn 3, 4, 5 (newest 3 turns) retain real tool output
        assert_eq!(msgs[10].content, "REAL_RESULT_3");
        assert_eq!(msgs[14].content, "REAL_RESULT_4");
        assert_eq!(msgs[18].content, "REAL_RESULT_5");
        // Verify strict pairing everywhere
        for i in 0..msgs.len() {
            if msgs[i].role == "tool" {
                let prev = &msgs[i - 1];
                assert_eq!(prev.role, "assistant");
                let id = prev.tool_calls.as_ref().unwrap()[0]["id"].as_str().unwrap();
                assert_eq!(msgs[i].tool_call_id.as_deref(), Some(id));
            }
        }
    }

    #[test]
    fn isolates_memory_tool_outputs_and_handles_interrupted_partial_turns() {
        let events = vec![
            json!({ "seq": 10, "type": "user.message", "data": { "text": "check memory" } }),
            json!({
                "seq": 11,
                "type": "step.completed",
                "data": {
                    "callId": "call-mem",
                    "toolName": "memory_search",
                    "arguments": { "query": "food" },
                    "output": "SECRET_MEMORY_RAW",
                    "ok": true
                }
            }),
            // User interrupts before assistant reply and sends a new prompt
            json!({ "seq": 12, "type": "user.message", "data": { "text": "actually search papers" } }),
            json!({ "seq": 13, "type": "assistant.message", "data": { "text": "ok" } }),
        ];
        let msgs = build_dialog_history_messages(&events);
        assert_eq!(msgs[0].role, "user");
        assert_eq!(msgs[1].role, "assistant");
        assert!(msgs[1].tool_calls.is_some());
        assert_eq!(msgs[2].role, "tool");
        assert!(!msgs[2].content.contains("SECRET_MEMORY_RAW"));
        assert!(msgs[2].content.contains("omitted for isolation"));
        assert_eq!(msgs[3].role, "assistant");
        assert!(msgs[3].content.contains("interrupted"));
        assert_eq!(msgs[4].role, "user");
        assert_eq!(msgs[5].role, "assistant");
    }
}
