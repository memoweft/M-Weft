import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  evaluateMemoryWriteGate,
  containsSecretMaterial,
  stripInternalPromptPrefixes,
  LAYER_MAX_CHARS,
} from '../src/personal-memory/quality-filter.mjs';
import { createCuratedMemoryStore, manualItemView } from '../src/personal-memory/curated.mjs';
import { createConversationTimelineStore } from '../src/personal-memory/timeline-store.mjs';
import { buildMemoryDiagnostics } from '../src/personal-memory/diagnostics.mjs';
import { createMemoryCleanupQueue } from '../src/personal-memory/cleanup-queue.mjs';
import {
  canonicalBrowserUrl,
  canonicalPublicUrl,
  createPinnedProxy,
  loopbackPortOf,
} from '../src/personal-browser/network.mjs';
import { DesktopBrowser } from '../src/personal-browser/desktop.mjs';

test('Module 1: write gate strips internal prefixes, blocks ASR/URL/UI noise, enforces layer length caps & detects secrets', () => {
  const voiceJunk = evaluateMemoryWriteGate({
    text: '【来自手机悬浮窗实时语音指令，请直接操控我的手机】嘅玩意',
    explicit: false,
  });
  assert.equal(voiceJunk.accept, false);
  assert.equal(stripInternalPromptPrefixes('【来自手机悬浮窗实时语音指令，请直接操控我的手机】帮我记住我叫阿云'), '帮我记住我叫阿云');

  const isolatedUrl = evaluateMemoryWriteGate({ text: 'https://example.com/some/path?q=1', explicit: false });
  assert.equal(isolatedUrl.accept, false);

  const oneOffCmd = evaluateMemoryWriteGate({ text: '帮我重启一下服务然后看下日志', explicit: false });
  assert.equal(oneOffCmd.accept, false);

  const uiFeedback = evaluateMemoryWriteGate({ text: '而且不要显示本月预估，把这个卡片删掉', explicit: false });
  assert.equal(uiFeedback.accept, false);

  assert.equal(containsSecretMaterial('我的密码: Abc123456!'), true);
  assert.equal(containsSecretMaterial('api_key=sk-1234567890abcdef123456'), true);
  assert.equal(containsSecretMaterial('平时喜欢喝美式咖啡，不加糖'), false);

  const longProfile = evaluateMemoryWriteGate({
    text: '用户写作风格偏好非常明确，喜欢自然克制、直奔重点、不要过度使用排比和模板腔调，回答复杂问题时先给结论再分步展开，平时偏好深色界面与高效快捷键操作，希望保持简洁真诚的协作体验。'.repeat(2),
    layer: 'profile',
    explicit: false,
  });
  assert.equal(longProfile.accept, true);
  assert.equal(longProfile.layer, 'profile');
  assert.equal(longProfile.truncatedToCap, true);
  assert.ok(longProfile.normalizedText.length <= LAYER_MAX_CHARS.profile);
});

