import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { stagePersonalPlugins } from './support/personal-plugins.ts'

const vendor = (name: string) => pathToFileURL(join(process.cwd(), 'vendor', 'dsh-runtime', 'node_modules',
  '@deepseek-ai', name, 'lib', 'index.js')).href
const execTool = async (toolsSvc: any, { name, arguments: args = {}, agent, callId, signal }: any) =>
  (await toolsSvc.execute({ calls: [{ id: callId, name, arguments: JSON.stringify(args) }], agent, signal })).results[0].result

for (const modern of [false, true]) test(`personal subagent browser restriction supports ${modern ? '0.2.2 tools.restrict' : '0.1.0 without tools.restrict'}`, () => {
  const source = readFileSync(new URL('../src/plugins/weftmate-personal-desktop.mjs', import.meta.url), 'utf8')
  const start = source.indexOf("  ctx.on('agent/created', ({ agent }) => {")
  const end = source.indexOf('  const disposeProof', start)
  assert.ok(start >= 0 && end > start)
  let handler: any
  const restrictions: any[] = [], selections: any[] = []
  const ctx = { on(event: string, callback: any) { assert.equal(event, 'agent/created'); handler = callback }, get() {} }
  new Function('ctx', 'initializeFilePolicy', 'installModelSelection', `
    const webExecution = { getStore() {} }, delegatedExecutions = new WeakMap();
    const inheritProjectContext = () => {}, refused = message => new Error(message);
    ${source.slice(start, end)}
  `)(ctx, () => {}, (_ctx: any, selection: any) => selections.push(selection))
  for (const preset of ['personal-remote', 'personal-shared-chat', 'standard']) {
    for (const origin of ['user', 'subagent']) {
      const agent = { session: { header: { origin, agentPreset: preset },
        requestHeader: () => ({ config: { provider: 'local', model: 'fixture' } }) },
      ctx: { tools: modern ? { restrict: (value: any) => restrictions.push({ preset, origin, value }) } : {} } }
      handler({ agent })
    }
  }
  assert.deepEqual(restrictions, modern ? [{ preset: 'personal-remote', origin: 'subagent', value: { deny: ['browser', 'phone', 'desktop'] } }] : [])
  assert.equal(selections.length, 1)
})

