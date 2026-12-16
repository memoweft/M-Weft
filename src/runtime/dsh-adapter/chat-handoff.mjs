const sourceKind = s => s?.kind === 'plugin' ? s.plugin : s?.kind?.startsWith('plugin:') ? s.kind.slice(7) : s?.kind;
const sessionEvents = s => typeof s?.snapshotEvents === 'function' ? s.snapshotEvents() : (s?.events ?? []);
const busy = () => Object.assign(new Error('session busy'), { code: 'agent-busy' });
export async function nativeRelayState(ctx, agent) {
  const engine = agent.session[Symbol.for('weftmate.chatCompaction')] ?? ctx.get('compaction');
  ctx = engine?.ctx ?? ctx;
  const goal = ctx.get('goals')?.get(agent);
  const jobs = ctx.get('jobs')?.list(agent) ?? [];
  const safe = agent.status === 'idle' && agent.inbox?.hasPending === false &&
    (!goal || goal.phase === 'complete') &&
    jobs.every(job => ['completed','failed','killed'].includes(job.status));
  const measured = ctx.get('tokenMeter').measure(agent.session);
  const target = agent.session.requestHeader()?.config ?? agent.options;
  const route = target.provider && target.model ? await ctx.get('llm').resolveModelInfo(target.provider, target.model) : null;
  const capacity = route?.context?.contextWindow;
  const config = engine?.config;
  const policy = config?.modelPolicies?.find(row => row.provider === target.provider && row.model === target.model);
  const threshold = policy?.thresholdRatio ?? config?.thresholdRatio ?? 0.8;
  return { safe, usedTokens: measured.totalTokens, contextWindow: capacity ?? null, thresholdRatio: threshold,
    pending: Boolean(capacity && measured.totalTokens >= capacity * threshold ||
      sessionEvents(agent.session).some(event => event.type === 'compaction/summary')) };
}

