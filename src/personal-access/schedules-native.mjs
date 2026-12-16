/** Management adapter over DSH's native schedule tools, never a timer service. */
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { scheduleContent, nextCalendarInput } from './schedules-calendar.mjs';

const sessionEvents = s => typeof s?.snapshotEvents === 'function' ? s.snapshotEvents() : (s?.events ?? []);

export function parseScheduleWakeMessages(messages = []) {
  const results = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || (message.source?.plugin !== 'schedule' && message.source?.kind !== 'schedule')) continue;
    const text = (message.content ?? []).filter(part => part?.type === 'text').map(part => part.text).join('\n').trim();
    if (!text) continue;
    if (text.startsWith('[SCHEDULE REMINDER BATCH]')) {
      const match = /^reminders_json:\s*(.+)$/m.exec(text);
      if (!match) continue;
      try {
        const list = JSON.parse(match[1]);
        if (Array.isArray(list)) {
          for (const item of list) {
            if (typeof item?.schedule_id === 'string' && item.schedule_id) {
              results.push({ id: item.schedule_id, occurrenceAt: typeof item.occurrence_at === 'string' ? item.occurrence_at : null, messageId: message.id ?? null });
            }
          }
        }
      } catch { /* Ignore malformed batch framing. */ }
      continue;
    }
    if (text.startsWith('[SCHEDULE REMINDER]')) {
      const idMatch = /^schedule_id_json:\s*(.+)$/m.exec(text);
      const occMatch = /^occurrence_at:\s*(\S+)$/m.exec(text);
      if (!idMatch) continue;
      try {
        const id = JSON.parse(idMatch[1]);
        if (typeof id === 'string' && id) {
          results.push({ id, occurrenceAt: occMatch?.[1] ?? null, messageId: message.id ?? null });
        }
      } catch { /* Ignore malformed reminder framing. */ }
    }
  }
  return results;
}

/** Latest claimed user intent, including a reminder requested by a live steer. */
export function scheduleSourceReceipt(exec) {
  const events = sessionEvents(exec.agent?.session);
  const call = events.findLastIndex(event => event.type === 'tool/call' && event.data.callId === (exec.rootCallId ?? exec.callId));
  const start = events.findLastIndex((event, index) => index < call && event.type === 'turn/start');
  const source = events.slice(start + 1, call).findLast(event => event.type === 'user/message' && event.data.source?.kind === 'user');
  if (call < 0 || start < 0 || typeof source?.data.source?.rpcId !== 'string') throw new Error('TOOL_SOURCE_UNAVAILABLE');
  return source.data.source.rpcId;
}

