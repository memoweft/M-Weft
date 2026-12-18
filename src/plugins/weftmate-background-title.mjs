import { Config, apply as applyTitle } from '@deepseek-ai/dsh-session-title-first-prompt-llm';
import { runWithModelSlot } from '../model-scheduler-client.mjs';
import { normalizeSessionTitle } from '@deepseek-ai/dsh-session-title';
export { Config };
export const name = 'session-title-first-prompt-llm';
export const inject = ['sessionTitle', 'llm', 'sessions'];

const TITLE_PREFIX_RE = /^(?:标题|对话标题|主题|title)\s*[:：]\s*/iu;
const WRAPPING_QUOTES = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
  ['【', '】'],
];

function cleanGeneratedTitle(raw) {
  let text = String(raw || '').replace(/\s+/g, ' ').trim();
  text = text.replace(TITLE_PREFIX_RE, '').trim();
  text = text.replace(/[。！!？?，,；;：:.…]+$/u, '').trim() || text;
  for (const [open, close] of WRAPPING_QUOTES) {
    if (text.startsWith(open) && text.endsWith(close) && text.length > open.length + close.length) {
      text = text.slice(open.length, text.length - close.length).trim();
    }
  }
  const trimmed = text.replace(/[。！!？?，,；;：:.…]+$/u, '').trim();
  return trimmed || text;
}

export function titleForConversation(result, messages, targetCharacters) {
  const cleaned = cleanGeneratedTitle(result?.title);
  if (cleaned && cleaned !== result?.title) {
    result = { ...result, title: normalizeSessionTitle(cleaned, Number.MAX_SAFE_INTEGER) };
  }
  const first = String(messages[0]?.text || '');
  // The observed failure is an English title for Chinese input. Preserve the
  // user's own topic when a model ignores the language instruction; no retry.
  if (/\p{Script=Han}/u.test(first) && !/[\u3040-\u30ff\uac00-\ud7af]/u.test(first) && !/\p{Script=Han}/u.test(result.title)) {
    const text = first.slice(first.search(/\p{Script=Han}/u)).replace(/\s+/g, ' ').trim();
    return { ...result, title: normalizeSessionTitle(Array.from(text).slice(0, targetCharacters).join(''), Number.MAX_SAFE_INTEGER) };
  }
  return result;
}

