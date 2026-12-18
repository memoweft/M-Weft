import { decidePermission, permissionCategories, permissionSummary, permissionApprovalCategories } from './personal-permission-rules.mjs';
import { connectorToolFor, connectorCallSummary } from './personal-connectors.mjs';
import { connectorPermission } from '../personal-connectors/policy.mjs';
import { installPersonalization } from './personal-personalization.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { installModelSelection } from '@deepseek-ai/dsh-agent';
import { installConversationReasoning } from './personal-reasoning.mjs';
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import { selectProjectContext, inheritProjectContext, routeProjectTool, installProjectSandbox, installProjectWorkingDirectory, projectToolDecision, projectContextNotice, executionDirectory, insideProject } from './personal-project-context.mjs';
import { trackNativeFiles, appendNativeArtifacts, conversationCreatedFiles, createNativeFileProvenance } from './personal-native-files.mjs';
import { personalWebFetchProvider, personalWebSearchProvider } from './personal-web-fetch.mjs';
import { durableSourceRange } from '../runtime/dsh-adapter/source-range.mjs';
import PlanModeController, { planProjectionDefinition } from '@deepseek-ai/dsh-plan-mode';

function foldPlanMode(events = []) {
  let state = planProjectionDefinition.init();
  for (const event of events) state = planProjectionDefinition.apply(state, event);
  return Boolean(state.active);
}
import { approvalRequired, approvalPrompt, classifyPersonalRisk, RISK_LABELS, isPlanReadOnlyTool, isUnrestrictedAllowAll } from './personal-approval-policy.mjs';
import { installCommandEncoding } from './personal-command-encoding.mjs';
import { reviewSourceLocations } from './personal-review-sources.mjs';
import { toolNeedsComputer, chatModePrompt, WORK_SWITCH_REASON } from './personal-work-mode.mjs';

export const name = 'weftmate-personal-desktop';
export const PERSONAL_DESKTOP_PROTOCOL = 'weftmate.personal-desktop.v1';
// Names retained only to verify previously persisted project/browser evidence.
const LEGACY_DOCUMENT_TOOL = 'personal_save_document';
const LEGACY_PROJECT_READ_TOOL = 'personal_read_project_file';
const LEGACY_BROWSER_OPEN_TOOL = 'personal_browser_open';
const LEGACY_BROWSER_FOLLOW_TOOL = 'personal_browser_follow';
const LEGACY_BROWSER_SEGMENT_TOOL = 'personal_browser_read_segment';
const NATIVE_SESSION_TOOLS = new Set(['get_goal', 'create_goal', 'update_goal', 'todo_write', 'ask_user_question',
  'schedule_create', 'schedule_list', 'schedule_delete', 'schedule_manage', 'health_query', 'load_tools', 'present', 'phone', 'read_conversation',
  'memory_query', 'memory_remember', 'memory_forget', 'memory_correct', 'memory_batch_cleanup', 'memory_search_history']);
const desktopAllowAllByCall = new Map();
const PLAN_MODE_SECTION = `You are in plan mode. Stay in plan mode until the user approves your plan through exit_plan_mode or switches the session mode. Imperative language to implement changes means plan the implementation, not execute it. A user's conversational agreement — including an answer confirming something you asked — approves nothing and does not end plan mode; fold the confirmed decision into the plan and submit it through exit_plan_mode.

Explore first. Use non-mutating reads, searches, static analysis, and read-only checks (read, grep, glob, web_search, web_fetch, browser, read-only shell inspection) to ground the plan in the actual repository and environment. Do not edit or write files, change configuration, run mutating scripts/builds/formatters, commit, or otherwise carry out the plan. Prefer existing functions and patterns over new machinery.

Resolve discoverable facts by inspection. Use ask_user_question only for user-owned choices or material ambiguity that inspection cannot answer. Do not ask the user where code lives or how current behavior works when you can find out.

Make the plan decision-complete: state the goal and success criteria; group implementation changes by subsystem; identify key file, API, and data-flow changes; cover edge cases, failure modes, tests, acceptance criteria, and explicit assumptions. Keep it concise enough to review but detailed enough to execute cleanly without guessing.

When ready, call exit_plan_mode with the complete plan markdown, starting with a # title. Make exit_plan_mode the only and final tool call in that assistant response: it presents the plan for approval, and implementation begins only in a later step after approval. Do not paste the final plan as a plain reply or ask "should I proceed?" through prose or ask_user_question. If review rejects it, incorporate the feedback and present again.`;
const executionToolName = name => typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,159}$/.test(name);
export const PERSONAL_PROJECT_PROOF_PROTOCOL = 'weftmate.personal-project-proof.v1';
export const inject = ['tools', 'web', 'approval'];
const SAFE_ID = /^[A-Za-z0-9._:-]{1,160}$/;
const SNAPSHOT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const SAFE_TOOL_ERRORS = new Set(['PERSONAL_TOOL_UNAVAILABLE', 'PERSONAL_TOOL_TIMEOUT',
  'PERSONAL_TOOL_CANCELLED', 'SESSION_READ_ONLY', 'TOOL_SOURCE_UNAVAILABLE',
  'TOOL_INTENT_UNCONFIRMED', 'CAPABILITY_UNAVAILABLE', 'STORAGE_UNAVAILABLE',
  'TASK_NOT_READY',
  'DEVICE_REVOKED', 'SESSION_REPLACED', 'SESSION_EXPIRED', 'INVALID_COMMAND',
  'REQUEST_CONFLICT', 'CAPACITY_LIMIT', 'BACKEND_UNAVAILABLE', 'SERVICE_CLOSING',
  'PROJECT_UNAVAILABLE', 'PROJECT_REVOKED', 'PROJECT_FILE_NOT_FOUND',
  'PROJECT_FILE_CHANGED', 'PROJECT_LIMIT_REACHED', 'PROJECT_MODEL_MISMATCH',
  'PROJECT_MODEL_CHANGED', 'PROJECT_READ_INVALID', 'PROJECT_SOURCE_UNVERIFIED',
  'PROJECT_ROOT_CHANGED', 'PROJECT_UNSAFE_PATH', 'PROJECT_INVALID_UTF8',
  'PROJECT_FILE_UNAVAILABLE', 'PROJECT_READER_TIMEOUT', 'PROJECT_LINE_OUT_OF_RANGE',
  'PROJECT_LINE_TOO_LONG', 'PROJECT_READER_INVALID', 'BROWSER_UNAVAILABLE',
  'BROWSER_BUSY', 'BROWSER_CANCELLED', 'BROWSER_EMPTY_PAGE', 'BROWSER_HTTP_ERROR',
  'BROWSER_LOGIN_REQUIRED', 'BROWSER_NETWORK_ERROR', 'BROWSER_NETWORK_LIMIT',
  'BROWSER_RENDERER_FAILED', 'BROWSER_RECONNECTING', 'BROWSER_TARGET_BLOCKED', 'BROWSER_URL_INVALID',
  'BROWSER_LINK_UNAVAILABLE', 'BROWSER_SOURCE_UNVERIFIED', 'BROWSER_DNS_TIMEOUT',
  'BROWSER_DOWNGRADE_BLOCKED', 'BROWSER_PAGE_CHANGED', 'BROWSER_CLEANUP_FAILED',
  'BROWSER_URL_REQUIRED', 'BROWSER_ELEMENT_NOT_FOUND', 'BROWSER_UPLOAD_FILE_NOT_FOUND',
  'PHONE_OFFLINE', 'PHONE_BRIDGE_TIMEOUT', 'PHONE_ACTION_CANCELLED', 'PHONE_BRIDGE_BUSY',
  'DESKTOP_PILOT_UNAVAILABLE', 'DESKTOP_PILOT_TIMEOUT', 'DESKTOP_PILOT_CANCELLED', 'DESKTOP_PILOT_BUSY', 'DESKTOP_PILOT_INVALID_ACTION']);
const READ_TOOLS = new Set([LEGACY_PROJECT_READ_TOOL, LEGACY_BROWSER_OPEN_TOOL,
  LEGACY_BROWSER_FOLLOW_TOOL, LEGACY_BROWSER_SEGMENT_TOOL]);

