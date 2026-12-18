/**
 * P1-03 DSH session adapter.
 *
 * This module deliberately receives the already-composed in-process client
 * (`new InProcessApiClient(toFetchHandler(ctx.apiProxy))`).  It does not boot a
 * second DSH runtime and it does not create a fictitious `session.resume` RPC.
 */

import { boundaryForCompletedTurn } from '../../plugins/weftmate-personal-memory.mjs'
import { createHash } from 'node:crypto'
import { describeTool, toolArguments } from './timeline.mjs'
import { sourceRange } from './source-range.mjs'
import { claimedInputsAt, indexInboxTimeline, turnReceiptAt } from './inbox-timeline.mjs'
import { liveMessages, thinkingDuration } from './live-messages.mjs'
import { appliedFileChanges, fileChangeDetails } from './file-changes.mjs'

const SAFE_ERROR_CODES = new Set([
  'session-not-found',
  'session-conflict',
  'agent-busy',
  'cancelled',
  'internal',
  'workspace-not-found',
  'workspace-invalid-path',
  'workspace-name-conflict',
  'settings-rejected',
  'settings-conflict',
  'approval-not-pending',
  'attachment-error',
])
const SAFE_IMAGE_REASONS = new Set([
  'MODEL_DOES_NOT_SUPPORT_IMAGES', 'INVALID_IMAGE_BASE64', 'TOO_MANY_IMAGES',
  'IMAGES_TOO_LARGE', 'INVALID_IMAGE', 'IMAGE_TYPE_MISMATCH', 'IMAGE_TOO_LARGE',
  'IMAGE_TOO_MANY_PIXELS',
])

export class DshAdapterError extends Error {
  constructor(code, operation, digest = null, reasonCode = null) {
    super(`DSH ${operation} failed`)
    this.name = 'DshAdapterError'
    this.code = SAFE_ERROR_CODES.has(code) ? code : 'dsh-rejected'
    this.operation = operation
    this.details = digest === null ? {} : { digest }
    if (SAFE_IMAGE_REASONS.has(reasonCode)) this.reasonCode = reasonCode
  }
}

function stableJson(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (seen.has(value)) return '"[circular]"'
  seen.add(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item, seen)).join(',')}]`
  const entries = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key], seen)}`)
  return `{${entries.join(',')}}`
}

/** Hash only; callers must never place the source payload in an ordinary event or receipt. */
export async function payloadDigest(value) {
  const bytes = new TextEncoder().encode(stableJson(value))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Unwrap an RpcResponse envelope into its ok value, or throw a redacted DshAdapterError. */
export async function unwrap(response, operation) {
  const result = response?.result
  if (result?.ok === true) return result.value
  if (result?.ok === false) {
    throw new DshAdapterError(result.error?.code, operation, await payloadDigest(result.error ?? null),
      result.error?.details?.reason)
  }
  // The narrow client contract returns an RpcResponse.  Keeping this failure
  // structured prevents accidental rendering/logging of an unexpected body.
  throw new DshAdapterError('dsh-rejected', operation, await payloadDigest(response ?? null))
}

function sessionIdOf(value) {
  return typeof value?.sessionId === 'string' && value.sessionId.length > 0 ? value.sessionId : null
}

function isSubagentSummary(item) {
  // `parentSessionId` is lineage, not an ownership fence: an ordinary fork
  // retains it too.  The pinned API exposes `origin: 'subagent'` precisely for
  // the session-backed subagent boundary.
  return item?.origin === 'subagent'
}

function requireOrdinarySummary(item, sessionId) {
  if (item === undefined) throw new DshAdapterError('session-not-found', 'resume')
  if (isSubagentSummary(item)) throw new DshAdapterError('agent-busy', 'resume')
  if (sessionIdOf(item) !== sessionId) throw new DshAdapterError('session-not-found', 'resume')
}

const HISTORY_TEXT_LIMIT = 4_000

/** Native DSH occupancy follows surface movement, including compaction; never sum billing usage. */
export function contextUsage(value) {
  if (!value || typeof value !== 'object') return null
  const usedTokens = value.projectedTokens ?? value.pressureTokens
  if (!Number.isSafeInteger(usedTokens) || usedTokens < 0) return null
  return { usedTokens, contextWindow: Number.isSafeInteger(value.contextWindow) && value.contextWindow > 0 ? value.contextWindow : null }
}
const HISTORY_PAGE_LIMIT = 200
const HISTORY_RESPONSE_BYTES_LIMIT = 900_000
function safeHistoryText(value, limit = HISTORY_TEXT_LIMIT) {
  const raw = String(value ?? '')
  // Personal history and model consumers need the original text. Redaction
  // belongs at log/diagnostic/export boundaries, never in this projection.
  const text = raw.slice(0, limit)
  return { text, ...(raw.length > limit ? { truncated: true } : {}) }
}
function messageText(message, includeHash = false) {
  if (!Array.isArray(message?.content)) return null
  const text = message.content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('')
  return text ? { ...safeHistoryText(text), ...(includeHash
    ? { messageHash: createHash('sha256').update(text, 'utf8').digest('hex') } : {}) } : null
}
function messageImages(message) {
  if (!Array.isArray(message?.content)) return []
  return message.content.filter((part) => part?.type === 'image' && part.attachment &&
    typeof part.attachment.attachmentId === 'string' &&
    /^sha256:[a-f0-9]{64}$/.test(part.attachment.attachmentId) &&
    ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(part.attachment.mediaType) &&
    Number.isSafeInteger(part.attachment.bytes) && part.attachment.bytes > 0 &&
    Number.isSafeInteger(part.attachment.width) && part.attachment.width > 0 &&
    Number.isSafeInteger(part.attachment.height) && part.attachment.height > 0)
    .slice(0, 4).map((part) => ({ attachmentId: part.attachment.attachmentId,
      contentType: part.attachment.mediaType, size: part.attachment.bytes,
      width: part.attachment.width, height: part.attachment.height,
      ...(typeof part.attachment.name === 'string' ? { name: safeHistoryText(part.attachment.name.slice(0, 120)).text } : {}) }))
}

function executionResultState(value) {
  if (typeof value === 'string') {
    try { return executionResultState(JSON.parse(value)); } catch { /* Native text output. */ }
    if (/\btimed?\s*out\b|\btimeout\b|\u8d85\u65f6|(?:signal|\u4fe1\u53f7)\s*[:=]?\s*SIG[A-Z0-9]+\b|(?:command|process|job|execution|operation|\u7528\u6237|\u4f7f\u7528\u8005|\u547d\u4ee4|\u8fdb\u7a0b).{0,60}(?:interrupt(?:ed)?\b|cancel(?:led|ed)\b|terminated\b|killed\b|\u4e2d\u65ad|\u7ec8\u6b62|\u5df2\u505c\u6b62)/i.test(value)) return 'cancelled';
    const code = /\bexit(?:[ _-]?code| status)?\s*[:=]?\s*(-?\d+)\b/i.exec(value);
    return code && Number(code[1]) !== 0 ? [130,143].includes(Number(code[1])) ? 'cancelled' : 'failed' : null;
  }
  if (!value || typeof value !== 'object') return null;
  const code = value.exitCode ?? value.exit_code;
  if (value.timedOut === true || value.timed_out === true || value.killed === true ||
      typeof value.signal === 'string' && value.signal.length > 0 ||
      [130,143].includes(Number(code)) || ['killed','cancelled','canceled','interrupted','terminated','timed_out','timeout'].includes(value.status)) return 'cancelled';
  const states = (Array.isArray(value) ? value :
    [value.text,value.content,value.output,value.result,value.value,value.payload,value.error,value.message,value.stdout,value.stderr]).map(executionResultState);
  if (states.includes('cancelled')) return 'cancelled';
  return value.isError === true || code != null && code !== '' && Number.isFinite(Number(code)) && Number(code) !== 0 || states.includes('failed') ? 'failed' : null;
}

function extractMessageUsage(rawData) {
  const u = rawData?.usage ?? rawData?.message?.usage
  if (!u || typeof u !== 'object') return null
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : 0)
  const inputTokens = num(u.inputTokens ?? u.prompt_tokens)
  const outputTokens = num(u.outputTokens ?? u.completion_tokens)
  const cacheReadTokens = num(u.cacheReadTokens ?? u.cachedTokens ?? u.prompt_tokens_details?.cached_tokens)
  const rawTotal = num(u.totalTokens ?? u.total_tokens)
  const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens + cacheReadTokens
  if (totalTokens <= 0 && outputTokens <= 0 && inputTokens <= 0) return null
  const promptTokens = rawTotal > 0 && Math.abs(inputTokens + cacheReadTokens + outputTokens - rawTotal) <= 4
    ? inputTokens + cacheReadTokens
    : Math.max(inputTokens, cacheReadTokens)
  return { inputTokens, outputTokens, cacheReadTokens, promptTokens, totalTokens }
}

