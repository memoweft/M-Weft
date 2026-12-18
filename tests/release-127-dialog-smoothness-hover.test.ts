import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'

const repo = resolve('.')

test('empty session background polls never mark historyInFlight.initial=true or re-trigger loading skeleton', async () => {
  const ctx: any = {
    console, Date, Math, JSON, Map, Set, WeakMap, Array, Object, Number, String, Boolean, RegExp, Error, Promise, URLSearchParams, Intl,
    setTimeout, clearTimeout, AbortController,
    WeftUiCore: { factories: {}, mergeHistoryMessage: (_p: any, n: any) => n, Presence: { authState: () => null } },
  }
  ctx.globalThis = ctx; ctx.window = ctx
  vm.createContext(ctx)
  vm.runInContext(readFileSync(resolve(repo, 'src/ui-core/messages.js'), 'utf8'), ctx)

  let releasePoll!: (v: any) => void
  let pollCalls = 0
  let finishLoadingCalls = 0
  const core: any = {
    state: {
      ownerId: 'owner-1', identityGeneration: 1, historyGeneration: 1,
      activeChatSource: 'desktop', selectedSessionId: 'empty-session-1',
      online: true, csrfToken: 'tok', afterSeq: -1,
      historyEvents: new Map(), seenSeq: new Set(),
      sessions: [{ sessionId: 'empty-session-1', running: false }], chats: [],
      personalCapabilities: {},
    },
    historyReadAllowed: () => true,
    historyReadResult: (kind: string, extra = {}) => ({ kind, ...extra }),
    accessApi: async () => {
      pollCalls++
      if (pollCalls === 1) return { events: [], nextSeq: -1, hasMore: false }
      return new Promise(resolve => { releasePoll = resolve })
    },
    observeOptimistic() {},
  }
  const effects: any = {
    clearHistoryView() {},
    finishHistoryLoading() { finishLoadingCalls++ },
    renderOlderControl() {},
    renderTurnStatus() {},
    paintHistoryMessages() {},
    renderSessions() {},
    updateAvailability() {},
    historyNotice() {},
  }
  Object.assign(core, ctx.WeftUiCore.factories.messages(core, effects, {}))

  // 1. Initial load (reset=true) marks initial=true while running, then records historyLoadedGeneration
  const first = await core.refreshHistory(true, true)
  assert.equal(first.kind, 'unchanged')
  assert.equal(core.state.historyLoadedGeneration, core.state.historyGeneration)
  const finishBeforeBg = finishLoadingCalls
  assert.ok(finishBeforeBg >= 1)

  // 2. Subsequent background poll (reset=false) on the same empty session MUST have initial=false
  const bgPoll = core.refreshHistory(false, true)
  assert.ok(core.state.historyInFlight, 'background poll should track historyInFlight')
  assert.equal(core.state.historyInFlight.initial, false, 'background poll must never look like an initial conversation load')
  releasePoll({ events: [], nextSeq: -1, hasMore: false })
  await bgPoll
  assert.equal(finishLoadingCalls, finishBeforeBg, 'background poll must not fire finishHistoryLoading reveal')
})

