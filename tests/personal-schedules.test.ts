// 保护：原生定时器与日历续期共用受控时钟，重复时段和错过的任务不会因真实日期变化而误判。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { stagePersonalPlugins } from './support/personal-plugins.ts';
import { presentPersonalPrompt } from '../src/plugins/personal-prompt.mjs';
// CI deliberately lacks the external prebuilt vendor. Pure/HTTP tests remain
// mandatory; native fixture tests run when the pinned artifact is installed.
const native = await import(new URL('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-schedule/lib/index.js', import.meta.url).href)
  .then(native => ({ ...native, foldScheduleEvents: native.foldScheduleEvents ?? ((events: any[], seedLength = 0) => {
    const active = new Map();
    for (const { type, data } of events.slice(seedLength)) {
      if (type !== 'schedule/change') continue;
      if (data.operation === 'create') active.set(data.schedule.id, data.schedule);
      else if (data.operation === 'delete') active.delete(data.id);
      else if (data.operation === 'dispatch') {
        const record = active.get(data.id);
        const next = record?.kind === 'every' ? native.resolveEveryOccurrence(record, Date.parse(data.acceptedAt)).nextScheduledAt : undefined;
        if (next) active.set(data.id, { ...record, scheduledAt: next });
        else active.delete(data.id);
      }
    }
    return { active: [...active.values()] };
  }) }))
  .catch(error => { if (error.code === 'ERR_MODULE_NOT_FOUND') return null; throw error; });
const createUserMessage = native ? (await import(new URL('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-llm/lib/index.js', import.meta.url).href)).createUserMessage : undefined;
const nativeFixture = { skip: native ? false : 'prebuilt DSH vendor fixture unavailable' };
import { createNativeScheduleManager, parseScheduleWakeMessages, scheduleSourceReceipt } from '../src/personal-access/schedules-native.mjs';
import { nextCalendarInput, scheduleContent } from '../src/personal-access/schedules-calendar.mjs';
import { createScheduleOperations } from '../src/personal-access/schedules.mjs';
import { createPersonalAccessService } from '../src/personal-access/index.mjs';
import { scheduledCommandSource } from '../src/personal-access/schedules-authorization.mjs';
import { installAccountScheduleDelete } from '../src/plugins/personal-schedule-query.mjs';

test('schedule creation binds the latest claimed steer without changing file-tool authorization', () => {
  const exec = { callId: 'schedule-call', agent: { session: { events: [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { source: { kind: 'user', rpcId: 'original-task' } } },
    { type: 'user/message', data: { source: { kind: 'user', rpcId: 'reminder-steer' } } },
    { type: 'tool/call', data: { turn: 1, callId: 'schedule-call', name: 'schedule_create' } },
  ] } } };
  assert.equal(scheduleSourceReceipt(exec), 'reminder-steer');
  assert.throws(() => scheduleSourceReceipt({ ...exec, callId: 'missing' }), /TOOL_SOURCE_UNAVAILABLE/);
});

test('native local at handles zones, DST overlap/gap and weekly calendar keeps local hour', nativeFixture, () => {
  const at = native.createAtScheduleRecord('schedule-1', 'report', { date: '2026-10-09', time: '09:00:00', time_zone: 'Asia/Shanghai' }, Date.parse('2026-10-08T00:00:00Z'), 'synthetic');
  assert.equal(at.scheduledAt, '2026-10-09T01:00:00.000Z');
  assert.throws(() => native.createAtScheduleRecord('gap', 'x', { date: '2027-03-14', time: '02:30:00', time_zone: 'America/New_York' }, Date.parse('2027-03-01'), 'synthetic'), { code: 'invalid_rule' });
  const overlap = native.createAtScheduleRecord('overlap', 'x', { date: '2026-11-01', time: '01:30:00', time_zone: 'America/New_York' }, Date.parse('2026-10-01'), 'synthetic');
  assert.equal(overlap.scheduledAt, '2026-11-01T05:30:00.000Z');
  const repeat = { kind: 'weekly', weekday: 1, time: '08:00:00' };
  assert.deepEqual(nextCalendarInput(repeat, 'Asia/Shanghai', Date.parse('2026-10-12T00:00:01Z')), { date: '2026-10-19', time: '08:00:00', time_zone: 'Asia/Shanghai' });
  const next = nextCalendarInput(repeat, 'America/New_York', Date.parse('2026-10-26T12:00:01Z'));
  assert.equal(native.createAtScheduleRecord('next', 'x', next, Date.parse('2026-10-26T12:00:01Z'), 'synthetic').scheduledAt, '2026-11-02T13:00:00.000Z');
  assert.throws(() => scheduleContent(JSON.stringify({ weftmate: 1, kind: 'task', text: 'x', repeat: { kind: 'weekly', weekday: 9, time: '08:00:00' } })), { code: 'INVALID_REQUEST' });
});

