//! Canonical Rust-to-TypeScript wire contracts for M-Weft `/personal/v1/*` APIs.
//!
//! `cargo test -p weft-core` verifies that `apps/desktop-ui/src/api/contracts.generated.ts`
//! stays byte-for-byte synchronized with these Rust types. Run with
//! `MWEFT_UPDATE_TS_CONTRACTS=1 cargo test -p weft-core` to regenerate after schema changes.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    pub status: String,
    pub engine: String,
    pub version: String,
    pub pid: u32,
    pub uptime_ms: u64,
    pub node_runtime: bool,
    pub python_runtime: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountAvatarDto {
    pub mime_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountProfileDto {
    pub owner_id: String,
    pub username: String,
    pub display_name: String,
    #[serde(default)]
    pub avatar: Option<AccountAvatarDto>,
    #[serde(default)]
    pub time_zone: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CapsulePhase {
    Idle,
    Thinking,
    Replying,
    Tool,
    Desktop,
    Browser,
    Approval,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapsulePendingApproval {
    pub approval_id: String,
    pub session_id: String,
    #[serde(default)]
    pub chat_id: Option<String>,
    pub tool_name: String,
    pub reason: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapsuleStateSnapshot {
    pub active: bool,
    #[serde(default)]
    pub running: bool,
    pub phase: CapsulePhase,
    #[serde(default)]
    pub is_desktop_or_browser: bool,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub chat_id: Option<String>,
    pub session_title: String,
    #[serde(default)]
    pub active_tool: Option<String>,
    pub status_text: String,
    pub detail_text: String,
    #[serde(default)]
    pub latest_user_message: String,
    #[serde(default)]
    pub latest_reply: String,
    #[serde(default)]
    pub pending_approval: Option<CapsulePendingApproval>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapsuleControlRequest {
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expanded: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummaryDto {
    pub session_id: String,
    #[serde(default)]
    pub chat_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub host_id: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub unread: bool,
    #[serde(default)]
    pub temporary: bool,
    #[serde(default)]
    pub memory_mode: Option<String>,
    #[serde(default)]
    pub approval_mode: Option<String>,
    #[serde(default)]
    pub model_profile_id: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummaryDto {
    pub project_id: String,
    pub name: String,
    #[serde(default)]
    pub root_path: Option<String>,
    #[serde(default)]
    pub path_hint: Option<String>,
    #[serde(default)]
    pub instructions: Option<String>,
    #[serde(default)]
    pub permission: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepThinkingConfigDto {
    pub supported: bool,
    pub efforts: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCapabilitiesDto {
    pub thinking: bool,
    pub vision: bool,
    pub tools: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelOptionDto {
    pub id: String,
    pub model_id: String,
    pub profile_id: String,
    pub name: String,
    pub enabled: bool,
    pub available: bool,
    pub supports_thinking: bool,
    pub supports_vision: bool,
    pub deep_thinking: DeepThinkingConfigDto,
    pub capabilities: ModelCapabilitiesDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelServiceDto {
    pub service_id: String,
    pub name: String,
    pub provider: String,
    pub base_url: String,
    pub has_api_key: bool,
    pub models: Vec<ModelOptionDto>,
    #[serde(default)]
    pub selected_model_id: Option<String>,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEventEnvelope {
    pub seq: i64,
    #[serde(rename = "type")]
    pub event_type: String,
    pub session_id: String,
    #[serde(default)]
    pub chat_id: Option<String>,
    pub at: String,
    pub data: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnCommandRequest {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecisionRequest {
    pub outcome: String,
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySummaryDto {
    pub turns: u32,
    pub steps: u32,
    #[serde(default)]
    pub tokens_per_second: Option<f64>,
    #[serde(default)]
    pub input_tokens: Option<u64>,
    #[serde(default)]
    pub output_tokens: Option<u64>,
    #[serde(default)]
    pub cached_tokens: Option<u64>,
    #[serde(default)]
    pub context_percent: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceConfigDto {
    pub enabled: bool,
    pub auto_speak: bool,
    pub voice_id: String,
    pub speed: f64,
    #[serde(default)]
    pub input_device_id: Option<String>,
    #[serde(default)]
    pub output_device_id: Option<String>,
}

/// Deterministic Strict TypeScript contract generator directly tied to `crates/weft-core/src/contracts.rs`.
pub fn render_typescript_contracts() -> String {
    r#"/* eslint-disable */
// AUTO-GENERATED from crates/weft-core/src/contracts.rs
// Do NOT hand-edit. Regenerate via:
//   MWEFT_UPDATE_TS_CONTRACTS=1 cargo test -p weft-core typescript_contracts_stay_in_sync

export interface HealthResponse {
  readonly ok: boolean;
  readonly status: string;
  readonly engine: string;
  readonly version: string;
  readonly pid: number;
  readonly uptimeMs: number;
  readonly nodeRuntime: boolean;
  readonly pythonRuntime: boolean;
}

export interface AccountAvatarDto {
  readonly mimeType: string;
  readonly dataBase64: string;
}

export interface AccountProfileDto {
  readonly ownerId: string;
  readonly username: string;
  readonly displayName: string;
  readonly avatar?: AccountAvatarDto | null;
  readonly timeZone?: string | null;
}

export type CapsulePhase =
  | 'idle'
  | 'thinking'
  | 'replying'
  | 'tool'
  | 'desktop'
  | 'browser'
  | 'approval';

export interface CapsulePendingApproval {
  readonly approvalId: string;
  readonly sessionId: string;
  readonly chatId?: string | null;
  readonly toolName: string;
  readonly reason: string;
  readonly createdAt: string;
}

export interface CapsuleStateSnapshot {
  readonly active: boolean;
  readonly running?: boolean;
  readonly phase: CapsulePhase;
  readonly isDesktopOrBrowser?: boolean;
  readonly sessionId?: string | null;
  readonly chatId?: string | null;
  readonly sessionTitle: string;
  readonly activeTool?: string | null;
  readonly statusText: string;
  readonly detailText: string;
  readonly latestUserMessage?: string;
  readonly latestReply?: string;
  readonly pendingApproval?: CapsulePendingApproval | null;
  readonly updatedAt: string;
}

export interface CapsuleControlRequest {
  readonly action: 'status' | 'resize' | 'pin' | 'drag' | 'recenter' | 'focus_main' | 'hide' | 'show' | 'toggle';
  readonly expanded?: boolean;
  readonly height?: number;
  readonly pinned?: boolean;
}

export interface SessionSummaryDto {
  readonly sessionId: string;
  readonly chatId?: string | null;
  readonly title: string;
  readonly kind?: string | null;
  readonly projectId?: string | null;
  readonly hostId?: string | null;
  readonly pinned?: boolean;
  readonly archived?: boolean;
  readonly running?: boolean;
  readonly unread?: boolean;
  readonly temporary?: boolean;
  readonly memoryMode?: string | null;
  readonly approvalMode?: string | null;
  readonly modelProfileId?: string | null;
  readonly updatedAt?: string | null;
  readonly createdAt?: string | null;
}

export interface ProjectSummaryDto {
  readonly projectId: string;
  readonly name: string;
  readonly rootPath?: string | null;
  readonly pathHint?: string | null;
  readonly instructions?: string | null;
  readonly permission?: string | null;
}

export interface DeepThinkingConfigDto {
  readonly supported: boolean;
  readonly efforts: readonly string[];
}

export interface ModelCapabilitiesDto {
  readonly thinking: boolean;
  readonly vision: boolean;
  readonly tools: boolean;
}

export interface ModelOptionDto {
  readonly id: string;
  readonly modelId: string;
  readonly profileId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly available: boolean;
  readonly supportsThinking: boolean;
  readonly supportsVision: boolean;
  readonly deepThinking: DeepThinkingConfigDto;
  readonly capabilities: ModelCapabilitiesDto;
}

export interface ModelServiceDto {
  readonly serviceId: string;
  readonly name: string;
  readonly provider: string;
  readonly baseUrl: string;
  readonly hasApiKey: boolean;
  readonly models: readonly ModelOptionDto[];
  readonly selectedModelId?: string | null;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SessionEventEnvelope {
  readonly seq: number;
  readonly type: string;
  readonly sessionId: string;
  readonly chatId?: string | null;
  readonly at: string;
  readonly data: Record<string, unknown>;
}

export interface TurnCommandRequest {
  readonly kind: 'session.message' | 'session.cancel' | 'session.steer' | 'session.queue';
  readonly sessionId?: string;
  readonly text?: string;
  readonly intent?: 'normal' | 'steer' | 'queue';
  readonly requestId?: string;
}

export interface ApprovalDecisionRequest {
  readonly outcome: 'allowed-once' | 'allowed-session' | 'rejected';
  readonly requestId: string;
}

export interface TelemetrySummaryDto {
  readonly turns: number;
  readonly steps: number;
  readonly tokensPerSecond?: number | null;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cachedTokens?: number | null;
  readonly contextPercent?: number | null;
}

export interface VoiceConfigDto {
  readonly enabled: boolean;
  readonly autoSpeak: boolean;
  readonly voiceId: string;
  readonly speed: number;
  readonly inputDeviceId?: string | null;
  readonly outputDeviceId?: string | null;
}

export interface SpeechTranscribeResponse {
  readonly ok?: boolean;
  readonly text?: string;
  readonly error?: string;
}

export interface VoiceSynthesizeResponse {
  readonly ok?: boolean;
  readonly audioBase64?: string;
  readonly contentType?: string;
}
"#
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn contracts_serde_round_trip() {
        let cap = CapsuleStateSnapshot {
            active: true,
            running: true,
            phase: CapsulePhase::Tool,
            is_desktop_or_browser: true,
            session_id: Some("sess-1".into()),
            chat_id: Some("chat-1".into()),
            session_title: "M-Weft".into(),
            active_tool: Some("run_command".into()),
            status_text: "正在执行命令".into(),
            detail_text: "cargo test".into(),
            latest_user_message: "跑一下测试".into(),
            latest_reply: "".into(),
            pending_approval: None,
            updated_at: "2026-12-21T00:00:00Z".into(),
        };
        let encoded = serde_json::to_value(&cap).expect("serialize capsule snapshot");
        assert_eq!(encoded["phase"], "tool");
        assert_eq!(encoded["sessionTitle"], "M-Weft");
        assert_eq!(encoded["isDesktopOrBrowser"], true);
        let decoded: CapsuleStateSnapshot =
            serde_json::from_value(encoded).expect("deserialize capsule snapshot");
        assert_eq!(decoded, cap);
    }

    #[test]
    fn typescript_contracts_stay_in_sync() {
        let generated = render_typescript_contracts();
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let ts_path = manifest_dir
            .join("..")
            .join("..")
            .join("apps")
            .join("desktop-ui")
            .join("src")
            .join("api")
            .join("contracts.generated.ts");

        if std::env::var("MWEFT_UPDATE_TS_CONTRACTS").as_deref() == Ok("1") {
            if let Some(parent) = ts_path.parent() {
                std::fs::create_dir_all(parent).expect("create ts api dir");
            }
            std::fs::write(&ts_path, &generated).expect("write contracts.generated.ts");
            return;
        }

        if ts_path.is_file() {
            let existing = std::fs::read_to_string(&ts_path)
                .expect("read contracts.generated.ts")
                .replace("\r\n", "\n");
            assert_eq!(
                existing, generated,
                "apps/desktop-ui/src/api/contracts.generated.ts is out of sync with crates/weft-core/src/contracts.rs; run MWEFT_UPDATE_TS_CONTRACTS=1 cargo test -p weft-core typescript_contracts_stay_in_sync"
            );
        }
    }
}
