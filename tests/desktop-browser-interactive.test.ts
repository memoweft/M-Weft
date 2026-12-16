import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DesktopBrowser } from '../src/personal-browser/desktop.mjs';
import { createNativeBrowserOperations } from '../src/personal-access/native-browser.mjs';
import { describeTool } from '../src/runtime/dsh-adapter/timeline.mjs';
import { isPlanReadOnlyTool } from '../src/plugins/personal-approval-policy.mjs';

function makeFakeElectron() {
  const partitions = new Map();
  const inputEvents: any[] = [];
  const cdpCalls: Array<{ method: string; params: any }> = [];

  class FakeWebContents extends EventEmitter {
    id = Math.floor(Math.random() * 100_000);
    url = 'about:blank';
    title = '微信公众平台';
    destroyed = false;
    loading = false;
    debuggerAttached = false;
    navigationHistory = {
      entries: [{ url: 'about:blank' }],
      index: 0,
      getActiveIndex() { return this.index; },
      getEntryAtIndex(i: number) { return this.entries[i]; },
      canGoForward() { return this.index < this.entries.length - 1; },
      goToIndex(i: number) { this.index = i; },
    };
    debugger = {
      isAttached: () => this.debuggerAttached,
      attach: () => { this.debuggerAttached = true; },
      detach: () => { this.debuggerAttached = false; },
      sendCommand: async (method: string, params: any) => {
        cdpCalls.push({ method, params });
        if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (method === 'DOM.querySelector') return { nodeId: 42 };
        if (method === 'DOM.setFileInputFiles') return {};
        return {};
      },
    };
    setWebRTCIPHandlingPolicy() {}
    setWindowOpenHandler() {}
    isDestroyed() { return this.destroyed; }
    isLoading() { return this.loading; }
    getURL() { return this.url; }
    getTitle() { return this.title; }
    stop() { this.loading = false; }
    close() { this.destroyed = true; this.emit('destroyed'); }
    sendInputEvent(ev: any) { inputEvents.push(ev); }
    async capturePage() {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
      return {
        getSize: () => ({ width: 1280, height: 800 }),
        toPNG: () => png,
        toDataURL: () => `data:image/png;base64,${png.toString('base64')}`,
      };
    }
    async loadURL(nextUrl: string) {
      this.url = nextUrl;
      if (nextUrl !== 'about:blank') {
        this.navigationHistory.entries.push({ url: nextUrl });
        this.navigationHistory.index = this.navigationHistory.entries.length - 1;
      }
      this.emit('did-start-navigation', {}, nextUrl, false, true);
      this.emit('did-navigate', {}, nextUrl, 200);
      this.emit('dom-ready');
    }
    async executeJavaScriptInIsolatedWorld(_worldId: number, scripts: Array<{ code: string }>) {
      const code = scripts[0]?.code ?? '';
      if (code.includes('el.files?.length')) {
        return { dispatched: true, count: 1 };
      }
      if (code.includes('data-weft-upload-target')) {
        return { found: true, multiple: true, accept: 'image/*', label: '选择图片' };
      }
      if (code.includes("el.setAttribute('data-weft-ref', ref)")) {
        return {
          url: this.url,
          title: this.title,
          needsLogin: this.url.includes('/login'),
          scrollY: 600,
          scrollHeight: 1800,
          viewportHeight: 800,
          text: this.url.includes('/login') ? '请使用微信扫码登录' : '草稿箱 新建图文',
          textTruncated: false,
          elements: [
            { ref: 'e1', tag: 'button', text: '新建图文' },
            { ref: 'e2', tag: 'div', editable: true, label: '正文编辑区' },
            { ref: 'e3', tag: 'input', type: 'file', hiddenFileInput: true },
          ],
        };
      }
      if (code.includes("document.execCommand('insertText'")) {
        return { found: true, tag: 'div', label: '正文编辑区', length: 12 };
      }
      if (code.includes("showPulse(x, y, 'click')")) {
        return { found: true, inBounds: true, x: 240, y: 180, tag: 'button', label: '新建图文', href: '' };
      }
      if (code.includes('window.scrollBy')) {
        return { scrolled: true, found: true, scrollY: 600 };
      }
      if (code.includes('return { matched: true }')) {
        return { matched: true };
      }
      return {
        title: this.title,
        text: this.url.includes('/login') ? '' : '微信公众平台后台内容',
        rawTruncated: false,
        capturedFragment: null,
        needsLogin: this.url.includes('/login'),
        headings: ['草稿箱'],
        links: [],
      };
    }
  }

  class FakeWebContentsView {
    webContents = new FakeWebContents();
    visible = false;
    bounds = { x: 0, y: 0, width: 0, height: 0 };
    setVisible(v: boolean) { this.visible = v; }
    getVisible() { return this.visible; }
    setBounds(b: any) { this.bounds = b; }
  }

  const parent = Object.assign(new EventEmitter(), {
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    getContentSize: () => [1280, 800],
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: Object.assign(new EventEmitter(), { getZoomFactor: () => 1 }),
  });

  const sessionApi = {
    fromPartition(partition: string, opts?: any) {
      let existing = partitions.get(partition);
      if (!existing) {
        existing = {
          partition,
          opts,
          cleared: 0,
          closedConnections: 0,
          flushed: 0,
          proxyCalls: 0,
          async setProxy() { this.proxyCalls++; },
          setPermissionRequestHandler() {},
          setPermissionCheckHandler() {},
          on() {},
          webRequest: { onBeforeRequest() {} },
          async closeAllConnections() { this.closedConnections++; },
          flushStorageData() { this.flushed++; },
          async clearStorageData() { this.cleared++; },
          async clearAuthCache() {},
        };
        partitions.set(partition, existing);
      }
      return existing;
    },
  };

  return { WebContentsView: FakeWebContentsView, session: sessionApi, parent, partitions, inputEvents, cdpCalls };
}

