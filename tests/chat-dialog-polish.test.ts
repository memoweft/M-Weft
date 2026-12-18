import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const repo = resolve('.');

function loadComposerAndTasks() {
  const ctx: any = {
    console, Date, Math, JSON, Map, Set, WeakMap, Array, Object, Number, String, Boolean, RegExp, Error, Promise, URLSearchParams, Intl,
    setTimeout, clearTimeout,
    AbortController,
    WeftUiCore: { factories: {}, Presence: { authState: () => null } },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const file of ['src/ui-core/timeline-model.js', 'src/ui-core/tasks.js', 'src/ui-core/composer.js']) {
    vm.runInContext(readFileSync(resolve(repo, file), 'utf8'), ctx, { filename: file });
  }
  return ctx;
}

test('cancelQueuedTask resolves optimistic/queued items and restores text back to composer input', async () => {
  const ctx = loadComposerAndTasks();
  let draft = '';
  const toasts: string[] = [];
  const apiCalls: string[] = [];
  const core: any = {
    state: {
      ownerId: 'owner-1',
      identityGeneration: 1,
      historyGeneration: 1,
      currentView: 'assistant',
      csrfToken: 'tok-1',
      selectedSessionId: 'session-1',
      activeChatSource: 'desktop',
      historyEvents: new Map([
        [1, { seq: 1, type: 'turn.started', at: '2026-12-18T01:00:00.000Z', data: { turn: 1 } }],
        [2, { seq: 2, type: 'task.queued', at: '2026-12-18T01:00:05.000Z', data: { taskId: 'cmd-q1', receiptId: 'rec-q1', text: '这个图是不是反了' } }],
      ]),
      sessions: [{ sessionId: 'session-1', running: true }],
      chats: [],
      tasks: [{ commandId: 'cmd-q1', kind: 'session.message', sessionId: 'session-1', receiptId: 'rec-q1', text: '这个图是不是反了' }],
      unresolvedRequests: new Set(),
      reviewableRequests: new Set(),
      attachmentDrafts: new Map(),
      attachmentAttempts: new Map(),
      attachmentGroups: new Map(),
    },
    timelineEventsForContext: () => [...core.state.historyEvents.values()],
    accessApi: async (path: string) => { apiCalls.push(path); return { ok: true }; },
    refreshHistory: async () => {},
  };
  const effects: any = {
    readMessageDraft: () => draft,
    restoreMainChatDraft: (v: string) => { draft = v; },
    toast: (m: string) => { toasts.push(m); },
    renderConversationTasks() {},
    renderOptimisticMessages() {},
    renderTimeline() {},
    updateAvailability() {},
  };
  const env: any = { crypto: { randomUUID: () => 'uuid-1' }, storage: { getItem: () => null, setItem() {} } };
  Object.assign(core, ctx.WeftUiCore.factories.tasks(core, effects, env));
  Object.assign(core, ctx.WeftUiCore.factories.composer(core, effects, env));

  const ok = await core.cancelQueuedTask('rec-q1');
  assert.equal(ok, true);
  assert.equal(apiCalls[0], '/tasks/cmd-q1/cancel');
  assert.equal(draft, '这个图是不是反了');
  assert.ok(toasts.some(t => t.includes('文字已放回输入框')));
});