function refused(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

const sessionEvents = s => typeof s?.snapshotEvents === 'function' ? s.snapshotEvents() : s?.events;

const LIVE_TURN = Symbol('weftmate.liveTurn');
const CONTINUATION_NOTICES = new Set(['tool-jobs', 'subagent-settled']);
const isContinuationNotice = (event, events, beforeIndex) => {
  if (event?.type !== 'user/message') return false;
  const source = event.data?.source;
  if (!source) return false;
  if (source.form === 'notice' && (CONTINUATION_NOTICES.has(source.kind) || CONTINUATION_NOTICES.has(source.plugin))) return true;
  if (source.kind === 'agent-message' && source.form === 'relay') return true;
  if (source.kind === 'goal') {
    if (typeof source.goalId !== 'string' || !source.goalId ||
        !Number.isSafeInteger(source.revision) || source.revision < 1 ||
        !Number.isSafeInteger(source.round) || source.round < 1) return false;
    const prior = Array.isArray(events) && Number.isSafeInteger(beforeIndex) && beforeIndex > 0
      ? events.slice(0, beforeIndex) : [];
    const lastGoal = prior.findLast(item => item?.type === 'goal/change')?.data?.goal;
    return Boolean(lastGoal && lastGoal.id === source.goalId && lastGoal.revision === source.revision && lastGoal.phase === 'active');
  }
  return false;
};

/** Nested script calls inherit only their real root tool call and original user receipt. */
export function personalExecutionIdentity(exec) {
  const session = exec?.agent?.session;
  const events = sessionEvents(session);
  const rootCallId = exec.rootCallId ?? exec.callId;
  if (session?.header?.agentPreset !== 'personal-remote' || typeof session.id !== 'string' ||
      !Array.isArray(events) || ![exec.callId, rootCallId].every((id) => typeof id === 'string' && SAFE_ID.test(id))) {
    throw refused('TOOL_SOURCE_UNAVAILABLE');
  }
  const callIndex = events.findLastIndex((event) => event?.type === 'tool/call' && event.data?.callId === rootCallId);
  const rootName = events[callIndex]?.data?.name;
  const turn = events[callIndex]?.data?.turn;
  const start = events.findLastIndex((event, index) => index < callIndex &&
    event?.type === 'turn/start' && event.data?.turn === turn);
  const currentTurn = events.findLast(event => event?.type === 'turn/start' || event?.type === 'turn/end');
  if (callIndex < 0 || !executionToolName(rootName) || rootCallId === exec.callId && rootName !== exec.name ||
      start < 0 || !Number.isSafeInteger(turn) || turn < 1 ||
      currentTurn?.type !== 'turn/start' || currentTurn.data?.turn !== turn ||
      events.slice(start + 1, callIndex).some((event) => event?.type === 'turn/end')) throw refused('TOOL_SOURCE_UNAVAILABLE');
  let users = events.slice(start + 1, callIndex).filter((event) =>
    event?.type === 'user/message' && event.data?.source?.kind === 'user');
  let sourceTurn = turn;
  if (users.length === 0 && events.slice(start + 1, callIndex).some(event => isContinuationNotice(event, events, start))) {
    const priorUserIndex = events.findLastIndex((event, index) => index < start &&
      event?.type === 'user/message' && event.data?.source?.kind === 'user');
    if (priorUserIndex >= 0) {
      const originStart = events.findLastIndex((event, index) => index < priorUserIndex && event?.type === 'turn/start');
      const originEnd = events.findIndex((event, index) => index > originStart && event?.type === 'turn/end');
      const originLimit = originEnd >= 0 ? originEnd : start;
      if (originStart >= 0 && Number.isSafeInteger(events[originStart].data?.turn) && events[originStart].data.turn >= 1) {
        users = events.slice(originStart + 1, originLimit).filter((event) =>
          event?.type === 'user/message' && event.data?.source?.kind === 'user');
        sourceTurn = events[originStart].data.turn;
      }
    }
  }
  // A live steer appends an additional verified human user/message inside the
  // same turn (with its own rpcId linked via rootTaskId on the host). Require
  // every claimed human message in the turn to carry a valid rpcId and bind
  // tool calls to the latest one so steering never bricks tool execution or
  // subsequent goal/job continuation rounds.
  if (users.length < 1 || users.some((event) => typeof event.data?.source?.rpcId !== 'string' || !SAFE_ID.test(event.data.source.rpcId))) {
    throw refused('TOOL_SOURCE_UNAVAILABLE');
  }
  const sourceUser = users.at(-1);
  const parts = sourceUser.data.content;
  if (!Array.isArray(parts) || parts.some(part => part?.type === 'text' && typeof part.text !== 'string')) {
    throw refused('TOOL_SOURCE_UNAVAILABLE');
  }
  const text = parts.filter((part) => part?.type === 'text').map((part) => part.text).join('');
  if (!text.trim()) throw refused('TOOL_SOURCE_UNAVAILABLE');
  const identity = { sessionId: session.id, turn: sourceTurn, callId: exec.callId, rootCallId,
    receiptId: sourceUser.data.source.rpcId, messageHash: createHash('sha256').update(text).digest('hex') };
  identity[LIVE_TURN] = turn;
  return identity;
}

const executionHash = (value) => createHash('sha256').update(JSON.stringify(value) ?? 'null').digest('hex');
const APPROVAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const APPROVAL_OUTCOMES = new Set(['allowed-once', 'rejected', 'cancelled', 'unavailable']);

function approvalPause(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

/** Own only the original native personal-remote answer chain; policies remain native. */
export function installPersonalApprovalBridge(ctx, bridge, { pollDelayMs = 250, policyFor = null } = {}) {
  const callsByAgent = new WeakMap();
  const uncertainRootsByAgent = new WeakMap();
  const bindings = new Map();
  const resolutions = new Map();
  const activeRequests = new Set();
  const disposers = [];
  let closed = false;
  const keyOf = (sessionId, approvalId) => `${sessionId}\u0000${approvalId}`;
  const liveAgent = agent => agent?.session?.header?.origin !== 'subagent' &&
    agent?.session?.header?.agentPreset === 'personal-remote' &&
    ctx.get('agents')?.get(agent.session.id) === agent;
  const currentBinding = binding => {
    if (closed || !liveAgent(binding.agent)) return false;
    const last = sessionEvents(binding.agent.session).findLast(event => event?.type === 'turn/start' || event?.type === 'turn/end');
    if (last?.type !== 'turn/start' || last.data?.turn !== (binding.liveTurn ?? binding.payload.turn)) return false;
    try {
      const current = personalExecutionIdentity({ agent: binding.agent, name: binding.payload.toolName,
        callId: binding.payload.callId, rootCallId: binding.payload.rootCallId });
      return ['sessionId', 'turn', 'callId', 'rootCallId', 'receiptId', 'messageHash']
        .every(key => current[key] === binding.payload[key]);
    } catch { return false; }
  };
  async function rememberCall(exec) {
    if (liveAgent(exec.agent)) {
      try {
        const identity = personalExecutionIdentity(exec);
        let calls = callsByAgent.get(exec.agent);
        if (!calls) { calls = new Map(); callsByAgent.set(exec.agent, calls); }
        const connector = connectorToolFor(exec.agent, exec.name);
        const call = { ...identity, liveTurn: identity[LIVE_TURN] ?? identity.turn, toolName: exec.name, argumentsHash: executionHash(exec.arguments), types: connector ? [connector.category, ...(connector.network ? ['network'] : [])] : permissionCategories(exec.name, exec.arguments) };
        calls.set(exec.callId, call);
        const policy = await policyFor?.(exec.agent);
        if (policy?.conversationMode === 'chat' && policy?.workSwitchMode !== 'seamless' || isUnrestrictedAllowAll(policy)) {
          call.reviewArguments = structuredClone(exec.arguments);call.reviewRisks=[];call.outsideProjectWrite=false;return;
        }
        try {
          const folder = executionDirectory(exec.agent.session) ?? process.cwd();
          const cwd = resolve(folder, exec.arguments?.workdir ?? '.');
          call.reviewArguments = structuredClone(exec.arguments);
          call.reviewRisks = classifyPersonalRisk(exec.name, exec.arguments, cwd, new Set(), { createdFiles: conversationCreatedFiles(exec.agent.session) });
          if (connector) call.reviewRisks = connector.category === 'read' ? [] : [connector.category === 'write' ? 'overwrite' : connector.category];
          call.outsideProjectWrite = false;
          if (['pwsh','bash','shell'].includes(exec.name)) for (const write of shellWriteTargets(exec.arguments?.command ?? '', cwd, exec.name !== 'bash')) {
            if (!write.target || !await insideProject(folder, write.target)) { call.outsideProjectWrite = true; break; }
          }
        } catch { /* Advisory evidence cannot break the original approval identity. */ }
      } catch { /* Missing real tool/receipt identity cannot become an approval request. */ }
    }
  }
  disposers.push(ctx.on('tools/pre-execute', async (exec, next) => { await rememberCall(exec); return next(); }));
  disposers.push(ctx.on('approval/request', async (request, next) => {
    if (request.agent?.session?.header?.origin === 'subagent' ||
        request.agent?.session?.header?.agentPreset !== 'personal-remote') return next();
    if (closed || !liveAgent(request.agent)) return 'unavailable';
    if (policyFor) {
      const policy = await policyFor(request.agent);
      const identity = callsByAgent.get(request.agent)?.get(request.callId);
      const risks = /\[weftmate:([^\]]+)\]/.exec(request.reason ?? '')?.[1].split(',') ?? [];
      const categories = [...new Set([...(identity?.types ?? []), ...(/\[weftmate:([^\]]+)\]/.exec(request.reason ?? '')?.[1].split(',') ?? []).map(type => ({overwrite:'write',execute:'command'}[type] ?? type))])];
      const connector = connectorToolFor(request.agent, request.toolName);
      const selected = connector ? connectorPermission(policy, connector) : decidePermission(policy, categories, risks);
      if (selected.decision === 'deny') return 'rejected';
      if (selected.decision === 'allow' && categories.some(type => (policy.projectPermissionRules?.[type] ?? policy.permissionRules?.[type]) === 'allow')) return 'allowed-once';
      const connectorRestricted = connector && (
        policy.permissionRules?.[connector.name] === 'deny' ||
        policy.permissionRules?.[connector.name] === 'ask' ||
        policy.permissionRules?.[connector.category] === 'deny' ||
        policy.permissionRules?.[connector.category] === 'ask' ||
        policy.projectPermissionRules?.[connector.category] === 'deny' ||
        policy.projectPermissionRules?.[connector.category] === 'ask'
      );
      if (policy.mode === 'allow-all' && policy.project?.permission !== 'read-only' &&
          (connector ? !connectorRestricted : selected.decision === 'allow')) return 'allowed-once';
    }
    const identity = callsByAgent.get(request.agent)?.get(request.callId);
    if (!identity || identity.toolName !== request.toolName) return 'unavailable';
    const events = sessionEvents(request.agent.session);
    const start = events.findLastIndex(event => event?.type === 'turn/start' || event?.type === 'turn/end');
    if (events[start]?.type !== 'turn/start' || events[start]?.data?.turn !== (identity.liveTurn ?? identity.turn)) return 'unavailable';
    const asked = events.slice(start + 1).filter(event => event?.type === 'approval/asked' &&
      event.data?.callId === request.callId && event.data?.toolName === request.toolName &&
      typeof event.data?.id === 'string' && APPROVAL_ID.test(event.data.id) &&
      !events.some(decided => decided?.type === 'approval/decided' && decided.data?.id === event.data.id));
    if (asked.length !== 1) return 'unavailable';
    const approvalId = asked[0].data.id;
    const key = keyOf(identity.sessionId, approvalId);
    if (bindings.has(key)) return 'unavailable';
    const { types: _operationTypes, liveTurn, reviewArguments, reviewRisks, outsideProjectWrite, ...approvalIdentity } = identity;
    const payload = { ...approvalIdentity, approvalId };
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    request.signal?.addEventListener('abort', onAbort, { once: true });
    if (request.signal?.aborted) controller.abort();
    activeRequests.add(controller);
    const binding = { payload, liveTurn: liveTurn ?? payload.turn, agent: request.agent, controller, registration: null };
    bindings.set(key, binding);
    try {
      binding.registration = bridge.request({ ...payload, action: 'register_approval',
        reviewEvidence: { arguments: reviewArguments, risks: reviewRisks, outsideProjectWrite,
          sources: reviewSourceLocations(events, identity.rootCallId) },
        reason: typeof request.reason === 'string' ? request.reason.slice(0, 1000) : '' }, controller.signal);
      let state = await binding.registration;
      while (!closed && !controller.signal.aborted) {
        if (!currentBinding(binding) || state?.approvalId !== approvalId) return 'unavailable';
        // Only a current durable user answer can be consumed. A historical native grant never reruns.
        if (state.status === 'answered' && ['allowed-once', 'rejected'].includes(state.decisionOutcome)) return state.decisionOutcome;
        // The source task's durable stop may arrive before its native abort signal.
        if (state.status === 'unavailable' && state.outcome === 'cancelled') return 'cancelled';
        if (state.status !== 'pending') return 'unavailable';
        await approvalPause(pollDelayMs, controller.signal);
        if (closed || controller.signal.aborted) break;
        state = await bridge.request({ ...payload, action: 'read_approval' }, controller.signal);
      }
      return request.signal?.aborted ? 'cancelled' : 'unavailable';
    } catch {
      return request.signal?.aborted ? 'cancelled' : 'unavailable';
    } finally {
      request.signal?.removeEventListener('abort', onAbort);
      activeRequests.delete(controller);
    }
  }, { prepend: true }));
  disposers.push(ctx.on('session/event', (session, event) => {
    if (event?.type === 'approval/decided' && APPROVAL_OUTCOMES.has(event.data?.outcome)) {
      const key = keyOf(session?.id, event.data?.id), binding = bindings.get(key);
      if (!binding || binding.agent.session !== session || !liveAgent(binding.agent)) return;
      // The native committed audit event, rather than the HTTP answer, settles this receipt.
      const work = Promise.resolve(binding.registration).catch(() => undefined).then(() =>
        bridge.request({ ...binding.payload, action: 'resolve_approval', outcome: event.data.outcome })).then(state => {
          const resolved = state?.status === 'resolved' && state.outcome === event.data.outcome;
          const cancelled = state?.status === 'unavailable' && state.outcome === 'cancelled' && event.data.outcome === 'cancelled';
          if (state?.approvalId !== event.data.id || !(resolved || cancelled)) {
            throw refused('TOOL_SOURCE_UNAVAILABLE');
          }
        });
      resolutions.set(key, { binding, work });
      work.catch(() => {}); // before/after execution observes failure and preserves the non-successful path.
      bindings.delete(key);
    }
    if (event?.type === 'turn/end') {
      const agent = ctx.get('agents')?.get(session?.id);
      if (agent?.session === session) { callsByAgent.delete(agent); uncertainRootsByAgent.delete(agent); }
      for (const [key, binding] of bindings) if (binding.agent.session === session && (binding.liveTurn ?? binding.payload.turn) === event.data?.turn) {
        binding.controller.abort(); bindings.delete(key);
      }
      for (const [key, resolution] of resolutions) if (resolution.binding.agent.session === session &&
          (resolution.binding.liveTurn ?? resolution.binding.payload.turn) === event.data?.turn) {
        resolution.work.finally(() => resolutions.delete(key)).catch(() => {});
      }
    }
  }));
  const awaitResolutions = async exec => {
    if (exec.agent?.session?.header?.agentPreset !== 'personal-remote') return;
    if (closed || !liveAgent(exec.agent)) throw refused('TOOL_SOURCE_UNAVAILABLE');
    const rootCallId = exec.rootCallId ?? exec.callId;
    const uncertain = uncertainRootsByAgent.get(exec.agent);
    if (uncertain?.blocked || uncertain?.roots.has(rootCallId)) throw refused('TASK_NOT_READY');
    await Promise.all([...resolutions.values()].filter(({ binding }) => binding.agent === exec.agent &&
      (binding.payload.callId === exec.callId || binding.payload.rootCallId === rootCallId)).map(({ work }) => work));
  };
  const onDisconnect = () => {
    closed = true;
    for (const controller of activeRequests) controller.abort();
  };
  bridge.transport?.once?.('disconnect', onDisconnect);
  return {
    rememberCall,
    beforeExecution: awaitResolutions,
    afterExecution: awaitResolutions,
    markExecutionUncertain(exec) {
      let state = uncertainRootsByAgent.get(exec.agent);
      if (!state) { state = { roots: new Set(), blocked: false }; uncertainRootsByAgent.set(exec.agent, state); }
      const rootCallId = exec.rootCallId ?? exec.callId;
      if (state.roots.size < 256 || state.roots.has(rootCallId)) state.roots.add(rootCallId);
      else state.blocked = true;
    },
    close() {
      onDisconnect();
      bridge.transport?.off?.('disconnect', onDisconnect);
      for (const dispose of disposers.splice(0)) if (typeof dispose === 'function') dispose();
      bindings.clear(); resolutions.clear();
    },
  };
}