function isStreamTokenDelta(chunk) {
  if (!chunk || typeof chunk !== 'object') return false
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') return chunk.text !== ''
  if (chunk.type === 'tool-call-delta') return chunk.argumentsDelta !== '' || chunk.name !== undefined
  return false
}

function streamRecordFirstTokenTime(record) {
  if (!record || typeof record !== 'object') return null
  if (record.type === 'chunk') {
    return isStreamTokenDelta(record.chunk) && Number.isFinite(record.time) ? Number(record.time) : null
  }
  if (!Number.isFinite(record.time0)) return null
  if (record.type === 'tool-call-chunks' && record.name !== undefined) return Number(record.time0)
  const fragments = record.type === 'tool-call-chunks' ? record.args : record.texts
  if (!Array.isArray(fragments)) return null
  const dt = Array.isArray(record.dt) ? record.dt : []
  let time = Number(record.time0)
  for (let i = 0; i < fragments.length; i++) {
    if (i > 0 && Number.isFinite(dt[i - 1])) time += Number(dt[i - 1])
    if (fragments[i] !== '') return time
  }
  return null
}

function streamFirstTokenTime(stream) {
  if (!Array.isArray(stream)) return null
  for (const record of stream) {
    const t = streamRecordFirstTokenTime(record)
    if (t !== null) return t
  }
  return null
}

function streamLastTokenTime(stream) {
  if (!Array.isArray(stream)) return null
  let latest = null
  for (const record of stream) {
    if (!record || typeof record !== 'object') continue
    if (record.type === 'chunk' && Number.isFinite(record.time)) {
      const t = Number(record.time)
      if (latest === null || t > latest) latest = t
    } else if (Number.isFinite(record.time0)) {
      let t = Number(record.time0)
      if (Array.isArray(record.dt)) {
        for (const d of record.dt) if (Number.isFinite(d) && d >= 0) t += Number(d)
      }
      if (latest === null || t > latest) latest = t
    }
  }
  return latest
}

export function summarizeSessionTelemetry(entries) {
  if (!Array.isArray(entries) || !entries.length) return null
  let turns = 0, stepStarts = 0, assistantSteps = 0
  let totalTokens = 0, promptTokens = 0, cacheReadTokens = 0, outputTokens = 0
  let decodeMs = 0, decodeTokens = 0
  let fallbackDurationMs = 0, fallbackOutputTokens = 0
  let openStep = null, lastStepStartMs = null
  for (let i = 0; i < entries.length; i++) {
    const event = entries[i]?.event ?? entries[i]
    if (!event || typeof event !== 'object') continue
    const timeMs = Number.isFinite(Number(event.time)) && Number(event.time) > 0
      ? Number(event.time)
      : typeof event.at === 'string' && Number.isFinite(Date.parse(event.at))
        ? Date.parse(event.at) : null
    if (event.type === 'turn/start') turns++
    else if (event.type === 'step/start') {
      stepStarts++
      if (timeMs !== null) lastStepStartMs = timeMs
      openStep = {
        turn: event.data?.turn,
        step: event.data?.step,
        startTime: timeMs,
        firstTokenTime: null,
      }
    } else if (event.type === 'request/header') {
      if (timeMs !== null) lastStepStartMs = timeMs
    } else if (event.type === 'assistant/attempt') {
      if (openStep && openStep.firstTokenTime === null
        && openStep.turn === event.data?.turn && openStep.step === event.data?.step) {
        const first = streamFirstTokenTime(event.data?.stream)
        if (first !== null) openStep.firstTokenTime = first
      }
    } else if (event.type === 'assistant/message') {
      assistantSteps++
      const usage = extractMessageUsage(event.data)
      const sameOpenStep = openStep !== null
        && (event.data?.turn === undefined || openStep.turn === event.data?.turn)
        && (event.data?.step === undefined || openStep.step === event.data?.step)
      const firstToken = (sameOpenStep ? openStep.firstTokenTime : null)
        ?? streamFirstTokenTime(event.data?.stream)
      const lastToken = streamLastTokenTime(event.data?.stream)
      if (usage) {
        totalTokens += usage.totalTokens
        promptTokens += usage.promptTokens
        cacheReadTokens += usage.cacheReadTokens
        outputTokens += usage.outputTokens
        if (usage.outputTokens > 0) {
          // Match official @deepseek-ai/dsh-session-stats: decode speed = outputTokens / (endTime - firstTokenTime),
          // excluding TTFT / prompt prefill / tool execution wait so multi-step turns reflect true generation speed.
          const decodeEnd = timeMs !== null && firstToken !== null && timeMs > firstToken
            ? timeMs
            : lastToken !== null && firstToken !== null && lastToken > firstToken
              ? lastToken
              : null
          if (firstToken !== null && decodeEnd !== null) {
            decodeMs += Math.max(0, decodeEnd - firstToken)
            decodeTokens += usage.outputTokens
          } else if (timeMs !== null && lastStepStartMs !== null && timeMs > lastStepStartMs) {
            fallbackDurationMs += (timeMs - lastStepStartMs)
            fallbackOutputTokens += usage.outputTokens
          }
        }
      }
      openStep = null
    } else if (event.type === 'step/end') {
      openStep = null
    }
  }
  const steps = stepStarts || assistantSteps
  if (!turns && !steps && !totalTokens) return null
  const cacheHitRate = promptTokens > 0 ? Math.min(100, Math.max(0, Math.round((cacheReadTokens / promptTokens) * 100))) : null
  let tokensPerSecond = null
  if (decodeMs >= 40 && decodeTokens > 0) {
    const tps = Math.round((decodeTokens * 1000) / decodeMs)
    if (tps > 0 && tps < 10000) tokensPerSecond = tps
  } else if (fallbackDurationMs >= 40 && fallbackOutputTokens > 0) {
    const tps = Math.round((fallbackOutputTokens * 1000) / fallbackDurationMs)
    if (tps > 0 && tps < 10000) tokensPerSecond = tps
  }
  return {
    turns,
    steps,
    totalTokens,
    promptTokens,
    cacheReadTokens,
    outputTokens,
    ...(cacheHitRate !== null ? { cacheHitRate } : {}),
    ...(tokensPerSecond !== null ? { tokensPerSecond } : {}),
  }
}

