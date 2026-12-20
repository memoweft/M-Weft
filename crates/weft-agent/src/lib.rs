//! Pure-Rust AI Agent Engine (replaces Node.js DSH runtime).
//! Includes OpenAI-compatible & Anthropic-compatible SSE streaming, native tool suite
//! (files, ignore-aware regex search, shell commands, in-process memory, in-process Win32 pilot),
//! approval policy gate, and non-deadlocking TurnCoordinator interrupt/steer/queue control.

pub mod llm;
pub mod tools;

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use thiserror::Error;
use tokio::sync::{broadcast, watch};
use uuid::Uuid;
use weft_core::{TurnCoordinator, TurnPhase};
use weft_memory::MemoryService;

#[derive(Debug, Error)]
pub enum AgentError {
    #[error("llm error: {0}")]
    Llm(String),
    #[error("tool error: {0}")]
    Tool(String),
    #[error("run cancelled")]
    Cancelled,
    #[error("approval denied for tool: {0}")]
    ApprovalDenied(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalMode {
    AllowAll,
    AskDestructive,
    DenyAll,
}

impl Default for ApprovalMode {
    fn default() -> Self {
        Self::AskDestructive
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelEndpoint {
    pub protocol: String, // "openai" | "anthropic"
    pub base_url: String,
    pub api_key: String,
    pub model: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<serde_json::Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentEvent {
    RunStarted { run_id: String, conversation_id: String },
    ThinkingDelta { run_id: String, delta: String },
    TextDelta { run_id: String, delta: String },
    ToolStarted { run_id: String, tool: String, args_summary: String },
    ToolFinished { run_id: String, tool: String, ok: bool, preview: String },
    Steered { run_id: String, text: String },
    RunFinished { run_id: String, final_text: String, steps: usize },
    RunCancelled { run_id: String },
    RunError { run_id: String, message: String },
}

pub struct AgentRuntime {
    memory: MemoryService,
    events_tx: broadcast::Sender<AgentEvent>,
    coordinator: Arc<Mutex<TurnCoordinator>>,
    cancel_tx: Arc<Mutex<Option<watch::Sender<bool>>>>,
}

impl AgentRuntime {
    pub fn new(memory: MemoryService) -> Self {
        let (events_tx, _) = broadcast::channel(512);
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

    /// Execute a multi-step streaming agent turn with native tool calling, instant cancellation,
    /// and mid-run steer injection between steps.
    pub async fn run_turn(
        &self,
        owner_id: String,
        conversation_id: String,
        workspace_root: PathBuf,
        endpoint: ModelEndpoint,
        mut history: Vec<ChatMessage>,
        approval_mode: ApprovalMode,
    ) -> Result<String, AgentError> {
        let run_id = format!("run-{}", Uuid::new_v4().simple());
        {
            let mut coord = self.coordinator.lock().map_err(|_| AgentError::Llm("lock poisoned".into()))?;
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

        let tool_ctx = tools::ToolContext {
            owner_id: owner_id.clone(),
            workspace_root,
            memory: self.memory.clone(),
            approval_mode,
        };
        let tool_defs = tools::tool_definitions_json();
        let mut final_text = String::new();
        let mut steps = 0usize;
        let max_steps = 16usize;
        let mut cancelled = false;

        let result: Result<String, AgentError> = async {
            while steps < max_steps {
                if *cancel_rx.borrow() {
                    cancelled = true;
                    return Err(AgentError::Cancelled);
                }

                // Check for pending mid-run steer injection before starting the next LLM step
                let steer_msg = self.coordinator.lock().ok().and_then(|mut c| {
                    if c.phase == TurnPhase::Steering {
                        c.cancel_steer()
                    } else {
                        None
                    }
                });
                if let Some(st) = steer_msg {
                    let _ = self.events_tx.send(AgentEvent::Steered {
                        run_id: run_id.clone(),
                        text: st.clone(),
                    });
                    history.push(ChatMessage {
                        role: "user".to_string(),
                        content: format!("【用户实时插话】{st}"),
                        tool_call_id: None,
                        name: None,
                        tool_calls: None,
                    });
                }

                steps += 1;
                let step_out = llm::stream_completion(
                    &endpoint,
                    &history,
                    &tool_defs,
                    &run_id,
                    &self.events_tx,
                    &mut cancel_rx,
                )
                .await?;

                if !step_out.text.is_empty() {
                    final_text = step_out.text.clone();
                }

                if step_out.tool_calls.is_empty() {
                    break;
                }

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
                    tool_call_id: None,
                    name: None,
                    tool_calls: Some(tc_json),
                });

                for tc in step_out.tool_calls {
                    if *cancel_rx.borrow() {
                        cancelled = true;
                        return Err(AgentError::Cancelled);
                    }
                    let summary: String = tc.arguments.chars().take(120).collect();
                    let _ = self.events_tx.send(AgentEvent::ToolStarted {
                        run_id: run_id.clone(),
                        tool: tc.name.clone(),
                        args_summary: summary,
                    });

                    let exec_res = tools::execute_tool(&tool_ctx, &tc.name, &tc.arguments).await;
                    let (ok, output) = match exec_res {
                        Ok(out) => (true, out),
                        Err(e) => (false, format!("ERROR: {e}")),
                    };
                    let preview: String = output.chars().take(180).collect();
                    let _ = self.events_tx.send(AgentEvent::ToolFinished {
                        run_id: run_id.clone(),
                        tool: tc.name.clone(),
                        ok,
                        preview,
                    });

                    history.push(ChatMessage {
                        role: "tool".to_string(),
                        content: output,
                        tool_call_id: Some(tc.id),
                        name: Some(tc.name),
                        tool_calls: None,
                    });
                }
            }
            Ok(final_text.clone())
        }
        .await;

        if let Ok(mut guard) = self.cancel_tx.lock() {
            *guard = None;
        }
        if let Ok(mut coord) = self.coordinator.lock() {
            let _ = coord.finish_run(cancelled || matches!(result, Err(AgentError::Cancelled)));
        }

        match &result {
            Ok(txt) => {
                let _ = self.events_tx.send(AgentEvent::RunFinished {
                    run_id,
                    final_text: txt.clone(),
                    steps,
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
