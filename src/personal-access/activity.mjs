/** Observation of DSH history, not a scheduler. All actions retain native receipts. */
import { digest, exactKeys, failure, validTime } from './common.mjs';
import { randomUUID } from 'node:crypto';
import { REQUEST_ID } from './constants.mjs';
import { userQuestions } from './interaction-policy.mjs';
import { hasPrivateContent } from './temporary-chats.mjs';
import { nativeFailureReason } from './notification-content.mjs';
import { ACTIVITY_TYPES, activityState, activityCounts, activitySource, putActivity, activityToken, readActivityToken, activityMatches, nativeTaskActivity } from './activity-store.mjs';
import { notificationSettings, inQuietHours, localNotificationTime } from './notification-policy.mjs';
import { createDailyDigest } from './daily-digest.mjs';
import { createMemoryDigest, confirmDigestMemory } from './memory-digest.mjs';
import { completionActivitySummary, publicActivityCopy, activitySummaryEvent } from './activity-copy.mjs';

export function observeActivityEvents(account,sessionId,events,nextSeq,observeReminders=true) {
  const state=activityState(account), session=account.sessions[sessionId];
  if(!session || session.deleting || account.memoryCleanupPending)return;
  const scan=state.sources[sessionId]??={afterSeq:-1};
  const open=()=>({kind:'open_chat',label:'打开对话',target:activitySource(account,sessionId)});
  for(const event of events){
    if(session.forgottenSeqs?.includes(event.seq))continue;
    const data=event.data??{}, at=validTime(event.at)?event.at:new Date().toISOString();
    if(event.type==='turn.started') {scan.turn=data.turn;scan.executed=false;delete scan.summary;delete scan.failureReason;
      const commands=Object.values(account.commands).filter(c=>c.kind==='session.message'&&c.sessionId===sessionId&&c.state==='accepted_by_dsh');
      scan.taskId=commands.find(c=>c.receiptId===(data.receiptId??data.rpcId)||c.dshTurn===data.turn)?.commandId;
    }
    if(event.type==='user.message' && typeof data.receiptId==='string') {
      const command=Object.values(account.commands).find(c=>c.kind==='session.message'&&c.sessionId===sessionId&&c.receiptId===data.receiptId);
      if(command)scan.taskId=command.rootTaskId??command.commandId;
      if(command?.offlineSource&&command.state==='accepted_by_dsh'){
        command.offlineSource.startedAt??=at;
        const source=activitySource(account,sessionId,{taskId:command.commandId});
        putActivity(account,`offline-start:${command.offlineSource.id}`,{at,type:'task.started',title:'电脑已开始',summary:'你交代的一件事已经开始。',source,actions:[{kind:'open_chat',label:'打开对话',target:source}]});
      }
    }
    if(event.type.startsWith('step.')||event.type==='artifact.created')scan.executed=true;
    if(event.type==='step.failed'&&!hasPrivateContent(session))scan.failureReason=nativeFailureReason(data)||scan.failureReason;
    if(event.type==='assistant.message'&&!hasPrivateContent(session))scan.summary=String(data.text??'');
    if(event.type==='turn.ended' && (scan.executed||account.commands[scan.taskId]?.scheduleSourceId||account.commands[scan.taskId]?.offlineSource||['failed','error','blocked','aborted'].includes(data.reason))){
      const result={completed:'completed',failed:'failed',error:'failed',blocked:'failed',aborted:'stopped'}[data.reason];
      if(result){const failureReason=result==='failed'&&!hasPrivateContent(session)?nativeFailureReason(data)||scan.failureReason:undefined;
        const terminal={at,state:result,turn:scan.turn,seq:event.seq,...(scan.taskId?{taskId:scan.taskId}:{}),...(scan.summary?{summary:result==='completed'?completionActivitySummary(scan.summary):scan.summary.slice(0,160),...(result==='completed'?{summaryFormat:'plain'}:{})}:{}),...(failureReason?{failureReason}:{})};
        scan.terminals??={};scan.terminals[scan.taskId??event.seq]=terminal;
        nativeTaskActivity(account,sessionId,terminal);
      }
      scan.executed=false;delete scan.summary;delete scan.failureReason;
    }
    if(observeReminders&&(event.type==='assistant.message'&&data.reminder || event.type==='user.message'&&data.reminder)){
      putActivity(account,`reminder:${sessionId}:${data.messageId??data.id??event.seq}`,{at,type:'reminder.triggered',title:'提醒',summary:data.text,initiatedBy:data.initiatedBy==='assistant'?'assistant':'user',
        source:activitySource(account,sessionId,{seq:event.seq,...(data.messageId??data.id?{messageId:data.messageId??data.id}:{})}),actions:[open()],level:'important'});
    }
  }
  scan.afterSeq=Math.max(scan.afterSeq,nextSeq);
}

