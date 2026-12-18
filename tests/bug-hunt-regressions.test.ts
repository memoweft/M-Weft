import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCuratedMemoryStore } from '../src/personal-memory/curated.mjs';
import { createLatestFileWriter } from '../src/latest-file-writer.mjs';
import { anthropicCompletionBody } from '../src/anthropic-compatible-client.mjs';
import { reconcileDirectory } from '../src/personal-cloud/chat-directory.mjs';
import { checkModelConnection } from '../src/model-connection-check.mjs';
import { UpdateStore } from '../src/personal-update/store.mjs';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { keyId, sha256, signManifest } from '../src/personal-update/manifest.mjs';
import { createServer } from 'node:http';

test('curated memory store throws instead of wiping data when curated-memories.json fails to parse', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wm-curated-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createCuratedMemoryStore({ root });
  await store.addManual('owner-1', { text: '重要长期记忆', pinned: true, tags: ['核心'] });
  const file = join(root, 'accounts', 'owner-1', 'memory-home', 'curated-memories.json');
  await writeFile(file, '{corrupt json', 'utf8');
  await assert.rejects(() => store.read('owner-1'));
  await assert.rejects(() => store.addManual('owner-1', { text: '新记忆' }));
  // Original file must not be overwritten with an empty store.
  assert.equal(await readFile(file, 'utf8'), '{corrupt json');
});

test('latest-file-writer drains newer pending value even after a previous write fails', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wm-latest-writer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const badDir = join(root, 'missing-dir');
  const file = join(badDir, 'state.json');
  const write = createLatestFileWriter(file);
  const first = write('{"v":1}');
  // Queue a newer value while first write is failing (directory does not exist yet), then create dir.
  await mkdir(badDir, { recursive: true });
  void write('{"v":2}');
  await first.catch(() => {});
  // Wait briefly for the follow-up drain triggered in finally.
  for (let i = 0; i < 20; i++) {
    try {
      if (await readFile(file, 'utf8') === '{"v":2}') break;
    } catch {}
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(await readFile(file, 'utf8'), '{"v":2}');
});

test('anthropicCompletionBody preserves multimodal images, array system messages, and forced tool_choice', () => {
  const result = anthropicCompletionBody({
    model: 'claude-sonnet-4-5',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'System A' }, { type: 'text', text: 'System B' }] },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look at this screenshot' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
        ],
      },
      { role: 'assistant', content: null },
    ],
    tools: [{ type: 'function', function: { name: 'inspect_ui', parameters: { type: 'object' } } }],
    tool_choice: { type: 'function', function: { name: 'inspect_ui' } },
  });
  assert.equal(result.system, 'System A\nSystem B');
  assert.equal(result.messages[0].content.length, 2);
  assert.deepEqual(result.messages[0].content[1], {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
  });
  assert.ok(result.messages[1].content.length >= 1, 'assistant content array must not be empty');
  assert.deepEqual(result.tool_choice, { type: 'tool', name: 'inspect_ui' });
});

test('reconcileDirectory handles missing/invalid timestamps without throwing RangeError', () => {
  const result = reconcileDirectory(
    { epoch: 1, seq: 0, rows: [] },
    [{ chat: { chatId: 'chat-1', createdAt: 'invalid' }, session: { title: 'Test' }, id: 'sess-1' }],
    new Map(),
    () => 'invalid',
  );
  assert.equal(result.feed.rows.length, 1);
  assert.ok(Number.isFinite(Date.parse(result.feed.rows[0].updatedAt)));
});

test('checkModelConnection returns unreachable instead of throwing on invalid baseUrl', async () => {
  const res = await checkModelConnection({ baseUrl: 'not-a-url', modelId: 'qwen', apiKey: 'sk-test' });
  assert.equal(res.reachable, false);
  assert.equal(res.address, 'unreachable');
});

test('UpdateStore rollback does not reject a version already promoted by healthy()', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wm-update-race-'));
  const privateKey = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
  const trustedKeys = { [keyId(publicKey)]: publicKey };
  const payload = Buffer.from('<body>ok</body>');
  const manifest = signManifest({
    schemaVersion: 1, layer: 'ui', version: '1.2.0', channel: 'stable',
    publishedAt: new Date().toISOString(), minAppVersion: '0.1.0', assetBase: './files/ui/current/',
    files: [{ path: 'personal-access-ui/index.html', size: payload.length, sha256: sha256(payload) }],
  }, privateKey);
  const server = createServer((req, res) => {
    if (req.url === '/manifest-ui.json') res.end(JSON.stringify(manifest));
    else res.end(payload);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${(server.address() as any).port}/manifest-ui.json`;
  const store = await new UpdateStore({
    root: join(root, 'store'), trustedKeys, versions: { app: '1.1.0', host: '1.1.0', bridge: 1 },
  }).init();
  await store.check(url);
  await store.activate({ idle: true });
  await store.healthy();
  // A late rollback call after healthy() must be a no-op and must not blacklist the healthy version.
  await store.rollback('late timer race');
  assert.equal(store.pointer.rejected.length, 0);
  assert.equal(store.state.status, 'current');
  assert.equal(store.state.currentVersion, '1.2.0');
});
