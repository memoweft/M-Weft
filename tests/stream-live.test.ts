import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { liveMessages, thinkingDuration } from '../src/runtime/dsh-adapter/live-messages.mjs';
import { nativeTimelineLog } from '../src/runtime/dsh-adapter/timeline.mjs';
import { createDshSessionAdapter } from '../src/runtime/dsh-adapter/sessions.mjs';
import { createSessionOperations } from '../src/personal-access/sessions.mjs';
import { completionStream, parseCompletion } from '../src/personal-access/next-suggestions.mjs';
import { eraseSessionMemoryArtifact } from '../src/runtime/dsh-adapter/memory-erasure.mjs';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const entry=(seq,type,data={})=>({seq,time:1700000000000+seq,type,data});
const chunk=(seq,text,step=1)=>entry(seq,'assistant/chunk',{turn:1,step,chunk:{type:'text-delta',text}});
const start=()=>[entry(0,'turn/start',{turn:1}),entry(1,'user/message',{source:{kind:'user'},content:[{type:'text',text:'hello'}]})];
const message=(seq,step,text,sourceEventSeqs)=>({...entry(seq,'assistant/message',{turn:1,step,message:{content:[{type:'text',text}]}}),sourceEventSeqs});

test('live snapshots keep native anchors, cumulative text, reasoning private and final text authoritative across tool steps',async()=>{
 const events:any[]=start();events.push(entry(2,'assistant/chunk',{turn:1,step:1,chunk:{type:'reasoning-delta',text:'PRIVATE'}}),chunk(3,'第一'),chunk(4,'段'));
 let snapshot=liveMessages(events,text=>text);assert.equal(snapshot[0].seq,2);assert.equal(snapshot[0].data.text,'第一段');assert.equal(snapshot[0].data.cursor,4);assert.doesNotMatch(JSON.stringify(snapshot),/PRIVATE/);
 events.push(message(5,1,'第一段',[2,3,4]),entry(6,'tool/call',{turn:1,name:'read_file',callId:'c',arguments:{path:'synthetic'}}),entry(7,'tool/result',{turn:1,message:{source:{callId:'c'},content:[]}}),chunk(8,'工具后',2),chunk(9,'回复',2));
 snapshot=liveMessages(events,text=>text);assert.equal(snapshot.length,1);assert.equal(snapshot[0].seq,8);assert.equal(snapshot[0].data.text,'工具后回复');
 const read:any=async()=>events;
 const adapter=createDshSessionAdapter({sessions:{list:async()=>({result:{ok:true,value:{items:[{sessionId:'s'}]}}})},events:{}},{readLog:read});
 const page=await adapter.historyPage('s',{afterSeq:7});assert.equal(page.liveEvents[0].seq,8);assert.equal(page.nextSeq,9);assert.equal((await adapter.historyPage('s',{beforeSeq:7})).liveEvents,undefined);
 events.push(message(10,2,'最终完整正文',[8,9]),entry(11,'turn/end',{turn:1,reason:{kind:'completed'}}));
 const final=await adapter.historyPage('s',{afterSeq:9});assert.equal(final.liveEvents.length,0);assert.equal(final.events.find(e=>e.type==='assistant.message').data.streamSeq,8);assert.equal(final.events.find(e=>e.type==='assistant.message').data.text,'最终完整正文');
});

test('stop/error snapshots settle without a live indicator, reconnect rebuilds exact text, retry replaces failed attempt',()=>{
 for(const reason of ['aborted','error']){
  const events:any[]=[...start(),chunk(2,'已生成'),chunk(3,'内容'),entry(4,'turn/end',{turn:1,reason:{kind:reason}})];
  assert.deepEqual(liveMessages(JSON.parse(JSON.stringify(events)),text=>text),liveMessages(events,text=>text));
  assert.equal(liveMessages(events,text=>text)[0].data.streaming,false);
 }
 const events:any[]=[...start(),chunk(2,'失败尝试'),entry(3,'assistant/chunk',{turn:1,step:1,chunk:{type:'finish',reason:{kind:'error'}}}),chunk(4,'重试正文')];
 assert.equal(liveMessages(events,text=>text)[0].data.text,'重试正文');assert.equal(liveMessages(events,text=>text)[0].seq,4);
});

test('live snapshots have no separate erasure cache and D33 rejects forgotten provenance and deleting/cleanup accounts',()=>{
 const events:any[]=[...start(),chunk(2,'ERASED_SECRET')];
 const account:any={sessions:{s:{forgottenSeqs:[]}}};
 const service=createSessionOperations({accountState:()=>account} as any);
 assert.equal(service.publicLiveEvents('owner','s',liveMessages(events,x=>x)).length,1);
 account.sessions.s.forgottenSeqs=[1];assert.equal(service.publicLiveEvents('owner','s',liveMessages(events,x=>x)).length,0);
 account.sessions.s.forgottenSeqs=[];account.memoryCleanupPending=true;assert.equal(service.publicLiveEvents('owner','s',liveMessages(events,x=>x)).length,0);
 account.memoryCleanupPending=false;account.sessions.s.deleting=true;assert.equal(service.publicLiveEvents('owner','s',liveMessages(events,x=>x)).length,0);
 assert.equal(liveMessages([],x=>x).length,0);
});

