/* eslint-disable */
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
