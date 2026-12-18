import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { DshWebRuntime } from '../src/dsh-web-runtime.ts'
import { contextIdentity } from '../src/plugins/weftmate-personal-conversation-context.mjs'
import { formatConversationMarkdown, listOwnedConversations, resolveOwnedSession } from '../src/personal-access/conversation-export.mjs'
import { createPersonalAccessService } from '../src/personal-access/index.mjs'

const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

test('contextIdentity preserves strict turn-1 check while accepting coalesced steer+queued messages on turn >= 2', () => {
  const user1 = { id: 'msg-1', content: [{ type: 'text', text: 'first steer' }], source: { kind: 'user', rpcId: 'rpc-steer-1' } }
  const user2 = { id: 'msg-2', content: [{ type: 'text', text: 'follow-up after cancel' }], source: { kind: 'user', rpcId: 'rpc-queue-2' } }
  const session = { id: 'session-post-cancel', header: { agentPreset: 'personal-remote' } }

  // Turn 1 still enforces single user message for migration integrity
  assert.equal(contextIdentity({ agent: { session }, messages: [user1, user2], turn: 1, step: 1 }), null)

  // Turn 3 after an interrupt/steer picks the latest valid user message instead of crashing with CONVERSATION_CONTEXT_UNAVAILABLE
  const resolved = contextIdentity({ agent: { session }, messages: [user1, user2], turn: 3, step: 1 })
  assert.deepEqual(resolved, {
    sessionId: 'session-post-cancel',
    turn: 3,
    step: 1,
    receiptId: 'rpc-queue-2',
    messageHash: hash('follow-up after cancel'),
  })
})

test('observeOptimistic settles accepted placeholder when turn.ended(error) arrives before user.message', () => {
  const context: any = {
    WeftUiCore: {
      factories: {},
      mergeHistoryMessage: (_prev: any, next: any) => next,
    },
    Date,
    Map,
    Set,
    Array,
    Number,
    String,
    Object,
    JSON,
    Math,
    Promise,
    Intl,
    crypto: { randomUUID: () => 'uuid-1' },
  }
  for (const file of ['composer.js', 'messages.js']) {
    runInNewContext(readFileSync(new URL('../src/ui-core/' + file, import.meta.url), 'utf8'), context)
  }

  let optimisticRenders = 0
  const core: any = {
    state: {
      ownerId: 'owner-1',
      identityGeneration: 1,
      activeChatSource: 'desktop',
      newConversation: false,
      selectedSessionId: 'session-s1',
      historyHasMore: false,
      historyEvents: new Map(),
      seenSeq: new Set(),
      sessions: [{ sessionId: 'session-s1', running: false }],
      chats: [],
      turnStatus: null,
      turnEndReasonKind: null,
      turnEndError: null,
    },
    conversationRunning: () => false,
    taskStopView: () => null,
    refreshHeld: () => {},
  }
  const effects: any = {
    renderOptimisticMessages: () => { optimisticRenders++ },
    renderTimeline: () => {},
    readMessageDraft: () => '',
    clearMessageDraft: () => {},
    paintHistoryMessages: () => {},
    renderSessions: () => {},
    updateAvailability: () => {},
  }
  Object.assign(core, context.WeftUiCore.factories.composer(core, effects, { crypto: context.crypto }))
  Object.assign(core, context.WeftUiCore.factories.messages(core, effects, {}))

  const opt = core.beginOptimistic({
    requestId: 'req-1',
    sessionId: 'session-s1',
    text: '你监听间隔时间太长了',
  })
  opt.receiptId = 'rcpt-eaad12c9'
  opt.status = 'accepted'
  opt.createdAt = Date.parse('2026-12-18T05:13:54.647Z')

  // Simulate exact seq 138 -> 139 -> 142 failure with NO user.message
  core.appendHistory([
    { seq: 138, type: 'task.queued', at: '2026-12-18T05:13:55.423Z', data: { taskId: 'rcpt-eaad12c9', receiptId: 'rcpt-eaad12c9', text: '你监听间隔时间太长了' } },
    { seq: 139, type: 'turn.started', at: '2026-12-18T05:13:55.423Z', data: { turn: 3 } },
    { seq: 142, type: 'turn.ended', at: '2026-12-18T05:13:55.547Z', data: { reason: 'error', errorDetail: 'CONVERSATION_CONTEXT_UNAVAILABLE', turn: 3 } },
  ])

  const currentOpt = core.optimisticMessages().find((row: any) => row.requestId === 'req-1')
  assert.equal(currentOpt.status, 'failed')
  assert.equal(currentOpt.failureCode, 'CONVERSATION_CONTEXT_UNAVAILABLE')
  assert.ok(optimisticRenders > 0)

  const vm = core.turnStatusViewModel(Date.parse('2026-12-18T05:14:52.000Z'))
  assert.equal(vm.isRunning, false, 'must not stay stuck in fake thinking spinner')
  assert.match(vm.message, /CONVERSATION_CONTEXT_UNAVAILABLE/)
})

