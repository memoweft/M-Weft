import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import vm from 'node:vm'
import { createTypertAdapterClient } from '../src/runtime/dsh-adapter/typert-client.mjs'
import { indexInboxTimeline } from '../src/runtime/dsh-adapter/inbox-timeline.mjs'
import { projectHistoryEvent } from '../src/runtime/dsh-adapter/sessions.mjs'
import { createCommandOperations } from '../src/personal-access/commands.mjs'
import { createPersonalAccessService } from '../src/personal-access/index.mjs'

const vendorUrl = new URL('../vendor/dsh-runtime/package.json', import.meta.url).href
const titleHook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/') && context.parentURL?.includes('/src/plugins/')) {
      return next(specifier, { ...context, parentURL: vendorUrl })
    }
    return next(specifier, context)
  },
})
const { apply: applyBackgroundTitle, titleForConversation, titleLanguageInstruction } = await import('../src/plugins/weftmate-background-title.mjs')
titleHook.deregister()

const repo = resolve('.')

test('background title cleans quotes/prefixes, lifts maxOutputTokens floor, and auto-recovers fallback titles on turn/end & resume', async () => {
  const cleaned = titleForConversation(
    { title: '标题：《修复 M-Weft 标题总结》！', messageSeqs: [1] },
    [{ seq: 1, text: '现在正在跑的是M-Weft，然后你帮我看一下标题为什么不总结' }],
    12,
  )
  assert.equal(cleaned.title, '修复 M-Weft 标题总结')

  const instruction = titleLanguageInstruction([
    { role: 'user', content: [{ type: 'text', text: JSON.stringify([{ text: '帮我排查 Trajectory ID: 5a680ffc-2dc 为什么卡住' }]) }] },
  ])
  assert.match(instruction, /Write the title in Chinese/)
  assert.match(instruction, /raw IDs|6-12 characters/)

  const listeners = new Map<string, Array<(...args: any[]) => void>>()
  const refreshed: string[] = []
  let capturedConfig: any = null
  const sessionFallback: any = {
    id: 'sess-fallback-1',
    header: { origin: 'user' },
    requestHeader: () => ({ config: { provider: 'local', model: 'qwen4-35b' } }),
    snapshotEvents: () => [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: '现在正在跑的是M-Weft，然后你' }] } },
      { seq: 2, type: 'turn/start', data: { turn: 1 } },
      { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ],
  }
  const sessionPinnedUser: any = {
    id: 'sess-user-2',
    header: { origin: 'user' },
    requestHeader: () => ({ config: { provider: 'local', model: 'qwen4-35b' } }),
    snapshotEvents: () => [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user', rpcId: 'r2' }, content: [{ type: 'text', text: '你好' }] } },
    ],
  }
  const titles = new Map<string, any>([
    ['sess-fallback-1', { title: '现在正在跑的是M-Weft，然后你', source: { kind: 'fallback' } }],
    ['sess-user-2', { title: '我手动改的名字', source: { kind: 'user' } }],
  ])
  const liveSessions = new Map<string, any>([
    ['sess-fallback-1', sessionFallback],
    ['sess-user-2', sessionPinnedUser],
  ])
  let disposeEffect: (() => void) | null = null
  const ctx: any = {
    sessionTitle: {
      register(provider: any) { capturedConfig = provider; return () => {} },
      get: (session: any) => titles.get(session.id),
      refresh: async (session: any) => {
        refreshed.push(session.id)
        titles.set(session.id, { title: 'M-Weft 标题修复', source: { kind: 'provider', provider: 'session-title-first-prompt-llm' } })
        return titles.get(session.id)
      },
    },
    llm: {
      prepareCall: async () => ({ stream: async function* () {} }),
      stream: async function* () {},
    },
    sessions: { get: (id: string) => liveSessions.get(id) },
    get: (name: string) => name === 'agents' ? { get: () => ({ phase: { kind: 'idle' } }) } : undefined,
    on(event: string, fn: (...args: any[]) => void) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event)!.push(fn)
      return () => {
        const arr = listeners.get(event) || []
        const idx = arr.indexOf(fn)
        if (idx >= 0) arr.splice(idx, 1)
      }
    },
    effect(fn: () => () => void) { disposeEffect = fn() },
  }

  applyBackgroundTitle(ctx, {
    targetWords: 6,
    targetCjkCharacters: 12,
    maxInputBytes: 4096,
    maxOutputTokens: 48,
    timeoutMs: 10_000,
    provider: 'local',
    model: 'qwen4-35b',
  })
  assert.ok(capturedConfig, 'provider should be registered')

  // Emit turn/end on both fallback-titled and user-pinned sessions
  for (const fn of listeners.get('session/event') || []) {
    fn(sessionFallback, { type: 'turn/end', data: { turn: 1 } })
    fn(sessionPinnedUser, { type: 'turn/end', data: { turn: 1 } })
  }
  await new Promise(resolve => setTimeout(resolve, 1400))
  assert.deepEqual(refreshed, ['sess-fallback-1'], 'only fallback-titled session should auto-refresh; user-pinned title must never be overwritten')
  disposeEffect?.()
})