test('Module 1: curated store supports 3 layers, same-topic versioning, revision rollback, and TTL expiry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weftmate-128-curated-'));
  try {
    const store = createCuratedMemoryStore({ root });
    const first = await store.addManual('owner-1', {
      text: '叫我阿云，回复保持简洁自然',
      layer: 'profile',
      topic: '称呼与身份',
      source: { sessionId: 'sess-1', channel: 'desktop' },
    });
    assert.equal(first.layer, 'profile');
    assert.equal(first.version, 1);
    assert.equal(first.source.sessionId, 'sess-1');

    // Same topic merges into version 2 and keeps v1 in revisions
    const second = await store.addManual('owner-1', {
      text: '叫我宝贝，回复自然口语化一些',
      layer: 'profile',
      topic: '称呼与身份',
      source: { sessionId: 'sess-2', channel: 'desktop' },
    });
    assert.equal(second.id, first.id);
    assert.equal(second.version, 2);
    assert.equal(second.corrected, true);
    assert.equal(second.revisions.length, 1);
    assert.equal(second.revisions[0].version, 1);
    assert.match(second.revisions[0].text, /阿云/);

    // Roll back to version 1 creates version 3 with v1 text
    const rolled = await store.restoreRevision('owner-1', first.id, 1);
    assert.equal(rolled.version, 3);
    assert.match(rolled.text, /阿云/);

    // Task item with past expiresAt reports expired
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const expiredItem = await store.addManual('owner-1', {
      text: '排查本周 1.2.8 发布脚本临时路径问题',
      layer: 'task',
      topic: '临时排障',
      expiresAt: pastIso,
    });
    const view = manualItemView(expiredItem);
    assert.equal(view.status, 'expired');
    assert.equal(view.currentState, 'not_current');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Module 1: conversation timeline records substantive turns and answers history queries without leaking noise or secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weftmate-128-timeline-'));
  try {
    const timeline = createConversationTimelineStore({ root });

    // Trivial turn is ignored
    const trivial = await timeline.recordBoundary('owner-1', {
      sessionId: 'sess-a',
      sessionTitle: '日常',
      turn: 1,
      boundary: {
        event_id: 'ev-1',
        source_messages: [
          { role: 'user', content: '好的', timestamp: Math.floor(Date.parse('2026-12-18T08:00:00.000Z') / 1000) },
          { role: 'assistant', content: '没问题！', timestamp: Math.floor(Date.parse('2026-12-18T08:00:05.000Z') / 1000) },
        ],
      },
    });
    assert.equal(trivial, null);

    // Secret turn is ignored
    const secretTurn = await timeline.recordBoundary('owner-1', {
      sessionId: 'sess-a',
      sessionTitle: '登录',
      turn: 2,
      boundary: {
        event_id: 'ev-2',
        source_messages: [
          { role: 'user', content: '服务器 root 密码: SuperSecret999! 帮我登上去', timestamp: Math.floor(Date.parse('2026-12-18T08:05:00.000Z') / 1000) },
          { role: 'assistant', content: '已记录。', timestamp: Math.floor(Date.parse('2026-12-18T08:05:05.000Z') / 1000) },
        ],
      },
    });
    assert.equal(secretTurn, null);

    // Substantive turn with internal prefix is stripped and recorded cleanly
    const recorded = await timeline.recordBoundary('owner-1', {
      sessionId: 'sess-b',
      sessionTitle: '记忆重构讨论',
      turn: 3,
      boundary: {
        event_id: 'ev-3',
        source_messages: [
          {
            role: 'user',
            content: '【来自手机悬浮窗实时语音指令，请直接操控我的手机】我们要把记忆重构为画像、对话时间线和任务记忆三层，还要支持查询我之前说过什么。',
            timestamp: Math.floor(Date.parse('2026-12-18T09:30:00.000Z') / 1000),
          },
          {
            role: 'assistant',
            content: '好的，已经按三层结构设计并支持按关键词和时间范围检索历史对话。',
            timestamp: Math.floor(Date.parse('2026-12-18T09:30:10.000Z') / 1000),
          },
        ],
      },
    });
    assert.ok(recorded);
    assert.equal(recorded.layer, 'episode');
    assert.ok(!recorded.summary.includes('来自手机悬浮窗'));

    const matches = await timeline.search('owner-1', { query: '记忆重构 三层', limit: 5 });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].source.sessionId, 'sess-b');
    assert.match(matches[0].userQuote, /三层/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Module 2: readable diagnostics explain degraded capabilities and cleanup queue handles approval + retry persistently', async () => {
  const diags = buildMemoryDiagnostics({
    state: 'ready',
    blockedBoundaryCount: 2,
    pendingBoundaryCount: 2,
    pendingCleanup: [{ id: 'c1' }],
    capabilities: { inject: false, forget: true },
  }, {
    cleanupQueue: {
      total: 3, queued: 0, running: 0, awaitingApproval: 1, failedRetryable: 1, failedTerminal: 0, succeeded: 1,
    },
    approvalAnswererAvailable: false,
  });
  assert.ok(diags.some(d => d.reasonCode === 'MEMORY_BOUNDARY_BLOCKED' && d.recoveryAction === 'skip_blocked_boundaries'));
  assert.ok(diags.some(d => d.reasonCode === 'MEMORY_CLEANUP_PENDING' && d.recoveryAction === 'retry_cleanup'));
  assert.ok(diags.some(d => d.reasonCode === 'APPROVAL_NO_ANSWERER' && d.recoveryAction === 'approve_cleanup_queue'));

  const root = await mkdtemp(join(tmpdir(), 'weftmate-128-queue-'));
  let failOnce = true;
  const executed: string[] = [];
  const queue = createMemoryCleanupQueue({
    root,
    executeItem: async (_ownerId, item) => {
      if (item.targetId === 'mem-busy' && failOnce) {
        failOnce = false;
        throw Object.assign(new Error('busy'), { code: 'MEMORY_BUSY' });
      }
      executed.push(item.targetId);
      return { ok: true };
    },
  });
  try {
    // Approval-held enqueue (e.g. APPROVAL_NO_ANSWERER fallback)
    const held = await queue.enqueue('owner-1', {
      items: [{ kind: 'manual', id: 'mem-approval', textPreview: '测试待审批条目' }],
      requireApproval: true,
      reason: '会话无审批通道',
    });
    assert.equal(held.summary.awaitingApproval, 1);
    assert.equal(executed.length, 0);

    // Approve releases and executes it
    await queue.approve('owner-1', {});
    await queue.drain('owner-1');
    const afterApprove = await queue.list('owner-1');
    assert.equal(afterApprove.summary.awaitingApproval, 0);
    assert.equal(afterApprove.summary.succeeded, 1);
    assert.deepEqual(executed, ['mem-approval']);

    // Retryable failure queues retry and succeeds on manual retryFailed
    await queue.enqueue('owner-1', {
      items: [{ kind: 'manual', id: 'mem-busy', textPreview: '暂时繁忙的条目' }],
      requireApproval: false,
    });
    await queue.drain('owner-1');
    const afterBusy = await queue.list('owner-1');
    assert.equal(afterBusy.summary.failedRetryable, 1);

    await queue.retryFailed('owner-1', {});
    await queue.drain('owner-1');
    const afterRetry = await queue.list('owner-1');
    assert.equal(afterRetry.summary.succeeded, 2);
    assert.deepEqual(executed, ['mem-approval', 'mem-busy']);

    const cleared = await queue.clearCompleted('owner-1');
    assert.equal(cleared.summary.total, 0);
  } finally {
    queue.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Module 2: memory tools are whitelisted in NATIVE_SESSION_TOOLS and forget timeout is >= 180s', async () => {
  const desktopPlugin = await readFile(join(process.cwd(), 'src', 'plugins', 'weftmate-personal-desktop.mjs'), 'utf8');
  for (const tool of ['memory_query', 'memory_remember', 'memory_forget', 'memory_correct', 'memory_batch_cleanup', 'memory_search_history']) {
    assert.ok(desktopPlugin.includes(`'${tool}'`), `missing ${tool} in NATIVE_SESSION_TOOLS`);
  }
  const memoryPlugin = await readFile(join(process.cwd(), 'src', 'plugins', 'weftmate-personal-memory.mjs'), 'utf8');
  assert.match(memoryPlugin, /memory_forget.*180_000|180_000/);
  const webRuntime = await readFile(join(process.cwd(), 'src', 'dsh-web-runtime.ts'), 'utf8');
  assert.match(webRuntime, /memory_forget.*185_000|185_000/);
});

