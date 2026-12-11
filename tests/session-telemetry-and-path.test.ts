import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarizeSessionTelemetry } from '../src/runtime/dsh-adapter/sessions.mjs';
import { augmentWindowsToolPath } from '../src/dsh-web-runtime.ts';
import { createNextSuggestions } from '../src/personal-access/next-suggestions.mjs';
import { apply as applyMemoryPlugin, stableDerivedOrder } from '../src/plugins/weftmate-personal-memory.mjs';
import { presentPersonalPrompt } from '../src/plugins/personal-prompt.mjs';
import { modelToolFailure } from '../src/plugins/personal-reply-content.mjs';
import { isUnrestrictedAllowAll } from '../src/plugins/personal-approval-policy.mjs';

test('summarizeSessionTelemetry computes pure decode tok/s excluding TTFT and accumulates across multi-step turns', () => {
  const t0 = 1_770_000_000_000;
  const entries = [
    { event: { type: 'turn/start', time: t0, data: { turn: 1 } } },
    // Step 1: 10s TTFT (prefill) + 1.0s pure decode of 80 tokens -> 80 tok/s (NOT 7 tok/s!)
    { event: { type: 'step/start', time: t0, data: { turn: 1, step: 1 } } },
    {
      event: {
        type: 'assistant/message',
        time: t0 + 11_000,
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 20_000, cacheReadTokens: 12_000, outputTokens: 80, totalTokens: 32_080 },
          stream: [
            { type: 'reasoning-chunks', time0: t0 + 10_000, dt: [250, 250], texts: ['想', '一', '想'] },
            { type: 'text-chunks', time0: t0 + 10_600, dt: [200, 200], texts: ['你', '好', '呀'] },
          ],
        },
      },
    },
    { event: { type: 'step/end', time: t0 + 11_050, data: { turn: 1, step: 1 } } },
    // Step 2: 8s TTFT + 2.0s pure decode of 220 tokens (110 tok/s) -> combined 300 tokens / 3.0s = 100 tok/s
    { event: { type: 'step/start', time: t0 + 15_000, data: { turn: 1, step: 2 } } },
    {
      event: {
        type: 'assistant/attempt',
        time: t0 + 23_100,
        data: {
          turn: 1,
          step: 2,
          stream: [
            { type: 'chunk', time: t0 + 23_000, chunk: { type: 'tool-call-delta', name: 'pwsh', argumentsDelta: '' } },
          ],
        },
      },
    },
    {
      event: {
        type: 'assistant/message',
        time: t0 + 25_000,
        data: {
          turn: 1,
          step: 2,
          usage: { inputTokens: 22_000, cacheReadTokens: 18_000, outputTokens: 220, totalTokens: 40_220 },
          stream: [
            { type: 'tool-call-chunks', time0: t0 + 23_500, name: 'pwsh', dt: [500], args: ['echo hi'] },
          ],
        },
      },
    },
    { event: { type: 'step/end', time: t0 + 25_050, data: { turn: 1, step: 2 } } },
  ];

  const stats = summarizeSessionTelemetry(entries);
  assert.ok(stats);
  assert.equal(stats.turns, 1);
  assert.equal(stats.steps, 2);
  assert.equal(stats.tokensPerSecond, 100);
});