/** Stable public timeline; private reasoning and injected messages stay private. */
export function projectHistoryEvent(raw, call = null, contextTurn = null, closingTurn = null, inbox = null, includeThinking = false) {
  const event = raw?.event ?? raw
  const seq = event?.seq
  if (!Number.isSafeInteger(seq) || seq < 0) return null
  if (event?.surfaceOp && typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace') return null
  const type = event?.type
  let projected = null
  if (type === 'user/message' && (event.data?.source?.kind === 'weftmate-reminder' || event.data?.source?.kind === 'plugin:weftmate-reminder' || event.data?.source?.plugin === 'weftmate-reminder')) {
    const data = messageText(event.data);
    if (data) projected = { seq, type: 'assistant.message', data: { ...data, reminder: true } };
  } else if (type === 'user/message' && event.data?.source?.kind === 'user') {
    const message = event.data?.message ?? event.data
    const data = messageText(message, true)
    const images = messageImages(message)
    const receiptId = typeof event.data?.source?.rpcId === 'string' &&
      /^[A-Za-z0-9._:-]{1,160}$/.test(event.data.source.rpcId) ? event.data.source.rpcId : null
    if (data || images.length) projected = { seq, type: 'user.message', data: { ...(data ?? { text: '' }),
      ...(images.length ? { images } : {}), ...(receiptId ? { receiptId } : {}) } }
  } else if (type === 'assistant/message') {
    const message = event.data?.message ?? event.data
    const data = messageText(message)
    const images = messageImages(message)
    const usage = extractMessageUsage(event.data)
    const modelThinking = includeThinking && Array.isArray(message?.content) ? message.content.filter(part => part?.type === 'reasoning' && typeof part.text === 'string').map(part => part.text).join('') : '';
    if (data || images.length || modelThinking) projected = { seq, type: 'assistant.message', data: { ...(data ?? { text: '' }),
      ...(event.sourceEventSeqs?.length ? { streamSeq: event.sourceEventSeqs[0] } : {}),
      ...(modelThinking ? { modelThinking: safeHistoryText(modelThinking, Infinity).text } : {}),
      ...(usage?.totalTokens > 0 ? { usageTokens: usage.totalTokens } : {}),
      ...(images.length ? { images } : {}),
      ...(Array.isArray(event.data?.memoryUsed) ? { memoryUsed: event.data.memoryUsed
        .filter(item => ['cognition', 'entity', 'relationship', 'event'].includes(item?.kind) &&
          typeof item.id === 'string' && /^[A-Za-z0-9._:-]{1,512}$/.test(item.id) && typeof item.summary === 'string')
        .map(item => ({ id: item.id, kind: item.kind, summary: safeHistoryText(item.summary.slice(0, 240)).text })) } : {}) } }
  } else if (type === 'assistant/attempt' && event.data?.outcome?.kind !== 'committed') {
    const stream = Array.isArray(event.data?.stream) ? event.data.stream : [];
    let attemptText = '', attemptThinking = '';
    for (const record of stream) {
      if (!record || typeof record !== 'object') continue;
      if (record.type === 'chunk') {
        if (record.chunk?.type === 'text-delta' && typeof record.chunk.text === 'string') attemptText += record.chunk.text;
        else if (includeThinking && record.chunk?.type === 'reasoning-delta' && typeof record.chunk.text === 'string') attemptThinking += record.chunk.text;
      } else if (record.type === 'text-chunks' && Array.isArray(record.texts)) {
        attemptText += record.texts.filter(item => typeof item === 'string').join('');
      } else if (includeThinking && record.type === 'reasoning-chunks' && Array.isArray(record.texts)) {
        attemptThinking += record.texts.filter(item => typeof item === 'string').join('');
      }
    }
    if (attemptText || attemptThinking) {
      projected = { seq, type: 'assistant.message', data: {
        text: attemptText ? safeHistoryText(attemptText).text : '',
        ...(attemptThinking ? { modelThinking: safeHistoryText(attemptThinking, Infinity).text } : {}),
        attemptIncomplete: true,
        ...(Number.isSafeInteger(event.data?.turn) && event.data.turn > 0 ? { turn: event.data.turn } : {}),
      } };
    }
  } else if (type === 'turn/start') {
    projected = { seq, type: 'turn.started', data: {
      ...(Number.isSafeInteger(event.data?.turn) && event.data.turn > 0 ? { turn: event.data.turn } : {}) } }
  } else if (type === 'turn/end') {
    const kind = event.data?.reason?.kind
    const rawErr = kind === 'error' && typeof event.data?.reason?.error?.message === 'string'
      ? event.data.reason.error.message.trim() : ''
    const errorDetail = rawErr
      ? rawErr
          .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]')
          .replace(/((?:api[_-]?key|access[_-]?token|authorization|password|secret)["']?\s*[=:]\s*["']?)[^\s,"'}]+/gi, '$1[redacted]')
          .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
          .slice(0, 240)
      : ''
    projected = { seq, type: 'turn.ended', data: {
      reason: kind === 'max-tokens' ? 'error'
        : ['completed', 'aborted', 'error', 'blocked'].includes(kind) ? kind : 'unknown',
      ...(kind === 'max-tokens' ? { endReasonKind: 'max-tokens' } : {}),
      ...(errorDetail ? { errorDetail } : {}),
      ...(Number.isSafeInteger(event.data?.turn) && event.data.turn > 0 ? { turn: event.data.turn } : {}) } }
  }
  if (type === 'user/message' && event.data?.source?.form === 'notice') {
    const source = event.data.source;
    const text = event.data.content?.filter(part => part.type === 'text').map(part => part.text).join('\n') ?? '';
    if (source.kind === 'subagent-settled' && typeof source.senderSessionId === 'string') {
      const summary = source.summary ?? text;
      const state = /finished and will do no further work/.test(summary) ? 'completed' : /failed|stopped|ran out|declined/.test(summary) ? 'failed' : null;
      if (state) projected = {seq, type:'subtask.updated', data:{id:source.senderSessionId,state}};
    } else if (source.plugin === 'tool-jobs') {
      const id = /background job ([A-Za-z0-9._:-]+)/.exec(text)?.[1];
      const state = /finished \[status: completed/.test(text) ? 'completed' : /finished \[status: (?:failed|killed)/.test(text) ? 'failed' : null;
      if (id && state) projected = {seq, type:'subtask.updated', data:{id,state}};
    }
  }
  const data = event.data ?? {}
  const taskId = typeof data.taskId === 'string' ? data.taskId : `turn-${data.turn ?? call?.data?.turn ?? contextTurn ?? 'unknown'}`
  if (type === 'tool/call' || type === 'tool/result') {
    const part = data.message?.content?.find(part => part.type === 'tool-result')
    const stepId = data.callId ?? data.message?.source?.callId ?? part?.toolCallId
    const toolName = data.name ?? call?.data?.name ?? 'tool'
    if (typeof stepId === 'string') {
      const asked = toolName === 'ask_user_question'
      const args = toolArguments(data.arguments ?? call?.data?.arguments)
      const output = part?.content?.filter(p => p.type === 'text').map(p => p.text).join('\n') ?? ''
      const taskTool = ['subagent','spawn_agent','workflow','run_workflow','pwsh','bash','shell','run_code'].includes(toolName)
      const value = toolArguments(output), nativeValue = value?.value ?? value
      const backgroundText = taskTool && /started background (?:subagent task|job|workflow) ([A-Za-z0-9._:-]+)/.exec(output)
      const childText = taskTool && /started subagent ([A-Za-z0-9._:-]+)/.exec(output)
      const background = backgroundText || (taskTool && nativeValue?.kind === 'background' && typeof nativeValue.jobId === 'string' ? [null,nativeValue.jobId] : null)
      const child = childText || (taskTool && nativeValue?.kind === 'continuable' && typeof nativeValue.subagentId === 'string' ? [null,nativeValue.subagentId] : null)
      const subtask = ['subagent','spawn_agent','workflow','run_workflow'].includes(toolName) || background || child || ['pwsh','bash','shell'].includes(toolName) && args.run_in_background === true
      projected = { seq, type: asked ? type === 'tool/call' ? 'question.asked' : 'question.answered'
        : type === 'tool/call' ? 'step.started' : 'step.completed', data: {
        taskId, stepId, callId: stepId, toolName,
        summary: safeHistoryText(describeTool(toolName, data.arguments ?? call?.data?.arguments)).text,
        groupHint: toolName, detailRef: { seq },
        ...(subtask ? { subtask: { name: safeHistoryText(String(args.description ?? args.command ?? (['workflow','run_workflow'].includes(toolName) ? '工作流子任务' : '子任务')).slice(0, 180)).text,
          ...(background ? { id: background[1], background: true } : child ? { id: child[1], background: true } : {}) } } : {}),
        ...(Number.isSafeInteger(data.turn) ? { turn: data.turn } : {}),
        ...(type === 'tool/result' ? { state: executionResultState([data.result, data.value, data.message, part]) ?? (data.error ? 'failed' : 'completed') } : { state: 'running' }),
        ...(type === 'tool/result' && !data.error && /^(edit|write|write_file|create_file|str_replace_editor|apply_patch)$/.test(toolName) ? {fileChanges: appliedFileChanges({isError:data.message?.isError || part?.isError,meta:data.meta},args,toolName)} : {}),
        ...(asked && type === 'tool/call' ? { questions: boundedTimelineValue(toolArguments(data.arguments).questions ?? []) } : {}),
      } }
    }

    if (type === 'tool/result' && projected?.type === 'step.completed') {
      const artifacts = (part?.content?.filter(p => p.type === 'text').map(p => toolArguments(p.text)) ?? [])
        .map(value => value?.artifact ?? value).filter(value => typeof value?.artifactId === 'string')
        .map(value => ({ taskId: value.taskId ?? taskId, artifactId: value.artifactId,
          fileName: safeHistoryText(value.fileName ?? '成果文件').text,
          contentType: value.contentType ?? 'text/plain', size: value.size ?? 0 }))
      if (artifacts.length) projected = { seq, type: 'artifact.created', data: {
        ...artifacts[0], ...(artifacts.length > 1 ? { artifacts } : {}),
        detailSeq: seq, completedStep: projected.data,
      } }

    }
  } else if (type === 'approval/asked' || type === 'approval/decided') {
    projected = { seq, type: type === 'approval/asked' ? 'approval.requested' : 'approval.resolved', data: {
      taskId, approvalId: data.id, ...(data.callId ? { stepId: data.callId } : {}),
      ...(data.toolName ? { toolName: data.toolName } : {}),
      ...(Number.isSafeInteger(contextTurn) ? { turn: contextTurn } : {}),
      summary: safeHistoryText(data.reason ?? (data.toolName ? describeTool(data.toolName) : '执行审批')).text,
      ...(data.outcome ? { outcome: data.outcome } : {}), detailRef: { seq },
    } }
  } else if (type === 'step/start' && data.step === 1) {
    projected = { seq, type: 'task.started', data: { taskId, turn: data.turn } }
  } else if (type === 'step/end' && closingTurn) {
    const kind = closingTurn.data?.reason?.kind
    projected = { seq, type: 'task.ended', data: { taskId, turn: data.turn,
      reason: kind === 'max-tokens' ? 'error' : kind ?? 'unknown', nativeTurnEndSeq: closingTurn.seq,
      ...(kind === 'max-tokens' ? { endReasonKind: kind } : {}) } }
  } else if ((type === 'compaction/start' || type === 'compaction/end') && Number.isSafeInteger(data.turn)) {
    const cid = typeof data.compactionId === 'string' && data.compactionId ? `compaction-${data.compactionId}` : `compaction-turn-${data.turn}`;
    projected = { seq, type: type === 'compaction/start' ? 'step.started' : 'step.completed', data: {
      taskId, stepId: cid, callId: cid, toolName: 'compaction',
      summary: '压缩对话上下文', groupHint: 'compaction', turn: data.turn, detailRef: { seq },
      state: type === 'compaction/start' ? 'running' : (data.error ? 'failed' : 'completed'),
    } };
  } else if (type === 'agent/inbox/spliced' && inbox?.tasks) {
    const tasks = inbox.tasks.filter(task => typeof task.receiptId === 'string').map(task => ({
      taskId: task.receiptId, receiptId: task.receiptId,
      ...(inbox.type === 'task.queued' ? { text: safeHistoryText(task.text).text, ...(inbox.mode ? { mode: inbox.mode } : {}) } : { reason: inbox.reason }),
    }));
    if (tasks.length) projected = { seq, type: inbox.type, data: { ...tasks[0],
      ...(tasks.length > 1 ? { tasks } : {}) } };
  } else if (type === 'task.queued') {
    // Reserved read projection for a future native queue producer; never write
    // unknown event types into this fixed DSH runtime's durable log.
    projected = { seq, type, data: boundedTimelineValue({ ...data, taskId }) }
  }
  if (projected && (['task.started', 'task.ended'].includes(projected.type) || projected.data?.toolName === 'compaction') && inbox?.receiptId) {
    projected.data.receiptId = inbox.receiptId;
  }
  // Reasoning is bounded by the history page budget, separately from tool payloads.
  // A long trace must never replace the answer and its stream identity with a tool stub.
  const { modelThinking: _thinking, ...timelineData } = projected?.data ?? {};
  if (projected && Buffer.byteLength(JSON.stringify({ ...projected, data: timelineData }), 'utf8') > 32_000) {
    const { taskId, stepId, callId, toolName, summary, state, artifactId, fileName, size, contentType } = projected.data
    projected.data = { taskId, stepId, callId, toolName, summary, state, artifactId, fileName, size, contentType,
      detailRef: { seq }, truncated: true }
  }
  if (projected && Number.isFinite(event.time) && Math.abs(event.time) <= 8.64e15) projected.at = new Date(event.time).toISOString()
  return projected
}

function boundedTimelineValue(value, depth = 0) {
  if (typeof value === 'string') return safeHistoryText(value).text
  if (value === null || typeof value !== 'object') return value
  if (depth > 6) return '[truncated]'
  if (Array.isArray(value)) return value.slice(0, 20).map(item => boundedTimelineValue(item, depth + 1))
  return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [key, boundedTimelineValue(item, depth + 1)]))
}