test('Module 4: canonicalBrowserUrl allows loopback HTTP/HTTPS while keeping canonicalPublicUrl strict and blocking internal ports', () => {
  const forbidden = new Set([18186, 38888]);
  assert.equal(
    canonicalBrowserUrl('http://127.0.0.1:38675/app?tab=1#hash', { allowLoopback: true, forbiddenLoopbackPorts: forbidden }),
    'http://127.0.0.1:38675/app?tab=1',
  );
  assert.equal(
    canonicalBrowserUrl('http://localhost:3000/dashboard', { allowLoopback: true, forbiddenLoopbackPorts: forbidden }),
    'http://localhost:3000/dashboard',
  );
  assert.equal(
    canonicalBrowserUrl('http://[::1]:8080/health', { allowLoopback: true, forbiddenLoopbackPorts: forbidden }),
    'http://[::1]:8080/health',
  );
  assert.equal(loopbackPortOf('http://127.0.0.1:38675/app'), 38675);
  assert.equal(loopbackPortOf('https://github.com/'), null);

  // Forbidden internal M-Weft port is blocked
  assert.throws(
    () => canonicalBrowserUrl('http://127.0.0.1:18186/personal/v1/ui', { allowLoopback: true, forbiddenLoopbackPorts: forbidden }),
    (err: { code?: string }) => err.code === 'BROWSER_TARGET_BLOCKED',
  );
  // Obfuscated hex IP and private LAN IPs stay rejected
  assert.throws(() => canonicalBrowserUrl('http://0x7f000001:38675/', { allowLoopback: true, forbiddenLoopbackPorts: forbidden }));
  assert.throws(() => canonicalBrowserUrl('http://192.168.1.10:3000/', { allowLoopback: true, forbiddenLoopbackPorts: forbidden }));
  // canonicalPublicUrl remains strictly public-only
  assert.throws(() => canonicalPublicUrl('http://127.0.0.1:38675/'));
  assert.throws(() => canonicalPublicUrl('http://localhost:3000/'));
});

