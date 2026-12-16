import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { durableWrite } from '../personal-access/store.mjs';
import { failure, plainObject } from '../personal-access/common.mjs';
import { cleanTextForSpeech, EDGE_VOICE_SPEAKERS } from './edge-tts.mjs';

const PHANTOM_FILLERS = new Set([
  '嗯', '嗯嗯', '呃', '呃呃', '啊', '啊啊', '哦', '噢', '唔', '诶', '哎', '哼', '哈',
  '字幕', '谢谢观看', '感谢观看', 'thankyou', 'thanksforwatching', 'um', 'uh', 'hmm',
]);

const STT_MODEL_HINT = /whisper|sensevoice|asr|stt|transcri|funasr|paraformer|teleasr/i;
const TTS_MODEL_HINT = /tts|speech|voice|cosy|fish|kokoro|index|sovits|bark|melotts/i;
const SAFE_MODEL_ID = /^[A-Za-z0-9._:/-]{0,160}$/;
const SAFE_VOICE_ID = /^[A-Za-z0-9._:/\u4e00-\u9fff-]{0,96}$/;

/** Normalize an OpenAI-compatible base URL cleanly to its `/v1` root. */
export function normalizeVoiceApiBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw failure('VOICE_API_URL_INVALID');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw failure('VOICE_API_URL_INVALID');
  }
  let cleanPath = parsed.pathname.replace(/\/+$/, '');
  cleanPath = cleanPath.replace(/\/(?:chat\/completions|audio\/transcriptions|audio\/speech|models|voices)$/i, '');
  if (!cleanPath || cleanPath === '/') cleanPath = '/v1';
  return `${parsed.protocol}//${parsed.host}${cleanPath}`;
}

/** Measure 20ms-frame speech energy across a 16 kHz mono PCM16 WAV buffer. */
export function evaluateWavSpeechActivity(wavBuffer) {
  const buf = Buffer.isBuffer(wavBuffer)
    ? wavBuffer
    : Buffer.from(wavBuffer.buffer, wavBuffer.byteOffset, wavBuffer.byteLength);
  if (buf.length <= 44) return { durationSec: 0, voicedFrames: 0, p90Rms: 0, hasSpeech: false };
  const sampleCount = Math.floor((buf.length - 44) / 2);
  const durationSec = sampleCount / 16_000;
  const frameSamples = 320; // 20 ms at 16 kHz
  const frameRmsList = [];
  let voicedFrames = 0;
  for (let start = 0; start + frameSamples <= sampleCount; start += frameSamples) {
    let sumSq = 0;
    for (let i = 0; i < frameSamples; i++) {
      const s = buf.readInt16LE(44 + (start + i) * 2) / 32768;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / frameSamples);
    frameRmsList.push(rms);
    if (rms >= 0.015) voicedFrames++;
  }
  if (!frameRmsList.length && sampleCount > 0) {
    let sumSq = 0;
    for (let i = 0; i < sampleCount; i++) {
      const s = buf.readInt16LE(44 + i * 2) / 32768;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / sampleCount);
    frameRmsList.push(rms);
    if (rms >= 0.015) voicedFrames++;
  }
  frameRmsList.sort((a, b) => a - b);
  const p90Rms = frameRmsList.length ? frameRmsList[Math.min(frameRmsList.length - 1, Math.floor(frameRmsList.length * 0.9))] : 0;
  return {
    durationSec,
    voicedFrames,
    p90Rms,
    hasSpeech: voicedFrames >= 6 && p90Rms >= 0.015,
  };
}

