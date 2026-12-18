/**
 * Embedded Desktop GUI Bridge inside M-Weft.
 * 100% self-contained: runs M-Weft's native Node.js streaming GUI brain + private stdin/stdout
 * Windows UIA/WinRT-OCR executor using M-Weft's own active model credentials.
 * Zero external D:\AI\stream-pilot dependency, zero open TCP/HTTP ports.
 */
import path from 'node:path';
import { failure } from './common.mjs';
import { parseDslLine } from './desktop-pilot/dsl-parser.mjs';
import { SafetyGate } from './desktop-pilot/safety-gate.mjs';
import { ActionCache } from './desktop-pilot/action-cache.mjs';
import { runStreamingGuiGoal } from './desktop-pilot/streaming-brain.mjs';
import { EmbeddedWinExecutorClient } from './desktop-pilot/win-executor-client.mjs';

export const DESKTOP_BRIDGE_ACTIONS = new Set([
  'status',
  'observe',
  'act',
  'run',
  'stop',
]);

const DEFAULT_RUN_TIMEOUT_SEC = 60;
const MAX_RUN_TIMEOUT_SEC = 180;

export function createDesktopBridge({
  root = null,
  resolveModel = null,
  executor = null,
  fetchImpl = globalThis.fetch,
  executorOptions = {},
} = {}) {
  let closed = false;
  const closingController = new AbortController();
  const winExecutor = executor || new EmbeddedWinExecutorClient(executorOptions);
  const cache = new ActionCache(root ? path.join(root, 'desktop-pilot-cache.json') : null);
  let activeRunController = null;

  function combineSignal(signal) {
    const list = [closingController.signal, signal].filter(Boolean);
    if (!list.length) return undefined;
    if (list.length === 1) return list[0];
    if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
    const c = new AbortController();
    const onAbort = () => c.abort();
    for (const s of list) {
      if (s.aborted) { c.abort(); break; }
      s.addEventListener('abort', onAbort, { once: true });
    }
    return c.signal;
  }

  async function invoke({
    desktopAction,
    args = {},
    ownerId = null,
    sessionId = null,
    allowAll = false,
    timeoutMs,
    signal,
  } = {}) {
    if (closed) throw failure('SERVICE_CLOSING', 503);
    if (typeof desktopAction !== 'string' || !DESKTOP_BRIDGE_ACTIONS.has(desktopAction)) {
      throw failure('DESKTOP_PILOT_INVALID_ACTION', 400);
    }

    const combined = combineSignal(signal);

    if (desktopAction === 'status') {
      const st = await winExecutor.status(combined);
      return {
        ok: Boolean(st?.ok ?? true),
        connected: Boolean(st?.connected ?? true),
        engine: 'embedded',
        status: 'idle',
        lastApp: st?.lastApp ?? null,
        windowTitle: st?.windowTitle ?? '',
      };
    }

    if (desktopAction === 'stop') {
      activeRunController?.abort();
      await winExecutor.stop();
      return { ok: true, stopped: true };
    }

    if (desktopAction === 'observe') {
      const withImage = Boolean(args.withImage ?? args.with_image ?? false);
      const snap = await winExecutor.observe({ withImage }, combined);
      return {
        ok: Boolean(snap?.ok ?? true),
        appId: snap?.appId ?? null,
        windowTitle: snap?.windowTitle ?? '',
        pageSig: snap?.pageSig ?? null,
        source: snap?.source ?? 'uia',
        elementCount: snap?.elementCount ?? 0,
        extractMs: snap?.extractMs ?? 0,
        uiTree: snap?.uiTree ?? '',
        ...(snap?.frameB64 ? { frameB64: snap.frameB64 } : {}),
      };
    }

    if (desktopAction === 'act') {
      const rawActions = Array.isArray(args.actions)
        ? args.actions.filter((x) => typeof x === 'string' && x.trim())
        : [];
      if (!rawActions.length) throw failure('DESKTOP_PILOT_INVALID_ACTION', 400);

      const humanize = Boolean(args.humanize);
      const gate = new SafetyGate({ enabled: !allowAll, maxSteps: 0 });
      const snap = await winExecutor.observe({ withImage: false }, combined);
      const pageRisk = gate.checkPageRisk(snap);
      if (!pageRisk.allowed) {
        return { ok: false, status: 'need_human', reason: pageRisk.reason, executed: [] };
      }

      const executed = [];
      for (const raw of rawActions) {
        let parsed;
        try { parsed = parseDslLine(raw); } catch (err) {
          return { ok: false, status: 'error', reason: err.message, executed };
        }
        if (!parsed) continue;
        const decision = gate.checkAction(parsed, snap);
        if (!decision.allowed) {
          return { ok: false, status: 'need_human', reason: decision.reason, executed };
        }
        const res = await winExecutor.execute(parsed, { humanize }, combined);
        if (res?.interrupted) {
          return { ok: false, status: 'interrupted', reason: res.interruptReason || '人工操作打断', executed };
        }
        if (!res?.ok) {
          return { ok: false, status: 'error', reason: res?.error || '执行失败', executed };
        }
        executed.push(parsed.rawLine);
      }

      const after = await winExecutor.observe({ withImage: false }, combined);
      return {
        ok: true,
        status: 'ok',
        executed,
        appId: after?.appId ?? null,
        pageSig: after?.pageSig ?? null,
        elementCount: after?.elementCount ?? 0,
        uiTree: after?.uiTree ?? '',
      };
    }

    if (desktopAction === 'run') {
      const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
      if (!goal) throw failure('DESKTOP_PILOT_INVALID_ACTION', 400);
      if (typeof resolveModel !== 'function') {
        throw failure('DESKTOP_PILOT_UNAVAILABLE', 503);
      }

      const rawTimeout = Number(args.timeoutSec ?? args.timeout_sec ?? DEFAULT_RUN_TIMEOUT_SEC);
      const timeoutSec = Math.min(
        MAX_RUN_TIMEOUT_SEC,
        Math.max(5, Number.isFinite(rawTimeout) ? rawTimeout : DEFAULT_RUN_TIMEOUT_SEC),
      );
      const rawSteps = Number(args.maxSteps ?? args.max_steps ?? 50);
      const maxSteps = Number.isFinite(rawSteps) && rawSteps >= 0 ? Math.min(120, Math.round(rawSteps)) : 50;

      const runController = new AbortController();
      activeRunController = runController;
      const onParentAbort = () => runController.abort();
      combined?.addEventListener?.('abort', onParentAbort, { once: true });

      try {
        return await runStreamingGuiGoal({
          goal,
          executor: {
            observe: (opts) => winExecutor.observe(opts, runController.signal),
            execute: (act, opts) => winExecutor.execute(act, opts, runController.signal),
            stop: () => winExecutor.stop(),
          },
          resolveModel: ({ requireVision }) => resolveModel({ ownerId, sessionId, requireVision }),
          cache,
          maxSteps,
          timeoutSec,
          humanize: Boolean(args.humanize),
          allowAll: Boolean(allowAll),
          signal: runController.signal,
          fetchImpl,
        });
      } finally {
        if (activeRunController === runController) activeRunController = null;
        combined?.removeEventListener?.('abort', onParentAbort);
      }
    }

    throw failure('DESKTOP_PILOT_INVALID_ACTION', 400);
  }

  function close() {
    if (closed) return;
    closed = true;
    activeRunController?.abort();
    closingController.abort();
    winExecutor.close();
  }

  return { invoke, close };
}