test('sidebar hover card closes when pointer moves to middle chat area and never opens on click or focus restore', async () => {
  const docListeners = new Map<string, Array<(...args: any[]) => void>>()
  const winListeners = new Map<string, Array<(...args: any[]) => void>>()
  let activeElement: any = null

  class El {
    tag: string
    className: string
    textContent: string
    id = ''
    title = ''
    type = ''
    hidden = false
    disabled = false
    inert = false
    dataset: Record<string, string> = {}
    attrs: Record<string, string> = {}
    style: any = { setProperty() {} }
    children: El[] = []
    parentNode: El | null = null
    hovered = false
    focusVisible = false
    scrollHeight = 0
    scrollTop = 0
    clientHeight = 0
    getClientRects() { return [{}] }
    listeners = new Map<string, Array<(...args: any[]) => void>>()
    onclick: any = null
    constructor(tag: string, className = '', text = '') {
      this.tag = tag.toUpperCase(); this.className = className; this.textContent = text
    }
    get firstElementChild() { return this.children[0] || null }
    get parentElement() { return this.parentNode }
    get isConnected(): boolean { return this === body || Boolean(this.parentNode?.isConnected) }
    get classList() {
      const self = this
      return {
        add(...names: string[]) { const s = new Set(self.className.split(/\s+/).filter(Boolean)); names.forEach(n => s.add(n)); self.className = [...s].join(' ') },
        remove(...names: string[]) { const s = new Set(self.className.split(/\s+/).filter(Boolean)); names.forEach(n => s.delete(n)); self.className = [...s].join(' ') },
        contains(n: string) { return self.className.split(/\s+/).includes(n) },
        toggle(n: string, force?: boolean) { const has = this.contains(n); const on = force ?? !has; on ? this.add(n) : this.remove(n); return on },
      }
    }
    setAttribute(k: string, v: string) { this.attrs[k] = v }
    getAttribute(k: string) { return this.attrs[k] ?? null }
    removeAttribute(k: string) { delete this.attrs[k] }
    append(...nodes: El[]) {
      for (const n of nodes) {
        if (!n) continue
        if (n.parentNode) n.parentNode.removeChild(n)
        n.parentNode = this; this.children.push(n)
      }
    }
    prepend(...nodes: El[]) {
      const valid = nodes.filter(Boolean)
      for (let i = valid.length - 1; i >= 0; i--) {
        const n = valid[i]
        if (n.parentNode) n.parentNode.removeChild(n)
        n.parentNode = this
        this.children.unshift(n)
      }
    }
    before(...nodes: El[]) {
      if (!this.parentNode) return
      const idx = this.parentNode.children.indexOf(this)
      for (const n of nodes) {
        if (n.parentNode) n.parentNode.removeChild(n)
        n.parentNode = this.parentNode
        this.parentNode.children.splice(idx, 0, n)
      }
    }
    insertBefore(n: El, ref: El | null) {
      if (n.parentNode) n.parentNode.removeChild(n)
      n.parentNode = this
      const idx = ref ? this.children.indexOf(ref) : -1
      if (idx >= 0) this.children.splice(idx, 0, n)
      else this.children.push(n)
    }
    removeChild(n: El) { const i = this.children.indexOf(n); if (i >= 0) { this.children.splice(i, 1); n.parentNode = null } }
    remove() { this.parentNode?.removeChild(this) }
    replaceChildren(...nodes: El[]) { for (const c of this.children) c.parentNode = null; this.children = []; this.append(...nodes) }
    contains(target: any): boolean {
      let cur = target
      while (cur) { if (cur === this) return true; cur = cur.parentNode }
      return false
    }
    matches(sel: string) {
      if (sel === ':hover') return this.hovered
      if (sel === ':focus-visible') return this.focusVisible
      if (sel === '.session-row') return this.classList.contains('session-row')
      return false
    }
    closest(sel: string): El | null {
      let cur: El | null = this
      while (cur) { if (cur.matches(sel)) return cur; cur = cur.parentNode }
      return null
    }
    addEventListener(type: string, fn: (...args: any[]) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type)!.push(fn)
    }
    dispatch(type: string, event: any = {}) {
      event.target ??= this
      for (const fn of this.listeners.get(type) || []) fn(event)
      if (type === 'click' && typeof this.onclick === 'function') this.onclick(event)
      if (event.bubbles !== false && this.parentNode) this.parentNode.dispatch(type, event)
    }
    focus() {
      activeElement = this
      this.dispatch('focusin', { target: this })
      this.dispatch('focus', { target: this, bubbles: false })
    }
    querySelectorAll(sel: string): El[] {
      const out: El[] = []
      const walk = (n: El) => {
        for (const c of n.children) {
          if ((sel === '.session-row' && c.classList.contains('session-row')) ||
              (sel === '.session-hover-card' && c.classList.contains('session-hover-card')) ||
              (sel === '.session-more' && c.classList.contains('session-more'))) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    querySelector(sel: string) { return this.querySelectorAll(sel)[0] || null }
    get innerHTML() { return `${this.tag}:${this.className}:${this.textContent}:${this.children.map(c => c.innerHTML).join(',')}` }
  }

  const body = new El('body')
  const rail = new El('aside', 'session-rail'); rail.id = 'session-rail'
  const sessionList = new El('ul', 'session-list'); sessionList.id = 'session-list'
  const newBtn = new El('button'); newBtn.id = 'new-session'
  const tempBtn = new El('button'); tempBtn.id = 'new-temporary-session'
  const sessionsStatus = new El('p'); sessionsStatus.id = 'sessions-status'
  rail.append(newBtn, tempBtn, sessionList, sessionsStatus)

  const chatScroll = new El('div', 'chat-scroll'); chatScroll.id = 'chat-scroll'
  const chatIntro = new El('div', 'chat-intro'); chatIntro.id = 'chat-intro'
  const desktopAction = new El('div'); desktopAction.id = 'desktop-action'
  const transcript = new El('ol', 'transcript'); transcript.id = 'transcript'
  const assistantTitleWrap = new El('div')
  const assistantTitle = new El('h2'); assistantTitle.id = 'assistant-title'
  assistantTitleWrap.append(assistantTitle)
  const messageForm = new El('form'); messageForm.id = 'message-form'
  chatScroll.append(chatIntro, desktopAction, transcript)
  body.append(rail, assistantTitleWrap, chatScroll, messageForm)

  const loadOlder = new El('button'); loadOlder.id = 'load-older'
  const conversationPane = new El('div'); conversationPane.id = 'conversation-pane'
  const byIdMap: Record<string, El> = {
    'session-rail': rail, 'session-list': sessionList, 'new-session': newBtn, 'new-temporary-session': tempBtn,
    'sessions-status': sessionsStatus, 'chat-scroll': chatScroll, 'chat-intro': chatIntro, 'load-older': loadOlder,
    'conversation-pane': conversationPane, 'desktop-action': desktopAction, 'transcript': transcript,
    'assistant-title': assistantTitle, 'message-form': messageForm,
  }
  const fireDoc = (type: string, event: any) => { for (const fn of docListeners.get(type) || []) fn(event) }

  const ctx: any = {
    console, Date, Math, JSON, Map, Set, WeakMap, Array, Object, Number, String, Boolean, RegExp, Error, Promise,
    setTimeout, clearTimeout, requestAnimationFrame: () => 0,
    ResizeObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ matches: true }),
    document: {
      body, visibilityState: 'visible',
      get activeElement() { return activeElement },
      querySelector: (sel: string) => sel.includes('session-menu') ? null : body.querySelector(sel),
      querySelectorAll: (sel: string) => body.querySelectorAll(sel),
      addEventListener: (t: string, fn: any) => { if (!docListeners.has(t)) docListeners.set(t, []); docListeners.get(t)!.push(fn) },
      createTextNode: (t: string) => new El('#text', '', t),
    },
    window: {
      addEventListener: (t: string, fn: any) => { if (!winListeners.has(t)) winListeners.set(t, []); winListeners.get(t)!.push(fn) },
    },
    WeftUiComponents: { factories: {} },
    WeftUiCore: {
      sessionStatus: () => ({ kind: 'empty', label: '', rank: 0 }),
      aggregateSessionStatus: () => ({}),
      sortSessions: (list: any[]) => list,
      compareSessionGroups: () => 0,
    },
    WeftIcons: { create: () => new El('svg') },
    WeftPopover: { bindTooltips() {}, position() {}, hide() {} },
    WeftMotion: { changed() {}, cancel() {} },
  }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(readFileSync(resolve(repo, 'src/personal-access-ui/components/sessions.js'), 'utf8'), ctx)

  const sessions = [{ sessionId: 'sess-a', title: '网易云播放蛋堡的歌', updatedAt: new Date().toISOString() }]
  const core: any = {
    sessionIdPattern: /^[a-z0-9-]+$/i,
    state: {
      ownerId: 'o1', identityGeneration: 1, selectedSessionId: 'sess-a', activeChatSource: 'desktop',
      models: [{ id: 'm1' }], sessions, projects: [], sessionGroups: [],
      historyEvents: new Map([[1, { seq: 1, type: 'user.message' }]]),
      chatWindow: { events: new Map() },
      currentView: 'assistant',
    },
    foreground: () => true,
    phoneConversations: () => [],
    phoneBinding: () => null,
    sessionList: () => sessions,
    projectPinned: () => false,
    projectExpanded: () => false,
    sidebarStatus: () => ({}),
    sessionHoverDetails: (s: any) => ({ title: s.title, activity: s.updatedAt, device: '这台电脑' }),
    optimisticMessages: () => [],
    selectSession: async () => {},
  }
  const ui: any = {
    byId: (id: string) => byIdMap[id] || null,
    element: (tag: string, cls = '', text = '') => new El(tag, cls, text),
    toast() {}, closeRail() {},
  }

  const comp = ctx.WeftUiComponents.factories.sessions(core, ui)
  comp.mountSessions()
  comp.renderSessions()

  // 1. paintSelectedSession must NOT unhide #chat-intro when conversation already has messages
  chatIntro.hidden = true
  comp.paintSelectedSession('sess-a')
  assert.equal(chatIntro.hidden, true, 'paintSelectedSession must not flash #chat-intro over existing messages')

  // 2. Hovering a row shows the hover card after 500ms, then pointermove over middle chat area dismisses it immediately
  const row = sessionList.querySelector('.session-row')!
  assert.ok(row)
  row.hovered = true
  row.dispatch('pointerenter', { pointerType: 'mouse', bubbles: false })
  await new Promise(r => setTimeout(r, 560))
  assert.equal(body.querySelectorAll('.session-hover-card').length, 1, 'hover card should appear after 500ms hover')

  row.hovered = false
  fireDoc('pointermove', { pointerType: 'mouse', target: chatScroll })
  assert.equal(body.querySelectorAll('.session-hover-card').length, 0, 'hover card must vanish immediately when pointer moves into middle chat area')

  // 3. Clicking a row and moving away (or background renderSessions restoring focus) must NEVER pop up hover card
  fireDoc('pointerdown', { target: row.firstElementChild })
  row.firstElementChild!.focusVisible = false
  row.firstElementChild!.focus()
  row.firstElementChild!.dispatch('click', { target: row.firstElementChild })
  // Simulate background refresh modifying session row & restoring focus
  sessions[0] = { ...sessions[0], unread: true }
  comp.renderSessions()
  await new Promise(r => setTimeout(r, 560))
  assert.equal(body.querySelectorAll('.session-hover-card').length, 0, 'click + focus restore must never resurrect hover card')
})