test('logical client snapshot updates deduplicate, retain presentation identity, remove on final and reset on erasure',()=>{
 const context:any={Intl};runInNewContext('globalThis.WeftUiCore={};'+readFileSync('src/ui-core/chat-window.js','utf8'),context);
 const window=context.WeftUiCore.ChatWindow.create(),ref={sessionId:'s',seq:2};
 const live=(text,cursor)=>({seq:2,eventId:'live',orderKey:'002',revision:cursor,at:'2026-10-11T00:00:00Z',sourceRef:ref,type:'assistant.delta',data:{text,cursor,streaming:true}});
 window.merge({liveEvents:[live('一',2)]});const key=window.ordered()[0].presentationKey;
 window.merge({liveEvents:[live('一二三',4)]});assert.equal(window.ordered().length,1);assert.equal(window.ordered()[0].data.text,'一二三');assert.equal(window.ordered()[0].presentationKey,key);
 const final={eventId:'final',orderKey:'005',revision:1,at:'2026-10-11T00:00:00Z',sourceRef:{sessionId:'s',seq:5},type:'assistant.message',data:{text:'完整',streamSeq:2}};
 window.merge({upserts:[final],liveEvents:[live('一',2)]});assert.equal(window.ordered().length,1);assert.equal(window.ordered()[0].data.text,'完整');assert.equal(window.ordered()[0].presentationKey,key);
 window.merge({upserts:[final],liveEvents:[]});assert.equal(window.ordered().length,1);
  window.merge({contentRevision:1});window.merge({contentRevision:2,items:[],liveEvents:[]});assert.equal(window.ordered().length,0);
});

test('late logical/legacy snapshots cannot roll back a newer body or revive a finalized message',()=>{
 const context:any={Intl};runInNewContext('globalThis.WeftUiCore={factories:{}};'+readFileSync('src/ui-core/chat-window.js','utf8')+'\n'+readFileSync('src/ui-core/messages.js','utf8'),context);
 const window=context.WeftUiCore.ChatWindow.create();
 const snapshot=text=>({seq:2,eventId:'live',orderKey:'002',revision:2,at:'2026-10-11T00:00:00Z',sourceRef:{sessionId:'s',seq:2},type:'assistant.delta',data:{text,cursor:2,streaming:true}});
 window.merge({liveRevision:2,liveEvents:[snapshot('新正文')]});window.merge({liveRevision:1,liveEvents:[snapshot('旧正文')]});assert.equal(window.ordered()[0].data.text,'新正文');
 const core:any={state:{selectedSessionId:'s',seenSeq:new Set(),historyEvents:new Map()},observeOptimistic:()=>{}},paints=[];
 const actions=context.WeftUiCore.factories.messages(core,{paintHistoryMessages:events=>paints.push(events),updateAvailability:()=>{}},{});
 actions.appendHistory([],[snapshot('新正文')],4);actions.appendHistory([],[snapshot('旧正文')],3);assert.equal(core.state.historyEvents.get(2).data.text,'新正文');
 actions.appendHistory([{seq:5,type:'assistant.message',data:{text:'最终',streamSeq:2}}],[],5);actions.appendHistory([],[snapshot('旧正文')],6);
 assert.equal(core.state.historyEvents.size,1);assert.equal(core.state.historyEvents.get(5).data.text,'最终');
});

test('completion SSE decodes split Unicode frames, observes usage, parses short text/old JSON and aborts while reading',async()=>{
 const encoder=new TextEncoder(),raw='data: '+JSON.stringify({choices:[{delta:{content:'整理成清单。'}}]})+'\r\n\r\ndata: '+JSON.stringify({usage:{completion_tokens:4}})+'\n\ndata: [DONE]\n\n';
 const bytes=encoder.encode(raw);let usage;
 const response=new Response(new ReadableStream({start(controller){for(let i=0;i<bytes.length;i+=3)controller.enqueue(bytes.slice(i,i+3));controller.close();}}));
 const text=await completionStream(response,new AbortController().signal,value=>{usage=value;});assert.equal(text,'整理成清单。');assert.equal(usage.completion_tokens,4);
 assert.equal(parseCompletion(text,'请把建议'),'整理成清单。');assert.equal(parseCompletion('{"completion":"请把建议整理成清单。"}','请把建议'),'整理成清单。');assert.equal(parseCompletion('解释\n另一行','草稿'),'');
 const controller=new AbortController();controller.abort();await assert.rejects(completionStream(new Response('data: {}\n'),controller.signal,()=>{}),{name:'AbortError'});
});