test('augmentWindowsToolPath appends local Python/uv and bundled fallback without overriding existing PATH', () => {
  const root = mkdtempSync(join(tmpdir(), 'weftmate-path-test-'));
  try {
    const home = join(root, 'home');
    const localAppData = join(root, 'local');
    const resources = join(root, 'app', 'resources');
    const uvBin = join(home, '.local', 'bin');
    const py313 = join(localAppData, 'Programs', 'Python', 'Python313');
    const py313Scripts = join(py313, 'Scripts');
    const bundledPy = join(resources, 'memory-runtime', 'python');
    for (const dir of [uvBin, py313, py313Scripts, bundledPy]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(uvBin, 'uv.exe'), '');
    writeFileSync(join(py313, 'python.exe'), '');
    writeFileSync(join(bundledPy, 'python.exe'), '');

    const env: NodeJS.ProcessEnv = { Path: 'C:\\Existing\\Bin' };
    augmentWindowsToolPath(env, { platform: 'win32', home, localAppData, resourcesPath: resources });
    const parts = (env.Path || '').split(';');
    assert.equal(parts[0], 'C:\\Existing\\Bin', 'Existing PATH must stay first');
    assert.ok(parts.includes(uvBin), 'uv bin should be appended');
    assert.ok(parts.includes(py313), 'Python313 should be appended');
    assert.ok(parts.includes(py313Scripts), 'Python313 Scripts should be appended');
    assert.ok(parts.includes(bundledPy), 'Bundled Python fallback should be appended');
    assert.ok(parts.indexOf(py313) < parts.indexOf(bundledPy), 'User Python should precede bundled fallback');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('next-suggestions routes to dedicated backgroundModelProfileId to protect foreground KV cache', async () => {
  const events: any[] = [
    { seq: 1, type: 'user.message', data: { text: '写一份报告' } },
    { seq: 2, type: 'assistant.message', data: { text: '已经整理好了报告提纲。' } },
    { seq: 3, type: 'turn.ended', data: { reason: 'completed' } },
  ];
  const account: any = {
    backgroundModelProfileId: 'bg-fast',
    sessions: { s: { origin: 'personal-remote', modelProfileId: 'main-single-slot' } },
    commands: {},
    personalization: { nextSuggestionsEnabled: true },
  };
  const usedProfiles: string[] = [];
  const usedModels: string[] = [];
  const context: any = {
    accountState: () => account,
    authenticate: () => ({ deviceId: 'd' }),
    messageModelUsable: () => true,
    modelSelectable: () => true,
    readJson: async (req: any) => req.body,
    json: (_res: any, _status: number, value: any) => value,
    backend: {
      describeSession: async () => ({ running: false }),
      readEvents: async () => ({ events }),
      listModels: async () => [
        { id: 'main-single-slot', model: 'local-fast-uncensored', configured: true },
        { id: 'bg-fast', model: 'mimo-v2.6-flash', configured: true },
      ],
      modelCompletion: async (input: any) => {
        usedProfiles.push(input.profileId);
        usedModels.push(input.body.model);
        await input.onStart();
        return Response.json({ choices: [{ message: { content: '{"suggestions":["继续润色细节"]}' } }] });
      },
    },
    usage: { begin: async () => 'ticket', finish: async () => {} },
  };
  const service = createNextSuggestions(context, { timeoutMs: 1000, watchMs: 20 });
  const run = () => service.handle(
    { body: { kind: 'replies', requestId: 'req-1' } },
    new EventEmitter(),
    new URL('http://unit/personal/v1/sessions/s/suggestions'),
    'owner-1',
    's',
  );
  const res1 = await run();
  assert.deepEqual(res1.suggestions, ['继续润色细节']);
  assert.deepEqual(usedProfiles, ['bg-fast'], 'Must route to background model instead of foreground single-slot model');
  assert.deepEqual(usedModels, ['mimo-v2.6-flash']);

  // When backgroundModelProfileId is cleared, falls back to session.modelProfileId
  account.backgroundModelProfileId = null;
  const res2 = await run();
  assert.deepEqual(res2.suggestions, ['继续润色细节']);
  assert.deepEqual(usedProfiles, ['bg-fast', 'main-single-slot']);
  assert.deepEqual(usedModels, ['mimo-v2.6-flash', 'local-fast-uncensored']);
});

test('personal-memory deriveMessages deduplicates legacy repeated plugin IDs and keeps prompt prefix clean', () => {
  const handlers = new Map<string, any>();
  const cleanups: Array<() => void> = [];
  const prevEnv = process.env.WEFTMATE_PERSONAL_MEMORY_ENABLED;
  process.env.WEFTMATE_PERSONAL_MEMORY_ENABLED = '1';
  try {
    applyMemoryPlugin({
      on(event: string, fn: any) { handlers.set(event, fn); },
      effect(fn: () => (() => void) | void) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose); },
    });
    const memMsg = { id: 'mem-1', role: 'user', source: { kind: 'weftmate-personal-memory' }, content: [{ type: 'text', text: 'MEM' }] };
    const ctxMsg = { id: 'ctx-1', role: 'user', source: { kind: 'weftmate-session-context' }, content: [{ type: 'text', text: 'CTX' }] };
    const userMsg = { id: 'usr-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'HI' }] };
    const assistant1 = { id: 'ast-1', role: 'assistant', source: { kind: 'assistant' }, content: [{ type: 'text', text: 'TOOL' }] };
    const tool1 = { id: 'tool-1', role: 'tool', source: { kind: 'tool' }, content: [{ type: 'text', text: 'OK' }] };
    const session: any = {
      id: 'session-dedup',
      header: { agentPreset: 'personal-remote' },
      events: [],
      deriveMessages() {
        // Simulate legacy session with 3 repeated copies of mem-1 and ctx-1 across tool steps
        return [memMsg, ctxMsg, userMsg, assistant1, tool1, memMsg, ctxMsg, memMsg, ctxMsg];
      },
      append(type: string, data: any) { return { type, data }; },
    };
    session[Symbol.for('weftmate.memoryRecall')] = { turn: 1, memories: [], messageId: 'mem-1' };
    handlers.get('session/created')(session);

    const derived = session.deriveMessages();
    assert.deepEqual(
      derived.map((m: any) => m.id),
      ['mem-1', 'ctx-1', 'usr-1', 'ast-1', 'tool-1'],
      'Duplicate plugin IDs must collapse to a single stable copy without shifting turn history',
    );
  } finally {
    for (const dispose of cleanups) dispose();
    if (prevEnv === undefined) delete process.env.WEFTMATE_PERSONAL_MEMORY_ENABLED;
    else process.env.WEFTMATE_PERSONAL_MEMORY_ENABLED = prevEnv;
  }
});

test('Route A: stableDerivedOrder keeps Step-1 context before user and leaves mid-turn messages strictly append-only', () => {
  const usr = { id: 'usr-1', role: 'user', source: { kind: 'user' } };
  const rt = { id: 'runtime-1', role: 'user', source: { kind: 'runtime-context' } };
  const ast = { id: 'ast-1', role: 'assistant', source: { kind: 'assistant' } };
  const tool = { id: 'tool-1', role: 'tool', source: { kind: 'tool' } };
  const midTurnReminder = { id: 'mid-1', role: 'user', source: { kind: 'weftmate-personal-tool-loop' } };
  const step1 = stableDerivedOrder([usr, rt]);
  const step2 = stableDerivedOrder([usr, rt, ast, tool, midTurnReminder]);
  assert.deepEqual(step1.map((m: any) => m.id), ['runtime-1', 'usr-1']);
  assert.deepEqual(
    step2.map((m: any) => m.id),
    ['runtime-1', 'usr-1', 'ast-1', 'tool-1', 'mid-1'],
    'Mid-turn plugin message must stay appended after tool result instead of teleporting before user and busting KV cache',
  );
  // Prefix of step2 must be byte-for-byte identical to step1!
  assert.deepEqual(step2.slice(0, step1.length).map((m: any) => m.id), step1.map((m: any) => m.id));
});

test('Route A: directTools system prompt stays lean and static; FsError keeps exact path and line diagnostics', () => {
  const projected = presentPersonalPrompt(
    { sections: [{ name: 'persona', text: 'You are WeftMate.' }], tools: [{ name: 'pwsh', description: 'shell' }, { name: 'health_query', description: 'health' }] },
    new Set(['pwsh', 'health_query']),
    { directTools: true, includeHealthGuidance: false },
  );
  assert.deepEqual(projected.sections.map((s: any) => s.name), ['persona', 'weftmate:native-addendum']);
  const fsErr = modelToolFailure('read', {
    isError: true,
    error: { name: 'FsError', code: 'FS_NOT_FOUND', message: 'offset 200 is out of range for "src/app.ts" (142 lines)' },
    content: [{ type: 'text', text: 'offset 200 is out of range for "src/app.ts" (142 lines)' }],
  });
  const text = JSON.stringify(fsErr);
  assert.match(text, /src\/app\.ts/, 'Model must still see exact file path');
  assert.match(text, /142 lines/, 'Model must still see exact line count');

  assert.equal(isUnrestrictedAllowAll({ mode: 'allow-all' }), true);
  assert.equal(isUnrestrictedAllowAll({ mode: 'allow-all', project: { permission: 'write' } }), true);
  assert.equal(isUnrestrictedAllowAll({ mode: 'allow-all', project: { permission: 'read-only' } }), false);
  assert.equal(isUnrestrictedAllowAll({ mode: 'allow-all', permissionRules: { delete: 'deny' } }), false);
  assert.equal(isUnrestrictedAllowAll({ mode: 'auto' }), false);
});