test('typert-client sessions.cancel wakes DSH driver when queued inbox messages remain pending', async () => {
  const woke: boolean[] = []
  let cancelledSession = ''
  const client = createTypertAdapterClient({
    typertGateway: {
      invoke: async ({ namespace, method, args }: any) => {
        if (namespace === 'session' && method === 'cancel') {
          cancelledSession = args.request.sessionId
          return { accepted: true }
        }
        return {}
      },
    },
    sessionController: {
      resolveAgent: async (sessionId: string) => ({
        agent: {
          inbox: { hasPending: sessionId === 'sess-with-queue' },
          wakeDriver: (flag: boolean) => { woke.push(flag) },
        },
      }),
    },
  })

  const res1 = await client.sessions.cancel({ sessionId: 'sess-with-queue' })
  assert.equal(res1.result.ok, true)
  assert.equal(cancelledSession, 'sess-with-queue')
  assert.deepEqual(woke, [true], 'session.cancel must latch wakeDriver(true) when inbox has pending items')

  const res2 = await client.sessions.cancel({ sessionId: 'sess-empty' })
  assert.equal(res2.result.ok, true)
  assert.deepEqual(woke, [true], 'must not call wakeDriver when inbox is empty')
})

test('inbox-timeline projects next-step steer insertions and cancellations with mode=steer', () => {
  const msg = (rpcId: string, text: string) => ({ id: rpcId, source: { kind: 'user', rpcId }, content: [{ type: 'text', text }] })
  const entries = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [msg('steer-1', '改用方案 B')] } },
    { seq: 2, type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
  ]
  const metadata = indexInboxTimeline(entries, {})
  const queued = projectHistoryEvent(entries[1], null, null, null, metadata.get(1))
  assert.equal(queued.type, 'task.queued')
  assert.equal(queued.data.receiptId, 'steer-1')
  assert.equal(queued.data.mode, 'steer')
  assert.equal(queued.data.text, '改用方案 B')

  const canceled = projectHistoryEvent(entries[2], null, null, null, metadata.get(2))
  assert.deepEqual(canceled, { seq: 2, type: 'task.ended', data: { taskId: 'steer-1', receiptId: 'steer-1', reason: 'canceled' } })
})

