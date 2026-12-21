//! Pure-Rust AI Agent Engine.
//! Includes OpenAI/Anthropic SSE streaming, deep-thinking effort control, multimodal vision,
//! MCP protocol client, SKILL.md loader, context compaction, Edge/Chrome CDP, and WinRT OCR pilot.

pub mod compaction;
pub mod llm;
mod llm_helpers;
pub mod mcp;
mod mcp_pool;
pub mod prompt;
pub mod skills;
pub mod subagent;
pub mod tools;
mod tools_browser_phone;
mod tools_cmd;
mod tools_ext;
mod tools_pilot;
mod tools_web;
pub mod types;
mod web_search;

pub use types::*;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::sync::{broadcast, watch};
use uuid::Uuid;
use weft_core::{TurnCoordinator, TurnPhase};
use weft_memory::MemoryService;

pub struct AgentRuntime {
    memory: MemoryService,
    events_tx: broadcast::Sender<AgentEvent>,
    coordinator: Arc<Mutex<TurnCoordinator>>,
    cancel_tx: Arc<Mutex<Option<watch::Sender<bool>>>>,
}

impl AgentRuntime {
    pub fn new(memory: MemoryService) -> Self {
        let (events_tx, _) = broadcast::channel(4096);
        Self {
            memory,
            events_tx,
            coordinator: Arc::new(Mutex::new(TurnCoordinator::new())),
            cancel_tx: Arc::new(Mutex::new(None)),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<AgentEvent> {
        self.events_tx.subscribe()
    }

    pub fn turn_snapshot(&self) -> TurnCoordinator {
        self.coordinator.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn cancel_active_run(&self) -> bool {
        let requested = self
            .coordinator
            .lock()
            .map(|mut c| c.request_cancel())
            .unwrap_or(false);
        if let Ok(guard) = self.cancel_tx.lock() {
            if let Some(tx) = guard.as_ref() {
                let _ = tx.send(true);
            }
        }
        requested
    }

    pub fn steer_active_run(&self, text: String) -> Result<(), &'static str> {
        let id = format!("steer-{}", Uuid::new_v4().simple());
        self.coordinator
            .lock()
            .map_err(|_| "LOCK_ERROR")?
            .steer(id, text)
    }

    pub fn enqueue_turn(&self, text: String) -> Result<(), &'static str> {
        let id = format!("q-{}", Uuid::new_v4().simple());
        let now_ms = chrono::Utc::now().timestamp_millis();
        self.coordinator
            .lock()
            .map_err(|_| "LOCK_ERROR")?
            .enqueue(id, text, now_ms)
    }

    pub fn cancel_queued_turn(&self, queued_id: &str) -> Option<String> {
        self.coordinator
            .lock()
            .ok()
            .and_then(|mut c| c.cancel_queued(queued_id))
    }

    pub async fn run_turn(
        &self, owner_id: String, conversation_id: String, workspace_root: PathBuf,
        endpoint: ModelEndpoint, history: Vec<ChatMessage>, approval_mode: ApprovalMode,
    ) -> Result<String, AgentError> {
        self.run_turn_with_extras(owner_id, conversation_id, workspace_root, endpoint, history, approval_mode, TurnRunExtras::default()).await
    }

    pub async fn run_turn_with_extras(
        &self, owner_id: String, conversation_id: String, workspace_root: PathBuf,
        endpoint: ModelEndpoint, history: Vec<ChatMessage>, approval_mode: ApprovalMode, extras: TurnRunExtras,
    ) -> Result<String, AgentError> {
        self.run_turn_with_metrics(owner_id, conversation_id, workspace_root, endpoint, history, approval_mode, extras).await.map(|r| r.final_text)
    }

    /// Execute a multi-step streaming agent turn returning final text, step count, and real token usage.
    pub async fn run_turn_with_metrics(
        &self,
        owner_id: String,
        conversation_id: String,
        workspace_root: PathBuf,
        endpoint: ModelEndpoint,
        mut history: Vec<ChatMessage>,
        approval_mode: ApprovalMode,
        extras: TurnRunExtras,
    ) -> Result<TurnResult, AgentError> {
        let run_id = format!("run-{}", Uuid::new_v4().simple());
        {
            let mut coord = self
                .coordinator
                .lock()
                .map_err(|_| AgentError::Llm("lock poisoned".into()))?;
            if !coord.start_run(run_id.clone()) {
                return Err(AgentError::Llm("another run is already active".into()));
            }
        }

        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        if let Ok(mut guard) = self.cancel_tx.lock() {
            *guard = Some(cancel_tx);
        }

        let _ = self.events_tx.send(AgentEvent::RunStarted {
            run_id: run_id.clone(),
            conversation_id: conversation_id.clone(),
        });

        if let Some(ref dd) = extras.data_dir {
            mcp::ensure_default_mcp_file(dd);
            skills::ensure_starter_skills(dd);
        }
        let skill_prompt = skills::catalog_prompt_section(
            extras.data_dir.as_deref(),
            Some(&workspace_root),
        );
        if !skill_prompt.is_empty() {
            if let Some(sys) = history.first_mut().filter(|m| m.role == "system") {
                if !sys.content.contains("## Available Local Skills") {
                    sys.content.push_str(&skill_prompt);
                }
            }
        }
        let mcp_tools = mcp::discover_all_tools(
            extras.data_dir.as_deref(),
            Some(&workspace_root),
        )
        .await;
        // Deferred MCP tool discovery: keep tools JSON lean on local/35B models when >6 MCP tools exist.
        const DIRECT_MCP_SCHEMA_CAP: usize = 6;
        let tool_defs = if mcp_tools.len() <= DIRECT_MCP_SCHEMA_CAP {
            tools::tool_definitions_json_with_mcp(&mcp_tools)
        } else {
            let mut grouped: std::collections::BTreeMap<&str, Vec<&str>> =
                std::collections::BTreeMap::new();
            for mt in &mcp_tools {
                grouped.entry(&mt.server).or_default().push(&mt.tool_name);
            }
            let mut deferred = String::from(
                "\n\n## Deferred External MCP Tools (call via `mcp_call` or `mcp__<server>__<tool>`; run `mcp_list_servers` for schemas)\n",
            );
            for (srv, names) in grouped {
                deferred.push_str(&format!("- mcp__{srv}__: {}\n", names.join(", ")));
            }
            if let Some(sys) = history.first_mut().filter(|m| m.role == "system") {
                if !sys.content.contains("## Deferred External MCP Tools") {
                    sys.content.push_str(&deferred);
                }
            }
            tools::tool_definitions_json_with_mcp(&[])
        };
        weft_pilot::observe_diff::reset_observe_cache();

        let tool_ctx = tools::ToolContext {
            owner_id: owner_id.clone(),
            conversation_id: conversation_id.clone(),
            workspace_root,
            memory: self.memory.clone(),
            db: extras.db,
            data_dir: extras.data_dir,
            approval_mode,
            approval_decider: extras.approval_decider,
            phone_handler: extras.phone_handler,
            browser_panel_handler: extras.browser_panel_handler,
            mcp_tools,
            endpoint: Some(endpoint.clone()),
            is_subagent: false,
            cancel_rx: Some(cancel_rx.clone()),
            events_tx: Some(self.events_tx.clone()),
            run_id: Some(run_id.clone()),
        };
        let mut final_text = String::new();
        let mut fallback_text = String::new();
        let mut last_reasoning = String::new();
        let mut last_reasoning_ms = 0u64;
        let mut completed_cleanly = false;
        let mut steps = 0usize;
        let mut tool_calls_count = 0usize;
        let mut next_milestone = 12usize;
        let mut max_steps = 48usize;
        let mut last_batch_sig = String::new();
        let mut repeated_batches = 0usize;
        let mut cancelled = false;
        let mut usage = TurnUsage::default();

        let take_pending_steer = || {
            self.coordinator.lock().ok().and_then(|mut c| {
                if c.phase == TurnPhase::Steering {
                    c.cancel_steer()
                } else {
                    None
                }
            })
        };

        let result: Result<TurnResult, AgentError> = async {
            while steps < max_steps {
                if *cancel_rx.borrow() {
                    cancelled = true;
                    return Err(AgentError::Cancelled);
                }

                // Check for pending mid-run steer injection before starting the next LLM step
                if let Some(st) = take_pending_steer() {
                    let _ = self.events_tx.send(AgentEvent::Steered {
                        run_id: run_id.clone(),
                        text: st.clone(),
                    });
                    history.push(ChatMessage {
                        role: "user".to_string(),
                        content: format!("[User mid-run steer]: {st}"),
                        ..Default::default()
                    });
                }

                steps += 1;
                compaction::compact_history_if_needed(&mut history, 42_000);
                let step_out = llm::stream_completion(
                    &endpoint,
                    &history,
                    &tool_defs,
                    &run_id,
                    &self.events_tx,
                    &mut cancel_rx,
                )
                .await?;
                accumulate_step_usage(&mut usage, &step_out);

                if !step_out.text.is_empty() {
                    fallback_text = step_out.text.clone();
                }
                if !step_out.reasoning.trim().is_empty() {
                    last_reasoning = step_out.reasoning.clone();
                    last_reasoning_ms = step_out.elapsed_ms.max(100);
                } else if step_out.tool_calls.is_empty() {
                    last_reasoning.clear();
                    last_reasoning_ms = 0;
                }

                if step_out.tool_calls.is_empty() {
                    if !step_out.text.is_empty() {
                        final_text = step_out.text.clone();
                    }
                    // If a mid-stream steer arrived while the model was generating text, continue smoothly!
                    if let Some(st) = take_pending_steer() {
                        if !step_out.text.is_empty() {
                            history.push(ChatMessage {
                                role: "assistant".to_string(),
                                content: step_out.text,
                                ..Default::default()
                            });
                        }
                        let _ = self.events_tx.send(AgentEvent::Steered {
                            run_id: run_id.clone(),
                            text: st.clone(),
                        });
                        history.push(ChatMessage {
                            role: "user".to_string(),
                            content: format!("[User mid-run steer]: {st}"),
                            ..Default::default()
                        });
                        let _ = self.events_tx.send(AgentEvent::TextDelta {
                            run_id: run_id.clone(),
                            delta: "\n\n".to_string(),
                        });
                        continue;
                    }
                    completed_cleanly = true;
                    break;
                }

                if !step_out.tool_calls.is_empty() {
                    last_reasoning.clear();
                    last_reasoning_ms = 0;
                }
                if step_out.tool_calls.iter().any(|tc| {
                    tc.name.starts_with("desktop_")
                        || matches!(tc.name.as_str(), "browser" | "open_app" | "run_command" | "pty_terminal" | "load_skill" | "mcp_call" | "read_file" | "search_files")
                }) {
                    max_steps = 72;
                }
                let batch_sig: String = step_out.tool_calls.iter().map(|tc| format!("{}:{}", tc.name, tc.arguments.trim())).collect::<Vec<_>>().join("|");
                if batch_sig == last_batch_sig { repeated_batches += 1; } else { last_batch_sig = batch_sig; repeated_batches = 0; }

                // Append assistant intent (including OpenAI tool_calls array) + execute each requested native tool
                let tc_json: Vec<serde_json::Value> = step_out
                    .tool_calls
                    .iter()
                    .map(|tc| {
                        serde_json::json!({
                            "id": tc.id,
                            "type": "function",
                            "function": {
                                "name": tc.name,
                                "arguments": tc.arguments,
                            }
                        })
                    })
                    .collect();
                history.push(ChatMessage {
                    role: "assistant".to_string(),
                    content: step_out.text,
                    tool_calls: Some(tc_json),
                    ..Default::default()
                });

                let mut captured_vision_images: Vec<String> = Vec::new();
                for tc in step_out.tool_calls {
                    tool_calls_count += 1;
                    if *cancel_rx.borrow() {
                        cancelled = true;
                        return Err(AgentError::Cancelled);
                    }
                    let summary = compaction::sanitize_args_for_event(&tc.name, &tc.arguments);
                    let _ = self.events_tx.send(AgentEvent::ToolStarted {
                        run_id: run_id.clone(),
                        tool: tc.name.clone(),
                        args_summary: summary,
                    });

                    let exec_res = tools::execute_tool_rich(&tool_ctx, &tc.name, &tc.arguments).await;
                    let (ok, out_obj) = match exec_res {
                        Ok(o) => (true, o),
                        Err(e) => (
                            false,
                            tools::ToolOutput {
                                text: format!("ERROR: {e}"),
                                file_path: None,
                                image_path: None,
                                image_data_url: None,
                                is_output_artifact: false,
                            },
                        ),
                    };
                    if let Some(data_url) = out_obj.image_data_url {
                        captured_vision_images.push(data_url);
                    }
                    let bounded_text = compaction::truncate_tool_output(&out_obj.text, 16_000);
                    let preview: String = bounded_text.chars().take(4_000).collect();
                    let _ = self.events_tx.send(AgentEvent::ToolFinished {
                        run_id: run_id.clone(),
                        tool: tc.name.clone(),
                        ok,
                        preview,
                        file_path: out_obj.file_path,
                        image_path: out_obj.image_path,
                        is_output_artifact: out_obj.is_output_artifact,
                    });

                    history.push(ChatMessage {
                        role: "tool".to_string(),
                        content: bounded_text,
                        tool_call_id: Some(tc.id),
                        name: Some(tc.name),
                        ..Default::default()
                    });
                }

                // If a tool returned a visual screenshot/image, attach it as multimodal context for the next LLM step
                if !captured_vision_images.is_empty() {
                    history.push(ChatMessage {
                        role: "user".to_string(),
                        content: "[System: attached image/screenshot from the tool call above. Inspect it carefully and continue.]".to_string(),
                        images: Some(captured_vision_images),
                        ..Default::default()
                    });
                }
                if repeated_batches >= 2 {
                    history.push(ChatMessage {
                        role: "user".to_string(),
                        content: "[System: identical tool call repeated 3 times. Change strategy, inspect the error, or summarize truthfully.]".to_string(),
                        ..Default::default()
                    });
                    repeated_batches = 0;
                }
                compaction::maybe_inject_milestone_nudge(
                    &mut history,
                    tool_calls_count,
                    &mut next_milestone,
                    max_steps,
                );
            }
            if !completed_cleanly {
                history.push(ChatMessage {
                    role: "user".to_string(),
                    content: "[System: maximum tool step budget reached for this turn. Do not call more tools. Concisely and truthfully summarize what was completed, where it blocked, and the recommended next step in the user's language.]".to_string(),
                    ..Default::default()
                });
                compaction::prune_old_images(&mut history, 1);
                if let Ok(wrap) = llm::stream_completion(&endpoint, &history, &serde_json::json!([]), &run_id, &self.events_tx, &mut cancel_rx).await {
                    accumulate_step_usage(&mut usage, &wrap);
                    if !wrap.text.trim().is_empty() {
                        final_text = wrap.text;
                    }
                    if !wrap.reasoning.trim().is_empty() {
                        last_reasoning = wrap.reasoning;
                        last_reasoning_ms = wrap.elapsed_ms.max(100);
                    }
                }
            }
            if final_text.is_empty() {
                final_text = fallback_text;
            }
            Ok(TurnResult {
                final_text: final_text.clone(),
                final_thinking: last_reasoning.clone(),
                final_thinking_ms: last_reasoning_ms,
                steps: tool_calls_count.max(1),
                usage: usage.clone(),
            })
        }
        .await;

        if let Ok(mut guard) = self.cancel_tx.lock() {
            *guard = None;
        }
        weft_pilot::observe_diff::reset_observe_cache();
        if let Ok(mut coord) = self.coordinator.lock() {
            let _ = coord.finish_run(cancelled || matches!(result, Err(AgentError::Cancelled)));
        }

        match &result {
            Ok(tr) => {
                let _ = self.events_tx.send(AgentEvent::RunFinished {
                    run_id,
                    final_text: tr.final_text.clone(),
                    steps: tr.steps,
                });
            }
            Err(AgentError::Cancelled) => {
                let _ = self.events_tx.send(AgentEvent::RunCancelled { run_id });
            }
            Err(e) => {
                let _ = self.events_tx.send(AgentEvent::RunError {
                    run_id,
                    message: e.to_string(),
                });
            }
        }
        result
    }
}

fn accumulate_step_usage(usage: &mut TurnUsage, step: &llm::StepCompletion) {
    usage.prompt_tokens += step.prompt_tokens;
    usage.completion_tokens += step.completion_tokens;
    usage.total_tokens += step.total_tokens;
    usage.cached_tokens += step.cached_tokens;
    usage.reasoning_tokens += step.reasoning_tokens;
    usage.last_prompt_tokens = step.prompt_tokens;
    usage.elapsed_ms += step.elapsed_ms;
    usage.ttft_ms += step.ttft_ms;
    usage.decode_ms += step.decode_ms;
    usage.draft_total += step.draft_total;
    usage.draft_accepted += step.draft_accepted;
    if let Some(ds) = step.decode_tok_s {
        usage.decode_tok_s = Some(ds);
    }
    if let Some(ps) = step.prompt_tok_s {
        usage.prompt_tok_s = Some(ps);
    }
}
