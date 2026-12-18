/**
 * Embedded Streaming GUI Brain inside M-Weft (Node.js / Electron main process).
 * Uses M-Weft's own active model endpoint & credentials, streams OpenAI-compatible SSE
 * line-by-line, checks SafetyGate & ActionCache, and drives any thin native executor
 * (Windows embedded executor or Android phone executor).
 */
import { LineStreamBuffer, parseDslLine } from './dsl-parser.mjs';
import { SafetyGate } from './safety-gate.mjs';
import { GUI_PILOT_SYSTEM_PROMPT, buildPilotUserMessage } from './prompts.mjs';

function chatCompletionsUrl(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (clean.endsWith('/chat/completions')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

/**
 * Streams an OpenAI-compatible chat completion and invokes onLine(line) the instant each
 * newline-delimited DSL line finishes arriving.
 */
export async function streamLlmDsl({
  modelConfig,
  userContent,
  slowMode = false,
  signal,
  fetchImpl = globalThis.fetch,
  onLine,
}) {
  const url = chatCompletionsUrl(modelConfig.baseUrl);
  if (!url || !modelConfig.model) {
    throw new Error('PILOT_MODEL_UNAVAILABLE');
  }

  const body = {
    model: modelConfig.model,
    messages: [
      { role: 'system', content: GUI_PILOT_SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ],
    stream: true,
    temperature: slowMode ? 0.25 : 0.1,
    max_tokens: slowMode ? 320 : 180,
  };
  // Hint OpenAI/Qwen/llama-server compatible endpoints to disable verbose thinking for sub-second GUI control
  if (!slowMode && modelConfig.disableThinkingHint !== false) {
    body.chat_template_kwargs = { enable_thinking: false };
  }

  const headers = { 'Content-Type': 'application/json' };
  if (modelConfig.apiKey) {
    headers.Authorization = `Bearer ${modelConfig.apiKey}`;
  }

  const timeoutController = new AbortController();
  const timeoutMs = Number(modelConfig.timeoutMs) > 0 ? Number(modelConfig.timeoutMs) : 45_000;
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  timer.unref?.();

  const combined = signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, timeoutController.signal])
    : (signal || timeoutController.signal);

  const startedAt = Date.now();
  let ttftMs = null;
  const lineBuf = new LineStreamBuffer();
  const emittedLines = [];

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: combined,
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      // Retry once without chat_template_kwargs if provider rejects unknown parameter with 400/422
      if ((res.status === 400 || res.status === 422) && body.chat_template_kwargs) {
        return await streamLlmDsl({
          modelConfig: { ...modelConfig, disableThinkingHint: false },
          userContent,
          slowMode,
          signal,
          fetchImpl,
          onLine,
        });
      }
      throw new Error(`LLM HTTP ${res.status}: ${errBody.slice(0, 200)}`);
    }

    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    if (!contentType.includes('text/event-stream') && !res.body) {
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content || '';
      ttftMs = Date.now() - startedAt;
      for (const l of [...lineBuf.feed(text), ...lineBuf.flush()]) {
        emittedLines.push(l);
        if (onLine) {
          const keepGoing = await onLine(l);
          if (keepGoing === false) break;
        }
      }
      return { lines: emittedLines, ttftMs, totalMs: Date.now() - startedAt };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let sseBuf = '';
    let stopped = false;

    const emitLines = async (lines) => {
      for (const l of lines) {
        emittedLines.push(l);
        if (onLine) {
          const keepGoing = await onLine(l);
          if (keepGoing === false) {
            stopped = true;
            return;
          }
        }
      }
    };

    while (!stopped) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const parts = sseBuf.split(/\r?\n/);
      sseBuf = parts.pop() || '';
      for (const rawLine of parts) {
        const trimmed = rawLine.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.slice(5).trim();
        if (dataStr === '[DONE]') {
          stopped = true;
          break;
        }
        let parsed;
        try { parsed = JSON.parse(dataStr); } catch { continue; }
        const delta = parsed?.choices?.[0]?.delta?.content
          ?? parsed?.choices?.[0]?.message?.content
          ?? '';
        if (!delta) continue;
        if (ttftMs === null) ttftMs = Date.now() - startedAt;
        await emitLines(lineBuf.feed(delta));
        if (stopped) break;
      }
    }

    if (!stopped) {
      await emitLines(lineBuf.flush());
    }
    try { await reader.cancel(); } catch { /* ignore */ }
    return { lines: emittedLines, ttftMs: ttftMs ?? (Date.now() - startedAt), totalMs: Date.now() - startedAt };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs a complete multi-step GUI goal against an embedded thin executor.
 *
 * executor interface:
 *   observe({ withImage: boolean }) -> { platform, appId, pageSig, skeletonSig, uiTree, elements, elementCount, extractMs, frameB64?, imagePath? }
 *   execute(action: { cmd, args, rawLine }, { humanize }) -> { ok, interrupted?, interruptReason?, error?, state? }
 *   stop() -> Promise<void>
 */
export async function runStreamingGuiGoal({
  goal,
  executor,
  resolveModel,
  cache = null,
  maxSteps = 50,
  timeoutSec = 60,
  humanize = false,
  allowAll = false,
  signal,
  fetchImpl = globalThis.fetch,
}) {
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(5, Math.min(300, Number(timeoutSec) || 60)) * 1000;
  const gate = new SafetyGate({ enabled: !allowAll, maxSteps: Math.max(0, Number(maxSteps) || 50) });
  const history = [];
  const executedTrace = [];
  let lastError = null;
  let needVision = false;
  let round = 0;
  let cacheHits = 0;
  let lastState = null;

  const checkAborted = () => {
    if (signal?.aborted) return 'stopped';
    if (Date.now() > deadline) return 'timeout';
    return null;
  };

  while (true) {
    const abortReason = checkAborted();
    if (abortReason) {
      await executor.stop().catch(() => {});
      return {
        ok: false,
        status: abortReason,
        message: abortReason === 'timeout' ? `执行超时（${timeoutSec}s）` : '已停止执行',
        steps: executedTrace.length,
        elapsedMs: Date.now() - startedAt,
        appId: lastState?.appId ?? null,
        trace: executedTrace,
      };
    }

    round += 1;
    const state = await executor.observe({ withImage: needVision });
    lastState = state;
    const withImageThisRound = needVision && Boolean(state?.frameB64);
    needVision = false;

    const pageRisk = gate.checkPageRisk(state);
    if (!pageRisk.allowed) {
      return {
        ok: false,
        status: 'need_human',
        message: pageRisk.reason,
        steps: executedTrace.length,
        elapsedMs: Date.now() - startedAt,
        appId: state?.appId ?? null,
        trace: executedTrace,
      };
    }

    // 1. Try 0ms/0-token local path cache first (only on clean non-error, non-vision states)
    if (cache && !lastError && !withImageThisRound) {
      const cachedLines = cache.lookup(state.platform || 'win', state.appId, state.pageSig, goal);
      if (cachedLines && cachedLines.length) {
        let cacheOk = true;
        for (const raw of cachedLines) {
          let act;
          try { act = parseDslLine(raw); } catch { cacheOk = false; break; }
          if (!act) continue;
          const decision = gate.checkAction(act, state);
          if (!decision.allowed) {
            return {
              ok: false,
              status: 'need_human',
              message: decision.reason,
              steps: executedTrace.length,
              elapsedMs: Date.now() - startedAt,
              appId: state?.appId ?? null,
              trace: executedTrace,
            };
          }
          const res = await executor.execute(act, { humanize });
          if (res?.interrupted) {
            return {
              ok: false,
              status: 'interrupted',
              message: `检测到人工操作（${res.interruptReason || '鼠标/键盘'}），已立即停手`,
              steps: executedTrace.length,
              elapsedMs: Date.now() - startedAt,
              appId: state?.appId ?? null,
              trace: executedTrace,
            };
          }
          if (!res?.ok) {
            cache.recordFailure(state.platform || 'win', state.appId, state.pageSig, goal);
            lastError = res?.error || '缓存动作执行失败';
            cacheOk = false;
            break;
          }
          cacheHits += 1;
          history.push(`[缓存] ${act.rawLine}`);
          executedTrace.push(act.rawLine);
        }
        if (cacheOk) continue;
      }
    }

    // 2. Stream DSL lines directly from M-Weft's own configured model
    const modelConfig = await resolveModel({ requireVision: withImageThisRound });
    if (!modelConfig?.baseUrl || !modelConfig?.model) {
      return {
        ok: false,
        status: 'error',
        message: '当前未配置可用模型，请先在 M-Weft 设置中配置模型。',
        steps: executedTrace.length,
        elapsedMs: Date.now() - startedAt,
        appId: state?.appId ?? null,
        trace: executedTrace,
      };
    }

    const userContent = buildPilotUserMessage({
      goal,
      state,
      recentHistory: history,
      lastError,
      withImage: withImageThisRound && modelConfig.supportsVision !== false,
    });
    lastError = null;

    const roundActions = [];
    let terminalResult = null;
    let requestedVision = false;

    const streamController = new AbortController();
    const onExternalAbort = () => streamController.abort();
    signal?.addEventListener?.('abort', onExternalAbort, { once: true });

    try {
      await streamLlmDsl({
        modelConfig,
        userContent,
        slowMode: withImageThisRound,
        signal: streamController.signal,
        fetchImpl,
        onLine: async (line) => {
          let act;
          try {
            act = parseDslLine(line);
          } catch (parseErr) {
            lastError = `无效指令(${line.slice(0, 60)})`;
            return true;
          }
          if (!act) return true;

          if (act.cmd === 'done') {
            if (roundActions.length > 0) {
              // Rule 9: never finish in the same turn as actions; observe next state first
              return false;
            }
            terminalResult = {
              ok: true,
              status: 'done',
              message: act.args.msg || '任务已完成',
              steps: executedTrace.length,
              cacheHits,
              elapsedMs: Date.now() - startedAt,
              appId: state?.appId ?? null,
              trace: executedTrace,
            };
            streamController.abort();
            return false;
          }

          if (act.cmd === 'ask_human') {
            terminalResult = {
              ok: false,
              status: 'need_human',
              message: act.args.msg || '需要人工确认或接管',
              steps: executedTrace.length,
              cacheHits,
              elapsedMs: Date.now() - startedAt,
              appId: state?.appId ?? null,
              trace: executedTrace,
            };
            streamController.abort();
            return false;
          }

          if (act.cmd === 'vision') {
            if (!withImageThisRound) {
              requestedVision = true;
            }
            streamController.abort();
            return false;
          }

          const decision = gate.checkAction(act, state);
          if (!decision.allowed) {
            terminalResult = {
              ok: false,
              status: 'need_human',
              message: decision.reason,
              steps: executedTrace.length,
              cacheHits,
              elapsedMs: Date.now() - startedAt,
              appId: state?.appId ?? null,
              trace: executedTrace,
            };
            streamController.abort();
            return false;
          }

          // Stream-execute immediately while LLM may still be generating the next line!
          const res = await executor.execute(act, { humanize });
          if (res?.interrupted) {
            terminalResult = {
              ok: false,
              status: 'interrupted',
              message: `检测到人工操作（${res.interruptReason || '鼠标/键盘'}），已立即停手`,
              steps: executedTrace.length,
              cacheHits,
              elapsedMs: Date.now() - startedAt,
              appId: state?.appId ?? null,
              trace: executedTrace,
            };
            streamController.abort();
            return false;
          }
          if (!res?.ok) {
            lastError = res?.error || `执行失败: ${act.rawLine}`;
            history.push(`[失败] ${act.rawLine} (${lastError})`);
            streamController.abort();
            return false;
          }
          roundActions.push(act.rawLine);
          history.push(act.rawLine);
          executedTrace.push(act.rawLine);
          return true;
        },
      });
    } catch (err) {
      if (!terminalResult && !requestedVision) {
        if (signal?.aborted) {
          await executor.stop().catch(() => {});
          return {
            ok: false,
            status: 'stopped',
            message: '已停止执行',
            steps: executedTrace.length,
            elapsedMs: Date.now() - startedAt,
            appId: state?.appId ?? null,
            trace: executedTrace,
          };
        }
        lastError = String(err?.message || err);
        if (round >= 3 && executedTrace.length === 0) {
          return {
            ok: false,
            status: 'error',
            message: `流式引擎调用模型失败: ${lastError}`,
            steps: executedTrace.length,
            elapsedMs: Date.now() - startedAt,
            appId: state?.appId ?? null,
            trace: executedTrace,
          };
        }
      }
    } finally {
      signal?.removeEventListener?.('abort', onExternalAbort);
    }

    if (terminalResult) return terminalResult;

    if (requestedVision) {
      needVision = true;
      continue;
    }

    if (roundActions.length > 0 && cache) {
      cache.recordSuccess(state.platform || 'win', state.appId, state.pageSig, goal, roundActions);
    } else if (roundActions.length === 0 && !lastError) {
      if (!withImageThisRound) {
        needVision = true;
      } else {
        return {
          ok: false,
          status: 'error',
          message: '模型未输出可执行的操作指令',
          steps: executedTrace.length,
          elapsedMs: Date.now() - startedAt,
          appId: state?.appId ?? null,
          trace: executedTrace,
        };
      }
    }
  }
}