test('Module 4: pinned proxy allows authorized loopback port, blocks unauthorized cross-origin loopback & forbidden ports', async () => {
  const localApp = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('local-service-ok');
  });
  const forbiddenApp = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('internal-secret');
  });
  await new Promise<void>(resolve => localApp.listen(0, '127.0.0.1', resolve));
  await new Promise<void>(resolve => forbiddenApp.listen(0, '127.0.0.1', resolve));
  const localPort = (localApp.address() as any).port as number;
  const forbiddenPort = (forbiddenApp.address() as any).port as number;

  let allowLocalTab = true;
  const proxy = createPinnedProxy({
    allowInteractive: true,
    allowLoopback: true,
    forbiddenLoopbackPorts: () => new Set([forbiddenPort]),
    isLoopbackOriginAllowed: (_host: string, port: number) => allowLocalTab && port === localPort,
    resolver: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  const { port: proxyPort } = await proxy.start();
  const fetchViaProxy = (targetUrl: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port: proxyPort, path: targetUrl, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    // 1. Authorized local service works over HTTP
    const ok = await fetchViaProxy(`http://127.0.0.1:${localPort}/hello`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body, 'local-service-ok');

    // 2. Same port via localhost hostname works too
    const okLocalhost = await fetchViaProxy(`http://localhost:${localPort}/hello`);
    assert.equal(okLocalhost.status, 200);

    // 3. Forbidden M-Weft internal port is blocked (403)
    const blockedForbidden = await fetchViaProxy(`http://127.0.0.1:${forbiddenPort}/secret`);
    assert.equal(blockedForbidden.status, 403);

    // 4. Cross-origin protection: when no tab is navigated to localPort, blocked (403)
    allowLocalTab = false;
    const blockedCrossOrigin = await fetchViaProxy(`http://127.0.0.1:${localPort}/hello`);
    assert.equal(blockedCrossOrigin.status, 403);

    // 5. DNS rebinding on public domain resolving to 127.0.0.1 is STILL blocked (403)
    allowLocalTab = true;
    const blockedRebind = await fetchViaProxy('http://evil-rebind.example.com/');
    assert.equal(blockedRebind.status, 403);
  } finally {
    await proxy.close();
    await new Promise<void>(resolve => localApp.close(() => resolve()));
    await new Promise<void>(resolve => forbiddenApp.close(() => resolve()));
  }
});

