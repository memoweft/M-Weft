import assert from 'node:assert/strict'
import test from 'node:test'
import { nativeTimelineLog, describeTool } from '../src/runtime/dsh-adapter/timeline.mjs'

test('native timeline reads the live immutable log or DSH inspected snapshot without activating a session', async () => {
  const events = Object.freeze([{ seq: 0, type: 'turn/start', data: { turn: 1 } }])
  let live = true, inspections = 0
  const read = nativeTimelineLog({ get(name: string) {
    return name === 'sessions' ? { get: () => live ? { events } : undefined }
      : { inspect: async () => { inspections++; return { events } } }
  } })
  assert.equal(await read('session'), events); assert.equal(inspections, 0)
  live = false
  assert.equal(await read('session'), events); assert.equal(inspections, 1)
})

test('timeline reads official live session events without adding unsupported durable types or reentering publication', async () => {
  const [{ Context }, { default: Sessions, KNOWN_SESSION_EVENT_TYPES }, { createDshSessionAdapter }] = await Promise.all([
    import('../vendor/dsh-runtime/node_modules/@deepseek-ai/cordis/lib/index.js'),
    import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-session/lib/index.js'),
    import('../src/runtime/dsh-adapter/sessions.mjs'),
  ])
  const ctx = new Context()
  try {
    await ctx.plugin(Sessions)
    const seen: number[] = []
    ctx.on('session/event', (_session: any, event: any) => { seen.push(event.seq) })
    const session = ctx.sessions.create('timeline-publication')
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('tool/call', { turn: 1, step: 1, callId: 'save', name: 'write', arguments: '{"fileName":"报告.md"}' })
    session.append('tool/result', { turn: 1, step: 1, message: { role: 'tool', id: 'result-message', source: { kind: 'tool', callId: 'save' },
      content: [{ type: 'tool-result', toolCallId: 'save', content: [{ type: 'text', text: '{"artifactId":"file-native","fileName":"报告.md","size":20}' }] }] } }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const original = session.snapshotEvents()
    const adapter = createDshSessionAdapter({ sessions: { list: async () => ({ result: { ok: true, value: { items: [{ sessionId: session.id }] } } }) }, events: {} }, { readLog: nativeTimelineLog(ctx) })
    const page = await adapter.historyPage(session.id)
    assert.deepEqual(page.events.map((event: any) => event.type), ['turn.started','task.started','step.started','artifact.created','task.ended','turn.ended'])
    assert.equal(page.events[3].data.completedStep.stepId, 'save')
    assert.ok(original.every((event: any) => KNOWN_SESSION_EVENT_TYPES.has(event.type)))
    assert.deepEqual(session.snapshotEvents(), original); assert.deepEqual(seen, [0,1,2,3,4,5])
  } finally { await ctx.fiber.dispose() }
})

test('human tool descriptions use tool names/parameters and retain a bounded generic fallback', () => {
  assert.equal(describeTool('read', { paths: ['a', 'b', 'c'] }), '读取 3 个文件')
  assert.equal(describeTool('pwsh', '{"command":"npm test"}'), '运行命令 npm test')
  assert.equal(describeTool('web_fetch', { url: 'https://example.com/report' }), '打开网页 example.com')
  assert.equal(describeTool('write'), '写入文件')
  assert.equal(describeTool('custom-tool', 'not-json'), '调用扩展服务')
  assert.equal(describeTool('load_tools'), '准备可用工具')
})

test('timeline session index tracks agent/status and turn/end so running flags never stay stale', async () => {
  const listeners = new Map<string, Array<(...args: any[]) => void>>()
  let liveSession: any = undefined
  let liveRunning = true
  const ctx: any = {
    on(name: string, fn: (...args: any[]) => void) {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
    },
    get(name: string) {
      if (name === 'agents') return { get: () => ({ status: liveRunning ? 'running' : 'idle' }) }
      if (name === 'sessions') return { get: () => liveSession }
      return undefined
    },
  }
  const emit = (name: string, ...args: any[]) => { for (const fn of listeners.get(name) ?? []) fn(...args) }
  const read: any = nativeTimelineLog(ctx)
  const listed = await read.listSessions(async () => ({ items: [{ sessionId: 's-live', running: true }] }))
  assert.equal(listed.items[0].running, true)

  emit('agent/status', { agent: { id: 's-live' }, status: 'idle' })
  assert.equal((await read.listSessions(async () => ({ items: [] }))).items[0].running, false)

  emit('agent/status', { agent: { id: 's-live' }, status: 'running' })
  assert.equal((await read.listSessions(async () => ({ items: [] }))).items[0].running, true)

  emit('session/event', { id: 's-live' }, { seq: 4, type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal((await read.listSessions(async () => ({ items: [] }))).items[0].running, false)

  emit('agent/status', { agent: { id: 's-live' }, status: 'running' })
  liveSession = { id: 's-live', header: { agentPreset: 'personal-remote' } }
  liveRunning = false
  const single = await read.sessionSummary('s-live', async () => ({ items: [] }))
  assert.equal(single.running, false)
  liveSession = undefined
  assert.equal((await read.listSessions(async () => ({ items: [] }))).items[0].running, false)
})

test('projectHistoryEvent skips compaction/prune replace records and projects incomplete attempt reasoning', async () => {
  const { projectHistoryEvent } = await import('../src/runtime/dsh-adapter/sessions.mjs')
  const replaced = projectHistoryEvent({
    seq: 809,
    type: 'tool/result',
    surfaceOp: { op: 'replace', startSeq: 462, endSeq: 462 },
    data: { turn: 6, step: 1, message: { content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: '[pruned]' }] }] } },
  }, null, null, null, null, true)
  assert.equal(replaced, null)

  const attempt = projectHistoryEvent({
    seq: 807,
    type: 'assistant/attempt',
    data: {
      turn: 7,
      step: 1,
      outcome: { kind: 'error' },
      stream: [{ type: 'chunk', time: 1000, chunk: { type: 'reasoning-delta', text: 'Pre-timeout thought' } }],
    },
  }, null, null, null, null, true)
  assert.equal(attempt?.type, 'assistant.message')
  assert.equal(attempt?.data?.modelThinking, 'Pre-timeout thought')
  assert.equal(attempt?.data?.attemptIncomplete, true)

  const compStart = projectHistoryEvent({
    seq: 810,
    type: 'compaction/start',
    data: { turn: 3, compactionId: 'cmp-1' },
  })
  assert.equal(compStart?.type, 'step.started')
  assert.equal(compStart?.data?.toolName, 'compaction')
  assert.equal(compStart?.data?.summary, '压缩对话上下文')
  assert.deepEqual(compStart?.data?.detailRef, { seq: 810 })
  assert.equal(compStart?.data?.state, 'running')

  const compFail = projectHistoryEvent({
    seq: 811,
    type: 'compaction/end',
    data: { turn: 3, compactionId: 'cmp-1', error: 'summarization produced no text summary content' },
  })
  assert.equal(compFail?.type, 'step.completed')
  assert.equal(compFail?.data?.state, 'failed')

  const [{ Context }, { default: Sessions }, { createDshSessionAdapter }] = await Promise.all([
    import('../vendor/dsh-runtime/node_modules/@deepseek-ai/cordis/lib/index.js'),
    import('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-session/lib/index.js'),
    import('../src/runtime/dsh-adapter/sessions.mjs'),
  ])
  const ctx = new Context()
  try {
    await ctx.plugin(Sessions)
    const session = ctx.sessions.create('compaction-live-visibility')
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ source: { kind: 'user', rpcId: 'rcpt-prestep' }, content: [{ type: 'text', text: '继续' }] }] })
    session.append('turn/start', { turn: 1 })
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    const startEv = session.append('compaction/start', { turn: 1, compactionId: 'cmp-live' })
    const adapter = createDshSessionAdapter({ sessions: { list: async () => ({ result: { ok: true, value: { items: [{ sessionId: session.id }] } } }) }, events: {} }, { readLog: nativeTimelineLog(ctx) })
    const page = await adapter.historyPage(session.id)
    const compStep = page.events.find((event: any) => event.type === 'step.started' && event.data?.toolName === 'compaction')
    assert.equal(compStep?.data?.receiptId, 'rcpt-prestep')
    const runningDetail = await adapter.historyDetail(session.id, startEv.seq)
    assert.match(runningDetail.output, /正在自动压缩较早的对话上下文/)
    session.append('compaction/summary', { turn: 1, compactionId: 'cmp-live', summary: [{ type: 'text', text: '## Checkpoint\n- Kept progress\n## Native continuation state\n{"goal":"secret"}' }] })
    const endEv = session.append('compaction/end', { turn: 1, compactionId: 'cmp-live' })
    const doneDetail = await adapter.historyDetail(session.id, endEv.seq)
    assert.match(doneDetail.output, /## Checkpoint/)
    assert.doesNotMatch(doneDetail.output, /Native continuation state/)
  } finally { await ctx.fiber.dispose() }
})

