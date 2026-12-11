// 保护：忙时点击的去向、独立草稿与旧回执，防止消息重复或被送往另一段对话。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { contextUsage, createDshSessionAdapter } from '../src/runtime/dsh-adapter/sessions.mjs'
import { desktopScript, desktopScriptPaths } from './helpers/desktop-ui-source.mjs'
import {uiCoreAssets,uiCorePresentationAssets} from '../src/ui-core/manifest.mjs'
const featurePaths=new Set(uiCoreAssets.map(name=>`ui-core/${name}`))
const browserPaths=desktopScriptPaths().filter(path=>path.startsWith('ui-core/'))
assert.deepEqual(browserPaths.filter(path=>!featurePaths.has(path)),uiCorePresentationAssets.map(name=>`ui-core/${name}`),
  'only the explicit shared presentation assets may sit outside the DOM-free feature layer')
const paths = browserPaths.filter(path => featurePaths.has(path))
const source = paths.map(desktopScript).join('\n;\n')
const response = (body: object, status = 200) => ({ ok: status < 400, status, json: async () => body })
function fixture(read: (path: string, options: any) => any = () => response({})) {
  const values = new Map<string, string>(), requests: Array<{ path: string; options: any }> = [], paints: Array<{ name: string; args: any[] }> = []
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
  const effects = new Proxy({}, { get: (_target, name: string) => (...args: any[]) => { paints.push({ name, args }); return name === 'readMessageDraft' ? '' : name === 'acceptApprovalRisk' ? true : undefined } })
  let counter = 0
  const environment = { fetch: async (path: string, options: any = {}) => { requests.push({ path, options }); return read(path, options) }, storage,
    crypto: { randomUUID: () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}` } }
  const context = { AbortController, AbortSignal, URL, URLSearchParams, TextEncoder, Blob, DOMException, Intl, setTimeout, clearTimeout, setInterval, clearInterval }
  runInNewContext(source + '\n;' + readFileSync(new URL('../src/ui-core/adapters/mobile.js', import.meta.url), 'utf8'), context)
  const api = (context as any).WeftUiCore, core = api.create({ effects, ...environment })
  Object.assign(core.state, { csrfToken: 'synthetic-csrf', account: { ownerId: 'owner-test', username: 'Synthetic' }, ownerId: 'owner-test', device: { id: 'device-test' }, hostId: 'host-test', online: true,
    currentView: 'assistant', selectedSessionId: 'session-test', models: [{ id: 'local', name: '合成模型', configured: true }], modelProfileId: 'local', sessions: [{ sessionId: 'session-test', running: false, sendAvailable: true }], capabilities: { chat: { available: true } } })
  return { core, api, effects, environment, requests, paints, values }
}

test('single status: normal chat command receipts update locks without painting a bottom notice', () => {
  for (const kind of ['session.create', 'session.side.create', 'session.message', 'session.cancel']) {
    const f = fixture(); f.core.creatingOptimisticSession = true;
    for (const state of ['pending', 'dispatching', 'accepted_by_dsh']) {
      const requestId = `synthetic-${kind}`;
      f.core.rememberMarker({ kind, requestId });
      f.core.updateFromCommand({ kind, requestId, commandId: 'synthetic-command', sessionId: 'session-test', state });
      assert.equal(f.core.state.unresolvedSubmission, state !== 'accepted_by_dsh');
    }
    assert.deepEqual(f.paints.filter(row => row.name === 'paintOperation'), [], kind);
  }
});

test('single status: an active chat POST is not treated as a missing receipt', async () => {
  let release!: (value: any) => void;
  const post = new Promise(resolve => { release = resolve; });
  const f = fixture((_path, options) => options.method === 'POST' ? post : response({ error: { code: 'NOT_FOUND' } }, 404));
  f.core.creatingOptimisticSession = true; f.core.refreshTasks = async () => {};
  f.core.refreshHistory = async () => f.core.historyReadResult('unchanged');
  const sending = f.core.submitCommand('session.create', { modelProfileId: 'local' }, null, 'synthetic-post');
  await f.core.refreshLiveConversation();
  assert.equal(f.requests.filter(row => row.options.method !== 'POST').length, 0);
  assert.deepEqual(f.paints.filter(row => row.name === 'paintOperation'), []);
  release(response({ command: { kind: 'session.create', requestId: 'synthetic-post', commandId: 'synthetic-command', sessionId: 'session-test', state: 'accepted_by_dsh' } }));
  await sending;
  assert.deepEqual(f.paints.filter(row => row.name === 'paintOperation'), []);
});

test('single status: genuine failure and uncertain receipts retain feedback and recovery clears it', () => {
  for (const state of ['failed', 'rejected', 'uncertain']) {
    const f = fixture(), requestId = 'synthetic-error';
    f.core.rememberMarker({ kind: 'session.message', requestId });
    f.core.updateFromCommand({ kind: 'session.message', requestId, commandId: 'synthetic-command', sessionId: 'session-test', state });
    assert.ok(f.paints.some(row => row.name === 'paintOperation' && row.args[0]));
    if (state === 'uncertain') {
      assert.ok(f.core.state.reviewableRequests.has(requestId));
      f.core.updateFromCommand({ kind: 'session.message', requestId, commandId: 'synthetic-command', sessionId: 'session-test', state: 'accepted_by_dsh' });
      assert.equal(f.core.state.unresolvedSubmission, false);
      assert.equal(f.core.state.reviewRequestId, null);
      assert.ok(f.paints.some(row => row.name === 'clearOperation'));
    }
  }
});

test('single status: a failed POST still reports the uncertain delivery without resending', async () => {
  const f = fixture((_path, options) => { if (options.method === 'POST') throw Error('synthetic disconnect'); return response({ error: { code: 'NOT_FOUND' } }, 404); });
  await f.core.submitCommand('session.message', { text: '合成消息' }, 'session-test', 'synthetic-uncertain');
  assert.equal(f.requests.filter(row => row.options.method === 'POST').length, 1);
  assert.ok(f.paints.some(row => row.name === 'paintOperation' && row.args[0]));
  assert.ok(f.core.state.reviewableRequests.has('synthetic-uncertain'));
});

test('single status: non-chat operations still use their shared feedback outlet', () => {
  const f = fixture();
  f.core.rememberMarker({ kind: 'desktop.open_app', requestId: 'synthetic-desktop' });
  f.core.updateFromCommand({ kind: 'desktop.open_app', requestId: 'synthetic-desktop', commandId: 'synthetic-command', state: 'dispatching' });
  assert.ok(f.paints.some(row=>row.name==='paintOperation' && row.args[0]));
});

test('single status: a cancel POST keeps earlier uncertainty locked until its real receipt', async () => {
  let release!: (value: any) => void;
  const post = new Promise(resolve => { release = resolve; });
  const f = fixture(() => post); f.core.refreshTasks = async () => {};
  f.core.operation('合成停止结果尚未确认', true, 'synthetic-cancel');
  const sending = f.core.submitCommand('session.cancel', { sessionId: 'session-test' }, 'session-test', 'synthetic-cancel');
  assert.equal(f.core.state.unresolvedSubmission, true);
  assert.ok(f.core.state.reviewableRequests.has('synthetic-cancel'));
  release(response({ command: { kind: 'session.cancel', requestId: 'synthetic-cancel', commandId: 'synthetic-command', sessionId: 'session-test', state: 'accepted_by_dsh' } }));
  await sending;
  assert.equal(f.core.state.unresolvedSubmission, false);
});

const cases = [
  ['chat unavailable', c => c.state.capabilities.chat.available = false],
  ['chat loading', c => c.state.capabilities.chat = {}],
  ['session read only', c => c.state.sessions[0].sendAvailable = false],
  ['offline', c => c.state.online = false],
  ['model missing', c => {c.state.models = []; c.state.modelProfileId = null}],
  ['empty message', () => {}],
];
for (const [name, block] of cases) {
  test(`FIX-32 session send explains ${name} without clearing the draft`, async () => {
    const f = fixture();
    block(f.core);
    const text = name === 'empty message' ? '' : '合成草稿';
    const view = f.core.composerState(text);
    await f.core.sendDraft(text);
    assert.equal(f.requests.filter(r=>r.options.method==='POST').length,0);
    assert.ok(view.sendDisabled || f.paints.some(p=>p.name==='toast'&&typeof p.args[0]==='string'&&p.args[0]), 'disabled or visible feedback');
    assert.ok(f.paints.some(p=>p.name==='toast'&&typeof p.args[0]==='string'&&p.args[0]), 'stale enabled click and keyboard entry both receive a reason');
    assert.equal(f.paints.some(p=>p.name==='clearMessageDraft'),false);
  });
}

test('FIX-32 repeated pending text is visible and disabled',async()=>{
  const f=fixture();f.core.beginOptimistic({sessionId:'session-test',requestId:'pending',text:'合成草稿'});
  assert.equal(f.core.composerState('合成草稿').sendDisabled,true);await f.core.sendDraft('合成草稿');
  assert.ok(f.paints.some(p=>p.name==='toast'));assert.equal(f.requests.length,0);
});

test('FIX-32 the old main chat explains it is read-only without sending',async()=>{
 const f=fixture();Object.assign(f.core.state,{mainChat:{chatId:'main'},selectedChatId:'main',activeChatSource:'desktop'});
 assert.equal(f.core.composerState('保留的草稿').sendDisabled,true);await f.core.sendDraft('保留的草稿');
 assert.ok(f.paints.some(p=>p.name==='toast'&&/旧主对话只能查看/.test(p.args[0])));assert.equal(f.requests.length,0);
});

test('a busy conversation accepts only its first click and sends the captured text once after release',async()=>{
 for(const flag of ['approvalModeSaving','sessionSelecting','folderRegistering','submitting','attachmentUpload','unresolvedSubmission']){
   const {core}=fixture(), sent:any[]=[];
   core.submitCommand=async(kind,fields,session,id)=>{sent.push({kind,fields,session,id});return {requestId:id,state:'accepted_by_dsh'}};
   core.refreshHistory=async()=>{};
   if(flag==='folderRegistering')core.folderMutationPending=()=>core.state[flag];
   core.state[flag]={};const first=await core.sendDraft('先发这条');
   assert.equal(first.waiting,true,flag);assert.equal(core.composerState('下一条草稿').sendDisabled,true);
   await core.sendDraft('下一条草稿');assert.equal(sent.length,0);
   core.state[flag]=null;core.refreshHeld();core.refreshHeld();
   await new Promise(done=>setImmediate(done));
   assert.deepEqual(sent.map(r=>[r.fields.text,r.session,r.id]),[['先发这条','session-test',first.requestId]],flag);
 }
});
test('a delayed model save that fails, or a changed account, device, session or network cannot release the original message',async()=>{
 for (const change of ['save failed','owner','device','host','session','offline']){
   let finish;const gate=new Promise(done=>finish=done);
   const f=fixture(path=>path.endsWith('/thinking')?gate:response({})),c=f.core;
   c.state.models[0].deepThinking={supported:true};
   const save=c.setDeepThinking(true);const first=await c.sendDraft('可取回');assert.equal(first.waiting,true);
   if(change==='owner') {c.state.ownerId='different';c.state.identityGeneration++;}
   if(change==='device')c.state.device={id:'different'};
   if(change==='host')c.state.hostId='other-host';
   if(change==='session'){c.state.selectedSessionId='other-session';c.state.sessions=[];}
   if(change==='offline')c.state.online=false;
   c.refreshHeld();finish(change==='save failed'?response({},500):response({enabled:true}));await save;
   let slot=c.heldDraft();if(change==='owner'){assert.equal(slot,undefined);c.state.ownerId='owner-test';slot=c.heldDraft();}
   assert.equal(slot.waiting,false,change);assert.equal(slot.text,'可取回');
   assert.equal(f.requests.some(r=>r.options.method==='POST'),false);
   c.reclaimDraft(first.requestId);assert.ok(f.paints.some(p=>p.name==='restoreMainChatDraft'&&p.args[0]==='可取回'));assert.equal(c.heldDraft(),undefined);
 }
});
test('a held click looks up the old receipt and never posts while its outcome is unknown',async()=>{
 let settle;const gate=new Promise(done=>settle=done);const f=fixture(path=>path.includes('/by-request/')?gate:response({})),c=f.core;
 c.rememberMarker({requestId:'previous',kind:'session.message',sessionId:'session-test'});c.trackRequestState(true,'previous');
 const sent:any[]=[];c.submitCommand=async(...args)=>{sent.push(args);};const first=await c.sendDraft('等核对');
 assert.ok(f.requests.some(r=>r.path.endsWith('/commands/by-request/previous')));assert.equal(c.heldDraft().waiting,true);assert.equal(sent.length,0);
 settle(response({command:{kind:'session.message',requestId:'previous',commandId:'old',state:'accepted_by_dsh',sessionId:'session-test'}}));
 await new Promise(done=>setImmediate(done));c.composerState('');await new Promise(done=>setImmediate(done));
 assert.equal(sent.length,1);assert.equal(sent[0][3],first.requestId);
});

test('two open conversations keep separate slots and release only to their original sessions',async()=>{
 const {core:c}=fixture();c.state.sessions.push({sessionId:'second',sendAvailable:true});
 const sent:any[]=[];c.submitCommand=async(_kind,fields,_session,id)=>{sent.push([fields.sessionId,fields.text,id]);};
 c.state.submitting=true;const a=await c.sendDraft('第一段');c.state.selectedSessionId='second';
 assert.equal(c.heldDraft(),undefined);const b=await c.sendDraft('第二段');
 c.state.submitting=false;c.refreshHeld();await new Promise(done=>setImmediate(done));
 assert.deepEqual(sent,[['second','第二段',b.requestId]]);
 c.state.selectedSessionId='session-test';c.refreshHeld();await new Promise(done=>setImmediate(done));
 assert.deepEqual(sent,[['second','第二段',b.requestId],['session-test','第一段',a.requestId]]);
});

test('a click during selection keeps the visible draft with the conversation it came from',async()=>{
 const {core:c}=fixture(),sent:any[]=[];
 c.state.sessions.push({sessionId:'second',sendAvailable:true});
 let finish;const gate=new Promise(done=>finish=done);
 c.selectNativeSession=async id=>{c.state.selectedSessionId=id;if(id==='second')await gate;};
 c.submitCommand=async(_kind,fields,_session,id)=>{sent.push([fields.sessionId,fields.text,id]);};
 const changing=c.selectSession('second');assert.equal(c.state.sessionSelecting,true);
 const first=await c.sendDraft('先前对话输入的文字');assert.equal(first.waiting,true);
 finish();await changing;c.composerState('');await new Promise(done=>setImmediate(done));assert.equal(sent.length,0);
 await c.selectSession('session-test');c.composerState('');await new Promise(done=>setImmediate(done));
 assert.deepEqual(sent,[['session-test','先前对话输入的文字',first.requestId]]);
});


test('composer reads never release or invalidate held drafts; explicit actions do', async () => {
  const {core:c,paints}=fixture(), sent:any[]=[];
  c.submitCommand=async(...args)=>{sent.push(args);};
  c.state.submitting=true;await c.sendDraft('纯读取草稿');
  c.state.submitting=false;
  const before=JSON.stringify(c.state), painted=paints.length;
  for(let i=0;i<3;i++){assert.equal(c.heldDraft().waiting,true);c.composerState('');}
  await new Promise(done=>setImmediate(done));
  assert.equal(JSON.stringify(c.state),before);assert.equal(paints.length,painted);assert.equal(sent.length,0);
  c.refreshHeld();c.refreshHeld();await new Promise(done=>setImmediate(done));assert.equal(sent.length,1);

  const f=fixture();f.core.state.submitting=true;await f.core.sendDraft('离线保留');
  f.core.state.online=false;
  f.core.composerState('');assert.equal(f.core.heldDraft().waiting,true);
  f.core.setOnline(false);assert.equal(f.core.heldDraft().waiting,false);
});

test('mobile adapter wraps the shared blocker and preserves gateway messages', async () => {
  const f=fixture(),state:any={loggedIn:true};
  f.api.factories.mobile(f.core,f.effects,{...f.environment,mobileState:state});
  for(const [flag,reason] of [
    ['transitionPending','正在恢复账号与对话，消息仍在草稿里。'],
    ['restorePending','正在恢复账号与对话，消息仍在草稿里。'],
    ['modelSwitching','正在切换模型，消息仍在草稿里。'],
    ['sharedOutboxLoading','手机的原请求仍在核对，消息仍在草稿里。'],
    ['sharedPending','手机的原请求仍在核对，消息仍在草稿里。'],
    ['linkedPending','手机的原请求仍在核对，消息仍在草稿里。']]){
    state[flag]=true;assert.equal(f.core.sendBlocker('草稿'),reason);
    assert.equal(f.core.composerState('草稿').sendDisabled,true);
    assert.equal((await f.core.sendDraft('草稿')).reason,reason);state[flag]=false;
  }
  state.loggedIn=false;assert.equal(f.core.sendBlocker('草稿'),'请先登录，再发送消息。');
  state.loggedIn=true;assert.equal(f.core.sendBlocker('草稿'),'');
  assert.equal(f.requests.length,0);
  const native=fixture();native.api.factories.mobile(native.core,native.effects,{...native.environment,mobileState:{loggedIn:true,transitionPending:true},nativeMobile:true});
  assert.equal(native.core.sendBlocker('草稿'),'');
});


test('scoped approval and upload locks only hold their own conversation', async () => {
  for(const [flag,scope] of [
    ['approvalModeSaving',{sessionId:'other'}],
    ['approvalModeSaving',{chatId:'other'}],
    ['approvalModeSaving',{draftId:'other'}],
    ['attachmentUpload',{key:'other'}]
  ] as const){
    const {core:c}=fixture();c.state[flag]=scope;
    assert.equal(c.composerState('draft').mayHold,false);
    c.state[flag]=flag==='attachmentUpload'?{key:c.attachmentDraftKey()}:{sessionId:c.state.selectedSessionId};
    assert.equal(c.composerState('draft').mayHold,true);
    c.state[flag]={};assert.equal(c.composerState('draft').mayHold,true);
  }
});

test('new conversation requests creationReceipt on session.create and chains session.message immediately', async () => {
  const apiCalls: Array<{ path: string; options: any }> = [];
  const f = fixture();
  f.core.state.personalCapabilities = { creationReceipt: 1 };
  f.core.refreshSessions = async () => {};
  f.core.refreshTasks = async () => {};
  f.core.refreshHistory = async () => f.core.historyReadResult('unchanged');
  f.core.refreshNewConversationApprovalMode = async () => {};
  f.core.selectSession = async (id: string) => { f.core.state.selectedSessionId = id; f.core.state.newConversation = false; };
  f.core.accessApi = async (path: string, options: any = {}) => {
    apiCalls.push({ path, options });
    if (path === '/commands' && options.body?.kind === 'session.create') {
      return { command: { commandId: 'cmd-create', requestId: options.body.requestId, kind: 'session.create', sessionId: 'session-created', state: 'accepted_by_dsh' } };
    }
    if (path === '/commands' && options.body?.kind === 'session.message') {
      return { command: { commandId: 'cmd-msg', requestId: options.body.requestId, kind: 'session.message', sessionId: options.body.sessionId, state: 'accepted_by_dsh', receiptId: 'rcpt-1' } };
    }
    return {};
  };
  f.core.startNewConversation();
  await f.core.sendDraft('设置一个定时提醒');
  const posts = apiCalls.filter(call => call.path === '/commands' && call.options.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].options.body.kind, 'session.create');
  assert.equal(posts[0].options.body.waitForReceipt, true);
  assert.equal(posts[0].options.timeoutMs, 45000);
  assert.equal(posts[1].options.body.kind, 'session.message');
  assert.equal(posts[1].options.body.sessionId, 'session-created');
  assert.equal(f.core.state.unresolvedSubmission, false);
  assert.equal(f.core.optimisticMessages()[0]?.status, 'accepted');
});

test('startNewConversation aborts prior history wait and pending session.create is never starved or locked by liveRefreshing', async () => {
  let creationAccepted = false;
  let createRequestId = '';
  const postedKinds: string[] = [];
  const f = fixture((path, options) => {
    if (path.endsWith('/commands') && options.method === 'POST') {
      const body = JSON.parse(options.body);
      postedKinds.push(body.kind);
      if (body.kind === 'session.create') {
        createRequestId = body.requestId;
        return response({ command: { commandId: 'cmd-create', requestId: body.requestId, kind: 'session.create', state: 'pending' } });
      }
      if (body.kind === 'session.message') {
        return response({ command: { commandId: 'cmd-msg', requestId: body.requestId, kind: 'session.message', sessionId: body.sessionId, state: 'accepted_by_dsh', receiptId: 'rcpt-2' } });
      }
    }
    if (path.includes('/commands/by-request/')) {
      return response({ command: creationAccepted
        ? { commandId: 'cmd-create', requestId: createRequestId, kind: 'session.create', sessionId: 'session-late', state: 'accepted_by_dsh' }
        : { commandId: 'cmd-create', requestId: createRequestId, kind: 'session.create', state: 'pending' } });
    }
    return response({});
  });
  f.core.refreshSessions = async () => {};
  f.core.refreshTasks = async () => {};
  f.core.refreshNewConversationApprovalMode = async () => {};
  f.core.selectSession = async (id: string) => { f.core.state.selectedSessionId = id; f.core.state.newConversation = false; };

  const previousWait = new AbortController();
  f.core.historyWaitAbort = previousWait;
  f.core.startNewConversation();
  assert.equal(previousWait.signal.aborted, true, 'starting a new conversation must cancel any prior history long-poll');

  await f.core.sendDraft('异步建会话后的首条消息');
  assert.deepEqual(postedKinds, ['session.create']);
  assert.equal(f.core.state.unresolvedSubmission, true);

  // Simulate an active 30s history long-poll holding liveRefreshing = true.
  let releaseLongPoll!: () => void;
  const longPoll = new Promise(resolve => { releaseLongPoll = () => resolve(f.core.historyReadResult('unchanged')); });
  f.core.refreshHistory = () => longPoll;
  const liveInFlight = f.core.refreshLiveConversation();
  assert.equal(f.core.state.liveRefreshing, true);
  // Let the initial in-flight marker lookup (still pending) settle while the 30s long-poll remains hung.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.core.state.liveRefreshing, true);

  // Now the creation completes on the backend while liveRefreshing is still true.
  creationAccepted = true;
  // Also make refreshHistory synchronous once message is accepted so deliverOptimistic completes cleanly.
  f.core.refreshHistory = async () => f.core.historyReadResult('unchanged');
  await f.core.refreshLiveConversation();
  for (let i = 0; i < 20 && f.core.optimisticMessages()[0]?.status !== 'accepted'; i++) await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(postedKinds, ['session.create', 'session.message']);
  assert.equal(f.core.state.selectedSessionId, 'session-late');
  assert.equal(f.core.state.unresolvedSubmission, false);
  assert.equal(f.core.optimisticMessages()[0]?.status, 'accepted');
  releaseLongPoll();
  await liveInFlight;
});

test('selectNativeSession syncs composer model, turn.ended clears stale sidebar spinner, and session.cancel refreshes state', async () => {
  const f = fixture((path, options) => {
    if (path.endsWith('/commands') && options.method === 'POST') {
      const body = JSON.parse(options.body);
      return response({ command: { commandId: 'cmd-cancel', requestId: body.requestId, kind: body.kind, sessionId: body.sessionId, state: 'accepted_by_dsh' } });
    }
    return response({ events: [], nextSeq: 0, hasMore: false });
  });
  f.core.state.models = [
    { id: 'qwen', name: 'Qwen', configured: true },
    { id: 'occamy', name: 'Occamy', configured: true },
  ];
  f.core.state.modelProfileId = 'qwen';
  f.core.state.sessions = [
    { sessionId: 's-qwen', running: false, sendAvailable: true, modelProfileId: 'qwen' },
    { sessionId: 's-occamy', running: true, processing: { phase: 'loading' }, sendAvailable: true, modelProfileId: 'occamy' },
  ];
  f.core.state.chats = [
    { chatId: 'chat-occamy', activeSessionId: 's-occamy', running: true, processing: { phase: 'loading' }, selectedModelProfileId: 'occamy' },
  ];
  let refreshedSessions = 0, refreshedHistory = 0;
  f.core.refreshSessions = async () => { refreshedSessions++; };
  f.core.refreshHistory = async () => { refreshedHistory++; return f.core.historyReadResult('unchanged'); };
  f.core.refreshTasks = async () => {};
  f.core.refreshConversationApprovals = async () => {};
  f.core.refreshConversationQuestions = async () => {};
  f.core.refreshConversationTasks = async () => {};

  await f.core.selectNativeSession('s-occamy', { restore: true });
  assert.equal(f.core.state.modelProfileId, 'occamy', 'selecting a conversation updates composer modelProfileId to that session');
  assert.ok(f.paints.some(p => p.name === 'paintModels'));

  // Clicking stop submits session.cancel -> updateFromCommand aborts history wait & refreshes sessions + history.
  const waitAbort = new AbortController();
  f.core.historyWaitAbort = waitAbort;
  await f.core.stopCurrentTurn();
  assert.equal(waitAbort.signal.aborted, true, 'session.cancel aborts active history long-poll');
  assert.ok(refreshedSessions >= 1, 'session.cancel triggers session list refresh');
  assert.ok(refreshedHistory >= 2, 'session.cancel triggers history refresh');

  // Observing turn.ended clears stale session.running and chat.running immediately and repaints sidebar.
  f.core.state.sessions[1].running = true;
  f.core.state.sessions[1].processing = { phase: 'reasoning' };
  f.core.state.chats[0].running = true;
  f.core.state.sessionSnapshotAt = '2026-12-11T08:48:00.000Z';
  const beforeRenderSessions = f.paints.filter(p => p.name === 'renderSessions').length;
  const beforeRefreshSessions = refreshedSessions;
  f.core.appendHistory([{ sessionId: 's-occamy', seq: 5, at: '2026-12-11T08:49:32.000Z', type: 'turn.ended', data: { reason: 'completed' } }]);
  assert.equal(f.core.state.sessions[1].running, false);
  assert.equal(f.core.state.sessions[1].processing, undefined);
  assert.equal(f.core.state.chats[0].running, false);
  assert.ok(f.paints.filter(p => p.name === 'renderSessions').length > beforeRenderSessions);
  assert.ok(refreshedSessions > beforeRefreshSessions);
});
