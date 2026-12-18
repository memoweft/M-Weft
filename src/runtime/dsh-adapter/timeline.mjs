import { resolve } from 'node:path';
import { createHistoryCache } from './history-cache.mjs';
import { inspectSessionLog } from './persistence-compat.mjs';

/** Read the native immutable log without cloning it or activating an agent.
 * session-query.readEvent currently clones the whole source before slicing;
 * persistence.inspect uses DSH's revision-aware prepared-session cache instead.
 */
export function nativeTimelineLog(ctx, { cache = true } = {}) {
  const waiters = new Set(), pendingWaits = new Set(), pendingReads = new Set();
  let closed = false, closePromise, history;
  const STREAM_WAKE_MS = 16;
  const liveAttempts = new Map(), liveSeqs = new Map(), settledStreamSeqs = new Map(), wakeTimers = new Map();
  const subagentRecords = new Map();
  const clearWakeTimer = (sessionId) => {
    const timer = wakeTimers.get(sessionId);
    if (timer !== undefined) { clearTimeout(timer); wakeTimers.delete(sessionId); }
  };
  const wakeSession = (sessionId, nextSeq) => {
    clearWakeTimer(sessionId);
    for (const wake of waiters) wake(sessionId, nextSeq);
  };
  const scheduleStreamWake = (sessionId, immediate) => {
    const nextSeq = liveSeqs.get(sessionId) ?? -1;
    if (immediate) { wakeSession(sessionId, nextSeq); return; }
    if (wakeTimers.has(sessionId) || closed) return;
    const timer = setTimeout(() => {
      wakeTimers.delete(sessionId);
      if (!closed) for (const wake of waiters) wake(sessionId, liveSeqs.get(sessionId) ?? -1);
    }, STREAM_WAKE_MS);
    timer.unref?.();
    wakeTimers.set(sessionId, timer);
  };
  const recordSettledStream = (sessionId, committedSeq, anchorSeq) => {
    if (!Number.isSafeInteger(committedSeq) || !Number.isSafeInteger(anchorSeq)) return;
    let map = settledStreamSeqs.get(sessionId);
    if (!map) { map = new Map(); settledStreamSeqs.set(sessionId, map); }
    map.set(committedSeq, anchorSeq);
    if (map.size > 200) map.delete(map.keys().next().value);
  };
  const bumpLiveSeq = (sessionId, floor = -1) => {
    const prev = liveSeqs.get(sessionId);
    const next = prev === undefined ? floor : Math.max(prev + 1, floor);
    if (next >= 0) liveSeqs.set(sessionId, next);
    return next;
  };
  const cleanSubagentText = (value, max = 180) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const subagentTitleFromPrompt = (value) => {
    const text = cleanSubagentText(value, 240);
    if (!text) return '';
    const cleaned = text.replace(/^<[^>]+>[\s\S]*?<\/[^>]+>\s*/g, '').replace(/^\[[^\]]+\]\s*/g, '').trim();
    return cleaned.slice(0, 48);
  };
  const ensureSubagentRecord = (session) => {
    const parentId = session?.header?.parentSession;
    if (!session?.id || session?.header?.origin !== 'subagent' || typeof parentId !== 'string' || !parentId) return null;
    let rec = subagentRecords.get(session.id);
    if (!rec) {
      rec = {
        sessionId: session.id,
        parentSessionId: parentId,
        title: cleanSubagentText(ctx.get('sessionTitle')?.get(session)?.title || session.header.title || '', 48) || '',
        status: 'running',
        startedAt: Number.isFinite(session.header.createdAt) ? new Date(session.header.createdAt).toISOString() : new Date().toISOString(),
        endedAt: null,
        currentTool: null,
        stepCount: 0,
        livePreview: '',
        recentSteps: [],
      };
      subagentRecords.set(session.id, rec);
      if (subagentRecords.size > 120) {
        const oldest = [...subagentRecords.values()].find(item => item.status !== 'running');
        if (oldest) subagentRecords.delete(oldest.sessionId);
      }
    }
    return rec;
  };
  const wakeParentForSubagent = (rec, immediate = false) => {
    if (!rec?.parentSessionId) return;
    bumpLiveSeq(rec.parentSessionId, 0);
    scheduleStreamWake(rec.parentSessionId, immediate);
  };
  const index = new Map(), changed = new Map(); let initialized;
  ctx.on?.('session/event', (session, event) => {
    const attempt = liveAttempts.get(session.id);
    if (attempt && (event.type === 'assistant/message' || event.type === 'assistant/attempt' || event.type === 'turn/end') &&
        event.seq > attempt.startedAfterSeq) {
      if (event.type === 'assistant/message') recordSettledStream(session.id, event.seq, attempt.anchorSeq);
      liveAttempts.delete(session.id);
    }
    if (event.type === 'turn/end') {
      const row = index.get(session.id);
      if (row && row.running) { row.running = false; changed.set(session.id, row); }
    }
    if (event.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.trim()) {
      const row = index.get(session.id);
      if (row) { row.title = event.data.title.trim(); changed.set(session.id, row); }
    }
    const sub = ensureSubagentRecord(session);
    if (sub) {
      const evTime = Number.isFinite(event.time) ? new Date(event.time).toISOString() : new Date().toISOString();
      if (event.type === 'user/message' && !sub.title) {
        const parts = event.data?.message?.content ?? event.data?.content ?? [];
        const raw = Array.isArray(parts) ? parts.filter(p => p?.type === 'text').map(p => p.text).join(' ') : '';
        const candidate = subagentTitleFromPrompt(raw);
        if (candidate) sub.title = candidate;
      } else if (event.type === 'turn/start') {
        sub.status = 'running';
        sub.endedAt = null;
      } else if (event.type === 'tool/call') {
        const toolName = typeof event.data?.name === 'string' ? event.data.name : 'tool';
        const summary = describeTool(toolName, event.data?.arguments);
        sub.stepCount++;
        sub.currentTool = { callId: event.data?.callId ?? null, toolName, summary };
        sub.recentSteps.push({ callId: event.data?.callId ?? null, toolName, summary, state: 'running' });
        if (sub.recentSteps.length > 6) sub.recentSteps.shift();
      } else if (event.type === 'tool/result') {
        const callId = event.data?.message?.source?.callId ?? event.data?.message?.content?.find(p => p?.type === 'tool-result')?.toolCallId;
        const failed = event.data?.error !== undefined || event.data?.message?.content?.some(p => p?.type === 'tool-result' && p.isError === true);
        const match = callId ? sub.recentSteps.findLast(s => s.callId === callId) : sub.recentSteps.at(-1);
        if (match) match.state = failed ? 'failed' : 'completed';
        if (!callId || sub.currentTool?.callId === callId) sub.currentTool = null;
      } else if (event.type === 'assistant/message') {
        const parts = event.data?.message?.content ?? event.data?.content ?? [];
        const text = Array.isArray(parts) ? parts.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join(' ') : '';
        const reasoning = Array.isArray(parts) ? parts.filter(p => p?.type === 'reasoning' && typeof p.text === 'string').map(p => p.text).join(' ') : '';
        const preview = cleanSubagentText(text || reasoning, 220);
        if (preview) sub.livePreview = preview;
      } else if (event.type === 'turn/end') {
        const kind = event.data?.reason?.kind;
        sub.status = kind === 'error' || kind === 'blocked' ? 'failed' : kind === 'aborted' ? 'aborted' : 'completed';
        sub.endedAt = evTime;
        sub.currentTool = null;
      }
      wakeParentForSubagent(sub, ['turn/start', 'turn/end', 'tool/call'].includes(event.type));
    }
    const next = bumpLiveSeq(session.id, event.seq);
    wakeSession(session.id, next);
  });
  ctx.on?.('agent/assistant-stream', ({ agent, frame } = {}) => {
    const session = agent?.session ?? (frame?.sessionId ? ctx.get?.('sessions')?.get(frame.sessionId) : null);
    const sessionId = session?.id;
    if (!sessionId || !frame) return;
    if (frame.type === 'start') {
      const events = sessionEvents(session);
      const startedAfterSeq = Number.isSafeInteger(session.seq) && session.seq > 0
        ? session.seq - 1 : (events?.at(-1)?.event ?? events?.at(-1))?.seq ?? -1;
      liveAttempts.set(sessionId, {
        attemptId: frame.attemptId,
        startedAfterSeq,
        anchorSeq: startedAfterSeq + 1,
        turn: frame.turn,
        step: frame.step,
        time: Date.now(),
        text: '',
        modelThinking: '',
        thinkingStart: undefined,
        thinkingEnd: undefined,
        finished: false,
        cursor: Math.max(liveSeqs.get(sessionId) ?? -1, startedAfterSeq),
      });
      return;
    }
    if (frame.type === 'chunk') {
      let attempt = liveAttempts.get(sessionId);
      if (!attempt || attempt.attemptId !== frame.attemptId) {
        const events = sessionEvents(session);
        const startedAfterSeq = Number.isSafeInteger(session.seq) && session.seq > 0
          ? session.seq - 1 : (events?.at(-1)?.event ?? events?.at(-1))?.seq ?? -1;
        attempt = {
          attemptId: frame.attemptId,
          startedAfterSeq,
          anchorSeq: startedAfterSeq + 1,
          turn: frame.turn,
          step: frame.step,
          time: Number.isFinite(frame.time) ? frame.time : Date.now(),
          text: '',
          modelThinking: '',
          thinkingStart: undefined,
          thinkingEnd: undefined,
          finished: false,
          cursor: Math.max(liveSeqs.get(sessionId) ?? -1, startedAfterSeq),
        };
        liveAttempts.set(sessionId, attempt);
      }
      const chunk = frame.chunk, now = Number.isFinite(frame.time) ? frame.time : Date.now();
      let changed = false, immediate = false;
      if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
        if (!attempt.modelThinking) {
          attempt.time = now;
          attempt.thinkingStart = now;
          immediate = true;
        }
        attempt.modelThinking += chunk.text;
        attempt.thinkingEnd = now;
        changed = true;
      } else if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
        if (!attempt.text) {
          if (!attempt.modelThinking) attempt.time = now;
          if (attempt.modelThinking) attempt.thinkingEnd = now;
          immediate = true;
        }
        attempt.text += chunk.text;
        changed = true;
      } else if (chunk?.type === 'finish') {
        attempt.finished = true;
        if (attempt.modelThinking && !attempt.text) attempt.thinkingEnd = now;
        changed = true;
        immediate = true;
      }
      if (changed) {
        const sub = ensureSubagentRecord(session);
        if (sub) {
          const preview = cleanSubagentText((attempt.text || attempt.modelThinking).slice(-240), 220);
          if (preview) sub.livePreview = preview;
          wakeParentForSubagent(sub, false);
        }
        attempt.cursor = bumpLiveSeq(sessionId, attempt.anchorSeq);
        scheduleStreamWake(sessionId, immediate);
      }
      return;
    }
    if (frame.type === 'end') {
      const attempt = liveAttempts.get(sessionId);
      if (attempt && attempt.attemptId === frame.attemptId) {
        if (frame.outcome?.kind === 'committed' && frame.outcome.eventType === 'assistant/message') {
          recordSettledStream(sessionId, frame.outcome.seq, attempt.anchorSeq);
        }
        liveAttempts.delete(sessionId);
        const next = bumpLiveSeq(sessionId, frame.outcome?.seq ?? attempt.anchorSeq);
        wakeSession(sessionId, next);
      }
    }
  }, { global: true });
  const summary = (session, prior = {}) => ({ ...prior, sessionId:session.id,
    agentPreset:session.header.agentPreset, ...(session.header.origin ? {origin:session.header.origin} : {}),
    ...(session.header.parentSession ? {parentSessionId:session.header.parentSession} : {}),
    title:ctx.get('sessionTitle')?.get(session)?.title ?? prior.title ?? '新对话',
    running:ctx.get('agents')?.get(session.id)?.status === 'running',
    projections:ctx.get('sessionProjections')?.snapshot(session) ?? prior.projections });
  ctx.on?.('session/created', session => {
    const row=summary(session);index.set(session.id,row);changed.set(session.id,row);
    const sub = ensureSubagentRecord(session);
    if (sub) wakeParentForSubagent(sub, true);
  });
  ctx.on?.('session/disposed', session => {
    liveAttempts.delete(session.id); clearWakeTimer(session.id);
    const row=index.get(session.id);if(row){row.running=false;changed.set(session.id,row);}
    const sub = subagentRecords.get(session.id);
    if (sub && sub.status === 'running') {
      sub.status = 'completed';
      sub.endedAt = new Date().toISOString();
      sub.currentTool = null;
      wakeParentForSubagent(sub, true);
    }
  });
  ctx.on?.('agent/status', ({ agent, status } = {}) => {
    const sessionId = agent?.id ?? agent?.session?.id;
    if (!sessionId) return;
    const row = index.get(sessionId);
    if (row) { row.running = status === 'running'; changed.set(sessionId, row); }
    const sub = agent?.session ? ensureSubagentRecord(agent.session) : subagentRecords.get(sessionId);
    if (sub) {
      if (status === 'running') { sub.status = 'running'; sub.endedAt = null; }
      else if (sub.status === 'running') { sub.status = 'completed'; sub.endedAt = new Date().toISOString(); sub.currentTool = null; }
      wakeParentForSubagent(sub, true);
    }
  }, { global: true });
  const ensureIndex = async load => {
    initialized ||= Promise.resolve().then(load).then(value => {
      for (const row of value.items ?? []) index.set(row.sessionId,row);
      for (const [id,row] of changed) row ? index.set(id,row) : index.delete(id);
    }).catch(error => { initialized=null;throw error; });
    await initialized;
  };
  const one = id => {
    const row = index.get(id), live = ctx.get('sessions')?.get(id);
    if (!live) return row;
    const next = summary(live, row);
    if (row) row.running = next.running;
    return next;
  };
  const listSessions = async load => {
    await ensureIndex(load);
    const rows=[];
    for (const id of index.keys()) rows.push(one(id));
    return {items:rows};
  };
  const sessionEvents = s => typeof s?.snapshotEvents === 'function' ? s.snapshotEvents() : s?.events
  const read = async (sessionId) => {
    const live = ctx.get('sessions')?.get(sessionId)
    if (live) return sessionEvents(live)
    const persistence = ctx.get('sessionPersistence')
    if (!persistence) throw Object.assign(new Error('session not found'), { code: 'session-not-found' })
    return (await inspectSessionLog(persistence, sessionId)).events
  }
  read.waitForChange = (sessionId, seq, ms, signal, admission) => {
    // An already cancelled request never reads native storage or registers.
    if (signal?.aborted || closed) return Promise.resolve();
    const pending = (async () => {
      let release, awakened = false;
      const changed = new Promise(resolve => { release = () => { awakened = true; resolve(); }; });
      const wake = (id, next) => { if (id === null || id === sessionId && next > seq) release(); };
      const abort = () => release();
      // Register both event and cancellation before querying the snapshot.
      waiters.add(wake);
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(release, ms);
      try {
        // Recheck after registration so events during the native read wake us.
        if (closed || signal?.aborted) return;
        // Cancelling a response does not cancel persistence.inspect. Its own
        // lease remains admitted until the physical read actually settles.
        const releaseRead = admission?.onRead();
        const reading = read(sessionId);
        pendingReads.add(reading);
        reading.finally(() => { pendingReads.delete(reading); releaseRead?.(); }).catch(() => {});
        const events = await Promise.race([reading, changed.then(() => null)]);
        if (events === null) return;
        const currentSeq = Math.max((events.at(-1)?.event ?? events.at(-1))?.seq ?? -1, liveSeqs.get(sessionId) ?? -1);
        if (closed || signal?.aborted || awakened || currentSeq > seq) return;
        // Wait only if this response's watermark is still current.
        admission?.onWaiting();
        await changed;
      } finally {
        // Every timeout, cancellation and dispose removes both registrations.
        clearTimeout(timer);
        waiters.delete(wake);
        signal?.removeEventListener('abort', abort);
      }
    })();
    pendingWaits.add(pending);
    pending.finally(() => pendingWaits.delete(pending)).catch(() => {});
    return pending;
  };
  Object.defineProperty(read, 'closed', { get: () => closed });
  read.close = () => {
    if (closePromise) return closePromise;
    closed = true;
    for (const timer of wakeTimers.values()) clearTimeout(timer);
    wakeTimers.clear();
    // Revoke pending waits first; the cache stays available until they settle.
    for (const wake of [...waiters]) wake(null, Infinity);
    closePromise = Promise.allSettled([...pendingWaits, ...pendingReads]).then(() => history?.close());
    return closePromise;
  };
  // cache:false has exactly the same lifecycle as the cached branch.
  ctx.effect?.(() => () => read.close(), 'weftmate native timeline');
  read.liveAttempt = id => {
    const attempt = liveAttempts.get(id);
    return attempt ? { ...attempt } : null;
  };
  read.liveSeq = id => liveSeqs.get(id) ?? -1;
  read.settledStreamSeq = (id, committedSeq) => settledStreamSeqs.get(id)?.get(committedSeq);
  read.subagents = (parentSessionId) => {
    if (typeof parentSessionId !== 'string' || !parentSessionId) return [];
    const sessions = ctx.get?.('sessions');
    if (sessions && typeof sessions.values === 'function') {
      for (const session of sessions.values()) {
        if (session?.header?.origin === 'subagent' && session.header.parentSession === parentSessionId) {
          ensureSubagentRecord(session);
        }
      }
    }
    return [...subagentRecords.values()]
      .filter(item => item.parentSessionId === parentSessionId)
      .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)))
      .slice(-12)
      .map((item, idx) => ({
        sessionId: item.sessionId,
        title: item.title || `子代理 #${idx + 1}`,
        status: item.status,
        startedAt: item.startedAt,
        ...(item.endedAt ? { endedAt: item.endedAt } : {}),
        ...(item.currentTool ? { currentTool: item.currentTool.summary } : {}),
        stepCount: item.stepCount,
        ...(item.livePreview ? { livePreview: item.livePreview } : {}),
        recentSteps: item.recentSteps.map(s => ({ toolName: s.toolName, summary: s.summary, state: s.state })),
      }));
  };
  read.listSessions=listSessions;
  read.sessionSummary=async(id,load)=>{await ensureIndex(load);return one(id);};
  read.refreshSession=async(id,load)=>{
    await ensureIndex(load);
    // Erasure disposes the live session and rewrites its persisted title and
    // projections. Reload that row instead of retaining the pre-erasure index.
    const row=(await load()).items?.find(item=>item.sessionId===id);
    row ? index.set(id,row) : index.delete(id); changed.set(id,row ?? null);
  };
  read.removeSession=id=>{index.delete(id);changed.set(id,null);};
  const persistence = ctx.get('sessionPersistence');
  if (!cache || !persistence?.config?.root || !(persistence.listSnapshots || persistence.list)) return read;
  history = createHistoryCache({ file: resolve(persistence.config.root, '..', 'weftmate-history.sqlite'), readNative: read,
    async source(id) {
      const live = ctx.get('sessions')?.get(id);
      const artifact = live ? {meta:live.header,events:sessionEvents(live)} : await inspectSessionLog(persistence, id);
      // Native logs are immutable and append-only; fingerprint a bounded suffix
      // so reading a page never serializes the entire conversation.
      const {meta = {}, events} = artifact;
      const fingerprint = entry => {
        const event = entry?.event ?? entry, data = event?.data;
        return [event?.seq,event?.at,event?.time,event?.type,data?.id,data?.text?.length,data?.modelThinking?.length,
          Array.isArray(data?.content) ? data.content.map(part => [part.type,part.text?.length]) : data?.content?.length];
      };
      const revision=JSON.stringify([meta.id,meta.version,meta.revision,meta.createdAt,meta.updatedAt,meta.agentPreset,meta.cwd,
        meta.origin,meta.parentSession,events.length,fingerprint(events[0]),events.slice(-4).map(fingerprint)]);
      return {revision,events:artifact.events};
    } });
  read.historyPage = (id, options, project) => history.read(id, options, project);
  read.invalidate = id => history.invalidate(id);
  read.setProjector = project => {
    ctx.on?.('agent/status', ({ agent, status }) => {
      if (status !== 'idle' || agent.session.header.agentPreset !== 'personal-remote') return;
      // Native idle boundaries incrementally maintain a restart-ready cache.
      void history.read(agent.session.id, { limit: 1 }, (entries, options) => project(agent.session.id, entries, options)).catch(() => {});
    }, { global: true });
  };
  return read;
}

