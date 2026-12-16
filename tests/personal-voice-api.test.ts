import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeVoiceApiBaseUrl,
  evaluateWavSpeechActivity,
  filterPhantomTranscript,
} from '../src/personal-voice/voice-api.mjs';
import {
  EDGE_VOICE_SPEAKERS,
  resolveEdgeVoiceSpeaker,
} from '../src/personal-voice/edge-tts.mjs';
import { createPersonalAccessService } from './helpers/personal-access-test-service.mjs';

function makePcm16Wav(seconds = 0.6, amplitude = 0, sampleRate = 16000) {
  const samples = Math.floor(seconds * sampleRate);
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  if (amplitude > 0) {
    for (let i = 0; i < samples; i++) {
      const s = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude;
      buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(s * 32767))), 44 + i * 2);
    }
  }
  return buf;
}

test('normalizeVoiceApiBaseUrl normalizes bare host and OpenAI audio/chat paths cleanly', () => {
  assert.equal(normalizeVoiceApiBaseUrl('https://example.com'), 'https://example.com/v1');
  assert.equal(normalizeVoiceApiBaseUrl('https://example.com/'), 'https://example.com/v1');
  assert.equal(normalizeVoiceApiBaseUrl('https://example.com/v1/chat/completions'), 'https://example.com/v1');
  assert.equal(normalizeVoiceApiBaseUrl('https://example.com/v1/audio/speech'), 'https://example.com/v1');
  assert.equal(normalizeVoiceApiBaseUrl('https://example.com/custom/v1/models'), 'https://example.com/custom/v1');
});

test('evaluateWavSpeechActivity and filterPhantomTranscript reject silence and low-energy fillers', () => {
  const silent = evaluateWavSpeechActivity(makePcm16Wav(0.6, 0));
  assert.equal(silent.hasSpeech, false);

  const voiced = evaluateWavSpeechActivity(makePcm16Wav(0.6, 0.2));
  assert.equal(voiced.hasSpeech, true);
  assert.ok(voiced.voicedFrames >= 6);

  assert.equal(filterPhantomTranscript('嗯。', { durationSec: 0.4, p90Rms: 0.015 }), '');
  assert.equal(filterPhantomTranscript('呃', { durationSec: 0.9, p90Rms: 0.03, continuous: true }), '');
  assert.equal(filterPhantomTranscript('继续', { durationSec: 0.4, p90Rms: 0.015 }), '继续');
  assert.equal(filterPhantomTranscript('打开微信', { durationSec: 0.6, p90Rms: 0.02 }), '打开微信');
  assert.equal(filterPhantomTranscript('嗯，帮我继续', { durationSec: 0.5, p90Rms: 0.02 }), '嗯，帮我继续');
});

test('EDGE_VOICE_SPEAKERS defaults to official HsiaoChen neural voice and migrates legacy aliases', () => {
  assert.equal(EDGE_VOICE_SPEAKERS[0].id, 'hsiaochen-warm');
  assert.equal(EDGE_VOICE_SPEAKERS[0].shortName, 'zh-TW-HsiaoChenNeural');
  const official = new Set([
    'zh-TW-HsiaoChenNeural',
    'zh-CN-XiaoxiaoNeural',
    'zh-CN-XiaoyiNeural',
    'zh-TW-HsiaoYuNeural',
  ]);
  for (const speaker of EDGE_VOICE_SPEAKERS) {
    assert.ok(official.has(speaker.shortName), `unexpected voice: ${speaker.shortName}`);
  }
  for (const legacyId of ['xiaoyi-soft', 'xiaochen-warm', 'xiaoshuang-sweet', 'zh-CN-XiaochenMultilingualNeural']) {
    const resolved = resolveEdgeVoiceSpeaker(legacyId);
    assert.equal(resolved.id, 'hsiaochen-warm');
    assert.equal(resolved.shortName, 'zh-TW-HsiaoChenNeural');
  }
  assert.equal(resolveEdgeVoiceSpeaker('zh-CN-XiaoxiaoMultilingualNeural').shortName, 'zh-CN-XiaoxiaoNeural');
});