test('D33 snippet erasure removes packed native text/reasoning/tool deltas even when the phrase crosses chunk boundaries',async()=>{
 const root=await mkdtemp(join(tmpdir(),'weftmate-stream1-erase-')),file=join(root,'transcript.jsonl');
 const rows=[{type:'session',id:'s',version:1},entry(0,'turn/start',{turn:1}),entry(1,'user/message',{content:[{type:'text',text:'ERASE_THIS_PHRASE'}]}),
  {type:'text-chunks',seq0:2,time0:1,data:{turn:1,step:1,index:0,dt:[1,1],texts:['ERASE_','THIS_','PHRASE']}},
  {type:'reasoning-chunks',seq0:5,time0:4,data:{turn:1,step:1,index:1,dt:[1,1],texts:['ERASE_','THIS_','PHRASE']}},
  {type:'tool-call-chunks',seq0:8,time0:7,data:{turn:1,step:1,index:2,id:'tool',dt:[1,1],args:['ERASE_','THIS_','PHRASE']}},entry(11,'turn/end',{turn:1,reason:{kind:'aborted'}})];
 const content=rows.map(row=>JSON.stringify(row)).join('\n')+'\n';await writeFile(file,content);
 const persistence={readRaw:async()=>({meta:{id:'s'},content:await readFile(file,'utf8')}),locate:()=>({path:file}),config:{root}};
 try{const plan=await eraseSessionMemoryArtifact(persistence,'s',{sourceTexts:['ERASE_THIS_PHRASE'],prepareOnly:true});
  assert.doesNotMatch(JSON.stringify(plan),/ERASE_|THIS_|PHRASE/);
  await eraseSessionMemoryArtifact(persistence,'s',{...plan,sourceTexts:[],deleteConversationSnippets:true});
  const clean=await readFile(file,'utf8');assert.doesNotMatch(clean,/ERASE_|THIS_|PHRASE/);
  const packed=clean.trim().split('\n').map(JSON.parse).filter(row=>row.type.endsWith('-chunks'));
  assert.deepEqual(packed[0].data.texts,['','','']);assert.deepEqual(packed[2].data.args,['','','']);
 }finally{await rm(root,{recursive:true,force:true});}
});


test('STREAM-1b unchanged snapshots do not repaint; growth only paints the reply body',()=>{
 const context:any={WeftUiCore:{factories:{}}};runInNewContext(readFileSync('src/ui-core/messages.js','utf8'),context);
 let paints=0,composer=0;const core:any={state:{selectedSessionId:'s',historyEvents:new Map(),seenSeq:new Set()},observeOptimistic(){}};
 const actions=context.WeftUiCore.factories.messages(core,{paintHistoryMessages(){paints++},updateAvailability(){composer++}},{});Object.assign(core,actions);
 const snapshot=(text:string)=>({seq:2,data:{text,streaming:true,cursor:1}});
 actions.appendHistory([],[snapshot('初字')],1);assert.equal(paints,1);assert.equal(composer,1);
 for(let n=0;n<12;n++)actions.appendHistory([],[snapshot('初字')],1);
 assert.equal(paints,1);assert.equal(composer,1);
 actions.appendHistory([],[{seq:2,data:{text:'初字增字',streaming:true,cursor:2}}],2);
 assert.equal(paints,2);assert.equal(composer,1);
});