/** Suppress single-filler ASR hallucinations produced on silence or low-energy room noise. */
export function filterPhantomTranscript(rawText, { durationSec = 0, p90Rms = 0, continuous = false } = {}) {
  const cleaned = String(rawText ?? '')
    .replace(/<\|[^|>]+?\|>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const core = cleaned.replace(/[\p{P}\p{S}\s]+/gu, '').toLowerCase();
  if (!core) return '';
  if (PHANTOM_FILLERS.has(core)) {
    const minDur = continuous ? 1.25 : 0.55;
    const minRms = continuous ? 0.04 : 0.022;
    if (durationSec < minDur || p90Rms < minRms) return '';
  }
  return cleaned;
}

/** Bucket `/v1/models` results into STT and TTS suggestions while keeping the full list available. */
export function classifyVoiceCatalogModels(modelIds) {
  const allModels = [...new Set((Array.isArray(modelIds) ? modelIds : [])
    .map((id) => String(id ?? '').trim())
    .filter((id) => id && SAFE_MODEL_ID.test(id)))];
  return {
    allModels,
    sttModels: allModels.filter((id) => STT_MODEL_HINT.test(id)),
    ttsModels: allModels.filter((id) => TTS_MODEL_HINT.test(id)),
  };
}

function defaultAccountVoiceConfig() {
  return {
    baseUrl: '',
    reuseServiceId: '',
    sttEnabled: false,
    sttModel: '',
    ttsEnabled: false,
    ttsModel: '',
    ttsVoice: '',
    discoveredModels: [],
    discoveredVoices: [],
    updatedAt: null,
  };
}

function sniffAudioContentType(audioBuf, headerType) {
  if (audioBuf.length >= 4) {
    const head = audioBuf.subarray(0, 4).toString('ascii');
    if (head === 'RIFF') return 'audio/wav';
    if (head === 'OggS') return 'audio/ogg';
    if (head === 'fLaC') return 'audio/flac';
  }
  const cleanHeader = typeof headerType === 'string' ? headerType.split(';')[0].trim().toLowerCase() : '';
  return cleanHeader.startsWith('audio/') ? cleanHeader : 'audio/mpeg';
}

function parseModelsResponse(payload) {
  const rawList = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload) ? payload : [];
  return rawList
    .map((item) => (typeof item === 'string' ? item : item?.id ?? item?.modelId ?? item?.name ?? ''))
    .map((id) => String(id).trim())
    .filter(Boolean);
}

function parseVoicesResponse(payload) {
  const rawList = Array.isArray(payload?.voices)
    ? payload.voices
    : Array.isArray(payload?.data) ? payload.data : [];
  const out = [];
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ id: item.trim(), name: item.trim() });
    } else if (item && typeof item === 'object') {
      const id = String(item.id ?? item.voice ?? item.name ?? '').trim();
      const name = String(item.name ?? item.label ?? id).trim();
      if (id && SAFE_VOICE_ID.test(id)) out.push({ id, name: name || id });
    }
  }
  return out;
}

/**
 * Per-owner OpenAI-compatible Voice API configuration, discovery, STT transcription, and TTS synthesis store.
 * Persisted in `voice-api-v1.json` outside main account validation so existing store contracts stay unchanged.
 */