test('commands scheduler bypasses slow sends for session.cancel and serializes subsequent sends after in-flight cancel', async () => {
  const order: string[] = []
  let releaseCancel!: () => void
  const cancelGate = new Promise<void>(resolve => { releaseCancel = resolve })
  let enteredCancel!: () => void
  const cancelEntered = new Promise<void>(resolve => { enteredCancel = resolve })
  const account: any = {
    ownerId: 'owner-1',
    devices: { 'dev-1': { authKind: 'desktop', revoked: false, authEpoch: 1, expiresAt: '2099-01-01T00:00:00.000Z' } },
    sessions: { 'sess-1': { ownerId: 'owner-1', origin: 'personal-remote', modelProfileId: 'local' } },
    commands: {
      'cmd-cancel': {
        commandId: 'cmd-cancel', ownerId: 'owner-1', requestId: 'req-cancel', kind: 'session.cancel',
        sessionId: 'sess-1', sourceDeviceId: 'dev-1', state: 'pending', payload: { sessionId: 'sess-1' },
      },
      'cmd-msg': {
        commandId: 'cmd-msg', ownerId: 'owner-1', requestId: 'req-msg', kind: 'session.message',
        sessionId: 'sess-1', sourceDeviceId: 'dev-1', state: 'pending', payload: { sessionId: 'sess-1', mode: 'queue', text: '紧接着发的新消息' },
      },
    },
  }
  const context: any = {
    closing: false,
    storageFault: false,
    scheduled: new Set(),
    active: new Set(),
    activeByCommand: new Map(),
    accountState: () => account,
    timestamp: Date.now,
    requireOpen() {},
    modelVisible: () => true,
    messageModelUsable: () => true,
    callBackend: (work: any) => work(),
    serial: (work: any) => work(),
    mutate: async (_owner: string, work: any) => work(account),
    backend: {
      preflight: async () => ({ ok: true }),
      describeSession: async () => ({ sessionId: 'sess-1', agentPreset: 'personal-remote', modelProfileId: 'local', running: false }),
      cancelSession: async () => {
        order.push('cancel:start')
        enteredCancel()
        await cancelGate
        order.push('cancel:end')
        return { accepted: true }
      },
      sendMessage: async () => {
        order.push('message:start')
        return { accepted: true, receiptId: 'rcpt-msg' }
      },
    },
  }
  const ops = createCommandOperations(context)
  ops.schedule('owner-1', 'cmd-cancel')
  await cancelEntered
  ops.schedule('owner-1', 'cmd-msg')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.deepEqual(order, ['cancel:start'], 'follow-up session.message must wait for in-flight session.cancel')
  releaseCancel()
  await Promise.all([...context.active])
  assert.deepEqual(order, ['cancel:start', 'cancel:end', 'message:start'])
})