test('DSH 0.2.2 agent/assistant-stream delivers live thinking, live text, wakes waitForChange, and preserves settled streamSeq + thinkingMs',async()=>{
 const handlers=new Map<string,Array<(...args:any[])=>void>>();
 const events:any[]=start();
 const session:any={id:'s-live',header:{agentPreset:'personal-remote'},get seq(){return events.length;},snapshotEvents:()=>events};
 const ctx:any={
  on:(name:string,fn:(...args:any[])=>void)=>{if(!handlers.has(name))handlers.set(name,[]);handlers.get(name)!.push(fn);},
  get:(key:string)=>key==='sessions'?new Map([['s-live',session]]):undefined,
 };
 const emit=(name:string,...args:any[])=>{for(const fn of handlers.get(name)??[])fn(...args);};
 const readLog:any=nativeTimelineLog(ctx,{cache:false});
 const adapter=createDshSessionAdapter({sessions:{list:async()=>({result:{ok:true,value:{items:[{sessionId:'s-live'}]}}})},events:{}},{readLog});
 const agent={session};

 // Start a transient DSH 0.2.2 stream after durable seq 1.
 emit('agent/assistant-stream',{agent,frame:{type:'start',attemptId:'s-live:1',revision:1,turn:1,step:1}});
 const waiting=readLog.waitForChange('s-live',1,5000);
 emit('agent/assistant-stream',{agent,frame:{type:'chunk',attemptId:'s-live:1',revision:2,index:0,time:1700000001000,chunk:{type:'reasoning-delta',index:0,text:'先分析'}}});
 await waiting;

 let page=await adapter.historyPage('s-live',{afterSeq:1,includeThinking:true});
 assert.equal(page.liveEvents.length,1);
 assert.equal(page.liveEvents[0].seq,2);
 assert.equal(page.liveEvents[0].data.modelThinking,'先分析');
 assert.equal(page.liveEvents[0].data.thinkingActive,true);
 assert.equal(page.liveEvents[0].data.text,'');
 const seqAfterReason=page.liveSeq;
 assert.ok(seqAfterReason>=2);

 // Without includeThinking, reasoning-only stream stays hidden.
 const noThink=await adapter.historyPage('s-live',{afterSeq:1,includeThinking:false});
 assert.equal(noThink.liveEvents.length,0);

 // Switching to text-delta immediately wakes waitForChange and finishes thinkingActive.
 const waitingText=readLog.waitForChange('s-live',seqAfterReason,5000);
 emit('agent/assistant-stream',{agent,frame:{type:'chunk',attemptId:'s-live:1',revision:3,index:1,time:1700000002500,chunk:{type:'text-delta',index:1,text:'最终答复'}}});
 await waitingText;
 page=await adapter.historyPage('s-live',{afterSeq:1,includeThinking:true});
 assert.equal(page.liveEvents[0].data.modelThinking,'先分析');
 assert.equal(page.liveEvents[0].data.thinkingActive,false);
 assert.equal(page.liveEvents[0].data.thinkingMs,1500);
 assert.equal(page.liveEvents[0].data.text,'最终答复');
 const seqAfterText=page.liveSeq;
 assert.ok(seqAfterText>seqAfterReason);

 // Settling commits durable assistant/message at seq 2 with compact DSH 0.2.2 stream record,
 // advances monotonic liveSeq past seqAfterText, clears liveEvents, and carries streamSeq=2 + thinkingMs=1500.
 const waitingCommit=readLog.waitForChange('s-live',seqAfterText,5000);
 const settledEvent=entry(2,'assistant/message',{turn:1,step:1,
  message:{content:[{type:'reasoning',text:'先分析'},{type:'text',text:'最终答复'}]},
  stream:[
   {type:'reasoning-chunks',time0:1700000001000,index:0,dt:[200],texts:['先','分析']},
   {type:'text-chunks',time0:1700000002500,index:1,dt:[],texts:['最终答复']},
  ]});
 events.push(settledEvent);
 emit('session/event',session,settledEvent);
 emit('agent/assistant-stream',{agent,frame:{type:'end',attemptId:'s-live:1',revision:4,index:2,outcome:{kind:'committed',eventType:'assistant/message',seq:2}}});
 await waitingCommit;

 const finalPage=await adapter.historyPage('s-live',{afterSeq:1,includeThinking:true});
 assert.equal(finalPage.liveEvents.length,0);
 assert.ok(finalPage.liveSeq>seqAfterText,'liveSeq must stay monotonic across stream settlement');
 const msg=finalPage.events.find((e:any)=>e.type==='assistant.message');
 assert.equal(msg.data.streamSeq,2);
 assert.equal(msg.data.modelThinking,'先分析');
 assert.equal(msg.data.thinkingMs,1500);
 assert.equal(thinkingDuration(events,settledEvent,events.length),1500);
 await readLog.close();
});

