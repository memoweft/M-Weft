import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { canonicalUserQuestions, canonicalUserQuestionAnswer } from '../src/personal-access/interaction-policy.mjs'
import { canonicalCommand } from '../src/personal-access/command-policy.mjs'
import { MAX_TEXT } from '../src/personal-access/constants.mjs'
import { isPlanReadOnlyShell, isPlanReadOnlyTool } from '../src/plugins/personal-approval-policy.mjs'
import { snapshotFiles, trackNativeFiles } from '../src/plugins/personal-native-files.mjs'
import { included } from '../src/personal-backup/archive.mjs'
import { ensurePrivateDirectory, ensurePrivateFile } from '../src/private-host-storage.mjs'
import { createPersonalAccessService } from './helpers/personal-access-fixture.mjs'
import { waitForCommand } from './helpers/wait-for-command.mjs'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

test('canonicalUserQuestions tolerates additive DSH fields and degrades unknown intent kinds cleanly', () => {
  const planQuestions = canonicalUserQuestions([{
    id: 'plan',
    question: '确认执行此计划？',
    header: '计划评审',
    detail: '# 执行计划\n1. 修改代码\n2. 跑测试',
    options: [
      { label: '批准并执行', description: '按计划开始', extraField: 'ignored' },
      { label: '修改计划', unknownFlag: true },
    ],
    intent: { kind: 'plan-review', approve: '批准并执行', extraMeta: 123 },
    futureDshField: 'should-be-dropped',
  }])
  assert.equal(planQuestions.length, 1)
  assert.deepEqual(planQuestions[0].intent, { kind: 'plan-review', approve: '批准并执行' })
  assert.equal((planQuestions[0] as any).futureDshField, undefined)
  assert.equal((planQuestions[0].options?.[0] as any).extraField, undefined)

  // Unrecognized intent kind (e.g. DSH future 'approval' intent) degrades by omitting intent instead of throwing.
  const degraded = canonicalUserQuestions([{
    id: 'confirm',
    question: '是否继续？',
    options: [{ label: '继续' }, { label: '取消' }],
    intent: { kind: 'approval', approve: '继续' },
  }])
  assert.equal(degraded.length, 1)
  assert.equal(degraded[0].intent, undefined)

  // Answer body accepts long custom answers up to 64 KB (well above old 12 KB cap).
  const longCustom = '说明：' + 'a'.repeat(20_000)
  const answer = canonicalUserQuestionAnswer({ answers: [{ id: 'confirm', selected: [], custom: longCustom }] }, degraded)
  assert.equal(answer.answers[0].custom, longCustom)
})

test('Plan Mode read-only shell recon allows safe inspection and blocks mutating commands', () => {
  const cwd = process.cwd()
  const allowed = [
    'git status',
    'git log -n 10 --oneline',
    'git diff HEAD~1',
    'Get-ChildItem -Path src -Recurse | Select-Object -First 20',
    'Get-Content package.json',
    'rg "approvalMode" src',
    'Select-String -Path src/*.ts -Pattern "plan"',
    'where.exe node',
    'node --version',
    'tsc --noEmit',
    'sc.exe query',
    'tasklist',
    'git status; git branch',
  ]
  for (const command of allowed) {
    assert.equal(isPlanReadOnlyShell({ name: 'pwsh', arguments: { command } }, cwd), true, `expected allowed: ${command}`)
    assert.equal(isPlanReadOnlyTool({ name: 'pwsh', arguments: { command } }, [], null, cwd), true, `expected plan tool allowed: ${command}`)
  }

  const blocked = [
    'Set-Content foo.txt "hi"',
    'echo hi > foo.txt',
    'Get-Content a.txt | Out-File b.txt',
    'git commit -m "wip"',
    'git checkout -b other',
    'Remove-Item foo.txt',
    'rm -rf build',
    'npm install lodash',
    'node -e "require(\'fs\').writeFileSync(\'x\',\'y\')"',
    'python -c "open(\'x\',\'w\').write(\'y\')"',
    'git status; Remove-Item foo.txt',
    'Get-ChildItem | ForEach-Object { [IO.File]::WriteAllText($_.FullName, "") }',
    'curl https://example.com -o out.html',
  ]
  for (const command of blocked) {
    assert.equal(isPlanReadOnlyShell({ name: 'pwsh', arguments: { command } }, cwd), false, `expected blocked: ${command}`)
    assert.equal(isPlanReadOnlyTool({ name: 'pwsh', arguments: { command } }, [], null, cwd), false, `expected plan tool blocked: ${command}`)
  }
})

