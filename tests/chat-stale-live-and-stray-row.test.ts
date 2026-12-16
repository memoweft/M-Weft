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

function loadShellCore() {
  const ctx: any = {
    console, Date, Math, JSON, Map, Set, WeakMap, Array, Object, Number, String, Boolean, RegExp, Error, Promise, URLSearchParams, Intl,
    setTimeout, clearTimeout, setInterval, clearInterval,
    AbortController,
    WeftUiCore: {
      factories: {},
      Presence: {
        authState: () => null,
        create: () => ({ delay: () => 1500, reset() {} }),
      },
    },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const file of ['src/ui-core/shell.js', 'src/ui-core/memory.js', 'src/ui-core/settings.js']) {
    vm.runInContext(readFileSync(resolve(repo, file), 'utf8'), ctx, { filename: file });
  }
  return ctx;
}

test('returning to assistant from memory or settings via core.show restarts live refresh timers', async () => {
  const ctx = loadShellCore();
  let startCount = 0;
  let liveReads = 0;
  let overviewReads = 0;
  const core: any = {
    state: {
      currentView: 'assistant',
      csrfToken: 'csrf-1',
      ownerId: 'owner-1',
      online: true,
      background: false,
      identityGeneration: 1,
      historyGeneration: 1,
      accountViewGeneration: 0,
      avatarGeneration: 0,
      profileOperationGeneration: 0,
      avatarSelectionGeneration: 0,
      personalCapabilities: { replyStreaming: 1 },
      refreshTimer: 101 as any,
      liveRefreshTimer: 102 as any,
      sessions: [],
      models: [],
    },
    memory: { entryGeneration: 0, queryGeneration: 0, viewGeneration: 0 },
    closeMemoryDetail() {},
    cancelAttachmentUpload() {},
    stopConnection() {},
    readMarkers: () => [],
    refreshSessions: async () => { overviewReads++; },
    refreshHistory: async () => { liveReads++; return { kind: 'unchanged' }; },
    refreshModels: async () => {},
    loadPersonalization: async () => {},
  };
  const effects: any = {
    closeResourcePreview() {},
    closeAccountMenu() {},
    closeModelMenu() {},
    stopVoiceInput() {},
    stopCloudPairing() {},
    resetOtherDeviceInstall() {},
    releaseAvatarUrl() {},
    closeRail() {},
    resetProfileDraft() {},
    clearMemoryDetailView() {},
    settingsCategory: () => 'general',
    paintScreen() {},
    openSyncedMemory: async () => true,
    startAssistantRefresh() {
      startCount++;
      core.stopAssistantRefresh();
      core.state.refreshTimer = 200 + startCount;
      core.state.liveRefreshTimer = 300 + startCount;
    },
  };
  Object.assign(core, ctx.WeftUiCore.factories.shell(core, effects, {}));
  Object.assign(core, ctx.WeftUiCore.factories.memory(core, effects, {}));
  Object.assign(core, ctx.WeftUiCore.factories.settings(core, effects, {}));

  // 1. Open Memory -> stops timers and marks suspension
  await core.openMemory();
  assert.equal(core.state.currentView, 'memory');
  assert.equal(core.state.liveRefreshTimer, null);
  assert.equal(core.state.refreshTimer, null);

  // Return via sidebar click (which calls showConversation -> core.show('assistant'), not enterAssistant)
  core.show('assistant');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(startCount, 1, 'must restart assistant refresh when returning from memory via show()');
  assert.notEqual(core.state.liveRefreshTimer, null);
  assert.notEqual(core.state.refreshTimer, null);
  assert.ok(liveReads >= 1, 'must immediately trigger a live history read on return');
  assert.ok(overviewReads >= 1, 'must immediately refresh assistant overview on return');

  // 2. Chained Settings -> Memory -> return via core.show('assistant') must still resume
  core.openAccount();
  assert.equal(core.state.currentView, 'account');
  assert.equal(core.state.liveRefreshTimer, null);
  await core.openMemory();
  assert.equal(core.state.currentView, 'memory');
  assert.equal(core.state.liveRefreshTimer, null);
  core.show('assistant');
  assert.equal(startCount, 2, 'chained account -> memory -> assistant must still restart refresh');
  assert.notEqual(core.state.liveRefreshTimer, null);

  // 3. Explicit stopAssistantRefresh() without suspendForView must NOT auto-restart
  core.stopAssistantRefresh();
  core.show('memory');
  core.show('assistant');
  assert.equal(startCount, 2, 'explicit stopAssistantRefresh must remain stopped');
  assert.equal(core.state.liveRefreshTimer, null);
});

test('personal-desktop publishes visibility on focus and maximize/unmaximize to prevent stuck background state on Windows', () => {
  const source = readFileSync(resolve(repo, 'src/personal-desktop.mjs'), 'utf8');
  assert.match(source, /'minimize',\s*'hide',\s*'focus',\s*'maximize',\s*'unmaximize'/, 'listens to focus/maximize/unmaximize');
  assert.match(source, /'restore',\s*'show'/, 're-publishes after restore/show');
});
