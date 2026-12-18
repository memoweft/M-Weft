import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createPinnedProxy, canonicalBrowserUrl, loopbackPortOf } from './network.mjs';
import { browserExtractScript, browserCaptureSegments, browserCaptureVersion,
  captureText, boundedOutline, boundedLinks } from './index.mjs';
import { buildSnapshotScript, buildPrepareClickScript, buildTypeScript,
  buildScrollScript, buildWaitCheckScript, buildMarkFileInputScript,
  buildDispatchFileChangeScript } from './interact-scripts.mjs';

const fault = code => Object.assign(new Error(code), { code });
const sameScope = (tab, scope) => tab.ownerId === scope.ownerId && tab.conversationId === scope.conversationId;
const INTERACTIVE_MAX_BYTES = 128 * 1024 * 1024;
const TRANSIENT_LOCAL_NET_ERRORS = new Set([-100, -101, -102, -104, -118, -324]);
const LOOPBACK_RECONNECT_DELAYS_MS = [1000, 2000, 4000];
const CRASH_WINDOW_MS = 30_000;
const MAX_CRASH_AUTO_RELOADS = 2;

function parseKeySpec(rawKey) {
  const parts = String(rawKey ?? '').split('+').map(s => s.trim()).filter(Boolean);
  if (!parts.length) throw fault('INVALID_COMMAND');
  const modifiers = [];
  const main = parts.pop();
  for (const mod of parts) {
    const lower = mod.toLowerCase();
    if (lower === 'ctrl' || lower === 'control') modifiers.push('control');
    else if (lower === 'shift') modifiers.push('shift');
    else if (lower === 'alt' || lower === 'option') modifiers.push('alt');
    else if (lower === 'meta' || lower === 'cmd' || lower === 'command') modifiers.push('meta');
  }
  const aliases = {
    enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape',
    tab: 'Tab', backspace: 'Backspace', delete: 'Delete', space: 'Space',
    arrowup: 'Up', up: 'Up', arrowdown: 'Down', down: 'Down',
    arrowleft: 'Left', left: 'Left', arrowright: 'Right', right: 'Right',
    home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
  };
  const keyCode = aliases[main.toLowerCase()] ?? (main.length === 1 ? main : main);
  const char = keyCode === 'Space' ? ' ' : (main.length === 1 && modifiers.length === 0 ? main : null);
  return { keyCode, modifiers, char };
}

function sendKeyPress(wc, rawKey) {
  const { keyCode, modifiers, char } = parseKeySpec(rawKey);
  wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  if (char) wc.sendInputEvent({ type: 'char', keyCode: char, modifiers });
  wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
}

function shortLabel(text, max = 36) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** The account browser reader and desktop panel share these actual WebContents. */
export class DesktopBrowser extends EventEmitter {
  constructor({ WebContentsView, BrowserWindow = null, nativeTheme = null, getIcon = null,
    applyWindowDetails = null, session, getParent, resolveScope, fallbackReader,
    resolver, connect, syntheticFixture = null, forbiddenLoopbackPorts = null }) {
    super();
    Object.assign(this, { WebContentsView, BrowserWindow, nativeTheme, getIcon, applyWindowDetails,
      session, getParent, resolveScope, fallbackReader, resolver, connect, syntheticFixture,
      forbiddenLoopbackPorts });
    this.tabs = new Map();
    this.ownerSessions = new Map();
    this.configuredSessions = new WeakSet();
    this.jobs = new Set();
    this.closed = false;
    this.order = 0;
  }