test('personal HTTP voice API routes support discovery, config persistence, remote STT with VAD gate, and remote/builtin TTS', async () => {
  const receivedSpeechBodies: any[] = [];
  let sttRequests = 0;
  let builtinCalls = 0;

  const mockVoiceServer = http.createServer(async (req, res) => {
    const url = req.url || '/';
    if (req.headers.authorization !== 'Bearer sk-test-voice') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'whisper-large-v3-turbo' },
          { id: 'gpt-4o-mini-tts' },
          { id: 'qwen-chat' },
        ],
      }));
      return;
    }
    if (req.method === 'GET' && url === '/v1/voices') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        voices: [{ id: 'vivian', name: 'Vivian · 温柔女声' }],
      }));
      return;
    }
    if (req.method === 'POST' && url === '/v1/audio/transcriptions') {
      sttRequests += 1;
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const bodyText = Buffer.concat(chunks).toString('utf8');
      assert.ok(bodyText.includes('whisper-large-v3-turbo'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: '帮我查一下今天的日程' }));
      return;
    }
    if (req.method === 'POST' && url === '/v1/audio/speech') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      receivedSpeechBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      const audio = Buffer.alloc(128, 0x55);
      audio.write('ID3', 0, 'ascii');
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(audio);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockVoiceServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockVoiceServer.address() as { port: number };
  const voiceOrigin = `http://127.0.0.1:${addr.port}/v1`;

  const root = mkdtempSync(join(tmpdir(), 'weftmate-voice-api-http-'));
  const backend = {
    async getStatus() { return { runtime: 'ready', capabilities: { chat: { available: true } } }; },
    listModels() { return []; },
    async preflight() { return { ok: true }; },
    async createSession() { return { sessionId: 's1' }; },
    async sendMessage() { return {}; },
    async cancelSession() { return {}; },
    async readEvents() { return { events: [], nextSeq: 0 }; },
    async describeSession() { return null; },
  };
  const service = await createPersonalAccessService({
    root,
    port: 0,
    backend,
    voiceSynthesizer: async ({ text }) => {
      builtinCalls += 1;
      return Buffer.from(`builtin-audio:${text}`, 'utf8');
    },
  });

  try {
    const { origin } = await service.start();
    const grant = await service.issueSetupGrant();
    const setup = await fetch(`${origin}/personal/v1/auth/setup`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ grant: grant.grant, username: 'VoiceUser', password: 'VoicePassword123!', deviceName: 'win-test' }),
    });
    assert.equal(setup.status, 201);
    const { csrfToken } = await setup.json();
    const cookie = setup.headers.get('set-cookie')!.split(';')[0];
    const headers = { origin, cookie, 'content-type': 'application/json', 'x-weftmate-csrf': csrfToken };

    const discRes = await fetch(`${origin}/personal/v1/voice/discover`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ baseUrl: voiceOrigin, apiKey: 'sk-test-voice', saveDiscovered: true }),
    });
    assert.equal(discRes.status, 200);
    const disc = await discRes.json();
    assert.equal(disc.ok, true);
    assert.deepEqual(disc.sttModels, ['whisper-large-v3-turbo']);
    assert.deepEqual(disc.ttsModels, ['gpt-4o-mini-tts']);
    assert.equal(disc.voices[0].id, 'vivian');

    const saveRes = await fetch(`${origin}/personal/v1/voice/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        baseUrl: voiceOrigin,
        apiKey: 'sk-test-voice',
        sttEnabled: true,
        sttModel: 'whisper-large-v3-turbo',
        ttsEnabled: true,
        ttsModel: 'gpt-4o-mini-tts',
        ttsVoice: 'vivian',
      }),
    });
    assert.equal(saveRes.status, 200);
    const saved = await saveRes.json();
    assert.equal(saved.sttEnabled, true);
    assert.equal(saved.ttsEnabled, true);
    assert.equal(saved.hasApiKey, true);

    const statusRes = await fetch(`${origin}/personal/v1/speech/status`, { headers });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.available, true);
    assert.equal(statusJson.phase, 'ready');
    assert.equal(statusJson.providerId, 'voice-api');

    const voicedRes = await fetch(`${origin}/personal/v1/speech/transcribe`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ audioBase64: makePcm16Wav(0.6, 0.2).toString('base64'), language: 'auto' }),
    });
    assert.equal(voicedRes.status, 200);
    assert.equal((await voicedRes.json()).text, '帮我查一下今天的日程');
    assert.equal(sttRequests, 1);

    const silentRes = await fetch(`${origin}/personal/v1/speech/transcribe`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ audioBase64: makePcm16Wav(0.6, 0).toString('base64'), language: 'auto' }),
    });
    assert.equal(silentRes.status, 200);
    const silentJson = await silentRes.json();
    assert.equal(silentJson.text, '');
    assert.equal(silentJson.providerId, 'vad-gate');
    assert.equal(sttRequests, 1);

    const ttsRes = await fetch(`${origin}/personal/v1/voice/synthesize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '你好，我在呢。' }),
    });
    assert.equal(ttsRes.status, 200);
    const ttsJson = await ttsRes.json();
    assert.equal(ttsJson.voiceId, 'vivian');
    assert.equal(receivedSpeechBodies[0].model, 'gpt-4o-mini-tts');
    assert.equal(receivedSpeechBodies[0].voice, 'vivian');
    assert.equal(builtinCalls, 0);

    const builtinRes = await fetch(`${origin}/personal/v1/voice/synthesize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '测试内置音色', useBuiltin: true }),
    });
    assert.equal(builtinRes.status, 200);
    const builtinJson = await builtinRes.json();
    assert.equal(builtinCalls, 1);
    assert.equal(Buffer.from(builtinJson.audioBase64, 'base64').toString('utf8'), 'builtin-audio:测试内置音色');
  } finally {
    await service.close();
    await new Promise<void>((resolve) => mockVoiceServer.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
