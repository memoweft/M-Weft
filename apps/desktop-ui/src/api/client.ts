import type {
  ApprovalDecisionRequest,
  CapsuleControlRequest,
  CapsuleStateSnapshot,
  HealthResponse,
  SpeechTranscribeResponse,
  TurnCommandRequest,
  VoiceSynthesizeResponse,
} from './contracts.generated';

async function parseJson<T>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function fetchHealth(): Promise<HealthResponse | null> {
  try {
    const res = await fetch('/personal/v1/health', { cache: 'no-store' });
    if (!res.ok) return null;
    return await parseJson<HealthResponse>(res);
  } catch {
    return null;
  }
}

export async function fetchCapsuleState(): Promise<CapsuleStateSnapshot | null> {
  try {
    const res = await fetch('/personal/v1/capsule/state', { cache: 'no-store' });
    if (!res.ok) return null;
    return await parseJson<CapsuleStateSnapshot>(res);
  } catch {
    return null;
  }
}

export interface CapsuleControlResult {
  readonly ok?: boolean;
  readonly pinned?: boolean;
  readonly expanded?: boolean;
  readonly visible?: boolean;
  readonly result?: {
    readonly pinned?: boolean;
    readonly expanded?: boolean;
    readonly visible?: boolean;
  };
}

export async function postCapsuleControl(
  request: CapsuleControlRequest,
): Promise<CapsuleControlResult | null> {
  try {
    const res = await fetch('/personal/v1/capsule/control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    return await parseJson<CapsuleControlResult>(res);
  } catch {
    return null;
  }
}

export async function postTurnCommand(request: TurnCommandRequest): Promise<boolean> {
  try {
    const res = await fetch('/personal/v1/commands', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function postApprovalDecision(
  sessionId: string,
  approvalId: string,
  request: ApprovalDecisionRequest,
): Promise<boolean> {
  try {
    const url = `/personal/v1/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface TranscribeAudioOptions {
  readonly audioBase64: string;
  readonly language?: string;
  readonly continuous?: boolean;
  readonly partial: boolean;
  readonly llmPolish: boolean;
  readonly sessionId?: string;
}

export async function postSpeechTranscribe(
  options: TranscribeAudioOptions,
): Promise<SpeechTranscribeResponse | null> {
  try {
    const res = await fetch('/personal/v1/speech/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        audioBase64: options.audioBase64,
        language: options.language ?? 'zh',
        continuous: options.continuous,
        partial: options.partial,
        llmPolish: options.llmPolish,
        sessionId: options.sessionId ?? '',
      }),
    });
    if (!res.ok) return null;
    return await parseJson<SpeechTranscribeResponse>(res);
  } catch {
    return null;
  }
}

export async function postVoiceSynthesize(
  text: string,
  voiceId = 'xiaoxiao-natural',
  speed = 1.04,
): Promise<VoiceSynthesizeResponse | null> {
  try {
    const res = await fetch('/personal/v1/voice/synthesize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voiceId, speed }),
    });
    if (!res.ok) return null;
    return await parseJson<VoiceSynthesizeResponse>(res);
  } catch {
    return null;
  }
}
