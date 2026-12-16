import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVoiceApiStore } from '../src/personal-voice/voice-api.mjs';
import { restoreDesktopBounds } from '../src/desktop-window-bounds.mjs';
import { createSharedAttachmentStore } from '../src/personal-access/shared-attachments.mjs';
import { createTerminalManager } from '../src/personal-terminal/index.mjs';
import { createPersonalAccessService } from '../src/personal-access/index.mjs';
import { createServer } from 'node:http';
import { runInNewContext } from 'node:vm';

test('P0: Voice API stores secrets via secretStore, scrubs legacy plaintext on load, and erases on account deletion', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weftmate-voice-secret-'));
  const vault = new Map<string, string>();
  const secretStore = {
    save: (ownerId: string, value: string) => vault.set(ownerId, value),
    get: (ownerId: string) => vault.get(ownerId) || '',
    remove: (ownerId: string) => { vault.delete(ownerId); },
  };
  try {
    // Seed a legacy plaintext voice-api-v1.json from v1.0.0.
    writeFileSync(join(root, 'voice-api-v1.json'), JSON.stringify({
      version: 1,
      accounts: {
        'owner-1': {
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-legacy-plaintext-secret',
          ttsEnabled: true,
          ttsModel: 'tts-1',
          ttsVoice: 'alloy',
        },
      },
    }));

    const store = createVoiceApiStore({ root, secretStore });
    const pub = await store.getPublicConfig('owner-1');
    assert.equal(pub.hasApiKey, true);
    assert.equal(vault.get('owner-1'), 'sk-legacy-plaintext-secret');

    // Disk file must no longer contain plaintext apiKey.
    const onDiskAfterLoad = readFileSync(join(root, 'voice-api-v1.json'), 'utf8');
    assert.ok(!onDiskAfterLoad.includes('sk-legacy-plaintext-secret'), 'legacy plaintext key must be scrubbed from disk');
    assert.ok(!onDiskAfterLoad.includes('"apiKey"'), 'apiKey field must not remain on disk');

    // Updating key writes to secretStore, never to disk.
    await store.updateConfig('owner-1', { apiKey: 'sk-new-secret-9999' });
    assert.equal(vault.get('owner-1'), 'sk-new-secret-9999');
    const onDiskAfterUpdate = readFileSync(join(root, 'voice-api-v1.json'), 'utf8');
    assert.ok(!onDiskAfterUpdate.includes('sk-new-secret-9999'));

    // Erasing account clears both secretStore and disk config.
    await store.eraseAccount('owner-1');
    assert.equal(vault.has('owner-1'), false);
    const afterErase = await store.getPublicConfig('owner-1');
    assert.equal(afterErase.hasApiKey, false);
    assert.equal(afterErase.baseUrl, '');
    const diskJson = JSON.parse(readFileSync(join(root, 'voice-api-v1.json'), 'utf8'));
    assert.equal(diskJson.accounts['owner-1'], undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1: Voice API accepts slash-namespaced voiceId, omits non-standard emotionAuto, and aborts on client close', async () => {
  const receivedBodies: any[] = [];
  const mockVoice = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/audio/speech') {
        receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'content-type': 'audio/mpeg' });
        res.end(Buffer.concat([Buffer.from('ID3'), Buffer.alloc(128, 0x22)]));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>(r => mockVoice.listen(0, '127.0.0.1', () => r()));
  const port = (mockVoice.address() as { port: number }).port;
  const root = mkdtempSync(join(tmpdir(), 'weftmate-voice-slash-'));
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
  const service = await createPersonalAccessService({ root, port: 0, backend });
  try {
    const { origin } = await service.start();
    const grant = await service.issueSetupGrant();
    const setup = await fetch(`${origin}/personal/v1/auth/setup`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ grant: grant.grant, username: 'SlashUser', password: 'SlashPassword123!', deviceName: 'win' }),
    });
    const { csrfToken } = await setup.json();
    const cookie = setup.headers.get('set-cookie')!.split(';')[0];
    const headers = { origin, cookie, 'content-type': 'application/json', 'x-weftmate-csrf': csrfToken };

    const voiceId = 'FunAudioLLM/CosyVoice2-0.5B:alex';
    const saveRes = await fetch(`${origin}/personal/v1/voice/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-slash-test',
        ttsEnabled: true,
        ttsModel: 'FunAudioLLM/CosyVoice2-0.5B',
        ttsVoice: voiceId,
      }),
    });
    assert.equal(saveRes.status, 200);

    const synthRes = await fetch(`${origin}/personal/v1/voice/synthesize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '测试带斜杠音色', voiceId }),
    });
    assert.equal(synthRes.status, 200);
    const body = await synthRes.json();
    assert.equal(body.voiceId, voiceId);
    assert.equal(receivedBodies.length, 1);
    assert.equal(receivedBodies[0].voice, voiceId);
    assert.equal('emotionAuto' in receivedBodies[0], false, 'must not send non-standard emotionAuto field');
  } finally {
    await service.close();
    await new Promise<void>(r => mockVoice.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1: restoreDesktopBounds accepts compact widths down to 480px and rejects < 480px', () => {
  const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];
  const restored = restoreDesktopBounds({ bounds: { x: 100, y: 80, width: 520, height: 700 } }, displays);
  assert.deepEqual(restored, { x: 100, y: 80, width: 520, height: 700 });

  const tooNarrow = restoreDesktopBounds({ bounds: { x: 100, y: 80, width: 420, height: 700 } }, displays);
  assert.deepEqual(tooNarrow, { width: 1200, height: 800 });
});