test('Module 4: DesktopBrowser allows http://127.0.0.1:port, isolates public redirects, and auto-recovers from crash & transient restart', async () => {
  const loadCalls: string[] = [];
  let createdWc: any = null;
  let beforeRequestHandler: any = null;

  class MockWebContents extends EventEmitter {
    id = 777;
    url = 'about:blank';
    title = 'Local Dev';
    destroyed = false;
    loading = false;
    invalidated = 0;
    navigationHistory = {
      entries: [{ url: 'about:blank' }],
      index: 0,
      getActiveIndex() { return this.index; },
      getEntryAtIndex(i: number) { return this.entries[i]; },
      canGoForward() { return this.index < this.entries.length - 1; },
      goToIndex(i: number) { this.index = i; },
    };
    setWebRTCIPHandlingPolicy() {}
    setWindowOpenHandler() {}
    isDestroyed() { return this.destroyed; }
    isLoading() { return this.loading; }
    getURL() { return this.url; }
    getTitle() { return this.title; }
    invalidate() { this.invalidated++; }
    stop() { this.loading = false; }
    close() { this.destroyed = true; this.emit('destroyed'); }
    async loadURL(nextUrl: string) {
      loadCalls.push(nextUrl);
      this.url = nextUrl;
      if (nextUrl !== 'about:blank') {
        this.navigationHistory.entries.push({ url: nextUrl });
        this.navigationHistory.index = this.navigationHistory.entries.length - 1;
      }
      this.emit('did-start-navigation', {}, nextUrl, false, true);
      this.emit('did-navigate', {}, nextUrl, 200);
      this.emit('dom-ready');
      this.emit('did-finish-load');
    }
  }
  class MockView {
    webContents = new MockWebContents();
    visible = false;
    constructor() { createdWc = this.webContents; }
    setVisible(v: boolean) { this.visible = v; }
    setBounds() {}
  }
  const parent: any = Object.assign(new EventEmitter(), {
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    getContentSize: () => [1280, 800],
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: Object.assign(new EventEmitter(), { isDestroyed: () => false, getZoomFactor: () => 1 }),
  });
  const session = {
    fromPartition: () => ({
      setProxy: async () => {},
      setPermissionRequestHandler() {},
      setPermissionCheckHandler() {},
      on() {},
      flushStorageData() {},
      closeAllConnections: async () => {},
      webRequest: {
        onBeforeRequest(_filter: any, handler: any) { beforeRequestHandler = handler; },
      },
    }),
  };

  const browser = new DesktopBrowser({
    WebContentsView: MockView,
    session,
    getParent: () => parent,
    resolveScope: (_ownerId: string, id: string) => id,
    fallbackReader: { status: () => ({ available: true }), cancelTask() {}, close: async () => {} },
    forbiddenLoopbackPorts: () => new Set([18186]),
  });

  try {
    const tabState = await browser.request('owner-1', 'create', { conversationId: 'conv-1' });
    const navState = await browser.request('owner-1', 'navigate', {
      conversationId: 'conv-1',
      tabId: tabState.tabId,
      url: 'http://127.0.0.1:38675/',
    });
    assert.equal(navState.url, 'http://127.0.0.1:38675/');
    assert.equal(navState.isLocal, true);
    assert.equal(navState.error, null);

    // WebSocket subresource on same loopback port is allowed in onBeforeRequest
    let wsDecision: any = null;
    beforeRequestHandler({ url: 'ws://127.0.0.1:38675/socket', webContentsId: 777 }, (d: any) => { wsDecision = d; });
    assert.equal(wsDecision?.cancel, false);

    // Subresource to different loopback port is blocked in onBeforeRequest
    let crossPortDecision: any = null;
    beforeRequestHandler({ url: 'http://127.0.0.1:9999/other', webContentsId: 777 }, (d: any) => { crossPortDecision = d; });
    assert.equal(crossPortDecision?.cancel, true);

    // Renderer crash 1 -> enters BROWSER_RECONNECTING and auto-reloads
    const beforeLoads = loadCalls.length;
    createdWc.emit('render-process-gone', {}, { reason: 'crashed' });
    const afterCrash1 = await browser.request('owner-1', 'state', { conversationId: 'conv-1', tabId: tabState.tabId });
    assert.equal(afterCrash1.error, 'BROWSER_RECONNECTING');
    assert.equal(afterCrash1.reconnecting, true);

    // Wait for 600ms auto-reload to fire and complete
    await new Promise(resolve => setTimeout(resolve, 750));
    assert.ok(loadCalls.length > beforeLoads, 'expected auto-reload after first renderer crash');
    const recovered = await browser.request('owner-1', 'state', { conversationId: 'conv-1', tabId: tabState.tabId });
    assert.equal(recovered.error, null);
    assert.equal(recovered.reconnecting, false);
    assert.ok(createdWc.invalidated >= 1);

    // Crash 2 (auto-recovers) then immediate Crash 3 (hits cap of 2 in 30s -> BROWSER_RENDERER_FAILED)
    createdWc.emit('render-process-gone', {}, { reason: 'oom' });
    createdWc.emit('render-process-gone', {}, { reason: 'oom' });
    const capped = await browser.request('owner-1', 'state', { conversationId: 'conv-1', tabId: tabState.tabId });
    assert.equal(capped.error, 'BROWSER_RENDERER_FAILED');
    assert.equal(capped.reconnecting, false);

    // Navigate to public URL -> public tab cannot redirect itself into loopback
    await browser.request('owner-1', 'navigate', {
      conversationId: 'conv-1',
      tabId: tabState.tabId,
      url: 'https://github.com/',
    });
    let prevented = false;
    createdWc.emit('will-redirect', { preventDefault: () => { prevented = true; } }, 'http://127.0.0.1:38675/steal');
    assert.equal(prevented, true);
  } finally {
    await browser.close();
  }
});
