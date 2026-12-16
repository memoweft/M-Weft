import assert from 'node:assert/strict';

// Exercise the actual timeline and step components, including native <details>.
export async function verifyFailureGroup(page, capture) {
  const preference=await page.evaluate(()=>globalThis.WeftReplyMotion?.preference);
  try {
    await page.evaluate(async()=>{
      globalThis.WeftReplyMotion?.setPreference('reduce');
      const list=document.createElement('ol');list.id='failure-group-probe';
      (document.getElementById('chat-scroll') || document.body).prepend(list);
      const at='2026-10-26T01:00:00Z';
      globalThis.failureGroupEvents=[
        {seq:0,at,type:'turn.started',data:{turn:41}},
        {seq:1,at,type:'step.completed',data:{taskId:'turn-41',stepId:'read-a',toolName:'read',arguments:{path:'synthetic-a.txt'},state:'completed'}},
        {seq:2,at,type:'step.started',data:{taskId:'turn-41',stepId:'read-b',toolName:'read',arguments:{path:'synthetic-b.txt'},state:'running'}}
      ];
      globalThis.renderFailureGroup=options=>WeftTimeline.render(failureGroupEvents,list,{readDetail:async()=>({text:'合成工具的失败详情'}),...options});
      renderFailureGroup();
      list.querySelector('.execution-block').open=true;
      await new Promise(resolve=>setTimeout(resolve,0));
      const completedStep=list.querySelector('[data-step="read-a"]');completedStep.open=false;
      globalThis.savedCompletedStep=completedStep;globalThis.savedFailureStep=list.querySelector('[data-step="read-b"]');
    });
    const before=await page.evaluate(()=>{
      const summary=savedCompletedStep.querySelector('summary');summary.focus();renderFailureGroup({waiting:'正在读取… 2 秒'});
      return {closed:!savedCompletedStep.open,focus:document.activeElement===summary,same:savedCompletedStep===document.querySelector('#failure-group-probe [data-step="read-a"]')};
    });
    assert.deepEqual(before,{closed:true,focus:true,same:true},'ordinary polling retains a collapsed step and its focused summary');
    await page.evaluate(()=>{
      failureGroupEvents.push({seq:3,at:'2026-10-26T01:00:01Z',type:'step.completed',data:{taskId:'turn-41',stepId:'read-b',toolName:'read',arguments:{path:'synthetic-b.txt'},state:'failed',detailRef:{seq:3}}});
      renderFailureGroup();
    });
    assert.equal(await page.evaluate(()=>document.querySelector('#failure-group-probe [data-step="read-b"]')),null,'recoverable failed tool attempt is hidden while the round continues');
    await page.evaluate(()=>{
      failureGroupEvents.push({seq:4,at:'2026-10-26T01:00:02Z',type:'turn.ended',data:{turn:41,reason:'error'}});
      renderFailureGroup();
      globalThis.savedFailureStep=document.querySelector('#failure-group-probe [data-step="read-b"]');
    });
    await page.waitForFunction(()=>document.querySelector('#failure-group-probe [data-step="read-b"] .step-detail-content')?.textContent.includes('合成工具的失败详情'));
    await capture?.('terminal-failure-group');
    const failed=await page.evaluate(()=>({
      process:document.querySelector('#failure-group-probe .execution-block').open,
      step:savedFailureStep.open,
      sameStep:savedFailureStep===document.querySelector('#failure-group-probe [data-step="read-b"]')
    }));
    assert.deepEqual(failed,{process:true,step:true,sameStep:true},'a new terminal failure opens the failed step automatically');
    assert.equal(await page.locator('#failure-group-probe [data-step="read-b"] .step-detail-content').isVisible(),true,'the failed tool detail is visible cleanly in the flat timeline');
    const after=await page.evaluate(async()=>{
      savedFailureStep.open=false;
      await new Promise(resolve=>setTimeout(resolve,0));
      const summary=savedFailureStep.querySelector('summary');summary.focus();
      renderFailureGroup();renderFailureGroup({waiting:'正在读取… 3 秒'});
      await new Promise(resolve=>setTimeout(resolve,0));
      return {stepClosed:!savedFailureStep.open,focus:document.activeElement===summary,
        sameStep:savedFailureStep===document.querySelector('#failure-group-probe [data-step="read-b"]')};
    });
    assert.deepEqual(after,{stepClosed:true,focus:true,sameStep:true},'polling an unchanged failure preserves deliberate collapse and keyboard focus');
    await capture?.('terminal-failure-collapsed-poll');
  } finally {
    await page.evaluate(preference=>{
      document.getElementById('failure-group-probe')?.remove();
      if(preference!==undefined)globalThis.WeftReplyMotion?.setPreference(preference);
    },preference);
  }
}