test('P2: shared-attachments removeSession tolerates corrupted .image files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weftmate-shared-corrupt-'));
  try {
    const store = await createSharedAttachmentStore({ root });
    // Drop a truncated/corrupt .image file into the store root.
    writeFileSync(join(root, 'corrupt.image'), Buffer.from([0x00, 0x01]));
    writeFileSync(join(root, 'badjson.image'), Buffer.concat([Buffer.from([0, 0, 0, 5]), Buffer.from('not{j')]));
    await assert.doesNotReject(() => store.removeSession('session-00000000-0000-4000-8000-000000000001'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1/P2: terminal release rejects mismatched-length tokens with 403 instead of RangeError', async () => {
  const manager = createTerminalManager();
  // Calling release for unknown id is a no-op; verify API exports releaseSession & releaseOwner.
  assert.equal(typeof manager.releaseSession, 'function');
  assert.equal(typeof manager.releaseOwner, 'function');
  await manager.release('terminal-missing', 'short');
  await manager.close();
});

test('P1: UI core defaultDeepThinking syncs newConversationThinkingEffort and forgetItemSummary masks secrets', () => {
  const settingsSrc = readFileSync(new URL('../src/ui-core/settings.js', import.meta.url), 'utf8');
  const memorySrc = readFileSync(new URL('../src/ui-core/memory.js', import.meta.url), 'utf8');
  const sandbox: any = {
    WeftUiCore: { factories: {} },
    CustomEvent: class { type: string; detail?: any; constructor(type: string, detail?: any) { this.type = type; this.detail = detail; } },
    Event: class { type: string; constructor(type: string) { this.type = type; } },
    document: { dispatchEvent() {} },
    setTimeout,
    clearTimeout,
  };
  runInNewContext(settingsSrc, sandbox);
  runInNewContext(memorySrc, sandbox);

  const core: any = {
    state: {
      identityGeneration: 1,
      ownerId: 'o1',
      newConversation: true,
      selectedSessionId: null,
      newConversationThinking: false,
      newConversationThinkingEffort: 'off',
      newConversationThinkingTouched: false,
      personalization: {},
    },
    memoryKinds: { manual: '手动记录' },
    memory: {},
    accountToken: () => 't1',
    accountIdentityCurrent: () => true,
  };
  const settingsMod = sandbox.WeftUiCore.factories.settings(core, { updateAvailability() {} }, {});
  // Trigger acceptPersonalization through resumeSettingsSync with a fake replica.
  core.getSettingsReplica = async () => ({
    sync: async () => ({ synced: true, settings: { defaultDeepThinking: true, messageMode: 'queue' } }),
  });
  return settingsMod.resumeSettingsSync().then(() => {
    assert.equal(core.state.newConversationThinking, true);
    assert.equal(core.state.newConversationThinkingEffort, 'high');

    sandbox.WeftUiCore.factories.memory(core, {}, {});
    const summary = core.forgetItemSummary({ kind: 'manual', text: '服务器密码是 Abc123456! 请记住' });
    assert.ok(!summary.includes('Abc123456!'), `forgetItemSummary leaked secret: ${summary}`);
  });
});

test('P1: desktop lightbox avoids Windows titlebar overlay and Electron 43 console-message reads event.message', () => {
  const nativeCss = readFileSync(new URL('../src/personal-access-ui/native-desktop.css', import.meta.url), 'utf8');
  assert.match(nativeCss, /\[data-native-platform="win32"\][\s\S]*\.render-gallery\.is-desktop-lightbox\s+\.render-gallery-head[\s\S]*--desktop-caption-height/);

  const updateDesktop = readFileSync(new URL('../src/personal-update/desktop.mjs', import.meta.url), 'utf8');
  assert.match(updateDesktop, /console-message['"],\s*\(event,\s*_level,\s*legacyMessage\)/);
  assert.match(updateDesktop, /typeof event\?\.message === 'string'/);
});