export function pageHistoryEvents(entries, afterSeq = -1, limit = 50) {
  if (!Number.isSafeInteger(afterSeq) || afterSeq < -1 || !Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE_LIMIT) {
    throw new TypeError('invalid history cursor or limit')
  }
  const ordered = (Array.isArray(entries) ? entries : []).map((entry) => ({ entry, seq: (entry?.event ?? entry)?.seq }))
    .filter((row) => Number.isSafeInteger(row.seq) && row.seq >= 0 && row.seq > afterSeq)
    .sort((a, b) => a.seq - b.seq)
  const events = []
  let nextSeq = afterSeq
  let previousSeq = null
  let hasMore = false
  let projectedBytes = 0
  for (const row of ordered) {
    if (row.seq === previousSeq) continue
    previousSeq = row.seq
    const event = projectHistoryEvent(row.entry)
    if (event && events.length >= limit) { hasMore = true; break }
    if (event && events.length > 0 && projectedBytes + Buffer.byteLength(JSON.stringify(event), 'utf8') > HISTORY_RESPONSE_BYTES_LIMIT) {
      hasMore = true; break
    }
    nextSeq = row.seq
    if (event) { events.push(event); projectedBytes += Buffer.byteLength(JSON.stringify(event), 'utf8') }
  }
  return { events, nextSeq, hasMore }
}

// Native logs are ordered by seq; a binary lookup avoids rescanning skipped history.
function lowerBound(entries, seq) {
  let lo = 0, hi = entries.length
  while (lo < hi) { const mid = (lo + hi) >>> 1
    if ((entries[mid]?.event ?? entries[mid]).seq < seq) lo = mid + 1; else hi = mid }
  return lo
}
function relatedCall(entries, index, cache) {
  const event = entries[index]?.event ?? entries[index]
  if (event.type !== 'tool/result') return null
  const id = event.data?.message?.source?.callId ?? event.data?.message?.content?.find(p => p.type === 'tool-result')?.toolCallId
  const key = `${event.data?.turn}:${id}`
  if (cache.calls.has(key)) return cache.calls.get(key)
  const end = index; let start = index
  for (let i = index - 1; i >= 0; i--) {
    const covered = cache.ranges.find(range => i >= range[0] && i < range[1])
    if (covered) {
      const boundary = cache.turns.get(event.data?.turn)
      if (boundary !== undefined && boundary >= covered[0] && boundary <= i) { start = boundary; break }
      start = covered[0]; i = covered[0]; continue
    }
    start = i
    const candidate = entries[i]?.event ?? entries[i]
    if (candidate.type === 'tool/call') cache.calls.set(`${candidate.data?.turn}:${candidate.data?.callId}`, candidate)
    if (candidate.type === 'turn/start') { cache.turns.set(candidate.data?.turn, i); break }
    if (cache.calls.has(key)) break
  }
  const ranges = [...cache.ranges, [start, end]].sort((a,b) => a[0]-b[0]); cache.ranges = []
  for (const range of ranges) {
    const last = cache.ranges.at(-1)
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]); else cache.ranges.push(range)
  }
  return cache.calls.get(key) ?? null
}

function resolveStepEnd(entries, index, cache) {
  if (cache.ends.has(index)) return cache.ends.get(index)
  for (let i = index + 1; i < entries.length; i++) {
    const next = entries[i]?.event ?? entries[i]
    if (next.type === 'step/start') { cache.ends.set(index, null); return null }
    if (next.type === 'turn/end') { cache.ends.set(index, next); return next }
  }
  return null
}
function stableHistoryEnd(entries, cache) {
  if (cache.length === undefined) {
    cache.marker = null
    const tail = entries.at(-1)?.event ?? entries.at(-1)
    // Surface/tool records are written inside an open native step. Bootstrap
    // logs may contain only messages, and need no lifecycle scan at all.
    if (!['user/message','assistant/message','assistant/chunk','tool/call','tool/result','compaction/start'].includes(tail?.type)) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const event = entries[i]?.event ?? entries[i]
        if (['step/start','step/end','turn/end','compaction/start','compaction/end'].includes(event.type)) { cache.marker = { type: event.type, index: i }; break }
      }
    }
    cache.length = entries.length
  } else {
    for (let i = cache.length; i < entries.length; i++) {
      const event = entries[i]?.event ?? entries[i]
      if (['step/start','step/end','turn/end','compaction/start','compaction/end'].includes(event.type)) cache.marker = { type: event.type, index: i }
    }
    cache.length = entries.length
  }
  return cache.marker?.type === 'step/end' ? cache.marker.index : entries.length
}