test('gateway waitOnly=1 wakes on stream without invoking historyPage and telemetry cache stays fresh across commits', async () => {
  const { createServer } = await import('node:http');
  const { createGatewayV1 } = await import('../src/runtime/gateway/routes/v1.mjs');
  let listCalls = 0;
  const events: any[] = [
    entry(0, 'turn/start', { turn: 1 }),
    entry(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }),
  ];
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  const session: any = { id: 's-waitonly', header: { agentPreset: 'personal-remote' }, get seq() { return events.length; }, snapshotEvents: () => events };
  const ctx: any = {
    on: (name: string, fn: (...args: any[]) => void) => { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name)!.push(fn); },
    get: (key: string) => key === 'sessions' ? new Map([['s-waitonly', session]]) : undefined,
  };
  const emit = (name: string, ...args: any[]) => { for (const fn of handlers.get(name) ?? []) fn(...args); };
  const readLog: any = nativeTimelineLog(ctx, { cache: false });
  const client: any = {
    sessions: { list: async () => { listCalls++; return { result: { ok: true, value: { items: [{ sessionId: 's-waitonly', agentPreset: 'personal-remote' }] } } }; } },
    events: {}, llm: {}, workspace: {}, settings: {},
  };
  const gateway = createGatewayV1({ client, readLog });
  const server = createServer((req, res) => { void gateway.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as any).port;
    const pending = fetch(`http://127.0.0.1:${port}/weftmate/api/v1/sessions/s-waitonly/history?limit=1&waitMs=5000&waitSeq=1&waitOnly=1`).then(r => r.json());
    await new Promise(r => setTimeout(r, 30));
    emit('agent/assistant-stream', { agent: { session }, frame: { type: 'chunk', attemptId: 'a1', revision: 1, time: 1700000001000, chunk: { type: 'reasoning-delta', text: '思考' } } });
    const result: any = await pending;
    assert.equal(result.waited, true);
    assert.ok(result.liveSeq >= 2);
    assert.equal(listCalls, 0, 'waitOnly=1 must not invoke historyPage / ordinaryNative reads before or after waiting');

    // Telemetry cache stays accurate before and after a durable assistant/message commit.
    const baseAdapter = createDshSessionAdapter(client, { readLog });
    const page1 = await baseAdapter.historyPage('s-waitonly', { afterSeq: 1, includeThinking: true });
    assert.equal(page1.telemetry?.turns, 1);
    assert.equal(page1.telemetry?.totalTokens, 0);
    events.push({
      ...entry(2, 'assistant/message', { turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }, message: { content: [{ type: 'text', text: '答复' }] } }),
    });
    const page2 = await baseAdapter.historyPage('s-waitonly', { afterSeq: 1, includeThinking: true });
    assert.equal(page2.telemetry?.totalTokens, 120);
  } finally {
    await gateway.close();
    await readLog.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('sideWaitRead keeps cursor on legacy refresh failure and catches up unconfirmed accepted messages', async () => {
  const context: any = {
    Intl, AbortController, URLSearchParams,
    WeftUiCore: {
      factories: {},
      Presence: { authState: () => null },
      ChatWindow: { create: () => ({ state: { generation: 0, contentRevision: null, events: new Map(), dayCounts: new Map(), expanded: new Set(), collapsed: new Set(), search: { query: '', hits: [], index: -1 }, syncCursor: null, liveRevision: 0, timeZone: 'Asia/Shanghai' }, reset() {}, ordered: () => [], days: () => [], merge() {} }) },
    },
  };
  runInNewContext(readFileSync('src/ui-core/main-chat.js', 'utf8'), context);
  const cursorsSeen: string[] = [];
  let legacyCalls = 0, failNextLegacy = true;
  const optimistic: any[] = [];
  const core: any = {
    state: {
      ownerId: 'owner-1', identityGeneration: 1, historyGeneration: 1,
      selectedChatId: 'chat-side', selectedSessionId: 'session-side', activeChatSource: 'desktop',
      personalCapabilities: { replyWait: 1, chats: 1, chatTimeline: 1 },
      chats: [], sessions: [], historyEvents: new Map(), seenSeq: new Set(),
      historyReadResult: { kind: 'unchanged' },
    },
    historyReadAllowed: () => true,
    historyReadResult: (kind: string, fields = {}) => ({ kind, ...fields }),
    canWaitForReply: () => true,
    replyWaitMilliseconds: () => 5000,
    optimisticMessages: () => optimistic,
    refreshSessions: async () => {},
    refreshHistory: async () => {
      legacyCalls++;
      if (failNextLegacy) { failNextLegacy = false; return { kind: 'failed' }; }
      return { kind: 'changed' };
    },
    loadOlderHistory: async () => {},
    startNewConversation: async () => {},
    composerState: () => ({}),
    loadConversationResources: async () => ({}),
    clearSession: () => {},
    readChatEvents: async () => ({ syncCursor: 'c0', liveRevision: 0, items: [] }),
    readChatChanges: async (_chatId: string, cursor: string) => {
      cursorsSeen.push(cursor);
      if (cursor === 'c0') {
        return { upserts: [{ type: 'turn.ended', data: { turn: 1 } }], removals: [], nextCursor: 'c1', liveRevision: 0, waitOutcome: 'changed' };
      }
      return { upserts: [], removals: [], nextCursor: 'c2', liveRevision: 0, waitOutcome: 'timeout' };
    },
    appendHistory: () => false,
  };
  const mainChat = context.WeftUiCore.factories.mainChat(core, { updateAvailability() {} }, { crypto: { randomUUID: () => 'u' } });
  Object.assign(core, mainChat);

  // Initial seed establishes c0 (legacy call #1 fails -> seed does not commit c0; retry #2 succeeds).
  const seed1 = await core.refreshLogicalHistory(false, true);
  assert.equal(seed1.kind, 'failed');
  const seed2 = await core.refreshLogicalHistory(false, true);
  assert.equal(seed2.kind, 'changed');
  assert.equal(legacyCalls, 2);

  // Durable upsert arrives at c0 -> c1, but legacy.refreshHistory fails: cursor must STAY at c0!
  failNextLegacy = true;
  const failedSync = await core.refreshLogicalHistory(false, true);
  assert.equal(failedSync.kind, 'failed');
  assert.deepEqual(cursorsSeen, ['c0']);

  // Next poll replays c0 instead of skipping to c1, and succeeds.
  const recovered = await core.refreshLogicalHistory(false, true);
  assert.equal(recovered.kind, 'changed');
  assert.deepEqual(cursorsSeen, ['c0', 'c0']);

  // With an unconfirmed accepted optimistic message, even an empty timeout response triggers native catch-up.
  optimistic.push({ requestId: 'req-1', sessionId: 'session-side', status: 'accepted', text: 'ping' });
  const beforeCatchup = legacyCalls;
  const caughtUp = await core.refreshLogicalHistory(false, true);
  assert.equal(caughtUp.kind, 'changed');
  assert.equal(legacyCalls, beforeCatchup + 1, 'unconfirmed accepted message must trigger native history catch-up');
});

test('chatTimeline waitForChange falls back to changed when native waitForEvents rejects transiently', async () => {
  const { createChatTimeline } = await import('../src/personal-access/chat-timeline.mjs');
  const controller = new AbortController();
  const context: any = {
    closingSignal: controller.signal,
    accountState: () => ({
      chatIdentity: {
        timeZone: 'UTC',
        chats: { c1: { chatId: 'c1', kind: 'side', revision: 1, contentRevision: 1, activeSegmentId: 'seg1' } },
        segments: { seg1: { segmentId: 'seg1', chatId: 'c1', ordinal: 0, hostId: 'h1', sessionId: 's1', startedAt: '2026-01-01T00:00:00Z' } },
      },
      sessions: { s1: {} },
    }),
    chats: { requireChat: () => ({ chatId: 'c1', kind: 'side', revision: 1, contentRevision: 1 }) },
    callBackend: (fn: any) => fn(),
    publicHistoryEvent: (_o: string, _s: string, ev: any) => ev,
    publicLiveEvents: () => [],
    waitAccountChange: (_r: number, signal: AbortSignal) => new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })),
    backend: {
      readEvents: async () => ({ events: [], nextSeq: 10, liveSeq: 10, hasMore: false }),
      waitForEvents: async () => { throw Object.assign(new Error('transient gateway glitch'), { code: 'BACKEND_UNAVAILABLE' }); },
    },
  };
  const timeline = createChatTimeline(context);
  const eventsPage = await timeline.query('o1', 'c1', 'events', new URLSearchParams({ limit: '1' }));
  const changesPage = await timeline.query('o1', 'c1', 'changes', new URLSearchParams({ cursor: eventsPage.syncCursor, limit: '50' }));
  const outcome = await timeline.waitForChange('o1', 'c1', 0, 5000, new AbortController().signal, changesPage);
  assert.equal(outcome, 'changed');
  await timeline.close();
});