test('conversation Markdown export, prefix resolution, and cross-session read_conversation enforce account isolation', async () => {
  const sampleEvents = [
    { seq: 1, type: 'user.message', at: '2026-12-18T05:10:00.000Z', data: { text: '帮我查一下今天的日程', originalAttachments: [{ name: 'plan.md' }] } },
    { seq: 2, type: 'step.completed', at: '2026-12-18T05:10:02.000Z', data: { toolName: 'schedule_list', summary: '读取定时任务列表', state: 'completed' } },
    { seq: 3, type: 'assistant.message', at: '2026-12-18T05:10:04.000Z', data: { text: '今天下午 3 点有评审会。', modelThinking: 'check schedule' } },
    { seq: 4, type: 'user.message', at: '2026-12-18T05:11:00.000Z', data: { text: '帮我改成 4 点' } },
    { seq: 5, type: 'assistant.message', at: '2026-12-18T05:11:05.000Z', data: { text: '已改到下午 4 点。' } },
  ]

  const md = formatConversationMarkdown({
    sessionId: 'session-abc12345',
    title: '日程安排',
    projectName: 'WeftMate',
    events: sampleEvents,
    includeSteps: true,
  })
  assert.equal(md.totalMessages, 4)
  assert.match(md.markdown, /# 日程安排/)
  assert.match(md.markdown, /`session-abc12345`/)
  assert.match(md.markdown, /WeftMate/)
  assert.match(md.markdown, /`plan\.md`/)
  assert.match(md.markdown, /读取定时任务列表/)
  assert.match(md.markdown, /已改到下午 4 点/)

  // Tail slicing returns newest messages cleanly
  const tailMd = formatConversationMarkdown({
    sessionId: 'session-abc12345',
    title: '日程安排',
    events: sampleEvents,
    limit: 2,
    tail: true,
    includeSteps: false,
  })
  assert.equal(tailMd.returnedStart, 2)
  assert.equal(tailMd.returnedEnd, 4)
  assert.equal(tailMd.hasEarlier, true)
  assert.equal(tailMd.hasMore, false)
  assert.match(tailMd.markdown, /帮我改成 4 点/)
  assert.doesNotMatch(tailMd.markdown, /帮我查一下今天的日程/)

  // Prefix resolution and account search
  const fakeAccount = {
    projects: { p1: { name: 'WeftMate' } },
    sessions: {
      'session-abc12345-def0': { title: '日程安排', projectId: 'p1', updatedAt: '2026-12-18T05:11:05.000Z' },
      'session-99999999-aaaa': { title: '另一个话题', updatedAt: '2026-12-18T05:00:00.000Z' },
    },
  }
  assert.equal(resolveOwnedSession(fakeAccount, 'abc12345'), 'session-abc12345-def0')
  assert.equal(resolveOwnedSession(fakeAccount, 'session-abc12345'), 'session-abc12345-def0')
  assert.equal(listOwnedConversations(fakeAccount, { query: '日程' })[0].sessionId, 'session-abc12345-def0')

  // Live service HTTP export + readConversationForTool + cross-account isolation
  const root = mkdtempSync(path.join(tmpdir(), 'weftmate-export-'))
  try {
    const eventsBySession: Record<string, any[]> = {}
    const backend: any = {
      getStatus: async () => ({ runtime: 'ready' }),
      listModels: async () => [{ id: 'local', model: 'test', configured: true }],
      preflight: async () => ({ ok: true }),
      createSession: async ({ sessionId }: any) => ({ sessionId }),
      sendMessage: async () => ({ accepted: true }),
      cancelSession: async () => ({ accepted: true }),
      describeSession: async (sessionId: string) => ({ sessionId, title: sessionId === targetId ? '目标对话' : '会话', agentPreset: 'personal-remote', running: false }),
      readEvents: async ({ sessionId, afterSeq = -1 }: any) => {
        const list = (eventsBySession[sessionId] || []).filter((e) => e.seq > afterSeq)
        return { events: list, nextSeq: list.at(-1)?.seq ?? afterSeq, hasMore: false }
      },
    }
    let targetId = ''
    const service = await createPersonalAccessService({ root, port: 0, backend, singleAccount: false })
    const { origin, hostId } = await service.start()
    try {
      const grant = await service.issueSetupGrant()
      const setupRes = await fetch(`${origin}/personal/v1/auth/setup`, {
        method: 'POST', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ grant: grant.grant, username: 'export-owner-a', password: 'synthetic-password-long', deviceName: 'PC-A' }),
      })
      assert.equal(setupRes.status, 201)
      const regA = { body: await setupRes.json() as any, cookie: (setupRes.headers.get('set-cookie') || '').split(';')[0] }

      const regBRes = await fetch(`${origin}/personal/v1/auth/register`, {
        method: 'POST', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'export-owner-b', password: 'synthetic-password-long', deviceName: 'PC-B' }),
      })
      assert.equal(regBRes.status, 201)
      const regB = { body: await regBRes.json() as any, cookie: (regBRes.headers.get('set-cookie') || '').split(';')[0] }

      const createSession = async (auth: { body: any, cookie: string }, requestId: string) => {
        const res = await fetch(`${origin}/personal/v1/commands`, {
          method: 'POST',
          headers: { origin, cookie: auth.cookie, 'x-weftmate-csrf': auth.body.csrfToken, 'content-type': 'application/json' },
          body: JSON.stringify({ requestId, kind: 'session.create', targetDeviceId: hostId, modelProfileId: 'local' }),
        })
        assert.equal(res.status, 202)
        const created: any = await res.json()
        let cmd: any = created.command
        for (let i = 0; i < 60 && cmd.state !== 'accepted_by_dsh'; i++) {
          await new Promise((r) => setTimeout(r, 15))
          const poll: any = await fetch(`${origin}/personal/v1/commands/${cmd.commandId}`, { headers: { cookie: auth.cookie } }).then((r) => r.json())
          cmd = poll.command
        }
        assert.equal(cmd.state, 'accepted_by_dsh')
        return cmd.sessionId as string
      }
      targetId = await createSession(regA, 'req-a1')
      const callerId = await createSession(regA, 'req-a2')
      const otherId = 'session-other-owner-999'
      eventsBySession[targetId] = sampleEvents
      eventsBySession[callerId] = []
      eventsBySession[otherId] = [{ seq: 1, type: 'user.message', at: '2026-12-18T05:00:00.000Z', data: { text: 'SECRET_OTHER_OWNER' } }]

      // Owner A can export targetId via HTTP
      const expRes = await fetch(`${origin}/personal/v1/sessions/${targetId}/export?format=markdown`, {
        headers: { cookie: regA.cookie },
      })
      assert.equal(expRes.status, 200)
      const expJson: any = await expRes.json()
      assert.equal(expJson.sessionId, targetId)
      assert.equal(expJson.totalMessages, 4)
      assert.match(expJson.markdown, /今天下午 3 点有评审会/)

      // Owner B CANNOT export Owner A's session
      const crossExp = await fetch(`${origin}/personal/v1/sessions/${targetId}/export?format=markdown`, {
        headers: { cookie: regB.cookie },
      })
      assert.equal(crossExp.status, 404)

      // AI tool readConversationForTool from callerId reads targetId via prefix (same owner A)
      const shortPrefix = targetId.replace(/^session-/, '').slice(0, 12)
      const toolRead: any = await service.readConversationForTool({
        sessionId: callerId,
        targetSessionId: shortPrefix,
        includeSteps: true,
      })
      assert.equal(toolRead.ok, true)
      assert.equal(toolRead.sessionId, targetId)
      assert.match(toolRead.markdown, /帮我查一下今天的日程/)

      // AI tool from callerId CANNOT read Owner B's session
      const toolCross: any = await service.readConversationForTool({
        sessionId: callerId,
        targetSessionId: otherId,
      })
      assert.equal(toolCross.ok, false)
      assert.equal(toolCross.error, 'SESSION_NOT_FOUND')
      assert.equal(JSON.stringify(toolCross).includes('SECRET_OTHER_OWNER'), false)

      // Step file preview endpoint (/events/:seq/file) reads source code cleanly with owner isolation
      const sampleCodePath = path.join(root, 'usage-native.mjs')
      await writeFile(sampleCodePath, 'export function alpha() {\n  return 42\n}\n', 'utf8')
      backend.readEventDetail = async ({ sessionId, seq }: any) => {
        if (sessionId === targetId && seq === 2) {
          return { seq: 2, type: 'tool.result', output: `<path>${sampleCodePath}</path>\nread ok` }
        }
        throw new Error('NOT_FOUND')
      }
      const fileRes = await fetch(`${origin}/personal/v1/sessions/${targetId}/events/2/file`, {
        headers: { cookie: regA.cookie },
      })
      assert.equal(fileRes.status, 200)
      const fileJson: any = await fileRes.json()
      assert.equal(fileJson.kind, 'text')
      assert.equal(fileJson.name, 'usage-native.mjs')
      assert.equal(fileJson.totalLines, 4)
      assert.match(fileJson.content, /return 42/)
      const crossFileRes = await fetch(`${origin}/personal/v1/sessions/${targetId}/events/2/file`, {
        headers: { cookie: regB.cookie },
      })
      assert.equal(crossFileRes.status, 404)
    } finally {
      await service.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('DshWebRuntime IPC validates and forwards read_conversation requests cleanly', async () => {
  const sent: any[] = [], calls: any[] = []
  const runtime: any = new DshWebRuntime({
    homeDir: 'C:\\synthetic\\dsh-home',
    workspaceDir: 'C:\\synthetic\\work',
    personalDesktopRequestHandler: async (req) => {
      calls.push(req)
      return { ok: true, mode: 'read', sessionId: (req as any).targetSessionId, markdown: '# ok' }
    },
  })
  const child = { connected: true, send: (value: unknown) => sent.push(value) }
  runtime.child = child
  const baseFrame = {
    protocol: 'weftmate.personal-desktop.v1',
    id: 'personal-12345678-1234-1234-1234-123456789abc',
    action: 'read_conversation',
    sessionId: 'session-caller',
    turn: 1,
    callId: 'call-1',
    messageHash: hash('read it'),
    targetSessionId: 'session-target',
    includeSteps: true,
    limit: 40,
  }
  runtime.handlePersonalDesktopMessage(child, baseFrame)
  for (let i = 0; i < 40 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 5))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'read_conversation')
  assert.equal(calls[0].targetSessionId, 'session-target')
  assert.equal(sent[0].ok, true)

  // Rejects unknown/injected fields
  runtime.handlePersonalDesktopMessage(child, { ...baseFrame, id: 'personal-22345678-1234-1234-1234-123456789abc', evil: 1 })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(calls.length, 1)
})