/**
 * Build the adapter around the supported client and native immutable-log seam.
 * Ownership is gateway-local and is intentionally not inferred from a stream
 * disconnect; a resume explicitly re-establishes it after list + history.
 */
export function createDshSessionAdapter(client, { readLog, lifecycle } = {}) {
  if (!client?.sessions || !client?.events) throw new TypeError('supported DSH client is required')
  const owned = new Map()
  const rebuiltProjCache = new Set()
  const fetchNativeList = async () => {
    const value = await Promise.resolve(client.sessions.list({})).then(result => unwrap(result, 'list'))
    if (typeof lifecycle?.rebuildProjectionCache !== 'function') return value
    const missing = (Array.isArray(value?.items) ? value.items : []).filter(item => {
      const sid = sessionIdOf(item)
      return sid && item?.origin !== 'subagent' && !item.projections && !item.agentPreset && !rebuiltProjCache.has(sid)
    })
    if (!missing.length) return value
    for (const item of missing) {
      const sid = sessionIdOf(item)
      rebuiltProjCache.add(sid)
      await lifecycle.rebuildProjectionCache(sid).catch(() => {})
    }
    return Promise.resolve(client.sessions.list({})).then(result => unwrap(result, 'list'))
  }
  const listNative = () => readLog?.listSessions
    ? readLog.listSessions(fetchNativeList)
    : fetchNativeList();
  const ordinaryNative = async id => {
    const item = readLog?.sessionSummary
      ? await readLog.sessionSummary(id, fetchNativeList)
      : (await listNative())?.items?.find(item=>sessionIdOf(item)===id);
    requireOrdinarySummary(item,id);return item;
  };
  // Lazy call metadata index. Each visited source range is indexed once, including
  // parallel calls whose completion is far away from its start. No full-log fold.
  const callIndexes = new Map()
  const telemetryCache = new Map()
  function cachedTelemetry(sessionId, entries) {
    const length = entries.length
    const first = entries[0]?.event ?? entries[0]
    const lastSeq = (entries.at(-1)?.event ?? entries.at(-1))?.seq ?? -1
    const cached = telemetryCache.get(sessionId)
    if (cached && cached.length === length && cached.lastSeq === lastSeq && cached.first === first) {
      return cached.value
    }
    const value = summarizeSessionTelemetry(entries)
    telemetryCache.set(sessionId, { length, lastSeq, first, value })
    if (telemetryCache.size > 120) telemetryCache.delete(telemetryCache.keys().next().value)
    return value
  }
  function callIndex(sessionId, entries) {
    let cache = callIndexes.get(sessionId)
    const first = entries[0]?.event ?? entries[0]
    if (!cache || cache.first !== first) { cache = { first, calls: new Map(), turns: new Map(), ranges: [], ends: new Map() }; callIndexes.set(sessionId, cache) }
    return cache
  }

  // Compatibility for compositions that only expose the old backwards RPC:
  // materialize once, then append just the changed suffix on subsequent reads.
  const logs = new Map()
  async function logFor(sessionId) {
    if (readLog) return readLog(sessionId)
    const previous = logs.get(sessionId)
    const collected = []; let beforeSeq
    while (true) {
      const page = await unwrap(await client.sessions.history({ sessionId, maxMessages: 200,
        ...(beforeSeq === undefined ? {} : { beforeSeq }) }), 'history')
      if (!Array.isArray(page?.events) || typeof page.hasMore !== 'boolean') throw new DshAdapterError('internal', 'history')
      const rows = page.events.filter(row => Number.isSafeInteger((row.event ?? row).seq) &&
        (beforeSeq === undefined || (row.event ?? row).seq < beforeSeq))
      if (!rows.length && page.hasMore) throw new DshAdapterError('internal', 'history')
      collected.push(...rows)
      const oldest = rows.length ? Math.min(...rows.map(row => (row.event ?? row).seq)) : null
      if (!page.hasMore || previous && oldest !== null && oldest <= (previous.at(-1)?.event ?? previous.at(-1))?.seq) break
      beforeSeq = oldest
    }
    const merged = new Map((previous ?? []).map(row => [(row.event ?? row).seq, row]))
    for (const row of collected) merged.set((row.event ?? row).seq, row)
    const ordered = [...merged.values()].sort((a, b) => (a.event ?? a).seq - (b.event ?? b).seq)
    logs.set(sessionId, ordered); return ordered
  }

  // Source checks do not need the compatibility reader's materialized log.
  // The legacy RPC has only beforeSeq; stop once the binding's boundary is in
  // hand, including a cold question reconnect at its original watermark.
  async function sourceLogFor(sessionId, options) {
    if (readLog) return readLog(sessionId)
    let beforeSeq = options.observedSeq === undefined ? undefined : options.observedSeq + 1
    const suffix = []
    while (true) {
      const page = await unwrap(await client.sessions.history({ sessionId, maxMessages: 200,
        ...(beforeSeq === undefined ? {} : { beforeSeq }) }), 'history')
      if (!Array.isArray(page?.events) || typeof page.hasMore !== 'boolean') throw new DshAdapterError('internal', 'source')
      const rows = page.events.filter(entry => beforeSeq === undefined || (entry.event ?? entry).seq < beforeSeq)
        .sort((a, b) => (a.event ?? a).seq - (b.event ?? b).seq)
      if (!rows.length && page.hasMore) throw new DshAdapterError('internal', 'source')
      suffix.unshift(...rows)
      const range = sourceRange(suffix, options)
      const missingInsertion = range?.events.some((entry, offset) => (entry.event ?? entry).type === 'agent/inbox/spliced' &&
        claimedInputsAt(suffix, range.start + offset).some(input => input.unavailable))
      if (range && !missingInsertion || !page.hasMore) return suffix
      beforeSeq = (rows[0]?.event ?? rows[0])?.seq
    }
  }


  function assertOwned(sessionId, operation) {
    if (!owned.has(sessionId)) throw new DshAdapterError('session-not-found', operation)
  }

  function projectedPage(sessionId, entries, options = {}) {
    const { afterSeq, beforeSeq, limit = 50 } = options
    const latestSeq = (entries.at(-1)?.event ?? entries.at(-1))?.seq ?? -1
    const cache = callIndex(sessionId, entries), stableEnd = stableHistoryEnd(entries, cache)
    const stableSeq = (entries[stableEnd - 1]?.event ?? entries[stableEnd - 1])?.seq ?? -1
    const forward = afterSeq !== undefined
    let index = forward ? lowerBound(entries, afterSeq + 1)
      : beforeSeq === undefined ? stableEnd - 1 : Math.min(stableEnd, lowerBound(entries, beforeSeq)) - 1
    let scanned = forward ? afterSeq : beforeSeq ?? stableSeq + 1
    const events = []; let bytes = 0, hasMore = false
    for (; index >= 0 && index < stableEnd; index += forward ? 1 : -1) {
      const raw = entries[index]?.event ?? entries[index]
      let contextTurn = null
      if (typeof raw.type === 'string' && raw.type.startsWith('approval/')) for (let i = index; i >= 0; i--) {
        const previous = entries[i]?.event ?? entries[i]
        if (Number.isSafeInteger(previous.data?.turn)) { contextTurn = previous.data.turn; break }
      }
      const event = projectHistoryEvent(entries[index], raw.type === 'tool/result' ? relatedCall(entries, index, cache) : null, contextTurn, raw.type === 'step/end' ? resolveStepEnd(entries, index, cache) : null, ['agent/inbox/spliced', 'step/start', 'step/end', 'compaction/start', 'compaction/end'].includes(raw.type) ? indexInboxTimeline(entries, cache, index) : null, options.includeThinking === true)
      if (event?.type === 'assistant.message' && event.data && event.data.streamSeq === undefined) {
        const settled = readLog?.settledStreamSeq?.(sessionId, raw.seq)
        if (Number.isSafeInteger(settled)) event.data.streamSeq = settled
      }
      if (event?.data?.modelThinking) {
        const duration = thinkingDuration(entries, raw, index);
        if (duration !== undefined) event.data.thinkingMs = duration;
      }
      const size = event ? Buffer.byteLength(JSON.stringify(event), 'utf8') : 0
      if (event && (events.length === limit || bytes + size > HISTORY_RESPONSE_BYTES_LIMIT)) { hasMore = true; break }
      scanned = raw.seq
      if (event) { events.push(event); bytes += size }
    }
    if (!forward) events.reverse()
    return { events, nextSeq: forward ? scanned : stableSeq, hasMore: forward && hasMore,
      nextBeforeSeq: forward ? events[0]?.seq ?? null : scanned <= latestSeq ? scanned : null,
      hasOlder: !forward && hasMore, latestSeq }
  }
  readLog?.setProjector?.(projectedPage);

  const sanitizeTitle = (value) => {
    if (typeof value !== 'string' || !value.trim()) return '新对话';
    const trimmed = value.trim();
    if (/^\[(?:The following delimited|BEGIN REFERENCE FILE|Attached files retained)/i.test(trimmed)) {
      const nameMatch = /"name"\s*:\s*"([^"]{1,80})"/.exec(trimmed);
      return nameMatch?.[1] || '附件分析';
    }
    return trimmed;
  };

  async function verifySubagentOf(parentSessionId, subagentId) {
    await ordinaryNative(parentSessionId)
    const known = readLog?.subagents?.(parentSessionId) ?? []
    const matched = known.find(item => item.sessionId === subagentId)
    if (matched) return matched
    const listed = await listNative()
    const items = Array.isArray(listed?.items) ? listed.items : []
    const found = items.find(item => sessionIdOf(item) === subagentId && item?.origin === 'subagent' && (item?.parentSessionId === parentSessionId || item?.parentSession === parentSessionId))
    if (!found) throw new DshAdapterError('session-not-found', 'subagent')
    return {
      sessionId: subagentId,
      title: sanitizeTitle(found.title),
      status: found.running === true ? 'running' : 'completed',
    }
  }

  async function readHistoryDetailCore(sessionId, seq, { outputOffset } = {}) {
    const entries = await logFor(sessionId), index = lowerBound(entries, seq)
    const event = entries[index]?.event ?? entries[index]
    const messageType = event?.seq === seq ? projectHistoryEvent(event)?.type : null;
    if (['user.message', 'assistant.message'].includes(messageType)) {
      if(outputOffset!==undefined)throw new TypeError('output requires a tool result');
      const message = event.data?.message ?? event.data;
      const raw = (message.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('');
      return { seq, type: messageType, text: safeHistoryText(raw, Infinity).text,
        ...(messageType === 'user.message' ? { messageHash: createHash('sha256').update(raw, 'utf8').digest('hex'),
          receiptId: event.data?.source?.rpcId } : {}) };
    }
    if (event?.seq === seq && (event.type === 'compaction/start' || event.type === 'compaction/end')) {
      const targetId = event.data?.compactionId;
      const targetTurn = event.data?.turn;
      let summaryEvent = null;
      if (event.type === 'compaction/start') {
        for (let i = index + 1; i < entries.length; i++) {
          const candidate = entries[i]?.event ?? entries[i];
          if (candidate.type === 'turn/end' || candidate.type === 'turn/start') break;
          if (candidate.type === 'compaction/summary' && (!targetId || candidate.data?.compactionId === targetId)) {
            summaryEvent = candidate;
            break;
          }
        }
      } else {
        for (let i = index - 1; i >= 0; i--) {
          const candidate = entries[i]?.event ?? entries[i];
          if (candidate.type === 'turn/start' || candidate.type === 'turn/end') break;
          if (candidate.type === 'compaction/summary' && (!targetId || candidate.data?.compactionId === targetId)) {
            summaryEvent = candidate;
            break;
          }
        }
      }
      const rawSummary = Array.isArray(summaryEvent?.data?.summary)
        ? summaryEvent.data.summary.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
        : '';
      const summaryText = rawSummary.replace(/\n## Native continuation state\n[\s\S]*$/u, '').trim();
      const errText = event.type === 'compaction/end' && typeof event.data?.error === 'string' && event.data.error.trim()
        ? `上下文压缩未完成：${safeHistoryText(event.data.error, 4000).text}`
        : '';
      const compactionOutput = errText
        || summaryText
        || (event.type === 'compaction/start'
          ? '正在自动压缩较早的对话上下文以释放窗口空间，完成后将继续执行当前回复。'
          : '已完成历史对话上下文压缩。');
      const offset = outputOffset ?? 0;
      let end = Math.min(compactionOutput.length, offset + 64000);
      if (end < compactionOutput.length && /[\uD800-\uDBFF]/.test(compactionOutput[end - 1]) && /[\uDC00-\uDFFF]/.test(compactionOutput[end])) end--;
      return {
        seq,
        text: '',
        output: compactionOutput.slice(offset, end),
        nextOutputOffset: end < compactionOutput.length ? end : null,
        ...(Number.isSafeInteger(targetTurn) ? { turn: targetTurn } : {}),
      };
    }
    if (event?.seq !== seq || !['tool/call', 'tool/result', 'approval/asked', 'approval/decided'].includes(event.type))
      throw new DshAdapterError('session-not-found', 'history.detail')
    const call = event.type === 'tool/call' ? event : relatedCall(entries, index, callIndex(sessionId, entries))
    const visibleParts = parts => Array.isArray(parts) ? parts.filter(part => !['reasoning', 'reasoning-delta'].includes(part?.type))
      .map(part => Array.isArray(part.content) ? { ...part, content: visibleParts(part.content) } : part) : parts
    const output = event.type === 'tool/result' ? visibleParts(event.data?.message?.content) : undefined
    const collect=parts=>(parts || []).flatMap(part=>part.type==='text'?[part.text || '']:part.content?collect(part.content):[]);
    const outputText=collect(output).join('\n'), offset=outputOffset ?? 0;
    let end=Math.min(outputText.length,offset+64000);
    if(end<outputText.length && /[\uD800-\uDBFF]/.test(outputText[end-1]) && /[\uDC00-\uDFFF]/.test(outputText[end]))end--;
    const outputPage={output:outputText.slice(offset,end),nextOutputOffset:end<outputText.length?end:null};
    if(outputOffset!==undefined) {
      if(event.type!=='tool/result')throw new TypeError('output requires a tool result');
      return {seq,...outputPage};
    }
    const args=toolArguments(call?.data?.arguments), command=args.command ?? args.cmd ?? args.script;
    const raw = JSON.stringify({ arguments: call?.data?.arguments, output, approval: event.type.startsWith('approval/') ? event.data : undefined }, null, 2)
    const text = raw.slice(0, 64_000)
    return { seq, text, ...(typeof command==='string'?{command}:{}), ...(typeof args.description==='string'?{description:args.description.trim().slice(0,180)}:{}), ...(event.type==='tool/result'?{...outputPage,fileDiffs:fileChangeDetails(event.data?.meta)}:{}), ...(raw.length > text.length ? { truncated: true } : {}) }
  }

  return {
    async describe(sessionId) {
      const item = await ordinaryNative(sessionId)
      return { sessionId: sessionIdOf(item), title: sanitizeTitle(item.title),
        running: item.running === true, agentPreset: item.agentPreset,
        ...(contextUsage(item.projections?.values?.contextPressure) ? { contextUsage: contextUsage(item.projections.values.contextPressure) } : {}) }
    },
    async taskStopState(input) {
      if (typeof lifecycle?.taskStopState !== 'function') return { status: 'unconfirmed' }
      return lifecycle.taskStopState(input)
    },
    /** Product-safe ordinary-session summaries for the M-Weft sidebar. */
    async list() {
      const value = await listNative()
      const items = Array.isArray(value?.items) ? value.items : []
      return items
        .filter((item) => item?.origin !== 'subagent' && sessionIdOf(item) !== null)
        .map((item) => ({
          sessionId: sessionIdOf(item),
          title: sanitizeTitle(item.title),
          running: item.running === true,
          ...(contextUsage(item.projections?.values?.contextPressure) ? { contextUsage: contextUsage(item.projections.values.contextPressure) } : {}),
          ...(typeof (item.agentPreset ?? item.projections?.values?.agentPreset) === 'string' ? { agentPreset: item.agentPreset ?? item.projections.values.agentPreset } : {}),
        }))
    },
    async create(options = {}) {
      if (lifecycle && options.cwd && options.agentPreset?.startsWith('personal-')) await lifecycle.create(options)
      const value = await unwrap(await client.sessions.create(options), 'create')
      const sessionId = sessionIdOf(value)
      if (sessionId === null) throw new DshAdapterError('dsh-rejected', 'create', await payloadDigest(value))
      owned.set(sessionId, { lastSeq: -1, cancelRequested: false })
      return { sessionId }
    },

    /** Identity recovery plus replay reconciliation input; no native resume RPC exists. */
    async resume(sessionId) {
      const item = await ordinaryNative(sessionId)
      if (lifecycle && item.agentPreset?.startsWith('personal-')) await lifecycle.resume(sessionId)
      const history = await unwrap(await client.sessions.history({ sessionId }), 'history')
      const historyEntries = Array.isArray(history?.events) ? history.events : []
      // DSH returns HistoryEntry `{ event, view? }`; attach only the known
      // session identity for the replay consumer, retaining the raw entry.
      const events = historyEntries.map((entry) => ({ ...entry, sessionId }))
      const lastSeq = historyEntries.reduce((max, entry) => Math.max(max, Number.isInteger(entry?.event?.seq) ? entry.event.seq : -1), -1)
      owned.set(sessionId, { lastSeq, cancelRequested: false })
      return { sessionId, events, lastSeq }
    },

    async withLifecycle(sessionId, task) {
      if (lifecycle?.use) return lifecycle.use(sessionId, task)
      const item = await ordinaryNative(sessionId)
      if (lifecycle && item.agentPreset?.startsWith('personal-')) {
        if (lifecycle.use) return lifecycle.use(sessionId, task)
        await lifecycle.resume(sessionId)
      }
      return task()
    },
    async cleanupMemory(sessionId, options) {
      if (!lifecycle) throw new DshAdapterError('internal', 'memory-cleanup')
      const value = await lifecycle.cleanupMemory(sessionId, options)
      // Cached history is checked against the artifact hash on every read, so
      // only an erased conversation needs its copy removed and its row reloaded.
      if (value.changed) {
        await readLog?.invalidate?.(sessionId)
        await readLog?.refreshSession?.(sessionId, fetchNativeList)
      }
      logs.delete(sessionId); callIndexes.delete(sessionId); telemetryCache.delete(sessionId); owned.delete(sessionId)
      return value
    },
    storage(sessionId) { return lifecycle.storage(sessionId); },
    chatHandoff(sessionId, action, handoff) { return lifecycle.chatHandoff(sessionId, action, handoff) },
    async remove(sessionId) {
      if (!lifecycle) throw new DshAdapterError('internal', 'delete')
      await readLog?.invalidate?.(sessionId)
      const value = await lifecycle.remove(sessionId)
      await readLog?.invalidate?.(sessionId)
      owned.delete(sessionId); logs.delete(sessionId); callIndexes.delete(sessionId); telemetryCache.delete(sessionId)
      readLog?.removeSession?.(sessionId)
      return value
    },
    async rename(sessionId, title) {
      return this.withLifecycle(sessionId, async () => unwrap(await client.sessions.rename({ sessionId, title }), 'rename'))
    },
    async fork(sessionId, options) {
      if (!lifecycle) throw new DshAdapterError('internal', 'fork')
      await this.resume(sessionId)
      const value = await lifecycle.fork(sessionId, options)
      owned.set(value.sessionId, { lastSeq: -1, cancelRequested: false })
      return value
    },
    async memoryBoundaries(sessionId, afterSeq = -1) {
      if (!Number.isSafeInteger(afterSeq) || afterSeq < -1) throw new TypeError('invalid memory cursor')
      const item = await ordinaryNative(sessionId)
      const events = (await logFor(sessionId)).map(row => row.event ?? row)
      const session = { id: sessionId, header: { agentPreset: item.agentPreset }, events }
      const items = []
      for (const event of events) {
        if (event.seq <= afterSeq || event.type !== 'turn/end') continue
        const boundary = boundaryForCompletedTurn(session, event)
        if (!boundary) continue
        const start = events.findLastIndex(row => row.seq < event.seq && row.type === 'turn/start' && row.data?.turn === event.data.turn)
        const sourceSeqs = events.slice(start + 1).filter(row => row.seq < event.seq && ['user/message', 'assistant/message'].includes(row.type)).map(row => row.seq)
        items.push({ turn: event.data.turn, endSeq: event.seq, sourceSeqs,
          at: Number.isFinite(Number(event.time)) && Number(event.time) > 0 ? new Date(Number(event.time)).toISOString() : null, boundary })
        if (items.length === 50) return { items, nextSeq: event.seq, hasMore: event.seq < events.at(-1)?.seq }
      }
      return { items, nextSeq: events.at(-1)?.seq ?? afterSeq, hasMore: false }
    },
    async historyPage(sessionId, options = {}) {
      const { afterSeq, beforeSeq, limit = 50 } = options
      if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId is required')
      if (afterSeq !== undefined && beforeSeq !== undefined ||
          afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < -1) ||
          beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0)) throw new TypeError('invalid history cursor')
      pageHistoryEvents([], afterSeq ?? -1, limit)
      await ordinaryNative(sessionId)
      if (readLog?.historyPage) {
        const page = await readLog.historyPage(sessionId, options, (entries, range) => projectedPage(sessionId, entries, range));
        if (page) {
          const entries = beforeSeq === undefined ? await logFor(sessionId) : [];
          const durableLastSeq = (entries.at(-1)?.event ?? entries.at(-1))?.seq ?? -1;
          const telemetry = beforeSeq === undefined ? cachedTelemetry(sessionId, entries) : null;
          const subagents = beforeSeq === undefined ? (readLog?.subagents?.(sessionId) ?? []) : [];
          return { ...page, ...(beforeSeq === undefined ? {
            liveSeq: Math.max(durableLastSeq, readLog?.liveSeq?.(sessionId) ?? -1),
            liveEvents: liveMessages(entries, text => safeHistoryText(text, Infinity).text, options.includeThinking === true, readLog?.liveAttempt?.(sessionId) ?? null),
            ...(telemetry ? { telemetry } : {}),
            ...(subagents.length ? { subagents } : {}),
          } : {}) };
        }
      }
      const entries = await logFor(sessionId);
      const durableLastSeq = (entries.at(-1)?.event ?? entries.at(-1))?.seq ?? -1;
      const telemetry = beforeSeq === undefined ? cachedTelemetry(sessionId, entries) : null;
      const subagents = beforeSeq === undefined ? (readLog?.subagents?.(sessionId) ?? []) : [];
      return { ...projectedPage(sessionId, entries, options), ...(beforeSeq === undefined ? {
        liveSeq: Math.max(durableLastSeq, readLog?.liveSeq?.(sessionId) ?? -1),
        liveEvents: liveMessages(entries, text => safeHistoryText(text, Infinity).text, options.includeThinking === true, readLog?.liveAttempt?.(sessionId) ?? null),
        ...(telemetry ? { telemetry } : {}),
        ...(subagents.length ? { subagents } : {}),
      } : {}) };
    },

    async historyDetail(sessionId, seq, {outputOffset} = {}) {
      if(outputOffset!==undefined && (!Number.isSafeInteger(outputOffset) || outputOffset<0))throw new TypeError('invalid output cursor');
      if (!Number.isSafeInteger(seq) || seq < 0) throw new TypeError('invalid detail seq')
      await ordinaryNative(sessionId)
      return readHistoryDetailCore(sessionId, seq, { outputOffset })
    },

    async subagentHistoryPage(parentSessionId, subagentId, options = {}) {
      const { afterSeq, beforeSeq, limit = 200 } = options
      if (typeof parentSessionId !== 'string' || !parentSessionId || typeof subagentId !== 'string' || !subagentId) {
        throw new TypeError('parentSessionId and subagentId are required')
      }
      if (afterSeq !== undefined && beforeSeq !== undefined ||
          afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < -1) ||
          beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0)) throw new TypeError('invalid history cursor')
      pageHistoryEvents([], afterSeq ?? -1, limit)
      const summary = await verifySubagentOf(parentSessionId, subagentId)
      const entries = await logFor(subagentId)
      const durableLastSeq = (entries.at(-1)?.event ?? entries.at(-1))?.seq ?? -1
      return {
        ...projectedPage(subagentId, entries, options),
        ...(beforeSeq === undefined ? {
          liveSeq: Math.max(durableLastSeq, readLog?.liveSeq?.(subagentId) ?? -1),
          liveEvents: liveMessages(entries, text => safeHistoryText(text, Infinity).text, options.includeThinking === true, readLog?.liveAttempt?.(subagentId) ?? null),
          ...(summary ? { subagent: summary } : {}),
        } : {}),
      }
    },

    async subagentHistoryDetail(parentSessionId, subagentId, seq, { outputOffset } = {}) {
      if (outputOffset !== undefined && (!Number.isSafeInteger(outputOffset) || outputOffset < 0)) throw new TypeError('invalid output cursor')
      if (!Number.isSafeInteger(seq) || seq < 0) throw new TypeError('invalid detail seq')
      await verifySubagentOf(parentSessionId, subagentId)
      return readHistoryDetailCore(subagentId, seq, { outputOffset })
    },

    /** Internal source evidence cut at the original subscribed/question watermark. */
    async questionHistoryAsOf(sessionId, observedSeq) {
      if (typeof sessionId !== 'string' || !sessionId || !Number.isSafeInteger(observedSeq) || observedSeq < 0) {
        throw new TypeError('invalid question source watermark')
      }
      return sourceRange(await sourceLogFor(sessionId, { observedSeq }), { observedSeq })?.events ?? []
    },

    /** Internal binding evidence, excluding all tool/step/output payloads. */
    async sourceEvents(sessionId, { turn, receiptId } = {}) {
      await ordinaryNative(sessionId)
      const entries = await sourceLogFor(sessionId, { turn, receiptId })
      const range = sourceRange(entries, { turn, receiptId })
      return { current: range?.current === true, events: (range?.events ?? [])
        .flatMap((entry, offset) => {
          const event = entry.event ?? entry
          const claimed = event.type === 'agent/inbox/spliced' ? claimedInputsAt(entries, range.start + offset) : []
          if (claimed.length) return [{ seq: event.seq, type: 'input.claimed',
            data: { receipts: claimed.map(input => typeof input.receiptId === 'string' &&
              /^[A-Za-z0-9._:-]{1,160}$/.test(input.receiptId) ? input.receiptId : null) } }]
          return ['turn/start', 'user/message', 'turn/end'].includes(event.type)
            ? [projectHistoryEvent(entry)].filter(Boolean) : []
        }) }
    },

    async send(sessionId, content, mode = 'queue') {
      assertOwned(sessionId, 'send')
      if (mode !== 'queue' && mode !== 'steer') throw new TypeError('mode must be queue or steer')
      const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content
      if (!Array.isArray(parts) || parts.length < 1 || parts.length > 5 ||
          parts.some((part) => part?.type === 'text' ? typeof part.text !== 'string'
            : part?.type === 'image' ? !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(part.mediaType) ||
              typeof part.data !== 'string' || part.data.length > 7_000_000 ||
              (part.name !== undefined && (typeof part.name !== 'string' || part.name.length > 120))
              : true) || !parts.some((part) => part.type === 'image' || part.text.trim())) {
        throw new TypeError('content must contain bounded text or image parts')
      }
      // The supported DSH wire is an array of prompt content parts, not the
      // convenient renderer string.  Passing the string through is rejected
      // before the Agent can begin a turn, which also makes a healthy model
      // look like a credential failure.
      const response = await client.sessions.prompt({
        sessionId,
        mode,
        content: parts,
      })
      const value = await unwrap(response, 'prompt')
      const receiptId = typeof response?.rpcId === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(response.rpcId)
        ? response.rpcId : undefined
      let steeredReceiptId
      if (mode === 'steer' && receiptId && readLog) {
        const entries = await readLog(sessionId)
        const insertion = entries.findLastIndex(entry => {
          const event = entry.event ?? entry
          return event.type === 'agent/inbox/spliced' && event.data?.target === 'next-step' &&
            event.data.inserted?.some(message => message.source?.rpcId === receiptId)
        })
        if (insertion >= 0) steeredReceiptId = turnReceiptAt(entries, insertion) ?? undefined
      }
      return { accepted: value?.accepted === true, command: value?.command, ...(receiptId ? { receiptId } : {}),
        ...(steeredReceiptId ? { steeredReceiptId } : {}) }
    },

    async attachment(sessionId, attachmentId) {
      assertOwned(sessionId, 'attachment')
      if (typeof attachmentId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(attachmentId))
        throw new TypeError('invalid attachment id')
      const result = await unwrap(await client.sessions.attachment({ sessionId, attachmentId }), 'attachment')
      if (result?.attachment?.attachmentId !== attachmentId || typeof result?.data !== 'string' ||
          result.data.length > 7_000_000) throw new DshAdapterError('dsh-rejected', 'attachment')
      return result
    },

    /** Acknowledged cancellation is a receipt, not proof that the turn stopped. */
    async cancel(sessionId) {
      assertOwned(sessionId, 'cancel')
      const value = await unwrap(await client.sessions.cancel({ sessionId }), 'cancel')
      const record = owned.get(sessionId)
      if (record !== undefined) record.cancelRequested = value?.accepted === true
      return { accepted: value?.accepted === true, observedStopped: false }
    },

    /** `since` is intentionally omitted: this DSH pin ignores it. */
    openMux(signal) {
      return client.events.mux({}, signal)
    },

    openHost(signal) {
      return client.events.host({}, signal)
    },

    /** Resolve one live tool-approval request.  The opaque rpcId is supplied
     * only by a current mux frame; no approval state is recreated by WeftMate. */
    async respondApproval({ rpcId, sessionId, approvalId, outcome }) {
      if (typeof rpcId !== 'string' || typeof sessionId !== 'string' || typeof approvalId !== 'string') {
        throw new TypeError('approval response identifiers are required')
      }
      if (outcome !== 'allowed-once' && outcome !== 'rejected') throw new TypeError('invalid approval outcome')
      // `respond()` is the client-response carrier, not an ordinary RPC
      // method: the pinned client returns its receipt directly instead of an
      // `{ result: { ok, value } }` envelope.  Applying `unwrap()` here turns
      // every valid allow/reject into a fabricated gateway failure.
      const value = await client.respond({
        // DSH routes this carrier by its discriminant before it can resolve
        // the pending approval.  This is not an optional metadata field.
        type: 'client-response',
        rpcId,
        result: { ok: true, value: { sessionId, approvalId, outcome } },
      })
      if (value?.accepted !== true) {
        // `reason` is a closed transport enum (for example `not-pending` or
        // `bad-response`), never a model/tool payload.  Preserve only its
        // digest on the product boundary while retaining a diagnostic code.
        throw new DshAdapterError('approval-not-pending', 'approval.respond', await payloadDigest(value?.reason ?? null))
      }
      return { accepted: true }
    },

    /** User information uses the native question carrier; it does not answer a tool approval. */
    async respondUserQuestion({ questionRpcId, sessionId, answer }) {
      if (typeof sessionId !== 'string' || !sessionId || typeof questionRpcId !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(questionRpcId) ||
          !answer || typeof answer !== 'object' || Array.isArray(answer) ||
          Object.keys(answer).join(',') !== 'answers' || !Array.isArray(answer.answers)) {
        throw new TypeError('invalid question response')
      }
      const value = await client.respond({ type: 'client-response', rpcId: questionRpcId,
        result: { ok: true, value: { sessionId, answer } } })
      if (value?.accepted === true && Object.keys(value).length === 1) return { accepted: true }
      if (value?.accepted === false && ['not-pending', 'bad-response'].includes(value.reason) &&
          Object.keys(value).every(key => ['accepted', 'reason'].includes(key))) {
        return { accepted: false, reason: value.reason }
      }
      throw new DshAdapterError('internal', 'question.respond', await payloadDigest(value ?? null))
    },

    getReplayCursor(sessionId) {
      assertOwned(sessionId, 'events')
      return owned.get(sessionId).lastSeq
    },

    noteReplayCursor(sessionId, lastSeq) {
      assertOwned(sessionId, 'events')
      if (Number.isInteger(lastSeq)) owned.get(sessionId).lastSeq = Math.max(owned.get(sessionId).lastSeq, lastSeq)
    },
  }
}
