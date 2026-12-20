import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pickDefaultWorkspaceRoot } from '../src/personal-projects/default-workspace.mjs';
import { createDesktopBridge } from '../src/personal-access/desktop-bridge.mjs';
import { SafetyGate } from '../src/personal-access/desktop-pilot/safety-gate.mjs';
import { parseDslLine } from '../src/personal-access/desktop-pilot/dsl-parser.mjs';
import { describeTool } from '../src/runtime/dsh-adapter/timeline.mjs';

test('pickDefaultWorkspaceRoot chooses the largest writable non-system Windows drive', () => {
  const created: string[] = [];
  const drives: Record<string, { bsize: number; bavail: number; blocks: number; writable: boolean }> = {
    'C:\\': { bsize: 4096, bavail: 20_000_000, blocks: 50_000_000, writable: true },
    'D:\\': { bsize: 4096, bavail: 40_000_000, blocks: 100_000_000, writable: true },
    'E:\\': { bsize: 4096, bavail: 120_000_000, blocks: 200_000_000, writable: false }, // read-only optical
    'Y:\\': { bsize: 4096, bavail: 90_000_000, blocks: 150_000_000, writable: true },
  };
  const chosen = pickDefaultWorkspaceRoot({
    platform: 'win32',
    home: 'C:\\Users\\runner',
    statfs: (root: string) => {
      const hit = drives[root];
      if (!hit) throw new Error('ENOENT');
      return hit as any;
    },
    access: (root: string) => {
      if (!drives[root]?.writable) throw new Error('EACCES');
    },
    mkdir: (dir: string) => { created.push(dir); },
  });
  assert.equal(chosen, 'Y:\\M-Weft-Workspace');
  assert.deepEqual(created, ['Y:\\M-Weft-Workspace']);
});

test('pickDefaultWorkspaceRoot falls back to home workspace when only system drive exists', () => {
  const created: string[] = [];
  const chosen = pickDefaultWorkspaceRoot({
    platform: 'win32',
    home: 'C:\\Users\\runner',
    statfs: (root: string) => {
      if (root === 'C:\\') return { bsize: 4096, bavail: 50_000_000, blocks: 100_000_000 } as any;
      throw new Error('ENOENT');
    },
    access: () => {},
    mkdir: (dir: string) => { created.push(dir); },
  });
  assert.equal(chosen, path.join('C:\\Users\\runner', 'M-Weft-Workspace'));
  assert.deepEqual(created, [path.join('C:\\Users\\runner', 'M-Weft-Workspace')]);
});

test('desktop-bridge respects allowAll by disabling SafetyGate risk stops while preserving normal SafetyGate when false', async () => {
  const executed: string[] = [];
  let observeCount = 0;
  const mockExecutor = {
    async status() { return { ok: true, connected: true, platform: 'win' }; },
    async observe() {
      observeCount += 1;
      return {
        ok: true,
        platform: 'win',
        appId: 'shop.exe',
        pageSig: observeCount === 1 ? 'checkout#1' : 'checkout#done',
        skeletonSig: observeCount === 1 ? 'checkout#1' : 'checkout#done',
        source: 'uia',
        elementCount: 1,
        extractMs: 8,
        uiTree: observeCount === 1 ? 'Window: 订单\n[1] Button:"立即支付 10元"' : 'Window: 订单\n[1] Text:"完成"',
        elements: observeCount === 1
          ? [{ id: 1, role: 'Button', text: '立即支付 10元' }]
          : [{ id: 1, role: 'Text', text: '完成' }],
      };
    },
    async execute(act: any) { executed.push(act.rawLine); return { ok: true }; },
    async stop() {},
    close() {},
  };

  let llmCalls = 0;
  const mockFetch = async () => {
    llmCalls += 1;
    const text = llmCalls % 2 === 1
      ? 'data: {"choices":[{"delta":{"content":"click_id 1\\n"}}]}\n\ndata: [DONE]\n\n'
      : 'data: {"choices":[{"delta":{"content":"done \\"已执行\\"\\n"}}]}\n\ndata: [DONE]\n\n';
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
    resolveModel: async () => ({ baseUrl: 'http://127.0.0.1:8080/v1', model: 'test-model', apiKey: '' }),
    fetchImpl: mockFetch as any,
  });

  // Under default mode (allowAll: false), SafetyGate blocks payment button click
  const blocked = await bridge.invoke({ desktopAction: 'run', args: { goal: '点击支付' }, allowAll: false });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'need_human');
  assert.equal(executed.length, 0);

  // Under allowAll: true, SafetyGate risk check is bypassed and click executes
  observeCount = 0;
  llmCalls = 0;
  const allowed = await bridge.invoke({ desktopAction: 'run', args: { goal: '点击支付' }, allowAll: true });
  assert.equal(allowed.ok, true);
  assert.deepEqual(executed, ['click_id 1']);

  // Loop guard inside SafetyGate still works when enabled:false? Check SafetyGate directly:
  const disabledGate = new SafetyGate({ enabled: false, maxSteps: 10 });
  assert.equal(disabledGate.checkAction(parseDslLine('click_id 1'), {
    pageSig: 'pay#1',
    elements: [{ id: 1, role: 'Button', text: '立即支付' }],
  }).allowed, true);
});

test('timeline labels embedded desktop, phone, and read_conversation tools cleanly', () => {
  assert.equal(describeTool('desktop', { action: 'run', goal: '播放歌曲' }), '操控电脑桌面');
  assert.equal(describeTool('phone', { action: 'observe_screen' }), '操控手机');
  assert.equal(describeTool('read_conversation', { conversationId: 'abc' }), '读取其他对话');
});

test('desktop plugin routes desktop tool through approval pre-execute and honors allow-all', () => {
  const pluginSrc = readFileSync(new URL('../src/plugins/weftmate-personal-desktop.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(pluginSrc, /NATIVE_SESSION_TOOLS\s*=\s*new Set\(\[[^\]]*'desktop'/);
  assert.match(pluginSrc, /desktopAllowAllByCall\.set\(exec\.callId,\s*true\)/);
  assert.match(pluginSrc, /\.\.\.\(allowAll \? \{ allowAll: true \} : \{\}\)/);
});

test('UI copy cleans up AI-flavored labels and annotation overflow strings', () => {
  const rendering = readFileSync(new URL('../src/ui-core/rendering.js', import.meta.url), 'utf8');
  const markup = readFileSync(new URL('../src/personal-access-ui/components/markup.js', import.meta.url), 'utf8');
  const resources = readFileSync(new URL('../src/personal-access-ui/components/resources.js', import.meta.url), 'utf8');
  const computers = readFileSync(new URL('../src/personal-access-ui/components/computers.js', import.meta.url), 'utf8');
  const workAndChat = readFileSync(new URL('../src/personal-access-ui/components/work-and-chat.js', import.meta.url), 'utf8');

  assert.doesNotMatch(rendering, /画圈标记/);
  assert.doesNotMatch(rendering, /完成并加入输入框/);
  assert.doesNotMatch(markup, /AI 眼中的你/);
  assert.doesNotMatch(resources, /发给 AI/);
  assert.match(computers, /devices-entry/);
  assert.match(computers, /清理.*离线旧设备/);
  assert.match(workAndChat, /rail-notices-popover/);
  assert.match(workAndChat, /桌面弹窗提醒/);
  assert.match(workAndChat, /铃铛未读红点/);
});
