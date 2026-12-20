use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryLayer {
    Profile,
    Episode,
    Task,
}

impl MemoryLayer {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Profile => "profile",
            Self::Episode => "episode",
            Self::Task => "task",
        }
    }

    pub fn from_str_opt(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "profile" => Some(Self::Profile),
            "episode" => Some(Self::Episode),
            "task" => Some(Self::Task),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RetentionStage {
    Pinned,
    Active,
    Fading,
    Dormant,
}

impl RetentionStage {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pinned => "pinned",
            Self::Active => "active",
            Self::Fading => "fading",
            Self::Dormant => "dormant",
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySource {
    pub session_id: Option<String>,
    pub session_title: Option<String>,
    pub message_id: Option<String>,
    pub channel: String,
    pub captured_at: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryLifecycle {
    pub invalid_at: Option<String>,
    pub archived_at: Option<String>,
    pub muted_at: Option<String>,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRevision {
    pub version: u32,
    pub text: String,
    pub updated_at: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryItem {
    pub id: String,
    pub kind: String,
    pub layer: MemoryLayer,
    pub origin: String,
    pub topic: String,
    pub topic_key: String,
    pub domain: String,
    pub title: String,
    pub text: String,
    #[serde(default)]
    pub user_quote: String,
    #[serde(default)]
    pub assistant_outcome: String,
    pub version: u32,
    #[serde(default)]
    pub revisions: Vec<MemoryRevision>,
    #[serde(default)]
    pub tags: Vec<String>,
    pub pinned: bool,
    pub muted: bool,
    pub expired: bool,
    pub secret: bool,
    pub status: String,
    pub current_state: String,
    pub created_at: String,
    pub updated_at: String,
    pub occurred_at: String,
    pub expires_at: Option<String>,
    pub last_accessed_at: Option<String>,
    pub recall_count: u32,
    pub stability_days: f64,
    pub confidence: f64,
    pub recency: f64,
    pub strength: f64,
    pub retention_stage: RetentionStage,
    pub agent_note: Option<String>,
    pub source: MemorySource,
    pub lifecycle: MemoryLifecycle,
    pub source_count: u32,
    #[serde(default)]
    pub source_conversation_ids: Vec<String>,
    #[serde(default)]
    pub links: Vec<String>,
}

impl MemoryItem {
    pub fn composite_key(&self) -> String {
        format!("{}:{}", self.kind, self.id)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionStats {
    pub total_count: usize,
    pub active_count: usize,
    pub fading_count: usize,
    pub dormant_count: usize,
    pub pinned_count: usize,
    pub companion_days: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryPortrait {
    pub bullets: Vec<String>,
    pub updated_at: Option<String>,
    pub manual: bool,
    pub fingerprint: Option<String>,
    #[serde(default)]
    pub source_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidationConfig {
    pub enabled: bool,
    pub window_mode: String, // idle_30m | night_02_05 | night_23_06
    pub auto_polish: bool,
    pub auto_merge: bool,
    pub auto_clean_noise: bool,
    pub archive_only: bool,
}

impl Default for ConsolidationConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            window_mode: "idle_30m".to_string(),
            auto_polish: true,
            auto_merge: true,
            auto_clean_noise: true,
            archive_only: true,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidationStats {
    pub scanned: usize,
    pub polished: usize,
    pub merged: usize,
    pub archived: usize,
    pub dormant: usize,
    pub portrait_refreshed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidationLog {
    pub id: String,
    pub at: String,
    pub trigger: String,
    pub summary: String,
    pub stats: Option<ConsolidationStats>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidationState {
    pub config: ConsolidationConfig,
    pub last_run_at: Option<String>,
    pub logs: Vec<ConsolidationLog>,
    pub running: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupQueueItem {
    pub id: String,
    pub kind: String,
    pub target_id: String,
    pub status: String, // queued | running | awaiting_approval | failed_retryable | failed_terminal | succeeded
    pub text_preview: String,
    pub reason: String,
    pub delete_conversation_snippets: bool,
    pub attempts: u32,
    pub last_error_message: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupQueueSummary {
    pub total: usize,
    pub queued: usize,
    pub running: usize,
    pub awaiting_approval: usize,
    pub failed_retryable: usize,
    pub failed_terminal: usize,
    pub succeeded: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupQueueSnapshot {
    pub summary: CleanupQueueSummary,
    pub items: Vec<CleanupQueueItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySphereResponse {
    pub items: Vec<MemoryItem>,
    pub episodes: Vec<MemoryItem>,
    pub world_revision: u64,
    pub stats: CompanionStats,
    pub portrait: Option<MemoryPortrait>,
    pub consolidation: ConsolidationState,
    pub cleanup_queue: CleanupQueueSnapshot,
}