export function createVoiceApiStore({ root, resolveServiceSecret = async () => null, secretStore = null, fetchImpl = globalThis.fetch } = {}) {
  const file = path.join(root, 'voice-api-v1.json');
  const memorySecrets = new Map();
  let loaded = null;
  let writeQueue = Promise.resolve();

  function readStoredSecret(ownerId) {
    if (secretStore?.get) {
      try { return String(secretStore.get(ownerId) || ''); } catch { return ''; }
    }
    return memorySecrets.get(ownerId) || '';
  }

  function writeStoredSecret(ownerId, value) {
    const clean = typeof value === 'string' ? value.trim() : '';
    if (secretStore?.save && secretStore?.remove) {
      if (clean) secretStore.save(ownerId, clean);
      else secretStore.remove(ownerId);
      return;
    }
    if (clean) memorySecrets.set(ownerId, clean);
    else memorySecrets.delete(ownerId);
  }

  function sanitizeForDisk(entry) {
    const { apiKey: _dropped, ...clean } = entry || {};
    return clean;
  }

  async function ensureLoaded() {
    if (loaded) return loaded;
    try {
      const raw = JSON.parse(await readFile(file, 'utf8'));
      loaded = plainObject(raw) && plainObject(raw.accounts) ? raw : { version: 1, accounts: {} };
    } catch {
      loaded = { version: 1, accounts: {} };
    }
    // Migrate and scrub any legacy plaintext apiKey fields from disk immediately.
    let scrubbed = false;
    for (const [ownerId, entry] of Object.entries(loaded.accounts)) {
      if (plainObject(entry) && typeof entry.apiKey === 'string') {
        const legacy = entry.apiKey.trim();
        if (legacy && !readStoredSecret(ownerId)) {
          try { writeStoredSecret(ownerId, legacy); } catch { /* best-effort migration */ }
        }
        loaded.accounts[ownerId] = sanitizeForDisk(entry);
        scrubbed = true;
      }
    }
    if (scrubbed) {
      await durableWrite(file, loaded).catch(() => {});
    }
    return loaded;
  }

  function serial(fn) {
    const work = writeQueue.then(fn);
    writeQueue = work.catch(() => {});
    return work;
  }

  async function rawConfig(ownerId) {
    const store = await ensureLoaded();
    return { ...defaultAccountVoiceConfig(), ...(store.accounts[ownerId] ?? {}) };
  }

  async function resolveCredentials(ownerId, overrides = {}) {
    const saved = await rawConfig(ownerId);
    const reuseServiceId = typeof overrides.reuseServiceId === 'string'
      ? overrides.reuseServiceId.trim()
      : saved.reuseServiceId;
    const inherited = reuseServiceId ? await resolveServiceSecret(ownerId, reuseServiceId).catch(() => null) : null;
    const rawBase = typeof overrides.baseUrl === 'string'
      ? overrides.baseUrl
      : (saved.baseUrl || inherited?.baseUrl || '');
    const baseUrl = rawBase ? normalizeVoiceApiBaseUrl(rawBase) : '';
    const savedSecret = readStoredSecret(ownerId);
    const explicitKey = typeof overrides.apiKey === 'string' && overrides.apiKey.trim()
      ? overrides.apiKey.trim()
      : (overrides.clearApiKey === true ? '' : savedSecret);
    const effectiveKey = explicitKey || inherited?.apiKey || '';
    return { saved, reuseServiceId, inherited, baseUrl, effectiveKey };
  }

  function toPublic(cfg, effectiveKey) {
    return {
      baseUrl: cfg.baseUrl,
      reuseServiceId: cfg.reuseServiceId,
      hasApiKey: Boolean(effectiveKey),
      apiKeyHint: effectiveKey ? `••••${effectiveKey.slice(-4)}` : '',
      sttEnabled: cfg.sttEnabled === true,
      sttModel: cfg.sttModel || '',
      ttsEnabled: cfg.ttsEnabled === true,
      ttsModel: cfg.ttsModel || '',
      ttsVoice: cfg.ttsVoice || '',
      ...classifyVoiceCatalogModels(cfg.discoveredModels),
      discoveredVoices: Array.isArray(cfg.discoveredVoices) ? cfg.discoveredVoices : [],
      updatedAt: cfg.updatedAt,
    };
  }

  return {
    async getPublicConfig(ownerId) {
      const { saved, effectiveKey } = await resolveCredentials(ownerId);
      return toPublic(saved, effectiveKey);
    },

    async updateConfig(ownerId, body) {
      if (!plainObject(body)) throw failure('INVALID_REQUEST');
      return serial(async () => {
        const store = await ensureLoaded();
        const prev = { ...defaultAccountVoiceConfig(), ...(store.accounts[ownerId] ?? {}) };
        const next = { ...prev };
        if (body.baseUrl !== undefined) {
          if (typeof body.baseUrl !== 'string') throw failure('INVALID_REQUEST');
          next.baseUrl = body.baseUrl.trim() ? normalizeVoiceApiBaseUrl(body.baseUrl) : '';
        }
        if (body.reuseServiceId !== undefined) {
          if (typeof body.reuseServiceId !== 'string' || body.reuseServiceId.length > 128) throw failure('INVALID_REQUEST');
          next.reuseServiceId = body.reuseServiceId.trim();
        }
        if (body.clearApiKey === true) {
          writeStoredSecret(ownerId, '');
        } else if (body.apiKey !== undefined) {
          if (typeof body.apiKey !== 'string' || body.apiKey.length > 512) throw failure('INVALID_REQUEST');
          if (body.apiKey.trim()) writeStoredSecret(ownerId, body.apiKey.trim());
        }
        if (body.sttEnabled !== undefined) next.sttEnabled = body.sttEnabled === true;
        if (body.ttsEnabled !== undefined) next.ttsEnabled = body.ttsEnabled === true;
        if (body.sttModel !== undefined) {
          if (typeof body.sttModel !== 'string' || !SAFE_MODEL_ID.test(body.sttModel.trim())) throw failure('INVALID_REQUEST');
          next.sttModel = body.sttModel.trim();
        }
        if (body.ttsModel !== undefined) {
          if (typeof body.ttsModel !== 'string' || !SAFE_MODEL_ID.test(body.ttsModel.trim())) throw failure('INVALID_REQUEST');
          next.ttsModel = body.ttsModel.trim();
        }
        if (body.ttsVoice !== undefined) {
          if (typeof body.ttsVoice !== 'string' || !SAFE_VOICE_ID.test(body.ttsVoice.trim())) throw failure('INVALID_REQUEST');
          next.ttsVoice = body.ttsVoice.trim();
        }
        const reuseChanged = body.reuseServiceId !== undefined && next.reuseServiceId !== prev.reuseServiceId;
        if (next.reuseServiceId && (!next.baseUrl || (reuseChanged && !body.baseUrl?.trim()))) {
          const inherited = await resolveServiceSecret(ownerId, next.reuseServiceId).catch(() => null);
          if (inherited?.baseUrl) next.baseUrl = normalizeVoiceApiBaseUrl(inherited.baseUrl);
        }
        next.updatedAt = new Date().toISOString();
        store.accounts[ownerId] = sanitizeForDisk(next);
        await durableWrite(file, store);
        const { effectiveKey } = await resolveCredentials(ownerId);
        return toPublic(next, effectiveKey);
      });
    },

    async eraseAccount(ownerId) {
      return serial(async () => {
        try { writeStoredSecret(ownerId, ''); } catch { /* ignore vault removal errors */ }
        memorySecrets.delete(ownerId);
        const store = await ensureLoaded();
        if (Object.prototype.hasOwnProperty.call(store.accounts, ownerId)) {
          delete store.accounts[ownerId];
          await durableWrite(file, store);
        }
      });
    },

    async discover(ownerId, draft = {}) {
      if (!plainObject(draft)) throw failure('INVALID_REQUEST');
      const { saved, baseUrl, effectiveKey } = await resolveCredentials(ownerId, draft);
      if (!baseUrl) throw failure('VOICE_API_URL_REQUIRED');
      const headers = effectiveKey ? { Authorization: `Bearer ${effectiveKey}` } : {};
      let modelsRes;
      try {
        modelsRes = await fetchImpl(`${baseUrl}/models`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(12_000),
        });
      } catch {
        throw failure('VOICE_API_UNREACHABLE', 502);
      }
      if (modelsRes.status === 401 || modelsRes.status === 403) {
        throw failure('VOICE_API_AUTH_FAILED', 401);
      }
      if (!modelsRes.ok) {
        throw failure('VOICE_API_UNREACHABLE', 502);
      }
      const modelsPayload = await modelsRes.json().catch(() => ({}));
      const classified = classifyVoiceCatalogModels(parseModelsResponse(modelsPayload));
      let voices = [];
      try {
        const voicesRes = await fetchImpl(`${baseUrl}/voices`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(5_000),
        });
        if (voicesRes.ok) {
          voices = parseVoicesResponse(await voicesRes.json().catch(() => ({})));
        }
      } catch { /* `/v1/voices` is optional across OpenAI-compatible gateways */ }

      if (saved.baseUrl === baseUrl || draft.saveDiscovered === true) {
        await serial(async () => {
          const store = await ensureLoaded();
          const cur = { ...defaultAccountVoiceConfig(), ...(store.accounts[ownerId] ?? {}) };
          if (!cur.baseUrl || cur.baseUrl === baseUrl) {
            cur.baseUrl = baseUrl;
            cur.discoveredModels = classified.allModels;
            cur.discoveredVoices = voices;
            store.accounts[ownerId] = cur;
            await durableWrite(file, store);
          }
        });
      }
      return { ok: true, baseUrl, ...classified, voices };
    },

    async isSttConfigured(ownerId) {
      const { saved, baseUrl } = await resolveCredentials(ownerId);
      return Boolean(saved.sttEnabled && baseUrl && saved.sttModel);
    },

    async isTtsConfigured(ownerId) {
      const { saved, baseUrl } = await resolveCredentials(ownerId);
      return Boolean(saved.ttsEnabled && baseUrl && (saved.ttsModel || saved.ttsVoice));
    },

    async transcribe(ownerId, { audioBuffer, language = 'auto', signal } = {}) {
      const { saved, baseUrl, effectiveKey } = await resolveCredentials(ownerId);
      if (!saved.sttEnabled || !baseUrl || !saved.sttModel) {
        throw failure('VOICE_API_NOT_CONFIGURED', 400);
      }
      const form = new FormData();
      form.append('file', new Blob([audioBuffer], { type: 'audio/wav' }), 'speech.wav');
      form.append('model', saved.sttModel);
      form.append('response_format', 'json');
      if (language && language !== 'auto') form.append('language', language);
      const headers = effectiveKey ? { Authorization: `Bearer ${effectiveKey}` } : {};
      const timeoutSignal = AbortSignal.timeout(60_000);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const res = await fetchImpl(`${baseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers,
        body: form,
        signal: combinedSignal,
      });
      if (!res.ok) {
        throw failure(res.status === 401 || res.status === 403 ? 'VOICE_API_AUTH_FAILED' : 'VOICE_API_UNREACHABLE', 502);
      }
      const rawText = await res.text();
      let text = rawText;
      try {
        const parsed = JSON.parse(rawText);
        if (typeof parsed?.text === 'string') text = parsed.text;
      } catch { /* accept plain-text responses */ }
      return {
        text: String(text || '').trim(),
        providerId: 'voice-api',
        model: saved.sttModel,
      };
    },

    async synthesize(ownerId, { text, voiceId, speed = 1, signal } = {}) {
      const { saved, baseUrl, effectiveKey } = await resolveCredentials(ownerId);
      if (!saved.ttsEnabled || !baseUrl || (!saved.ttsModel && !saved.ttsVoice)) return null;
      const cleaned = cleanTextForSpeech(text).slice(0, 2400);
      if (!cleaned || signal?.aborted) return null;
      const isBuiltinVoice = EDGE_VOICE_SPEAKERS.some((item) => item.id === voiceId || item.shortName === voiceId)
        || ['xiaoyi-soft', 'xiaochen-warm', 'xiaoshuang-sweet'].includes(voiceId);
      const chosenVoice = (!isBuiltinVoice && typeof voiceId === 'string' && voiceId.trim())
        ? voiceId.trim()
        : (saved.ttsVoice || 'alloy');
      const headers = {
        'Content-Type': 'application/json',
        ...(effectiveKey ? { Authorization: `Bearer ${effectiveKey}` } : {}),
      };
      const timeoutSignal = AbortSignal.timeout(30_000);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const res = await fetchImpl(`${baseUrl}/audio/speech`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: saved.ttsModel || 'tts-1',
          input: cleaned,
          voice: chosenVoice,
          speed,
          response_format: 'mp3',
        }),
        signal: combinedSignal,
      });
      if (!res.ok) return null;
      const audio = Buffer.from(await res.arrayBuffer());
      if (audio.length <= 44) return null;
      return {
        audio,
        contentType: sniffAudioContentType(audio, res.headers.get('content-type')),
        voiceId: chosenVoice,
      };
    },
  };
}