test('steerQueuedTask cancels queued item, interrupts active running turn, and sends immediately', async () => {
  const ctx = loadComposerAndTasks();
  let stoppedCount = 0;
  const sentCalls: Array<{ text: string; intent: string }> = [];
  const core: any = {
    state: {
      ownerId: 'owner-1',
      identityGeneration: 1,
      historyGeneration: 1,
      currentView: 'assistant',
      csrfToken: 'tok-1',
      selectedSessionId: 'session-1',
      activeChatSource: 'desktop',
      turnStatus: 'running',
      historyEvents: new Map([
        [1, { seq: 1, type: 'turn.started', at: '2026-12-18T01:00:00.000Z', data: { turn: 1 } }],
        [2, { seq: 2, type: 'task.queued', at: '2026-12-18T01:00:05.000Z', data: { taskId: 'cmd-q2', receiptId: 'rec-q2', text: '先看这张图' } }],
      ]),
      sessions: [{ sessionId: 'session-1', running: true }],
      chats: [],
      tasks: [{ commandId: 'cmd-q2', kind: 'session.message', sessionId: 'session-1', receiptId: 'rec-q2', text: '先看这张图' }],
      unresolvedRequests: new Set(),
      reviewableRequests: new Set(),
      attachmentDrafts: new Map(),
      attachmentAttempts: new Map(),
      attachmentGroups: new Map(),
    },
    timelineEventsForContext: () => [...core.state.historyEvents.values()],
    accessApi: async () => ({ ok: true }),
    refreshHistory: async () => {},
  };
  const effects: any = {
    readMessageDraft: () => '',
    restoreMainChatDraft() {},
    toast() {},
    renderConversationTasks() {},
    renderOptimisticMessages() {},
    renderTimeline() {},
    updateAvailability() {},
  };
  const env: any = { crypto: { randomUUID: () => 'uuid-2' }, storage: { getItem: () => null, setItem() {} } };
  Object.assign(core, ctx.WeftUiCore.factories.tasks(core, effects, env));
  Object.assign(core, ctx.WeftUiCore.factories.composer(core, effects, env));
  core.stopCurrentTurn = async () => {
    stoppedCount += 1;
    core.state.sessions[0].running = false;
    core.state.turnStatus = 'aborted';
    return { state: 'accepted_by_dsh' };
  };
  core.sendDraft = async (text: string, intent: string) => {
    sentCalls.push({ text, intent });
    return { sent: true };
  };

  const ok = await core.steerQueuedTask('rec-q2');
  assert.equal(ok, true);
  assert.equal(stoppedCount, 1);
  assert.deepEqual(sentCalls, [{ text: '先看这张图', intent: 'queue' }]);
});

test('messageProcesses reconciles orphaned zombie thinking turn when server snapshot confirms idle', () => {
  const ctx = loadComposerAndTasks();
  const core: any = {
    state: {
      ownerId: 'owner-1',
      identityGeneration: 1,
      selectedSessionId: 'session-1',
      activeChatSource: 'desktop',
      sessionSnapshotAt: '2026-12-18T01:05:00.000Z',
      historyEvents: new Map(),
      sessions: [{ sessionId: 'session-1', running: false }],
      chats: [],
      tasks: [],
      unresolvedRequests: new Set(),
      reviewableRequests: new Set(),
      attachmentDrafts: new Map(),
      attachmentAttempts: new Map(),
      attachmentGroups: new Map(),
    },
  };
  const effects: any = { updateAvailability() {}, renderOptimisticMessages() {}, renderTurnStatus() {}, scrollToLatest() {} };
  const env: any = { crypto: { randomUUID: () => 'uuid-3' }, storage: { getItem: () => null, setItem() {} } };
  Object.assign(core, ctx.WeftUiCore.factories.composer(core, effects, env));

  const events = [
    { seq: 10, type: 'turn.started', sessionId: 'session-1', at: '2026-12-18T01:00:00.000Z', data: { turn: 5 } },
    { seq: 11, type: 'user.message', sessionId: 'session-1', at: '2026-12-18T01:00:00.000Z', data: { text: 'image.png', receiptId: 'rec-img' } },
  ];
  const processes = core.messageProcesses(events, []);
  assert.equal(processes.length, 1);
  const ended = processes[0].events.find((e: any) => e.type === 'turn.ended');
  assert.ok(ended, 'expected orphaned turn to be reconciled with synthetic turn.ended');
  assert.equal(ended.data.reason, 'aborted');
  assert.equal(ended.data.reconciled, true);
});