/** Runs after the original sandbox/approval gate. The host grants identity, never model arguments. */
const permissionDecisions = new WeakMap();
function rememberPermission(exec, value) {
  let rows = permissionDecisions.get(exec.agent);
  if (!rows) { rows = new Map(); permissionDecisions.set(exec.agent, rows); }
  rows.set(exec.callId, value);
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

export async function trackPersonalExecution(bridge, exec, next, background = null, approvals = null) {
  // DSH owns delegated execution. The portal receipt authorizes the parent subagent call;
  // the child's native prompt is not another personal/v1 command or account boundary.
  if (exec.agent?.session?.header?.origin === 'subagent' ||
      exec.agent?.session?.header?.agentPreset !== 'personal-remote' || NATIVE_SESSION_TOOLS.has(exec.name)) return next();
  if (!executionToolName(exec.name)) throw refused('TOOL_SOURCE_UNAVAILABLE');
  const identity = personalExecutionIdentity(exec);
  const payload = { ...identity, toolName: exec.name, argumentsHash: executionHash(exec.arguments) };
  await approvals?.beforeExecution(exec);
  const grant = await bridge.request({ ...payload, action: 'authorize_execution', ...(permissionDecisions.get(exec.agent)?.get(exec.callId) ? { permission: permissionDecisions.get(exec.agent).get(exec.callId) } : {}) }, exec.signal);
  if (grant.state !== 'running' || typeof grant.executionId !== 'string') throw refused('TOOL_SOURCE_UNAVAILABLE');
  const observeUncertain = async () => {
    approvals?.markExecutionUncertain?.(exec);
    try {
      await bridge.request({ ...payload, action: 'finish_execution', executionId: grant.executionId, state: 'uncertain' });
    } catch { /* A confirmed terminal row is never downgraded; the local root fence still stays closed. */ }
  };
  let result, error, capturedJobId;
  try {
    if (background?.capture && exec.name === 'pwsh') {
      const settled = await background.capture(exec, next);
      ({ result, error, jobId: capturedJobId } = settled);
    } else result = await next();
  } catch (caught) { error = caught; }
  try { await approvals?.afterExecution(exec); } catch {
    // The body may already have produced an effect after a native grant. A missing durable
    // approval receipt cannot turn that effect into an ordinary replayable failure.
    error = Object.assign(refused('TOOL_SOURCE_UNAVAILABLE'), { personalExecutionUncertain: true });
  }
  if (error?.personalExecutionUncertain) {
    approvals?.markExecutionUncertain?.(exec);
    if (capturedJobId) try { await background?.stop(exec, capturedJobId, 'approval receipt unavailable'); }
    catch { /* Keep the execution receipt unfinished; an unknown native stop is not success. */ }
    await observeUncertain();
    throw error;
  }
  // tools/execute receives the official ToolResult envelope, not the producer's raw value.
  const returnedJobId = !error && result?.isError === false && exec.name === 'pwsh' &&
    ['background', 'promoted'].includes(result.value?.kind) &&
    typeof result.value.jobId === 'string' && SAFE_ID.test(result.value.jobId) ? result.value.jobId : undefined;
  const jobId = capturedJobId ?? returnedJobId;
  let jobState, claimed = false;
  if (jobId) {
    try {
      if (!background || returnedJobId && capturedJobId && returnedJobId !== capturedJobId) {
        throw refused('TOOL_SOURCE_UNAVAILABLE');
      }
      jobState = await background.claim(exec, identity, grant.executionId, jobId);
      claimed = true;
      if (exec.signal?.aborted) jobState = await background.stop(exec, jobId, 'personal tool cancelled');
    } catch (caught) {
      error = caught;
      approvals?.markExecutionUncertain?.(exec);
      // The observer captured only this exact native producer and owner, never an arbitrary PID.
      let cleanupKnown = false;
      try {
        cleanupKnown = ['completed', 'killed', 'failed'].includes(await background?.stop(exec, jobId, 'unconfirmed task ownership'));
      } catch { /* An unconfirmed stop cannot become a known failed execution. */ }
      if (!cleanupKnown) {
        await observeUncertain();
        throw Object.assign(caught && typeof caught === 'object' ? caught : refused('TOOL_SOURCE_UNAVAILABLE'),
          { personalExecutionUncertain: true });
      }
    }
  }
  const resultState = executionResultState(result);
  const state = exec.signal?.aborted || resultState === 'cancelled' ? 'cancelled' : error || resultState === 'failed' ? 'failed' : 'completed';
  // Cancellation must still finish its receipt; it never closes an already opened application.
  try {
    await bridge.request({ ...payload, action: 'finish_execution', executionId: grant.executionId, state,
      resultHash: executionHash(error ? { code: error.code ?? 'TOOL_FAILED' } : result),
      ...(claimed ? { jobId, jobState } : {}) });
  } catch (caught) {
    approvals?.markExecutionUncertain?.(exec);
    if (jobId) try { await background?.stop(exec, jobId, 'execution receipt unavailable'); } catch { /* No claimed stop is invented. */ }
    await observeUncertain();
    throw Object.assign(caught && typeof caught === 'object' ? caught : refused('TOOL_SOURCE_UNAVAILABLE'),
      { personalExecutionUncertain: true });
  }
  if (claimed) await background.observe(exec, { ...payload, executionId: grant.executionId, jobId });
  if (error) throw error;
  return result;
}

function jobSnapshotOwner(snapshot) {
  return snapshot?.owner ?? snapshot?.ownerSession;
}

function jobCaller(jobs, agent) {
  return typeof jobs?.events?.subscribe === 'function' ? (agent?.id ?? agent?.session?.id) : agent;
}

/** Correlate native job registration while its real pwsh dispatch is still on the stack. */
export function createPersonalBackgroundTracker(ctx, bridge) {
  const dispatch = new AsyncLocalStorage();
  const seenByOwner = new WeakMap();
  const backgroundClaims = new Map();
  const disposeObservers = [];
  const ownedJob = (jobs, exec, jobId) => {
    const snapshot = jobs?.get(jobId, jobCaller(jobs, exec.agent));
    const ownerId = jobSnapshotOwner(snapshot);
    if (!snapshot || snapshot.kind !== 'pwsh' || ownerId !== exec.agent?.session?.id ||
        exec.agent?.id !== ownerId) throw refused('TOOL_SOURCE_UNAVAILABLE');
    return snapshot;
  };
  const stopOwned = async (exec, jobId, reason) => {
    const jobs = ctx.get('jobs');
    const caller = jobCaller(jobs, exec.agent);
    const initial = ownedJob(jobs, exec, jobId);
    if (['running', 'stopping'].includes(initial.status)) {
      jobs.kill(jobId, caller, reason);
      await jobs.wait(jobId, 2_000, caller);
    }
    return ownedJob(jobs, exec, jobId).status;
  };
  ctx.inject(['jobs'], jobsCtx => {
    if (typeof jobsCtx.jobs.events?.subscribe === 'function') {
      disposeObservers.push(jobsCtx.jobs.events.subscribe({ owners: 'all' }, (event) => {
        const snapshot = event?.job;
        const ownerId = jobSnapshotOwner(snapshot);
        if (!snapshot || typeof ownerId !== 'string') return;
        if (event.type === 'registered') {
          const active = dispatch.getStore();
          if (!active || active.exec.agent?.id !== ownerId || active.exec.agent?.session?.id !== ownerId) return;
          if (snapshot.kind === 'pwsh' && typeof snapshot.id === 'string' && SAFE_ID.test(snapshot.id)) {
            active.jobs.push(snapshot.id);
          }
          return;
        }
        if (event.type === 'removed') {
          const active = dispatch.getStore();
          if (!active || active.exec.agent?.id !== ownerId || active.exec.agent?.session?.id !== ownerId) return;
          const idx = active.jobs.indexOf(snapshot.id);
          if (idx >= 0) active.jobs.splice(idx, 1);
          return;
        }
        if (event.type === 'settled') {
          const claim = backgroundClaims.get(`${ownerId}|${snapshot.id}`);
          if (!claim || claim.owner?.id !== ownerId) return;
          void bridge.request({ ...claim.payload, action: 'observe_execution_job', jobState: snapshot.status })
            .then(() => { backgroundClaims.delete(`${ownerId}|${snapshot.id}`); })
            .catch(() => { /* Transient observe error must not crash the jobs event hub. */ });
        }
      }));
      return;
    }
    if (typeof jobsCtx.jobs.onJobsChanged === 'function') {
      disposeObservers.push(jobsCtx.jobs.onJobsChanged(owner => {
        if (owner?.session?.header?.agentPreset !== 'personal-remote') return;
        const snapshots = jobsCtx.jobs.list(jobCaller(jobsCtx.jobs, owner)).filter(snapshot => jobSnapshotOwner(snapshot) === owner.session.id);
        const seen = seenByOwner.get(owner) ?? new Set();
        const added = snapshots.filter(snapshot => !seen.has(snapshot.id));
        seenByOwner.set(owner, new Set(snapshots.map(snapshot => snapshot.id)));
        const active = dispatch.getStore();
        if (active?.exec.agent !== owner) return;
        for (const snapshot of added) {
          if (snapshot.kind === 'pwsh' && typeof snapshot.id === 'string' && SAFE_ID.test(snapshot.id)) active.jobs.push(snapshot.id);
        }
      }));
    }
    if (typeof jobsCtx.jobs.onJobDone === 'function') {
      disposeObservers.push(jobsCtx.jobs.onJobDone(async (snapshot, owner) => {
        const claim = backgroundClaims.get(`${owner?.id}|${snapshot.id}`);
        if (!claim || claim.owner !== owner) return;
        await bridge.request({ ...claim.payload, action: 'observe_execution_job', jobState: snapshot.status });
        backgroundClaims.delete(`${owner.id}|${snapshot.id}`);
      }));
    }
  });
  return {
    async capture(exec, next) {
      const jobs = ctx.get('jobs');
      if (!jobs) {
        if (exec.arguments?.run_in_background === true) throw refused('TOOL_SOURCE_UNAVAILABLE');
        let result, error;
        try { result = await next(); } catch (caught) { error = caught; }
        return { result, error };
      }
      if (typeof jobs.events?.subscribe !== 'function') {
        // Prime the legacy observer with existing jobs so none can inherit a new user's receipt.
        seenByOwner.set(exec.agent, new Set(jobs.list(jobCaller(jobs, exec.agent)).filter(snapshot =>
          jobSnapshotOwner(snapshot) === exec.agent.session.id).map(snapshot => snapshot.id)));
      }
      const active = { exec, jobs: [] };
      let result, error;
      try { result = await dispatch.run(active, next); } catch (caught) { error = caught; }
      if (active.jobs.length > 1) {
        // The pinned pwsh producer starts one job. Unexpected multiplicity cannot lose captured handles.
        const stopped = await Promise.allSettled(active.jobs.map(jobId => stopOwned(exec, jobId, 'ambiguous native job registration')));
        error = refused('TOOL_SOURCE_UNAVAILABLE');
        error.personalExecutionUncertain = stopped.some(item => item.status !== 'fulfilled' ||
          !['completed', 'killed', 'failed'].includes(item.value));
      }
      return { result, error, ...(active.jobs.length === 1 ? { jobId: active.jobs[0] } : {}) };
    },
    async claim(exec, identity, executionId, jobId) {
      const jobs = ctx.get('jobs');
      ownedJob(jobs, exec, jobId);
      const accepted = await ctx.waterfall('weftmate/personal-job', { ...identity, executionId, jobId, owner: exec.agent }, () => Promise.resolve(false));
      if (accepted !== true) throw refused('TOOL_SOURCE_UNAVAILABLE');
      return ownedJob(jobs, exec, jobId).status;
    },
    stop: stopOwned,
    async observe(exec, payload) {
      const key = `${exec.agent.id}|${payload.jobId}`;
      backgroundClaims.set(key, { payload, owner: exec.agent });
      const state = ownedJob(ctx.get('jobs'), exec, payload.jobId).status;
      await bridge.request({ ...payload, action: 'observe_execution_job', jobState: state });
      if (['completed', 'killed', 'failed'].includes(state)) backgroundClaims.delete(key);
    },
    close() {
      for (const dispose of disposeObservers.splice(0)) if (typeof dispose === 'function') dispose();
      backgroundClaims.clear(); dispatch.disable();
    },
  };
}

function safePublicUrl(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 2_048 ||
      /[\x00-\x1f\x7f]/.test(value)) return null;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password &&
    parsed.hostname ? value : null;
}