export function toolArguments(value) {
  try { return typeof value === 'string' ? JSON.parse(value) : value ?? {} } catch { return {} }
}

export function describeTool(name, value) {
  const args = toolArguments(value)
  const short = (text) => String(text ?? '').replace(/\s+/g, ' ').slice(0, 100)
  const baseName = (file) => typeof file === 'string' && file ? file.split(/[\\/]/).at(-1) : ''
  if (/^(read|read_file|personal_read_project_file)$/.test(name)) {
    return Array.isArray(args.paths) ? `读取 ${args.paths.length} 个文件` : '读取文件'
  }
  if (name === 'read_image') {
    const file = baseName(args.file_path ?? args.filePath ?? args.path)
    return file ? `查看图片 ${file}` : '查看图片'
  }
  if (/^(shell|bash|pwsh|powershell|exec_command|run_command)$/.test(name)) return `运行命令 ${short(args.command ?? args.cmd ?? args.script)}`.trim()
  if (/browser|web_fetch|web_search/.test(name)) {
    let host = ''; try { host = new URL(args.url).host } catch { /* Search has no URL. */ }
    if (name === 'browser') {
      const target = short(args.text || args.ref || args.selector || '').slice(0, 32);
      if (args.action === 'snapshot') return '查看网页元素';
      if (args.action === 'click') return target ? `点击网页「${target}」` : '点击网页元素';
      if (args.action === 'type') return target ? `在网页填写「${target}」` : '填写网页内容';
      if (args.action === 'press') return args.key ? `网页按键 ${short(args.key).slice(0, 20)}` : '网页按键操作';
      if (args.action === 'scroll') return '滚动网页';
      if (args.action === 'wait') return target ? `等待网页出现「${target}」` : '等待网页加载';
      if (args.action === 'upload') return `上传 ${Array.isArray(args.filePaths) ? args.filePaths.length : 1} 个文件到网页`;
      if (args.action === 'screenshot') return '截取网页画面';
    }
    return host ? `打开网页 ${host}` : /search/.test(name) ? '搜索网页' : '读取网页'
  }
  return ({ write: '写入文件', write_file: '写入文件', create_file: '写入文件', edit: '修改文件', apply_patch: '修改文件',
    str_replace_editor: args.command === 'view' ? '读取文件' : args.command === 'create' ? '写入文件' : '修改文件',
    glob: '查找文件', grep: '搜索内容', todo: '更新计划', todo_write: '更新计划', subagent: '启动子代理',
    spawn_agent: '启动子代理', subagent_fork: '分支子代理', wait_agent: '协同子代理', list_agents: '查看子代理', close_agent: '结束子代理', send_message: '发送协同消息',
    workflow: '运行工作流', run_workflow: '运行工作流',
    working_directory: '查看工作目录', agent_instructions: '读取项目说明',
    ask_user_question: '请求补充信息', load_tools: '准备可用工具', skill: '加载技能', present: '交付文件',
    office_render: '处理文档', office_convert: '转换文档', office_recalculate: '重算表格',
    get_current_time: '查看当前时间', read_local_time: '查看当前时间', compaction: '压缩对话上下文',
    get_goal: '查看任务目标', create_goal: '建立任务目标', update_goal: '更新任务目标',
    run_code: '运行脚本', job_output: '查看后台命令输出', job_list: '查看后台命令', job_kill: '结束后台命令',
    schedule_create: '建立定时安排', schedule_list: '查看定时安排', schedule_delete: '删除定时安排', schedule_manage: '管理定时安排', health_query: '查看健康趋势',
    desktop: '操控电脑桌面', phone: '操控手机', read_conversation: '读取其他对话',
    enter_plan_mode: '开始规划', exit_plan_mode: '提交执行计划', weftmod_script: '操作电脑应用' })[name] ?? '调用扩展服务'
}