test('composer triggers refreshHistory on acceptance and marks a second pending message queuedBehind instead of dual spinners', () => {
  const context: any = {
    WeftUiCore: {
      factories: {},
      projectTimeline: () => ({ groups: [], ordered: [], cards: [] }),
      progressEvents: () => [],
    },
  };
  runInNewContext(readFileSync('src/ui-core/composer.js', 'utf8'), context);
  let historyRefreshes = 0;
  const core: any = {
    state: {
      ownerId: 'o1', identityGeneration: 1, selectedChatId: 'c1', selectedSessionId: 's1',
      newConversation: false, historyEvents: new Map(), sessions: [], models: [],
    },
    refreshHistory: async () => { historyRefreshes++; },
  };
  const composer = context.WeftUiCore.factories.composer(core, {
    readMessageDraft: () => '',
    clearMessageDraft() {},
    renderOptimisticMessages() {},
    updateAvailability() {},
  }, { crypto: { randomUUID: () => 'id' } });

  const row1 = composer.beginOptimistic({ requestId: 'r1', sessionId: 's1', text: 'first', at: '2026-12-14T05:28:47.000Z' });
  composer.reconcileOptimistic({ requestId: 'r1', state: 'accepted_by_dsh', receiptId: 'rec-1' });
  assert.equal(historyRefreshes, 1, 'transition from sending to accepted must trigger immediate history catch-up');

  const row2 = composer.beginOptimistic({ requestId: 'r2', sessionId: 's1', text: 'second', at: '2026-12-14T05:30:42.000Z' });
  composer.reconcileOptimistic({ requestId: 'r2', state: 'accepted_by_dsh', receiptId: 'rec-2' });
  assert.equal(historyRefreshes, 2);

  const processes = composer.messageProcesses([], [row1, row2]);
  assert.equal(processes.length, 2);
  assert.notEqual(processes[0].queuedBehind, true, 'first active pending message stays active');
  assert.equal(processes[1].queuedBehind, true, 'second pending message behind unfinished turn must be marked queuedBehind');

  // Once Turn 1 ends, Turn 2 is no longer queuedBehind.
  const settledEvents = [
    { seq: 1, type: 'turn.started', sessionId: 's1', at: '2026-12-14T05:28:48.000Z', data: { turn: 1 } },
    { seq: 2, type: 'user.message', sessionId: 's1', at: '2026-12-14T05:28:48.000Z', data: { receiptId: 'rec-1', text: 'first' } },
    { seq: 3, type: 'task.ended', sessionId: 's1', at: '2026-12-14T05:30:24.000Z', data: { turn: 1, receiptId: 'rec-1', reason: 'completed' } },
    { seq: 4, type: 'turn.ended', sessionId: 's1', at: '2026-12-14T05:30:24.000Z', data: { turn: 1, reason: 'completed' } },
  ];
  const afterEnd = composer.messageProcesses(settledEvents, [row2]);
  const secondProc = afterEnd.find((p: any) => p.requestId === 'r2');
  assert.ok(secondProc);
  assert.notEqual(secondProc.queuedBehind, true, 'once turn 1 finishes, turn 2 must become active');
});