export function createActivity(context) {
  const memoryDigest=createMemoryDigest(context),dailyDigest=createDailyDigest(context);
  const flights=new Map(), bootId=randomUUID();let timer,closed=false;
  async function refresh(ownerId){
    if(context.dataControls?.isLocked(ownerId))return;
    const ownerAccount=context.accountState(ownerId);if(ownerAccount.account===null && !Object.keys(ownerAccount.sessions).length)return;
    if(flights.has(ownerId))return flights.get(ownerId);
    const work=(async()=>{
      const account=context.accountState(ownerId);if(account.memoryCleanupPending)return;
      try {
        const status=await context.callBackend(()=>context.backend.getStatus({ownerId}));
        const currentActivity = context.accountState(ownerId).activity;
        const needsRuntimeUpdate = status.runtime==='ready'
          ? (!currentActivity || currentActivity.bootId!==bootId || currentActivity.runtimeWasReady!==true || Boolean(currentActivity.runtimeOfflineAt))
          : (currentActivity?.runtimeWasReady===true && !currentActivity.runtimeOfflineAt);
        if (needsRuntimeUpdate) await context.serial(()=>context.mutate(ownerId,next=>{
          const state=activityState(next);
          if(status.runtime==='ready'){
            if(state.runtimeWasReady&&(state.bootId!==bootId||state.runtimeOfflineAt))putActivity(next,`reconnected:${state.bootId!==bootId?bootId:state.runtimeOfflineAt}`,{
              at:new Date(context.timestamp()).toISOString(),type:'system.reconnected',title:'电脑已恢复连接',summary:'可以继续查看结果和处理电脑上的任务。',level:'silent',source:{hostId:next.hostId}});
            state.bootId=bootId;state.runtimeWasReady=true;delete state.runtimeOfflineAt;
          }else if(state.runtimeWasReady)state.runtimeOfflineAt??=new Date(context.timestamp()).toISOString();
        }));
      } catch {
        const currentActivity = context.accountState(ownerId).activity;
        if (currentActivity?.runtimeWasReady===true && !currentActivity.runtimeOfflineAt) {
          await context.serial(()=>context.mutate(ownerId,next=>{const state=activityState(next);if(state.runtimeWasReady)state.runtimeOfflineAt??=new Date(context.timestamp()).toISOString();}));
        }
      }
      const sessions = Object.entries(account.sessions)
        .filter(([, session]) => session.origin === 'personal-remote' && !session.deleting)
        .map(([id]) => id);
      // A question can first appear during a turn and settle after that turn stops.
      const pendingQuestions = new Set(userQuestions(account)
        .filter(row => ['pending', 'answered'].includes(row.status)).map(row => row.sessionId));
      const descriptions = sessions.length && context.backend.listUserQuestions && context.hostOwner(ownerId)
        ? await context.sessionOperations.describe(ownerId, sessions).catch(() => null) : null;
      // The index carries IDs only. A failed index read leaves the ordinary source checks in place.
      const scheduleSources = sessions.length && context.backend.scheduleNotificationSources
        ? await context.backend.scheduleNotificationSources(sessions).catch(() => null) : null;
      const emptyHistory = new Map();
      for (const sessionId of sessions) {
        try{
          const generation=context.accountState(ownerId).activity?.generation??0;
          // Continue from a durable watermark; each round is bounded to one native page.
          const afterSeq=context.accountState(ownerId).activity?.sources[sessionId]?.afterSeq??-1;
          const page=await context.callBackend(()=>context.backend.readEvents({ownerId,sessionId,afterSeq,limit:200}));
          if(!Array.isArray(page.events)||!Number.isSafeInteger(page.nextSeq)||page.nextSeq<afterSeq)throw failure('BACKEND_UNAVAILABLE',503);
          if (!page.hasMore && !page.events.length && page.nextSeq === afterSeq) emptyHistory.set(sessionId, afterSeq);
          const events=[];for(const event of page.events)events.push(await activitySummaryEvent(context,ownerId,sessionId,event));
          if (page.nextSeq > afterSeq || page.events.length) await context.serial(()=>context.mutate(ownerId,next=>observeActivityEvents(next,sessionId,events.map(event=>context.publicHistoryEvent(ownerId,sessionId,event)),page.nextSeq,!context.backend.schedules),()=>{
            const live=context.accountState(ownerId);if(!live.sessions[sessionId]||live.sessions[sessionId].deleting||live.memoryCleanupPending||(live.activity?.generation??0)!==generation)throw failure('SOURCE_UNAVAILABLE',404);
          }));
          if (context.backend.schedules && (!scheduleSources || scheduleSources.has(sessionId))) {
            const notices=await context.backend.schedules({ownerId,sessionId,action:'notifications'});
            if (notices.items?.length) await context.serial(()=>context.mutate(ownerId,next=>{if(!next.sessions[sessionId]||next.sessions[sessionId].deleting||next.memoryCleanupPending||(next.activity?.generation??0)!==generation)return;
              for(const notice of notices.items??[]){if(Object.values(next.activity?.items??{}).some(row=>row.type==='reminder.triggered'&&row.source.sessionId===sessionId&&row.source.messageId===notice.messageId))continue;putActivity(next,`reminder:${sessionId}:${notice.messageId??notice.id}`,{at:notice.createdAt,type:'reminder.triggered',title:notice.kind==='task'?'定时任务触发':'提醒',summary:notice.text,initiatedBy:notice.initiatedBy==='assistant'?'assistant':'user',
                source:activitySource(next,sessionId,{messageId:notice.messageId,scheduleId:notice.id,...(Number.isSafeInteger(notice.seq)?{seq:notice.seq}:{})}),actions:[{kind:'open_chat',label:'打开对话',target:activitySource(next,sessionId,{messageId:notice.messageId,...(Number.isSafeInteger(notice.seq)?{seq:notice.seq}:{})})}],level:'important'});}
            }));
          }
          await context.refreshToolApprovals(ownerId,sessionId);
          if (!descriptions || descriptions.get(sessionId)?.running !== false || pendingQuestions.has(sessionId))
            try { await context.syncUserQuestions(ownerId, sessionId); }
            catch (error) {
              if (['SERVICE_CLOSING', 'STORAGE_UNAVAILABLE'].includes(error.code)) throw error;
              context.backend.onQuestionDiagnostic?.({ stage: 'activity_sync_error', sessionId, code: error?.code ?? 'unknown' });
              throw error;
            }
        }catch(error){if(['SERVICE_CLOSING','STORAGE_UNAVAILABLE'].includes(error.code))throw error; /* Offline source keeps its durable watermark. */}
      }
      if(context.memoryManager){const memory=await context.memoryManager.status(ownerId);
        const liveAccount = context.accountState(ownerId);
        const liveActivity = liveAccount.activity;
        const liveItems = Object.values(liveActivity?.items ?? {});
        const liveJob = liveAccount.memoryBackfillJob, liveBackfillPaused = liveJob?.state==='paused';
        const livePaused = ['paused','unavailable','failed'].includes(memory.state)||memory.reasonCode==='MEMORY_MODEL_UNAVAILABLE';
        const liveHealthKey = liveBackfillPaused?`backfill:${liveJob.id}:paused`:livePaused?`paused:${memory.reasonCode??memory.state}`:`available:${memory.state}`;
        const hasPendingMemoryMutation = !liveActivity || liveActivity.memoryState !== liveHealthKey ||
          (memory.formationIssues??[]).some(issue => !liveActivity.items?.[`memory-formation:${issue.jobId}`]) ||
          liveItems.some(row => row.type==='memory.report'&&row.state==='pending'&&row.source?.memoryJobId&&!(memory.formationIssues??[]).some(issue=>issue.jobId===row.source.memoryJobId)) ||
          (memory.state==='recovering' && !liveActivity.items?.['memory-recovery']) ||
          (memory.state==='ready' && liveItems.some(row=>row.type==='memory.report'&&row.title==='正在继续整理上次没做完的记忆')) ||
          (liveJob?.state==='completed' && liveJob.cursor>(liveJob.skipped??0) && !liveActivity.items?.[`backfill-completed:${liveJob.id}`]);
        if (hasPendingMemoryMutation) await context.serial(()=>context.mutate(ownerId,next=>{const state=activityState(next);
          const job=next.memoryBackfillJob, backfillPaused=job?.state==='paused';
          for(const issue of memory.formationIssues??[]) putActivity(next,`memory-formation:${issue.jobId}`,{
            at:issue.createdAt,type:'memory.report',title:issue.intent==='correction'?'有 1 条纠正没有生效':'有 1 条记忆没有形成',
            summary:'原话已保存，可在记忆中查看原话并重试形成。',source:activitySource(next,issue.sessionId,{memoryJobId:issue.jobId}),level:'important',state:'pending',
            actions:[{kind:'view_memory',label:'查看原话与重试',target:{}}]});
          for(const row of Object.values(state.items)) if(row.type==='memory.report'&&row.state==='pending'&&row.source?.memoryJobId&&
            !(memory.formationIssues??[]).some(issue=>issue.jobId===row.source.memoryJobId)) {
              putActivity(next,`memory-formation:${row.source.memoryJobId}`,{...row,title:'记忆纠正状态已更新',
                summary:'这条记录已重新处理或撤回，请查看记忆中的最新状态。',state:'completed',level:'silent',
                actions:[{kind:'view_memory',label:'查看记忆',target:{}}]});
          }
          const recoveryKey='memory-recovery';
          if(memory.state==='recovering') putActivity(next,recoveryKey,{
            at:new Date(context.timestamp()).toISOString(),type:'memory.report',title:'正在继续整理上次没做完的记忆',
            summary:'原话已保存，整理完成后会自动恢复正常。',level:'silent',state:'completed',
            actions:[{kind:'view_memory',label:'查看记忆',target:{}}]});
          else if(memory.state==='ready'&&Object.values(state.items).some(row=>row.type==='memory.report'&&row.title==='正在继续整理上次没做完的记忆')) putActivity(next,recoveryKey,{
            at:new Date(context.timestamp()).toISOString(),type:'memory.report',title:'上次没做完的记忆已整理完成',
            summary:'记忆已恢复正常。',level:'silent',state:'completed',
            actions:[{kind:'view_memory',label:'查看记忆',target:{}}]});
          const paused=['paused','unavailable','failed'].includes(memory.state)||memory.reasonCode==='MEMORY_MODEL_UNAVAILABLE';
          const healthKey=backfillPaused?`backfill:${job.id}:paused`:paused?`paused:${memory.reasonCode??memory.state}`:`available:${memory.state}`;
          if(state.memoryState!==healthKey&&(paused||backfillPaused)){state.memoryTransition=(state.memoryTransition??0)+1;putActivity(next,`memory-paused:${state.memoryTransition}`,{
            at:new Date(context.timestamp()).toISOString(),type:'memory.paused',title:backfillPaused?'记忆补整理已暂停':'记忆已暂停',
            summary:backfillPaused?'已提交的回合仍会继续形成，可在记忆页继续补整理。':'记忆暂时无法更新，可在记忆页查看状态。',
            ...(backfillPaused?{source:{memoryJobId:job.id}}:{}),level:'normal',actions:[{kind:'view_memory',label:'查看记忆',target:{}}]});}
          if(job?.state==='completed'&&job.cursor>(job.skipped??0))putActivity(next,`backfill-completed:${job.id}`,{at:new Date(context.timestamp()).toISOString(),type:'memory.submission.completed',title:'历史对话补交完成',
            summary:'历史对话已提交整理，形成进度可在记忆页查看。',source:{memoryJobId:job.id},level:'silent',actions:[{kind:'view_memory',label:'查看记忆',target:{}}]});
          state.memoryState=healthKey;
        }));await memoryDigest.refresh(ownerId,memory);}
      await dailyDigest.refresh(ownerId,emptyHistory);
      const update=await context.updateStatus();
      for(const layer of update?.layers??[])if(layer.availableVersion&&layer.availableVersion!==layer.currentVersion)await record(ownerId,{key:`update:${layer.availableVersion}`,type:'system.update.available',title:'更新可用',summary:`新版本 ${layer.availableVersion} 已可用。`,level:'normal',actions:[{kind:'view_settings',label:'查看更新',target:{category:'about'}}]});
      const currentAfter = context.accountState(ownerId);
      const now = context.timestamp(), timeZone = context.usage.settings(ownerId).timeZone;
      const settings = notificationSettings(currentAfter), quiet = inQuietHours(settings, now, timeZone);
      const day = localNotificationTime(now, timeZone).day, ledger = currentAfter.notificationLedger;
      const actItems = currentAfter.activity?.items ?? {};
      const needsNotificationSweep = !ledger || ledger.day !== day ||
        (ledger.suppressed?.some(id => !actItems[id]) ?? false) ||
        (!quiet && (ledger.suppressed?.length ?? 0) > 0) ||
        Object.values(actItems).some(row => !Object.hasOwn(row.notification ?? {}, 'notify') || typeof row.notification?.title !== 'string' || typeof row.notification?.body !== 'string');
      if (needsNotificationSweep) await context.serial(()=>context.mutate(ownerId,()=>{}));
    })().finally(()=>flights.delete(ownerId));flights.set(ownerId,work);return work;
  }
  async function record(ownerId,input){
    const offlineStart=input.type==='task.started'&&context.accountState(ownerId).commands[input.source?.taskId]?.offlineSource?.startedAt;
    const rejected=context.accountState(ownerId).commands[input.source?.taskId],offlineFailure=input.type==='task.failed'&&rejected?.offlineSource?.confirmed&&rejected.state==='rejected';
    if(!ACTIVITY_TYPES.includes(input.type)||!input.key|| ['system.dnd.summary','system.notification.test'].includes(input.type)|| (input.initiatedBy!==undefined&&!['user','assistant'].includes(input.initiatedBy)) ||!offlineStart&&!offlineFailure&&!['memory.','system.','companion.'].some(prefix=>input.type.startsWith(prefix)))throw failure('INVALID_REQUEST');
    return context.serial(()=>context.mutate(ownerId,next=>{
      if(offlineStart&&Object.values(next.activity?.items??{}).some(row=>row.source.taskId===input.source.taskId&&['task.completed','task.failed','task.stopped'].includes(row.type)))return;
      return putActivity(next,`${input.type}:${input.key}`,{...input,at:input.at??new Date(context.timestamp()).toISOString()});
    }));
  }
  function counts(ownerId){return activityCounts(context.accountState(ownerId));}
  function watermark(ownerId){const account=context.accountState(ownerId);return {...counts(ownerId),cursor:activityToken(account,ownerId,{kind:'changes',position:activityState(account).sequence})};}
  async function handleHttp(request,response,url,ownerId,deviceId){
    if(!/^\/personal\/v1\/activity(?:\/|$)/.test(url.pathname))return false;
    const write=request.method!=='GET';context.authenticate(request,write?'commands:write':'sessions:read');
    if(!context.dataControls?.isLocked(ownerId)) await refresh(ownerId);
    const authorize=()=>{const current=context.authenticate(request,write?'commands:write':'sessions:read');if(current.ownerId!==ownerId||current.deviceId!==deviceId)throw failure('UNAUTHORIZED',401);};authorize();
    const path=url.pathname.slice('/personal/v1/activity'.length), account=context.accountState(ownerId),state=activityState(account);
    const reply=value=>{
      authorize();const computerName=context.cloudIdentity?.computerLabel(ownerId);
      for(const field of ['items','upserts'])if(value[field])value[field]=value[field].map(publicActivityCopy);
      if(value.item)value.item=publicActivityCopy(value.item);
      if(computerName)for(const field of ['items','upserts'])if(value[field])value[field]=value[field].map(row=>({...row,computerName,
        notification:{...row.notification,title:`${computerName} · ${row.notification.title}`}}));
      context.json(response,200,value);return true;
    };
    if(!write){
      if(path==='/unread'){if(url.search)throw failure('INVALID_REQUEST');return reply(counts(ownerId));}
      if(path==='/changes'){
        if([...url.searchParams.keys()].some(k=>!['cursor','limit','filter','type'].includes(k))||[...url.searchParams.keys()].some(k=>url.searchParams.getAll(k).length!==1))throw failure('INVALID_REQUEST');
        const filter=url.searchParams.get('filter')??'all',type=url.searchParams.get('type')??'';
        if(!['all','unread','actionable'].includes(filter)||type&&!['task','reminder','memory','approval','question','system',...ACTIVITY_TYPES].includes(type))throw failure('INVALID_REQUEST');
        const limit=pageLimit(url),position=url.searchParams.has('cursor')?readActivityToken(account,ownerId,url.searchParams.get('cursor'),'changes').position:0;
        const changes=state.changes.filter(c=>c.seq>position).slice(0,limit),end=changes.at(-1)?.seq??position;
        const ids=[...new Set(changes.map(c=>c.id))],upserts=ids.flatMap(id=>state.items[id]?[state.items[id]]:[]),removals=ids.filter(id=>!state.items[id]);
        return reply({upserts,removals,nextCursor:activityToken(account,ownerId,{kind:'changes',position:end}),hasMore:end<state.sequence,
          snapshotCursor:activityToken(account,ownerId,{kind:'snapshot',through:end,filter,type}),...counts(ownerId)});
      }
      if(path!=='')throw failure('NOT_FOUND',404);
      if([...url.searchParams.keys()].some(k=>!['filter','type','cursor','limit'].includes(k))||[...url.searchParams.keys()].some(k=>url.searchParams.getAll(k).length!==1))throw failure('INVALID_REQUEST');
      const filter=url.searchParams.get('filter')??'all',type=url.searchParams.get('type')??'',limit=pageLimit(url);
      if(!['all','unread','actionable'].includes(filter)||type&&!['task','reminder','memory','approval','question','system',...ACTIVITY_TYPES].includes(type))throw failure('INVALID_REQUEST');
      const token=url.searchParams.has('cursor')?readActivityToken(account,ownerId,url.searchParams.get('cursor'),'page'):null;
      if(token&&(token.filter!==filter||token.type!==type))throw failure('CURSOR_RESET_REQUIRED',409);
      const through=token?.through??state.sequence, before=token?.before;
      const rows=Object.values(state.items).filter(row=>row.createdSequence<=through&&activityMatches(row,filter,type)&&(!before||`${row.at}/${row.id}`<before)).sort((a,b)=>b.at.localeCompare(a.at)||b.id.localeCompare(a.id));
      const items=rows.slice(0,limit),hasMore=rows.length>limit;
      return reply({items,timeZone:context.usage.settings(ownerId).timeZone,nextCursor:hasMore?activityToken(account,ownerId,{kind:'page',filter,type,through,before:`${items.at(-1).at}/${items.at(-1).id}`}):null,hasMore,
        snapshotCursor:activityToken(account,ownerId,{kind:'snapshot',through,filter,type}),syncCursor:activityToken(account,ownerId,{kind:'changes',position:through}),...counts(ownerId)});
    }
    if(url.search)throw failure('INVALID_REQUEST');
    const body=await context.readJson(request),readMatch=/^\/(activity-[A-Za-z0-9_-]+)\/read$/.exec(path);
    if(request.method==='PATCH'&&readMatch){exactKeys(body,['requestId','read','attentionRevision','reviewedMemory'],['requestId','read','attentionRevision']);if(typeof body.read!=='boolean'||!Number.isSafeInteger(body.attentionRevision))throw failure('INVALID_REQUEST');
      if(body.reviewedMemory){exactKeys(body.reviewedMemory,['kind','id'],['kind','id']);if(!['cognition','entity','relationship','event'].includes(body.reviewedMemory.kind)||typeof body.reviewedMemory.id!=='string')throw failure('INVALID_REQUEST');context.authenticate(request,'account:manage');}}
    else if(request.method==='POST'&&path==='/read')exactKeys(body,['requestId','through'],['requestId','through']);
    else throw failure('INVALID_REQUEST');
    if(typeof body.requestId!=='string'||!REQUEST_ID.test(body.requestId))throw failure('INVALID_REQUEST');
    const fingerprint=digest(JSON.stringify({path,body}));
    await context.serial(()=>context.mutate(ownerId,next=>{
      authorize();const store=activityState(next),prior=store.operations[body.requestId];
      if(prior){if(prior!==fingerprint)throw failure('REQUEST_CONFLICT',409);return;}
      if(context.requestIdUsed(next,body.requestId))throw failure('REQUEST_CONFLICT',409);
      const token=readMatch?null:readActivityToken(next,ownerId,body.through,'snapshot');
      const rows=readMatch?[store.items[readMatch[1]]]:Object.values(store.items).filter(row=>row.attentionRevision<=token.through&&activityMatches(row,token.filter,token.type));
      if(readMatch&&!rows[0])throw failure('NOT_FOUND',404);
      if(readMatch&&rows[0].attentionRevision!==body.attentionRevision)throw failure('REQUEST_CONFLICT',409);
      if(body.reviewedMemory){context.authenticate(request,'account:manage');confirmDigestMemory(next,readMatch[1],body.reviewedMemory,new Date(context.timestamp()).toISOString());}
      for(const row of rows)if(row.read!==(readMatch?body.read:true)){row.read=readMatch?body.read:true;row.revision++;store.changes.push({seq:++store.sequence,id:row.id});}
      store.operations[body.requestId]=fingerprint;
    },authorize));
    return reply(readMatch?{item:context.accountState(ownerId).activity.items[readMatch[1]]}:counts(ownerId));
  }
  async function tick(){try{for(const ownerId of context.ownerIds())if(!closed)await refresh(ownerId);}catch{/* Next observation retries; no task is dispatched. */}finally{if(!closed){timer=setTimeout(tick,2000);timer.unref?.();}}}
  return {refresh,record,counts,watermark,handleHttp,memoryDigest,dailyDigest,start(){closed=false;void tick();},async close(){closed=true;clearTimeout(timer);await Promise.allSettled([...flights.values()]);await dailyDigest.close();}};
}
function pageLimit(url){const text=url.searchParams.get('limit')??'50';if(!/^\d+$/.test(text)||Number(text)<1||Number(text)>200)throw failure('INVALID_REQUEST');return Number(text);}