test('DesktopBrowser shares one persistent owner session across tabs and never blocks login pages', async () => {
  const fake = makeFakeElectron();
  const events: any[] = [];
  const browser = new DesktopBrowser({
    WebContentsView: fake.WebContentsView as any,
    session: fake.session as any,
    getParent: () => fake.parent as any,
    resolveScope: (_ownerId: string, id: string) => id,
    fallbackReader: { close: async () => {}, cancelTask() {}, status: () => ({ available: true }) } as any,
  });
  browser.on('change', (state) => events.push(state));
  try {
    const tabA = await browser.request('owner-1', 'create', { conversationId: 'conv-a' });
    const tabB = await browser.request('owner-1', 'create', { conversationId: 'conv-b' });
    assert.notEqual(tabA.tabId, tabB.tabId);
    assert.equal(fake.partitions.size, 1, 'two tabs of the same owner share one persistent partition');
    const [ownerSession] = [...fake.partitions.values()];
    assert.match(ownerSession.partition, /^persist:weftmate-browser-owner-/);
    assert.equal(ownerSession.opts?.cache, true);
    assert.equal(ownerSession.proxyCalls, 1);

    // Closing tab A must NOT close the shared owner session while tab B is still open.
    await browser.request('owner-1', 'close', { conversationId: 'conv-a', tabId: tabA.tabId });
    assert.equal(ownerSession.closedConnections, 0);

    // Reading a login page must succeed with needsLogin=true and interactive elements (never BROWSER_LOGIN_REQUIRED).
    const read = await browser.read({
      ownerId: 'owner-1',
      taskId: 'task-1',
      sessionId: 'conv-b',
      url: 'https://mp.weixin.qq.com/login',
    });
    assert.equal(read.needsLogin, true);
    assert.ok(Array.isArray(read.elements) && read.elements.length >= 2);
    assert.ok(events.some(e => e.agentBusy === true && e.agentAutoOpen === true));

    // Clear session action wipes cookies/storage cleanly.
    await browser.request('owner-1', 'clearSession', { conversationId: 'conv-b', tabId: tabB.tabId });
    assert.equal(ownerSession.cleared, 1);

    // Draft new-chat scope works even before a persisted conversation exists.
    const draftTab = await browser.request('owner-1', 'create', { conversationId: '__desktop_draft__' });
    assert.equal(draftTab.registered, true);
    assert.equal(draftTab.conversationId, '__desktop_draft__');
    await browser.request('owner-1', 'close', { conversationId: '__desktop_draft__', tabId: draftTab.tabId });

    // Screenshot from UI toolbar works.
    const shot = await browser.request('owner-1', 'screenshot', { conversationId: 'conv-b', tabId: tabB.tabId });
    assert.match(shot.dataUrl, /^data:image\/png;base64,/);
    assert.equal(shot.width, 1280);
  } finally {
    await browser.close();
  }
});

