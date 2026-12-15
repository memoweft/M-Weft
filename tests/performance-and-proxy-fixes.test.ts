import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createPersonalMemoryManager } from '../src/personal-memory/index.mjs';
import { createModelScheduler } from '../src/model-scheduler.mjs';
import { acquireModelSlot } from '../src/model-scheduler-client.mjs';
import { clearNonSwitcherOrigin, suggestionModelReady } from '../src/background-model-selection.mjs';
import {
  parseWindowsProxyOverride,
  parseWindowsProxyRegistryOutput,
  parseWindowsProxyServer,
  resolveWindowsSystemProxyEnv,
} from '../src/windows-system-proxy.mjs';

test('desktop preset syncs connector tools before tools.resolve so Turn 1 and Turn 2 expose identical tool lists', async () => {
  const vendorPkgUrl = pathToFileURL(join(process.cwd(), 'vendor', 'dsh-runtime', 'package.json')).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('@deepseek-ai/') && context.parentURL !== vendorPkgUrl) {
        return next(specifier, { ...context, parentURL: vendorPkgUrl });
      }
      return next(specifier, context);
    },
  });
  let applyDesktopPreset: any;
  try {
    ({ apply: applyDesktopPreset } = await import('../src/plugins/weftmate-personal-desktop-preset.mjs'));
  } finally {
    hooks.deregister();
  }
  const registered = new Map<string, any>();
  const effects: Array<() => void> = [];
  const assembleListeners: Array<(...args: any[]) => any> = [];
  const toolsService: any = {
    register(def: any) {
      registered.set(def.name, def);
      return () => { registered.delete(def.name); };
    },
    async resolve({ agent }: any) {
      const snapshot = new Map(registered);
      return { view: (scope: any) => (scope === agent ? snapshot : new Map()), dispose() {} };
    },
    schemas(scope: any, toolSet?: any) {
      const map = toolSet ? toolSet.view(scope) : registered;
      return [...map.values()].map((d: any) => ({ name: d.name, description: d.description, parameters: d.parameters }));
    },
  };
  const systemPromptService: any = {
    async assemble(context: any) {
      const base = { system: 'base', sections: [], tools: toolsService.schemas(context.scope, context.toolSet) };
      return assembleListeners.reduceRight(
        (next, fn) => () => fn(base, context, next),
        async () => base,
      )();
    },
  };
  let policyCalls = 0;
  const ctx: any = {
    tools: toolsService,
    get(name: string) {
      if (name === 'tools') return toolsService;
      if (name === 'systemPrompt') return systemPromptService;
      return undefined;
    },
    on(event: string, listener: (...args: any[]) => any) {
      if (event === 'system-prompt/assemble') assembleListeners.push(listener);
    },
    effect(fn: () => () => void) {
      const dispose = fn();
      if (typeof dispose === 'function') effects.push(dispose);
    },
    [Symbol.for('weftmate.policyFor')]: async () => {
      policyCalls++;
      return {
        connectorTools: [{
          name: 'mcp__c_fixture__read_local_time',
          connectorId: 'clock',
          connectorName: '时间',
          rawName: 'read_local_time',
          description: '读取本机时间',
          parameters: { type: 'object', properties: {} },
          category: 'read',
        }],
      };
    },
  };
  applyDesktopPreset(ctx);
  try {
    const agent: any = {
      ctx: { tools: toolsService },
      session: { id: 'session-turn1-cache', header: { agentPreset: 'personal-remote', origin: 'user' }, events: [] },
    };
    const turn1ToolSet = await toolsService.resolve({ agent });
    assert.ok(turn1ToolSet.view(agent).has('mcp__c_fixture__read_local_time'), 'connector tool admitted on Turn 1');
    const turn1 = await systemPromptService.assemble({ scope: agent, toolSet: turn1ToolSet });

    const turn2ToolSet = await toolsService.resolve({ agent });
    const turn2 = await systemPromptService.assemble({ scope: agent, toolSet: turn2ToolSet });

    const turn1Names = turn1.tools.map((t: any) => t.name);
    const turn2Names = turn2.tools.map((t: any) => t.name);
    assert.ok(turn1Names.includes('mcp__c_fixture__read_local_time'));
    assert.deepEqual(turn1Names, turn2Names, 'Turn 1 and Turn 2 tool lists stay identical to preserve KV cache');
    assert.ok(policyCalls >= 1);
  } finally {
    for (const dispose of effects) dispose();
  }
});