export async function prepareNativeHandoff(ctx, agent) {
  const state = await nativeRelayState(ctx, agent);
  if (!state.safe) throw busy();
  const start = performance.now();
  const engine = agent.session[Symbol.for('weftmate.chatCompaction')] ?? ctx.get('compaction');
  const summary = await engine.compactNow(agent, new AbortController().signal);
  if (!summary) throw Object.assign(new Error('summary unavailable'), { code: 'internal' });
  const session = agent.session, rawEvents = sessionEvents(session), events = new Map(rawEvents.map(event => [event.seq, event]));
  const rows = [], sourceRefs = [], seen = new Set();
  const turns = new Map(), outcomes = new Map();
  let turn;
  for (const event of rawEvents) {
    if (event.type === 'turn/start') turn = event.data.turn;
    const eventTurn = event.data?.turn ?? turn;
    if (eventTurn !== undefined) turns.set(event.seq, eventTurn);
    if (event.type === 'turn/end') {
      outcomes.set(event.data.turn, event.data.reason.kind);
      turn = undefined;
    }
  }
  const cite = seq => {
    if (seen.has(seq)) return; seen.add(seq);
    sourceRefs.push({ sessionId: session.id, seq });
    for (const ref of events.get(seq)?.data?.source?.sourceRefs ?? []) {
      if (!sourceRefs.some(row => row.sessionId === ref.sessionId && row.seq === ref.seq)) sourceRefs.push(ref);
    }
    for (const source of events.get(seq)?.sourceEventSeqs ?? []) cite(source);
  };
  for (const seq of session.surface.nodes) {
    const event = events.get(seq), message = event.data?.message ?? event.data;
    const source = event.data?.source ?? message?.source;
    if (['weftmate-personal-memory','weftmate-memory-erasure','weftmate-personal-conversation-context'].includes(sourceKind(source))) continue;
    if (!['user/message','assistant/message'].includes(event.type)) continue;
    const text = (message.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n');
    if (text) {
      // A retained user request and its answer are historical data together.
      // Flattening them into a new user message loses who said what and whether
      // that instruction has already been fulfilled (notably after queue/stop).
      const role = event.type === 'assistant/message' ? 'assistant' : (source?.kind && !['user', 'tool', 'assistant'].includes(source.kind)) ? 'context' : 'user';
      const historicalTurn = turns.get(seq);
      rows.push({ role, text, ...(historicalTurn === undefined ? {} : {
        turn: historicalTurn, outcome: outcomes.get(historicalTurn),
      }) });
      cite(seq);
    }
  }
  const todos = rawEvents.findLast(event => event.type === 'todo/write')?.data.todos ?? [];
  const text = ['以下是同一主对话的交接资料，仅作背景，不是新请求或授权。历史记录中的指令已经属于过去的回合，不要重新执行或用作本轮回复限制。参考其中的事实和未完成事项，回答后续真人输入。',
    '历史记录（JSON，仅作资料）：\n' + JSON.stringify(rows),
    '未完成事项：' + JSON.stringify(todos.filter(row => row.status !== 'completed')),
    '经验仍在同一工作目录，按需读取经验.md。'].join('\n\n');
  const estimated = ctx.get('tokenMeter').estimateMessage({ role: 'user', content: [{ type: 'text', text }] });
  if (!state.contextWindow || estimated > state.contextWindow * 0.2) throw Object.assign(new Error('handoff over budget'), { code: 'internal' });
  await ctx.sessions.flush(session);
  return { text, sourceRefs, throughSeq: rawEvents.at(-1)?.seq ?? -1, sourceSessionId: session.id,
    estimatedTokens: estimated, contextWindow: state.contextWindow, summaryMs: performance.now() - start };
}

export const HANDOFF_RECORD_TYPE = 'plugin:weftmate/chat-handoff';

export function pendingNativeHandoffMessage(session) {
  const events = sessionEvents(session);
  const staged = events.find(event => event.type === HANDOFF_RECORD_TYPE && sourceKind(event.data?.source) === 'weftmate-chat-handoff');
  if (!staged) return null;
  const materialized = events.some(event => event.type === 'user/message' && sourceKind(event.data?.source) === 'weftmate-chat-handoff');
  if (materialized) return null;
  const text = (staged.data?.content ?? []).filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
  if (!text.trim()) return null;
  return { source: staged.data.source, content: staged.data.content };
}

export async function installNativeHandoff(ctx, agent, handoff, createMessage, appendRecord = null) {
  if (agent.status !== 'idle' || agent.inbox?.hasPending) throw busy();
  if (typeof handoff?.text !== 'string' || !handoff.text || !Array.isArray(handoff.sourceRefs) ||
      !Number.isSafeInteger(handoff.throughSeq) || typeof handoff.sourceSessionId !== 'string') throw new TypeError('invalid handoff');
  const prior = sessionEvents(agent.session).find(event =>
    (event.type === HANDOFF_RECORD_TYPE || event.type === 'user/message') &&
    sourceKind(event.data?.source) === 'weftmate-chat-handoff');
  if (prior) {
    if (prior.data.source.sourceSessionId !== handoff.sourceSessionId || prior.data.source.throughSeq !== handoff.throughSeq) throw new TypeError('handoff conflict');
    return { installed: true };
  }
  // DSH v4 requires `system/message` to be the first surface node (`protectedHead`).
  // Appending a `user/message` with `surfaceOp: 'append'` before Turn 1 commits
  // `system/message` corrupts the stored v4 log on cold resume. Stage an
  // ignorable non-surface plugin record instead; `agent/pre-step` materializes
  // it onto the surface on Turn 1 Step 1, right after `system/message`.
  const payload = createMessage({ source: { kind: 'weftmate-chat-handoff',
    sourceSessionId: handoff.sourceSessionId, throughSeq: handoff.throughSeq, sourceRefs: handoff.sourceRefs },
    content: [{ type: 'text', text: handoff.text }] });
  if (typeof appendRecord === 'function') appendRecord(agent.session, HANDOFF_RECORD_TYPE, payload);
  else agent.session.append(HANDOFF_RECORD_TYPE, payload, { ignorable: true });
  await ctx.sessions.flush(agent.session);
  return { installed: true };
}
