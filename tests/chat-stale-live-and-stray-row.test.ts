import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const repo = resolve('.');

function loadCoreFactories() {
  const ctx: any = {
    console, Date, Math, JSON, Map, Set, WeakMap, Array, Object, Number, String, Boolean, RegExp, Error, Promise, URLSearchParams, Intl,
    setTimeout, clearTimeout,
    AbortController,
    WeftUiCore: { factories: {}, Presence: { authState: () => null } },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const file of ['src/ui-core/chat-window.js', 'src/ui-core/messages.js', 'src/ui-core/main-chat.js']) {
    vm.runInContext(readFileSync(resolve(repo, file), 'utf8'), ctx, { filename: file });
  }
  return ctx;
}

test('appendHistory clears stale live thinking events when liveEvents is empty or turn.ended commits even with lower liveSeq', () => {
  const ctx = loadCoreFactories();
  let painted: any[] = [];
  const core: any = {
    state: {
      selectedSessionId: 'session-1',
      historyEvents: new Map(),
      seenSeq: new Set(),
      liveMessageSeq: 1650,
      sessions: [{ sessionId: 'session-1', running: true }],
      chats: [],
      turnStatus: 'running',
      personalCapabilities: {},
    },
    observeOptimistic() {},
    refreshSessions: async () => {},
  };
  const effects: any = {
    paintHistoryMessages(events: any[]) { painted = events; },
    renderSessions() {},
    updateAvailability() {},
  };
  Object.assign(core, ctx.WeftUiCore.factories.messages(core, effects, {}));

  // Seed a live thinking message at seq 1504
  core.state.historyEvents.set(1503, { seq: 1503, type: 'turn.started', at: '2026-12-16T03:28:42.000Z', data: { turn: 41 } });
  core.state.historyEvents.set(1504, {
    seq: 1504,
    type: 'assistant.message',
    at: '2026-12-16T03:28:43.000Z',
    data: { streamSeq: 1504, live: true, modelThinking: 'Thinking...', thinkingActive: true, text: '' },
  });

  // Case 1: explicit empty liveEvents with lower liveSeq (e.g. after runtime reset) still clears stale live entry
  const cleared = core.appendHistory([], [], 1503);
  assert.equal(cleared, true);
  assert.equal(core.state.historyEvents.has(1504), false);

  // Case 2: durable turn.ended clears any leftover live thinking entry at or below turn.ended seq
  core.state.historyEvents.set(1504, {
    seq: 1504,
    type: 'assistant.message',
    at: '2026-12-16T03:28:43.000Z',
    data: { streamSeq: 1504, live: true, modelThinking: 'Thinking...', thinkingActive: true, text: '' },
  });
  const committed = core.appendHistory([
    { seq: 1505, type: 'assistant.message', at: '2026-12-16T03:29:01.000Z', data: { text: 'Done!' } },
    { seq: 1506, type: 'turn.ended', at: '2026-12-16T03:29:01.001Z', data: { turn: 41, reason: 'completed' } },
  ], undefined, 1506);
  assert.equal(committed, true);
  assert.equal([...core.state.historyEvents.values()].some((e: any) => e.data?.live), false);
  assert.equal(core.state.turnStatus, 'completed');
  assert.equal(painted.length, 2);
});

test('side chat long-poll syncs native history when local live event lingers while server liveEvents is empty', async () => {
  const ctx = loadCoreFactories();
  let legacyRefreshes = 0;
  let changesCalls = 0;
  const core: any = {
    state: {
      identityGeneration: 1,
      ownerId: 'owner-1',
      historyGeneration: 1,
      activeChatSource: 'desktop',
      selectedChatId: 'chat-side-1',
      selectedSessionId: 'session-side-1',
      newConversation: false,
      afterSeq: 1503,
      turnStatus: 'running',
      historyEvents: new Map([
        [1503, { seq: 1503, type: 'turn.started', data: { turn: 41 } }],
        [1504, { seq: 1504, type: 'assistant.message', data: { streamSeq: 1504, live: true, modelThinking: 'Stuck', thinkingActive: true, text: '' } }],
      ]),
      sessions: [{ sessionId: 'session-side-1', running: false }],
      chats: [{ chatId: 'chat-side-1', activeSessionId: 'session-side-1', running: false }],
      personalCapabilities: { chats: 1, chatTimeline: 1, replyWait: 1 },
      submitting: false,
      unresolvedSubmission: false,
    },
    historyReadAllowed: () => true,
    canWaitForReply: () => true,
    replyWaitMilliseconds: () => 5000,
    conversationRunning: () => false,
    optimisticMessages: () => [],
    historyReadResult: (kind: string, extra = {}) => ({ kind, ...extra }),
    readChatEvents: async () => ({ syncCursor: 'c0', liveRevision: 5 }),
    readChatChanges: async () => {
      changesCalls++;
      return {
        nextCursor: 'c0',
        liveRevision: 5, // liveChanged is FALSE, yet server liveEvents is empty []!
        upserts: [],
        removals: [],
        liveEvents: [],
        latestNativeSeq: 1503,
        waitOutcome: 'snapshot',
      };
    },
    refreshHistory: async () => {
      legacyRefreshes++;
      core.state.historyEvents.delete(1504);
      core.state.turnStatus = 'completed';
      return { kind: 'changed' };
    },
    refreshSessions: async () => {},
    loadOlderHistory: async () => {},
    startNewConversation: async () => {},
    composerState: () => ({}),
    loadConversationResources: async () => ({}),
    clearSession: () => {},
  };
  const effects: any = {
    renderMainChat() {},
    renderOlderControl() {},
    updateAvailability() {},
    renderSessions() {},
    paintSelectedSession() {},
    clearHistoryView() {},
    resetMainChatView() {},
    renderConversationApprovals() {},
    renderConversationQuestions() {},
    removeResourcePreview() {},
    closePhoneImagePreview() {},
  };
  const mainChat = ctx.WeftUiCore.factories.mainChat(core, effects, { crypto: { randomUUID: () => 'u1' } });
  // First call establishes sideWaitCursor/sideWaitRevision = 5
  await mainChat.refreshLogicalHistory(false, true);
  assert.equal(legacyRefreshes, 1);

  // Re-seed stale local live event with same liveRevision (5)
  core.state.historyEvents.set(1504, { seq: 1504, type: 'assistant.message', data: { streamSeq: 1504, live: true, modelThinking: 'Stuck', thinkingActive: true, text: '' } });
  core.state.turnStatus = 'running';

  // Second call: liveChanged === false, upserts === [], yet hasLocalLive && liveEvents === [] must trigger legacy.refreshHistory
  const res = await mainChat.refreshLogicalHistory(false, true);
  assert.equal(changesCalls, 1);
  assert.equal(legacyRefreshes, 2);
  assert.equal(res.kind, 'changed');
  assert.equal(core.state.historyEvents.has(1504), false);
});