test('personal memory recall deduplicates reordered E2 batch snapshots while retaining all dependencies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weftmate-mem-dedupe-'));
  const owner = 'owner-00000000-0000-4000-8000-000000000002';
  const methods = [
    'initialize', 'capabilities', 'health', 'shutdown', 'ingest_boundary', 'preview_recall',
    'preview_recall_batch', 'query_interactions', 'query_world', 'query_evidence', 'query_provenance',
    'submit_command', 'query_command_receipt', 'retry_delete_storage_cleanup',
  ];
  const rpcFactory = () => ({
    child: {},
    async close() {},
    async request(method: string, params: any = {}) {
      if (method === 'capabilities') return { protocol: 'memoweft.dsh_rpc', protocol_version: 2, schema_version: 1, methods };
      if (method === 'initialize') {
        return {
          runtime: { subject_id: owner, db_path: join(params.dsh_home, 'memoweft', 'memoweft.sqlite3') },
          capabilities: { subject_id: owner, methods, services: { command: { operations: ['delete_evidence'] } } },
        };
      }
      if (method === 'health') return { runtime: { subject_id: owner, route_ready: true } };
      if (method === 'query_world') return { world_revision: 3 };
      if (method === 'query_interactions') return { rendered_context: '' };
      if (method === 'preview_recall_batch') {
        return {
          snapshots: [
            {
              world_revision: 3,
              preview: {
                count: 2,
                selected_item_ids: [['cognition', 'c1'], ['evidence', 'e1']],
                rendered_recall: '记忆：用户喜欢简短回复\n用户原话 [2026-12-12T04:00:00Z]: 回答简短点\n用户原话 [2026-12-11T08:00:00Z]: 用中文聊',
              },
            },
            {
              world_revision: 3,
              preview: {
                count: 2,
                selected_item_ids: [['cognition', 'c1'], ['evidence', 'e1'], ['evidence', 'e2']],
                // Same lines in a different order plus one distinct line
                rendered_recall: '记忆：用户喜欢简短回复\n用户原话 [2026-12-11T08:00:00Z]: 用中文聊\n用户原话 [2026-12-12T04:00:00Z]: 回答简短点\n记忆：用户偏好深色模式',
              },
            },
            {
              world_revision: 3,
              preview: {
                count: 2,
                selected_item_ids: [['cognition', 'c1'], ['evidence', 'e1']],
                rendered_recall: '用户原话 [2026-12-12T04:00:00Z]: 回答简短点\n记忆：用户喜欢简短回复\n用户原话 [2026-12-11T08:00:00Z]: 用中文聊',
              },
            },
          ],
        };
      }
      throw new Error(`Unexpected method ${method}`);
    },
  });
  const manager = createPersonalMemoryManager({
    root, enabled: true, python: join(root, 'python.exe'), pythonPath: root,
    baseUrl: 'http://127.0.0.1:1/v1', model: '@current', credential: () => 'synthetic', rpcFactory,
  });
  try {
    const recalled = await manager.recall(owner, { query: '你好', sessionId: 'sess-dedupe', modelTier: 'local' });
    assert.equal(recalled.state, 'ready');
    const occurrences = recalled.contextText.match(/记忆：用户喜欢简短回复/g) ?? [];
    assert.equal(occurrences.length, 1, 'duplicate memory line emitted only once');
    const quoteOccurrences = recalled.contextText.match(/回答简短点/g) ?? [];
    assert.equal(quoteOccurrences.length, 1, 'duplicate quote line emitted only once');
    assert.match(recalled.contextText, /记忆：用户偏好深色模式/, 'distinct memory line is preserved');
    const depIds = recalled.model_context_dependencies.world_items.map((w: any) => `${w.object_kind}:${w.item_id}`);
    assert.ok(depIds.includes('cognition:c1'));
    assert.ok(depIds.includes('evidence:e1'));
    assert.ok(depIds.includes('evidence:e2'));
  } finally {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('model scheduler caches non-switcher origin on HTML 200 /props responses instead of probing every call', async () => {
  const origin = 'https://gateway-html-fixture.localdomain';
  clearNonSwitcherOrigin(origin);
  let propsCalls = 0;
  const bridge = await createModelScheduler({
    isIdle: async () => true,
    profileFor: () => ({ id: 'gw', baseUrl: `${origin}/v1`, model: 'qwen4-35b-a3b' }),
    credentialFor: () => 'synthetic',
    backgroundRoute: () => null,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/props')) {
        propsCalls++;
        return new Response('<!doctype html><title>New API</title>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return Response.json({ ok: true });
    },
  });
  try {
    const release1 = await acquireModelSlot('foreground', undefined, bridge.url, { profileId: 'gw', sessionId: 's1' });
    await release1();
    const release2 = await acquireModelSlot('foreground', undefined, bridge.url, { profileId: 'gw', sessionId: 's1' });
    await release2();
    assert.equal(propsCalls, 1, 'HTML /props gateway is cached after the first probe');

    // Also verify suggestionModelReady handles both remote and loopback HTML New API gateways.
    assert.equal(await suggestionModelReady(
      { baseUrl: 'http://127.0.0.1:18310/v1', model: 'qwen4-35b-a3b' },
      {
        fetchImpl: async () => new Response('<!doctype html><title>New API</title>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      },
    ), true);
  } finally {
    clearNonSwitcherOrigin(origin);
    await bridge.close();
  }
});

test('windows system proxy parser resolves host:port, per-scheme rules, and loopback bypass cleanly', () => {
  assert.deepEqual(parseWindowsProxyServer('127.0.0.1:7890'), {
    httpProxy: 'http://127.0.0.1:7890',
    httpsProxy: 'http://127.0.0.1:7890',
  });
  assert.deepEqual(parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892'), {
    httpProxy: 'http://127.0.0.1:7890',
    httpsProxy: 'http://127.0.0.1:7891',
  });
  assert.deepEqual(parseWindowsProxyServer('http://user:pass@127.0.0.1:7890'), {});

  const noProxy = parseWindowsProxyOverride('*example.com;localhost;*.local;127.*;192.168.*;<local>');
  assert.ok(noProxy.split(',').includes('example.com'));
  assert.ok(noProxy.split(',').includes('localhost'));
  assert.ok(noProxy.split(',').includes('127.0.0.1'));
  assert.ok(noProxy.split(',').includes('[::1]'));
  assert.ok(!noProxy.includes('*'));

  const enabledReg = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    127.0.0.1:7890',
    '    ProxyOverride    REG_SZ    *example.org;localhost;<local>',
  ].join('\r\n');
  assert.deepEqual(parseWindowsProxyRegistryOutput(enabledReg), {
    httpProxy: 'http://127.0.0.1:7890',
    httpsProxy: 'http://127.0.0.1:7890',
    noProxy: 'example.org,localhost,127.0.0.1,::1,[::1],.local',
  });

  const disabledReg = enabledReg.replace('0x1', '0x0');
  assert.deepEqual(parseWindowsProxyRegistryOutput(disabledReg), {});

  const resolved = resolveWindowsSystemProxyEnv({}, { platform: 'win32', queryRegistry: () => enabledReg });
  assert.equal(resolved.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(resolved.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.ok(resolved.NO_PROXY.includes('127.0.0.1'));

  // Explicit proxy env or disable flag takes precedence.
  assert.deepEqual(
    resolveWindowsSystemProxyEnv({ HTTPS_PROXY: 'http://127.0.0.1:9999' }, { platform: 'win32', queryRegistry: () => enabledReg }),
    {},
  );
  assert.deepEqual(
    resolveWindowsSystemProxyEnv({ WEFTMATE_DISABLE_SYSTEM_PROXY: '1' }, { platform: 'win32', queryRegistry: () => enabledReg }),
    {},
  );
  assert.deepEqual(
    resolveWindowsSystemProxyEnv({} as any, { platform: 'darwin', queryRegistry: () => enabledReg }),
    {},
  );
});

test('personal-memory keeps Step 1 recall snapshot intact on Step 2 after memory_remember to preserve KV cache, while refreshing after memory_forget', async () => {
  const vendorPkgUrl = pathToFileURL(join(process.cwd(), 'vendor', 'dsh-runtime', 'package.json')).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('@deepseek-ai/') && context.parentURL !== vendorPkgUrl) {
        return next(specifier, { ...context, parentURL: vendorPkgUrl });
      }
      return next(specifier, context);
    },
  });
  const prevEnabled = process.env.WEFTMATE_PERSONAL_MEMORY_ENABLED;
  const prevSend = (process as any).send;
  const prevConnected = Object.getOwnPropertyDescriptor(process, 'connected');
  process.env.WEFTMATE_PERSONAL_MEMORY_ENABLED = '1';
  let recallCalls = 0;
  const registeredTools = new Map<string, any>();
  const listeners = new Map<string, any>();
  const cleanups: Array<() => void> = [];
  let applyMemory: any;
  ({ apply: applyMemory } = await import('../src/plugins/weftmate-personal-memory.mjs'));
  Object.defineProperty(process, 'connected', { value: true, configurable: true });
  (process as any).send = (frame: any, cb?: (err: any) => void) => {
    cb?.(null);
    if (frame?.protocol === 'weftmate.personal-memory.v1') {
      queueMicrotask(() => {
        if (frame.action === 'recall') {
          recallCalls++;
          process.emit('message' as any, {
            protocol: frame.protocol,
            id: frame.id,
            ok: true,
            result: { state: 'ready', contextText: `记忆快照 v${recallCalls}`, memories: [] },
          });
        } else if (frame.action === 'tool') {
          process.emit('message' as any, {
            protocol: frame.protocol,
            id: frame.id,
            ok: true,
            result: { state: 'applied', message: frame.tool?.name === 'memory_forget' ? '已忘掉这件事。' : '已记住这条信息。' },
          });
        }
      });
    }
    return true;
  };
  try {
    applyMemory({
      on(event: string, fn: any) { listeners.set(event, fn); },
      effect(fn: () => (() => void) | void) { const d = fn(); if (typeof d === 'function') cleanups.push(d); },
    });
    const session: any = {
      id: 'sess-mem-kv',
      header: { agentPreset: 'personal-remote', origin: 'user' },
      events: [
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'user/message', data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我记住这台机器' }] } },
      ],
    };
    const agent: any = {
      id: session.id,
      session,
      ctx: { tools: { register(def: any) { registeredTools.set(def.name, def); } } },
    };
    await listeners.get('agent/created')({ agent });
    const preStep = listeners.get('agent/pre-step');
    const userMsg = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我记住这台机器' }] };
    // Step 1 recalls memory once and commits memoryMessage into session.events
    const step1 = await preStep({ agent, turn: 1, step: 1, messages: [userMsg] }, async () => ({ kind: 'enter', messages: [userMsg] }));
    assert.equal(recallCalls, 1);
    const memMsg1 = step1.messages.find((m: any) => m.source?.kind === 'weftmate-personal-memory');
    assert.ok(memMsg1);
    session.events.push({ seq: 3, type: 'user/message', data: memMsg1 });
    // Execute memory_remember on Step 1
    const rememberTool = registeredTools.get('memory_remember');
    await rememberTool.execute({ text: '测试服务器' }, { callId: 'c1' });
    // Step 2 must reuse Step 1's recall snapshot without issuing another recall IPC call or mutating prompt prefix
    const step2 = await preStep({ agent, turn: 1, step: 2, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
    assert.equal(recallCalls, 1, 'memory_remember must NOT trigger a Step-2 recall that busts KV cache');
    assert.equal(step2.messages.length, 0, 'already-visible Step-1 snapshot must not be re-emitted');
    // In contrast, memory_forget mutates existing memories and MUST refresh recall on Step 3
    const forgetTool = registeredTools.get('memory_forget');
    await forgetTool.execute({ query: '旧服务器' }, { callId: 'c2' });
    await preStep({ agent, turn: 1, step: 3, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
    assert.equal(recallCalls, 2, 'memory_forget still refreshes recall on the next step');
  } finally {
    hooks.deregister();
    for (const d of cleanups) d();
    if (prevEnabled === undefined) delete process.env.WEFTMATE_PERSONAL_MEMORY_ENABLED;
    else process.env.WEFTMATE_PERSONAL_MEMORY_ENABLED = prevEnabled;
    (process as any).send = prevSend;
    if (prevConnected) Object.defineProperty(process, 'connected', prevConnected);
    else delete (process as any).connected;
  }
});