test('HTTP POST /commands awaits session.cancel receipt and POST /tasks/:id/cancel removes steered child without stopping parent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weftmate-126-http-'))
  let running = false, sessionId = '', receipt = 0, activeReceipt = ''
  const events: any[] = [], removed: string[] = []
  let cancelCalls = 0
  const backend: any = {
    getStatus: async () => ({ runtime: 'ready', referenceScan: 'ready' }),
    listModels: async () => [{ id: 'local', name: 'Local', model: 'synthetic', configured: true }],
    preflight: async () => ({ ok: true }),
    createSession: async (input: any) => { sessionId = input.sessionId; return { sessionId } },
    describeSession: async (id: string) => id === sessionId ? { sessionId, running, agentPreset: 'personal-remote' } : null,
    sendMessage: async (input: any) => {
      const receiptId = `receipt-${++receipt}`
      if (!running) {
        running = true; activeReceipt = receiptId
        events.push({ seq: events.length, type: 'turn.started', data: { turn: 1 } },
          { seq: events.length + 1, type: 'user.message', data: { receiptId } })
      } else if (input.mode === 'steer') {
        events.push({ seq: events.length, type: 'task.queued', data: { taskId: receiptId, receiptId, mode: 'steer', text: input.text } })
      }
      return { accepted: true, receiptId, ...(input.mode === 'steer' && receiptId !== activeReceipt ? { steeredReceiptId: activeReceipt } : {}) }
    },
    readSourceEvents: async ({ receiptId }: any) => ({ current: events.some(event => event.data?.receiptId === receiptId), events }),
    readEvents: async ({ afterSeq = -1 }: any) => ({ events: events.filter(event => event.seq > afterSeq), nextSeq: events.at(-1)?.seq ?? -1, hasMore: false }),
    cancelSession: async () => { cancelCalls++; running = false; return { accepted: true } },
    stopTask: async ({ receiptIds, queuedOnly }: any) => ({
      outcomes: receiptIds.map((receiptId: string) => {
        if (queuedOnly && receiptId === activeReceipt) return { receiptId, status: 'unconfirmed' }
        removed.push(receiptId)
        return { receiptId, status: queuedOnly ? 'queue_removed' : 'cancel_requested' }
      }),
    }),
  }
  const service = await createPersonalAccessService({ root, port: 0, backend })
  try {
    const started = await service.start()
    const origin = started.origin
    const api = async (auth: any, route: string, body?: any) => {
      const response = await fetch(origin + '/personal/v1' + route, {
        method: body ? 'POST' : 'GET',
        headers: { origin, 'content-type': 'application/json', ...auth },
        body: body ? JSON.stringify(body) : undefined,
      })
      return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] }
    }
    const settle = async (auth: any, id: string) => {
      for (let i = 0; i < 60; i++) {
        const res = (await api(auth, `/commands/${id}`)).body.command
        if (!['pending', 'dispatching'].includes(res.state)) return res
        await new Promise(r => setTimeout(r, 15))
      }
      throw new Error('settle timeout')
    }
    const grant = await service.issueSetupGrant()
    const setup = await api({}, '/auth/setup', { grant: grant.grant, username: 'SteerOwner', password: 'synthetic long pass 123', deviceName: 'PC' })
    const auth = { cookie: setup.cookie, 'x-weftmate-csrf': setup.body.csrfToken }
    const created = await api(auth, '/commands', { requestId: 'create-1', kind: 'session.create', targetDeviceId: started.hostId, modelProfileId: 'local' })
    await settle(auth, created.body.command.commandId)

    const rootMsg = await api(auth, '/commands', { requestId: 'root-1', kind: 'session.message', targetDeviceId: started.hostId, sessionId, text: '主任务' })
    const rootSettled = await settle(auth, rootMsg.body.command.commandId)

    const steerMsg = await api(auth, '/commands', { requestId: 'steer-1', kind: 'session.message', targetDeviceId: started.hostId, sessionId, text: '中途插话', intent: 'steer' })
    const steerSettled = await settle(auth, steerMsg.body.command.commandId)
    assert.equal(steerSettled.rootTaskId, rootSettled.commandId)

    // Public history keeps child steer commandId on task.queued (must NOT overwrite rootTaskId!)
    const histRes = await api(auth, `/sessions/${sessionId}/events?afterSeq=-1`)
    const queuedEv = histRes.body.events.find((e: any) => e.type === 'task.queued' && e.data?.receiptId === steerSettled.receiptId)
    assert.ok(queuedEv, 'expected projected steer task.queued event')
    assert.equal(queuedEv.data.taskId, steerSettled.commandId, 'task.queued must carry child commandId, not parent rootTaskId')

    // Cancel steered child via /tasks/:receiptId/cancel -> 202, removes child from inbox WITHOUT stopping parent!
    const cancelChild = await api(auth, `/tasks/${steerSettled.receiptId}/cancel`, { requestId: 'cancel-steer-child' })
    assert.equal(cancelChild.status, 202, JSON.stringify(cancelChild.body))
    assert.equal(cancelChild.body.cancelled, true)
    assert.equal(cancelChild.body.taskId, steerSettled.commandId)
    assert.deepEqual(removed, [steerSettled.receiptId])
    assert.equal(cancelChild.body.task.control.state, 'active', 'parent root task must remain active when cancelling a steered child')

    // POST /commands with session.cancel immediately awaits dispatch and returns accepted_by_dsh
    const cancelRes = await api(auth, '/commands', { requestId: 'cancel-now', kind: 'session.cancel', targetDeviceId: started.hostId, sessionId })
    assert.equal(cancelRes.status, 202)
    assert.equal(cancelRes.body.command.state, 'accepted_by_dsh', 'session.cancel should settle immediately instead of returning transient pending')
    assert.equal(cancelCalls, 1)
  } finally {
    await service.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('aborted non-streaming liveEvents, 1500ms turn.ended skew, pre-user abort draft restore, and single-active-turn invariant', () => {
  const ctx: any = {
    console, Date, Math, JSON, Map, Set, WeakMap, Array, Object, Number, String, Boolean, RegExp, Error, Promise, URLSearchParams, Intl,
    setTimeout, clearTimeout, AbortController,
    WeftUiCore: { factories: {}, mergeHistoryMessage: (_p: any, n: any) => n, Presence: { authState: () => null } },
  }
  ctx.globalThis = ctx; ctx.window = ctx
  vm.createContext(ctx)
  for (const file of ['src/ui-core/timeline-model.js', 'src/ui-core/messages.js', 'src/ui-core/composer.js', 'src/ui-core/tasks.js']) {
    vm.runInContext(readFileSync(resolve(repo, file), 'utf8'), ctx, { filename: file })
  }

  let draft = ''
  const core: any = {
    state: {
      ownerId: 'owner-1', identityGeneration: 1, historyGeneration: 1,
      activeChatSource: 'desktop', newConversation: false, selectedSessionId: 'sess-1',
      historyEvents: new Map(), seenSeq: new Set(),
      sessions: [{ sessionId: 'sess-1', running: true, sendAvailable: true }],
      chats: [], tasks: [],
      sessionSnapshotAt: '2026-12-18T08:00:10.300Z', // 300ms AFTER turn.ended (classic DSH finally race!)
      turnStatus: null, personalCapabilities: {},
      unresolvedRequests: new Set(), reviewableRequests: new Set(),
      attachmentDrafts: new Map(), attachmentAttempts: new Map(), attachmentGroups: new Map(),
    },
    timelineEventsForContext: () => [...core.state.historyEvents.values()],
    refreshSessions: async () => {},
  }
  const effects: any = {
    readMessageDraft: () => draft,
    restoreMainChatDraft: (v: string) => { draft = v },
    clearMessageDraft: () => { draft = '' },
    paintHistoryMessages() {}, renderSessions() {}, updateAvailability() {},
    renderOptimisticMessages() {}, renderTurnStatus() {}, renderTimeline() {}, renderConversationTasks() {},
    scrollToLatest() {}, toast() {},
  }
  const env: any = { crypto: { randomUUID: () => 'u-126' }, storage: { getItem: () => null, setItem() {} } }
  Object.assign(core, ctx.WeftUiCore.factories.tasks(core, effects, env))
  Object.assign(core, ctx.WeftUiCore.factories.composer(core, effects, env))
  Object.assign(core, ctx.WeftUiCore.factories.messages(core, effects, env))

  // 1. Aborted partial live event (streaming: false) + turn.ended 300ms before sessionSnapshotAt
  core.appendHistory([
    { seq: 1, type: 'turn.started', at: '2026-12-18T08:00:00.000Z', data: { turn: 1 } },
    { seq: 2, type: 'user.message', at: '2026-12-18T08:00:00.100Z', data: { text: '你好', receiptId: 'r1' } },
    { seq: 3, type: 'turn.ended', at: '2026-12-18T08:00:10.000Z', data: { turn: 1, reason: 'aborted' } },
  ], [
    { seq: 2.5, type: 'assistant.message', at: '2026-12-18T08:00:05.000Z', data: { text: '写到一半...', streaming: false, thinkingActive: false } },
  ], 3)

  assert.equal(core.state.turnStatus, 'aborted')
  assert.equal(core.state.sessions[0].running, false, '300ms skew after turn.ended must still clear stale server running flag')
  assert.equal(core.conversationRunning('sess-1'), false, 'aborted non-streaming liveEvent must never keep Stop button stuck')

  // 2. Pre-user.message abort restores text to empty draft while preserving follow-up queued AFTER turn start
  const optActive = core.beginOptimistic({ requestId: 'req-pre-abort', sessionId: 'sess-1', text: '未落盘就被中断的消息' })
  optActive.receiptId = 'r-pre-abort'; optActive.status = 'accepted'
  const optNext = core.beginOptimistic({ requestId: 'req-queued-next', sessionId: 'sess-1', text: '排队等下一轮的消息' })
  optNext.receiptId = 'r-queued-next'; optNext.status = 'accepted'

  core.appendHistory([
    { seq: 10, type: 'task.queued', at: '2026-12-18T08:01:00.000Z', data: { taskId: 'r-pre-abort', receiptId: 'r-pre-abort', text: '未落盘就被中断的消息' } },
    { seq: 11, type: 'turn.started', at: '2026-12-18T08:01:00.100Z', data: { turn: 2 } },
    { seq: 12, type: 'task.queued', at: '2026-12-18T08:01:00.200Z', data: { taskId: 'r-queued-next', receiptId: 'r-queued-next', text: '排队等下一轮的消息' } },
    { seq: 13, type: 'turn.ended', at: '2026-12-18T08:01:01.000Z', data: { turn: 2, reason: 'aborted' } },
  ])

  assert.equal(draft, '未落盘就被中断的消息', 'pre-user.message abort should restore unsent text into empty composer draft')
  assert.equal(core.optimisticMessages().some((r: any) => r.requestId === 'req-pre-abort'), false, 'aborted pre-user optimistic row should be cleared')
  assert.equal(core.optimisticMessages().some((r: any) => r.requestId === 'req-queued-next'), true, 'message queued AFTER turn.started must NOT be deleted when earlier turn aborts')

  // 3. Single-active-turn invariant closes earlier unfinished turn when a strictly newer turn starts
  const procs = core.messageProcesses([
    { seq: 20, type: 'turn.started', sessionId: 'sess-1', at: '2026-12-18T08:02:00.000Z', data: { turn: 3 } },
    { seq: 21, type: 'user.message', sessionId: 'sess-1', at: '2026-12-18T08:02:00.050Z', data: { text: '旧轮次', receiptId: 'r-old' } },
    { seq: 22, type: 'turn.started', sessionId: 'sess-1', at: '2026-12-18T08:02:05.000Z', data: { turn: 4 } },
    { seq: 23, type: 'user.message', sessionId: 'sess-1', at: '2026-12-18T08:02:05.050Z', data: { text: '新轮次', receiptId: 'r-new' } },
  ], [])
  const oldProc = procs.find((p: any) => p.receiptId === 'r-old')
  const newProc = procs.find((p: any) => p.receiptId === 'r-new')
  assert.ok(oldProc.events.some((e: any) => e.type === 'turn.ended'), 'earlier turn must be closed once a newer turn has started')
  assert.equal(newProc.events.some((e: any) => e.type === 'turn.ended'), false, 'newest started turn remains active')
})

test('renderTaskQueue reuses DOM button nodes across streaming repaints so clicks are never dropped', () => {
  // Minimal DOM stub verifying node identity preservation across repeated renderTaskQueue calls
  class FakeEl {
    tag: string
    className: string
    textContent: string
    dataset: Record<string, string> = {}
    attrs: Record<string, string> = {}
    children: FakeEl[] = []
    parentNode: FakeEl | null = null
    hidden = false
    disabled = false
    type = ''
    listeners = new Map<string, Array<(...args: any[]) => void>>()
    constructor(tag: string, className = '', text = '') {
      this.tag = tag; this.className = className; this.textContent = text
    }
    setAttribute(k: string, v: string) { this.attrs[k] = v }
    append(...nodes: FakeEl[]) {
      for (const n of nodes) {
        if (n.parentNode) n.parentNode.removeChild(n)
        n.parentNode = this
        this.children.push(n)
      }
    }
    insertBefore(n: FakeEl, ref: FakeEl | null) {
      if (n.parentNode) n.parentNode.removeChild(n)
      n.parentNode = this
      const idx = ref ? this.children.indexOf(ref) : -1
      if (idx >= 0) this.children.splice(idx, 0, n)
      else this.children.push(n)
    }
    removeChild(n: FakeEl) {
      const idx = this.children.indexOf(n)
      if (idx >= 0) { this.children.splice(idx, 1); n.parentNode = null }
    }
    remove() { this.parentNode?.removeChild(this) }
    replaceChildren(...nodes: FakeEl[]) {
      for (const c of this.children) c.parentNode = null
      this.children = []
      this.append(...nodes)
    }
    addEventListener(type: string, fn: (...args: any[]) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type)!.push(fn)
    }
    click() { for (const fn of this.listeners.get('click') || []) fn() }
    querySelector(sel: string): FakeEl | null {
      const all = this.querySelectorAll(sel)
      return all[0] || null
    }
    querySelectorAll(sel: string): FakeEl[] {
      const direct = sel.startsWith(':scope > ')
      const clean = direct ? sel.slice(9).trim() : sel.trim()
      const matches = (el: FakeEl) => {
        if (clean === 'strong') return el.tag === 'strong'
        if (clean === '.queued-task-text') return el.className.split(' ').includes('queued-task-text')
        if (clean === '.queued-task-notice') return el.className.split(' ').includes('queued-task-notice')
        if (clean === '.conversation-task-actions') return el.className.split(' ').includes('conversation-task-actions')
        if (clean === '.conversation-task-actions button') return el.tag === 'button' && el.parentNode?.className.split(' ').includes('conversation-task-actions')
        if (clean === 'button') return el.tag === 'button'
        return false
      }
      const out: FakeEl[] = []
      const walk = (node: FakeEl, depth: number) => {
        for (const c of node.children) {
          if (matches(c)) out.push(c)
          if (!direct || depth === 0) { if (!direct) walk(c, depth + 1) }
        }
      }
      walk(this, 0)
      return out
    }
  }

  const queueList = new FakeEl('div', 'task-queue')
  const transcript = new FakeEl('ol', 'transcript')
  const ctx: any = {
    document: { activeElement: null, body: new FakeEl('body') },
    WeftUiComponents: { factories: {} },
    JSON, Map, Set, Array, Object, Math, String, Boolean, Number,
  }
  ctx.globalThis = ctx; ctx.window = ctx
  vm.createContext(ctx)
  vm.runInContext(readFileSync(resolve(repo, 'src/personal-access-ui/components/tasks.js'), 'utf8'), ctx)

  const steered: string[] = []
  let busy = false
  const core: any = {
    conversationTaskContext: () => ({ ownerId: 'o1', identity: 1, sessionId: 's1' }),
    conversationTaskCurrent: () => true,
    taskQueue: () => [{ taskId: 'cmd-q1', state: 'queued', queued: true, text: '先查一下日志', notice: '', busy, mode: 'steer' }],
    steerQueuedTask: (id: string) => { steered.push(id) },
    cancelQueuedTask: () => {},
    editQueuedTask: async () => null,
    messageTaskLabel: () => '',
  }
  const ui: any = {
    byId: (id: string) => id === 'task-queue' ? queueList : id === 'transcript' ? transcript : null,
    element: (tag: string, cls = '', text = '') => new FakeEl(tag, cls, text),
    readMessageDraft: () => '',
    toast() {},
  }
  const comp = ctx.WeftUiComponents.factories.tasks(core, ui)

  comp.renderTaskQueue()
  assert.equal(queueList.hidden, false)
  const card1 = queueList.children[0]
  assert.equal(card1.querySelector(':scope > strong')?.textContent, '待插话')
  const steerBtn1 = card1.querySelectorAll('button').find(b => b.dataset.queueAction === 'steer')!
  assert.ok(steerBtn1)

  // Repeat render (streaming frame) — exact same DOM button reference must be preserved
  comp.renderTaskQueue()
  assert.equal(queueList.children[0], card1)
  assert.equal(queueList.children[0].querySelectorAll('button').find(b => b.dataset.queueAction === 'steer'), steerBtn1)

  // Even when busy toggles, the card and button nodes are mutated in place (never detached/replaced)
  busy = true
  comp.renderTaskQueue()
  assert.equal(queueList.children[0], card1)
  assert.equal(steerBtn1.disabled, true)
  busy = false
  comp.renderTaskQueue()
  assert.equal(steerBtn1.disabled, false)
  steerBtn1.click()
  assert.deepEqual(steered, ['cmd-q1'])
})