test('Plan Mode auto-switches back to previous approval mode when plan-review is approved', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weftmate-plan-autoswitch-'))
  const sessions = new Set<string>()
  const frames = new Map<string, any>()
  const runtimeId = randomUUID()
  const receipt = 'receipt-plan-autoswitch'
  const sourceText = '先给我出计划再改代码'
  const backend: any = {
    getStatus: async () => ({ runtime: 'ready', referenceScan: 'ready' }),
    listModels: async () => [],
    preflight: async () => ({ ok: true }),
    createSession: async ({ sessionId }: any) => { sessions.add(sessionId); return { sessionId } },
    sendMessage: async () => ({ accepted: true, receiptId: receipt }),
    cancelSession: async () => ({ accepted: true }),
    readEvents: async ({ afterSeq }: any) => ({ events: [], nextSeq: afterSeq, hasMore: false }),
    getTaskReplyEvidence: async () => ({ status: 'waiting', turn: 1 }),
    describeSession: async (sessionId: string) => sessions.has(sessionId)
      ? { sessionId, title: 'Plan test', running: true, agentPreset: 'personal-remote', modelProfileId: 'local' } : null,
    listUserQuestions: async ({ sessionId }: any) => ({
      runtimeId,
      questions: [...frames.values()].filter(row => row.sessionId === sessionId).map(row => structuredClone(row)),
    }),
    respondUserQuestion: async (input: any) => {
      const frame = frames.get(input.questionRpcId)
      if (!frame || frame.nativeState !== 'pending') return { accepted: false, reason: 'not-pending' }
      frame.nativeState = 'answered'
      return { accepted: true }
    },
  }
  const service = await createPersonalAccessService({ root, port: 0, backend })
  try {
    const { origin, hostId } = await service.start()
    await service.__testContext.activity.close()
    const grant = await service.issueSetupGrant()
    const setup = await fetch(`${origin}/personal/v1/auth/setup`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ grant: grant.grant, username: 'PlanOwner', password: 'secret-password-123', deviceName: 'Desktop' }),
    })
    assert.equal(setup.status, 201)
    const auth = await setup.json()
    const cookie = setup.headers.get('set-cookie')?.split(';')[0] ?? ''
    const api = async (path: string, method = 'GET', body?: any) => {
      const res = await fetch(`${origin}/personal/v1${path}`, {
        method, headers: { origin, cookie, 'x-weftmate-csrf': auth.csrfToken, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      })
      return { status: res.status, body: await res.json() }
    }
    const runCommand = async (body: any) => {
      const accepted = await api('/commands', 'POST', body)
      assert.equal(accepted.status, 202, JSON.stringify(accepted.body))
      return waitForCommand(async () => (await api(`/commands/${accepted.body.command.commandId}`)).body.command)
    }

    // Create a session and switch allow-all -> plan.
    const created = await runCommand({
      requestId: randomUUID(), kind: 'session.create', targetDeviceId: hostId, modelProfileId: 'local',
    })
    const sessionId = created.sessionId

    const setAllowAll = await api(`/sessions/${sessionId}/approval-mode`, 'PATCH', { mode: 'allow-all' })
    assert.equal(setAllowAll.status, 200)
    assert.equal(setAllowAll.body.mode, 'allow-all')

    const setPlan = await api(`/sessions/${sessionId}/approval-mode`, 'PATCH', { mode: 'plan' })
    assert.equal(setPlan.status, 200)
    assert.equal(setPlan.body.mode, 'plan')

    // Send a message to establish a live turn source for the plan-review question.
    await runCommand({
      requestId: randomUUID(), kind: 'session.message', targetDeviceId: hostId, sessionId, text: sourceText,
    })

    const planQuestions = [{
      id: 'plan',
      question: '确认执行此计划？',
      header: '计划评审',
      detail: '# 计划\n1. 修改 A\n2. 跑测试',
      options: [{ label: '批准并执行' }, { label: '先修改计划' }],
      intent: { kind: 'plan-review', approve: '批准并执行' },
    }]

    // First test: rejecting/revising keeps the session in plan mode.
    const rejectRpcId = randomUUID()
    frames.set(rejectRpcId, {
      sessionId, questionRpcId: rejectRpcId, sourceReady: true, sourceReceiptId: receipt,
      messageHash: hash(sourceText), turn: 1, sourceSeq: 1, observedSeq: 2,
      questions: planQuestions, nativeState: 'pending',
    })
    const rejectAns = await api(`/sessions/${sessionId}/questions/${rejectRpcId}`, 'POST', {
      requestId: randomUUID(), answer: { answers: [{ id: 'plan', selected: ['先修改计划'] }] },
    })
    assert.equal(rejectAns.status, 200)
    await new Promise(r => setTimeout(r, 80))
    const modeAfterReject = await api(`/sessions/${sessionId}/approval-mode`)
    assert.equal(modeAfterReject.body.mode, 'plan', 'revising plan must stay in plan mode')

    // Second test: approving the plan automatically restores previousApprovalMode ('allow-all').
    const approveRpcId = randomUUID()
    frames.set(approveRpcId, {
      sessionId, questionRpcId: approveRpcId, sourceReady: true, sourceReceiptId: receipt,
      messageHash: hash(sourceText), turn: 1, sourceSeq: 1, observedSeq: 3,
      questions: planQuestions, nativeState: 'pending',
    })
    const approveAns = await api(`/sessions/${sessionId}/questions/${approveRpcId}`, 'POST', {
      requestId: randomUUID(), answer: { answers: [{ id: 'plan', selected: ['批准并执行'] }] },
    })
    assert.equal(approveAns.status, 200)
    await new Promise(r => setTimeout(r, 120))

    const modeAfterApprove = await api(`/sessions/${sessionId}/approval-mode`)
    assert.equal(modeAfterApprove.body.mode, 'allow-all', 'approving plan-review must auto-switch back to previousApprovalMode')

    const sessionsList = await api('/sessions')
    const row = sessionsList.body.sessions.find((s: any) => s.sessionId === sessionId)
    assert.equal(row?.approvalMode, 'allow-all', 'GET /sessions must expose updated approvalMode')
  } finally {
    await service.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('32K character message limit works end-to-end including multi-byte UTF-8 CJK text', async () => {
  assert.equal(MAX_TEXT, 32 * 1024)
  const hostId = `host-${randomUUID()}`
  const sessionId = `session-${randomUUID()}`
  const okText = '测'.repeat(32 * 1024) // 32768 CJK chars (~98 KB UTF-8)
  const cmd = canonicalCommand({
    requestId: randomUUID(), kind: 'session.message', targetDeviceId: hostId, sessionId, text: okText,
  }, hostId)
  assert.equal(cmd.text.length, 32 * 1024)

  assert.throws(() => canonicalCommand({
    requestId: randomUUID(), kind: 'session.message', targetDeviceId: hostId, sessionId, text: '测'.repeat(32 * 1024 + 1),
  }, hostId), (error: any) => error.code === 'INVALID_REQUEST')

  // Verify HTTP endpoint accepts 98 KB JSON body (32768 CJK chars).
  const root = await mkdtemp(join(tmpdir(), 'weftmate-32k-http-'))
  const sessions = new Set<string>()
  let receivedText = ''
  const backend: any = {
    getStatus: async () => ({ runtime: 'ready', referenceScan: 'ready' }),
    listModels: async () => [],
    preflight: async () => ({ ok: true }),
    createSession: async ({ sessionId: sid }: any) => { sessions.add(sid); return { sessionId: sid } },
    sendMessage: async ({ text }: any) => { receivedText = text; return { accepted: true, receiptId: 'receipt-32k' } },
    cancelSession: async () => ({ accepted: true }),
    readEvents: async ({ afterSeq }: any) => ({ events: [], nextSeq: afterSeq, hasMore: false }),
    describeSession: async (sid: string) => sessions.has(sid) ? { sessionId: sid, title: '32k', running: false, agentPreset: 'personal-remote', modelProfileId: 'local' } : null,
  }
  const service = await createPersonalAccessService({ root, port: 0, backend })
  try {
    const { origin, hostId: realHostId } = await service.start()
    await service.__testContext.activity.close()
    const grant = await service.issueSetupGrant()
    const setup = await fetch(`${origin}/personal/v1/auth/setup`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ grant: grant.grant, username: 'LimitOwner', password: 'secret-password-123', deviceName: 'Desktop' }),
    })
    assert.equal(setup.status, 201)
    const auth = await setup.json()
    const cookie = setup.headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { origin, cookie, 'x-weftmate-csrf': auth.csrfToken, 'content-type': 'application/json' }
    const cRes = await fetch(`${origin}/personal/v1/commands`, {
      method: 'POST', headers,
      body: JSON.stringify({ requestId: randomUUID(), kind: 'session.create', targetDeviceId: realHostId, modelProfileId: 'local' }),
    })
    assert.equal(cRes.status, 202)
    const cBody = await cRes.json()
    const created = await waitForCommand(async () => (await (await fetch(`${origin}/personal/v1/commands/${cBody.command.commandId}`, { headers })).json()).command)
    const mRes = await fetch(`${origin}/personal/v1/commands`, {
      method: 'POST', headers,
      body: JSON.stringify({ requestId: randomUUID(), kind: 'session.message', targetDeviceId: realHostId, sessionId: created.sessionId, text: okText }),
    })
    assert.equal(mRes.status, 202, 'POST /commands must accept 32768 CJK chars (~98 KB UTF-8)')
    const mBody = await mRes.json()
    await waitForCommand(async () => (await (await fetch(`${origin}/personal/v1/commands/${mBody.command.commandId}`, { headers })).json()).command)
    assert.equal(receivedText.length, 32 * 1024)
  } finally {
    await service.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('personal-native-files skips build dirs/exts and caps shell auto-artifacts at 16 shallowest files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'weftmate-native-files-'))
  try {
    await mkdir(join(dir, '.next'), { recursive: true })
    await mkdir(join(dir, 'obj'), { recursive: true })
    await mkdir(join(dir, 'nested', 'deep'), { recursive: true })
    const registered: string[] = []
    const bridge = {
      request: async (payload: any) => {
        if (payload.action === 'register_file') registered.push(basename(payload.filePath))
        return { artifactId: randomUUID(), fileName: basename(payload.filePath), state: 'observed' }
      },
    }
    const exec: any = {
      name: 'pwsh',
      callId: 'call-1',
      arguments: { command: 'Set-Content build.log ok', workdir: dir },
      agent: { session: { id: 'session-1', header: { agentPreset: 'personal-remote', cwd: dir }, events: [] } },
      signal: new AbortController().signal,
    }
    await trackNativeFiles(bridge, exec, async () => {
      // Build junk that must be skipped completely.
      await writeFile(join(dir, '.next', 'chunk.js'), 'x')
      await writeFile(join(dir, 'obj', 'temp.txt'), 'x')
      await writeFile(join(dir, 'compiled.o'), 'x')
      await writeFile(join(dir, 'bundle.js.map'), 'x')
      // 24 real files: 4 shallow + 20 deeper.
      for (let i = 0; i < 4; i++) await writeFile(join(dir, `top-${i}.md`), `top ${i}`)
      for (let i = 0; i < 20; i++) await writeFile(join(dir, 'nested', 'deep', `deep-${i}.md`), `deep ${i}`)
      return { content: [{ type: 'text', text: 'ok' }] }
    }, () => ({ sessionId: 'session-1', turn: 1, callId: 'call-1', rootCallId: 'call-1', receiptId: 'r1', messageHash: '0'.repeat(64) }))

    const snap = await snapshotFiles(dir)
    assert.equal([...snap.keys()].some(p => p.includes('.next') || p.includes('obj') || p.endsWith('.o') || p.endsWith('.map')), false)
    assert.equal(registered.length, 16, 'shell auto-artifacts must be capped at 16 files')
    for (let i = 0; i < 4; i++) assert.ok(registered.includes(`top-${i}.md`), `shallow top-${i}.md must be prioritized`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('timeline-model maps newly enabled DSH tools cleanly', async () => {
  const source = await readFile(join(process.cwd(), 'src/ui-core/timeline-model.js'), 'utf8')
  const sandbox: any = { globalThis: {} }
  sandbox.globalThis = sandbox
  sandbox.WeftUiCore = { factories: {} }
  vm.runInNewContext(source, sandbox)
  const { toolLabel, toolSummary } = sandbox.WeftUiCore.factories.timeline()
  assert.equal(toolLabel('subagent_fork'), '分支子任务')
  assert.equal(toolLabel('present'), '交付文件')
  assert.equal(toolLabel('workflow'), '运行工作流')
  assert.equal(toolLabel('skill'), '加载技能')
  assert.equal(toolLabel('office_render'), '处理文档')
  assert.equal(toolLabel('get_current_time'), '查看当前时间')
  assert.match(toolSummary('present', { path: 'report.md' }), /交付文件/)
  assert.match(toolSummary('subagent_fork', { description: '检查测试' }), /交给子任务：检查测试/)
})

test('backup snapshot excludes downloadable models, UI update caches, and generated DSH runtime caches', () => {
  for (const excluded of [
    'updates/ui/versions/abc/app.js',
    'updates/ui/current.json',
    'Shared Dictionary/db',
    'dsh-home/speech-to-text/sensevoice/models/model.onnx',
    'dsh-home/profiles/weftmate/plugins/foo.mjs',
    'dsh-home/storages/session_projcache/sessions/s1.json',
  ]) {
    assert.equal(included(excluded), false, `expected excluded from backup: ${excluded}`)
  }
  for (const kept of [
    'personal-access/store.json',
    'dsh-home/sessions/proj/session-1/events.jsonl',
    'conversations/owner/s1/note.md',
    'workspace/hello.ts',
  ]) {
    assert.equal(included(kept), true, `expected included in backup: ${kept}`)
  }
})

test('persistent private storage worker enforces ACLs across multiple nested and Unicode paths cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'weftmate-acl-multi-测试-'))
  try {
    await ensurePrivateDirectory(dir)
    for (let i = 0; i < 6; i++) {
      const sub = join(dir, `sub-${i}`)
      const file = join(sub, `item-${i}.json`)
      await mkdir(sub)
      await writeFile(file, '{"ok":true}')
      await ensurePrivateDirectory(sub)
      await ensurePrivateFile(file)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