export function titleLanguageInstruction(messages) {
  const framed = messages.flatMap(message => message.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n');
  let source = framed;
  try { source = JSON.parse(framed.slice(framed.indexOf('['))).map(message => message.text || '').join('\n'); } catch { /* The first prompt remains the language source. */ }
  const language = /[\u3040-\u30ff]/u.test(source) ? 'Japanese' : /[\uac00-\ud7af]/u.test(source) ? 'Korean' : /\p{Script=Han}/u.test(source) ? 'Chinese' : '';
  return language
    ? `The human conversation is in ${language}. Write the title in ${language}, even when it mentions English tool names, filenames or code. Do not translate the conversation into an English title. Summarize the user's core topic or goal concisely (about 6-12 characters for CJK) instead of copying opening filler words, stack traces, or raw IDs; output only the plain title with no quotes or trailing punctuation.`
    : 'Write the title in the language of the human conversation, ignoring filenames, code and tool names when choosing its language. Summarize the core topic concisely instead of copying raw prefixes, error headers, or IDs; output only the plain title with no quotes or trailing punctuation.';
}

const sessionEventsOf = session => typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : (Array.isArray(session?.events) ? session.events : []);

function hasHumanMessage(session) {
  return sessionEventsOf(session).some(event =>
    event?.type === 'user/message' && event.data?.source?.kind === 'user');
}

function hasOpenTurn(session) {
  const last = sessionEventsOf(session).findLast(event => event?.type === 'turn/start' || event?.type === 'turn/end');
  return last?.type === 'turn/start';
}

export function apply(ctx, config) {
  const effectiveConfig = config && typeof config === 'object'
    ? { ...config, maxOutputTokens: Math.max(Number(config.maxOutputTokens) || 0, 256) }
    : config;
  const title = new Proxy(ctx.sessionTitle, { get(target, method) {
    if ((method === 'register' || method === 'registerProvider') && typeof target[method] === 'function') return provider => target[method]({ ...provider,
      generate: async request => {
        const scheduler = process.env.WEFTMATE_MODEL_SCHEDULER_URL;
        if (scheduler && request.route) {
          const query = new URLSearchParams({ sessionId: request.session.id, profileId: request.route.provider });
          const response = await fetch(`${scheduler}/route?${query}`, { signal: request.signal });
          if (!response.ok) throw new Error('BACKGROUND_MODEL_UNAVAILABLE');
          request = { ...request, route: await response.json() };
        }
        const result = await runWithModelSlot('background', request.signal, () => provider.generate(request),
          scheduler, { profileId: request.route?.provider ?? '' });
        return titleForConversation(result, request.messages, effectiveConfig?.targetCjkCharacters ?? 12);
      },
    });
    const value = Reflect.get(target, method);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const llm = new Proxy(ctx.llm, { get(target, method) {
    if (method === 'prepareCall' && typeof target.prepareCall === 'function') return async (callConfig, signal, configure) => {
      const call = await target.prepareCall(callConfig, signal, configure);
      return { ...call, stream: options => call.stream(options.purpose === 'session-title'
        ? { ...options, system: `${options.system}\n${titleLanguageInstruction(options.messages)}` } : options) };
    };
    if (method === 'stream') return options => target.stream(options.purpose === 'session-title'
      ? { ...options, system: `${options.system}\n${titleLanguageInstruction(options.messages)}` } : options);
    const value = Reflect.get(target, method);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  applyTitle(new Proxy(ctx, { get(target, property) {
    return property === 'sessionTitle' ? title : property === 'llm' ? llm : Reflect.get(target, property);
  } }), effectiveConfig);

  // Automatic recovery when initial Turn-1 title generation failed (e.g. long turn held the local
  // model slot past undici headersTimeout, interrupt, or app restart) and quiet backfill when an
  // existing idle session is still stuck on a raw truncated fallback title. Never overrides user
  // or provider titles.
  if (typeof ctx.on === 'function' && typeof ctx.sessionTitle?.refresh === 'function' && typeof ctx.sessionTitle?.get === 'function') {
    const MAX_RECOVERY_ATTEMPTS = 3;
    const pendingTimers = new Map();
    const activeControllers = new Map();
    const attempts = new Map();
    let disposed = false;

    const clearSessionRecovery = sessionId => {
      const timer = pendingTimers.get(sessionId);
      if (timer !== undefined) { clearTimeout(timer); pendingTimers.delete(sessionId); }
      const controller = activeControllers.get(sessionId);
      if (controller) { controller.abort(); activeControllers.delete(sessionId); }
    };

    const isLive = session => {
      if (!session || typeof session.id !== 'string' || session.header?.origin === 'subagent') return false;
      if (typeof ctx.sessions?.get === 'function' && ctx.sessions.get(session.id) !== session) return false;
      return true;
    };

    const needsAiTitle = session => {
      if (!isLive(session)) return false;
      const current = ctx.sessionTitle.get(session);
      if (current && current.source?.kind && current.source.kind !== 'fallback') return false;
      if (!hasHumanMessage(session)) return false;
      const hasRoute = Boolean(session.requestHeader?.()?.config || process.env.WEFTMATE_MODEL_SCHEDULER_URL);
      return hasRoute;
    };

    const scheduleFallbackRefresh = (session, delayMs = 1200) => {
      if (disposed || !needsAiTitle(session)) return;
      const sessionId = session.id;
      if (activeControllers.has(sessionId) || pendingTimers.has(sessionId)) return;
      const used = attempts.get(sessionId) ?? 0;
      if (used >= MAX_RECOVERY_ATTEMPTS) return;
      const timer = setTimeout(async () => {
        pendingTimers.delete(sessionId);
        if (disposed || !needsAiTitle(session)) return;
        const agent = ctx.get?.('agents')?.get?.(sessionId);
        const agentRunning = agent?.phase?.kind === 'running' || agent?.status === 'running';
        if (agentRunning || hasOpenTurn(session)) return;
        attempts.set(sessionId, (attempts.get(sessionId) ?? 0) + 1);
        const controller = new AbortController();
        activeControllers.set(sessionId, controller);
        try {
          await ctx.sessionTitle.refresh(session, controller.signal);
        } catch {
          // Best-effort background recovery; retries on next turn/end up to MAX_RECOVERY_ATTEMPTS.
        } finally {
          if (activeControllers.get(sessionId) === controller) activeControllers.delete(sessionId);
        }
      }, delayMs);
      timer.unref?.();
      pendingTimers.set(sessionId, timer);
    };

    const disposers = [
      ctx.on('session/event', (session, event) => {
        if (!session || typeof session.id !== 'string') return;
        if (event?.type === 'session/title' && ['provider', 'user'].includes(event.data?.source?.kind)) {
          clearSessionRecovery(session.id);
          attempts.delete(session.id);
          return;
        }
        if (event?.type === 'turn/end') {
          scheduleFallbackRefresh(session, 1200);
        }
      }),
      ctx.on('session/created', session => {
        if (session && !hasOpenTurn(session)) scheduleFallbackRefresh(session, 1500);
      }),
      ctx.on('session/disposed', session => {
        if (session?.id) clearSessionRecovery(session.id);
      }),
    ].filter(fn => typeof fn === 'function');

    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        disposed = true;
        for (const id of [...pendingTimers.keys()]) clearSessionRecovery(id);
        for (const id of [...activeControllers.keys()]) clearSessionRecovery(id);
        for (const dispose of disposers) dispose();
      }, 'weftmate-background-title: fallback recovery lifecycle');
    }
  }
}
export default { Config, name, inject, apply };