  canonicalUrl(url) {
    return canonicalBrowserUrl(url, {
      syntheticFixture: this.syntheticFixture,
      allowLoopback: true,
      forbiddenLoopbackPorts: this.forbiddenLoopbackPorts,
    });
  }
  isOwnerLoopbackPortAllowed(ownerId, port) {
    for (const tab of this.tabs.values()) {
      if (!tab.closed && tab.ownerId === ownerId && tab.loopbackPort === port) return true;
    }
    return false;
  }
  findTabByWebContentsId(webContentsId) {
    if (!Number.isInteger(webContentsId)) return null;
    for (const tab of this.tabs.values()) {
      const wc = tab.view?.webContents;
      if (!tab.closed && wc && !wc.isDestroyed?.() && wc.id === webContentsId) return tab;
    }
    return null;
  }
  clearRecoveryTimer(tab) {
    if (tab?.reconnectTimer) {
      clearTimeout(tab.reconnectTimer);
      tab.reconnectTimer = null;
    }
  }
  scheduleAutoRecover(tab, delayMs) {
    if (!tab || tab.closed || !tab.url || tab.url === 'about:blank') return;
    this.clearRecoveryTimer(tab);
    tab.reconnecting = true;
    tab.error = 'BROWSER_RECONNECTING';
    this.changed(tab);
    tab.reconnectTimer = setTimeout(() => {
      tab.reconnectTimer = null;
      if (tab.closed || !tab.url || !tab.parent || tab.parent.isDestroyed?.()) return;
      void this.navigate(tab, tab.url, true, undefined, { preserveReconnectState: true }).catch(() => {});
    }, delayMs);
    tab.reconnectTimer.unref?.();
  }
  scope(ownerId, id) {
    if (id === '__desktop_draft__') return { ownerId, conversationId: '__desktop_draft__' };
    return { ownerId, conversationId: this.resolveScope(ownerId, id) };
  }
  state(tab) {
    const wc = tab.view?.webContents, live = wc && !wc.isDestroyed();
    const history = live && wc.navigationHistory;
    const previous = history && history.getEntryAtIndex(history.getActiveIndex() - 1);
    return {
      tabId: tab.id,
      conversationId: tab.conversationId,
      registered: tab.registered,
      url: tab.url,
      title: live ? wc.getTitle() : '',
      loading: live && wc.isLoading(),
      error: tab.error,
      reconnecting: Boolean(tab.reconnecting),
      isLocal: tab.loopbackPort !== null,
      canGoBack: !!(previous && previous.url !== 'about:blank'),
      canGoForward: live && wc.navigationHistory.canGoForward(),
      closed: tab.closed,
      detached: Boolean(tab.detached),
      canPopout: typeof this.BrowserWindow === 'function',
      justDocked: Boolean(tab.justDocked),
      agentBusy: Boolean(tab.agentActivity),
      agentAction: tab.agentActivity?.action ?? null,
      agentLabel: tab.agentActivity?.label ?? '',
      agentAutoOpen: Boolean(tab.agentAutoOpen),
    };
  }
  changed(tab) {
    if (!tab.closed) this.paint(tab);
    const snapshot = this.state(tab);
    if (tab.detached && tab.popout && !tab.popout.win.isDestroyed()) {
      const nextTitle = snapshot.title ? `${snapshot.title} — M-Weft 浏览器` : 'M-Weft 浏览器';
      try { tab.popout.win.setTitle?.(nextTitle); } catch {}
      try { tab.popout.win.webContents?.send?.('wm:browser-popout:state', snapshot); } catch {}
    }
    this.emit('change', { ownerId: tab.ownerId, ...snapshot });
  }
  paint(tab) {
    if (!tab.view || tab.closed) return;
    if (tab.detached && tab.popout) {
      const win = tab.popout.win;
      if (!win || win.isDestroyed()) return;
      const [width, height] = win.getContentSize();
      const top = Math.max(0, Math.min(height, Math.round(tab.popout.chromeHeight || 48)));
      const viewHeight = Math.max(0, height - top);
      tab.view.setBounds({ x: 0, y: top, width: Math.max(0, width), height: viewHeight });
      tab.view.setVisible(Boolean(width > 0 && viewHeight > 0 && !tab.error && tab.url));
      return;
    }
    const parent = tab.parent;
    if (!parent || parent.isDestroyed?.()) return;
    const wc = parent.webContents;
    if (!wc || wc.isDestroyed?.()) return;
    const zoom = wc.getZoomFactor();
    const [width, height] = parent.getContentSize();
    const box = tab.bounds ?? { x: 0, y: 0, width: 0, height: 0 };
    const x = Math.min(width, Math.max(0, Math.round(box.x * zoom)));
    const y = Math.min(height, Math.max(0, Math.round(box.y * zoom)));
    tab.view.setBounds({ x, y, width: Math.max(0, Math.min(width - x, Math.round(box.width * zoom))),
      height: Math.max(0, Math.min(height - y, Math.round(box.height * zoom))) });
    tab.view.setVisible(Boolean(tab.visible && box.width > 0 && box.height > 0 && !tab.error && tab.url));
  }
  hideAll() {
    for (const tab of this.tabs.values()) {
      if (tab.detached) continue;
      tab.visible = false;
      this.paint(tab);
    }
  }
  async acquireOwnerSession(ownerId) {
    let entry = this.ownerSessions.get(ownerId);
    if (!entry) {
      const partition = 'persist:weftmate-browser-owner-' + createHash('sha256')
        .update(JSON.stringify([ownerId])).digest('hex');
      const ses = this.session.fromPartition(partition, { cache: true });
      const proxy = createPinnedProxy({
        resolver: this.resolver,
        connect: this.connect,
        syntheticFixture: this.syntheticFixture,
        allowInteractive: true,
        allowLoopback: true,
        forbiddenLoopbackPorts: this.forbiddenLoopbackPorts,
        isLoopbackOriginAllowed: (_hostname, port) => this.isOwnerLoopbackPortAllowed(ownerId, port),
        maxBytes: INTERACTIVE_MAX_BYTES,
      });
      entry = { ownerId, partition, session: ses, proxy, refs: 0, configured: false, ready: null };
      entry.ready = (async () => {
        const { port } = await proxy.start();
        await ses.setProxy({
          mode: 'fixed_servers',
          proxyRules: `http=127.0.0.1:${port};https=127.0.0.1:${port}`,
          proxyBypassRules: '<-loopback>',
        });
        if (!this.configuredSessions.has(ses)) {
          this.configuredSessions.add(ses);
          ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
          ses.setPermissionCheckHandler(() => false);
          ses.on('will-download', (event, item) => { event.preventDefault(); item.cancel(); });
          ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
            try {
              if (/^(about:blank|data:|blob:)/.test(details.url)) {
                callback({ cancel: false });
                return;
              }
              const normalizedUrl = /^wss?:/i.test(details.url)
                ? details.url.replace(/^ws/i, 'http')
                : details.url;
              const canonical = this.canonicalUrl(normalizedUrl);
              const reqLoopbackPort = loopbackPortOf(canonical);
              if (reqLoopbackPort !== null) {
                const ownerTab = this.findTabByWebContentsId(details.webContentsId);
                if (ownerTab) {
                  // Strict origin isolation: only tabs explicitly navigated to this
                  // exact loopback port may load subresources or websockets from it.
                  if (ownerTab.loopbackPort !== reqLoopbackPort) {
                    callback({ cancel: true });
                    return;
                  }
                } else if (!this.isOwnerLoopbackPortAllowed(ownerId, reqLoopbackPort)) {
                  callback({ cancel: true });
                  return;
                }
              }
              callback({ cancel: false });
            } catch {
              callback({ cancel: true });
            }
          });
        }
        entry.configured = true;
        return entry;
      })().catch(async (error) => {
        if (this.ownerSessions.get(ownerId) === entry) this.ownerSessions.delete(ownerId);
        await proxy.close().catch(() => {});
        throw error;
      });
      this.ownerSessions.set(ownerId, entry);
    }
    entry.refs++;
    try {
      await entry.ready;
      return entry;
    } catch (error) {
      entry.refs = Math.max(0, entry.refs - 1);
      throw error;
    }
  }
  async releaseOwnerSession(ownerId) {
    const entry = this.ownerSessions.get(ownerId);
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    entry.session?.flushStorageData?.();
    if (entry.refs > 0) return;
    this.ownerSessions.delete(ownerId);
    // Only close connections if no new session entry was re-acquired for this owner.
    if (!this.ownerSessions.has(ownerId)) {
      await entry.session?.closeAllConnections?.().catch(() => {});
    }
    entry.session?.flushStorageData?.();
    await entry.proxy?.close?.().catch(() => {});
  }
  reserve(scope, claimed) {
    const parent = this.getParent();
    if (this.closed || !parent || parent.isDestroyed()) throw fault('BROWSER_UNAVAILABLE');
    const tab = {
      ...scope,
      id: `browser-${randomUUID()}`,
      claimed,
      parent,
      view: null,
      ownerSession: null,
      registered: false,
      closed: false,
      url: '',
      error: null,
      generation: 0,
      selected: ++this.order,
      visible: false,
      bounds: null,
      detached: false,
      popout: null,
      queue: Promise.resolve(),
      agentActivity: null,
      agentAutoOpen: false,
      loopbackPort: null,
      crashTimestamps: [],
      reconnectTimer: null,
      reconnectAttempts: 0,
      reconnecting: false,
      needsRepaint: false,
    };
    // Reserve before any asynchronous registration so immediate Agent requests
    // join the same ready promise rather than creating a second hidden browser.
    this.tabs.set(tab.id, tab);
    tab.ready = this.initialize(tab).catch(async error => {
      await this.remove(tab, false); throw error;
    });
    tab.ready.catch(() => {});
    return tab;
  }
  async initialize(tab) {
    const ownerSession = await this.acquireOwnerSession(tab.ownerId);
    tab.ownerSession = ownerSession;
    tab.session = ownerSession.session;
    tab.proxy = ownerSession.proxy;
    if (tab.closed || !tab.parent || tab.parent.isDestroyed()) throw fault('BROWSER_CLOSED');
    const view = new this.WebContentsView({
      webPreferences: {
        session: ownerSession.session,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        allowRunningInsecureContent: false,
        spellcheck: false,
      },
    });
    tab.view = view;
    view.setVisible(false);
    tab.parent.contentView.addChildView(view);
    const wc = view.webContents;
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    wc.setWindowOpenHandler(({ url }) => {
      // Keep link targets (like WeChat MP "new article" tabs) in this owned tab,
      // but never let a public page open a loopback target via window.open.
      if (url && !/^about:blank/i.test(url)) {
        const targetPort = loopbackPortOf(url);
        if (targetPort === null || targetPort === tab.loopbackPort) {
          void this.navigate(tab, url).catch(() => {});
        }
      }
      return { action: 'deny' };
    });
    const checkNavigation = (event, url) => {
      try {
        if (url === 'about:blank' && !tab.registered) return;
        const canonical = this.canonicalUrl(url);
        const parsed = new URL(canonical);
        const targetPort = loopbackPortOf(parsed);
        if (targetPort !== null) {
          if (tab.loopbackPort !== targetPort) throw fault('BROWSER_TARGET_BLOCKED');
        } else if (tab.https && parsed.protocol !== 'https:') {
          throw fault('BROWSER_DOWNGRADE_BLOCKED');
        }
      } catch (error) {
        event.preventDefault(); tab.blocked = true; tab.error = error.code;
        this.changed(tab);
      }
    };
    wc.on('will-navigate', checkNavigation);
    wc.on('will-frame-navigate', event => checkNavigation(event, event.url));
    wc.on('will-redirect', (event, url) => checkNavigation(event, url));
    wc.on('will-prevent-unload', event => event.preventDefault());
    wc.on('did-start-navigation', (_event, url, sameDocument, mainFrame) => {
      if (!mainFrame) return;
      if (!sameDocument) {
        tab.generation++; tab.blocked = false; tab.httpStatus = null;
        tab.proxy.resetDocument();
      }
      if (!tab.reconnecting) tab.error = null;
      if (url !== 'about:blank') tab.url = url;
      this.changed(tab);
    });
    wc.on('did-navigate', (_event, url, code) => {
      if (url !== 'about:blank') {
        tab.url = url;
        const landedPort = loopbackPortOf(url);
        if (landedPort === null) tab.loopbackPort = null;
        else tab.loopbackPort = landedPort;
        try { tab.https = new URL(url).protocol === 'https:'; } catch {}
      }
      tab.httpStatus = code;
      // Keep 401/403 pages visible so users can log in; treat 5xx/404 as errors.
      if (code >= 400 && code !== 401 && code !== 403) {
        if (tab.loopbackPort !== null && (code === 502 || code === 503 || code === 504)
            && tab.reconnectAttempts < LOOPBACK_RECONNECT_DELAYS_MS.length) {
          const waitMs = LOOPBACK_RECONNECT_DELAYS_MS[tab.reconnectAttempts++];
          this.scheduleAutoRecover(tab, waitMs);
          return;
        }
        tab.reconnecting = false;
        tab.error = 'BROWSER_HTTP_ERROR';
      } else {
        this.clearRecoveryTimer(tab);
        tab.reconnecting = false;
        tab.reconnectAttempts = 0;
        tab.error = null;
      }
      this.changed(tab);
    });
    wc.on('did-navigate-in-page', (_event, url, mainFrame) => {
      if (mainFrame) { tab.url = url; this.changed(tab); }
    });
    wc.on('did-fail-load', (_event, code, _description, url, mainFrame) => {
      if (!mainFrame || code === -3) return;
      if (url && url !== 'about:blank') tab.url = url;
      if (tab.loopbackPort !== null && TRANSIENT_LOCAL_NET_ERRORS.has(code)
          && tab.reconnectAttempts < LOOPBACK_RECONNECT_DELAYS_MS.length && tab.url) {
        const waitMs = LOOPBACK_RECONNECT_DELAYS_MS[tab.reconnectAttempts++];
        this.scheduleAutoRecover(tab, waitMs);
        return;
      }
      this.clearRecoveryTimer(tab);
      tab.reconnecting = false;
      tab.error = 'BROWSER_NETWORK_ERROR';
      this.changed(tab);
    });
    wc.on('dom-ready', () => {
      if (tab.closed) return;
      if (tab.needsRepaint) {
        tab.needsRepaint = false;
        try { wc.invalidate?.(); } catch {}
        this.paint(tab);
      }
    });
    wc.on('did-finish-load', () => {
      if (tab.closed) return;
      if (!tab.error || tab.error === 'BROWSER_RECONNECTING') {
        this.clearRecoveryTimer(tab);
        tab.reconnecting = false;
        tab.reconnectAttempts = 0;
        if (tab.error === 'BROWSER_RECONNECTING') tab.error = null;
      }
      if (tab.needsRepaint) {
        tab.needsRepaint = false;
        try { wc.invalidate?.(); } catch {}
      }
      this.changed(tab);
    });
    for (const event of ['did-start-loading', 'did-stop-loading', 'page-title-updated']) wc.on(event, () => this.changed(tab));
    wc.on('render-process-gone', (_event, details) => {
      if (tab.closed || details?.reason === 'clean-exit') return;
      const now = Date.now();
      tab.crashTimestamps = tab.crashTimestamps.filter(ts => now - ts < CRASH_WINDOW_MS);
      if (tab.url && tab.url !== 'about:blank' && tab.crashTimestamps.length < MAX_CRASH_AUTO_RELOADS) {
        tab.crashTimestamps.push(now);
        tab.needsRepaint = true;
        this.scheduleAutoRecover(tab, 600);
        return;
      }
      this.clearRecoveryTimer(tab);
      tab.reconnecting = false;
      tab.error = 'BROWSER_RENDERER_FAILED';
      this.changed(tab);
    });
    wc.once('destroyed', () => { void this.remove(tab, false); });
    tab.onParentClosed = () => { void this.remove(tab); };
    tab.onResize = () => this.paint(tab);
    tab.parent.once('closed', tab.onParentClosed);
    tab.parent.on('resize', tab.onResize);
    tab.parent.webContents.on('zoom-changed', tab.onResize);
    // loadURL resolves only after the actual renderer exists and finished load.
    await wc.loadURL('about:blank');
    if (tab.closed || !tab.parent || tab.parent.isDestroyed()) throw fault('BROWSER_CLOSED');
    tab.registered = true; this.changed(tab);
    return tab;
  }
  selected(scope) {
    return [...this.tabs.values()].filter(tab => sameScope(tab, scope) && !tab.closed)
      .sort((a, b) => b.selected - a.selected)[0];
  }
  async request(ownerId, action, input = {}) {
    if (typeof input.conversationId !== 'string' || input.conversationId.length > 128)
      throw fault('BROWSER_CONVERSATION_UNAVAILABLE');
    const scope = this.scope(ownerId, input.conversationId);
    if (action === 'list') return [...this.tabs.values()].filter(tab => sameScope(tab, scope)).map(tab => this.state(tab));
    if (action === 'create') {
      const unclaimed = [...this.tabs.values()].find(tab => sameScope(tab, scope) && !tab.claimed);
      const tab = unclaimed ?? this.reserve(scope, true);
      tab.claimed = true;
      await tab.ready;
      return this.state(tab);
    }
    const tab = this.tabs.get(input.tabId);
    if (!tab || !sameScope(tab, scope)) throw fault('BROWSER_TAB_UNAVAILABLE');
    if (action === 'close') { await this.remove(tab); return { closed: true }; }
    await tab.ready;
    if (tab.closed || !tab.parent || tab.parent.isDestroyed()) throw fault('BROWSER_CLOSED');
    if (action === 'layout') {
      const box = input.bounds;
      if (box && !['x', 'y', 'width', 'height'].every(key => Number.isFinite(box[key]) && Math.abs(box[key]) <= 100_000))
        throw fault('BROWSER_BOUNDS_INVALID');
      tab.bounds = box; tab.visible = input.visible === true;
      if (tab.visible) {
        for (const other of this.tabs.values()) {
          if (other !== tab && !other.detached) { other.visible = false; this.paint(other); }
        }
        tab.selected = ++this.order;
      }
      this.paint(tab);
    } else if (action === 'detach') {
      return this.detach(tab);
    } else if (action === 'dock') {
      return this.dock(tab);
    } else if (action === 'focusPopout') {
      return this.focusPopout(tab);
    } else if (action === 'navigate' || action === 'retry') {
      await this.navigate(tab, action === 'retry' ? tab.url : input.url, action === 'retry');
    } else if (action === 'back' || action === 'forward') {
      const history = tab.view.webContents.navigationHistory;
      // Agent navigations have no user gesture. Chromium's goBack may skip
      // those entries; explicit indices preserve the panel's visible history.
      if (action === 'back' && this.state(tab).canGoBack) {
        const targetIndex = history.getActiveIndex() - 1;
        const entry = history.getEntryAtIndex(targetIndex);
        tab.loopbackPort = entry?.url ? loopbackPortOf(entry.url) : null;
        history.goToIndex(targetIndex);
      }
      if (action === 'forward' && history.canGoForward()) {
        const targetIndex = history.getActiveIndex() + 1;
        const entry = history.getEntryAtIndex(targetIndex);
        tab.loopbackPort = entry?.url ? loopbackPortOf(entry.url) : null;
        history.goToIndex(targetIndex);
      }
    } else if (action === 'reload') {
      await this.navigate(tab, tab.url, true);
    } else if (action === 'abortAgent') {
      for (const job of this.jobs) {
        if (job.tabId === tab.id && job.ownerId === ownerId) job.abort();
      }
      tab.agentActivity = null;
      tab.agentAutoOpen = false;
      this.changed(tab);
    } else if (action === 'clearSession') {
      await tab.session?.clearStorageData?.();
      await tab.session?.clearAuthCache?.();
      tab.session?.flushStorageData?.();
      if (tab.url) await this.navigate(tab, tab.url, true).catch(() => {});
    } else if (action === 'screenshot') {
      const wc = tab.view?.webContents;
      if (!wc || wc.isDestroyed() || !tab.url) throw fault('BROWSER_URL_REQUIRED');
      const image = await wc.capturePage();
      const size = image.getSize();
      return {
        dataUrl: image.toDataURL(),
        width: size.width,
        height: size.height,
        url: wc.getURL() || tab.url,
        title: wc.getTitle() || '',
      };
    } else if (action !== 'state') throw fault('BROWSER_ACTION_INVALID');
    return this.state(tab);
  }
  detach(tab) {
    if (tab.closed || !tab.view) throw fault('BROWSER_CLOSED');
    if (typeof this.BrowserWindow !== 'function') throw fault('BROWSER_UNAVAILABLE');
    if (tab.detached && tab.popout && !tab.popout.win.isDestroyed()) {
      return this.focusPopout(tab);
    }
    const dark = Boolean(this.nativeTheme?.shouldUseDarkColors);
    let x, y;
    try {
      const parentBounds = tab.parent && !tab.parent.isDestroyed() ? tab.parent.getBounds?.() : null;
      if (parentBounds && Number.isFinite(parentBounds.x) && Number.isFinite(parentBounds.y)) {
        x = parentBounds.x + 36;
        y = parentBounds.y + 36;
      }
    } catch {}
    const icon = typeof this.getIcon === 'function' ? this.getIcon() : undefined;
    const popoutWin = new this.BrowserWindow({
      width: 1240,
      height: 840,
      minWidth: 520,
      minHeight: 420,
      ...(Number.isFinite(x) && Number.isFinite(y) ? { x, y } : {}),
      title: 'M-Weft 浏览器',
      ...(icon ? { icon } : {}),
      show: false,
      autoHideMenuBar: true,
      backgroundColor: dark ? '#11151d' : '#ffffff',
      webPreferences: {
        preload: join(import.meta.dirname, 'popout-preload.cjs'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
      },
    });
    try { popoutWin.removeMenu?.(); } catch {}
    try { this.applyWindowDetails?.(popoutWin); } catch {}

    const popoutHtmlPath = join(import.meta.dirname, 'popout.html');
    const popoutHtmlUrl = pathToFileURL(popoutHtmlPath).href;
    const popout = {
      win: popoutWin,
      chromeHeight: 48,
      docking: false,
      showTimer: null,
      onResize: () => this.paint(tab),
      onTheme: () => {
        if (popoutWin.isDestroyed()) return;
        const isDark = Boolean(this.nativeTheme?.shouldUseDarkColors);
        try { popoutWin.setBackgroundColor?.(isDark ? '#11151d' : '#ffffff'); } catch {}
      },
      onClose: () => {
        if (!tab.closed && tab.detached) this.dock(tab, { fromClose: true });
      },
    };

    const pwc = popoutWin.webContents;
    if (pwc?.on) {
      pwc.on('will-navigate', (event, url) => {
        if (url !== popoutHtmlUrl) event.preventDefault();
      });
      pwc.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    }
    if (pwc?.ipc) {
      pwc.ipc.handle('wm:browser-popout:state', () => this.state(tab));
      pwc.ipc.handle('wm:browser-popout:command', async (_event, action, payload = {}) => {
        if (tab.closed || !tab.parent || tab.parent.isDestroyed()) throw fault('BROWSER_CLOSED');
        if (action === 'dock') return this.dock(tab, { focusMain: true });
        if (action === 'navigate') { await this.navigate(tab, payload?.url); return this.state(tab); }
        if (action === 'retry') { await this.navigate(tab, tab.url, true); return this.state(tab); }
        if (action === 'reload') { await this.navigate(tab, tab.url, true); return this.state(tab); }
        if (action === 'back' || action === 'forward') {
          const history = tab.view.webContents.navigationHistory;
          if (action === 'back' && this.state(tab).canGoBack) {
            const targetIndex = history.getActiveIndex() - 1;
            const entry = history.getEntryAtIndex(targetIndex);
            tab.loopbackPort = entry?.url ? loopbackPortOf(entry.url) : null;
            history.goToIndex(targetIndex);
          }
          if (action === 'forward' && history.canGoForward()) {
            const targetIndex = history.getActiveIndex() + 1;
            const entry = history.getEntryAtIndex(targetIndex);
            tab.loopbackPort = entry?.url ? loopbackPortOf(entry.url) : null;
            history.goToIndex(targetIndex);
          }
          return this.state(tab);
        }
        if (action === 'abortAgent') {
          for (const job of this.jobs) {
            if (job.tabId === tab.id && job.ownerId === tab.ownerId) job.abort();
          }
          tab.agentActivity = null;
          tab.agentAutoOpen = false;
          this.changed(tab);
          return this.state(tab);
        }
        if (action === 'clearSession') {
          await tab.session?.clearStorageData?.();
          await tab.session?.clearAuthCache?.();
          tab.session?.flushStorageData?.();
          if (tab.url) await this.navigate(tab, tab.url, true).catch(() => {});
          return this.state(tab);
        }
        if (action === 'screenshotToChat') {
          const wc = tab.view?.webContents;
          if (!wc || wc.isDestroyed() || !tab.url) throw fault('BROWSER_URL_REQUIRED');
          const image = await wc.capturePage();
          const size = image.getSize();
          const shot = {
            ownerId: tab.ownerId,
            conversationId: tab.conversationId,
            tabId: tab.id,
            dataUrl: image.toDataURL(),
            width: size.width,
            height: size.height,
            url: wc.getURL() || tab.url,
            title: wc.getTitle() || '',
          };
          this.emit('screenshot', shot);
          return { sent: true };
        }
        throw fault('BROWSER_ACTION_INVALID');
      });
      pwc.ipc.on('wm:browser-popout:chrome-height', (_event, height) => {
        if (tab.popout !== popout || !Number.isFinite(height)) return;
        const clamped = Math.max(36, Math.min(240, Math.round(height)));
        if (popout.chromeHeight !== clamped) {
          popout.chromeHeight = clamped;
          this.paint(tab);
        }
      });
    }

    // Reparent the live WebContentsView without destroying its WebContents or login session.
    if (tab.parent && !tab.parent.isDestroyed()) {
      try { tab.parent.contentView.removeChildView(tab.view); } catch {}
    }
    popoutWin.contentView.addChildView(tab.view);
    tab.detached = true;
    tab.visible = false;
    tab.popout = popout;
    tab.selected = ++this.order;

    for (const ev of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
      popoutWin.on?.(ev, popout.onResize);
    }
    popoutWin.on?.('close', popout.onClose);
    this.nativeTheme?.on?.('updated', popout.onTheme);

    const reveal = () => {
      if (popout.showTimer) { clearTimeout(popout.showTimer); popout.showTimer = null; }
      if (tab.popout !== popout || popoutWin.isDestroyed()) return;
      popoutWin.show?.();
      popoutWin.focus?.();
      this.paint(tab);
      this.changed(tab);
    };
    if (typeof popoutWin.loadFile === 'function') {
      popoutWin.once?.('ready-to-show', reveal);
      pwc?.once?.('did-finish-load', () => {
        if (tab.popout === popout && !popoutWin.isDestroyed()) {
          this.paint(tab);
          this.changed(tab);
        }
      });
      popout.showTimer = setTimeout(reveal, 220);
      void Promise.resolve(popoutWin.loadFile(popoutHtmlPath)).catch(reveal);
    } else {
      reveal();
    }

    this.paint(tab);
    this.changed(tab);
    return this.state(tab);
  }
  dock(tab, { fromClose = false, focusMain = false } = {}) {
    if (!tab.detached || !tab.popout) return this.state(tab);
    const popout = tab.popout;
    if (popout.docking) return this.state(tab);
    popout.docking = true;
    if (popout.showTimer) { clearTimeout(popout.showTimer); popout.showTimer = null; }
    const win = popout.win;
    for (const ev of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
      win.removeListener?.(ev, popout.onResize);
    }
    win.removeListener?.('close', popout.onClose);
    this.nativeTheme?.removeListener?.('updated', popout.onTheme);
    if (tab.view) {
      if (!win.isDestroyed()) {
        try { win.contentView.removeChildView(tab.view); } catch {}
      }
      if (!tab.closed && tab.parent && !tab.parent.isDestroyed()) {
        try { tab.parent.contentView.addChildView(tab.view); } catch {}
      }
    }
    tab.detached = false;
    tab.popout = null;
    if (!fromClose && !win.isDestroyed()) {
      win.destroy?.();
    }
    if (!tab.closed) {
      if (focusMain) tab.justDocked = true;
      this.paint(tab);
      this.changed(tab);
      tab.justDocked = false;
      if (focusMain && tab.parent && !tab.parent.isDestroyed()) {
        if (tab.parent.isMinimized?.()) tab.parent.restore?.();
        tab.parent.show?.();
        tab.parent.focus?.();
      }
    }
    return this.state(tab);
  }
  focusPopout(tab) {
    if (tab.detached && tab.popout && !tab.popout.win.isDestroyed()) {
      const win = tab.popout.win;
      if (win.isMinimized?.()) win.restore?.();
      win.show?.();
      win.focus?.();
    }
    return this.state(tab);
  }
  navigate(tab, value, reload = false, signal, { preserveReconnectState = false } = {}) {
    const operation = async () => {
      await tab.ready;
      if (tab.closed || !tab.parent || tab.parent.isDestroyed()) throw fault('BROWSER_CLOSED');
      if (signal?.aborted) throw fault('BROWSER_CANCELLED');
      try {
        const canonical = this.canonicalUrl(value);
        const parsed = new URL(value);
        if (!preserveReconnectState) {
          this.clearRecoveryTimer(tab);
          tab.reconnectAttempts = 0;
          tab.reconnecting = false;
        }
        tab.loopbackPort = loopbackPortOf(canonical);
        tab.url = parsed.href; tab.https = parsed.protocol === 'https:';
        if (!preserveReconnectState) tab.error = null;
        tab.blocked = false; tab.proxy.resetDocument();
        this.changed(tab);
        const wc = tab.view.webContents;
        let timer, settleTimer, abort, onDomReady;
        try {
          let domReadyReached = false;
          await Promise.race([
            wc.loadURL(tab.url, reload ? { extraHeaders: 'pragma: no-cache\n' } : {}).catch((err) => {
              if (domReadyReached && (err?.code === 'ERR_ABORTED' || err?.errno === -3)) return;
              throw err;
            }),
            new Promise((resolve, reject) => {
              abort = () => { if (!wc.isDestroyed()) wc.stop(); reject(fault('BROWSER_CANCELLED')); };
              signal?.addEventListener('abort', abort, { once: true });
              onDomReady = () => {
                domReadyReached = true;
                clearTimeout(settleTimer);
                settleTimer = setTimeout(() => { if (!wc.isDestroyed()) wc.stop(); resolve(); }, 2_500);
              };
              wc.once('dom-ready', onDomReady);
              timer = setTimeout(() => {
                if (!wc.isDestroyed()) wc.stop();
                if (domReadyReached) resolve();
                else reject(fault('BROWSER_NETWORK_ERROR'));
              }, 18_000);
            }),
          ]);
          if (!tab.reconnectTimer && (!tab.error || tab.error === 'BROWSER_RECONNECTING')) {
            tab.reconnecting = false;
            tab.reconnectAttempts = 0;
            tab.error = null;
            this.changed(tab);
          }
        } finally {
          clearTimeout(timer);
          clearTimeout(settleTimer);
          if (onDomReady) wc.removeListener('dom-ready', onDomReady);
          signal?.removeEventListener('abort', abort);
        }
      } catch (error) {
        if (!tab.closed && !tab.reconnecting) {
          tab.error = error.code?.startsWith('BROWSER_') ? error.code : 'BROWSER_NETWORK_ERROR';
          this.changed(tab);
        }
        throw error;
      }
    };
    const result = tab.queue.then(operation);
    tab.queue = result.catch(() => {});
    return result;
  }
  async waitForPageSettle(tab, wc, signal, baseWaitMs = 450) {
    await delay(baseWaitMs, null, { signal });
    const deadline = Date.now() + 6_000;
    while (!tab.closed && !wc.isDestroyed() && wc.isLoading() && Date.now() < deadline) {
      if (signal?.aborted) throw fault('BROWSER_CANCELLED');
      await delay(150, null, { signal });
    }
    if (!tab.closed && !wc.isDestroyed()) await delay(200, null, { signal });
  }
  async runAgentJob(tab, input, action, label, work, timeoutMs = 26_000) {
    if (this.jobs.size >= 2) throw fault('BROWSER_BUSY');
    const controller = new AbortController();
    const abort = () => {
      controller.abort();
      if (tab.view && !tab.view.webContents.isDestroyed() && action === 'open') tab.view.webContents.stop();
    };
    input.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeoutMs);
    const job = { ownerId: input.ownerId, taskId: input.taskId, tabId: tab.id, abort };
    this.jobs.add(job);
    tab.agentActivity = { action, label, startedAt: Date.now() };
    tab.agentAutoOpen = true;
    this.changed(tab);
    try {
      if (input.signal?.aborted) throw fault('BROWSER_CANCELLED');
      return await work(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) throw fault('BROWSER_CANCELLED');
      throw error;
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', abort);
      this.jobs.delete(job);
      tab.agentActivity = null;
      tab.agentAutoOpen = false;
      if (!tab.closed) this.changed(tab);
    }
  }
  async read(input) {
    if (!this.getParent()) return this.fallbackReader.read(input);
    const scope = this.scope(input.ownerId, input.sessionId);
    const tab = this.selected(scope) ?? this.reserve(scope, false);
    let host = '';
    try { host = new URL(input.url).host; } catch {}
    return this.runAgentJob(tab, input, 'open', host ? `正在打开 ${host}` : '正在打开网页', async (signal) => {
      const requestedUrl = this.canonicalUrl(input.url);
      await this.navigate(tab, input.url, false, signal);
      await delay(700, null, { signal });
      if (tab.closed || !tab.parent || tab.parent.isDestroyed()) throw fault('BROWSER_CLOSED');
      const wc = tab.view.webContents;
      const generation = tab.generation, before = wc.getURL();
      let fragment = '';
      try { fragment = decodeURIComponent(new URL(input.url).hash.slice(1)); } catch { fragment = new URL(input.url).hash.slice(1); }
      const extracted = await wc.executeJavaScriptInIsolatedWorld(1001,
        [{ code: browserExtractScript(fragment) }]);
      if (before !== wc.getURL() || generation !== tab.generation) throw fault('BROWSER_PAGE_CHANGED');
      if (tab.blocked || tab.error) throw fault(tab.error ?? 'BROWSER_TARGET_BLOCKED');
      const snap = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code: buildSnapshotScript(60, 0) }]).catch(() => null);
      const finalUrl = this.canonicalUrl(wc.getURL());
      const needsLogin = Boolean(extracted.needsLogin || snap?.needsLogin);
      const rawText = String(extracted.text || '').trim();
      const effectiveText = rawText
        || (needsLogin
          ? (tab.detached
            ? '当前页面需要登录或扫码验证，请让用户在独立浏览器窗口完成登录后继续。'
            : '当前页面需要登录或扫码验证，请让用户在右侧浏览器完成登录后继续。')
          : snap?.elements?.length ? `当前页面已打开（${extracted.title || finalUrl}），包含 ${snap.elements.length} 个可交互元素。` : '');
      const capture = captureText(effectiveText), capturedText = capture.bytes.toString('utf8');
      if (!capturedText.trim()) throw fault('BROWSER_EMPTY_PAGE');
      const segments = browserCaptureSegments(capture.bytes);
      return {
        title: Array.from(String(extracted.title)).slice(0, 256).join(''),
        requestedUrl,
        url: finalUrl,
        text: segments[0].text,
        capturedText,
        ...(extracted.capturedFragment ? { capturedFragment: extracted.capturedFragment,
          requestedSectionComplete: !capture.truncated && !extracted.rawTruncated } : {}),
        outline: boundedOutline(extracted.headings),
        segmentCount: segments.length,
        totalCapturedBytes: capture.bytes.length,
        versionHash: browserCaptureVersion(finalUrl, capture.bytes),
        captureTruncated: capture.truncated || extracted.rawTruncated || !!extracted.capturedFragment,
        truncated: capture.truncated || extracted.rawTruncated || segments.length > 1,
        links: boundedLinks(extracted.links, this.syntheticFixture, (url) => this.canonicalUrl(url)),
        httpStatus: tab.httpStatus ?? 200,
        needsLogin,
        elements: Array.isArray(snap?.elements) ? snap.elements : [],
      };
    });
  }
  async interact(input) {
    if (!this.getParent()) throw fault('BROWSER_UNAVAILABLE');
    const action = input.browserAction;
    const scope = this.scope(input.ownerId, input.sessionId);
    let tab = this.selected(scope);
    if (!tab && input.url) tab = this.reserve(scope, false);
    if (!tab) throw fault('BROWSER_URL_REQUIRED');
    const labels = {
      snapshot: '正在查看当前页面结构',
      click: input.text ? `正在点击「${shortLabel(input.text)}」` : `正在点击页面元素${input.ref ? ` (${input.ref})` : ''}`,
      type: input.text ? `正在填写「${shortLabel(input.text)}」` : '正在网页中输入内容',
      press: `正在按下 ${shortLabel(input.key || '按键', 20)}`,
      scroll: '正在滚动页面',
      wait: input.text ? `正在等待「${shortLabel(input.text)}」出现` : '正在等待页面加载',
      upload: `正在上传 ${Array.isArray(input.filePaths) ? input.filePaths.length : 1} 个文件`,
      screenshot: '正在截取网页画面',
    };
    return this.runAgentJob(tab, input, action, labels[action] || '正在操作浏览器', async (signal) => {
      await tab.ready;
      if (tab.closed || !tab.parent || tab.parent.isDestroyed()) throw fault('BROWSER_CLOSED');
      if (input.url && (!tab.url || tab.url === 'about:blank')) {
        await this.navigate(tab, input.url, false, signal);
        await delay(500, null, { signal });
      }
      if (!tab.url || tab.url === 'about:blank') throw fault('BROWSER_URL_REQUIRED');
      const wc = tab.view.webContents;
      if (!wc || wc.isDestroyed()) throw fault('BROWSER_CLOSED');
      const takeSnapshot = async (compact = false) => {
        if (tab.closed || wc.isDestroyed()) throw fault('BROWSER_CLOSED');
        return wc.executeJavaScriptInIsolatedWorld(1001, [{
          code: buildSnapshotScript(compact ? 60 : 75, compact ? 2200 : 4000),
        }]);
      };

      if (action === 'snapshot') {
        const snap = await takeSnapshot(false);
        return { ...snap, actionSummary: `已查看当前页面（${snap.elements.length} 个可交互元素）` };
      }

      if (action === 'click') {
        const target = await wc.executeJavaScriptInIsolatedWorld(1001, [{
          code: buildPrepareClickScript({ ref: input.ref, selector: input.selector, text: input.text, index: input.index }),
        }]);
        if (!target?.found) throw fault('BROWSER_ELEMENT_NOT_FOUND');
        if (target.inBounds && typeof wc.sendInputEvent === 'function') {
          wc.sendInputEvent({ type: 'mouseMove', x: target.x, y: target.y });
          wc.sendInputEvent({ type: 'mouseDown', x: target.x, y: target.y, button: 'left', clickCount: 1 });
          wc.sendInputEvent({ type: 'mouseUp', x: target.x, y: target.y, button: 'left', clickCount: 1 });
        }
        await this.waitForPageSettle(tab, wc, signal, 450);
        const snap = await takeSnapshot(true);
        return {
          ...snap,
          actionSummary: `已点击「${shortLabel(target.label || input.text || input.ref || input.selector || '元素', 60)}」`,
        };
      }

      if (action === 'type') {
        const typed = await wc.executeJavaScriptInIsolatedWorld(1001, [{
          code: buildTypeScript({
            ref: input.ref,
            selector: input.selector,
            text: input.text,
            index: input.index,
            value: input.value,
            clear: input.clear !== false,
          }),
        }]);
        if (!typed?.found) throw fault('BROWSER_ELEMENT_NOT_FOUND');
        if (input.pressEnter === true && typeof wc.sendInputEvent === 'function') {
          await delay(80, null, { signal });
          sendKeyPress(wc, 'Enter');
          await this.waitForPageSettle(tab, wc, signal, 450);
        } else {
          await delay(250, null, { signal });
        }
        const snap = await takeSnapshot(true);
        return {
          ...snap,
          actionSummary: `已在「${shortLabel(typed.label || '输入框', 50)}」输入 ${typed.length} 字${input.pressEnter ? '并按回车' : ''}`,
        };
      }

      if (action === 'press') {
        if (typeof wc.sendInputEvent !== 'function') throw fault('BROWSER_UNAVAILABLE');
        sendKeyPress(wc, input.key);
        await this.waitForPageSettle(tab, wc, signal, 300);
        const snap = await takeSnapshot(true);
        return { ...snap, actionSummary: `已按下 ${input.key}` };
      }

      if (action === 'scroll') {
        const res = await wc.executeJavaScriptInIsolatedWorld(1001, [{
          code: buildScrollScript({
            ref: input.ref,
            selector: input.selector,
            text: input.text,
            direction: input.direction,
            amount: input.amount,
          }),
        }]);
        if (res?.found === false) throw fault('BROWSER_ELEMENT_NOT_FOUND');
        await delay(220, null, { signal });
        const snap = await takeSnapshot(true);
        return { ...snap, actionSummary: `已滚动页面（scrollY=${snap.scrollY}）` };
      }

      if (action === 'wait') {
        const maxWait = Number.isFinite(input.ms)
          ? Math.max(100, Math.min(10_000, Math.round(input.ms)))
          : (input.text || input.selector ? 6_000 : 1_500);
        let matched = true;
        if (input.text || input.selector) {
          matched = false;
          const deadline = Date.now() + maxWait;
          while (Date.now() <= deadline) {
            if (signal.aborted) throw fault('BROWSER_CANCELLED');
            const probe = await wc.executeJavaScriptInIsolatedWorld(1001, [{
              code: buildWaitCheckScript({ text: input.text, selector: input.selector }),
            }]).catch(() => ({ matched: false }));
            if (probe?.matched) { matched = true; break; }
            await delay(250, null, { signal });
          }
        } else {
          await delay(maxWait, null, { signal });
        }
        const snap = await takeSnapshot(true);
        return {
          ...snap,
          matched,
          actionSummary: input.text || input.selector
            ? (matched ? `已等到目标出现` : `等待超时，目标尚未出现`)
            : `已等待 ${maxWait}ms`,
        };
      }

      if (action === 'upload') {
        const rawFiles = Array.isArray(input.filePaths) ? input.filePaths : [];
        if (!rawFiles.length || rawFiles.length > 10) throw fault('INVALID_COMMAND');
        const resolvedFiles = [];
        for (const item of rawFiles) {
          if (typeof item !== 'string' || !item.trim() || !isAbsolute(item)) throw fault('INVALID_COMMAND');
          const full = resolvePath(item);
          const info = await stat(full).catch(() => null);
          if (!info?.isFile()) throw fault('BROWSER_UPLOAD_FILE_NOT_FOUND');
          resolvedFiles.push(full);
        }
        const marker = `weft-upload-${randomUUID()}`;
        const marked = await wc.executeJavaScriptInIsolatedWorld(1001, [{
          code: buildMarkFileInputScript({
            ref: input.ref,
            selector: input.selector,
            text: input.text,
            index: input.index,
            marker,
          }),
        }]);
        if (!marked?.found) throw fault('BROWSER_ELEMENT_NOT_FOUND');
        if (!wc.debugger) throw fault('BROWSER_UNAVAILABLE');
        const wasAttached = wc.debugger.isAttached();
        try {
          if (!wasAttached) wc.debugger.attach('1.3');
          const doc = await wc.debugger.sendCommand('DOM.getDocument', { depth: -1, pierce: true });
          const queried = await wc.debugger.sendCommand('DOM.querySelector', {
            nodeId: doc.root.nodeId,
            selector: `[data-weft-upload-target="${marker}"]`,
          });
          if (!queried?.nodeId) throw fault('BROWSER_ELEMENT_NOT_FOUND');
          await wc.debugger.sendCommand('DOM.setFileInputFiles', {
            nodeId: queried.nodeId,
            files: resolvedFiles,
          });
        } finally {
          if (!wasAttached && wc.debugger.isAttached()) {
            try { wc.debugger.detach(); } catch {}
          }
        }
        await wc.executeJavaScriptInIsolatedWorld(1001, [{
          code: buildDispatchFileChangeScript(marker),
        }]).catch(() => {});
        await delay(500, null, { signal });
        const snap = await takeSnapshot(true);
        return {
          ...snap,
          uploadedFiles: resolvedFiles,
          actionSummary: `已向「${shortLabel(marked.label || '文件上传框', 40)}」上传 ${resolvedFiles.length} 个文件`,
        };
      }

      if (action === 'screenshot') {
        const image = await wc.capturePage();
        const size = image.getSize();
        const pngBuffer = image.toPNG();
        const snap = await takeSnapshot(true);
        return {
          ...snap,
          pngBuffer,
          imageWidth: size.width,
          imageHeight: size.height,
          actionSummary: `已截取当前网页画面（${size.width}×${size.height}）`,
        };
      }

      throw fault('INVALID_COMMAND');
    });
  }
  cancelTask(ownerId, taskId) {
    this.fallbackReader.cancelTask(ownerId, taskId);
    for (const job of this.jobs) if (job.ownerId === ownerId && job.taskId === taskId) job.abort();
  }
  status() { return this.closed ? { available: false } : this.fallbackReader.status(); }
  async remove(tab, wait = true) {
    if (tab.closed) return;
    tab.closed = true; tab.registered = false; tab.reconnecting = false; tab.loopbackPort = null;
    this.clearRecoveryTimer(tab);
    this.tabs.delete(tab.id);
    if (wait) await tab.ready.catch(() => {});
    if (tab.popout) {
      const popout = tab.popout;
      tab.popout = null;
      tab.detached = false;
      if (popout.showTimer) { clearTimeout(popout.showTimer); popout.showTimer = null; }
      const win = popout.win;
      for (const ev of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
        win.removeListener?.(ev, popout.onResize);
      }
      win.removeListener?.('close', popout.onClose);
      this.nativeTheme?.removeListener?.('updated', popout.onTheme);
      if (tab.view && !win.isDestroyed()) {
        try { win.contentView.removeChildView(tab.view); } catch {}
      }
      if (!win.isDestroyed()) win.destroy?.();
    }
    if (tab.view) {
      if (!tab.parent.isDestroyed()) {
        try { tab.parent.contentView.removeChildView(tab.view); } catch {}
      }
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false });
    }
    if (tab.parent && !tab.parent.isDestroyed?.()) {
      if (tab.onParentClosed) tab.parent.removeListener('closed', tab.onParentClosed);
      if (tab.onResize) {
        tab.parent.removeListener('resize', tab.onResize);
        if (tab.parent.webContents && !tab.parent.webContents.isDestroyed?.()) {
          tab.parent.webContents.removeListener('zoom-changed', tab.onResize);
        }
      }
    }
    if (tab.ownerSession) {
      tab.ownerSession = null;
      await this.releaseOwnerSession(tab.ownerId);
    }
    this.changed(tab);
  }
  async releaseSession(ownerId, sessionId) {
    if (![...this.tabs.values()].some(tab => tab.ownerId === ownerId)) return;
    const scope = { ownerId, conversationId: this.resolveScope(ownerId, sessionId, true) };
    await Promise.all([...this.tabs.values()].filter(tab => sameScope(tab, scope)).map(tab => this.remove(tab)));
  }
  async releaseAll() { await Promise.all([...this.tabs.values()].map(tab => this.remove(tab))); }
  async close() {
    this.closed = true;
    for (const job of this.jobs) job.abort();
    await this.releaseAll();
    for (const [ownerId, entry] of [...this.ownerSessions.entries()]) {
      this.ownerSessions.delete(ownerId);
      await entry.session?.closeAllConnections?.().catch(() => {});
      entry.session?.flushStorageData?.();
      await entry.proxy?.close?.().catch(() => {});
    }
    await this.fallbackReader.close();
  }
}