test('DesktopBrowser.interact supports snapshot, click, type, press, scroll, wait, upload, and screenshot', async () => {
  const fake = makeFakeElectron();
  const dir = await mkdtemp(join(tmpdir(), 'weftmate-browser-interact-'));
  const sampleImage = join(dir, 'cover.png');
  await writeFile(sampleImage, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const browser = new DesktopBrowser({
    WebContentsView: fake.WebContentsView as any,
    session: fake.session as any,
    getParent: () => fake.parent as any,
    resolveScope: (_ownerId: string, id: string) => id,
    fallbackReader: { close: async () => {}, cancelTask() {}, status: () => ({ available: true }) } as any,
  });

  const nativeOps = createNativeBrowserOperations({
    root: join(dir, 'state.json'),
    sessionOperations: { executionOwnerForSession: () => 'owner-1' },
    accountState: () => ({ sessions: { 'conv-1': { origin: 'personal-remote' } } }),
    personalExecutionSource: () => ({ root: { commandId: 'cmd-1' } }),
    browserReader: browser,
  });

  try {
    await browser.read({
      ownerId: 'owner-1',
      taskId: 'cmd-1',
      sessionId: 'conv-1',
      url: 'https://mp.weixin.qq.com/cgi-bin/home',
    });

    const snap = await nativeOps.browse({ sessionId: 'conv-1', browserAction: 'snapshot', receiptId: 'r1', callId: 'c1' });
    assert.equal(snap.elements.length, 3);
    assert.equal(snap.elements[0].ref, 'e1');

    const clicked = await nativeOps.browse({ sessionId: 'conv-1', browserAction: 'click', ref: 'e1', receiptId: 'r1', callId: 'c2' });
    assert.match(clicked.actionSummary, /新建图文/);
    assert.ok(fake.inputEvents.some(ev => ev.type === 'mouseDown' && ev.x === 240 && ev.y === 180));

    const typed = await nativeOps.browse({ sessionId: 'conv-1', browserAction: 'type', ref: 'e2', value: '公众号推文标题', pressEnter: true, receiptId: 'r1', callId: 'c3' });
    assert.match(typed.actionSummary, /回车/);
    assert.ok(fake.inputEvents.some(ev => ev.type === 'keyDown' && ev.keyCode === 'Return'));

    const pressed = await nativeOps.browse({ sessionId: 'conv-1', browserAction: 'press', key: 'Control+A', receiptId: 'r1', callId: 'c4' });
    assert.match(pressed.actionSummary, /Control\+A/);
    assert.ok(fake.inputEvents.some(ev => ev.type === 'keyDown' && ev.modifiers?.includes('control')));

    const scrolled = await nativeOps.browse({ sessionId: 'conv-1', browserAction: 'scroll', direction: 'down', amount: 500, receiptId: 'r1', callId: 'c5' });
    assert.equal(scrolled.scrollY, 600);

    const waited = await nativeOps.browse({ sessionId: 'conv-1', browserAction: 'wait', text: '草稿箱', ms: 500, receiptId: 'r1', callId: 'c6' });
    assert.equal(waited.matched, true);

    const uploaded = await nativeOps.browse({ sessionId: 'conv-1', browserAction: 'upload', ref: 'e3', filePaths: [sampleImage], receiptId: 'r1', callId: 'c7' });
    assert.deepEqual(uploaded.uploadedFiles, [sampleImage]);
    assert.ok(fake.cdpCalls.some(c => c.method === 'DOM.setFileInputFiles' && c.params.files[0] === sampleImage));

    const shot = await nativeOps.browse({ sessionId: 'conv-1', browserAction: 'screenshot', receiptId: 'r1', callId: 'c8' });
    assert.ok(typeof shot.imagePath === 'string' && shot.imagePath.endsWith('.png'));
    assert.equal((await stat(shot.imagePath)).isFile(), true);
    assert.equal(shot.imageWidth, 1280);
  } finally {
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('timeline describeTool and plan-mode policy recognize interactive browser actions', () => {
  assert.equal(describeTool('browser', { action: 'snapshot' }), '查看网页元素');
  assert.equal(describeTool('browser', { action: 'click', text: '发布' }), '点击网页「发布」');
  assert.equal(describeTool('browser', { action: 'type', text: '标题', value: '测试' }), '在网页填写「标题」');
  assert.equal(describeTool('browser', { action: 'upload', filePaths: ['C:\\a.png', 'C:\\b.png'] }), '上传 2 个文件到网页');
  assert.equal(describeTool('browser', { action: 'screenshot' }), '截取网页画面');

  assert.equal(isPlanReadOnlyTool({ name: 'browser', arguments: { action: 'snapshot' } }, [], null), true);
  assert.equal(isPlanReadOnlyTool({ name: 'browser', arguments: { action: 'screenshot' } }, [], null), true);
  assert.equal(isPlanReadOnlyTool({ name: 'browser', arguments: { action: 'click', ref: 'e1' } }, [], null), false);
  assert.equal(isPlanReadOnlyTool({ name: 'browser', arguments: { action: 'type', value: 'hi' } }, [], null), false);
  assert.equal(isPlanReadOnlyTool({ name: 'browser', arguments: { action: 'upload', filePaths: ['C:\\a.png'] } }, [], null), false);
});

test('DesktopBrowser detach/dock reparents the exact WebContentsView into a standalone window while keeping AI control active', async () => {
  const fake = makeFakeElectron();
  const parentChildren = new Set<any>();
  fake.parent.contentView = {
    addChildView(v: any) { parentChildren.add(v); },
    removeChildView(v: any) { parentChildren.delete(v); },
  };
  (fake.parent as any).getBounds = () => ({ x: 100, y: 80, width: 1280, height: 800 });

  const popouts: any[] = [];
  class FakeBrowserWindow extends EventEmitter {
    options: any;
    destroyed = false;
    shown = false;
    focused = false;
    title = '';
    size: [number, number];
    children = new Set<any>();
    ipcHandlers = new Map<string, any>();
    ipcListeners = new Map<string, any[]>();
    sentStates: any[] = [];
    contentView = {
      addChildView: (v: any) => { this.children.add(v); },
      removeChildView: (v: any) => { this.children.delete(v); },
    };
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {},
      send: (ch: string, payload: any) => { if (ch === 'wm:browser-popout:state') this.sentStates.push(payload); },
      ipc: {
        handle: (ch: string, fn: any) => { this.ipcHandlers.set(ch, fn); },
        on: (ch: string, fn: any) => {
          const arr = this.ipcListeners.get(ch) ?? [];
          arr.push(fn);
          this.ipcListeners.set(ch, arr);
        },
      },
    });
    constructor(opts: any) {
      super();
      this.options = opts;
      this.size = [opts.width || 1240, opts.height || 840];
      popouts.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    getContentSize() { return this.size; }
    setTitle(t: string) { this.title = t; }
    setBackgroundColor() {}
    removeMenu() {}
    show() { this.shown = true; }
    focus() { this.focused = true; }
    destroy() { this.destroyed = true; }
  }

  const screenshots: any[] = [];
  const browser = new DesktopBrowser({
    WebContentsView: fake.WebContentsView as any,
    BrowserWindow: FakeBrowserWindow as any,
    session: fake.session as any,
    getParent: () => fake.parent as any,
    resolveScope: (_ownerId: string, id: string) => id,
    fallbackReader: { close: async () => {}, cancelTask() {}, status: () => ({ available: true }) } as any,
  });
  browser.on('screenshot', (shot) => screenshots.push(shot));

  try {
    const created = await browser.request('owner-1', 'create', { conversationId: 'conv-pop' });
    assert.equal(created.canPopout, true);
    assert.equal(created.detached, false);
    await browser.request('owner-1', 'navigate', { conversationId: 'conv-pop', tabId: created.tabId, url: 'https://mp.weixin.qq.com/cgi-bin/home' });
    const tabRecord = browser.tabs.get(created.tabId);
    const originalView = tabRecord.view;
    const originalWcId = originalView.webContents.id;
    assert.equal(parentChildren.has(originalView), true);

    // Pop out into standalone WeftMate child window.
    const detachedState = await browser.request('owner-1', 'detach', { conversationId: 'conv-pop', tabId: created.tabId });
    assert.equal(detachedState.detached, true);
    assert.equal(popouts.length, 1);
    const popWin = popouts[0];
    assert.equal(parentChildren.has(originalView), false, 'reparented out of main window');
    assert.equal(popWin.children.has(originalView), true, 'attached to standalone browser window');
    assert.equal(tabRecord.view.webContents.id, originalWcId, 'exact same live WebContents preserved');
    assert.equal(originalView.visible, true);
    assert.deepEqual(originalView.bounds, { x: 0, y: 48, width: 1240, height: 792 });

    // Chrome height update (e.g. live AI collaboration banner shown) shifts WebContentsView smoothly.
    for (const listener of popWin.ipcListeners.get('wm:browser-popout:chrome-height') ?? []) {
      listener({}, 82);
    }
    assert.deepEqual(originalView.bounds, { x: 0, y: 82, width: 1240, height: 758 });

    // Main window hideAll() must NOT hide a detached standalone browser window.
    browser.hideAll();
    assert.equal(originalView.visible, true);

    // AI Agent continues interacting with the exact same live tab while detached!
    const snap = await browser.interact({
      ownerId: 'owner-1',
      taskId: 'cmd-pop-1',
      sessionId: 'conv-pop',
      browserAction: 'click',
      ref: 'e1',
    });
    assert.match(snap.actionSummary, /新建图文/);
    assert.ok(popWin.sentStates.some((s: any) => s.agentBusy === true), 'standalone toolbar receives live AI busy banner');

    // Screenshot button inside standalone window emits screenshot to main chat composer.
    const cmdHandler = popWin.ipcHandlers.get('wm:browser-popout:command');
    const shotRes = await cmdHandler({}, 'screenshotToChat');
    assert.deepEqual(shotRes, { sent: true });
    assert.equal(screenshots.length, 1);
    assert.equal(screenshots[0].conversationId, 'conv-pop');
    assert.match(screenshots[0].dataUrl, /^data:image\/png;base64,/);

    // Closing the standalone window natively re-docks the exact WebContentsView without destroying it!
    popWin.emit('close');
    assert.equal(tabRecord.detached, false);
    assert.equal(originalView.webContents.isDestroyed(), false);
    assert.equal(parentChildren.has(originalView), true, 're-attached back to main window on popout close');

    // Re-detach and explicit dock destroys popout window cleanly.
    await browser.request('owner-1', 'detach', { conversationId: 'conv-pop', tabId: created.tabId });
    assert.equal(popouts.length, 2);
    const popWin2 = popouts[1];
    const dockedState = await browser.request('owner-1', 'dock', { conversationId: 'conv-pop', tabId: created.tabId });
    assert.equal(dockedState.detached, false);
    assert.equal(popWin2.isDestroyed(), true);
    assert.equal(parentChildren.has(originalView), true);
  } finally {
    await browser.close();
  }
});