export async function createNativeScheduleManager({ ctx, native, file, request, clock = Date.now }) {
  let state;
  try { state = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; state = { version: 1, sessions: {} }; }
  if (state.version !== 1 || !state.sessions) throw new Error('SCHEDULE_STORE_CORRUPT');
  let queue = Promise.resolve();
  const serial = work => { const task = queue.then(work); queue = task.catch(() => {}); return task; };
  async function save() {
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(state)); await rename(temp, file);
  }
  const bucket = sessionId => state.sessions[sessionId] ??= { items: {}, notifications: [] };
  const nativeTools = new WeakMap();
  function bindNativeTools(agent) {
    nativeTools.set(agent, Object.fromEntries(['schedule_create','schedule_delete'].map(name=>[name,ctx.tools.get(name,agent)?.execute])));
  }
  const hasLegacyFold = typeof native.foldScheduleEvents === 'function';
  const folded = agent => hasLegacyFold ? native.foldScheduleEvents(sessionEvents(agent.session), agent.session.header.seedLength ?? 0).active : [];
  const hostSchedule = () => ctx.get?.('schedule');
  async function nativeActiveRecord(agent, nativeId) {
    if (!nativeId) return null;
    if (hasLegacyFold) return folded(agent).find(r => r.id === nativeId) ?? null;
    const service = hostSchedule();
    if (service && typeof service.view === 'function') {
      try {
        const viewed = await service.view({ id: native.ScheduleId ? native.ScheduleId(nativeId) : nativeId });
        if (viewed && viewed.status === 'active') return viewed;
        return null;
      } catch { return null; }
    }
    return null;
  }
  async function deleteNativeIfActive(agent, row, storageOnly = false) {
    if (!row?.nativeId) return null;
    if (hasLegacyFold) {
      const current = folded(agent).find(r => r.id === row.nativeId) ?? null;
      if (current) {
        if (storageOnly) agent.session.append('schedule/change', { version: 1, operation: 'delete', id: row.nativeId });
        else requireSuccess(await call(agent, 'schedule_delete', { id: row.nativeId }));
      }
      return current;
    }
    const current = await nativeActiveRecord(agent, row.nativeId);
    const service = hostSchedule();
    if (storageOnly) {
      if (service && typeof service.edit === 'function' && current) {
        await service.edit({ id: native.ScheduleId ? native.ScheduleId(row.nativeId) : row.nativeId, action: 'delete' }, agent.id);
      }
      return current;
    }
    if (current || row.state === 'scheduled') {
      const res = await call(agent, 'schedule_delete', { id: row.nativeId });
      if (res && res.code && res.code !== 'schedule_not_found') requireSuccess(res);
    }
    return current;
  }
  const call = (agent, name, args) => {
    const tool = ctx.tools.get(name, agent);
    if (!tool) throw new Error('SCHEDULE_UNAVAILABLE');
    return (nativeTools.get(agent)?.[name] ?? tool.execute)(args, { agent, signal: new AbortController().signal });
  };
  const requireSuccess = value => { if (!value || value.code) throw Object.assign(new Error(value?.code ?? 'SCHEDULE_UNAVAILABLE'), { code: value?.code }); return value; };
  async function register(agent, record, sourceReceiptId) {
    const policy = await request({ action: 'context', sessionId: agent.id });
    const content = scheduleContent(record.prompt);
    const targetKind = record?.target?.kind ?? 'session';
    const targetChoice = targetKind === 'new' || targetKind === 'new_once' ? targetKind : 'this_session';
    return serial(async () => {
      const row = { id: record.id, nativeId: record.id, originSessionId: agent.id, targetKind, targetChoice,
        prompt: record.prompt, ...content, timeZone: policy.timeZone,
        approvalMode: policy.approvalMode, ...(sourceReceiptId ? { sourceReceiptId } : {}), state: 'scheduled', record, nextRecord: record, createdAt: new Date(clock()).toISOString() };
      bucket(agent.id).items[row.id] = row; await save(); return row;
    });
  }
  function items(agent) {
    const active = folded(agent), rows = bucket(agent.id).items;
    return Object.values(rows).filter(row => row.state !== 'deleted'&&!row.internal).map(row => {
      const current = active.find(record => record.id === row.nativeId);
      return { id: row.id, nativeId: row.nativeId, text: row.text, kind: row.kind, timeZone: row.timeZone,
        createdAt: row.createdAt, revision: row.revision ?? 1, lastResult: row.lastResult ?? null,
        repeat: row.repeat ?? (row.record.kind === 'every' ? { kind: 'interval', seconds: row.record.everySeconds } : null),
        ...(row.record?.kind === 'rrule' ? { rrule: row.record.rrule } : {}),
        ...(row.targetChoice && row.targetChoice !== 'this_session' ? { target: row.targetChoice } : {}),
        state: row.state === 'paused' ? 'paused' : current ? 'scheduled' : row.state,
        nextRunAt: row.state === 'paused' ? null : (hasLegacyFold ? current?.scheduledAt : (row.state === 'scheduled' ? (row.nextRecord ?? row.record)?.scheduledAt : null)) ?? null, lastRunAt: row.lastRunAt ?? null,
        approvalMode: row.approvalMode };
    });
  }
  async function renew(agent, row) {
    const now = clock();
    let args;
    if (row.record?.kind === 'rrule' && row.record.rrule) {
      args = { prompt: row.prompt, rrule: row.record.rrule, ...(row.record.title ? { title: row.record.title } : {}) };
    } else if (row.repeat && row.repeat.kind !== 'interval') {
      let at = nextCalendarInput(row.repeat, row.timeZone, now);
      // A recurring local time may disappear at spring DST. Skip that calendar
      // occurrence instead of letting one rejected native at end the series.
      while (true) {
        try { native.createAtScheduleRecord(row.id, row.prompt, at, now, 'WeftMate schedule'); break; }
        catch (error) {
          if (!['invalid_rule', 'not_future'].includes(error.code)) throw error;
          at = nextCalendarInput(row.repeat, row.timeZone, now, at.date);
        }
      }
      args = { prompt: row.prompt, at };
    }
    else if (row.record.kind === 'every') {
      const target = Date.parse(row.record.scheduledAt), interval = row.record.everySeconds * 1000;
      const next = target > now ? target : target + (Math.floor((now - target) / interval) + 1) * interval;
      // Native every starts at creation time; preserve the user's anchor with a
      // native one-shot, renewing anchor-aligned native targets after delivery.
      args = { prompt: row.prompt, at: new Date(next).toISOString() };
    } else args = { prompt: row.prompt, at: new Date(Math.max(now + 1000, Date.parse(row.record.scheduledAt))).toISOString() };
    if (row.targetChoice === 'new') args.target = 'new';
    const result = requireSuccess(await call(agent, 'schedule_create', args));
    row.nativeId = result.id; row.state = 'scheduled'; row.nextRecord = result;
  }
  const adoptedSessions = new Set();
  async function ensureAdopted(agent) {
    if (!agent?.id || adoptedSessions.has(agent.id)) return false;
    const events = sessionEvents(agent.session);
    const inboxMessages = [];
    for (const event of events) {
      if (event?.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted)) {
        for (const msg of event.data.inserted) inboxMessages.push(msg);
      }
    }
    const wakeItems = parseScheduleWakeMessages(inboxMessages);
    for (const item of wakeItems) {
      const found = findScheduledByNativeId(agent.id, item.id);
      if (!found || !found.originSessionId || found.originSessionId === agent.id) continue;
      await request({ action: 'adopt_session', sessionId: agent.id, originSessionId: found.originSessionId,
        title: found.row.text, sourceReceiptId: found.row.sourceReceiptId });
      adoptedSessions.add(agent.id);
      return true;
    }
    return false;
  }
  async function deliver(agent, row, occurrenceAt, deliveryId, manual = false, originSessionId = agent.id) {
    if(row.internal==='memory_digest'){
      await request({action:'memory_digest',sessionId:originSessionId});row.lastRunAt=new Date(clock()).toISOString();return;
    }
    const notificationId = `${agent.id}:${deliveryId}`;
    if (bucket(agent.id).notifications.some(n => n.id === notificationId)) return;
    if (originSessionId && originSessionId !== agent.id && !adoptedSessions.has(agent.id)) {
      await request({ action: 'adopt_session', sessionId: agent.id, originSessionId, title: row.text, sourceReceiptId: row.sourceReceiptId });
      adoptedSessions.add(agent.id);
    }
    const missed = !manual && clock() - Date.parse(occurrenceAt) >= 60000;
    const local = new Date(occurrenceAt).toLocaleString('zh-CN', { timeZone: row.timeZone });
    const text = `${missed ? `错过了 ${local} 的${row.kind === 'task' ? '定时任务' : '提醒'}，现在补${row.kind === 'task' ? '执行' : '提醒'}：` : row.kind === 'task' ? '定时任务：' : '提醒：'}${row.text}`;
    await request({ action: 'context', sessionId: originSessionId });
    if (row.kind === 'task') {
      const accepted = await request({ action: 'execute', sessionId: agent.id,
        ...(originSessionId && originSessionId !== agent.id ? { originSessionId, title: row.text } : {}),
        text: `现在执行定时任务：${row.text}`, deliveryId, sourceReceiptId: row.sourceReceiptId });
      row.lastResult = { state: 'queued', commandId: accepted.commandId };
    } else row.lastResult = { state: 'delivered' };
    const message = native.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'weftmate-reminder' } });
    const delivered = agent.session.append('user/message', message, { surfaceOp: 'append' });
    await ctx.sessions.flush(agent.session);
    const messageSeq = delivered?.seq ?? sessionEvents(agent.session).findLast(event => event.type === 'user/message' && (event.data?.id ?? event.data?.message?.id) === message.id)?.seq;
    bucket(agent.id).notifications.push({ id: notificationId, text, kind: row.kind, scheduledAt: occurrenceAt,
      scheduleId: row.id,
      createdAt: new Date(clock()).toISOString(), missed, messageId: message.id,
      ...(Number.isSafeInteger(messageSeq) ? { seq: messageSeq } : {}) });
    row.lastRunAt = new Date(clock()).toISOString();
  }
  function findScheduledByNativeId(sessionId, nativeId) {
    const local = Object.values(bucket(sessionId).items).find(candidate => candidate.state === 'scheduled' && candidate.nativeId === nativeId);
    if (local) return { row: local, originSessionId: local.originSessionId ?? sessionId };
    for (const [sid, sessionBucket] of Object.entries(state.sessions)) {
      const match = Object.values(sessionBucket.items ?? {}).find(candidate => candidate.state === 'scheduled' && candidate.nativeId === nativeId);
      if (match) return { row: match, originSessionId: match.originSessionId ?? sid };
    }
    return null;
  }
  async function due(agent, wakeMessages = []) {
    return serial(async () => {
      const rows = bucket(agent.id).items;
      const wakeItems = parseScheduleWakeMessages(wakeMessages);
      if (wakeItems.length > 0) {
        for (const item of wakeItems) {
          const found = findScheduledByNativeId(agent.id, item.id);
          if (!found) continue;
          const { row, originSessionId } = found;
          const occurrence = item.occurrenceAt ?? (row.nextRecord ?? row.record)?.scheduledAt ?? new Date(clock()).toISOString();
          const deliveryId = `${row.nativeId}-${occurrence}`;
          if (row.lastDeliveryKey === deliveryId) continue;
          await deliver(agent, row, occurrence, deliveryId, false, originSessionId);
          if (row.state === 'deleted') { await save(); continue; }
          if (['rrule', 'every', 'cron', 'daily', 'weekly'].includes(row.record?.kind)) {
            const current = await nativeActiveRecord(agent, row.nativeId);
            if (current) { row.record = current; row.nextRecord = current; }
            else if (row.repeat && row.repeat.kind !== 'interval') {
              const oldNativeId = row.nativeId;
              await renew(agent, row);
              if (oldNativeId && oldNativeId !== row.nativeId) {
                await call(agent, 'schedule_delete', { id: oldNativeId }).catch(() => {});
              }
            } else {
              row.state = 'completed';
              await call(agent, 'schedule_delete', { id: row.nativeId }).catch(() => {});
            }
          } else if (row.repeat && row.repeat.kind !== 'interval') {
            const oldNativeId = row.nativeId;
            await renew(agent, row);
            if (oldNativeId && oldNativeId !== row.nativeId) {
              await call(agent, 'schedule_delete', { id: oldNativeId }).catch(() => {});
            }
          } else {
            row.state = 'completed';
            await call(agent, 'schedule_delete', { id: row.nativeId }).catch(() => {});
          }
          row.lastDeliveryKey = deliveryId;
          await save();
        }
      }
      if (!hasLegacyFold) return;
      const events = sessionEvents(agent.session);
      const active = folded(agent);
      for (const row of Object.values(rows).filter(row => row.state === 'scheduled')) {
        const dispatch = events.findLast(event => event.type === 'schedule/change' && event.data.operation === 'dispatch' && event.data.id === row.nativeId);
        if (!dispatch || dispatch.seq <= (row.lastDispatchSeq ?? -1)) continue;
        const deliveryId = `${row.nativeId}-${dispatch.seq}`;
        const occurrence = row.record.kind === 'every'
          ? native.resolveEveryOccurrence(row.record, dispatch.data.acceptedAt ? Date.parse(dispatch.data.acceptedAt) : clock()).occurrenceAt
          : (row.nextRecord ?? row.record).scheduledAt;
        await deliver(agent, row, occurrence, deliveryId);
        if (row.state === 'deleted') { await save(); continue; }
        if (row.repeat && row.repeat.kind !== 'interval') {
          if (!active.some(r => r.id === row.nativeId)) await renew(agent, row);
        } else if (row.record.kind === 'every') {
          const current = active.find(r => r.id === row.nativeId);
          if (current) row.record = current;
          else await renew(agent, row);
        } else row.state = 'completed';
        row.lastDispatchSeq = dispatch.seq;
        await save();
      }
    });
  }
  async function manage(agent, action, id, input = {}, {storageOnly=false} = {}) {
    if(storageOnly && !['erase','forget'].includes(action)) throw new Error('SCHEDULE_UNAVAILABLE');
    if (action === 'list') return { items: items(agent) };
    if (action === 'notifications') return { items: structuredClone(bucket(agent.id).notifications) };
    return serial(async () => {
      const b = bucket(agent.id);
      b.operations ??= {};
      const encoded = JSON.stringify({ action, id, input }), hash = value => createHash('sha256').update(value).digest('hex'), fingerprint = hash(encoded);
      if (input.requestId && b.operations[input.requestId]) {
        const prior = b.operations[input.requestId];
        if (prior.fingerprint !== fingerprint && prior.fingerprint !== encoded) throw Object.assign(new Error('REQUEST_CONFLICT'), { status: 409 });
        if (prior.result?.erased) throw Object.assign(new Error('SOURCE_UNAVAILABLE'), { status:404 });
        return prior.result;
      }
      const done = async result => { const targetId = id ?? result.item?.id; if (input.requestId) b.operations[input.requestId] = { fingerprint, targetId, sourceReceiptId: input.sourceReceiptId ?? b.items[targetId]?.sourceReceiptId, result }; await save(); return result; };
      if(action==='memory_digest'){
        const policy=await request({action:'context',sessionId:agent.id});
        const prior=Object.values(b.items).find(row=>row.internal==='memory_digest');
        const repeat={kind:'weekly',weekday:input.weekday,time:`${input.time}:00`};
        const signature=JSON.stringify([input.enabled,repeat,policy.timeZone]);
        const priorActive = prior ? await nativeActiveRecord(agent, prior.nativeId) : null;
        if(prior?.signature===signature&&(!input.enabled||priorActive||(hasLegacyFold && sessionEvents(agent.session).some(event=>event.type==='schedule/change'&&event.data.operation==='dispatch'&&event.data.id===prior.nativeId&&event.seq>(prior.lastDispatchSeq??-1)))))return {ok:true};
        if(prior) await deleteNativeIfActive(agent, prior);
        if(!input.enabled){if(prior){prior.state='paused';prior.signature=signature;}return done({ok:true});}
        const prompt='WeftMate memory digest';
        const row={...prior,id:prior?.id??randomUUID(),internal:'memory_digest',signature,prompt,text:prompt,kind:'reminder',repeat,timeZone:policy.timeZone,
          state:'scheduled',createdAt:prior?.createdAt??new Date(clock()).toISOString()};
        await renew(agent,row);row.record=row.nextRecord;
        b.items[row.id]=row;return done({ok:true});
      }
      if (action === 'erase' || action === 'forget') {
        const removed = new Set(), nativeIds = new Set();
        for (const row of Object.values(b.items)) {
          if (action === 'forget' && !input.receiptIds?.includes(row.sourceReceiptId) && !input.sourceTexts?.some(text => text && (row.text.includes(text) || text.includes(row.text)))) continue;
          await deleteNativeIfActive(agent, row, storageOnly);
          removed.add(row.id); delete b.items[row.id];
          for (const event of sessionEvents(agent.session)) if (event.type === 'schedule/change' && event.data.operation === 'create' && event.data.schedule?.prompt === row.prompt) nativeIds.add(event.data.schedule.id);
          nativeIds.add(row.nativeId); nativeIds.add(row.record.id);
        }
        if (action === 'erase') delete state.sessions[agent.id];
        else {
          b.notifications = b.notifications.filter(n => !removed.has(n.scheduleId) && !input.sourceTexts?.some(text => text && n.text.includes(text)));
          for (const operation of Object.values(b.operations)) {
            let legacy; try { if(operation.fingerprint.startsWith('{'))legacy = JSON.parse(operation.fingerprint); } catch { /* Hash-only receipts. */ }
            operation.targetId ??= operation.result?.item?.id ?? legacy?.id;
            operation.sourceReceiptId ??= legacy?.input?.sourceReceiptId;
            if (legacy) operation.fingerprint = hash(operation.fingerprint);
            if (removed.has(operation.targetId) || input.receiptIds?.includes(operation.sourceReceiptId) || input.sourceTexts?.some(text=>text && JSON.stringify(operation.result).includes(text))) {
              if (operation.result?.item?.nativeId) nativeIds.add(operation.result.item.nativeId);
              operation.result = {erased:true};
            }
          }
        }
        await save(); return { ok: true, removedIds: [...removed], removedNativeIds: [...nativeIds] };
      }
      if (action === 'create' || action === 'edit') {
        const prior = action === 'edit' ? b.items[id] : null;
        if (action === 'edit' && (!prior || prior.state === 'deleted')) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
        if (prior && input.expectedRevision !== (prior.revision ?? 1)) throw Object.assign(new Error('REVISION_CHANGED'), { status: 409 });
        const policy = await request({ action: 'context', sessionId: agent.id });
        const content = scheduleContent(input.prompt);
        const at = content.repeat?.kind === 'interval' ? null : input.at ?? nextCalendarInput(content.repeat, policy.timeZone, clock());
        // Decode before removing the previous occurrence. DSH remains the time/DST authority.
        if (at) native.createAtScheduleRecord('validate', input.prompt, at, clock(), 'WeftMate schedule');
        const created = requireSuccess(await call(agent, 'schedule_create', { prompt: input.prompt, ...(at ? { at } : { every_seconds: content.repeat.seconds }) }));
        if (prior) await deleteNativeIfActive(agent, prior);
        const row = { ...prior, id: prior?.id ?? created.id, nativeId: created.id, prompt: input.prompt, ...content,
          timeZone: policy.timeZone, record: created, nextRecord: created, state: 'scheduled',
          sourceReceiptId: input.sourceReceiptId ?? prior?.sourceReceiptId, revision: (prior?.revision ?? 0) + 1,
          createdAt: prior?.createdAt ?? new Date(clock()).toISOString() };
        if (prior?.state === 'paused') { requireSuccess(await call(agent, 'schedule_delete', { id: created.id })); row.state = 'paused'; }
        b.items[row.id] = row;
        return done({ item: items(agent).find(r => r.id === row.id) });
      }
      const row = bucket(agent.id).items[id];
      if (!row || row.state === 'deleted') throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
      if (action === 'pause' || action === 'delete') {
        const current = await deleteNativeIfActive(agent, row);
        if (current) row.nextRecord = current;
        row.state = action === 'pause' ? 'paused' : 'deleted';
      } else if (action === 'resume') { if (row.state === 'paused') { row.record = row.nextRecord ?? row.record; await renew(agent, row); } }
      else if (action === 'run') await deliver(agent, row, new Date(clock()).toISOString(), `manual-${randomUUID()}`, true);
      else throw Object.assign(new Error('INVALID_REQUEST'), { status: 400 });
      row.revision = (row.revision ?? 1) + 1;
      return done({ ok: true });
    });
  }
  async function deleted(agent, nativeId) {
    return serial(async () => {
      const row = Object.values(bucket(agent.id).items).find(r => r.nativeId === nativeId);
      if (row) { row.state = 'deleted'; await save(); }
    });
  }
  const eraseStoredSession=id=>serial(async()=>{delete state.sessions[id];await save();return {ok:true,removedNativeIds:[]};});
  return { register, due, ensureAdopted, manage, deleted, bindNativeTools, eraseStoredSession, close: () => queue,
    // An empty bucket, such as one an earlier forget left behind, has nothing to list or forget.
    hasSession: id => { const b = state.sessions[id];
      return !!b && (Object.keys(b.items).length > 0 || b.notifications.length > 0 || Object.keys(b.operations ?? {}).length > 0); },
    notificationSources: sessionIds => sessionIds.filter(id => state.sessions[id]?.notifications?.length > 0),
    restoreSessionIds: () => Object.entries(state.sessions).filter(([, b]) => Object.values(b.items).some(r => r.state === 'scheduled')).map(([id]) => id) };
}