test('WeftMateCompaction raises maxTokens floor and retries without tools when summarization yields no text', async () => {
  const [{ readFile }, { resolve }, { pathToFileURL }, { Context }] = await Promise.all([
    import('node:fs/promises'),
    import('node:path'),
    import('node:url'),
    import('../vendor/dsh-runtime/node_modules/@deepseek-ai/cordis/lib/index.js'),
  ])
  const dshUrl = (pkg: string) => pathToFileURL(resolve('vendor/dsh-runtime/node_modules/@deepseek-ai', pkg, 'lib/index.js')).href
  const src = (await readFile(resolve('src/plugins/weftmate-compaction.mjs'), 'utf8'))
    .replaceAll("'@deepseek-ai/dsh-compaction-basic'", JSON.stringify(dshUrl('dsh-compaction-basic')))
    .replaceAll("'@deepseek-ai/dsh-llm'", JSON.stringify(dshUrl('dsh-llm')))
    .replaceAll("'@deepseek-ai/dsh-compaction'", JSON.stringify(dshUrl('dsh-compaction')))
  const { default: WeftMateCompaction } = await import(`data:text/javascript;base64,${Buffer.from(src).toString('base64')}`)
  const calls: any[] = []
  const ctx = new Context()
  try {
    ctx.provide('llm', {
      async *stream(opts: any) {
        calls.push({ maxTokens: opts.maxTokens, hasTools: !!opts.tools?.length })
        if (calls.length === 1) {
          yield { type: 'reasoning-delta', text: 'long internal thinking without text' }
          yield { type: 'finish', finish: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', text: '## Primary Request and Intent\n- Continued cleanly' }
        yield { type: 'finish', finish: { kind: 'stop' } }
      },
    })
    ctx.provide('tokenMeter', { measure: () => ({ totalTokens: 0 }) })
    ctx.provide('sessions', {})
    await ctx.plugin(WeftMateCompaction, { maxTokens: 4096 })
    const engine: any = ctx.get('compaction')
    assert.equal(engine.config.maxTokens, 16384)
    const agent: any = {
      options: { provider: 'mock', model: 'mock' },
      session: {
        id: 's-cmp',
        events: [],
        surface: { replaceGeneration: 0 },
        requestHeader: () => undefined,
        toolHistory: () => [],
      },
    }
    const result = await engine.summarize({ messages: [], tools: [{ name: 'pwsh' }] }, agent)
    assert.deepEqual(calls, [
      { maxTokens: 16384, hasTools: true },
      { maxTokens: 16384, hasTools: false },
    ])
    assert.match(result.summary[0].text, /Continued cleanly/)
  } finally { await ctx.fiber.dispose() }
})
