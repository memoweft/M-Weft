import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { nativeTimelineLog, describeTool } from '../src/runtime/dsh-adapter/timeline.mjs';
import { createDshSessionAdapter } from '../src/runtime/dsh-adapter/sessions.mjs';

const entry = (seq: number, type: string, data: any = {}, time = 1700000000000 + seq * 1000) => ({ seq, time, type, data });

test('timeline.mjs subscribes globally to agent/assistant-stream & agent/status and tracks live child subagents', async () => {
  const globalHandlers = new Map<string, Array<(...args: any[]) => void>>();
  const scopedOnlyHandlers = new Map<string, Array<(...args: any[]) => void>>();
  const parentEvents: any[] = [
    entry(0, 'turn/start', { turn: 1 }),
    entry(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '分析项目文档' }] }),
  ];
  const sub1Events: any[] = [];
  const sub2Events: any[] = [];
  const parentSession: any = { id: 's-parent', header: { agentPreset: 'personal-remote', title: '项目文档.md' }, get seq() { return parentEvents.length; }, snapshotEvents: () => parentEvents };
  const sub1Session: any = { id: 'sub-1', header: { origin: 'subagent', parentSession: 's-parent', createdAt: 1700000005000 }, get seq() { return sub1Events.length; }, snapshotEvents: () => sub1Events };
  const sub2Session: any = { id: 'sub-2', header: { origin: 'subagent', parentSession: 's-parent', createdAt: 1700000006000 }, get seq() { return sub2Events.length; }, snapshotEvents: () => sub2Events };
  const sessions = new Map<string, any>([['s-parent', parentSession], ['sub-1', sub1Session], ['sub-2', sub2Session]]);

  const ctx: any = {
    on: (name: string, fn: (...args: any[]) => void, options?: { global?: boolean }) => {
      const target = options?.global ? globalHandlers : scopedOnlyHandlers;
      if (!target.has(name)) target.set(name, []);
      target.get(name)!.push(fn);
    },
    get: (key: string) => key === 'sessions' ? sessions : undefined,
  };
  // Child-scope events (like DSH 0.2.2 agentEvents) only deliver to { global: true } listeners on a parent/plugin ctx.
  const emitChildScoped = (name: string, ...args: any[]) => {
    for (const fn of globalHandlers.get(name) ?? []) fn(...args);
  };
  const emitRoot = (name: string, ...args: any[]) => {
    for (const fn of scopedOnlyHandlers.get(name) ?? []) fn(...args);
    for (const fn of globalHandlers.get(name) ?? []) fn(...args);
  };

  const readLog: any = nativeTimelineLog(ctx, { cache: false });
  const adapter = createDshSessionAdapter({
    sessions: { list: async () => ({ result: { ok: true, value: { items: [{ sessionId: 's-parent', title: '[The following delimited material is a bounded user-provided reference-file excerpt.]\n[BEGIN REFERENCE FILE 1 {"name":"项目文档.md","totalBytes":499097}]' }] } } }) },
    events: {},
  }, { readLog });

  // 1. Child-scoped agent/assistant-stream must reach nativeTimelineLog and deliver live thinking.
  emitChildScoped('agent/assistant-stream', { agent: { session: parentSession }, frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 } });
  const waitParent = readLog.waitForChange('s-parent', 1, 2000);
  emitChildScoped('agent/assistant-stream', { agent: { session: parentSession }, frame: { type: 'chunk', attemptId: 'a1', revision: 2, time: 1700000003000, chunk: { type: 'reasoning-delta', text: '正在逐段梳理文档结构' } } });
  await waitParent;

  const livePage = await adapter.historyPage('s-parent', { afterSeq: 1, includeThinking: true });
  assert.equal(livePage.liveEvents.length, 1);
  assert.equal(livePage.liveEvents[0].data.modelThinking, '正在逐段梳理文档结构');
  assert.equal(livePage.liveEvents[0].data.thinkingActive, true);
  assert.equal(describeTool('workflow', {}), '运行工作流');
  assert.equal(describeTool('working_directory', {}), '查看工作目录');

  // 2. Spawning & updating child subagent sessions wakes parent waitForChange and exposes live subagents metadata.
  const seqBeforeSub = livePage.liveSeq;
  const waitSub = readLog.waitForChange('s-parent', seqBeforeSub, 2000);
  emitRoot('session/created', sub1Session);
  emitRoot('session/created', sub2Session);
  await waitSub;

  emitRoot('session/event', sub1Session, entry(0, 'user/message', { content: [{ type: 'text', text: '分析前半段文档的关键结论' }] }));
  emitRoot('session/event', sub1Session, entry(1, 'tool/call', { callId: 'c1', name: 'read', arguments: { path: 'doc.md' } }));
  emitChildScoped('agent/assistant-stream', { agent: { session: sub1Session }, frame: { type: 'chunk', attemptId: 'sub1-a1', revision: 1, chunk: { type: 'text-delta', text: '前半段核心指标与时间线已完成汇总。' } } });
  emitRoot('session/event', sub2Session, entry(0, 'user/message', { content: [{ type: 'text', text: '分析后半段文档的风险项' }] }));
  emitRoot('session/event', sub2Session, entry(1, 'turn/end', { reason: { kind: 'completed' } }));

  const pageWithSubs = await adapter.historyPage('s-parent', { afterSeq: 1, includeThinking: true });
  assert.equal(pageWithSubs.subagents?.length, 2);
  assert.equal(pageWithSubs.subagents[0].title, '分析前半段文档的关键结论');
  assert.equal(pageWithSubs.subagents[0].status, 'running');
  assert.equal(pageWithSubs.subagents[0].currentTool, '读取文件');
  assert.equal(pageWithSubs.subagents[0].stepCount, 1);
  assert.match(pageWithSubs.subagents[0].livePreview, /前半段核心指标/);
  assert.equal(pageWithSubs.subagents[1].status, 'completed');

  // 3. Raw attachment-wrapper titles are sanitized in list() and describe().
  const listed = await adapter.list();
  assert.equal(listed[0].title, '项目文档.md');
  const described = await adapter.describe('s-parent');
  assert.equal(described?.title, '项目文档.md');
});