function proofRequest(frame) {
  return frame && typeof frame === 'object' && !Array.isArray(frame) &&
    Object.keys(frame).sort().join(',') === ['beforeCallId', 'id', 'protocol', 'readCallId',
      'sessionId', 'snapshotId', 'sourceReceiptId', 'turn',
      ...(frame.readTool === undefined ? [] : ['readTool']),
      ...(frame.beforeTool === undefined ? [] : ['beforeTool'])].sort().join(',') &&
    (frame.readTool === undefined || READ_TOOLS.has(frame.readTool)) &&
    (frame.beforeTool === undefined || ['personal_save_document',
      LEGACY_BROWSER_FOLLOW_TOOL, LEGACY_BROWSER_SEGMENT_TOOL].includes(frame.beforeTool)) &&
    frame.protocol === PERSONAL_PROJECT_PROOF_PROTOCOL && typeof frame.id === 'string' &&
    /^proof-[0-9a-f-]{36}$/.test(frame.id) &&
    typeof frame.sessionId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(frame.sessionId) &&
    Number.isSafeInteger(frame.turn) && frame.turn > 0 &&
    [frame.readCallId, frame.beforeCallId, frame.sourceReceiptId].every((id) =>
      typeof id === 'string' && SAFE_ID.test(id)) && frame.readCallId !== frame.beforeCallId &&
    typeof frame.snapshotId === 'string' && SNAPSHOT_ID.test(frame.snapshotId);
}

/** Inspect only durable native events, never unflushed live session.events. */
export function verifyStoredProjectRead(content, request) {
  if (!proofRequest({ ...request, protocol: PERSONAL_PROJECT_PROOF_PROTOCOL,
    id: 'proof-00000000-0000-4000-8000-000000000000' }) ||
      !(typeof content === 'string' || Array.isArray(content))) return false;
  let open = null;
  let userCount = 0;
  let readCall = 0;
  let readResult = 0;
  let saveCall = 0;
  let previousSeq = -1;
  const readTool = request.readTool ?? LEGACY_PROJECT_READ_TOOL;
  const beforeTool = request.beforeTool ?? LEGACY_DOCUMENT_TOOL;
  for (const line of Array.isArray(content) ? content : content.split('\n')) {
    if (typeof line === 'string' && !line.trim()) continue;
    let event;
    try { event = typeof line === 'string' ? JSON.parse(line) : line.event ?? line; } catch { return false; }
    if (event.type === 'session' || ['text-chunks', 'reasoning-chunks',
      'tool-call-chunks'].includes(event.type)) continue;
    if (!Number.isSafeInteger(event.seq) || event.seq <= previousSeq) return false;
    previousSeq = event.seq;
    if (event.type === 'turn/start') {
      if (event.data?.turn === request.turn) {
        if (open !== null || saveCall) return false;
        open = request.turn;
      }
      continue;
    }
    if (open !== request.turn) continue;
    if (event.type === 'turn/end' && event.data?.turn === request.turn) return false;
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
      userCount++;
      if (event.data.source.rpcId !== request.sourceReceiptId || userCount !== 1) return false;
    }
    if (event.type === 'tool/call' && event.data?.turn === request.turn) {
      if (event.data.callId === request.readCallId) {
        if (event.data.name !== readTool || ++readCall !== 1 || saveCall) return false;
      }
      if (event.data.callId === request.beforeCallId) {
        if (event.data.name !== beforeTool || ++saveCall !== 1 ||
            readResult !== 1 || userCount !== 1) return false;
        return true;
      }
    }
    if (event.type === 'tool/result' && event.data?.turn === request.turn &&
        event.data?.message?.source?.callId === request.readCallId) {
      if (!readCall || saveCall || ++readResult !== 1 || event.data.error !== undefined ||
          event.data.message.source.kind !== 'tool') return false;
      const block = event.data.message.content?.[0];
      if (block?.type !== 'tool-result' || block.toolCallId !== request.readCallId ||
          block.isError === true || !Array.isArray(block.content) || block.content.length !== 1 ||
          block.content[0]?.type !== 'text' || typeof block.content[0].text !== 'string' ||
          block.content[0].text.length > 80_000) return false;
      let value;
      try { value = JSON.parse(block.content[0].text); } catch { return false; }
      if (value?.snapshotId !== request.snapshotId || typeof value?.text !== 'string') return false;
      if (readTool === LEGACY_PROJECT_READ_TOOL) {
        if (typeof value.fileSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.fileSha256)) return false;
      } else if (typeof value.contentSha256 !== 'string' ||
          !/^[a-f0-9]{64}$/.test(value.contentSha256) ||
          typeof value.url !== 'string' || safePublicUrl(value.url) === null) return false;
    }
  }
  return false;
}

function installProofBridge(ctx) {
  const onMessage = (frame) => {
    if (!proofRequest(frame)) return;
    const respond = (verified) => {
      if (typeof process.send === 'function' && process.connected) {
        try { process.send({ protocol: PERSONAL_PROJECT_PROOF_PROTOCOL, id: frame.id, verified }); }
        catch { /* Parent treats disconnect as unverified. */ }
      }
    };
    void (async () => {
      const persistence = ctx.get?.('sessionPersistence');
      if (typeof persistence?.open !== 'function' && (typeof persistence?.readFrom !== 'function' || typeof persistence?.inspect !== 'function')) return false;
      const deadline = Date.now() + 2_200;
      do {
        const artifact = await durableSourceRange(persistence, frame.sessionId, { turn: frame.turn });
        if (artifact?.meta?.id === frame.sessionId &&
            artifact.meta.agentPreset === 'personal-remote' &&
            verifyStoredProjectRead(artifact.events, frame)) return true;
        await new Promise((resolve) => setTimeout(resolve, 60));
      } while (Date.now() < deadline);
      return false;
    })().then(respond, () => respond(false));
  };
  process.on('message', onMessage);
  return () => process.off('message', onMessage);
}

