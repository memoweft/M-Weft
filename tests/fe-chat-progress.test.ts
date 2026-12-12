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
    await t.test('paged mid-turn windows bind thinking chronologically, show duration, and omit duplicate error paragraphs',async()=>{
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
        const procs=scope.WeftUiCore.factories.composer({state:{ownerId:'o1',identityGeneration:1,selectedSessionId:'s1',selectedChatId:'c1',historyEvents:new Map()}},{},{crypto:{randomUUID:()=>'u2'}}).messageProcesses(prepared,[]);
        scope.WeftTimeline.render(pagedEvents,list,{processes:procs,thinkingDisplay:'expanded'});
        const roundHead=list.querySelector('.turn-round-head')?.textContent || '';
        const summaryText=list.querySelector('.inline-progress-text')?.textContent || '';
        const dupFailure=list.querySelectorAll('.execution-failure').length;
        const thinkDur=list.querySelector('.thinking-duration')?.textContent || '';
        const stepEl=list.querySelector('[data-step="st-grep"]') as HTMLDetailsElement;
        stepEl.open=true;
        return {
          preparedTaskIds:prepared.filter((e:any)=>e.data?.toolName==='__thinking').map((e:any)=>e.data.taskId),
          roundHead,
          summaryText,
          dupFailure,
          thinkDur,
          stepCount:list.querySelectorAll('.execution-records > .execution-step').length,
        };
      });
      assert.deepEqual(result.preparedTaskIds,['s1:turn-6']);
      assert.match(result.roundHead,/自动继续.*第 6 轮/);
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
  } finally { await browser.close(); }
});