test('refreshSessions triggers a one-shot catch-up sync when server is idle while local turnStatus is stuck running', async () => {
  const ctx = loadCoreFactories();
  let legacyCatchUps = 0;
  const core: any = {
    state: {
      identityGeneration: 1,
      ownerId: 'owner-1',
      historyGeneration: 1,
      activeChatSource: 'desktop',
      selectedChatId: 'chat-side-1',
      selectedSessionId: 'session-side-1',
      newConversation: false,
      afterSeq: 1503,
      turnStatus: 'running',
      historyEvents: new Map([[1503, { seq: 1503, type: 'turn.started', data: { turn: 41 } }]]),
      sessions: [{ sessionId: 'session-side-1', running: true }],
      chats: [{ chatId: 'chat-side-1', activeSessionId: 'session-side-1', running: true }],
      personalCapabilities: { chats: 1, chatTimeline: 1 },
      submitting: false,
      unresolvedSubmission: false,
    },
    historyReadAllowed: () => true,
    canWaitForReply: () => true,
    optimisticMessages: () => [],
    refreshSessionProjects: async () => {},
    accessApi: async (path: string) => {
      if (path.startsWith('/sessions?')) return { sessions: [{ sessionId: 'session-side-1', running: false }], groups: [] };
      if (path.startsWith('/chats?')) return { items: [{ chatId: 'chat-side-1', activeSessionId: 'session-side-1', running: false }] };
      return {};
    },
    refreshHistory: async () => {
      legacyCatchUps++;
      return { kind: 'unchanged' };
    },
    refreshSessions: async () => {},
    loadOlderHistory: async () => {},
    startNewConversation: async () => {},
    composerState: () => ({}),
    loadConversationResources: async () => ({}),
    clearSession: () => {},
  };
  const effects: any = {
    renderMainChat() {},
    renderOlderControl() {},
    updateAvailability() {},
    renderSessions() {},
    paintSelectedSession() {},
    clearHistoryView() {},
    resetMainChatView() {},
    renderConversationApprovals() {},
    renderConversationQuestions() {},
    removeResourcePreview() {},
    closePhoneImagePreview() {},
  };
  const mainChat = ctx.WeftUiCore.factories.mainChat(core, effects, { crypto: { randomUUID: () => 'u1' } });
  await mainChat.refreshLogicalSessions();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(legacyCatchUps, 1, 'should trigger one immediate catch-up sync when server is idle');

  // Repeating refreshSessions with identical state must NOT loop
  await mainChat.refreshLogicalSessions();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(legacyCatchUps, 1, 'must not re-trigger catch-up loop on unchanged crashed turn');
});

test('main-chat virtualizer sweeps stray orphan children after bottom and invalidates live thinking clear', () => {
  const source = readFileSync(resolve(repo, 'src/personal-access-ui/components/main-chat.js'), 'utf8');
  assert.match(source, /const desiredSet = new Set\(desired\);[\s\S]*?!desiredSet\.has\(child\)/, 'renderVisible sweeps stray DOM children');
  assert.match(source, /liveThinkingSteps=new Set\(/, 'paintLiveChatMessages checks disappeared live thinking steps');
  assert.match(source, /clearHistoryView:[\s\S]*?if \(!top\?\.isConnected\) \{ top = bottom = null; rows = \[\]; offsets = \[\]; \}/, 'clearHistoryView resets stale virtualizer state');
});