export class PersonalDesktopBridge {
  constructor(transport = process) {
    this.transport = transport;
    this.pending = new Map();
    this.closed = false;
    this.onMessage = (frame) => {
      if (frame?.protocol !== PERSONAL_DESKTOP_PROTOCOL || typeof frame.id !== 'string') return;
      const entry = this.pending.get(frame.id);
      if (!entry) return;
      this.pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.ok === true && frame.command && typeof frame.command === 'object') entry.resolve(frame.command);
      else entry.reject(refused(SAFE_TOOL_ERRORS.has(frame.error)
        ? frame.error : 'PERSONAL_TOOL_UNAVAILABLE'));
    };
    this.onDisconnect = () => this.close();
    this.transport.on('message', this.onMessage);
    this.transport.once('disconnect', this.onDisconnect);
  }

  request(payload, signal) {
    if (this.closed || typeof this.transport.send !== 'function' || this.transport.connected !== true) {
      return Promise.reject(refused('PERSONAL_TOOL_UNAVAILABLE'));
    }
    if (signal?.aborted) return Promise.reject(refused('PERSONAL_TOOL_CANCELLED'));
    const id = `personal-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const finish = (error) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        signal?.removeEventListener?.('abort', entry.abort);
        reject(error);
      };
      const timeout = payload.action === 'phone_bridge' ? 320_000
        : payload.action === 'desktop_bridge' ? 195_000
        : payload.action === 'browse' ? 30_000
        : ['connector_call', 'register_file', 'list_project', 'read_project', 'open_page', 'follow_link', 'read_segment'].includes(payload.action) ||
          payload.action === 'write_document' && payload.sourceSnapshotIds?.length > 0 ? 20_000 : 12_000;
      const timer = setTimeout(() => finish(refused('PERSONAL_TOOL_TIMEOUT')), timeout);
      const abort = () => finish(refused('PERSONAL_TOOL_CANCELLED'));
      this.pending.set(id, { resolve: (value) => { signal?.removeEventListener?.('abort', abort); resolve(value); },
        reject: (error) => { signal?.removeEventListener?.('abort', abort); reject(error); }, timer, abort });
      signal?.addEventListener?.('abort', abort, { once: true });
      try {
        this.transport.send({ protocol: PERSONAL_DESKTOP_PROTOCOL, id, ...payload }, (error) => {
          if (error) finish(refused('PERSONAL_TOOL_UNAVAILABLE'));
        });
      } catch { finish(refused('PERSONAL_TOOL_UNAVAILABLE')); }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.transport.off('message', this.onMessage);
    this.transport.off('disconnect', this.onDisconnect);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(refused('PERSONAL_TOOL_UNAVAILABLE'));
    }
    this.pending.clear();
  }
}

export function registerPersonalBrowserTool(ctx, bridge) {
  return ctx.tools.register(defineTool({
    name: 'browser',
    description: 'Control WeftMate\'s built-in persistent desktop browser shown directly to the user. Supports opening pages, inspecting live interactive elements (snapshot), clicking, typing into inputs or rich-text editors, pressing keys, scrolling, waiting, uploading local files, taking screenshots, reading captured segments, and following links. Login cookies persist across conversations—when needsLogin is true, ask the user to sign in or scan QR in the visible browser panel and continue.',
    parameters: {
      action: { type: 'string', required: true, enum: ['open', 'snapshot', 'click', 'type', 'press', 'scroll', 'wait', 'upload', 'screenshot', 'read', 'follow'] },
      url: { type: 'string', description: 'URL to open (required for open; optional fallback for interactive actions if no page is open).' },
      ref: { type: 'string', description: 'Element ref from snapshot/open elements list (e.g. "e1", "e12") for click, type, scroll, or upload.' },
      selector: { type: 'string', description: 'Optional CSS selector for click, type, scroll, wait, or upload.' },
      text: { type: 'string', description: 'Visible label/button/placeholder text to target for click/type/scroll, or text to wait for.' },
      index: { type: 'integer', description: 'Zero-based match index when multiple elements match selector/text.' },
      value: { type: 'string', description: 'Text to enter for action="type" (works on inputs, textareas, and contenteditable rich-text editors).' },
      clear: { type: 'boolean', description: 'For action="type": clear existing content before typing (default true).' },
      pressEnter: { type: 'boolean', description: 'For action="type": press Enter after typing (default false).' },
      key: { type: 'string', description: 'Key to press for action="press" (e.g. "Enter", "Escape", "Tab", "Backspace", "ArrowDown", "Control+A").' },
      direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'], description: 'Scroll direction for action="scroll" (default "down").' },
      amount: { type: 'integer', description: 'Scroll distance in pixels for action="scroll" (default 600).' },
      ms: { type: 'integer', description: 'Wait duration or max timeout in milliseconds for action="wait" (100-10000).' },
      filePaths: { type: 'array', items: { type: 'string' }, description: 'Absolute local file paths (1-10) to attach to a file input for action="upload".' },
      snapshotId: { type: 'string', description: 'Capture ID returned by browser open/follow for read/follow.' },
      segmentIndex: { type: 'integer', description: 'Zero-based segment to read for action="read".' },
      query: { type: 'string', description: 'For read: space-separated terms selecting relevant verbatim paragraphs across the frozen capture.' },
      linkId: { type: 'string', description: 'Link ID from the capture to follow for action="follow".' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: (args, exec) => bridge.request({ ...args, ...personalExecutionIdentity(exec),
      browserAction: args.action, action: 'browse' }, exec.signal),
    presentCall: (args) => {
      const titles = {
        open: '打开网页', snapshot: '查看网页结构', click: '点击网页元素',
        type: '填写网页内容', press: '网页按键操作', scroll: '滚动网页',
        wait: '等待网页就绪', upload: '上传文件到网页', screenshot: '截取网页画面',
        read: '读取网页内容', follow: '打开网页链接',
      };
      return { card: 'generic', title: titles[args?.action] || '操作浏览器', kind: 'execute' };
    },
  }));
}

export function registerPersonalPhoneTool(ctx, bridge) {
  return ctx.tools.register(defineTool({
    name: 'phone',
    description: 'Control and query the user\'s connected Android phone directly via M-Weft\'s built-in Phone Bridge (no USB, no ADB, works over Wi-Fi and 5G). Use whenever the user asks to operate their phone (open a phone app, tap/swipe/type on phone screen, view phone notifications/OTP, check phone location or health data). Sensitive actions (payment, transfer, delete, sending messages) automatically trigger a live confirmation card on the phone\'s top floating capsule with Kill Switch.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: [
          'status',
          'run',
          'list_apps',
          'launch_app',
          'observe_screen',
          'tap',
          'long_press',
          'swipe',
          'type_text',
          'press_key',
          'wait',
          'wait_for_change',
          'get_location',
          'read_notifications',
          'get_verification_code',
          'get_health_summary',
        ],
        description: 'Phone action to execute. Use "launch_app" with appName (e.g. "网易云音乐", "微信") or packageName to open an app; "observe_screen" before tapping/typing; "status" to check connected phone.',
      },
      goal: { type: 'string', description: 'For action="run": complete multi-step phone goal delegated directly to the phone\'s embedded fast streaming GUI engine (e.g. "打开美团点一杯蜜雪冰城柠檬茶，3分糖正常冰用优惠券").' },
      appName: { type: 'string', description: 'For launch_app or list_apps: human-readable app name or search query (e.g. "网易云音乐", "微信", "支付宝").' },
      packageName: { type: 'string', description: 'For launch_app: optional exact Android package name (e.g. "com.netease.cloudmusic").' },
      query: { type: 'string', description: 'For list_apps or read_notifications: optional keyword filter.' },
      ref: { type: 'integer', description: 'For tap or long_press: preferred element ref number returned by observe_screen (1, 2, 3...).' },
      x: { type: 'integer', description: 'For tap or long_press: screen X pixel coordinate (fallback if ref is not used).' },
      y: { type: 'integer', description: 'For tap or long_press: screen Y pixel coordinate (fallback if ref is not used).' },
      label: { type: 'string', description: 'Short human-readable description of the UI element or step (shown on the phone\'s floating status capsule and checked by SensitiveActionGuard).' },
      autoComms: { type: 'boolean', description: 'Set true ONLY when the user explicitly instructed you to auto-reply or chat in WeChat/Soul/QQ so outgoing messages run smoothly without nagging (payments/transfers/deletes always remain strictly protected).' },
      x1: { type: 'integer', description: 'For swipe: start X coordinate.' },
      y1: { type: 'integer', description: 'For swipe: start Y coordinate.' },
      x2: { type: 'integer', description: 'For swipe: end X coordinate.' },
      y2: { type: 'integer', description: 'For swipe: end Y coordinate.' },
      durationMs: { type: 'integer', description: 'For swipe or long_press: duration in milliseconds.' },
      text: { type: 'string', description: 'For type_text: text to input into the focused field on the phone.' },
      submit: { type: 'boolean', description: 'For type_text: press Enter/Search after typing (default false).' },
      key: { type: 'string', enum: ['back', 'home', 'recents', 'enter', 'notifications'], description: 'For press_key: system key to press.' },
      ms: { type: 'integer', description: 'For wait: milliseconds to pause (200-300000).' },
      timeoutMs: { type: 'integer', description: 'For wait_for_change: max milliseconds to wait for new chat messages, notifications, or UI change (1000-300000, default 10000; use 120000-300000 for overnight monitoring).' },
      includeScreenshot: { type: 'boolean', description: 'For observe_screen or wait_for_change: capture Set-of-Mark annotated screenshot and return imagePath so you can visually inspect it with read_image (recommended for Soul or icon-heavy screens).' },
      category: { type: 'string', enum: ['all', 'otp', 'delivery', 'message'], description: 'For read_notifications: optional category filter.' },
      limit: { type: 'integer', description: 'For list_apps or read_notifications: max items to return.' },
      days: { type: 'integer', description: 'For get_health_summary: number of days (1-30, default 7).' },
      deviceId: { type: 'string', description: 'Optional target phone deviceId when multiple phones are connected.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: (args, exec) => {
      let identity;
      try { identity = personalExecutionIdentity(exec); }
      catch { identity = { sessionId: exec.agent.session.id, callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId }; }
      const { action: phoneAction, deviceId, ...phoneArgs } = args ?? {};
      return bridge.request({
        ...identity,
        action: 'phone_bridge',
        phoneAction,
        phoneArgs,
        ...(typeof deviceId === 'string' && deviceId.trim() ? { deviceId: deviceId.trim() } : {}),
      }, exec.signal);
    },
    presentCall: (args) => {
      const titles = {
        status: '检查手机连接状态',
        run: args?.goal ? `操控手机 · ${String(args.goal).slice(0, 24)}` : '操控手机任务',
        list_apps: '查看手机应用列表',
        launch_app: args?.appName ? `打开手机应用 · ${args.appName}` : '打开手机应用',
        observe_screen: '查看手机当前屏幕',
        tap: args?.label ? `点击手机 · ${args.label}` : '点击手机屏幕',
        long_press: '长按手机屏幕',
        swipe: '滑动手机屏幕',
        type_text: '在手机输入文字',
        press_key: '手机系统按键',
        wait: '等待手机响应',
        wait_for_change: '等待新消息或页面变化',
        get_location: '获取手机位置',
        read_notifications: '查看手机通知',
        get_verification_code: '读取手机验证码',
        get_health_summary: '读取手机健康数据',
      };
      return { card: 'generic', title: titles[args?.action] || '操作手机', kind: 'execute' };
    },
  }));
}

export function registerPersonalDesktopGuiTool(ctx, bridge) {
  return ctx.tools.register(defineTool({
    name: 'desktop',
    description: 'Control Windows desktop applications natively via M-Weft\'s high-speed Desktop GUI Engine (native UIA ~30ms -> zero-VRAM CPU OCR -> foreground-window-cropped vision, streaming multi-step actions, with kernel-level physical mouse/keyboard human-interrupt guard). ALWAYS prefer this tool over PowerShell screenshot scripts or protocol guessing whenever the user asks to operate any local desktop application (NetEase Cloud Music, WeChat, Notepad, Calculator, app settings, file pickers, etc.).',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['status', 'observe', 'act', 'run', 'stop'],
        description: 'Desktop GUI action: "run" delegates a focused multi-step GUI goal to the fast local streaming engine (preferred for opening apps, searching, clicking, typing, playing music, selecting files); "observe" inspects current foreground window UIA/OCR elements (optional withImage=true); "act" executes explicit single-line DSL actions; "status" checks connection; "stop" aborts active GUI execution.',
      },
      goal: {
        type: 'string',
        description: 'For action="run": clear, concrete desktop GUI goal (include exact text, song/contact names, or absolute local file paths prepared beforehand).',
      },
      actions: {
        type: 'array',
        items: { type: 'string' },
        description: 'For action="act": ordered single-line DSL instructions (click_id <id>, dblclick_id <id>, rclick_id <id>, type_id <id> "<text>", type "<text>", tap <x> <y>, dbltap <x> <y>, scroll <up|down> <steps>, key <NAME>, hotkey "<MOD+KEY>", open_app "<app_or_url>", wait <ms>).',
      },
      withImage: {
        type: 'boolean',
        description: 'For action="observe": also capture a foreground-window-cropped screenshot with coordinate grid and numbered tags, returning imagePath for read_image.',
      },
      humanize: {
        type: 'boolean',
        description: 'Optional Bezier cursor movement and natural slight offset toggle (default false for maximum speed).',
      },
      profile: {
        type: 'string',
        enum: ['direct_current', 'qwen4', 'uncensored'],
        description: 'Optional local streaming model profile override for action="run".',
      },
      maxSteps: {
        type: 'integer',
        description: 'Optional maximum GUI step budget for action="run" (1-60).',
      },
      timeoutSec: {
        type: 'number',
        description: 'Optional wall-clock timeout in seconds for action="run" (5-180, default 45).',
      },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: (args, exec) => {
      let identity;
      try { identity = personalExecutionIdentity(exec); }
      catch { identity = { sessionId: exec.agent.session.id, turn: 1, callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId, messageHash: '0'.repeat(64) }; }
      const { action: desktopAction, ...desktopArgs } = args ?? {};
      const onAbort = () => {
        if (desktopAction === 'run' || desktopAction === 'act') {
          void bridge.request({
            ...identity,
            action: 'desktop_bridge',
            desktopAction: 'stop',
            desktopArgs: {},
          }).catch(() => {});
        }
      };
      exec.signal?.addEventListener?.('abort', onAbort, { once: true });
      const rawTimeout = Number(desktopArgs.timeoutSec);
      const timeoutMs = desktopAction === 'run' && Number.isFinite(rawTimeout)
        ? Math.min(185_000, Math.max(15_000, (rawTimeout + 15) * 1000))
        : undefined;
      const allowAll = desktopAllowAllByCall.get(exec.callId) === true;
      desktopAllowAllByCall.delete(exec.callId);
      return bridge.request({
        ...identity,
        action: 'desktop_bridge',
        desktopAction,
        desktopArgs,
        ...(allowAll ? { allowAll: true } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
      }, exec.signal).finally(() => {
        desktopAllowAllByCall.delete(exec.callId);
        exec.signal?.removeEventListener?.('abort', onAbort);
      });
    },
    presentCall: (args) => {
      const shortGoal = typeof args?.goal === 'string' && args.goal.trim()
        ? args.goal.trim().slice(0, 28)
        : '';
      const titles = {
        status: '检查桌面操控状态',
        observe: '查看电脑当前窗口',
        act: '执行桌面界面操作',
        run: shortGoal ? `操控电脑桌面 · ${shortGoal}` : '操控电脑桌面',
        stop: '停止桌面操控',
      };
      return {
        card: 'generic',
        title: titles[args?.action] || '操控电脑桌面',
        kind: ['status', 'observe'].includes(args?.action) ? 'read' : 'execute',
      };
    },
  }));
}

export function registerPersonalReadConversationTool(ctx, bridge) {
  return ctx.tools.register(defineTool({
    name: 'read_conversation',
    description: 'Read another M-Weft conversation in the same user account by its conversation ID (sessionId, e.g. "session-1be68f6d-...") as clean Markdown, or search/list conversations in this account by keyword when sessionId is omitted. Use this whenever the user shares a conversation ID or asks to reference, inspect, continue, or summarize another conversation.',
    parameters: {
      sessionId: {
        type: 'string',
        description: 'Target conversation ID to read (exact session-... ID or unique prefix). Omit to search/list conversations in this account.',
      },
      query: {
        type: 'string',
        description: 'Optional keyword to filter conversation titles, project names, or IDs when listing conversations.',
      },
      includeSteps: {
        type: 'boolean',
        description: 'Include tool step summaries alongside replies (default false).',
      },
      includeThinking: {
        type: 'boolean',
        description: 'Include brief model thinking summaries (default false).',
      },
      offset: {
        type: 'integer',
        description: '0-based message index for reading earlier/paginated slices of a long conversation.',
      },
      limit: {
        type: 'integer',
        description: 'Maximum number of messages to return (1-200, default 60).',
      },
      tail: {
        type: 'boolean',
        description: 'Return the newest messages when the conversation exceeds limit/maxChars (default true when offset is omitted).',
      },
      maxChars: {
        type: 'integer',
        description: 'Maximum Markdown characters to return (1000-60000, default 24000).',
      },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: typeof value?.markdown === 'string' ? value.markdown : JSON.stringify(value) }] },
    execute: (args, exec) => {
      let identity;
      try { identity = personalExecutionIdentity(exec); }
      catch { identity = { sessionId: exec.agent.session.id, turn: 1, callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId, messageHash: '0'.repeat(64) }; }
      const raw = args && typeof args === 'object' ? args : {};
      return bridge.request({
        ...identity,
        action: 'read_conversation',
        ...(typeof raw.sessionId === 'string' && raw.sessionId.trim() ? { targetSessionId: raw.sessionId.trim() } : {}),
        ...(typeof raw.query === 'string' && raw.query.trim() ? { query: raw.query.trim() } : {}),
        ...(typeof raw.includeSteps === 'boolean' ? { includeSteps: raw.includeSteps } : {}),
        ...(typeof raw.includeThinking === 'boolean' ? { includeThinking: raw.includeThinking } : {}),
        ...(Number.isSafeInteger(raw.offset) ? { offset: raw.offset } : {}),
        ...(Number.isSafeInteger(raw.limit) ? { limit: raw.limit } : {}),
        ...(typeof raw.tail === 'boolean' ? { tail: raw.tail } : {}),
        ...(Number.isSafeInteger(raw.maxChars) ? { maxChars: raw.maxChars } : {}),
      }, exec.signal);
    },
    presentCall: (args) => {
      const sid = typeof args?.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : '';
      const q = typeof args?.query === 'string' && args.query.trim() ? args.query.trim() : '';
      const title = sid ? `读取历史对话 · ${sid.slice(0, 20)}` : q ? `搜索历史对话 · ${q.slice(0, 20)}` : '查看历史对话列表';
      return { card: 'generic', title, kind: 'read' };
    },
  }));
}

/** Replace the pinned initial file boundary, independently of native approval policy. */
export function initializePersonalFilePolicy(agent, sandboxPolicy) {
  if (agent?.session?.header?.agentPreset !== 'personal-remote') return;
  const session = agent.session;
  const events = sessionEvents(session) ?? [];
  const mode = sandboxPolicy?.overrideOf(session);
  const initial = events.findIndex(event => event.type === 'sandbox/mode');
  const firstTurn = events.findIndex(event => event.type === 'turn/start');
  // DSH pins workspace-write during session creation, before the personal preset runs.
  // Upgrade that initial default, retaining later native permission switches.
  if (mode === undefined || mode === 'workspace-write' && initial >= 0 &&
      (firstTurn < 0 || initial < firstTurn) &&
      events.filter(event => event.type === 'sandbox/mode').length === 1)
    setSandboxMode(session, 'danger-full-access');
}

/** Unknown calls cannot execute, so they must fail before asking for consent. */
export function personalToolAvailability(tools, exec) {
  if (tools.get(exec.name, exec.agent, exec.toolSet)) return null;
  if (exec.name === 'run_code' && typeof tools.selectExecutor === 'function') {
    try {
      const desc = tools.selectExecutor(exec.agent)?.describe?.([]);
      if (desc?.knownNames?.includes('run_code') || desc?.schemas?.some(item => item.name === 'run_code')) return null;
    } catch { /* fall through to unknown tool denial */ }
  }
  return { kind: 'deny',
    reason: `Unknown tool "${exec.name}". Use a tool name from the available tool definitions.` };
}

export { isUnrestrictedAllowAll };

export async function requestPersonalWorkMode(ctx, exec, { policy, proposeWork, delegated, connector }) {
  if (policy?.workSwitchMode === 'seamless') return { policy };
  if (policy?.conversationMode === 'work' && isUnrestrictedAllowAll(policy)) return { policy };
  if (!(policy.conversationMode === 'chat' || policy.conversationMode === 'work' && !policy.project) || !toolNeedsComputer(exec.name, exec.arguments, connector)) return { policy };
  await proposeWork(delegated ?? exec);
  return { policy, decision: { kind: 'deny', reason: WORK_SWITCH_REASON } };
}

export function apply(ctx) {
  const bridge = new PersonalDesktopBridge();
  ctx.inject(['subprocess'], subprocessCtx => {
    subprocessCtx.effect(() => installCommandEncoding(subprocessCtx.subprocess), 'personal Windows command encoding');
  });
  const disposeProjectSandbox = installProjectSandbox(ctx.get('sandboxPolicy'));
  const disposeProjectWorkingDir = installProjectWorkingDirectory(ctx.get('workingDirectory'));
  ctx.plugin(PlanModeController, { section: PLAN_MODE_SECTION });
  const policyCache = new Map();
  const POLICY_CACHE_TTL_MS = 30_000;
  const policyFor = (agent, { fresh = false } = {}) => {
    const sessionId = agent.session.id;
    const now = Date.now();
    const cached = !fresh ? policyCache.get(sessionId) : null;
    if (cached && now < cached.expiresAt) return cached.promise;
    const promise = bridge.request({ action: 'approval_policy', sessionId,
      turn: 0, callId: 'approval-policy', messageHash: '0'.repeat(64) });
    const entry = { promise, expiresAt: now + POLICY_CACHE_TTL_MS };
    policyCache.set(sessionId, entry);
    promise.catch(() => { if (policyCache.get(sessionId) === entry) policyCache.delete(sessionId); });
    return promise;
  };
  ctx[Symbol.for('weftmate.policyFor')] = policyFor;
  const contextCache = new WeakMap();
  const invalidatePolicy = sessionId => { if (sessionId) policyCache.delete(sessionId); };
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'plan/mode' || event?.type === 'turn/end' || event?.type === 'approval/decided' ||
        (event?.type === 'tool/result' && event?.data?.name === 'exit_plan_mode')) {
      invalidatePolicy(session?.id);
    }
  });
  installConversationReasoning(ctx, policyFor);
  installPersonalization(ctx, policyFor);
  const selectedModes = new WeakMap();
  const proposedWork = new WeakMap(), workRequests = new WeakMap();
  const webExecution = new AsyncLocalStorage();
  const delegatedExecutions = new WeakMap();
  const fileProvenance = createNativeFileProvenance(personalExecutionIdentity);
  const currentWebExecution = () => webExecution.getStore();
  const webIdentity = exec => personalExecutionIdentity(delegatedExecutions.get(exec.agent) ?? exec);
  const disposeSearch = ctx.web.registerSearchProvider(personalWebSearchProvider(bridge, currentWebExecution, webIdentity));
  const disposeFetch = ctx.web.registerFetchProvider(personalWebFetchProvider(bridge, currentWebExecution,
    webIdentity, exec => policyFor(delegatedExecutions.get(exec.agent)?.agent ?? exec.agent)));
  if (!ctx.web.searchProviderEnv) ctx.web.searchProviderEnv = 'weftmate-public-search';
  if (!ctx.web.fetchProviderEnv) ctx.web.fetchProviderEnv = 'weftmate-public-page';
  const initializeFilePolicy = agent => initializePersonalFilePolicy(agent, ctx.get('sandboxPolicy'));
  // Presets can be selected after agent/created, before the first native step.
  ctx.on('agent/pre-step', async (step, next) => {
    initializeFilePolicy(step.agent);
    if (step.agent?.session?.header?.agentPreset !== 'personal-remote') return next();
    if (step.agent.session.header.origin === 'subagent') {
      const decision = await next(), notice = projectContextNotice(step.agent.session);
      if (decision.kind !== 'enter' || !notice) return decision;
      const filtered = decision.messages.filter(message => message.source?.plugin !== 'weftmate-project' && message.source?.kind !== 'weftmate-project');
      const visible = typeof step.agent.session?.deriveMessages === 'function'
        ? step.agent.session.deriveMessages()
        : sessionEvents(step.agent.session).filter(event => event?.type === 'user/message').map(event => event.data);
      const lastProject = visible.findLast(message => message?.source?.plugin === 'weftmate-project' || message?.source?.kind === 'weftmate-project');
      const lastProjectText = lastProject?.content?.filter(part => part?.type === 'text').map(part => part.text).join('\n') ?? null;
      if (lastProjectText === notice) return { ...decision, messages: filtered };
      const { createUserMessage } = await import('@deepseek-ai/dsh-llm/message');
      return { ...decision, messages: [...filtered,
        createUserMessage({ content: [{ type: 'text', text: notice }], source: { kind: 'weftmate-project' } })] };
    }
    const newUserMessage = step.messages?.some(message => message.source?.kind === 'user');
    const pureScheduleWake = !newUserMessage && step.messages?.some(message => message.source?.plugin === 'schedule' || message.source?.kind === 'schedule');
    if (pureScheduleWake) return next();
    const policy = await policyFor(step.agent, { fresh: newUserMessage });
    const projectNotice = await selectProjectContext(step.agent, policy);
    const prior = selectedModes.get(step.agent);
    if (policy.mode !== prior || policy.mode === 'plan' && newUserMessage) {
      // Native plan state survives resume. A later user switch explicitly rearms it.
      if (newUserMessage || prior !== undefined || !sessionEvents(step.agent.session).some(event => event.type === 'plan/mode'))
        ctx.get('planMode')?.set(step.agent, policy.mode === 'plan');
      selectedModes.set(step.agent, policy.mode);
    }
    const decision = await next();
    if (decision.kind !== 'enter') return decision;
    const ownSources = ['weftmate-approval-mode', 'weftmate-project', 'weftmate-work-mode', 'weftmate-session-context'];
    const effectiveMode = policy.mode === 'plan' && !foldPlanMode(sessionEvents(step.agent.session)) ? 'auto' : policy.mode;
    // In unrestricted work allow-all mode (matching official DSH "完全权限"), skip
    // approval boilerplate so the prompt stays clean and native.
    const parts = policy.conversationMode !== 'chat' && isUnrestrictedAllowAll(policy)
      ? [projectNotice || ''].filter(Boolean)
      : [
          policy.conversationMode ? chatModePrompt(policy.conversationMode, policy.workSwitchMode) : '',
          isUnrestrictedAllowAll(policy) ? '' : approvalPrompt(effectiveMode),
          projectNotice || '',
        ].filter(Boolean);
    const contextText = parts.join('\n\n');
    const filtered = decision.messages.filter(message => !ownSources.includes(message.source?.plugin) && !ownSources.includes(message.source?.kind));
    // DSH appends every message returned by agent/pre-step into session.events.
    // If an identical session-context message is already the latest committed
    // context visible in this session, skip re-emitting it so tool steps do not
    // accumulate duplicates or shift the prompt prefix and bust KV prompt cache.
    const visibleMessages = typeof step.agent.session?.deriveMessages === 'function'
      ? step.agent.session.deriveMessages()
      : sessionEvents(step.agent.session).filter(event => event?.type === 'user/message').map(event => event.data);
    const lastCommittedContext = visibleMessages.findLast(
      message => message?.source?.kind === 'weftmate-session-context' || message?.source?.plugin === 'weftmate-session-context'
    );
    const lastCommittedText = lastCommittedContext?.content
      ?.filter(part => part?.type === 'text')
      .map(part => part.text)
      .join('\n') ?? null;
    if (!contextText || lastCommittedText === contextText) {
      return { ...decision, messages: filtered };
    }
    const { createUserMessage } = await import('@deepseek-ai/dsh-llm/message');
    const contextMessage = createUserMessage({
      content: [{ type: 'text', text: contextText }],
      source: { kind: 'weftmate-session-context' },
    });
    contextCache.set(step.agent, { text: contextText, message: contextMessage });
    const userIndex = filtered.findLastIndex(message => message?.source?.kind === 'user');
    const messages = userIndex < 0
      ? [...filtered, contextMessage]
      : [...filtered.slice(0, userIndex), contextMessage, ...filtered.slice(userIndex)];
    return { ...decision, messages };
  }, { prepend: true });
  // A work proposal is a completed chat reply. Never publish or execute the
  // computer call in chat, and never wait for a tool approval to end this turn.
  const proposeWork = async exec => {
    const session = exec.agent.session;
    const events = sessionEvents(session);
    const start = events.findLastIndex(event => event.type === 'turn/start');
    const turn = events[start]?.data.turn;
    if (proposedWork.get(exec.agent)?.turn === turn) return proposedWork.get(exec.agent).promise;
    const users = events.slice(start + 1).filter(event => event.type === 'user/message' && event.data.source?.kind === 'user');
    if (users.length < 1) throw refused('TOOL_SOURCE_UNAVAILABLE');
    const user = users.at(-1).data;
    const promise = bridge.request({ action: 'register_approval', sessionId: session.id, turn,
      callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId, toolName: exec.name,
      receiptId: user.source.rpcId, messageHash: createHash('sha256').update(user.content.filter(part => part.type === 'text').map(part => part.text).join('')).digest('hex'),
      argumentsHash: executionHash(exec.arguments), approvalId: randomUUID(), reason: WORK_SWITCH_REASON }, exec.signal);
    const pending = { turn, promise };
    proposedWork.set(exec.agent, pending);
    try { await promise; }
    catch (error) { if (proposedWork.get(exec.agent) === pending) proposedWork.delete(exec.agent); throw error; }
  };
  ctx.on('agent/request', async (payload, next) => {
    const config = await next();
    if (payload.agent.session.header.agentPreset === 'personal-remote' && payload.agent.session.header.origin !== 'subagent') workRequests.set(payload.signal, payload.agent);
    return config;
  }, { global: true });
  ctx.on('llm/stream', (options, next) => {
    const agent = options.signal && workRequests.get(options.signal);
    if (!agent || options.sessionId !== agent.id || options.purpose !== undefined) return next();
    return (async function* () {
      const { isAgentLoopRequest } = await import('@deepseek-ai/dsh-llm');
      if (!isAgentLoopRequest(options)) { yield* next(); return; }
      const turn = sessionEvents(agent.session).findLast(event => event.type === 'turn/start')?.data.turn;
      const policy = await policyFor(agent);
      if (policy.workSwitchMode === 'seamless' || (policy.conversationMode !== 'chat' && (policy.conversationMode !== 'work' || policy.project || isUnrestrictedAllowAll(policy)))) { yield* next(); return; }
      let proposed = proposedWork.get(agent)?.turn === turn, held = null;
      if (proposed) await proposedWork.get(agent).promise;
      if (!proposed) {
        for await (const chunk of next()) {
          if (held || chunk.type === 'block-start' && chunk.blockType === 'tool-call') (held ??= []).push(chunk);
          else yield chunk;
        }
        if (!held) return;
        const finish = held.findLast(chunk => chunk.type === 'finish')?.reason.kind;
        const call = held.find(chunk => {
          if (chunk.type !== 'block-end' || chunk.block.type !== 'tool-call' || !ctx.tools.get(chunk.block.name, agent)) return false;
          try { return toolNeedsComputer(chunk.block.name, JSON.parse(chunk.block.arguments), connectorToolFor(agent, chunk.block.name)); }
          catch { return false; } // Native argument validation owns malformed calls.
        })?.block;
        if (!call || !['tool-calls','completed','stop'].includes(finish)) { yield* held; return; }
        await proposeWork({ agent, name: call.name, arguments: call.arguments, callId: call.id, signal: options.signal });
        proposed = true;
      }
      options.signal.throwIfAborted();
      const message = WORK_SWITCH_REASON.replace('[weftmate:work-switch] ', '');
      const index = held?.find(chunk => chunk.type === 'block-start')?.index ?? 0;
      yield { type: 'block-start', index, blockType: 'text' };
      yield { type: 'text-delta', index, text: message };
      yield { type: 'block-end', index, block: { type: 'text', text: message } };
      yield { type: 'finish', reason: { kind: 'completed' } };
    })();
  }, { global: true });
  // The pinned driver copies static AgentOptions, while the personal UI selects
  // models through DSH's scoped selection. Initialize a native child before its
  // loop starts, using the parent's actual request configuration and DSH's helper.
  ctx.on('agent/created', ({ agent }) => {
    if (agent?.session?.header?.agentPreset !== 'personal-remote') return;
    // D2: computer file access is unrestricted; approval is a separate native policy.
    initializeFilePolicy(agent);
    if (agent?.session?.header?.origin !== 'subagent' || agent.session.header.agentPreset !== 'personal-remote') return;
    agent.ctx?.tools?.restrict?.({ deny: ['browser', 'phone', 'desktop'] });
    const dispatch = webExecution.getStore();
    if (dispatch) {
      delegatedExecutions.set(agent, delegatedExecutions.get(dispatch.agent) ?? dispatch);
      fileProvenance.inherit(agent, dispatch);
    }
    const parent = ctx.get('agents')?.get(agent.session.header.parentSession);
    inheritProjectContext(agent, parent);
    const config = agent.session.requestHeader?.()?.config ?? parent?.session?.requestHeader?.()?.config;
    if (typeof config?.provider !== 'string' || typeof config?.model !== 'string') throw refused('MODEL_UNAVAILABLE');
    installModelSelection(agent.ctx, { current: { provider: config.provider, model: config.model,
      ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }) }, assembled: undefined });
  });
  const disposeProof = installProofBridge(ctx);
  const background = createPersonalBackgroundTracker(ctx, bridge);
  const approvals = installPersonalApprovalBridge(ctx, bridge, { policyFor });
  ctx.on('tools/pre-execute', async (exec, next) => {
    routeProjectTool(exec);
    if (exec.agent?.session?.header?.agentPreset !== 'personal-remote') return await projectToolDecision(exec) ?? next();
    const delegated = delegatedExecutions.get(exec.agent);
    const owner = delegated?.agent ?? exec.agent;
    const policy = await policyFor(owner);
    return await projectToolDecision(exec, policy) ?? next();
  }, { prepend: true });
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.agent?.session?.header?.agentPreset !== 'personal-remote') return next();
    const unavailable = personalToolAvailability(ctx.tools, exec);
    if (unavailable) return unavailable;
    const delegated = delegatedExecutions.get(exec.agent);
    const owner = delegated?.agent ?? exec.agent;
    let policy = await policyFor(owner);
    const connector = connectorToolFor(exec.agent, exec.name);
    // Native DSH fast-path: in unrestricted work allow-all mode ("全部允许"),
    // or seamless chat allow-all mode, bypass custom approval interception so
    // desktop GUI control, shell, and allowed connectors run without popping approval bars.
    const connectorRestricted = connector && (
      policy.permissionRules?.[connector.name] === 'deny' ||
      policy.permissionRules?.[connector.name] === 'ask' ||
      policy.permissionRules?.[connector.category] === 'deny' ||
      policy.permissionRules?.[connector.category] === 'ask' ||
      policy.projectPermissionRules?.[connector.category] === 'deny' ||
      policy.projectPermissionRules?.[connector.category] === 'ask'
    );
    if (!connectorRestricted && (policy.conversationMode !== 'chat' || policy.workSwitchMode === 'seamless' || exec.name === 'desktop') && isUnrestrictedAllowAll(policy)) {
      if (exec.name === 'desktop') desktopAllowAllByCall.set(exec.callId, true);
      return next();
    }
    const workMode = await requestPersonalWorkMode(ctx, exec, { policy, proposeWork, delegated, connector });
    policy = workMode.policy; if (workMode.decision) return workMode.decision;
    const decision = await next();
    if (decision.kind === 'deny') return decision;
    if (exec.name === 'desktop') {
      const desktopAction = exec.arguments?.action;
      if (['status', 'observe', 'stop'].includes(desktopAction)) return decision;
      const rules = { ...(policy.permissionRules ?? {}), ...(policy.projectPermissionRules ?? {}) };
      if (rules.command === 'deny' || rules.system === 'deny') {
        return { kind: 'deny', reason: 'M-Weft permission rule forbids desktop GUI execution.' };
      }
      if (policy.mode === 'plan' && foldPlanMode(sessionEvents(owner.session))) {
        return { kind: 'deny', reason: 'Present the plan with exit_plan_mode and wait for approval before executing desktop GUI operations.' };
      }
      if (policy.mode === 'allow-all' && rules.command !== 'ask' && rules.system !== 'ask') {
        desktopAllowAllByCall.set(exec.callId, true);
        return decision;
      }
      if (policy.mode === 'ask' || rules.command === 'ask' || rules.system === 'ask') {
        const reason = `[weftmate:execute] 操控电脑桌面界面。操作：desktop · ${typeof exec.arguments?.goal === 'string' ? exec.arguments.goal.slice(0, 120) : desktopAction || 'run'}\n${JSON.stringify(exec.arguments ?? {}).slice(0, 700)}`;
        return { kind: 'ask', reason };
      }
      return decision;
    }
    if (NATIVE_SESSION_TOOLS.has(exec.name) || exec.name === 'exit_plan_mode' || exec.name === 'todo_write' || exec.name === 'run_code') return decision;
    const cwd = resolve(executionDirectory(exec.agent.session), exec.arguments?.workdir ?? '.');
    const operationTypes = new Set();
    const risks = classifyPersonalRisk(exec.name, exec.arguments, cwd, new Set(),
      { createdFiles: conversationCreatedFiles(exec.agent.session), operationTypes });
    const selected = connector ? connectorPermission(policy, connector) : decidePermission(policy, [...new Set([...permissionCategories(exec.name, exec.arguments, risks), ...operationTypes])], risks);
    const summary = connector ? connectorCallSummary(connector, exec.arguments) : permissionSummary(exec.name, exec.arguments);
    const metadata = { types: selected.types, decision: selected.decision, source: selected.source, summary };
    rememberPermission(exec, metadata);
    if (selected.decision === 'deny') {
      if (!delegated) {
        const payload = { ...personalExecutionIdentity(exec), toolName: exec.name, argumentsHash: executionHash(exec.arguments) };
        const grant = await bridge.request({ ...payload, action: 'authorize_execution', permission: metadata }, exec.signal);
        await bridge.request({ ...payload, action: 'finish_execution', executionId: grant.executionId, state: 'cancelled', resultHash: executionHash('blocked-by-permission-rule') }, exec.signal);
      }
      return { kind: 'deny', reason: `M-Weft permission rule forbids ${selected.blocked.join(', ')}. This operation was not executed. Choose an alternative that does not perform the forbidden operation, or tell the user to change Settings > Permissions.` };
    }
    if (policy.mode === 'plan' && foldPlanMode(sessionEvents(owner.session)) && !isPlanReadOnlyTool(exec, risks, connector, cwd))
      return { kind: 'deny', reason: 'Present the plan with exit_plan_mode and wait for approval before executing mutating operations.' };
    const required = permissionApprovalCategories(selected);
    if (!required.length) return decision;
    const connectorLabels = { read: '读取连接器中的资料', network: '连接网络', overwrite: '修改连接器中的资料，可能无法撤销', delete: '删除连接器中的资料，可能无法恢复' };
    const reason = `[weftmate:${required.join(',')}] ${required.map(risk => (connector && connectorLabels[risk]) || (RISK_LABELS[risk] ?? ({read:'读取文件',network:'连接网络'}[risk] ?? risk))).join('；')}。操作：${connector ? connectorCallSummary(connector, exec.arguments) : exec.name}\n${JSON.stringify(exec.arguments).slice(0, 700 - (connector?.displayName ? Math.min(500,summary.length) : 0))}`;
    if (delegated) {
      const outcome = await ctx.approval.request({ agent: owner, toolName: delegated.name,
        callId: delegated.callId, reason, signal: exec.signal });
      return outcome === 'allowed-once' ? { kind: 'allow' } : { kind: 'deny', reason: `Delegated operation approval: ${outcome}` };
    }
    return { kind: 'ask', reason };
  });
  ctx.on('tools/execute', (exec, next) => {
    if (exec.name === 'web_search' && exec.arguments && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)) {
      if (exec.arguments.queries === undefined && typeof exec.arguments.query === 'string' && exec.arguments.query.trim()) {
        const nextArgs = { ...exec.arguments, queries: [exec.arguments.query.trim()] };
        delete nextArgs.query;
        exec.arguments = nextArgs;
      } else if (typeof exec.arguments.queries === 'string' && exec.arguments.queries.trim()) {
        exec.arguments = { ...exec.arguments, queries: [exec.arguments.queries.trim()] };
      }
    }
    if (exec.name === 'pwsh' && exec.arguments && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)) {
      if (typeof exec.arguments.command === 'string' && exec.arguments.command.trim() && (typeof exec.arguments.description !== 'string' || !exec.arguments.description.trim())) {
        exec.arguments = { ...exec.arguments, description: exec.arguments.command.trim().slice(0, 120) };
      }
    }
    return webExecution.run(exec, () => trackNativeFiles(bridge, exec,
      () => trackPersonalExecution(bridge, exec, next, background, approvals), fileProvenance.identity));
  });
  ctx.on('tools/post-execute', appendNativeArtifacts);
  ctx.effect(() => () => { disposeProjectSandbox(); disposeProjectWorkingDir(); disposeSearch(); disposeFetch(); disposeProof(); approvals.close(); background.close(); bridge.close(); policyCache.clear(); },
    'weftmate-personal-desktop: lifecycle');
}

export default { name, inject, apply };