test('sideWaitRead awaits stale historyInFlight and refuses to advance cursor while behind latestNativeSeq', async () => {
  const context: any = {
    Intl, AbortController, URLSearchParams,
    WeftUiCore: {
      factories: {},
      Presence: { authState: () => null },
      ChatWindow: { create: () => ({ state: { generation: 0, contentRevision: null, events: new Map(), dayCounts: new Map(), expanded: new Set(), collapsed: new Set(), search: { query: '', hits: [], index: -1 }, syncCursor: null, liveRevision: 0, timeZone: 'Asia/Shanghai' }, reset() {}, ordered: () => [], days: () => [], merge() {} }) },
    },
  };
  runInNewContext(readFileSync('src/ui-core/main-chat.js', 'utf8'), context);
  let releaseInFlight!: () => void;
  let inFlightDone = false;
  let legacyCalls = 0;
  const cursorsSeen: string[] = [];
  const core: any = {
    state: {
      ownerId: 'owner-1', identityGeneration: 1, historyGeneration: 1,
      selectedChatId: 'chat-side', selectedSessionId: 'session-side', activeChatSource: 'desktop',
      personalCapabilities: { replyWait: 1, chats: 1, chatTimeline: 1 },
      chats: [], sessions: [], historyEvents: new Map(), seenSeq: new Set(),
      afterSeq: 86, turnStatus: 'running',
      historyInFlight: null as any,
      historyReadResult: { kind: 'unchanged' },
    },
    historyReadAllowed: () => true,
    historyReadResult: (kind: string, fields = {}) => ({ kind, ...fields }),
    canWaitForReply: () => true,
    replyWaitMilliseconds: () => 5000,
    optimisticMessages: () => [],
    refreshSessions: async () => {},
    refreshHistory: async () => {
      legacyCalls++;
      // First legacy call after seed returns unchanged; second catches up only when historyInFlight already drained.
      if (legacyCalls === 2) {
        assert.equal(inFlightDone, true, 'sideWaitRead must drain stale historyInFlight before calling legacy.refreshHistory');
        // Simulate partial catch-up (still behind latestNativeSeq=118) on call #2.
        core.state.afterSeq = 92;
        return { kind: 'changed' };
      }
      if (legacyCalls === 3) {
        core.state.afterSeq = 118;
        return { kind: 'changed' };
      }
      return { kind: 'unchanged' };
    },
    loadOlderHistory: async () => {},
    startNewConversation: async () => {},
    composerState: () => ({}),
    loadConversationResources: async () => ({}),
    clearSession: () => {},
    readChatEvents: async () => ({ syncCursor: 'c0', liveRevision: 0, items: [], latestNativeSeq: 86 }),
    readChatChanges: async (_chatId: string, cursor: string) => {
      cursorsSeen.push(cursor);
      return { upserts: [], removals: [], nextCursor: 'c1', liveRevision: 0, latestNativeSeq: 118, waitOutcome: 'timeout' };
    },
    appendHistory: () => false,
  };
  Object.assign(core, context.WeftUiCore.factories.mainChat(core, { updateAvailability() {} }, { crypto: { randomUUID: () => 'u' } }));

  // Seed cursor c0.
  await core.refreshLogicalHistory(false, true);
  assert.equal(legacyCalls, 1);

  // Install a stale historyInFlight promise, then trigger sideWaitRead when server latestNativeSeq (118) > afterSeq (86).
  core.state.historyInFlight = {
    generation: 1,
    promise: new Promise<void>(resolve => { releaseInFlight = () => { inFlightDone = true; core.state.historyInFlight = null; resolve(); }; }),
  };
  const sync1Promise = core.refreshLogicalHistory(false, true);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(legacyCalls, 1, 'must wait for stale historyInFlight instead of sharing it');
  releaseInFlight();
  const sync1 = await sync1Promise;
  assert.equal(sync1.kind, 'changed');
  assert.equal(sync1.immediateRenew, true, 'must immediately renew when still behind latestNativeSeq');
  assert.deepEqual(cursorsSeen, ['c0']);

  // Because afterSeq (92) was still < latestNativeSeq (118), cursor must stay at c0 and replay to catch up to 118.
  const sync2 = await core.refreshLogicalHistory(false, true);
  assert.equal(sync2.kind, 'changed');
  assert.equal(core.state.afterSeq, 118);
  assert.deepEqual(cursorsSeen, ['c0', 'c0']);
});

