import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {fileURLToPath} from 'node:url';
import {verifyFailureGroup} from './helpers/fe-chat-failure-group.mjs';

test('FE-CHAT process and in-place question controls', {timeout:30000}, async t=>{
  const browser=await chromium.launch({headless:true,...(process.env.CI?{}:{channel:'chrome'})});
  try {
    const page=await browser.newPage();
    await page.setContent('<ol id="transcript"></ol><section id="approval-bar" hidden></section>');
    await page.evaluate(()=>{Object.assign(globalThis,{WeftUiCore:{},WeftIcons:{create:()=>document.createElement('span')}});});
    for(const file of ['ui-core/timeline-model.js','personal-access-ui/timeline.js','personal-access-ui/components/steps.js','personal-access-ui/components/question-bar.js'])
      await page.addScriptTag({path:fileURLToPath(new URL('../src/'+file,import.meta.url))});
    await t.test('elapsed hover and focus information follows waiting updates on the same process node',async()=>{
      const result=await page.evaluate(()=>{
        const scope=globalThis as any,events=[{seq:0,type:'turn.started',data:{turn:1}}],list=document.getElementById('transcript');
        scope.WeftTimeline.render(events,list,{waiting:'正在思考… 1 秒'});const summary=list.querySelector('summary') as HTMLElement;summary.focus();
        scope.WeftTimeline.render(events,list,{waiting:'正在思考… 2 秒'});
        return {same:summary===list.querySelector('summary'),focus:summary===document.activeElement,title:summary.title,elapsed:list.querySelector('.progress-elapsed').textContent};
      });
      assert.equal(result.same,true);assert.equal(result.focus,true);assert.equal(result.elapsed,'2 秒');assert.match(result.title,/2 秒/);
    });
    await t.test('a failed reply opens a readable explanation beside its process',async()=>{
      const result=await page.evaluate(()=>{
        const scope=globalThis as any,list=document.getElementById('transcript');
        scope.WeftTimeline.render([{seq:0,type:'turn.started',data:{turn:1}},{seq:1,type:'turn.ended',data:{turn:1,reason:'error'}}],list);
        return {open:(list.querySelector('.execution-block') as HTMLDetailsElement).open,message:list.querySelector('.execution-failure')?.textContent};
      });
      assert.equal(result.open,true);assert.match(result.message,/未能完成|回复未完成/);
    });
    await t.test('waiting is replaced by one thinking status without placeholder prose or an unknown duration',async()=>{
      const result=await page.evaluate(()=>{
        const scope=globalThis as any,list=document.getElementById('transcript');list.replaceChildren();
        const events=[{seq:0,type:'turn.started',data:{turn:1}},{seq:1,type:'user.message',data:{text:'你好'}}];
        scope.WeftTimeline.render(events,list);
        const waiting=list.textContent;
        scope.WeftTimeline.render([...events,{seq:2,type:'assistant.message',data:{text:'',modelThinking:'理解问候。',thinkingActive:true}}],list,{thinkingDisplay:'expanded'});
        return {waiting,text:list.textContent,statuses:list.querySelectorAll('.inline-progress-summary').length,innerHidden:list.querySelector('.model-thinking > summary')?.hidden,empty:list.querySelector('.execution-empty')!==null};
      });
      assert.match(result.waiting,/正在思考/);assert.doesNotMatch(result.waiting,/等待模型回复|用时未记录|回答会显示/);
      assert.equal(result.statuses,1);assert.equal(result.innerHidden,true);assert.equal(result.empty,false);assert.match(result.text,/理解问候/);
    });
    await t.test('the single thinking disclosure follows live display preferences and preserves a manual collapse',async()=>{
      const states=await page.evaluate(()=>{
        const scope=globalThis as any,list=document.getElementById('transcript');list.replaceChildren();
        const events=[{seq:0,type:'turn.started',data:{turn:1}},{seq:1,type:'assistant.message',data:{text:'',modelThinking:'理解问候。',thinkingActive:true}}],states=[];
        for(const thinkingDisplay of ['collapsed','expanded','collapsed']){scope.WeftTimeline.render(events,list,{thinkingDisplay});states.push((list.querySelector('.execution-block') as HTMLDetailsElement).open);}
        scope.WeftTimeline.render(events,list,{thinkingDisplay:'expanded'});(list.querySelector('.execution-block') as HTMLDetailsElement).open=false;
        scope.WeftTimeline.render(events,list,{thinkingDisplay:'expanded'});states.push((list.querySelector('.execution-block') as HTMLDetailsElement).open);
        return states;
      });
      assert.deepEqual(states,[false,true,false,false]);
    });
    await t.test('toggling thinkingDisplay hidden then back to expanded restores visible thinking on completed turns',async()=>{
      const result=await page.evaluate(()=>{
        const scope=globalThis as any,list=document.getElementById('transcript');list.replaceChildren();
        const events=[
          {seq:0,type:'turn.started',data:{turn:9}},
          {seq:1,type:'assistant.message',data:{text:'最终回答',modelThinking:'完整思考内容',thinkingActive:false}},
          {seq:2,type:'turn.ended',data:{turn:9,reason:'completed'}}
        ];
        scope.WeftTimeline.render(events,list,{thinkingDisplay:'expanded'});
        scope.WeftTimeline.render(events,list,{thinkingDisplay:'hidden'});
        const hiddenCount=list.querySelectorAll('.model-thinking').length;
        scope.WeftTimeline.render(events,list,{thinkingDisplay:'expanded'});
        const outer=list.querySelector('.execution-block') as HTMLDetailsElement;
        const inner=list.querySelector('.model-thinking') as HTMLDetailsElement;
        const preview=outer?.querySelector(':scope > summary .thinking-preview')?.textContent;
        return {hiddenCount,outerOpen:outer?.open,innerOpen:inner?.open,innerHidden:inner?.hidden,text:inner?.querySelector('p')?.textContent,preview};
      });
      assert.deepEqual(result,{hiddenCount:0,outerOpen:true,innerOpen:true,innerHidden:false,text:'完整思考内容',preview:'完整思考内容'});
    });
    await t.test('recoverable failed tool attempts are hidden while continuing and after completion',async()=>{
      const result=await page.evaluate(()=>{
        const scope=globalThis as any,list=document.getElementById('transcript');list.replaceChildren();
        const runningEvents=[
          {seq:0,type:'turn.started',data:{turn:12}},
          {seq:1,type:'step.completed',data:{taskId:'turn-12',stepId:'s1',toolName:'skill',state:'failed',summary:'使用扩展工具'}},
          {seq:2,type:'step.started',data:{taskId:'turn-12',stepId:'s2',toolName:'todo_write',state:'running',summary:'整理执行计划'}}
        ];
        scope.WeftTimeline.render(runningEvents,list);
        const runningSummary=list.querySelector('.inline-progress-text')?.textContent;
        const failedCardWhileRunning=list.querySelector('[data-step="s1"]');
        const runningCard=list.querySelector('[data-step="s2"]');
        const doneEvents=[
          ...runningEvents,
          {seq:3,type:'step.completed',data:{taskId:'turn-12',stepId:'s2',toolName:'todo_write',state:'completed',summary:'整理执行计划'}},
          {seq:4,type:'turn.ended',data:{turn:12,reason:'completed'}}
        ];
        scope.WeftTimeline.render(doneEvents,list);
        (list.querySelector('.execution-block') as HTMLDetailsElement).open=true;
        scope.WeftTimeline.render(doneEvents,list);
        const failedCardWhenDone=list.querySelector('[data-step="s1"]');
        const doneSummary=list.querySelector('.inline-progress-text')?.textContent;
        return {runningSummary,hasFailedWhileRunning:!!failedCardWhileRunning,hasRunning:!!runningCard,hasFailedWhenDone:!!failedCardWhenDone,doneSummary};
      });
      assert.equal(result.hasFailedWhileRunning,false);
      assert.equal(result.hasRunning,true);
      assert.doesNotMatch(result.runningSummary,/遇到问题/);
      assert.equal(result.hasFailedWhenDone,false);
      assert.doesNotMatch(result.doneSummary,/重试/);
    });
    await t.test('new terminal failure opens a reused collapsed same-tool group, while unchanged polls retain user collapse and focus',async()=>{
      await verifyFailureGroup(page);
    });
    await t.test('question choices and submit keep their exact callback and lock through in-place movement',async()=>{
      const result=await page.evaluate(()=>{
        const scope=globalThis as any,bar=scope.WeftQuestionBar.ensure(document.getElementById('approval-bar'));
        let submits=0;const draft={answers:[{selected:[],custom:''}]};
        const config={row:{questionRpcId:'synthetic-question',questions:[{question:'选择接下来做什么',options:[{label:'整理内容'},{label:'继续解释'}]}]},draft,
          locked:false,current:()=>true,focusComposer:()=>{},choose:(_index:number,label:string)=>draft.answers[0]={selected:[label],custom:''},custom:()=>draft.answers[0],submit:()=>submits++};
        bar.dataset.scope='synthetic-scope';scope.WeftQuestionBar.paint(bar,config);bar.hidden=false;
        scope.WeftTimeline.placeDecisions();const atComposer=bar.parentElement===document.getElementById('approval-bar').parentElement && !bar.closest('#transcript');
        bar.querySelector('.question-choice').click();const submit=bar.querySelector('[data-question-control=submit]');submit.click();
        scope.WeftQuestionBar.paint(bar,{...config,locked:true,submitting:true});submit.click();
        scope.WeftTimeline.placeDecisions(document.getElementById('transcript'),true);scope.WeftTimeline.placeDecisions();
        return {atComposer,submits,selected:draft.answers[0].selected,locked:submit.disabled,same:submit===bar.querySelector('[data-question-control=submit]')};
      });
      assert.deepEqual(result,{atComposer:true,submits:1,selected:['整理内容'],locked:true,same:true});
    });
    await t.test('mid-turn steer splits chronologically with only one active spinner and settles cleanly on turn end',async()=>{
      await page.evaluate(()=>{ (globalThis as any).WeftUiCore.factories ||= {}; });
      await page.addScriptTag({path:fileURLToPath(new URL('../src/ui-core/composer.js',import.meta.url))});
      const result=await page.evaluate(()=>{
        const scope=globalThis as any,list=document.getElementById('transcript');list.replaceChildren();
        const core:any={state:{ownerId:'o1',identityGeneration:1,selectedSessionId:'s1',selectedChatId:'c1',historyEvents:new Map()}};
        const composer=scope.WeftUiCore.factories.composer(core,{},{crypto:{randomUUID:()=>'u1'}});
        const t0='2026-12-12T07:00:00.000Z',t1='2026-12-12T07:10:00.000Z',t2='2026-12-12T07:10:30.000Z',t3='2026-12-12T07:12:00.000Z';
        const runningEvents=[
          {seq:0,at:t0,type:'turn.started',sourceRef:{sessionId:'s1',seq:0},data:{turn:5}},
          {seq:1,at:t0,type:'user.message',sourceRef:{sessionId:'s1',seq:1},data:{text:'继续',receiptId:'r1'}},
          {seq:2,at:t0,type:'step.started',sourceRef:{sessionId:'s1',seq:2},data:{taskId:'s1:turn-5',stepId:'st1',toolName:'write',state:'running',summary:'编辑 notes.py'}},
          {seq:3,at:t0,type:'step.completed',sourceRef:{sessionId:'s1',seq:3},data:{taskId:'s1:turn-5',stepId:'st1',toolName:'write',state:'completed',summary:'编辑 notes.py'}},
          {seq:4,at:t1,type:'user.message',sourceRef:{sessionId:'s1',seq:4},data:{text:'换个方向处理，不需要脚本',receiptId:'r2',taskAction:'supplement'}},
          {seq:5,at:t2,type:'step.started',sourceRef:{sessionId:'s1',seq:5},data:{taskId:'s1:turn-5',stepId:'st2',toolName:'read',state:'running',summary:'读取目录'}},
        ];
        const procs=composer.messageProcesses(runningEvents,[]);
        scope.WeftTimeline.render(runningEvents,list,{processes:procs});
        const runningCount=[...list.querySelectorAll('[data-running="true"]')].length;
        const firstTerminal=list.querySelectorAll('.execution-block')[0]?.dataset.terminal;
        const secondTerminal=list.querySelectorAll('.execution-block')[1]?.dataset.terminal;
        const doneEvents=[
          ...runningEvents,
          {seq:6,at:t3,type:'step.completed',sourceRef:{sessionId:'s1',seq:6},data:{taskId:'s1:turn-5',stepId:'st2',toolName:'read',state:'completed',summary:'读取目录'}},
          {seq:7,at:t3,type:'turn.ended',sourceRef:{sessionId:'s1',seq:7},data:{turn:5,reason:'completed'}},
        ];
        const doneProcs=composer.messageProcesses(doneEvents,[]);
        scope.WeftTimeline.render(doneEvents,list,{processes:doneProcs});
        const doneRunningCount=[...list.querySelectorAll('[data-running="true"]')].length;
        return {
          procCount:procs.length,
          seg0Steps:procs[0].events.filter((e:any)=>e.type.startsWith('step.')).map((e:any)=>e.data.stepId),
          seg1Steps:procs[1].events.filter((e:any)=>e.type.startsWith('step.')).map((e:any)=>e.data.stepId),
          runningCount,firstTerminal,secondTerminal,doneRunningCount,
        };
      });
      assert.equal(result.procCount,2);
      assert.deepEqual(result.seg0Steps,['st1','st1']);
      assert.deepEqual(result.seg1Steps,['st2']);
      assert.equal(result.runningCount,1);
      assert.equal(result.firstTerminal,'true');
      assert.equal(result.secondTerminal,'false');
      assert.equal(result.doneRunningCount,0);
    });
    await t.test('thinking-only collapsed block opens automatically once tool steps arrive while running',async()=>{
      const result=await page.evaluate(()=>{
        const scope=globalThis as any,list=document.getElementById('transcript');list.replaceChildren();
        const t0='2026-12-12T07:00:00.000Z';
        const thinkOnly=[
          {seq:0,at:t0,type:'turn.started',data:{turn:1}},
          {seq:1,at:t0,type:'assistant.message',data:{text:'',modelThinking:'先分析一下',thinkingActive:true}},
        ];
        scope.WeftTimeline.render(thinkOnly,list,{thinkingDisplay:'collapsed'});
        const openDuringThink=(list.querySelector('.execution-block') as HTMLDetailsElement).open;
        const withTool=[
          ...thinkOnly,
          {seq:2,at:t0,type:'step.started',data:{taskId:'turn-1',stepId:'t1',toolName:'read',state:'running',summary:'读取文件'}},
        ];
        scope.WeftTimeline.render(withTool,list,{thinkingDisplay:'collapsed'});
        const openAfterTool=(list.querySelector('.execution-block') as HTMLDetailsElement).open;
        return {openDuringThink,openAfterTool};
      });
      assert.deepEqual(result,{openDuringThink:false,openAfterTool:true});
    });
    await t.test('live thinking in a multi-step tool turn renders outside collapsed tool groups and without left border',async()=>{
      await page.addStyleTag({path:fileURLToPath(new URL('../src/personal-access-ui/chat-process.css',import.meta.url))});
      await page.addStyleTag({path:fileURLToPath(new URL('../src/personal-access-ui/main-chat.css',import.meta.url))});
      const result=await page.evaluate(()=>{
        const scope=globalThis as any,list=document.getElementById('transcript');list.replaceChildren();
        const t0='2026-12-12T11:21:00.000Z',t1='2026-12-12T11:21:05.000Z';
        const step1Events=[
          {seq:0,at:t0,type:'turn.started',data:{turn:1}},
          {seq:1,at:t0,type:'step.started',data:{taskId:'turn-1',stepId:'s1',toolName:'grep',state:'running',summary:'搜索内容'}},
          {seq:2,at:t0,type:'step.completed',data:{taskId:'turn-1',stepId:'s1',toolName:'grep',state:'completed',summary:'搜索内容'}},
        ];
        scope.WeftTimeline.render(step1Events,list,{thinkingDisplay:'expanded'});
        const eventsWithLiveThinking=[
          ...step1Events,
          {seq:3,at:t1,type:'assistant.message',data:{text:'',modelThinking:'Step 2 正在实时分析日志路径…',thinkingActive:true,live:true,streamSeq:3}},
        ];
        scope.WeftTimeline.render(eventsWithLiveThinking,list,{thinkingDisplay:'expanded'});
        const outer=list.querySelector('.execution-block') as HTMLDetailsElement;
        const thinking=list.querySelector('.model-thinking') as HTMLDetailsElement;
        const body=thinking?.querySelector('.thinking-body') as HTMLElement | null;
        return {
          outerOpen:outer?.open,
          insideToolGroup:!!thinking?.closest('.execution-step-group'),
          thinkingOpen:thinking?.open,
          thinkingText:body?.querySelector('p')?.textContent,
          borderLeftWidth:body ? getComputedStyle(body).borderLeftWidth : null,
          maxBlockSize:body ? getComputedStyle(body).maxBlockSize : null,
        };
      });
      assert.deepEqual(result,{
        outerOpen:true,
        insideToolGroup:false,
        thinkingOpen:true,
        thinkingText:'Step 2 正在实时分析日志路径…',
        borderLeftWidth:'0px',
        maxBlockSize:'none',
      });
    });
    await t.test('paged mid-turn windows bind thinking chronologically, show duration, and restrict continuation badge to round > 1 with turn.started',async()=>{
      const result=await page.evaluate(()=>{
        const scope=globalThis as any,list=document.getElementById('transcript');list.replaceChildren();
        const t0='2026-12-12T12:00:00.000Z',t1='2026-12-12T12:00:08.000Z';
        // Simulated paged window starting mid-turn without turn.started
        const pagedEvents=[
          {seq:621,at:t0,type:'assistant.message',sourceRef:{sessionId:'s1',seq:621},data:{text:'',modelThinking:'先检查上下文',thinkingMs:8200,thinkingActive:false}},
          {seq:622,at:t1,type:'step.started',sourceRef:{sessionId:'s1',seq:622},data:{taskId:'s1:turn-6',stepId:'st-grep',toolName:'grep',state:'running',arguments:{pattern:'foo'}}},
          {seq:623,at:t1,type:'step.completed',sourceRef:{sessionId:'s1',seq:623},data:{taskId:'s1:turn-6',stepId:'st-grep',toolName:'grep',state:'completed',arguments:{pattern:'foo'}}},
          {seq:624,at:t1,type:'turn.ended',sourceRef:{sessionId:'s1',seq:624},data:{turn:6,reason:'error',errorDetail:'pi-ai stream idle timeout after 90000ms'}},
        ];
        const prepared=scope.WeftTimeline.prepare(pagedEvents,'expanded');
        const makeComp=()=>scope.WeftUiCore.factories.composer({state:{ownerId:'o1',identityGeneration:1,selectedSessionId:'s1',selectedChatId:'c1',historyEvents:new Map()}},{},{crypto:{randomUUID:()=>'u2'}});
        const procs=makeComp().messageProcesses(prepared,[]);
        scope.WeftTimeline.render(pagedEvents,list,{processes:procs,thinkingDisplay:'expanded'});
        const roundHead=list.querySelector('.turn-round-head')?.textContent || '';
        const summaryText=list.querySelector('.inline-progress-text')?.textContent || '';
        const dupFailure=list.querySelectorAll('.execution-failure').length;
        const thinkDur=list.querySelector('.thinking-duration')?.textContent || '';
        const stepEl=list.querySelector('[data-step="st-grep"]') as HTMLDetailsElement;
        stepEl.open=true;
        const stepCount=list.querySelectorAll('.execution-records > .execution-step').length;
        // Genuine continuation round (turn 6 with turn.started, no user.message) shows badge; turn 1 never shows badge
        const contEvents=[
          {seq:700,at:t0,type:'turn.started',sourceRef:{sessionId:'s1',seq:700},data:{turn:6}},
          {seq:701,at:t1,type:'step.completed',sourceRef:{sessionId:'s1',seq:701},data:{taskId:'s1:turn-6',stepId:'st-cont',toolName:'read',state:'completed',arguments:{file_path:'a.txt'}}},
        ];
        scope.WeftTimeline.render(contEvents,list,{processes:makeComp().messageProcesses(contEvents,[]),thinkingDisplay:'expanded'});
        const genuineRoundHead=list.querySelector('.turn-round-head')?.textContent || '';
        const turn1Headless=[
          {seq:800,at:t0,type:'turn.started',sourceRef:{sessionId:'s1',seq:800},data:{turn:1}},
          {seq:801,at:t1,type:'step.completed',sourceRef:{sessionId:'s1',seq:801},data:{taskId:'s1:turn-1',stepId:'st-t1',toolName:'read',state:'completed',arguments:{file_path:'b.txt'}}},
        ];
        scope.WeftTimeline.render(turn1Headless,list,{processes:makeComp().messageProcesses(turn1Headless,[]),thinkingDisplay:'expanded'});
        const turn1RoundHead=list.querySelector('.turn-round-head')?.textContent || '';
        return {
          preparedTaskIds:prepared.filter((e:any)=>e.data?.toolName==='__thinking').map((e:any)=>e.data.taskId),
          roundHead,
          genuineRoundHead,
          turn1RoundHead,
          summaryText,
          dupFailure,
          thinkDur,
          stepCount,
        };
      });
      assert.deepEqual(result.preparedTaskIds,['s1:turn-6']);
      assert.equal(result.roundHead,'');
      assert.match(result.genuineRoundHead,/自动继续.*第 6 轮/);
      assert.equal(result.turn1RoundHead,'');
      assert.match(result.summaryText,/模型等待输出超时（90 秒/);
      assert.equal(result.dupFailure,0);
      assert.equal(result.thinkDur,'8.2 秒');
      assert.equal(result.stepCount,2);
    });
    await t.test('step cards without detailRef still expand inline to show arguments',async()=>{
      const expandedText=await page.evaluate(async()=>{
        const scope=globalThis as any,list=document.getElementById('transcript');list.replaceChildren();
        const events=[
          {seq:0,type:'turn.started',data:{turn:1}},
          {seq:1,type:'step.started',data:{taskId:'turn-1',stepId:'s-inline',toolName:'grep',state:'running',arguments:{pattern:'target_symbol'}}},
        ];
        scope.WeftTimeline.render(events,list);
        (list.querySelector('.execution-block') as HTMLDetailsElement).open=true;
        const step=list.querySelector('[data-step="s-inline"]') as HTMLDetailsElement;
        step.open=true;
        await step.loadDetail?.();
        return step.querySelector('.step-detail-content')?.textContent || '';
      });
      assert.match(expandedText,/target_symbol/);
    });
    await t.test('mid-turn assistant replies partition steps chronologically, omit leading empty blocks, and preserve continuous elapsed timer',async()=>{
      const result=await page.evaluate(()=>{
        const scope=globalThis as any,list=document.getElementById('transcript');list.replaceChildren();
        const t0=new Date(Date.now()-339000).toISOString();
        const t1=new Date(Date.now()-180000).toISOString();
        const t2=new Date(Date.now()-120000).toISOString();
        const t3=new Date(Date.now()-60000).toISOString();
        const events=[
          {seq:1,at:t0,type:'turn.started',sourceRef:{sessionId:'s1',seq:1},data:{turn:1}},
          {seq:2,at:t0,type:'user.message',sourceRef:{sessionId:'s1',seq:2},data:{text:'继续分析'}},
          // Leading prose before any steps -> no empty execution-block above it
          {seq:3,at:t1,type:'assistant.message',sourceRef:{sessionId:'s1',seq:3},data:{text:'收到，我先接上上下文再跑脚本。'}},
          {seq:4,at:t1,type:'step.started',sourceRef:{sessionId:'s1',seq:4},data:{taskId:'s1:turn-1',stepId:'s-ls',toolName:'bash',state:'running',arguments:{command:'ls'}}},
          {seq:5,at:t2,type:'step.completed',sourceRef:{sessionId:'s1',seq:5},data:{taskId:'s1:turn-1',stepId:'s-ls',toolName:'bash',state:'completed',arguments:{command:'ls'}}},
          // Mid-turn reply after first completed step, followed by active running step
          {seq:6,at:t2,type:'assistant.message',sourceRef:{sessionId:'s1',seq:6},data:{text:'检查点都还在，我现在继续查 jsc_raw。',modelThinking:'Checking jsc_raw directory next.',thinkingMs:3200,thinkingActive:false}},
          {seq:7,at:t3,type:'step.started',sourceRef:{sessionId:'s1',seq:7},data:{taskId:'s1:turn-1',stepId:'s-jsc',toolName:'bash',state:'running',arguments:{command:'dir jsc_raw'}}},
        ];
        const prepared=scope.WeftTimeline.prepare(events,'collapsed');
        const composer=scope.WeftUiCore.factories.composer({state:{ownerId:'o1',identityGeneration:1,selectedSessionId:'s1',selectedChatId:'c1',historyEvents:new Map()}},{},{crypto:{randomUUID:()=>'u3'}});
        const procs=composer.messageProcesses(prepared,[]);
        const segs=scope.WeftTimeline.segmentProcess(procs[0],prepared);
        scope.WeftTimeline.render(prepared,list,{processes:segs,thinkingDisplay:'collapsed',waiting:'正在处理…'});
        const blocks=[...list.querySelectorAll('.execution-block')] as HTMLDetailsElement[];
        const interims=prepared.filter((e:any)=>e.type==='assistant.message' && e.data?.interim);
        return {
          segCount:segs.length,
          segKeys:segs.map((s:any)=>s.segmentKey),
          firstSegPosAfterLead:segs[0]?.position>3 && segs[0]?.position<6,
          secondSegPosAfterMid:segs[1]?.position>6,
          interimTexts:interims.map((e:any)=>e.data.text),
          blockCount:blocks.length,
          firstInterimAttr:blocks[0]?.dataset.interimSegment || '',
          firstOpen:blocks[0]?.open,
          firstText:blocks[0]?.querySelector('.inline-progress-text')?.textContent || '',
          firstElapsed:blocks[0]?.querySelector('.progress-elapsed')?.textContent || '',
          secondOpen:blocks[1]?.open,
          secondRunning:blocks[1]?.closest('[data-running]')?.getAttribute('data-running'),
          secondElapsed:blocks[1]?.querySelector('.progress-elapsed')?.textContent || '',
        };
      });
      assert.equal(result.segCount,2);
      assert.match(result.segKeys[0], /:seg-1$/);
      assert.match(result.segKeys[1], /:seg-2$/);
      assert.equal(result.firstSegPosAfterLead,true);
      assert.equal(result.secondSegPosAfterMid,true);
      assert.deepEqual(result.interimTexts,['收到，我先接上上下文再跑脚本。','检查点都还在，我现在继续查 jsc_raw。']);
      assert.equal(result.blockCount,2);
      assert.equal(result.firstInterimAttr,'true');
      assert.equal(result.firstOpen,false);
      assert.doesNotMatch(result.firstText,/用时/);
      assert.equal(result.firstElapsed,'');
      assert.equal(result.secondOpen,true);
      assert.equal(result.secondRunning,'true');
      assert.match(result.secondElapsed,/5 分 3[89] 秒|5 分 4\d 秒/);
    });
    await t.test('scrolling older history pages into Map preserves chronological turn and interim-reply order across reopen',async()=>{
      await page.addScriptTag({path:fileURLToPath(new URL('../src/ui-core/resources.js',import.meta.url))});
      const result=await page.evaluate(()=>{
        const scope=globalThis as any;
        const sid='s-hist';
        const historyEvents=new Map<number,any>();
        const core:any={
          state:{ownerId:'o1',identityGeneration:1,selectedSessionId:sid,selectedChatId:'c-hist',historyEvents},
          inLogicalTimeline:()=>false,
          conversationTaskContext:()=>({source:'desktop',sessionId:sid}),
        };
        const res=scope.WeftUiCore.factories.resources(core,{},{});
        const comp=scope.WeftUiCore.factories.composer(core,{},{crypto:{randomUUID:()=>'u4'}});
        const t='2026-12-13T04:00:00.000Z';
        // Simulated 3 reverse-chronological history pages inserted into Map (newest page first!)
        const page2=[
          {seq:7,at:t,type:'turn.started',data:{turn:1}},
          {seq:13,at:t,type:'user.message',data:{text:'继续之前破解任务',receiptId:'rec-1'}},
          {seq:31,at:t,type:'assistant.message',data:{text:'先读检查点。'}},
          {seq:32,at:t,type:'step.started',data:{taskId:'turn-1',stepId:'p1-s1',toolName:'read',state:'running'}},
          {seq:34,at:t,type:'step.completed',data:{taskId:'turn-1',stepId:'p1-s1',toolName:'read',state:'completed'}},
          {seq:46,at:t,type:'assistant.message',data:{text:'收到，检查点都还在。'}},
          {seq:47,at:t,type:'step.started',data:{taskId:'turn-1',stepId:'p1-s2',toolName:'bash',state:'running'}},
          {seq:48,at:t,type:'step.completed',data:{taskId:'turn-1',stepId:'p1-s2',toolName:'bash',state:'completed'}},
        ];
        const page1=[
          {seq:200,at:t,type:'assistant.message',data:{text:'单行大文件，先美化再读。'}},
          {seq:201,at:t,type:'step.started',data:{taskId:'turn-1',stepId:'p1-s3',toolName:'bash',state:'running'}},
          {seq:202,at:t,type:'step.completed',data:{taskId:'turn-1',stepId:'p1-s3',toolName:'bash',state:'completed'}},
        ];
        const page0=[
          {seq:442,at:t,type:'assistant.message',data:{text:'清理一下脚本瑕疵。'}},
          {seq:448,at:t,type:'step.started',data:{taskId:'turn-1',stepId:'p1-s4',toolName:'bash',state:'running'}},
          {seq:451,at:t,type:'step.completed',data:{taskId:'turn-1',stepId:'p1-s4',toolName:'bash',state:'completed'}},
          {seq:455,at:t,type:'turn.ended',data:{turn:1,reason:'aborted'}},
          {seq:458,at:t,type:'turn.started',data:{turn:2}},
          {seq:461,at:t,type:'user.message',data:{text:'继续',receiptId:'rec-2'}},
          {seq:494,at:t,type:'assistant.message',data:{text:'检查完毕。'}},
          {seq:495,at:t,type:'step.started',data:{taskId:'turn-2',stepId:'p2-s1',toolName:'bash',state:'running'}},
        ];
        const runPass=(evs:any[])=>{
          const sourced=evs.map(e=>({...e,eventId:`${sid}:${e.seq}`,sourceRef:{kind:'native',sessionId:sid,seq:e.seq}}));
          const activeTurns=new Map(),seen=new Set();
          for(const e of sourced){
            if(seen.has(sid))continue;
            if(e.type==='turn.started'){seen.add(sid);continue;}
            const d=e.data||{};
            const q=(id:string)=>id?.startsWith('turn-')?`${sid}:${id}`:id;
            const c=(d.taskId&&q(d.taskId))||(Number.isSafeInteger(d.turn)?`${sid}:turn-${d.turn}`:null);
            if(c&&!activeTurns.has(sid))activeTurns.set(sid,c);
          }
          const mappedEvents=sourced.map((e:any,seq:number)=>{
            const d={...e.data};
            const q=(id:string)=>id?.startsWith('turn-')?`${sid}:${id}`:id;
            const turn=q(`turn-${d.turn}`);
            if(e.type==='turn.started')activeTurns.set(sid,turn);
            const act=activeTurns.get(sid);
            if(d.taskId)d.taskId=q(d.taskId);
            else if((e.type.startsWith('step.')||e.type==='assistant.message')&&act){
              if(e.type==='assistant.message')d.turnTaskId=act; else d.taskId=act;
            }
            if(e.type==='turn.ended'&&activeTurns.get(sid)===turn)activeTurns.delete(sid);
            return {...e,seq,progressSeq:seq,data:d};
          });
          const prepared=scope.WeftTimeline.prepare(mappedEvents,'collapsed');
          const procs=comp.messageProcesses(prepared,[]).sort((a:any,b:any)=>a.position-b.position);
          return {prepared,procs,segments:procs.map((p:any)=>scope.WeftTimeline.segmentProcess(p,prepared))};
        };
        // 1. Open newest page (Map insertion order = page0)
        for(const e of page0)historyEvents.set(e.seq,e);
        const open0=runPass(res.timelineEventsForContext());
        // 2. Scroll up twice: insert page1 then page2 AFTER page0 in Map!
        for(const e of page1)historyEvents.set(e.seq,e);
        for(const e of page2)historyEvents.set(e.seq,e);
        const ctxEvents=res.timelineEventsForContext();
        const scrolled=runPass(ctxEvents);
        // 3. Reopen page0 on the SAME composer instance
        historyEvents.clear();
        for(const e of page0)historyEvents.set(e.seq,e);
        const reopened=runPass(res.timelineEventsForContext());
        return {
          sortedSeqs:ctxEvents.map((e:any)=>e.seq),
          openConts:open0.procs.map((p:any)=>[p.turnNumber,p.continuation]),
          scrolledProcs:scrolled.procs.map((p:any)=>({turn:p.turnNumber,cont:p.continuation,user:p.user?.data?.text,pos:p.position,segs:scrolled.segments[scrolled.procs.indexOf(p)].length})),
          scrolledInterims:scrolled.prepared.filter((e:any)=>e.type==='assistant.message').map((e:any)=>[e.data.text,!!e.data.interim,e.data.turnTaskId]),
          reopenProcs:reopened.procs.map((p:any)=>({turn:p.turnNumber,cont:p.continuation,user:p.user?.data?.text,pos:p.position})),
        };
      });
      // Strictly ascending seq even when pages were inserted into Map newest-first
      const copy=[...result.sortedSeqs].sort((a,b)=>a-b);
      assert.deepEqual(result.sortedSeqs,copy);
      // Initial page0: no false "自动继续 · 第 1 轮" on paged Turn 1 tail
      assert.deepEqual(result.openConts,[[1,false],[2,false]]);
      // Scrolled up: Turn 1 cleanly owns "继续之前破解任务" before Turn 2 "继续", no duplicate owners
      assert.equal(result.scrolledProcs.length,2);
      assert.equal(result.scrolledProcs[0].turn,1);
      assert.equal(result.scrolledProcs[0].cont,false);
      assert.equal(result.scrolledProcs[0].user,'继续之前破解任务');
      assert.equal(result.scrolledProcs[1].turn,2);
      assert.equal(result.scrolledProcs[1].cont,false);
      assert.equal(result.scrolledProcs[1].user,'继续');
      assert.ok(result.scrolledProcs[0].pos<result.scrolledProcs[1].pos);
      assert.deepEqual(result.scrolledInterims,[
        ['先读检查点。',true,'s-hist:turn-1'],
        ['收到，检查点都还在。',true,'s-hist:turn-1'],
        ['单行大文件，先美化再读。',true,'s-hist:turn-1'],
        ['清理一下脚本瑕疵。',true,'s-hist:turn-1'],
        ['检查完毕。',true,'s-hist:turn-2'],
      ]);
      // Reopen on same composer: no poisoned duplicate Turn 1 below Turn 2, no fake Turn 1 continuation
      assert.deepEqual(result.reopenProcs,[
        {turn:1,cont:false,user:undefined,pos:result.reopenProcs[0].pos},
        {turn:2,cont:false,user:'继续',pos:result.reopenProcs[1].pos},
      ]);
      assert.ok(result.reopenProcs[0].pos<result.reopenProcs[1].pos);
    });
    await t.test('thinking collapses once tool steps arrive and finished thinking collapses; file-changes is collapsible and compaction shows status',async()=>{
      await page.addScriptTag({path:fileURLToPath(new URL('../src/personal-access-ui/components/artifacts.js',import.meta.url))});
      const result=await page.evaluate(async()=>{
        const scope=globalThis as any,list=document.getElementById('transcript');list.replaceChildren();
        const t0='2026-12-13T11:30:00.000Z';
        // 1. Transition from thinkingOnly -> multi-step tool segment -> completed thinking (collapsed preference)
        const step0=[
          {seq:0,at:t0,type:'turn.started',data:{turn:3}},
          {seq:1,at:t0,type:'assistant.message',data:{streamSeq:10,text:'',modelThinking:'First plan step',thinkingActive:true}},
        ];
        scope.WeftTimeline.render(step0,list,{thinkingDisplay:'collapsed',waiting:'正在思考…'});
        const outer0=list.querySelector('.execution-block') as HTMLDetailsElement;
        (outer0.querySelector('summary') as HTMLElement).click();
        await new Promise(requestAnimationFrame);
        const whileThinkingOnly={innerOpen:(list.querySelector('.model-thinking') as HTMLDetailsElement)?.open,summaryHidden:(list.querySelector('.model-thinking > summary') as HTMLElement)?.hidden};
        const step1=[
          {seq:0,at:t0,type:'turn.started',data:{turn:3}},
          {seq:1,at:t0,type:'assistant.message',data:{streamSeq:10,text:'',modelThinking:'First plan step',thinkingMs:3300,thinkingActive:false}},
          {seq:2,at:t0,type:'step.started',data:{taskId:'turn-3',stepId:'s-edit',toolName:'edit',state:'completed',arguments:{file_path:'ledger.md'}}},
          {seq:3,at:t0,type:'step.started',data:{taskId:'turn-3',stepId:'c-1',toolName:'compaction',state:'running',summary:'压缩对话上下文'}},
        ];
        scope.WeftTimeline.render(step1,list,{thinkingDisplay:'collapsed',waiting:'正在思考…'});
        const afterTools={
          innerOpen:(list.querySelector('.model-thinking') as HTMLDetailsElement)?.open,
          summaryHidden:(list.querySelector('.model-thinking > summary') as HTMLElement)?.hidden,
          headerText:list.querySelector('.inline-progress-text')?.textContent || '',
        };
        // 2. Collapsible file-changes disclosure
        const changesHost=document.createElement('li');
        list.append(changesHost);
        scope.WeftTimelineCards.change(changesHost,[
          {path:'a/build_cheat.py',added:9,removed:7},
          {path:'b/sign_verify.ps1',added:69,removed:0},
          {path:'c/smoke.js',added:71,removed:0},
        ],{openChange:()=>{}});
        const fcDetails=changesHost.querySelector('.file-changes-disclosure') as HTMLDetailsElement;
        const fcCollapsedOpen=fcDetails.open;
        const fcSummaryText=fcDetails.querySelector('.file-changes-heading')?.textContent || '';
        const fcTotalsText=fcDetails.querySelector('.file-changes-totals')?.textContent || '';
        const fcPreviewText=fcDetails.querySelector('.file-changes-preview')?.textContent || '';
        fcDetails.open=true;
        const fcRows=fcDetails.querySelectorAll('.file-change-row').length;
        return {whileThinkingOnly,afterTools,fcCollapsedOpen,fcSummaryText,fcTotalsText,fcPreviewText,fcRows};
      });
      assert.deepEqual(result.whileThinkingOnly,{innerOpen:true,summaryHidden:true});
      assert.equal(result.afterTools.innerOpen,false);
      assert.equal(result.afterTools.summaryHidden,false);
      assert.equal(result.afterTools.headerText,'正在压缩对话上下文…');
      assert.equal(result.fcCollapsedOpen,false);
      assert.equal(result.fcSummaryText,'已修改 3 个文件');
      assert.equal(result.fcTotalsText,'+149−7');
      assert.equal(result.fcPreviewText,'build_cheat.py、sign_verify.ps1、smoke.js');
      assert.equal(result.fcRows,3);
    });
    await t.test('running status with 0 steps is openable with live status text, and pre-step compaction binds to sent user message',async()=>{
      const result=await page.evaluate(()=>{
        const scope=globalThis as any,list=document.getElementById('transcript');list.replaceChildren();
        const t0='2026-12-13T11:26:59.000Z';
        // 1. 0-step running block can be opened and closed to inspect live waiting status
        scope.WeftTimeline.render([{seq:0,at:t0,type:'turn.started',data:{turn:1}}],list,{waiting:'正在思考… 10 秒'});
        const details0=list.querySelector('.execution-block') as HTMLDetailsElement;
        const zeroStepHasRecords=details0.dataset.hasRecords;
        const zeroStepOpen=details0.open;
        const zeroStepLiveText=details0.querySelector('.execution-live-status')?.textContent || '';
        (details0.querySelector('summary') as HTMLElement).click();
        const zeroStepAfterClose=details0.open;
        (details0.querySelector('summary') as HTMLElement).click();
        const zeroStepAfterReopen=details0.open;

        // 2. Pre-step compaction binds to dequeued user message instead of being dropped
        list.replaceChildren();
        const core={
          state:{ownerId:'owner-1',identityGeneration:1,selectedChatId:'chat-1',selectedSessionId:'sess-1',sessions:[{sessionId:'sess-1',running:true,sendAvailable:true}],models:[],personalization:{},historyEvents:new Map()},
          refreshHeld:()=>{},
        };
        const comp=scope.WeftUiCore.factories.composer(core,{updateAvailability:()=>{}},{storage:{getItem:()=>null,setItem:()=>{}},crypto:{randomUUID:()=>'u-prestep'}});
        const events=[
          {seq:750,at:t0,type:'task.queued',sessionId:'sess-1',sourceRef:{sessionId:'sess-1',seq:750},data:{taskId:'r-1',receiptId:'r-1',text:'继续'}},
          {seq:751,at:t0,type:'turn.started',sessionId:'sess-1',sourceRef:{sessionId:'sess-1',seq:751},data:{turn:4}},
          {seq:753,at:t0,type:'step.started',sessionId:'sess-1',sourceRef:{sessionId:'sess-1',seq:753},data:{taskId:'turn-4',stepId:'compaction-cmp',callId:'compaction-cmp',toolName:'compaction',summary:'压缩对话上下文',turn:4,state:'running',receiptId:'r-1'}},
        ];
        const procs=comp.messageProcesses(events,[]);
        scope.WeftTimeline.render(events,list,{processes:procs,thinkingDisplay:'collapsed',waiting:'正在思考… 15 秒'});
        const details1=list.querySelector('.execution-block') as HTMLDetailsElement;
        const header1=details1?.querySelector('.inline-progress-text')?.textContent || '';
        const stepTitle1=details1?.querySelector('.execution-step .step-title')?.textContent || '';
        return {
          zeroStepHasRecords, zeroStepOpen, zeroStepLiveText, zeroStepAfterClose, zeroStepAfterReopen,
          procCount: procs.length,
          procSteps: procs[0]?.events?.filter((e:any)=>e.type.startsWith('step.')).length || 0,
          header1,
          stepTitle1,
          details1HasRecords: details1?.dataset.hasRecords,
        };
      });
      assert.equal(result.zeroStepHasRecords,'true');
      assert.equal(result.zeroStepOpen,true);
      assert.match(result.zeroStepLiveText,/正在准备上下文并等待模型开始输出/);
      assert.equal(result.zeroStepAfterClose,false);
      assert.equal(result.zeroStepAfterReopen,true);
      assert.equal(result.procCount,1);
      assert.equal(result.procSteps,1);
      assert.equal(result.header1,'正在压缩对话上下文…');
      assert.match(result.stepTitle1,/压缩对话上下文/);
      assert.equal(result.details1HasRecords,'true');

      // 3. Detailed live waiting status surfaces real model phase, long-wait reason & thinkingOff, and updates in-place on fast-path ticks
      const waitResult = await page.evaluate(() => {
        const scope = window as any;
        const list = document.getElementById('transcript')!;
        list.replaceChildren();
        const tLong = new Date(Date.now() - 45_000).toISOString();
        const core = {
          state: { ownerId: 'owner-1', identityGeneration: 1, selectedChatId: 'chat-1', selectedSessionId: 'sess-1', sessions: [{ sessionId: 'sess-1', running: true, sendAvailable: true }], models: [], personalization: {}, historyEvents: new Map() },
          refreshHeld: () => {},
        };
        const comp = scope.WeftUiCore.factories.composer(core, { updateAvailability: () => {} }, { storage: { getItem: () => null, setItem: () => {} }, crypto: { randomUUID: () => 'u-wait' } });
        const events = [
          { seq: 800, at: tLong, type: 'turn.started', sessionId: 'sess-1', sourceRef: { sessionId: 'sess-1', seq: 800 }, data: { turn: 6 } },
          { seq: 801, at: tLong, type: 'user.message', sessionId: 'sess-1', sourceRef: { sessionId: 'sess-1', seq: 801 }, data: { text: '记一下服务器信息' } },
        ];
        const procs = comp.messageProcesses(events, []);
        const proc = { phase: 'waiting', modelName: 'Synthetic Fast' };
        const waitingLabel = comp.processingLabel(proc);
        scope.WeftTimeline.render(events, list, { processes: procs, thinkingDisplay: 'collapsed', waiting: comp.processingStageLabel(proc, events), processing: proc, thinkingOff: true });
        const details = list.querySelector('.execution-block') as HTMLDetailsElement;
        const headerWait = details?.querySelector('.inline-progress-text')?.textContent || '';
        const liveWaitLong = details?.querySelector('.execution-live-status')?.textContent || '';
        // Transition to queued phase updates live status cleanly
        const queuedProc = { phase: 'queued', ahead: 2, modelName: 'Synthetic Fast' };
        scope.WeftTimeline.render(events, list, { processes: procs, thinkingDisplay: 'collapsed', waiting: comp.processingStageLabel(queuedProc, events), processing: queuedProc, thinkingOff: true });
        const liveQueued = details?.querySelector('.execution-live-status')?.textContent || '';
        // After memory_remember completes on Round 1, Round 2 shows completed step + waiting-to-continue message
        const tStep = new Date(Date.now() - 15_000).toISOString();
        const eventsAfter = [
          ...events,
          { seq: 802, at: tStep, type: 'step.started', sessionId: 'sess-1', sourceRef: { sessionId: 'sess-1', seq: 802 }, data: { taskId: 'turn-6', stepId: 'mem-1', callId: 'mem-1', toolName: 'memory_remember', summary: '记住记忆', turn: 6, state: 'running' } },
          { seq: 803, at: tStep, type: 'step.completed', sessionId: 'sess-1', sourceRef: { sessionId: 'sess-1', seq: 803 }, data: { taskId: 'turn-6', stepId: 'mem-1', callId: 'mem-1', toolName: 'memory_remember', summary: '记住记忆', turn: 6, state: 'completed' } },
        ];
        const procsAfter = comp.messageProcesses(eventsAfter, []);
        scope.WeftTimeline.render(eventsAfter, list, { processes: procsAfter, thinkingDisplay: 'collapsed', waiting: comp.processingStageLabel(proc, eventsAfter), processing: proc, thinkingOff: true });
        const liveAfterStep = list.querySelector('.execution-live-status')?.textContent || '';
        const enWait = scope.WeftUiCore.progressWaitingText(waitingLabel, 'en');
        return { waitingLabel, enWait, headerWait, liveWaitLong, liveQueued, liveAfterStep };
      });
      assert.equal(waitResult.waitingLabel, '等待模型响应…');
      assert.equal(waitResult.enWait, 'Waiting for model response…');
      assert.equal(waitResult.headerWait, '等待模型响应…');
      assert.match(waitResult.liveWaitLong, /已发送给「Synthetic Fast」.*首字响应.*当前已关闭深度思考/);
      assert.match(waitResult.liveQueued, /前面还有 2 个请求/);
      assert.match(waitResult.liveAfterStep, /上一步已完成，正在等待「Synthetic Fast」继续输出/);
    });
  } finally { await browser.close(); }
});