async function assertInitialFilePolicy() {
  const root = mkdtempSync(join(tmpdir(), 'personal-policy-'))
  try {
    const { initializePersonalFilePolicy } = await import(stagePersonalPlugins(root).plugin)
    const effectiveSandboxMode = (events: any[]) => events.filter((event) => event.type === 'sandbox/mode').at(-1)?.data?.mode
    const policy = { overrideOf: (session: any) => effectiveSandboxMode(session.events) }
    const agent = (preset: string, origin?: string) => ({ session: {
      header: { agentPreset: preset, origin }, events: [] as any[],
      append(type: string, data: any) { this.events.push({ type, data }) },
    } })
    for (const origin of [undefined, 'subagent']) {
      const personal = agent('personal-remote', origin)
      personal.session.append('sandbox/mode', { mode: 'workspace-write' })
      personal.session.append('approval/policy', { policy: 'ask' })
      personal.session.append('turn/start', { turn: 1 })
      initializePersonalFilePolicy(personal, policy)
      assert.equal(effectiveSandboxMode(personal.session.events), 'danger-full-access')
      assert.equal(personal.session.events.filter(event => event.type === 'approval/policy').at(-1).data.policy, 'ask')
      const count = personal.session.events.length
      initializePersonalFilePolicy(personal, policy)
      assert.equal(personal.session.events.length, count)
      personal.session.append('sandbox/mode', { mode: 'workspace-write' })
      initializePersonalFilePolicy(personal, policy)
      assert.equal(effectiveSandboxMode(personal.session.events), 'workspace-write')
    }
    const restricted = agent('personal-remote')
    restricted.session.append('sandbox/mode', { mode: 'read-only' })
    initializePersonalFilePolicy(restricted, policy)
    assert.equal(effectiveSandboxMode(restricted.session.events), 'read-only')
    const standard = agent('standard')
    initializePersonalFilePolicy(standard, policy)
    assert.deepEqual(standard.session.events, [])
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test('official ToolRuntime gives the original personal-remote scope general tools while denying forged execution identity', async () => {
  await assertInitialFilePolicy()
  const root = mkdtempSync(join(tmpdir(), 'personal-tool-scope-'))
  const sendDescriptor = Object.getOwnPropertyDescriptor(process, 'send')
  const connectedDescriptor = Object.getOwnPropertyDescriptor(process, 'connected')
  Object.defineProperty(process, 'connected', { configurable: true, value: true })
  Object.defineProperty(process, 'send', { configurable: true, value: (frame: any, done: any) => {
    // The production global plugin now requires native approval and host policy IPC.
    assert.equal(frame.action, 'approval_policy', 'forged tool identity must never reach a host execution claim')
    queueMicrotask(() => process.emit('message', { protocol: frame.protocol, id: frame.id,
      ok: true, command: { mode: 'allow-all', allowedCategories: [] } }))
    done?.(null)
  } })
  try {
    const staged = stagePersonalPlugins(root)
    const [{ Context }, SystemPrompt, Sessions, tools, { createScope }, globalPlugin, preset] = await Promise.all([
      import(vendor('cordis')),
      import(vendor('dsh-system-prompt')),
      import(vendor('dsh-session')),
      import(vendor('dsh-tools')),
      import(vendor('dsh-scope')),
      import(staged.plugin),
      import(staged.preset),
    ])
    const ctx = new Context()
    await ctx.plugin(SystemPrompt.default, { includeHarnessIdentity: false, includeRuntimeContext: false, persona: '' })
    await ctx.plugin(Sessions.default)
    await ctx.plugin((await import(vendor('dsh-session-projection'))).default)
    await ctx.plugin(tools.default)
    await ctx.plugin(await import(vendor('dsh-tool-executor-native')))
    await ctx.plugin((await import(vendor('dsh-user-approval'))).default, { policy: 'never' })
    await ctx.plugin((await import(vendor('dsh-web'))).default)
    let effects = 0
    const fakeTool = (name: string) => tools.defineTool({ name, description: name,
      parameters: {}, output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: '{}' }] },
      execute: async () => { effects++; return { ok: true } } })
    for (const name of ['pwsh', 'read', 'write', 'edit', 'glob', 'grep', 'job_output', 'job_list', 'job_kill',
      'get_goal', 'create_goal', 'update_goal', 'ask_user_question', 'future_native_capability']) ctx.get('tools').register(fakeTool(name))
    await ctx.plugin(globalPlugin.default)
    const remoteSession = ctx.sessions.create('remote-session', { meta: { agentPreset: 'personal-remote' } })
    remoteSession.append('turn/start', { turn: 1 })
    remoteSession.append('user/message', { source: { kind: 'user', rpcId: 'fixture-receipt' },
      content: [{ type: 'text', text: 'Create a report.' }] }, { surfaceOp: 'append' })
    const agent = { id: remoteSession.id, session: remoteSession, ctx: null,
      options: {}, status: 'running', inbox: {}, cancel() {}, whenIdle: async () => {}, send() {}, followup() {}, steer() {}, inject() {} }
    const scoped = createScope(ctx, agent)
    agent.ctx = scoped.ctx
    await scoped.ctx.plugin(preset.default)
    const names = scoped.ctx.get('tools').schemas(agent).map((item: { name: string }) => item.name)
    assert.deepEqual(names, ['pwsh', 'read', 'write', 'edit', 'glob', 'grep', 'job_output', 'job_list', 'job_kill',
      'get_goal', 'create_goal', 'update_goal', 'ask_user_question', 'future_native_capability', 'browser', 'phone', 'desktop'])
    for (const name of ['personal_open_notepad', 'personal_save_document', 'personal_list_project_files',
      'personal_read_project_file', 'personal_browser_open', 'personal_browser_follow', 'personal_browser_read_segment', 'load_tools']) {
      assert.equal(names.includes(name), false)
    }
    const rawSchema = ctx.get('tools').schemas(agent).find((item: any) => item.name === 'pwsh')
    const assemble = () => scoped.ctx.waterfall('system-prompt/assemble', { tools: [rawSchema] }, { scope: agent },
      async () => ({ sections: [], tools: [rawSchema] }))
    const assembled = await assemble()
    assert.equal(assembled.tools.some((tool: any) => tool.name === 'pwsh'), true, 'native tools are exposed directly without load_tools')
    assert.equal(assembled.tools[0].description, 'Run a PowerShell command in this conversation or an explicit workdir. The terminal is non-interactive: it cannot answer Read-Host, key presses, or confirmation prompts. Use native approval for risky operations; after approval, execute that approved operation without a second terminal confirmation. Do not add interactive -Confirm; when a cmdlet otherwise prompts, use -Confirm:$false. Never use this to bypass native approval or retry a rejected action. For file organization, use Move-Item -LiteralPath with explicit destinations and skip existing destinations; do not use -Force to replace user files unless requested. Directory creation is ordinary; deleting or overwriting user files requires native approval.')
    assert.equal(rawSchema.description, 'pwsh', 'the native registry and other presets keep their descriptions')
    for (let i = 0; i < 150; i++) remoteSession.append('tool/call', { turn: 1, callId: `call-${i}`, name: 'read' })
    const decision = await scoped.ctx.waterfall('agent/pre-step', {
      agent, messages: [], turn: 1, step: 151, signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(decision.kind, 'enter', 'native calls never trigger a personal turn quota')
    for (const name of ['pwsh', 'write', 'run_code']) {
      const result = await execTool(ctx.get('tools'), { name, arguments: {}, agent,
        callId: `deny-${name.replace('_', '-')}`, signal: new AbortController().signal })
      assert.equal(result.isError, true, `${name} cannot execute with a forged or missing source in the remote scope`)
    }
    const standard = { ...agent, id: 'standard', session: ctx.sessions.create('standard', { meta: { agentPreset: 'standard' } }) }
    assert.ok(ctx.get('tools').schemas(standard).some((item: { name: string }) => item.name === 'pwsh'))
    assert.equal(ctx.get('tools').schemas(standard).some((item: { name: string }) => item.name === 'browser'), false)
    assert.equal(ctx.get('tools').schemas(standard).some((item: { name: string }) => item.name === 'desktop'), false)
    assert.equal(effects, 0, 'forged calls must fail before any tool body effect')
    await ctx.fiber.dispose()
  } finally {
    if (sendDescriptor) Object.defineProperty(process, 'send', sendDescriptor)
    else delete process.send
    if (connectedDescriptor) Object.defineProperty(process, 'connected', connectedDescriptor)
    else delete process.connected
    rmSync(root, { recursive: true, force: true })
  }
})

test('official ToolRuntime gives a shared-account chat no inherited host tools', async () => {
  const [{ Context }, SystemPrompt, Sessions, tools, { createScope }, preset] = await Promise.all([
    import(vendor('cordis')),
    import(vendor('dsh-system-prompt')),
    import(vendor('dsh-session')),
    import(vendor('dsh-tools')),
    import(vendor('dsh-scope')),
    import(pathToFileURL(join(process.cwd(), 'src', 'plugins', 'weftmate-personal-shared-chat-preset.mjs')).href),
  ])
  const ctx = new Context()
  await ctx.plugin(SystemPrompt.default, { includeHarnessIdentity: false, includeRuntimeContext: false, persona: '' })
  await ctx.plugin(Sessions.default)
  await ctx.plugin(tools.default)
  await ctx.plugin(await import(vendor('dsh-tool-executor-native')))
  const fakeTool = (name: string) => tools.defineTool({ name, description: name,
    parameters: {}, output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: '{}' }] },
    execute: async () => ({ ok: true }) })
  for (const name of ['pwsh', 'read', 'write', 'edit', 'glob', 'grep', 'job_output', 'job_list', 'job_kill',
    'mod_sdk', 'personal_open_notepad', 'personal_save_document',
    'personal_list_project_files', 'personal_read_project_file',
    'personal_browser_open', 'personal_browser_follow', 'personal_browser_read_segment']) {
    ctx.get('tools').register(fakeTool(name))
  }
  const session = ctx.sessions.create('friend-session', { meta: { agentPreset: 'personal-shared-chat' } })
  const agent = { id: session.id, session, ctx: null,
    options: {}, status: 'running', inbox: {}, cancel() {}, whenIdle: async () => {},
    send() {}, followup() {}, steer() {}, inject() {} }
  const scoped = createScope(ctx, agent)
  agent.ctx = scoped.ctx
  await scoped.ctx.plugin(preset.default)
  assert.deepEqual(scoped.ctx.get('tools').schemas(agent).map((item: { name: string }) => item.name), [])
  for (const name of ['pwsh', 'read', 'write', 'edit', 'glob', 'grep', 'job_output', 'job_list', 'job_kill',
    'mod_sdk', 'personal_open_notepad', 'personal_save_document',
    'personal_list_project_files', 'personal_read_project_file',
    'personal_browser_open', 'personal_browser_follow', 'personal_browser_read_segment']) {
    const result = await execTool(ctx.get('tools'), { name, arguments: {}, agent,
      callId: `deny-${name.replaceAll('_', '-')}`, signal: new AbortController().signal })
    assert.equal(result.isError, true, `${name} must not execute in a shared-account chat`)
  }
  const memoryTools = ['memory_query', 'memory_forget', 'memory_correct'];
  for (const name of memoryTools) scoped.ctx.get('tools').register(fakeTool(name));
  assert.deepEqual(scoped.ctx.get('tools').schemas(agent).map((item: { name: string }) => item.name).sort(), [...memoryTools].sort());
  for (const name of memoryTools) {
    const result = await execTool(ctx.get('tools'), { name, arguments: {}, agent,
      callId: `own-${name}`, signal: new AbortController().signal });
    assert.equal(result.isError, false, `${name} is an agent-local account operation`);
  }
  await ctx.fiber.dispose()
})