test('native UI create/edit preserves stable id, pause and exact run receipts; forgetting preserves unrelated schedules', nativeFixture, async t => {
  const f = await fixture(t);
  const input = { requestId:'ui-create', sourceReceiptId:'ui-source', prompt:JSON.stringify({weftmate:1,kind:'reminder',text:'合成私有安排',repeat:{kind:'daily',time:'09:00:00'}}) };
  const created = await f.manager.manage(f.agent,'create',undefined,input);
  assert.deepEqual(await f.manager.manage(f.agent,'create',undefined,input),created);
  assert.equal((await f.manager.manage(f.agent,'list')).items.length,1);
  const id = created.item.id;
  await f.manager.manage(f.agent,'pause',id);
  const before = (await f.manager.manage(f.agent,'list')).items[0];
  const edit = { ...input, requestId:'ui-edit', expectedRevision:before.revision, prompt:JSON.stringify({weftmate:1,kind:'reminder',text:'编辑合成安排',repeat:{kind:'monthly',day:1,time:'10:00:00'}}) };
  const updated = await f.manager.manage(f.agent,'edit',id,edit);
  assert.equal(updated.item.id,id);assert.equal(updated.item.state,'paused');assert.equal(updated.item.repeat.kind,'monthly');
  assert.deepEqual(await f.manager.manage(f.agent,'edit',id,edit),updated);
  await assert.rejects(f.manager.manage(f.agent,'edit',id,{...edit,requestId:'stale-edit'}),{status:409});
  await f.manager.manage(f.agent,'run',id,{requestId:'run-once'});await f.manager.manage(f.agent,'run',id,{requestId:'run-once'});
  assert.equal((await f.manager.manage(f.agent,'notifications')).items.length,1);
  await f.manager.manage(f.agent,'create',undefined,{requestId:'unrelated',sourceReceiptId:'other',prompt:JSON.stringify({weftmate:1,kind:'reminder',text:'无关安排',repeat:{kind:'interval',seconds:300}})});
  await f.restart();await f.manager.manage(f.agent,'forget',undefined,{receiptIds:['ui-source'],sourceTexts:[]});
  assert.deepEqual((await f.manager.manage(f.agent,'list')).items.map((r:any)=>r.text),['无关安排']);
  assert.equal((await f.manager.manage(f.agent,'notifications')).items.length,0);
  await assert.rejects(f.manager.manage(f.agent,'create',undefined,input),{status:404});
});