test('workflow tool projects subtask metadata and timer >= 60s formats as minutes + seconds', async () => {
  const events = [
    entry(0, 'turn/start', { turn: 1 }),
    entry(1, 'tool/call', { turn: 1, callId: 'wf-1', name: 'workflow', arguments: { prompt: '分段分析项目文档' } }),
    entry(2, 'tool/result', { turn: 1, message: { source: { callId: 'wf-1' }, content: [{ type: 'text', text: 'done' }] } }),
    entry(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
  const adapter = createDshSessionAdapter({ sessions: { list: async () => ({ result: { ok: true, value: { items: [{ sessionId: 's-wf' }] } } }) }, events: {} }, { readLog: async () => events });
  const page = await adapter.historyPage('s-wf', {});
  const step = page.events.find((e: any) => e.type === 'step.started' && e.data?.toolName === 'workflow');
  assert.ok(step?.data?.subtask, 'workflow tool should carry subtask metadata');
  assert.equal(step.data.subtask.name, '工作流子任务');

  // Verify processingStageLabel formats >= 60s as minutes + seconds while preserving < 60s as seconds.
  const ctx: any = { WeftUiCore: { factories: {} }, Date };
  runInNewContext(readFileSync('src/ui-core/composer.js', 'utf8'), ctx);
  const core: any = { state: { ownerId: 'o1', identityGeneration: 1, historyEvents: new Map() } };
  const api = ctx.WeftUiCore.factories.composer(core, {}, { crypto: { randomUUID: () => 'u1' } });
  const now = Date.now();
  assert.equal(api.processingStageLabel({ phase: 'reasoning' }, [{ seq: 1, type: 'turn.started', at: new Date(now - 16_000).toISOString() }], now), '正在思考… 16 秒');
  assert.equal(api.processingStageLabel({ phase: 'reasoning' }, [{ seq: 1, type: 'turn.started', at: new Date(now - 391_000).toISOString() }], now), '正在思考… 6 分 31 秒');
  assert.equal(api.processingStageLabel({ phase: 'reasoning' }, [{ seq: 1, type: 'turn.started', at: new Date(now - 3720_000).toISOString() }], now), '正在思考… 1 小时 2 分');
});

test('composerSubtasks merges live subagents and UI renders live squad strip, >=60s timer, and non-duplicating focused process row', { timeout: 30000 }, async t => {
  const browser = await chromium.launch({ headless: true, ...(process.env.CI ? {} : { channel: 'chrome' }) });
  try {
    await t.test('composer subtasks strip renders live child subagent squad with preview and steps', async () => {
      const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
      await page.setContent('<div id="composer-subtasks" class="composer-subtasks" hidden></div><ol id="transcript"></ol>');
      await page.evaluate(() => {
        Object.assign(globalThis, {
          WeftUiCore: { factories: {} },
          WeftPopover: { position: () => {} },
          WeftIcons: { create: (name: string) => { const s = document.createElement('span'); s.dataset.icon = name; return s; } },
        });
      });
      for (const file of ['ui-core/timeline-model.js', 'ui-core/subtasks.js', 'personal-access-ui/composer-subtasks.js']) {
        await page.addScriptTag({ path: fileURLToPath(new URL('../src/' + file, import.meta.url)) });
      }
      const res = await page.evaluate(() => {
        const g = globalThis as any;
        const now = new Date(Date.now() - 125_000).toISOString();
        const subagents = [
          { sessionId: 'sub-1', title: '前半段指标梳理', status: 'running', startedAt: now, currentTool: '读取文件', stepCount: 3, livePreview: '正在比对前两个阶段的完成进度…', recentSteps: [{ toolName: 'read', summary: '读取文件', state: 'running' }] },
          { sessionId: 'sub-2', title: '后半段风险核查', status: 'running', startedAt: now, currentTool: '搜索内容', stepCount: 2, livePreview: '正在核对交付清单与依赖项…', recentSteps: [{ toolName: 'grep', summary: '搜索内容', state: 'running' }] },
        ];
        const items = g.WeftUiCore.composerSubtasks([], Date.now(), { includeSettled: true, subagents });
        const host = document.getElementById('composer-subtasks')!;
        const root = document.getElementById('transcript')!;
        g.WeftComposerSubtasks.paint(host, items, { scope: 'test-scope', root });
        const trigger = host.querySelector('.subtasks-trigger') as HTMLButtonElement;
        const triggerText = trigger?.textContent || '';
        trigger.click();
        const cards = [...host.querySelectorAll('.subagent-card')].map(el => ({
          title: el.querySelector('strong')?.textContent,
          meta: el.querySelector('.subtask-meta')?.textContent,
          activity: el.querySelector('.subagent-activity')?.textContent,
          preview: el.querySelector('.subagent-preview')?.textContent,
          steps: [...el.querySelectorAll('.subagent-step-chip')].map(c => c.textContent),
        }));
        return { count: items.length, triggerText, hidden: host.hidden, cards };
      });
      assert.equal(res.hidden, false);
      assert.equal(res.count, 2);
      assert.match(res.triggerText, /2 个子代理正在并行工作/);
      assert.equal(res.cards.length, 2);
      assert.equal(res.cards[0].title, '前半段指标梳理');
      assert.match(res.cards[0].meta || '', /2 分 \d+ 秒/);
      assert.match(res.cards[0].activity || '', /读取文件.*3 步/);
      assert.match(res.cards[0].preview || '', /正在比对/);
      assert.deepEqual(res.cards[0].steps, ['读取文件']);
    });

    await t.test('running timer >= 60s renders minutes in WeftTimeline and off-screen focused process row never teleports below long reply', async () => {
      const page = await browser.newPage({ viewport: { width: 1200, height: 700 } });
      await page.setContent(`
        <div id="session-rail"><div class="rail-top"></div></div>
        <div class="assistant-topbar"><span id="assistant-title"></span></div>
        <div id="chat-scroll" style="height:500px;overflow:auto;position:relative">
          <ol id="transcript" style="margin:0;padding:0;list-style:none"></ol>
        </div>
        <div id="chat-intro"><h1></h1></div>
        <button id="load-older"></button><button id="jump-latest"></button>
        <input id="message-text"><section id="approval-bar" hidden></section><p id="model-hint"></p>
      `);
      await page.evaluate(() => {
        const g = globalThis as any;
        Object.assign(g, {
          WeftUiCore: { factories: {} },
          WeftUiComponents: { factories: {} },
          WeftIcons: { create: () => document.createElement('span') },
          WeftQuestionBar: { renderRecord: (row: HTMLElement) => { row.textContent = '已回答 2 个问题'; } },
          WeftContent: {
            create: (text: string, cls: string) => { const n = document.createElement('div'); n.className = cls; n.textContent = text; return n; },
            update: (n: HTMLElement, text: string) => { n.textContent = text; },
            messageCompletionNotice: () => {},
          },
        });
      });
      for (const file of ['ui-core/timeline-model.js', 'ui-core/chat-window.js', 'ui-core/composer.js', 'ui-core/main-chat.js', 'personal-access-ui/timeline.js', 'personal-access-ui/components/steps.js', 'personal-access-ui/components/artifacts.js', 'personal-access-ui/components/main-chat.js']) {
        await page.addScriptTag({ path: fileURLToPath(new URL('../src/' + file, import.meta.url)) });
      }

      const result = await page.evaluate(async () => {
        const g = globalThis as any, noop = () => {};
        const eventsMap = new Map<number, any>();
        const core: any = {
          state: {
            ownerId: 'o1', identityGeneration: 1, selectedChatId: null, selectedSessionId: 's-long',
            activeChatSource: 'desktop', sessions: [{ sessionId: 's-long', sendAvailable: true, running: false }],
            models: [{ id: 'm1' }], modelProfileId: 'm1', online: true, account: {},
            capabilities: { chat: { available: true } }, personalCapabilities: { chatSend: 1 },
            historyEvents: eventsMap, tasks: [], attachmentDrafts: new Map(), personalization: { thinkingDisplay: 'expanded' }, historyGeneration: 0,
          },
          conversationTasks: { entries: new Map() },
          conversationQuestions: { entries: new Map() },
          conversationApprovals: { entries: new Map() },
          timelineEventsForContext: () => [...eventsMap.values()].sort((a, b) => a.seq - b.seq),
          currentAttachmentDrafts: () => [], sendBlocker: () => null, explainSendBlocker: noop,
          conversationTaskContext: () => ({ sessionId: 's-long' }), relatedExecutionSteps: () => [],
          updateFromCommand: noop, desktopBlocker: () => null, readPhoneOutbox: () => null, readPhoneRecovery: () => null, operation: noop,
        };
        const ui: any = {
          element: (tag: string, cls = '', text = '') => { const n = document.createElement(tag); n.className = cls; n.textContent = text; return n; },
          byId: (id: string) => document.getElementById(id),
          appendSessionStatus: noop, readMessageDraft: () => '', clearMessageDraft: noop, historyNotice: noop, toast: noop,
          paintHistoryMessages: (events: any[], list: HTMLElement) => {
            for (const e of events) {
              const row = document.createElement('li');
              row.className = 'message ' + (e.type === 'user.message' ? 'user' : 'assistant');
              const text = document.createElement('div');
              text.className = 'message-text';
              text.textContent = e.data.text || '项目文档.md';
              if (e.type === 'assistant.message') text.style.minHeight = '2200px';
              row.append(text);
              list.append(row);
            }
          },
          renderOlderControl: noop, updateAvailability: noop, renderSessions: noop, paintSelectedSession: noop,
          renderOptimisticMessages: noop, renderConversationTasks: noop, renderTurnStatus: noop,
          beginOlderHistory: noop, restoreOlderHistoryPosition: noop, scrollToLatest: noop, renderTimeline: noop,
          renderConversationApprovals: noop, renderConversationQuestions: noop,
        };
        Object.assign(core, g.WeftUiCore.factories.composer(core, ui, { crypto }));
        Object.assign(core, g.WeftUiCore.factories.mainChat(core, ui, { crypto }));
        Object.assign(ui, g.WeftUiComponents.factories.mainChat(core, ui));
        ui.mountMainChat();

        // 1. First verify running timer >= 60s renders "6 分 31 秒", not "391 秒".
        const runningAt = new Date(Date.now() - 391_000).toISOString();
        eventsMap.set(7, { seq: 7, type: 'task.queued', at: runningAt, data: { taskId: 'cmd-1', requestId: 'req-1', receiptId: 'rcpt-1', text: '' } });
        eventsMap.set(8, { seq: 8, type: 'turn.started', at: runningAt, data: { turn: 1 } });
        eventsMap.set(10, { seq: 10, type: 'task.started', at: runningAt, data: { taskId: 'cmd-1', requestId: 'req-1', receiptId: 'rcpt-1', turn: 1, turnTaskId: 'turn-1' } });
        eventsMap.set(17, { seq: 17, type: 'user.message', at: runningAt, data: { receiptId: 'rcpt-1', text: '' } });
        eventsMap.set(23, { seq: 23, type: 'step.started', at: runningAt, data: { taskId: 'turn-1', stepId: 'st-1', toolName: 'workflow', summary: '运行工作流', state: 'running' } });
        core.observeOptimistic(core.timelineEventsForContext());
        ui.renderMainChat();
        await new Promise(r => requestAnimationFrame(r));
        await new Promise(r => requestAnimationFrame(r));
        const runningElapsed = document.querySelector('.execution-block .progress-elapsed')?.textContent || '';

        // 2. Now complete the turn with a tall 2200px final reply (reproducing a long multi-step turn with answered question).
        const startAt = '2026-10-12T02:49:14.550Z';
        const endAt = '2026-10-12T03:08:29.159Z';
        eventsMap.get(8).at = startAt;
        eventsMap.set(24, { seq: 24, type: 'step.completed', at: '2026-10-12T02:51:51.066Z', data: { taskId: 'turn-1', stepId: 'st-1', toolName: 'workflow', summary: '运行工作流', state: 'completed' } });
        eventsMap.set(37, { seq: 37, type: 'question.asked', at: '2026-10-12T02:50:40.579Z', data: { taskId: 'turn-1', stepId: 'q1', callId: 'q1', toolName: 'ask_user_question', state: 'running', questions: [] } });
        eventsMap.set(38, { seq: 38, type: 'question.answered', at: '2026-10-12T02:50:53.804Z', data: { taskId: 'turn-1', stepId: 'q1', callId: 'q1', toolName: 'ask_user_question', state: 'completed' } });
        eventsMap.set(139, { seq: 139, type: 'assistant.message', at: '2026-10-12T03:08:29.158Z', data: { text: '完整分析报告正文内容。'.repeat(40), streamSeq: 139 } });
        eventsMap.set(140, { seq: 140, type: 'task.ended', at: '2026-10-12T03:08:29.158Z', data: { taskId: 'cmd-1', requestId: 'req-1', receiptId: 'rcpt-1', turn: 1, turnTaskId: 'turn-1', reason: 'completed' } });
        eventsMap.set(141, { seq: 141, type: 'turn.ended', at: endAt, data: { turn: 1, reason: 'completed' } });
        core.observeOptimistic(core.timelineEventsForContext());
        ui.renderMainChat();
        await new Promise(r => requestAnimationFrame(r));
        await new Promise(r => requestAnimationFrame(r));

        // Focus the top process summary (just like clicking it once with the mouse) and scroll down past the 2200px reply.
        const summary = document.querySelector('.execution-block > summary') as HTMLElement;
        summary.focus();
        const box = document.getElementById('chat-scroll')!;
        box.scrollTop = 2000;
        box.dispatchEvent(new Event('scroll'));
        await new Promise(r => requestAnimationFrame(r));
        await new Promise(r => requestAnimationFrame(r));

        const transcript = document.getElementById('transcript')!;
        const blocksAtBottom = [...transcript.querySelectorAll('.execution-block')];
        const childrenAtBottom = [...transcript.children];
        const blockRow = blocksAtBottom[0]?.closest('.main-chat-row');
        const assistantRow = transcript.querySelector('.message.assistant');
        const bottomSpacer = childrenAtBottom.filter(c => c.classList.contains('chat-spacer')).at(-1);
        const topSpacer = childrenAtBottom.filter(c => c.classList.contains('chat-spacer'))[0];

        const focusKept = document.activeElement === summary;
        const blockBeforeAssistant = !!(blockRow && assistantRow && (blockRow.compareDocumentPosition(assistantRow) & Node.DOCUMENT_POSITION_FOLLOWING));
        const blockBeforeBottomSpacer = !!(blockRow && bottomSpacer && (blockRow.compareDocumentPosition(bottomSpacer) & Node.DOCUMENT_POSITION_FOLLOWING));
        const blockBeforeTopSpacer = !!(blockRow && topSpacer && (blockRow.compareDocumentPosition(topSpacer) & Node.DOCUMENT_POSITION_FOLLOWING));
        const blockRect = blockRow?.getBoundingClientRect();
        const boxRect = box.getBoundingClientRect();
        const blockVisibleInBottomViewport = !!(blockRect && blockRect.bottom > boxRect.top && blockRect.top < boxRect.bottom);

        // Scroll back to top and verify canonical order returns cleanly.
        box.scrollTop = 0;
        box.dispatchEvent(new Event('scroll'));
        await new Promise(r => requestAnimationFrame(r));
        await new Promise(r => requestAnimationFrame(r));
        const blocksAtTop = [...transcript.querySelectorAll('.execution-block')];
        const summaryText = blocksAtTop[0]?.querySelector('.inline-progress-text')?.textContent || '';

        return {
          runningElapsed,
          summaryText,
          blockCountAtBottom: blocksAtBottom.length,
          blockCountAtTop: blocksAtTop.length,
          focusKept,
          blockBeforeAssistant,
          blockBeforeBottomSpacer,
          blockBeforeTopSpacer,
          blockVisibleInBottomViewport,
        };
      });

      assert.match(result.runningElapsed, /6 分 3[1-9] 秒/);
      assert.equal(result.summaryText, '用时 19 分钟 14 秒');
      assert.equal(result.blockCountAtBottom, 1);
      assert.equal(result.blockCountAtTop, 1);
      assert.equal(result.focusKept, true);
      assert.equal(result.blockBeforeAssistant, true, 'focused off-screen process row must stay above the final assistant reply');
      assert.equal(result.blockBeforeBottomSpacer, true, 'focused off-screen process row must never teleport after bottom spacer');
      assert.equal(result.blockBeforeTopSpacer, true, 'off-screen focused row above visible window belongs before top spacer');
      assert.equal(result.blockVisibleInBottomViewport, false, 'off-screen focused process row must not appear in the bottom viewport');
    });

    await t.test('side chat paints live thinking and reply chunks in-place and switches header to 正在回复… while text streams', async () => {
      const page = await browser.newPage({ viewport: { width: 1200, height: 700 } });
      await page.setContent(`
        <div id="session-rail"><div class="rail-top"></div></div>
        <div class="assistant-topbar"><span id="assistant-title"></span></div>
        <div id="chat-scroll" style="height:500px;overflow:auto;position:relative">
          <ol id="transcript" style="margin:0;padding:0;list-style:none"></ol>
        </div>
        <div id="chat-intro"><h1></h1></div>
        <button id="load-older"></button><button id="jump-latest"></button>
        <input id="message-text"><section id="approval-bar" hidden></section><p id="model-hint"></p>
      `);
      await page.evaluate(() => {
        const g = globalThis as any;
        Object.assign(g, {
          WeftUiCore: { factories: {} },
          WeftUiComponents: { factories: {} },
          WeftIcons: { create: () => document.createElement('span') },
          WeftContent: {
            create: (text: string, cls: string) => { const n = document.createElement('div'); n.className = cls; n.textContent = text; return n; },
            update: (n: HTMLElement, text: string) => { n.textContent = text; },
            messageCompletionNotice: () => {},
          },
        });
      });
      for (const file of ['ui-core/timeline-model.js', 'ui-core/chat-window.js', 'ui-core/composer.js', 'ui-core/main-chat.js', 'personal-access-ui/timeline.js', 'personal-access-ui/components/steps.js', 'personal-access-ui/components/artifacts.js', 'personal-access-ui/components/main-chat.js']) {
        await page.addScriptTag({ path: fileURLToPath(new URL('../src/' + file, import.meta.url)) });
      }

      const result = await page.evaluate(async () => {
        const g = globalThis as any, noop = () => {};
        const eventsMap = new Map<number, any>();
        let changesResponses: any[] = [];
        const core: any = {
          state: {
            ownerId: 'o1', identityGeneration: 1, selectedChatId: 'chat-side', selectedSessionId: 's-side',
            activeChatSource: 'desktop',
            sessions: [{ sessionId: 's-side', chatId: 'chat-side', sendAvailable: true, running: true, processing: { phase: 'reasoning' } }],
            chats: [{ chatId: 'chat-side', activeSessionId: 's-side', running: true }],
            models: [{ id: 'm1' }], modelProfileId: 'm1', online: true, account: {},
            capabilities: { chat: { available: true } }, personalCapabilities: { chatSend: 1, replyWait: 1 },
            historyEvents: eventsMap, seenSeq: new Set<number>(), tasks: [], attachmentDrafts: new Map(),
            personalization: { thinkingDisplay: 'expanded' }, historyGeneration: 0,
          },
          conversationTasks: { entries: new Map() },
          conversationQuestions: { entries: new Map() },
          conversationApprovals: { entries: new Map() },
          timelineEventsForContext: () => [...eventsMap.values()].sort((a, b) => a.seq - b.seq),
          currentAttachmentDrafts: () => [], sendBlocker: () => null, explainSendBlocker: noop,
          conversationTaskContext: () => ({ sessionId: 's-side' }), relatedExecutionSteps: () => [],
          updateFromCommand: noop, desktopBlocker: () => null, readPhoneOutbox: () => null, readPhoneRecovery: () => null, operation: noop,
          historyReadAllowed: () => true,
          canWaitForReply: () => true,
          replyWaitMilliseconds: () => 5000,
          historyReadResult: (kind: string, fields: any = {}) => ({ kind, ...fields }),
          readChatEvents: async () => ({ syncCursor: 'cur-0', liveRevision: 0 }),
          readChatChanges: async () => changesResponses.shift(),
          refreshHistory: async () => ({ kind: 'unchanged' }),
          appendHistory: (_events: any[], live: any[]) => {
            for (const [seq, ev] of eventsMap) if (ev.data?.live) eventsMap.delete(seq);
            const accepted: any[] = [];
            for (const ev of live || []) {
              const msg = { ...ev, type: 'assistant.message', data: { ...ev.data, streamSeq: ev.seq, live: true } };
              eventsMap.set(ev.seq, msg);
              accepted.push(msg);
            }
            if (accepted.length) ui.paintHistoryMessages(accepted);
            return accepted.length > 0;
          },
        };
        const ui: any = {
          element: (tag: string, cls = '', text = '') => { const n = document.createElement(tag); n.className = cls; n.textContent = text; return n; },
          byId: (id: string) => document.getElementById(id),
          appendSessionStatus: noop, readMessageDraft: () => '', clearMessageDraft: noop, historyNotice: noop, toast: noop,
          paintHistoryMessages: (events: any[], list: HTMLElement) => {
            for (const e of events) {
              const row = document.createElement('li');
              row.className = 'message ' + (e.type === 'user.message' ? 'user' : 'assistant');
              if (e.data?.text) {
                const text = document.createElement('div');
                text.className = 'message-text';
                text.textContent = e.data.text;
                row.append(text);
              }
              list.append(row);
            }
          },
          renderOlderControl: noop, updateAvailability: noop, renderSessions: noop, paintSelectedSession: noop,
          renderOptimisticMessages: noop, renderConversationTasks: noop, renderTurnStatus: noop,
          beginOlderHistory: noop, restoreOlderHistoryPosition: noop, scrollToLatest: noop, renderTimeline: noop,
          renderConversationApprovals: noop, renderConversationQuestions: noop,
        };
        Object.assign(core, g.WeftUiCore.factories.composer(core, ui, { crypto }));
        Object.assign(core, g.WeftUiCore.factories.mainChat(core, ui, { crypto }));
        Object.assign(ui, g.WeftUiComponents.factories.mainChat(core, ui));
        ui.mountMainChat();

        // Seed Turn 1 user message + start.
        const at = new Date().toISOString();
        eventsMap.set(1, { seq: 1, type: 'task.queued', at, data: { taskId: 'c1', requestId: 'r1', receiptId: 'rc1', text: '你好' } });
        eventsMap.set(2, { seq: 2, type: 'turn.started', at, data: { turn: 1 } });
        eventsMap.set(3, { seq: 3, type: 'task.started', at, data: { taskId: 'c1', requestId: 'r1', receiptId: 'rc1', turn: 1, turnTaskId: 'turn-1' } });
        eventsMap.set(4, { seq: 4, type: 'user.message', at, data: { receiptId: 'rc1', text: '你好' } });
        core.observeOptimistic(core.timelineEventsForContext());
        ui.renderMainChat();
        await new Promise(r => requestAnimationFrame(r));

        // First thinking chunk mounts the thinking block.
        const live1 = { seq: 5, type: 'assistant.message', at, data: { text: '', modelThinking: '先梳理需求', thinkingActive: true, thinkingMs: 10, streaming: true, streamSeq: 5, live: true } };
        eventsMap.set(5, live1);
        ui.paintHistoryMessages([live1]);
        await new Promise(r => requestAnimationFrame(r));
        const thinkDetailBefore = document.querySelector('.model-thinking');
        const thinkParaBefore = thinkDetailBefore?.querySelector('p');
        const summaryDuringThinking = document.querySelector('.inline-progress-text')?.textContent || '';

        // Second thinking chunk must update synchronously in-place (before rAF) keeping exact DOM nodes.
        const live2 = { seq: 5, type: 'assistant.message', at, data: { text: '', modelThinking: '先梳理需求，再逐项核对', thinkingActive: true, thinkingMs: 40, streaming: true, streamSeq: 5, live: true } };
        eventsMap.set(5, live2);
        ui.paintHistoryMessages([live2]);
        const thinkTextImmediate = document.querySelector('.model-thinking p')?.textContent || '';
        const thinkNodePreserved = document.querySelector('.model-thinking') === thinkDetailBefore && document.querySelector('.model-thinking p') === thinkParaBefore;

        // First text chunk finishes thinkingActive and must flip progress label from 正在思考… to 正在回复….
        const live3 = { seq: 5, type: 'assistant.message', at, data: { text: '好的，第一步', modelThinking: '先梳理需求，再逐项核对', thinkingActive: false, thinkingMs: 60, streaming: true, streamSeq: 5, live: true } };
        eventsMap.set(5, live3);
        ui.paintHistoryMessages([live3]);
        await new Promise(r => requestAnimationFrame(r));
        const summaryDuringText = document.querySelector('.inline-progress-text')?.textContent || '';
        const assistantRowBefore = document.querySelector('.message.assistant');

        // Second text chunk updates in-place keeping the assistant row DOM node.
        const live4 = { seq: 5, type: 'assistant.message', at, data: { text: '好的，第一步已完成', modelThinking: '先梳理需求，再逐项核对', thinkingActive: false, thinkingMs: 60, streaming: true, streamSeq: 5, live: true } };
        eventsMap.set(5, live4);
        ui.paintHistoryMessages([live4]);
        const textImmediate = document.querySelector('.message.assistant .message-text')?.textContent || '';
        const assistantNodePreserved = document.querySelector('.message.assistant') === assistantRowBefore;

        // Verify sideWaitRead keeps immediateRenew=true on snapshot responses with live changes and false on empty unchanged snapshots.
        changesResponses = [
          { waitOutcome: 'snapshot', nextCursor: 'cur-0', liveRevision: 1, upserts: [], removals: [], liveEvents: [{ seq: 5, sourceRef: { sessionId: 's-side', seq: 5 }, data: { text: '好的，第一步已完成！', modelThinking: '先梳理需求，再逐项核对', thinkingActive: false, streaming: true } }] },
          { waitOutcome: 'snapshot', nextCursor: 'cur-0', liveRevision: 1, upserts: [], removals: [], liveEvents: [] },
        ];
        await core.refreshLogicalHistory(false, true); // baseline cursor read
        const snapLive = await core.refreshLogicalHistory(false, true);
        const snapEmpty = await core.refreshLogicalHistory(false, true);

        return {
          summaryDuringThinking,
          thinkTextImmediate,
          thinkNodePreserved,
          summaryDuringText,
          textImmediate,
          assistantNodePreserved,
          snapLiveRenew: snapLive?.immediateRenew === true,
          snapEmptyRenew: snapEmpty?.immediateRenew === true,
        };
      });

      assert.equal(result.summaryDuringThinking, '正在思考…');
      assert.equal(result.thinkTextImmediate, '先梳理需求，再逐项核对', 'second thinking chunk must paint synchronously in-place on side chats');
      assert.equal(result.thinkNodePreserved, true, 'in-place live thinking update must keep DOM node identity');
      assert.equal(result.summaryDuringText, '正在回复…', 'progress summary must switch to 正在回复… once live answer text starts streaming');
      assert.equal(result.textImmediate, '好的，第一步已完成', 'second text chunk must paint synchronously in-place on side chats');
      assert.equal(result.assistantNodePreserved, true, 'in-place live text update must keep assistant row DOM node');
      assert.equal(result.snapLiveRenew, true, 'snapshot waitOutcome with live delta must renew immediately without polling gap');
      assert.equal(result.snapEmptyRenew, false, 'unchanged empty snapshot must not spin immediately');
    });
  } finally {
    await browser.close();
  }
});
