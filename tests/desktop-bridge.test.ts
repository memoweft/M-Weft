import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDesktopBridge } from '../src/personal-access/desktop-bridge.mjs';
import { LineStreamBuffer, parseDslLine } from '../src/personal-access/desktop-pilot/dsl-parser.mjs';
import { SafetyGate } from '../src/personal-access/desktop-pilot/safety-gate.mjs';
import { ActionCache } from '../src/personal-access/desktop-pilot/action-cache.mjs';
import { resolveEmbeddedExecutorPaths } from '../src/personal-access/desktop-pilot/win-executor-client.mjs';
import { presentPersonalPrompt } from '../src/plugins/personal-prompt.mjs';

test('embedded DSL parser and streaming line buffer handle think blocks and actions', () => {
  const buf = new LineStreamBuffer();
  const lines = [
    ...buf.feed('<think>分析窗口\n忽略这行</think>type_id 3 "稻香"\nkey '),
    ...buf.feed('ENTER\ndone "已播放"\n'),
    ...buf.flush(),
  ];
  assert.deepEqual(lines, ['type_id 3 "稻香"', 'key ENTER', 'done "已播放"']);
  const a1 = parseDslLine(lines[0]);
  assert.equal(a1?.cmd, 'type_id');
  assert.equal(a1?.args.id, 3);
  assert.equal(a1?.args.text, '稻香');
  const a2 = parseDslLine(lines[1]);
  assert.equal(a2?.cmd, 'key');
  assert.equal(a2?.args.name, 'ENTER');
});

test('embedded SafetyGate blocks payment clicks, face verification pages, and loops', () => {
  const gate = new SafetyGate({ maxSteps: 10, loopRepeatLimit: 3 });
  const risk = gate.checkPageRisk({ uiTree: '[1] Text:"请完成人脸识别核验"' });
  assert.equal(risk.allowed, false);

  const payState = {
    pageSig: 'pay#1',
    uiTree: '[1] Button:"立即支付 99元"',
    elements: [{ id: 1, role: 'Button', text: '立即支付 99元' }],
  };
  const payDecision = gate.checkAction(parseDslLine('click_id 1'), payState);
  assert.equal(payDecision.allowed, false);
  assert.match(payDecision.reason, /立即支付/);

  const normalState = { pageSig: 'app#1', uiTree: '[2] Button:"刷新"', elements: [{ id: 2, role: 'Button', text: '刷新' }] };
  assert.equal(gate.checkAction(parseDslLine('click_id 2'), normalState).allowed, true);
  assert.equal(gate.checkAction(parseDslLine('click_id 2'), normalState).allowed, true);
  const loopDecision = gate.checkAction(parseDslLine('click_id 2'), normalState);
  assert.equal(loopDecision.allowed, false);
  assert.match(loopDecision.reason, /死循环/);
});

test('embedded desktop-bridge executes status, observe, act, streaming SSE run, and cache hit without external server', async () => {
  const executed = [];
  let observeTurn = 0;
  let stopCalled = 0;
  const mockExecutor = {
    async status() {
      return { ok: true, connected: true, platform: 'win', lastApp: 'cloudmusic.exe', windowTitle: '网易云音乐' };
    },
    async observe() {
      observeTurn += 1;
      if (observeTurn <= 2) {
        return {
          ok: true,
          platform: 'win',
          appId: 'cloudmusic.exe',
          pageSig: 'cloudmusic#search',
          skeletonSig: 'cloudmusic#search',
          source: 'uia',
          elementCount: 2,
          extractMs: 18,
          uiTree: 'Window: 网易云音乐\n[1] Edit:"搜索"\n[2] Button:"播放"',
          elements: [
            { id: 1, role: 'Edit', text: '搜索' },
            { id: 2, role: 'Button', text: '播放' },
          ],
        };
      }
      return {
        ok: true,
        platform: 'win',
        appId: 'cloudmusic.exe',
        pageSig: 'cloudmusic#playing',
        skeletonSig: 'cloudmusic#playing',
        source: 'uia',
        elementCount: 1,
        extractMs: 12,
        uiTree: 'Window: 网易云音乐\n[1] Text:"正在播放 稻香"',
        elements: [{ id: 1, role: 'Text', text: '正在播放 稻香' }],
      };
    },
    async execute(act) {
      executed.push(act.rawLine);
      return { ok: true };
    },
    async stop() { stopCalled += 1; },
    close() {},
  };

  let llmCalls = 0;
  const mockFetch = async () => {
    llmCalls += 1;
    const text = llmCalls === 1
      ? 'data: {"choices":[{"delta":{"content":"type_id 1 \\"稻香\\"\\n"}}]}\n\ndata: {"choices":[{"delta":{"content":"key ENTER\\n"}}]}\n\ndata: [DONE]\n\n'
      : 'data: {"choices":[{"delta":{"content":"done \\"已在网易云播放稻香\\"\\n"}}]}\n\ndata: [DONE]\n\n';
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(text));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const bridge = createDesktopBridge({
    executor: mockExecutor,
    resolveModel: async () => ({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'qwen4-35b-a3b',
      apiKey: 'local-key',
      supportsVision: true,
    }),
    fetchImpl: mockFetch,
  });

  try {
    const st = await bridge.invoke({ desktopAction: 'status' });
    assert.equal(st.ok, true);
    assert.equal(st.engine, 'embedded');
    assert.equal(st.lastApp, 'cloudmusic.exe');

    const obs = await bridge.invoke({ desktopAction: 'observe', args: { withImage: false } });
    assert.equal(obs.ok, true);
    assert.equal(obs.elementCount, 2);

    const run = await bridge.invoke({
      desktopAction: 'run',
      ownerId: 'owner-1',
      sessionId: 'sess-1',
      args: { goal: '在网易云音乐播放稻香', timeoutSec: 20 },
    });
    assert.equal(run.ok, true);
    assert.equal(run.status, 'done');
    assert.equal(run.message, '已在网易云播放稻香');
    assert.deepEqual(executed, ['type_id 1 "稻香"', 'key ENTER']);

    const stopped = await bridge.invoke({ desktopAction: 'stop' });
    assert.equal(stopped.ok, true);
    assert.ok(stopCalled >= 1);
  } finally {
    bridge.close();
  }
});