async function fixture(t: any, timeZone = 'Asia/Shanghai') {
  const root = await mkdtemp(join(tmpdir(), 'weft-schedule-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  const events: any[] = [], definitions = new Map(), calls: any[] = [];
  const agent: any = { id: 'session-a', session: { header: { seedLength: 0 }, events,
    append(type: string, data: unknown) { const event = { type, data, seq: events.length, timestamp: new Date(now).toISOString() }; events.push(event); return event; } } };
  const ctx: any = { sessions: { flush: async () => true }, tools: { get: (name: string) => definitions.get(name),
    register: (definition: any) => { definitions.set(definition.name, definition); return () => {}; } }, logger: { warn() {} } };
  if (typeof native.registerScheduleTools === 'function') native.registerScheduleTools(ctx, ctx, agent, () => {});
  else {
    let nextId = 0;
    ctx.tools.register({ name: 'schedule_create', execute: async (args: any) => {
      const id = `schedule-${++nextId}`;
      const record = args.at !== undefined ? native.createAtScheduleRecord(id, args.prompt, args.at, now, 'synthetic')
        : args.every_seconds !== undefined ? native.createEveryScheduleRecord(id, args.prompt, args.every_seconds, now, 'synthetic')
        : native.createAfterScheduleRecord(id, args.prompt, args.after_seconds, now, 'synthetic');
      agent.session.append('schedule/change', { version: 1, operation: 'create', schedule: record });
      return record;
    } });
    ctx.tools.register({ name: 'schedule_delete', execute: async ({ id }: any) => {
      agent.session.append('schedule/change', { version: 1, operation: 'delete', id });
      return { id };
    } });
  }
  const file = join(root, 'schedules.json');
  const request = async (input: any) => { calls.push(input); return input.action === 'context' ? { timeZone, approvalMode: 'ask' } : { accepted: true }; };
  const make = () => createNativeScheduleManager({ ctx, native: { ...native, createUserMessage }, file, request, clock: () => now });
  let manager = await make();
  const create = async (input: any) => {
    const record = await definitions.get('schedule_create').execute(input, { agent, signal: new AbortController().signal });
    assert.ok(record.id, JSON.stringify(record)); await manager.register(agent, record); return record;
  };
  return { agent, events, calls, create, tools:ctx.tools, get manager() { return manager; },
    advance(ms: number) { now += ms;t.mock.timers.setTime(now); }, async restart() { await manager.close(); manager = await make(); }, now: () => now };
}

test('account delete presentation cannot replace the manager native deletion primitive', nativeFixture, async t => {
  const f=await fixture(t);const row=await f.create({prompt:'synthetic',after_seconds:300});
  f.manager.bindNativeTools(f.agent);
  installAccountScheduleDelete(f.tools,f.agent,async()=>{throw Error('must not recursively call account IPC');});
  await f.manager.manage(f.agent,'delete',row.id);
  assert.deepEqual((await f.manager.manage(f.agent,'list')).items,[]);
  assert.equal(native.foldScheduleEvents(f.agent.session.events,0).active.length,0);
});

test('one-shot dispatch survives restart and only delivers once with missed time', nativeFixture, async t => {
  const f = await fixture(t);
  const row = await f.create({ prompt: '交报告', after_seconds: 1 });
  f.advance(120000);
  f.agent.session.append('schedule/change', { version: 1, operation: 'dispatch', id: row.id });
  await f.restart(); await f.manager.due(f.agent); await f.manager.due(f.agent); await f.restart(); await f.manager.due(f.agent);
  const notices = await f.manager.manage(f.agent, 'notifications');
  assert.equal(notices.items.length, 1); assert.equal(notices.items[0].missed, true);
  assert.match(notices.items[0].text, /错过了.*交报告/);
  assert.equal(f.events.filter(e => e.type === 'user/message').length, 1);
  assert.equal((await f.manager.manage(f.agent, 'list')).items[0].state, 'completed');
});
test('internal weekly memory digest wakes once without a chat message or inference and stays out of user schedules',nativeFixture,async t=>{
  const f=await fixture(t),input={enabled:true,weekday:0,time:'21:00'};
  await f.manager.manage(f.agent,'memory_digest',undefined,input);await f.manager.manage(f.agent,'memory_digest',undefined,input);
  assert.equal(native.foldScheduleEvents(f.events).active.length,1);assert.deepEqual((await f.manager.manage(f.agent,'list')).items,[]);
  const id=native.foldScheduleEvents(f.events).active[0].id;f.advance(7*86400000);f.agent.session.append('schedule/change',{version:1,operation:'dispatch',id});
  await f.manager.due(f.agent);await f.manager.due(f.agent);await f.restart();await f.manager.due(f.agent);
  assert.equal(f.calls.filter(call=>call.action==='memory_digest').length,1);assert.equal(f.calls.filter(call=>call.action==='execute').length,0);
  assert.equal(f.events.filter(event=>event.type==='user/message').length,0);assert.deepEqual((await f.manager.manage(f.agent,'notifications')).items,[]);
  await f.manager.manage(f.agent,'memory_digest',undefined,{...input,enabled:false});assert.equal(native.foldScheduleEvents(f.events).active.length,0);
});

test('native periodic dispatch skips missed backlog; pause/resume/delete and run now', nativeFixture, async t => {
  const f = await fixture(t);
  const row = await f.create({ prompt: '喝水', every_seconds: 300 });
  f.advance(20 * 60000);
  const decision = native.resolveEveryOccurrence(row, f.now());
  f.agent.session.append('schedule/change', { version: 1, operation: 'dispatch', id: row.id, acceptedAt: new Date(f.now()).toISOString() });
  await f.manager.due(f.agent); await f.manager.due(f.agent);
  assert.equal((await f.manager.manage(f.agent, 'notifications')).items.length, 1);
  assert.equal((await f.manager.manage(f.agent, 'list')).items[0].nextRunAt, decision.nextScheduledAt);
  await f.manager.manage(f.agent, 'pause', row.id); await f.restart();
  assert.equal(native.foldScheduleEvents(f.events).active.length, 0);
  assert.equal((await f.manager.manage(f.agent, 'list')).items[0].state, 'paused');
  await f.manager.manage(f.agent, 'resume', row.id);
  assert.equal(native.foldScheduleEvents(f.events).active.length, 1);
  await f.manager.manage(f.agent, 'run', row.id);
  assert.equal((await f.manager.manage(f.agent, 'notifications')).items.length, 2);
  await f.manager.manage(f.agent, 'delete', row.id);
  assert.equal((await f.manager.manage(f.agent, 'list')).items.length, 0);
  assert.equal(native.foldScheduleEvents(f.events).active.length, 0);
});

test('calendar task renews via native at and dispatches owner command once', nativeFixture, async t => {
  const f = await fixture(t);
  const row = await f.create({ prompt: JSON.stringify({ weftmate: 1, kind: 'task', text: '生成周报', repeat: { kind: 'weekly', weekday: 1, time: '08:00:00' } }), after_seconds: 1 });
  f.advance(60000); f.agent.session.append('schedule/change', { version: 1, operation: 'dispatch', id: row.id });
  await f.manager.due(f.agent); await f.manager.due(f.agent);
  assert.equal(f.calls.filter(c => c.action === 'execute').length, 1);
  assert.equal(native.foldScheduleEvents(f.events).active.length, 1);
  const item = (await f.manager.manage(f.agent, 'list')).items[0];
  assert.equal(item.id, row.id); assert.notEqual(item.nativeId, row.id); assert.equal(item.approvalMode, 'ask');
});

test('daily calendar continuation skips the nonexistent spring DST occurrence', nativeFixture, async t => {
  const f = await fixture(t, 'America/New_York');
  const row = await f.create({ prompt: JSON.stringify({ weftmate: 1, kind: 'reminder', text: '起床', repeat: { kind: 'daily', time: '02:30:00' } }), after_seconds: 1 });
  f.advance(Date.parse('2027-03-14T05:00:00Z') - f.now());
  f.agent.session.append('schedule/change', { version: 1, operation: 'dispatch', id: row.id });
  await f.manager.due(f.agent);
  assert.equal((await f.manager.manage(f.agent, 'list')).items[0].nextRunAt, '2027-03-15T06:30:00.000Z');
});

test('calendar catch-up during a DST overlap skips the already-past earlier instant', nativeFixture, async t => {
  const f = await fixture(t, 'America/New_York');
  const row = await f.create({ prompt: JSON.stringify({ weftmate: 1, kind: 'reminder', text: '起床', repeat: { kind: 'weekly', weekday: 0, time: '01:30:00' } }), after_seconds: 1 });
  f.advance(Date.parse('2026-11-01T06:20:00Z') - f.now());
  f.agent.session.append('schedule/change', { version: 1, operation: 'dispatch', id: row.id });
  await f.manager.due(f.agent);
  assert.equal((await f.manager.manage(f.agent, 'list')).items[0].nextRunAt, '2026-11-08T06:30:00.000Z');
});

test('scheduled command inherits conversation owner, source authorization and current approval mode', async () => {
  const account: any = { ownerId: 'owner', hostId: 'host-a', sessions: { 'session-a': { origin: 'personal-remote', approvalMode: 'ask' } },
    commands: { original: { commandId: 'original', requestId: 'user-a', receiptId: 'receipt-a', kind: 'session.message', sessionId: 'session-a', state: 'accepted_by_dsh',
      createdAt: '2026-10-08T00:00:00Z', sourceDeviceId: 'device-a', sourceAuthEpoch: 7 } } };
  const scheduled: any[] = [];
  const ctx: any = { sessionOperations: { ownerForSession: () => ({ ownerId: 'owner' }) }, hostOwner: () => true, accountState: () => account,
    usage: { settings: () => ({ timeZone: 'Asia/Shanghai' }) }, serial: (fn: any) => fn(), mutate: (_owner: any, fn: any) => fn(account),
    schedule: (...args: any[]) => scheduled.push(args), timestamp: Date.now };
  const ops = createScheduleOperations(ctx);
  assert.deepEqual(await ops.handleRuntime({ sessionId: 'session-a', action: 'context' }), { timeZone: 'Asia/Shanghai', approvalMode: 'ask' });
  const input = { action: 'execute', sessionId: 'session-a', text: '生成周报', deliveryId: 'schedule-1-7', sourceReceiptId: 'receipt-a' };
  const one = await ops.handleRuntime(input), two = await ops.handleRuntime(input);
  assert.equal(one.commandId, two.commandId);
  assert.equal(account.commands[one.commandId].sourceDeviceId, 'device-a');
  assert.equal(account.commands[one.commandId].sourceAuthEpoch, 7);
  assert.equal(account.commands[one.commandId].payload.mode, 'queue');
  await assert.rejects(ops.handleRuntime({ ...input, sessionId: 'other' }), { code: 'SESSION_UNAVAILABLE' });
  account.sessions['session-a'].projectId='project-p1';account.projects={'project-p1':{projectId:'project-p1',revision:3}};
  const projectRun=await ops.handleRuntime({...input,deliveryId:'project-current'});
  assert.equal(account.commands[projectRun.commandId].payload.projectId,'project-p1');assert.equal(account.commands[projectRun.commandId].payload.projectRevision,3);
});

test('authenticated schedule/notification contract enforces ownership, CSRF and exact actions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'weft-schedule-http-'));
  const calls: any[] = [], known = new Set();
  let now = Date.now(), sends = 0;
  const backend: any = {
    getStatus: async () => ({ runtime: 'ready', capabilities: { chat: { available: true } } }),
    listModels: async () => [{ id: 'local', name: 'Fixture', model: 'fixture', configured: true }],
    preflight: async () => ({ ok: true }),
    createSession: async ({ sessionId }: any) => { known.add(sessionId); return { sessionId }; },
    sendMessage: async () => ({ accepted: true, receiptId: `receipt-fixture-${++sends}` }), cancelSession: async () => ({ accepted: true }),
    readEvents: async () => ({ events: [], nextSeq: -1, hasMore: false }),
    describeSession: async (sessionId: string) => known.has(sessionId) ? { sessionId, agentPreset: 'personal-remote', modelProfileId: 'local' } : null,
    schedules: async (input: any) => { calls.push(input); return ['list', 'notifications'].includes(input.action) ? { items: [{ id: 'schedule-1', text: 'fixture' }] } : { ok: true }; },
  };
  const service = await createPersonalAccessService({ root, port: 0, backend, clock: () => now });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const { origin, hostId } = await service.start(), grant = await service.issueSetupGrant();
  const setup = await fetch(`${origin}/personal/v1/auth/setup`, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ grant: grant.grant, username: 'ScheduleOwner', password: 'synthetic schedule owner password', deviceName: 'Fixture' }) });
  assert.equal(setup.status, 201);
  const auth = await setup.json(), cookie = setup.headers.get('set-cookie')!.split(';')[0];
  const request = async (pathname: string, method = 'GET', body?: any, csrf = true) => {
    const response = await fetch(`${origin}/personal/v1${pathname}`, { method, headers: { origin, cookie, 'content-type': 'application/json',
      ...(csrf ? { 'x-weftmate-csrf': auth.csrfToken } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await fetch(`${origin}/personal/v1/schedules`)).status, 401);
  const creation = await request('/commands', 'POST', { requestId: 'schedule-create-session', kind: 'session.create', targetDeviceId: hostId, modelProfileId: 'local' });
  assert.equal(creation.status, 202);
  let command: any;
  for (let n = 0; n < 100; n++) {
    command = (await request(`/commands/${creation.body.command.commandId}`)).body.command;
    if (command.state === 'accepted_by_dsh') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(command.state, 'accepted_by_dsh');
  assert.equal((await request('/schedules')).body.items[0].sessionId, command.sessionId);
  assert.equal((await request('/notifications')).body.items[0].sessionId, command.sessionId);
  assert.ok(calls.every(call => call.ownerId === auth.account.ownerId));
  const base = `/schedules/${command.sessionId}/schedule-1`;
  assert.equal((await request(`${base}/pause`, 'POST', {}, false)).status, 403);
  for (const action of ['pause', 'resume', 'run']) assert.equal((await request(`${base}/${action}`, 'POST', {})).status, 200);
  assert.equal((await request(base, 'DELETE')).status, 200);
  assert.equal((await request('/schedules/other/schedule-1/run', 'POST', {})).status, 404);
  assert.equal((await request(`${base}/run`, 'POST', { unknown: true })).status, 400);
  assert.equal((await request('/schedules?ownerId=other')).status, 400);
  const uiSchedule = { requestId: 'ui-native-creation', sessionId: command.sessionId, text: '每天核对合成资料', kind: 'task', repeat: { kind: 'daily', time: '09:00:00' } };
  assert.equal((await request('/schedules', 'POST', uiSchedule, false)).status, 403);
  assert.equal((await request('/schedules', 'POST', { ...uiSchedule, sessionId: 'other' })).status, 404);
  assert.equal((await request('/schedules', 'POST', { ...uiSchedule, ownerId: 'other' })).status, 400);
  assert.equal((await request('/schedules', 'POST', uiSchedule)).status, 201);
  assert.equal((await request('/schedules', 'POST', uiSchedule)).status, 201);
  assert.equal((await request('/schedules', 'POST', { ...uiSchedule, text: '其他内容' })).status, 409);
  assert.equal((await request(base, 'PATCH', { requestId: 'edit-native', text: '编辑合成安排', kind: 'reminder', expectedRevision: 1, repeat: { kind: 'weekly', weekday: 1, time: '08:00:00' } })).status, 200);
  const status = (await request('/status')).body.personalCapabilities;
  assert.equal(status.taskOverview, 1); assert.equal(status.scheduleEditing, 1); assert.equal(status.goals, 0);
  assert.equal((await request('/tasks?ownerId=other')).status, 400);
  await request(`/sessions/${command.sessionId}/approval-mode`, 'PATCH', { mode: 'ask' });
  const source = await request('/commands', 'POST', { requestId: 'schedule-source', kind: 'session.message', targetDeviceId: hostId,
    sessionId: command.sessionId, text: '明天生成周报' });
  let original;
  for (let n = 0; n < 100; n++) {
    original = (await request(`/commands/${source.body.command.commandId}`)).body.command;
    if (original.state === 'accepted_by_dsh') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(original.state, 'accepted_by_dsh');
  now += 40 * 86400000;
  await service.handleScheduleRuntime({ action: 'execute', sessionId: command.sessionId, text: '生成周报', deliveryId: 'after-login-expiry', sourceReceiptId: original.receiptId });
  for (let n = 0; n < 100 && sends < 2; n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(sends, 2, 'saved account intent survives creating login expiry');
  assert.equal(service.getApprovalPolicy({ sessionId: command.sessionId }).mode, 'ask');
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const execution = await service.trackToolExecution({ action: 'authorize_execution', sessionId: command.sessionId, turn: 1,
    callId: 'expired-login-write', rootCallId: 'expired-login-write', receiptId: 'receipt-fixture-2',
    messageHash: hash('生成周报'), toolName: 'write', argumentsHash: hash('{}') });
  assert.equal(execution.state, 'running', 'native tools can still bind the exact scheduled command after login expiry');

  await service.revokeDevice(auth.device.id);
  await service.handleScheduleRuntime({ action: 'execute', sessionId: command.sessionId, text: '生成周报', deliveryId: 'after-device-revoked', sourceReceiptId: original.receiptId });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(sends, 2, 'device revocation still rejects scheduled work');

});

test('parseScheduleWakeMessages extracts single and batch DSH 0.2.2 reminders and ignores change notices', () => {
  const single = {
    id: 'msg-1',
    source: { kind: 'schedule' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nReminder\nschedule_id_json: "schedule-a"\noccurrence_at: 2026-12-12T00:20:00.000Z\nreminder_prompt_json: "{}"' }],
  };
  const batch = {
    id: 'msg-2',
    source: { kind: 'schedule' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER BATCH]\nBatch\nreminders_json: [{"schedule_id":"schedule-b","occurrence_at":"2026-12-12T01:00:00.000Z"},{"schedule_id":"schedule-c","occurrence_at":"2026-12-12T02:00:00.000Z"}]' }],
  };
  const notice = {
    id: 'msg-3',
    source: { kind: 'schedule' },
    content: [{ type: 'text', text: '[SCHEDULE CHANGE]\nchange: deleted\nschedule_id_json: "schedule-x"' }],
  };
  assert.deepEqual(parseScheduleWakeMessages([single, batch, notice]), [
    { id: 'schedule-a', occurrenceAt: '2026-12-12T00:20:00.000Z', messageId: 'msg-1' },
    { id: 'schedule-b', occurrenceAt: '2026-12-12T01:00:00.000Z', messageId: 'msg-2' },
    { id: 'schedule-c', occurrenceAt: '2026-12-12T02:00:00.000Z', messageId: 'msg-2' },
  ]);
});

test('DSH 0.2.2 Host ScheduleService bridge exposes schedule_create/list/delete, delivers reminders, renews daily, and pauses/deletes via service.edit', nativeFixture, async t => {
  const root = await mkdtemp(join(tmpdir(), 'weft-schedule-host-bridge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = Date.parse('2026-12-12T00:18:00.000Z'); // 08:18 Asia/Shanghai
  t.mock.timers.enable({ apis: ['Date'], now });

  const staged = stagePersonalPlugins(join(root, 'staged'));
  const { registerHostScheduleTools } = await import(pathToFileURL(staged.stageFile(resolve('src/plugins/weftmate-personal-schedules.mjs'))).href);
  const { validateJsonSchemaValue } = await import(new URL('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-tools/lib/index.js', import.meta.url).href);
  const rawNative = await import(new URL('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-schedule/lib/index.js', import.meta.url).href);

  // In-memory Host ScheduleService matching DSH 0.2.2 ScheduleService API (no foldScheduleEvents, no schedule/change events).
  const hostTasks = new Map<string, any>();
  const edits: any[] = [];
  let seqId = 0;
  const hostScheduleService = {
    async create(req: any) {
      const id = rawNative.ScheduleId(`schedule-host-${++seqId}`);
      const record = req.timing.kind === 'at'
        ? rawNative.createAtScheduleRecord(id, req.prompt, req.timing.at, now, req.title)
        : req.timing.kind === 'after'
          ? rawNative.createAfterScheduleRecord(id, req.prompt, req.timing.after_seconds, now, req.title)
          : rawNative.createEveryScheduleRecord(id, req.prompt, req.timing.every_seconds, now, req.title);
      const entry = { ...record, target: req.target, status: 'active' };
      hostTasks.set(id, entry);
      return entry;
    },
    async view({ id }: any) {
      return hostTasks.get(id) ?? { id, code: 'schedule_not_found' };
    },
    async edit(req: any) {
      edits.push(req);
      if (req.action === 'delete') {
        const existed = hostTasks.delete(req.id);
        return existed ? { id: req.id, deleted: true } : { id: req.id, code: 'schedule_not_found' };
      }
      return { id: req.id, code: 'schedule_not_found' };
    },
  };

  const events: any[] = [];
  const definitions = new Map<string, any>();
  const tools = {
    register(def: any) { definitions.set(def.name, def); return () => definitions.delete(def.name); },
    get(name: string) { return definitions.get(name); },
  };
  const agent: any = {
    id: 'session-personal-1',
    ctx: { tools },
    session: {
      id: 'session-personal-1',
      header: { agentPreset: 'personal-remote', seedLength: 0 },
      events,
      append(type: string, data: unknown) { const event = { type, data, seq: events.length }; events.push(event); return event; },
    },
  };
  const ctx: any = {
    tools,
    sessions: { flush: async () => true },
    get: (name: string) => name === 'schedule' ? hostScheduleService : undefined,
  };

  registerHostScheduleTools(ctx, agent, rawNative);
  assert.ok(definitions.has('schedule_create'));
  assert.ok(definitions.has('schedule_list'));
  assert.ok(definitions.has('schedule_delete'));

  // Verify presentPersonalPrompt projects local object `at` schema cleanly for the model.
  const presented = presentPersonalPrompt({ sections: [], tools: [definitions.get('schedule_create')] }, new Set(['schedule_create']), { directTools: true });
  const modelCreate = presented.tools.find((row: any) => row.name === 'schedule_create');
  assert.ok(modelCreate);
  const dailyPrompt = JSON.stringify({ weftmate: 1, kind: 'reminder', text: '吃药', repeat: { kind: 'daily', time: '08:20:00' } });
  const createArgs = { prompt: dailyPrompt, at: { date: '2026-12-12', time: '08:20:00', time_zone: 'Asia/Shanghai' } };
  assert.deepEqual(validateJsonSchemaValue(modelCreate.parameters, createArgs), []);
  assert.ok(validateJsonSchemaValue(modelCreate.parameters, { prompt: dailyPrompt, at: JSON.stringify(createArgs.at) }).length > 0);

  const manager = await createNativeScheduleManager({
    ctx,
    native: { ...rawNative, createUserMessage },
    file: join(root, 'personal-schedules.json'),
    request: async () => ({ timeZone: 'Asia/Shanghai', approvalMode: 'ask' }),
    clock: () => now,
  });
  manager.bindNativeTools(agent);
  installAccountScheduleDelete(tools, agent, async () => { throw new Error('must use native delete primitive'); });

  const created = await definitions.get('schedule_create').execute(createArgs, { agent, signal: new AbortController().signal });
  assert.equal(created.id, 'schedule-host-1');
  assert.equal(created.scheduledAt, '2026-12-12T00:20:00.000Z');
  assert.equal(hostTasks.size, 1);
  await manager.register(agent, created, 'user-receipt-1');

  // Fire at 08:20 via DSH 0.2.2 [SCHEDULE REMINDER] wake message (no schedule/change session event).
  now = Date.parse('2026-12-12T00:20:00.000Z');
  t.mock.timers.setTime(now);
  hostTasks.get('schedule-host-1').status = 'ended';
  const wakeMessage = {
    id: 'wake-msg-1',
    source: { kind: 'schedule' },
    content: [{ type: 'text', text: rawNative.renderReminderFraming(created) }],
  };
  await manager.due(agent, [wakeMessage]);
  await manager.due(agent, [wakeMessage]); // Idempotent on duplicate delivery

  const notices = await manager.manage(agent, 'notifications');
  assert.equal(notices.items.length, 1);
  assert.match(notices.items[0].text, /提醒：吃药/);
  const listed = await manager.manage(agent, 'list');
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].state, 'scheduled');
  assert.equal(listed.items[0].nextRunAt, '2026-12-13T00:20:00.000Z', 'daily reminder automatically renewed for tomorrow 08:20');
  assert.equal(hostTasks.size, 1, 'ended task deleted and next occurrence armed in Host ScheduleService');
  assert.ok(hostTasks.has('schedule-host-2'));

  // Pause must actually delete the armed task from Host ScheduleService!
  await manager.manage(agent, 'pause', listed.items[0].id);
  assert.equal(hostTasks.size, 0, 'pausing removes the armed task from Host ScheduleService');
  assert.ok(edits.some(e => e.action === 'delete' && e.id === 'schedule-host-2'));

  // Resume re-arms in Host ScheduleService; delete removes it again.
  await manager.manage(agent, 'resume', listed.items[0].id);
  assert.equal(hostTasks.size, 1);
  await manager.manage(agent, 'delete', listed.items[0].id);
  assert.equal(hostTasks.size, 0);
  await manager.close();
});

test('schedule_create supports 60s intervals, RFC 5545 rrule, and target=new/new_once with cross-session adoption', nativeFixture, async t => {
  const root = await mkdtemp(join(tmpdir(), 'weft-schedule-advanced-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = Date.parse('2026-12-12T00:18:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now });

  // 60s interval repeat is allowed in scheduleContent; <60s still rejected.
  assert.equal(scheduleContent(JSON.stringify({ weftmate: 1, kind: 'task', text: '巡检', repeat: { kind: 'interval', seconds: 60 } })).repeat.seconds, 60);
  assert.throws(() => scheduleContent(JSON.stringify({ weftmate: 1, kind: 'task', text: '过快', repeat: { kind: 'interval', seconds: 30 } })), { code: 'INVALID_REQUEST' });

  const staged = stagePersonalPlugins(join(root, 'staged'));
  const { registerHostScheduleTools } = await import(pathToFileURL(staged.stageFile(resolve('src/plugins/weftmate-personal-schedules.mjs'))).href);
  const rawNative = await import(new URL('../vendor/dsh-runtime/node_modules/@deepseek-ai/dsh-schedule/lib/index.js', import.meta.url).href);

  const createdReqs: any[] = [];
  const hostTasks = new Map<string, any>();
  let seqId = 0;
  const hostScheduleService = {
    async create(req: any) {
      createdReqs.push(req);
      const id = rawNative.ScheduleId(`schedule-adv-${++seqId}`);
      const record = req.timing.kind === 'rrule'
        ? { id, kind: 'rrule', title: req.title, prompt: req.prompt, rrule: req.timing.rrule, scheduledAt: '2026-12-12T00:20:00.000Z' }
        : rawNative.createEveryScheduleRecord(id, req.prompt, req.timing.every_seconds, now, req.title);
      const entry = { ...record, target: req.target, status: 'active' };
      hostTasks.set(id, entry);
      return entry;
    },
    async view({ id }: any) { return hostTasks.get(id) ?? { id, code: 'schedule_not_found' }; },
    async edit(req: any) {
      if (req.action === 'delete') { hostTasks.delete(req.id); return { id: req.id, deleted: true }; }
      return { id: req.id, code: 'schedule_not_found' };
    },
  };

  const definitions = new Map<string, any>();
  const tools = {
    register(def: any) { definitions.set(def.name, def); return () => definitions.delete(def.name); },
    get(name: string) { return definitions.get(name); },
  };
  const makeAgent = (id: string) => {
    const events: any[] = [];
    return {
      id,
      ctx: { tools },
      session: {
        id,
        header: { agentPreset: 'personal-remote', cwd: 'C:\\synthetic\\work', seedLength: 0 },
        events,
        append(type: string, data: unknown) { const event = { type, data, seq: events.length }; events.push(event); return event; },
      },
    };
  };
  const originAgent: any = makeAgent('session-origin-1');
  const newAgent: any = makeAgent('session-new-1');
  const ctx: any = { tools, sessions: { flush: async () => true }, get: (name: string) => name === 'schedule' ? hostScheduleService : undefined };

  registerHostScheduleTools(ctx, originAgent, rawNative);
  const ipcCalls: any[] = [];
  const manager = await createNativeScheduleManager({
    ctx,
    native: { ...rawNative, createUserMessage },
    file: join(root, 'personal-schedules.json'),
    request: async (input: any) => {
      ipcCalls.push(input);
      if (input.action === 'context') return { timeZone: 'Asia/Shanghai', approvalMode: 'auto' };
      if (input.action === 'execute') return { accepted: true, commandId: 'cmd-new-1' };
      return { adopted: true };
    },
    clock: () => now,
  });
  manager.bindNativeTools(originAgent);

  // Create rrule task targeting a fresh new session on every run.
  const rrulePrompt = JSON.stringify({ weftmate: 1, kind: 'task', text: '每日写日报' });
  const created = await definitions.get('schedule_create').execute({
    prompt: rrulePrompt,
    rrule: 'DTSTART;TZID=Asia/Shanghai:20261212T082000\nRRULE:FREQ=DAILY',
    target: 'new',
    title: '每日日报',
  }, { agent: originAgent, signal: new AbortController().signal });
  assert.equal(createdReqs[0].timing.kind, 'rrule');
  assert.deepEqual(createdReqs[0].target, { kind: 'new', create: { cwd: 'C:\\synthetic\\work', agentPreset: 'personal-remote' } });
  await manager.register(originAgent, created, 'origin-receipt-1');

  // DSH fires the rrule task in a brand-new session and advances scheduledAt to tomorrow.
  now = Date.parse('2026-12-12T00:20:00.000Z');
  t.mock.timers.setTime(now);
  hostTasks.get(created.id).scheduledAt = '2026-12-13T00:20:00.000Z';
  const wakeMessage = {
    id: 'wake-new-1',
    source: { kind: 'schedule' },
    content: [{ type: 'text', text: rawNative.renderReminderFraming(created) }],
  };
  await manager.due(newAgent, [wakeMessage]);

  assert.ok(ipcCalls.some(c => c.action === 'adopt_session' && c.sessionId === 'session-new-1' && c.originSessionId === 'session-origin-1'));
  assert.ok(ipcCalls.some(c => c.action === 'execute' && c.sessionId === 'session-new-1' && c.originSessionId === 'session-origin-1' && c.sourceReceiptId === 'origin-receipt-1'));
  const listed = await manager.manage(originAgent, 'list');
  assert.equal(listed.items[0].nextRunAt, '2026-12-13T00:20:00.000Z', 'rrule retains DSH advanced nextRunAt');
  assert.equal(listed.items[0].target, 'new');
  await manager.close();

  // Verify createScheduleOperations.handleRuntime adopts the new session under the origin owner and dispatches into it.
  const adoptedBackendCalls: any[] = [];
  const scheduledCommands: any[] = [];
  const account: any = {
    ownerId: 'owner-1',
    hostId: 'host-1',
    defaultApprovalMode: 'auto',
    projects: { 'proj-1': { projectId: 'proj-1', revision: 3, revoked: false } },
    devices: { 'dev-1': { authEpoch: 1, scopes: ['sessions:read', 'commands:write'], revoked: false } },
    sessions: {
      'session-origin-1': { ownerId: 'owner-1', origin: 'personal-remote', modelProfileId: 'model-a', projectId: 'proj-1', projectRevision: 3, mode: 'work', approvalMode: 'allow-all' },
      'session-unrelated': { ownerId: 'owner-1', origin: 'personal-remote', modelProfileId: 'model-a', mode: 'chat', approvalMode: 'auto' },
    },
    commands: {
      'cmd-origin': { commandId: 'cmd-origin', ownerId: 'owner-1', kind: 'session.message', sessionId: 'session-origin-1', receiptId: 'origin-receipt-1', state: 'accepted_by_dsh', sourceDeviceId: 'dev-1', sourceAuthEpoch: 1, requestId: 'req-origin', createdAt: '2026-12-12T00:18:00.000Z' },
    },
  };
  const ops = createScheduleOperations({
    sessionOperations: { ownerForSession: (sid: string) => account.sessions[sid] ? { ownerId: 'owner-1' } : null },
    hostOwner: () => true,
    accountState: () => account,
    usage: { settings: () => ({ timeZone: 'Asia/Shanghai' }) },
    timestamp: () => now,
    serial: async (fn: any) => fn(),
    mutate: async (_owner: string, fn: any) => fn(account),
    schedule: (ownerId: string, commandId: string) => scheduledCommands.push({ ownerId, commandId }),
    backend: {
      adoptSession: async (args: any) => { adoptedBackendCalls.push(args); return { sessionId: args.sessionId, modelProfileId: args.modelProfileId }; },
    },
  });
  const execResult = await ops.handleRuntime({
    action: 'execute',
    sessionId: 'session-new-1',
    originSessionId: 'session-origin-1',
    title: '每日写日报',
    text: '现在执行定时任务：每日写日报',
    deliveryId: 'deliv-new-1',
    sourceReceiptId: 'origin-receipt-1',
  });
  assert.equal(execResult.accepted, true);
  assert.equal(adoptedBackendCalls.length, 1);
  assert.equal(adoptedBackendCalls[0].modelProfileId, 'model-a');
  assert.equal(account.sessions['session-new-1'].modelProfileId, 'model-a');
  assert.equal(account.sessions['session-new-1'].projectId, 'proj-1');
  assert.equal(account.sessions['session-new-1'].projectRevision, 3);
  assert.equal(account.sessions['session-new-1'].parentSessionId, 'session-origin-1');
  assert.equal(account.sessions['session-new-1'].approvalMode, 'allow-all');
  assert.equal(scheduledCommands.length, 1);
  const queuedCmd = account.commands[execResult.commandId];
  assert.equal(queuedCmd.sessionId, 'session-new-1');
  assert.equal(scheduledCommandSource(account, queuedCmd), true, 'cross-session adopted scheduled command passes store authorization');
  assert.equal(scheduledCommandSource(account, { ...queuedCmd, sessionId: 'session-unrelated' }), false, 'unrelated session cannot borrow origin schedule authorization');
});