test('queued unstarted messages stay below active interim replies, are not split by segmentProcess, and vanish when cancelled', () => {
  const ctx: any = {
    Math, Date, JSON, Set, Map, WeakMap, Array, Object, Number, String, Boolean, RegExp, Error, TypeError,
    document: { createElement: () => ({}), getElementById: () => null },
    WeftUiCore: { factories: {} },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  runInNewContext(readFileSync('src/ui-core/timeline-model.js', 'utf8'), ctx);
  runInNewContext(readFileSync('src/ui-core/composer.js', 'utf8'), ctx);
  runInNewContext(readFileSync('src/personal-access-ui/timeline.js', 'utf8'), ctx);

  let cancelledReceipt: string | null = null;
  const core: any = {
    state: { ownerId: 'o1', identityGeneration: 1, selectedSessionId: 's1', selectedChatId: 'c1', newConversation: false, sessions: [], models: [], tasks: [] },
    isQueuedTaskCancelled: (receiptId: string | null) => !!receiptId && receiptId === cancelledReceipt,
  };
  Object.assign(core, ctx.WeftUiCore.factories.composer(core, {}, { crypto: { randomUUID: () => 'id' }, storage: { getItem: () => null } }));

  const events = [
    { seq: 1, type: 'turn.started', sessionId: 's1', at: '2026-12-14T08:01:46.000Z', data: { turn: 2 } },
    { seq: 2, type: 'task.started', sessionId: 's1', at: '2026-12-14T08:01:46.100Z', data: { turn: 2, taskId: 's1:turn-2', receiptId: 'rec-active' } },
    { seq: 3, type: 'user.message', sessionId: 's1', at: '2026-12-14T08:01:46.200Z', data: { receiptId: 'rec-active', text: 'check host' } },
    { seq: 4, type: 'task.queued', sessionId: 's1', at: '2026-12-14T08:01:57.000Z', data: { taskId: 'rec-queued', receiptId: 'rec-queued', text: '10.0.0.2' } },
    { seq: 5, type: 'step.started', sessionId: 's1', at: '2026-12-14T08:02:04.000Z', data: { turn: 2, taskId: 's1:turn-2', stepId: 'st1', toolName: 'pwsh', state: 'running', summary: 'ping' } },
    { seq: 6, type: 'step.completed', sessionId: 's1', at: '2026-12-14T08:02:07.000Z', data: { turn: 2, taskId: 's1:turn-2', stepId: 'st1', toolName: 'pwsh', state: 'completed', summary: 'ping' } },
    { seq: 7, type: 'assistant.message', sessionId: 's1', at: '2026-12-14T08:02:13.000Z', data: { text: 'interim update', interim: true, turnTaskId: 's1:turn-2' } },
    { seq: 8, type: 'step.started', sessionId: 's1', at: '2026-12-14T08:02:14.000Z', data: { turn: 2, taskId: 's1:turn-2', stepId: 'st2', toolName: 'pwsh', state: 'running', summary: 'connect' } },
  ];
  const prepared = ctx.WeftTimeline.prepare(events, 'collapsed');
  const processes = core.messageProcesses(prepared, []);
  const queued = processes.find((p: any) => p.receiptId === 'rec-queued');
  assert.ok(queued);
  assert.equal(queued.queuedBehind, true);
  assert.ok(queued.position > 8, 'queued message must be positioned below active turn interim replies and running step');
  const segs = ctx.WeftTimeline.segmentProcess(queued, prepared);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].position, queued.position, 'segmentProcess must not split or relocate queuedBehind process');

  // Local cancellation hides queued process immediately.
  cancelledReceipt = 'rec-queued';
  assert.equal(core.messageProcesses(prepared, []).some((p: any) => p.receiptId === 'rec-queued'), false);

  // Durable task.ended (canceled) also hides queued process without local flag.
  cancelledReceipt = null;
  const withEnded = [...prepared, { seq: 9, type: 'task.ended', sessionId: 's1', at: '2026-12-14T08:02:20.000Z', data: { taskId: 'rec-queued', receiptId: 'rec-queued', reason: 'canceled' } }];
  assert.equal(core.messageProcesses(withEnded, []).some((p: any) => p.receiptId === 'rec-queued'), false);
});