test('ActionCache hits and invalidates after repeated failures', () => {
  const cache = new ActionCache(null);
  cache.recordSuccess('win', 'cloudmusic.exe', 'sig1', '播放稻香', ['type_id 1 "稻香"', 'key ENTER']);
  assert.deepEqual(cache.lookup('win', 'cloudmusic.exe', 'sig1', '播放稻香'), ['type_id 1 "稻香"', 'key ENTER']);
  cache.recordFailure('win', 'cloudmusic.exe', 'sig1', '播放稻香');
  assert.ok(cache.lookup('win', 'cloudmusic.exe', 'sig1', '播放稻香'));
  cache.recordFailure('win', 'cloudmusic.exe', 'sig1', '播放稻香');
  assert.equal(cache.lookup('win', 'cloudmusic.exe', 'sig1', '播放稻香'), null);
});

test('personal-prompt exposes native desktop description and device routing guidance', () => {
  const presented = presentPersonalPrompt(
    {
      sections: [{ id: 'base', content: 'Base' }],
      tools: [
        { name: 'desktop', description: 'raw' },
        { name: 'phone', description: 'raw' },
        { name: 'browser', description: 'raw' },
      ],
    },
    new Set(['desktop', 'phone', 'browser']),
    { directTools: true, includeHealthGuidance: false },
  );
  const desktopTool = presented.tools.find((t) => t.name === 'desktop');
  assert.ok(desktopTool);
  assert.match(desktopTool.description, /Desktop GUI Engine/);
  const systemText = presented.sections.map((s) => s.content || s.text || '').join('\n');
  assert.match(systemText, /directly invoke the native `desktop` tool/);
});

test('resolveEmbeddedExecutorPaths finds NSIS component memory-runtime python via runtime-components.json', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'mweft-pilot-paths-'));
  try {
    const installDir = path.join(base, 'WeftMate');
    const resourcesDir = path.join(installDir, 'resources');
    const hash = 'a'.repeat(64);
    const compPythonDir = path.join(`${installDir}.components`, 'memory', hash.slice(0, 16), 'python');
    const scriptDir = path.join(resourcesDir, 'desktop-pilot', 'win_executor');
    const vendorDir = path.join(resourcesDir, 'desktop-pilot', 'vendor');
    mkdirSync(compPythonDir, { recursive: true });
    mkdirSync(scriptDir, { recursive: true });
    mkdirSync(vendorDir, { recursive: true });
    writeFileSync(path.join(compPythonDir, 'python.exe'), '');
    writeFileSync(path.join(scriptDir, 'stdio_agent.py'), '');
    writeFileSync(
      path.join(resourcesDir, 'runtime-components.json'),
      JSON.stringify({ schemaVersion: 1, components: { 'memory-runtime': hash } }),
    );
    const resolved = resolveEmbeddedExecutorPaths({ resourcesPath: resourcesDir });
    assert.equal(resolved.pythonPath, path.join(compPythonDir, 'python.exe'));
    assert.equal(resolved.scriptPath, path.join(scriptDir, 'stdio_agent.py'));
    assert.equal(resolved.vendorDir, vendorDir);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