test('clearHistoryView defers skeleton for 150ms so fast local switches never flash and reveal arrival fades from opacity 0', async () => {
  const ctx: any = {
    console, Date, Math, JSON, Map, Set, WeakMap, Array, Object, Number, String, Boolean, RegExp, Error, Promise,
    setTimeout, clearTimeout,
    WeftUiComponents: { factories: {} },
    WeftControls: {
      skeleton: ({ tag = 'div' }: any = {}) => {
        const el: any = { tagName: tag.toUpperCase(), className: 'wm-skeleton', classList: { add(c: string) { el.className += ' ' + c } }, removed: false, remove() { el.removed = true } }
        return el
      },
    },
  }
  ctx.globalThis = ctx; ctx.window = ctx
  vm.createContext(ctx)
  vm.runInContext(readFileSync(resolve(repo, 'src/personal-access-ui/components/messages.js'), 'utf8'), ctx)

  const children: any[] = []
  const attrs = new Map<string, string>()
  const transcript: any = {
    children,
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    hasAttribute: (k: string) => attrs.has(k),
    removeAttribute: (k: string) => attrs.delete(k),
    append: (...nodes: any[]) => children.push(...nodes),
    querySelector: () => children.find(c => String(c.className).includes('wm-skeleton')) || null,
  }
  const chatIntro: any = { hidden: false }
  const timelineStatus: any = { dataset: {}, textContent: '', hidden: true }
  const core: any = { state: { selectedSessionId: 's1', sessions: [], ownerId: 'o1' }, optimisticMessages: () => [], timelineEventsForContext: () => [] }
  const ui: any = {
    scopedChat: true,
    byId: (id: string) => id === 'transcript' ? transcript : id === 'chat-intro' ? chatIntro : id === 'timeline-status' ? timelineStatus : null,
    toast() {}, renderTurnStatus() {},
  }
  const messagesUi = ctx.WeftUiComponents.factories.messages(core, ui)

  // Fast load (< 150ms): skeleton is never appended at all
  messagesUi.clearHistoryView(true)
  assert.equal(transcript.getAttribute('aria-busy'), 'true')
  assert.equal(chatIntro.hidden, true)
  assert.equal(children.length, 0, 'must not synchronously flash skeleton on 0ms clear')
  await new Promise(r => setTimeout(r, 40))
  messagesUi.finishHistoryLoading()
  await new Promise(r => setTimeout(r, 150))
  assert.equal(children.length, 0, 'cancelled deferred skeleton must never appear after fast load finishes')
  assert.equal(transcript.hasAttribute('aria-busy'), false)

  // Slow load (>= 150ms): skeleton appears cleanly with chat-history-loading class
  messagesUi.clearHistoryView(true)
  await new Promise(r => setTimeout(r, 190))
  assert.equal(children.length, 1, 'slow load >= 150ms should display loading skeleton')
  assert.match(children[0].className, /chat-history-loading/)
  messagesUi.finishHistoryLoading()
})
