//! Core types shared across `weft-agent` runtime, LLM streaming, tools, and subagents.

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;
use thiserror::Error;
use weft_storage::WeftDb;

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
    AskAlways,
    PlanOnly,
    DenyAll,
}

impl Default for ApprovalMode {
    fn default() -> Self {
        Self::AskDestructive
    }
}

pub type ApprovalDecider =
    Arc<dyn Fn(String, String) -> BoxFuture<'static, bool> + Send + Sync>;

pub type PhoneActionHandler =
    Arc<dyn Fn(String, serde_json::Value) -> BoxFuture<'static, Result<serde_json::Value, String>> + Send + Sync>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelEndpoint {
    pub protocol: String, // "openai" | "anthropic"
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    #[serde(default)]
    pub deep_thinking: bool,
    #[serde(default)]
    pub thinking_effort: String,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentEvent {
    RunStarted {
        run_id: String,
        conversation_id: String,
    },
    ThinkingDelta {
        run_id: String,
        delta: String,
    },
    TextDelta {
        run_id: String,
        delta: String,
    },
    ToolStarted {
        run_id: String,
        tool: String,
        args_summary: String,
    },
    ToolProgress {
        run_id: String,
        tool: String,
        live_line: String,
    },
    ToolFinished {
        run_id: String,
        tool: String,
        ok: bool,
        preview: String,
        file_path: Option<String>,
        image_path: Option<String>,
        is_output_artifact: bool,
    },
    Steered {
        run_id: String,
        text: String,
    },
    RunFinished {
        run_id: String,
        final_text: String,
        steps: usize,
    },
    RunCancelled {
        run_id: String,
    },
    RunError {
        run_id: String,
        message: String,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnUsage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    pub cached_tokens: u64,
    pub reasoning_tokens: u64,
    pub last_prompt_tokens: u64,
    pub elapsed_ms: u64,
    pub ttft_ms: u64,
    pub decode_ms: u64,
    pub prompt_tok_s: Option<f64>,
    pub decode_tok_s: Option<f64>,
    pub draft_total: u64,
    pub draft_accepted: u64,
}

#[derive(Debug, Clone, Default)]
pub struct TurnResult {
    pub final_text: String,
    pub final_thinking: String,
    pub final_thinking_ms: u64,
    pub steps: usize,
    pub usage: TurnUsage,
}

#[derive(Default)]
pub struct TurnRunExtras {
    pub db: Option<WeftDb>,
    pub data_dir: Option<PathBuf>,
    pub approval_decider: Option<ApprovalDecider>,
    pub phone_handler: Option<PhoneActionHandler>,
    pub browser_panel_handler: Option<PhoneActionHandler>,
}
