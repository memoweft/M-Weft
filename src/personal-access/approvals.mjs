import { isRemoteSession } from './backend-boundary.mjs';
import { PERMISSION_TYPES, riskPermissionType } from '../plugins/personal-permission-rules.mjs';
import { scheduledCommandSource } from './schedules-authorization.mjs';
import { isWorkSwitch } from './work-and-chat.mjs';
import { workHandoff } from './work-handoff.mjs';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { hasPrivateContent } from './temporary-chats.mjs';
import { readSourceEvents } from './source-history.mjs';
import { digest, exactKeys, failure, materializeTruncatedTextAttachments, modelTextWithAttachments, validId, withDeadline } from './common.mjs';
import { canonicalCommand, sourceMessageHash } from './command-policy.mjs';
import { approvalCategories } from '../plugins/personal-approval-policy.mjs';
import { chatForSession } from './chat-identity.mjs';
import { createSecondOpinion } from './second-opinion.mjs';
import { redactProjectPath } from '../personal-projects/projects.mjs';
import {
  approvalDecisionReceipt,
  invalidateToolApproval,
  invalidateUserQuestion,
  publicToolApproval,
  toolApprovals
} from './interaction-policy.mjs';
import {
  APPROVAL_DECISIONS,
  APPROVAL_OUTCOMES,
  GENERAL_TOOL_NAME,
  MAX_COMMAND_TOOL_APPROVALS,
  MAX_COMMANDS,
  MAX_TOOL_APPROVALS,
  REQUEST_ID,
  TOOL_RUNTIME_ID
} from './constants.mjs';

export function createApprovalOperations(context) {
  const secondOpinion = createSecondOpinion(context);
  const registering = new Map();
  function requireToolRuntime(runtimeId) {
    context.requireOpen();
    if (runtimeId !== undefined && context.closedToolRuntimeIds.has(runtimeId)) {
      throw failure('TOOL_SOURCE_UNAVAILABLE', 403);
    }
  }

  function personalExecutionSource(account, { sessionId, turn, receiptId, messageHash }, activeSource = false) {
    if (account.sessions[sessionId]?.origin !== 'personal-remote') throw failure('SESSION_READ_ONLY', 409);
    const candidates = Object.values(account.commands).filter(command => command.kind === 'session.message' &&
      command.sessionId === sessionId && command.receiptId === receiptId && command.state === 'accepted_by_dsh');
    if (candidates.length !== 1) throw failure('TOOL_SOURCE_UNAVAILABLE', 403);
    const source = candidates[0], root = account.commands[source.rootTaskId ?? source.commandId];
    if (sourceMessageHash(source) !== messageHash || source.dshTurn !== undefined && source.dshTurn !== turn ||
        !root || root.kind !== 'session.message' || root.rootTaskId !== undefined || root.sessionId !== sessionId) {
      throw failure('TOOL_SOURCE_UNAVAILABLE', 403);
    }
    if (activeSource) {
      const device = account.devices[source.sourceDeviceId];
      if (!device || !['password', 'cloud', 'desktop'].includes(device.authKind) || device.revoked || !Number.isSafeInteger(source.sourceAuthEpoch) ||
          device.authEpoch !== source.sourceAuthEpoch || !scheduledCommandSource(account, source) && Date.parse(device.expiresAt) <= context.timestamp()) {
        throw failure('TOOL_SOURCE_UNAVAILABLE', 403);
      }
      if (!context.messageModelUsable(account.ownerId, account.sessions[sessionId], account)) throw failure('MODEL_UNAVAILABLE', 409);
      if (root.taskControl?.state === 'stop_requested' || context.taskHasUnknownEffects(account, root.commandId)) {
        throw failure('TASK_NOT_READY', 409);
      }
    }
    return { source, root };
  }

  function approvalMatches(row, input, source) {
    return row.sourceCommandId === source.commandId && row.sourceReceiptId === input.receiptId &&
      ['sessionId', 'turn', 'callId', 'rootCallId', 'toolName', 'messageHash', 'argumentsHash', 'runtimeId']
        .every(key => row[key] === input[key]);
  }

  function approvalUnavailableReason(account, row) {
    // Work suggestions outlive the completed turn and its native runtime.
    if (isWorkSwitch(row)) return account.sessions[row.sessionId]?.deleting ? 'source_unavailable' : null;
    if (row.status === 'pending' && context.timestamp() - Date.parse(row.createdAt) >= 600_000) return 'approval_timeout';
    if (context.closedToolRuntimeIds.has(row.runtimeId)) return 'runtime_unavailable';
    try { personalExecutionSource(account, { ...row, receiptId: row.sourceReceiptId }, true); }
    catch (error) {
      return error.code === 'TASK_NOT_READY' && account.commands[row.taskId]?.taskControl?.state === 'stop_requested' ? 'task_stopped'
        : error.code === 'MODEL_UNAVAILABLE' ? 'model_unavailable' : 'source_unavailable';
    }
    return null;
  }

  async function liveToolApprovalSource(ownerId, row, fresh = false) {
    const inspect = async () => {
      if (typeof context.backend.readSourceEvents !== 'function' && typeof context.backend.getTaskReplyEvidence === 'function') {
        const evidence = await withDeadline(() => {
          context.requireOpen();
          return context.backend.getTaskReplyEvidence({ sessionId: row.sessionId, ownerId,
            rootTaskId: row.taskId, receiptId: row.sourceReceiptId, turn: row.turn });
        }, 2_500);
        return evidence?.turn === row.turn && ['waiting', 'streaming'].includes(evidence.status);
      }
      const deadline = context.timestamp() + 2_500;
      const live = await readSourceEvents(context, { ownerId, sessionId: row.sessionId,
        turn: row.turn, receiptId: row.sourceReceiptId }, work => {
          const remaining = deadline - context.timestamp();
          if (remaining <= 0) throw failure('BACKEND_TIMEOUT', 503);
          return withDeadline(() => { context.requireOpen(); return work(); }, remaining);
        });
      const starts = live.events.filter(event => event.type === 'turn.started');
      const receipts = live.events.filter(event => event.type === 'user.message' && event.data?.receiptId === row.sourceReceiptId);
      return live.current === true && starts.length === 1 && starts[0].data?.turn === row.turn &&
        !live.events.some(event => event.type === 'turn.ended') && receipts.length === 1 &&
        receipts[0].data?.messageHash === row.messageHash;
    };
    // The production callback reads current-child evidence; coalesce normal polling, never user answers.
    const key = `${ownerId}|${row.sessionId}|${row.runtimeId}|${row.sourceReceiptId}`;
    const now = context.timestamp(), prior = context.approvalLivenessChecks.get(key);
    if (!fresh && prior?.expiresAt > now) return prior.work;
    for (const [entryKey, entry] of context.approvalLivenessChecks) if (entry.expiresAt <= now) context.approvalLivenessChecks.delete(entryKey);
    if (context.approvalLivenessChecks.size >= 256) context.approvalLivenessChecks.delete(context.approvalLivenessChecks.keys().next().value);
    const work = inspect();
    context.approvalLivenessChecks.set(key, { work, expiresAt: now + 500 });
    work.catch(() => { if (context.approvalLivenessChecks.get(key)?.work === work) context.approvalLivenessChecks.delete(key); });
    return work;
  }

  // Check only the snapshotted IDs: a delayed check must never invalidate a new child.
  async function refreshToolApprovals(ownerId, sessionId, fresh = false) {
    const account = context.accountState(ownerId);
    if (!account.sessions[sessionId]) throw failure('SESSION_UNAVAILABLE', 404);
    const rows = toolApprovals(account).filter(row => row.sessionId === sessionId &&
      !isWorkSwitch(row) && ['pending', 'answered'].includes(row.status));
    if (!rows.length) return;
    let described, unavailable = null;
    const live = new Map();
    if (rows.some(row => !approvalUnavailableReason(account, row))) {
      try {
        described = await context.callBackend(() => context.backend.describeSession(sessionId, ownerId));
        if (described?.sessionId !== sessionId || !isRemoteSession(described) || described.running !== true) {
          unavailable = 'source_unavailable';
        } else {
          const sources = new Map(rows.filter(row => !approvalUnavailableReason(account, row))
            .map(row => [`${row.runtimeId}|${row.sourceReceiptId}`, row]));
          await Promise.all([...sources].map(async ([key, row]) => live.set(key, await liveToolApprovalSource(ownerId, row, fresh))));
        }
      } catch { unavailable = 'runtime_unavailable'; }
    }
    const observedReason = (next, row) => {
      const local = approvalUnavailableReason(next, row) ?? unavailable;
      if (local) return local;
      const session = next.sessions[sessionId];
      if (session.modelProfileId !== undefined && described?.modelProfileId !== session.modelProfileId) return 'model_unavailable';
      return live.get(`${row.runtimeId}|${row.sourceReceiptId}`) === true ? null : 'source_unavailable';
    };
    const affected = rows.filter(row => observedReason(context.accountState(ownerId), row));
    if (!affected.length) return;
    await context.serial(() => context.mutate(ownerId, next => {
      const at = new Date(context.timestamp()).toISOString();
      for (const snapshot of affected) {
        const row = next.commands[snapshot.sourceCommandId]?.toolApprovals?.find(item => item.approvalId === snapshot.approvalId);
        if (!row || row.runtimeId !== snapshot.runtimeId || !['pending', 'answered'].includes(row.status)) continue;
        const reason = observedReason(next, row);
        if (reason) invalidateToolApproval(row, reason, at);
      }
    }));
  }

  async function answerToolApproval(request, ownerId, deviceId, sessionId, approvalId, body) {
    exactKeys(body, ['requestId', 'outcome', 'scope', 'workProjectId'], ['requestId', 'outcome']);
    if (body.scope !== undefined && (!['once', 'conversation-category', 'global-category'].includes(body.scope) || body.outcome !== 'allowed-once')) throw failure('INVALID_REQUEST');
    if (typeof body.requestId !== 'string' || !REQUEST_ID.test(body.requestId) || !APPROVAL_DECISIONS.has(body.outcome)) throw failure('INVALID_REQUEST');
    const account = context.accountState(ownerId);
    if (!account.sessions[sessionId]) throw failure('SESSION_UNAVAILABLE', 404);
    const prior = toolApprovals(account).find(row => row.sessionId === sessionId && row.approvalId === approvalId);
    if (!prior) throw failure('NOT_FOUND', 404);
    if (body.workProjectId !== undefined && (!validId(body.workProjectId) || !isWorkSwitch(prior) || body.outcome !== 'allowed-once') ||
        isWorkSwitch(prior) && body.scope && body.scope !== 'once') throw failure('INVALID_REQUEST');
    if (isWorkSwitch(prior) && body.outcome === 'allowed-once' && !body.workProjectId) throw failure('PROJECT_NOT_SELECTED', 409);
    if (prior.toolName.startsWith('mcp__c_') && body.scope && body.scope !== 'once') throw failure('INVALID_REQUEST');
    const replay = prior.decisionRequestId === body.requestId;
    if (!replay) await refreshToolApprovals(ownerId, sessionId, true);
    const assertCurrent = () => {
      if (!replay && !isWorkSwitch(prior) && context.closedToolRuntimeIds.has(prior.runtimeId)) throw failure('APPROVAL_NOT_PENDING', 409);
    };
    const receipt = await context.serial(() => context.mutate(ownerId, next => {
      const current = context.authenticate(request, 'commands:write');
      if (current.ownerId !== ownerId || current.deviceId !== deviceId) throw failure('UNAUTHORIZED', 401);
      const row = toolApprovals(next).find(item => item.sessionId === sessionId && item.approvalId === approvalId);
      if (!row) throw failure('NOT_FOUND', 404);
      if (row.decisionRequestId === body.requestId) {
        if (row.decisionOutcome !== body.outcome || (row.decisionScope ?? 'once') !== (body.scope ?? 'once') || row.workProjectId !== body.workProjectId) throw failure('REQUEST_CONFLICT', 409);
        return approvalDecisionReceipt(row);
      }
      if (context.requestIdUsed(next, body.requestId)) throw failure('REQUEST_CONFLICT', 409);
      if (row.status !== 'pending' || approvalUnavailableReason(next, row)) throw failure('APPROVAL_NOT_PENDING', 409);
      if (isWorkSwitch(row) && body.outcome === 'allowed-once') {
        const project = next.projects[body.workProjectId], session = next.sessions[sessionId];
        if (!project || project.revoked) throw failure('PROJECT_NOT_SELECTED', 409);
        if (!context.modelSelectable(ownerId, session.modelProfileId)) throw failure('MODEL_UNAVAILABLE', 409);
        const workSessionId = `session-${randomUUID()}`, commandId = `cmd-${randomUUID()}`;
        const payload = canonicalCommand({ requestId: `work-${row.approvalId}`, kind: 'session.create', targetDeviceId: next.hostId,
          modelProfileId: session.modelProfileId, projectId: project.projectId, projectRevision: project.revision,
          ...(hasPrivateContent(session) ? { temporary: true, recallEnabled: session.recallEnabled !== false,
            autoDeleteDays: session.autoDeleteDays === undefined ? 30 : session.autoDeleteDays } : {}) }, next.hostId, true);
        if (Object.keys(next.commands).length >= MAX_COMMANDS) throw failure('CAPACITY_LIMIT', 429);
        const at = new Date(context.timestamp()).toISOString();
        next.commands[commandId] = { commandId, ownerId, requestId: payload.requestId, payload, payloadHash: digest(JSON.stringify(payload)),
          sourceDeviceId: deviceId, sourceAuthEpoch: next.devices[deviceId].authEpoch,
          targetDeviceId: next.hostId, kind: payload.kind, sessionId: workSessionId, state: 'pending', createdAt: at, updatedAt: at };
        row.workSessionId = workSessionId; row.workCreateCommandId = commandId;
        row.workProjectId = body.workProjectId;
      }
      row.status = 'answered'; row.decisionOutcome = body.outcome; row.decisionRequestId = body.requestId;
      row.decisionScope = body.scope ?? 'once';
      if (row.decisionScope === 'conversation-category') {
        if (!row.riskCategories?.length) throw failure('INVALID_REQUEST');
        const session = next.sessions[sessionId];
        session.allowedApprovalCategories = [...new Set([...(session.allowedApprovalCategories ?? []), ...row.riskCategories])];
      }
      if (row.decisionScope === 'global-category') {
        if (!row.canAlwaysAllow || !row.operationCategories?.length) throw failure('INVALID_REQUEST');
        next.permissionRules ??= {};
        for (const type of row.operationCategories) next.permissionRules[type] = 'allow';
      }
      row.answeredAt = new Date(context.timestamp()).toISOString();
      return approvalDecisionReceipt(row);
    }, assertCurrent));
    assertCurrent();
    if (isWorkSwitch(prior) && body.outcome === 'allowed-once') {
      const row = toolApprovals(context.accountState(ownerId)).find(item => item.approvalId === approvalId);
      context.schedule(ownerId, row.workCreateCommandId);
      await continueWorkProposal(ownerId, row.workSessionId);
    }
    return receipt;
  }

  async function copyWorkAttachments(ownerId, source, targetSessionId, sendRequestId) {
    const hasOriginals = Array.isArray(source?.payload?.originalAttachments) && source.payload.originalAttachments.length > 0;
    const hasStaged = Array.isArray(source?.payload?.attachments) && source.payload.attachments.length > 0;
    if (!hasOriginals && !hasStaged) return null;
    const attachments = [], originalAttachments = [], stagedItems = [], copiedIds = new Map(), attachmentMessageId = randomUUID();
    try {
      if (hasOriginals && context.attachmentStores) {
        const store = context.attachmentStores.get(ownerId);
        for (const reference of source.payload.originalAttachments) {
          const found = await store.get(reference.attachmentId);
          const copy = await store.put({ ...reference, attachmentId: `attachment-${randomUUID()}`,
            conversationId: targetSessionId, messageId: attachmentMessageId, expectedSize: reference.size,
            stream: createReadStream(found.file, { start: found.offset }) });
          originalAttachments.push(copy.attachment);
          copiedIds.set(reference.attachmentId, copy.attachment.attachmentId);
        }
      }
      if (hasStaged && context.sharedAttachmentStores) {
        const store = context.sharedAttachmentStores.get(ownerId);
        let staged;
        try {
          staged = await store.resolve({ sessionId: source.sessionId,
            requestId: source.requestId, attachments: source.payload.attachments });
        } catch (error) {
          if (error?.code !== 'ATTACHMENT_NOT_FOUND') throw error;
          let sourceImages = null;
          let imageIndex = 0;
          staged = [];
          for (const item of source.payload.attachments) {
            let bytes;
            if (item.contentType.startsWith('image/')) {
              if (sourceImages === null) {
                const bound = await readSourceEvents(context, { ownerId, sessionId: source.sessionId, receiptId: source.receiptId },
                  read => context.callBackend(read)).catch(() => ({ events: [] }));
                const anchor = bound.events.find(event => event.type === 'user.message' && event.data?.receiptId === source.receiptId);
                sourceImages = anchor?.data?.images ?? [];
              }
              const image = sourceImages[imageIndex++];
              if (!image) throw failure('ATTACHMENT_NOT_FOUND', 404);
              bytes = (await context.callBackend(() => context.backend.readAttachment({ ownerId,
                sessionId: source.sessionId, attachmentId: image.attachmentId }))).bytes;
            } else {
              const found = await context.attachmentStores.get(ownerId).get(item.attachmentId);
              const handle = await open(found.file, 'r');
              try {
                bytes = Buffer.alloc(item.size);
                const read = await handle.read(bytes, 0, item.size, found.offset);
                if (read.bytesRead !== item.size) throw failure('ATTACHMENT_NOT_FOUND', 404);
              } finally { await handle.close(); }
            }
            if (digest(bytes) !== item.sha256) throw failure('ATTACHMENT_NOT_FOUND', 404);
            staged.push({ ...item, bytes });
          }
        }
        for (const item of staged) {
          const targetId = copiedIds.get(item.attachmentId) ?? `attachment-${randomUUID()}`;
          const saved = (await store.put({ ...item, attachmentId: targetId,
            sessionId: targetSessionId, requestId: sendRequestId })).attachment;
          attachments.push(saved);
          stagedItems.push({ ...saved, bytes: item.bytes });
        }
      }
      if (!attachments.length && !originalAttachments.length) return null;
      const localPaths = await materializeTruncatedTextAttachments(context, ownerId, targetSessionId,
        stagedItems, originalAttachments, originalAttachments.length ? attachmentMessageId : undefined);
      const modelInputHash = digest(modelTextWithAttachments(source.payload.text ?? '', stagedItems, originalAttachments, localPaths));
      return {
        ...(attachments.length ? { attachments } : {}),
        ...(originalAttachments.length ? { originalAttachments, attachmentMessageId } : {}),
        modelInputHash,
      };
    } catch {
      try { await context.sharedAttachmentStores?.get(ownerId)?.removeSession(targetSessionId); } catch {}
      try { await context.attachmentStores?.get(ownerId)?.removeConversation(targetSessionId); } catch {}
      return null;
    }
  }

  async function continueWorkProposal(ownerId, sessionId) {
    const account = context.accountState(ownerId);
    const row = toolApprovals(account).find(item => item.workSessionId === sessionId);
    if (!row || row.workCommandId || !context.accountState(ownerId).sessions[sessionId]) return;
    if (account.commands[row.workCreateCommandId]?.state !== 'accepted_by_dsh') return;
    const sourceChat = chatForSession(account, row.sessionId), sourceRevision = sourceChat?.contentRevision;
    const sourceCommand = account.commands[row.sourceCommandId];
    const handoff = await workHandoff(context, ownerId, row, sourceCommand);
    const sendRequestId = `work-message-${row.approvalId}`;
    const copiedAttachments = await copyWorkAttachments(ownerId, sourceCommand, sessionId, sendRequestId);
    let committed = false;
    try {
      const commandId = await context.serial(async () => {
        const live = context.accountState(ownerId), proposal = toolApprovals(live).find(item => item.approvalId === row.approvalId);
        if (!proposal || !live.sessions[sessionId] || !live.sessions[row.sessionId] || live.memoryCleanupPending ||
            chatForSession(live, row.sessionId)?.contentRevision !== sourceRevision) throw failure('SOURCE_UNAVAILABLE', 409);
        if (proposal.workCommandId) return proposal.workCommandId;
        if (handoff) await context.callBackend(() => context.backend.installChatHandoff({ ownerId, sessionId, handoff }));
        return context.mutate(ownerId, next => {
          const current = toolApprovals(next).find(item => item.approvalId === row.approvalId);
          if (current.workCommandId) return current.workCommandId;
          const source = next.commands[current.sourceCommandId], create = next.commands[current.workCreateCommandId];
          if (create.state !== 'accepted_by_dsh') return null;
          const session = next.sessions[sessionId];
          const rawText = typeof source.payload.text === 'string' ? source.payload.text : '';
          let text = rawText;
          if (!text.trim() && !copiedAttachments) {
            const names = (source.payload.originalAttachments ?? source.payload.attachments ?? []).map(item => item?.name).filter(Boolean);
            text = names.length ? `请继续处理原对话中发送的附件：${names.join('、')}` : '请继续完成原对话中的任务。';
          }
          const payload = canonicalCommand({ requestId: sendRequestId, kind: 'session.message', targetDeviceId: next.hostId,
            sessionId, text, mode: 'queue', projectId: session.projectId, projectRevision: session.projectRevision,
            ...(copiedAttachments ?? {}) }, next.hostId, true);
          if (Object.keys(next.commands).length >= MAX_COMMANDS) throw failure('CAPACITY_LIMIT', 429);
          const id = `cmd-${randomUUID()}`, at = new Date(context.timestamp()).toISOString();
          next.commands[id] = { commandId: id, ownerId, requestId: payload.requestId, payload, payloadHash: digest(JSON.stringify(payload)),
            sourceDeviceId: create.sourceDeviceId, sourceAuthEpoch: create.sourceAuthEpoch, targetDeviceId: next.hostId,
            kind: payload.kind, sessionId, state: 'pending', createdAt: at, updatedAt: at };
          current.workCommandId = id;
          committed = true;
          const segment = next.chatIdentity?.segments[next.chatIdentity.sessionSegments[sessionId]];
          if (handoff && segment) segment.handoffSourceRefs = handoff.sourceRefs;
          return id;
        });
      });
      if (commandId) {
        const attachmentName = !String(sourceCommand?.payload?.text || '').trim()
          ? (sourceCommand?.payload?.originalAttachments?.[0]?.name || sourceCommand?.payload?.attachments?.[0]?.name || '')
          : '';
        if (attachmentName && typeof context.backend.renameSession === 'function') {
          void context.callBackend(() => context.backend.renameSession({ ownerId, sessionId, title: attachmentName })).catch(() => {});
        }
        context.schedule(ownerId, commandId);
      }
    } finally {
      if (copiedAttachments && !committed) {
        try { await context.sharedAttachmentStores?.get(ownerId)?.removeSession(sessionId); } catch {}
        try { await context.attachmentStores?.get(ownerId)?.removeConversation(sessionId); } catch {}
      }
    }
  }

  const operations = {
    continueWorkProposal,
    requireToolRuntime,
    personalExecutionSource,
    approvalMatches,
    approvalUnavailableReason,
    liveToolApprovalSource,
    refreshToolApprovals,
    answerToolApproval,
    /** Managed-child only: native approvals are bound to the exact original tool call. */
    async trackToolApproval(input) {
      exactKeys(input, ['id', 'action', 'sessionId', 'turn', 'callId', 'rootCallId', 'receiptId', 'messageHash',
        'toolName', 'argumentsHash', 'approvalId', 'runtimeId', 'reason', 'outcome', 'reviewEvidence']);
      const { action, sessionId, turn, callId, rootCallId, receiptId, approvalId, runtimeId } = input;
      if (!['register_approval', 'read_approval', 'resolve_approval'].includes(action) || !validId(sessionId) ||
          !Number.isSafeInteger(turn) || turn < 1 || typeof callId !== 'string' || typeof rootCallId !== 'string' ||
          !REQUEST_ID.test(callId) || !REQUEST_ID.test(rootCallId) ||
          !validId(receiptId) || !TOOL_RUNTIME_ID.test(approvalId ?? '') || !TOOL_RUNTIME_ID.test(runtimeId ?? '') ||
          typeof input.toolName !== 'string' || !GENERAL_TOOL_NAME.test(input.toolName) ||
          typeof input.messageHash !== 'string' || typeof input.argumentsHash !== 'string' ||
          !/^[a-f0-9]{64}$/.test(input.messageHash) || !/^[a-f0-9]{64}$/.test(input.argumentsHash) ||
          (action === 'register_approval' ? typeof input.reason !== 'string' || input.reason.length > 1000 || input.outcome !== undefined
            : input.reason !== undefined || (action === 'read_approval' ? input.outcome !== undefined : !APPROVAL_OUTCOMES.has(input.outcome)))) {
        throw failure('INVALID_COMMAND');
      }
      context.requireOpen();
      const ownerId = context.sessionOperations.executionOwnerForSession(sessionId);
      if (action === 'register_approval') {
        requireToolRuntime(runtimeId);
        // A real tool can ask before sendMessage has returned the native receipt.
        for (let attempt = 0; attempt < 20 && Object.values(context.accountState(ownerId).commands).some(command =>
          command.kind === 'session.message' && command.sessionId === sessionId && command.state === 'dispatching'); attempt++) {
          await new Promise(resolve => setTimeout(resolve, 100));
          requireToolRuntime(runtimeId);
        }
      }
      const { source, root } = personalExecutionSource(context.accountState(ownerId), input);
      if (action === 'register_approval') {
        const project = context.accountState(ownerId).projects?.[source.payload.projectId];
        input = { ...input, reason: redactProjectPath(input.reason, project?.rootPath) };
      }
      const prior = toolApprovals(context.accountState(ownerId)).find(row => row.approvalId === approvalId);
      if (prior && (!approvalMatches(prior, input, source) || action === 'register_approval' && prior.reason !== input.reason)) {
        throw failure('REQUEST_CONFLICT', 409);
      }
      if (action !== 'register_approval' && !prior) throw failure('TOOL_SOURCE_UNAVAILABLE', 403);
      if (action === 'read_approval' || action === 'register_approval' && prior) {
        if (['pending', 'answered'].includes(prior.status)) await refreshToolApprovals(ownerId, sessionId);
        context.requireOpen();
        return publicToolApproval(toolApprovals(context.accountState(ownerId)).find(row => row.approvalId === approvalId));
      }
      if (action === 'resolve_approval') return context.serial(() => context.mutate(ownerId, next => {
        const checked = personalExecutionSource(next, input);
        const row = checked.source.toolApprovals?.find(item => item.approvalId === approvalId);
        if (!row || !approvalMatches(row, input, checked.source)) throw failure('REQUEST_CONFLICT', 409);
        if (row.status === 'resolved') {
          if (row.outcome !== input.outcome) throw failure('REQUEST_CONFLICT', 409);
        } else if (row.status !== 'unavailable') {
          const at = new Date(context.timestamp()).toISOString(), reason = approvalUnavailableReason(next, row);
          if (reason) invalidateToolApproval(row, reason, at);
          else {
            if (APPROVAL_DECISIONS.has(input.outcome) &&
                (row.status !== 'answered' || row.decisionOutcome !== input.outcome)) throw failure('REQUEST_CONFLICT', 409);
            row.status = 'resolved'; row.outcome = input.outcome; row.resolvedAt = at;
          }
        }
        return publicToolApproval(row);
      }));
      personalExecutionSource(context.accountState(ownerId), input, true);
      const described = await context.callBackend(() => context.backend.describeSession(sessionId, ownerId));
      requireToolRuntime(runtimeId);
      const session = context.accountState(ownerId).sessions[sessionId];
      if (described?.sessionId !== sessionId || !isRemoteSession(described) || described.running !== true ||
          session.modelProfileId !== undefined && described.modelProfileId !== session.modelProfileId) {
        throw failure('TOOL_SOURCE_UNAVAILABLE', 403);
      }
      const live = await liveToolApprovalSource(ownerId, { ...input, sourceReceiptId: receiptId,
        taskId: source.rootTaskId ?? source.commandId }, true);
      requireToolRuntime(runtimeId);
      if (!live) {
        throw failure('TOOL_SOURCE_UNAVAILABLE', 403);
      }
      const review = isWorkSwitch(input) ? null : await secondOpinion(ownerId, input, source, root);
      const saved = await context.serial(() => context.mutate(ownerId, next => {
        requireToolRuntime(runtimeId);
        const checked = personalExecutionSource(next, input, true);
        const existing = toolApprovals(next).find(row => row.approvalId === approvalId);
        if (existing) {
          if (!approvalMatches(existing, input, checked.source) || existing.reason !== input.reason) throw failure('REQUEST_CONFLICT', 409);
          return publicToolApproval(existing);
        }
        // Native tools can ask during execute; that exact running row has not yet performed the approved action.
        const running = checked.source.toolExecutions?.find(row => row.callId === callId);
        if (running && (running.state !== 'running' || running.rootCallId !== rootCallId || running.turn !== turn ||
            running.toolName !== input.toolName || running.argumentsHash !== input.argumentsHash ||
            running.runtimeId !== undefined && running.runtimeId !== runtimeId)) throw failure('REQUEST_CONFLICT', 409);
        const rows = checked.source.toolApprovals ?? [];
        if (rows.length >= MAX_COMMAND_TOOL_APPROVALS || toolApprovals(next).length >= MAX_TOOL_APPROVALS) throw failure('CAPACITY_LIMIT', 429);
        checked.source.dshTurn = turn;
        const row = { approvalId, runtimeId, sessionId, taskId: checked.root.commandId,
          sourceCommandId: checked.source.commandId, sourceReceiptId: receiptId, turn, callId, rootCallId,
          toolName: input.toolName, messageHash: input.messageHash, argumentsHash: input.argumentsHash,
          reason: input.reason, riskCategories: approvalCategories(input.reason), status: 'pending', createdAt: new Date(context.timestamp()).toISOString() };
        if (isWorkSwitch(input)) row.intent = 'work-switch';
        row.operationCategories = [...new Set(row.riskCategories.map(riskPermissionType))];
        const mode = chatForSession(next, sessionId)?.approvalMode ?? next.sessions[sessionId].approvalMode ?? next.defaultApprovalMode ?? 'auto';
        row.canAlwaysAllow = mode !== 'ask' && !input.toolName.startsWith('mcp__c_') && row.operationCategories.length > 0 && row.operationCategories.every(type => PERMISSION_TYPES.some(item => item.id === type && !item.restricted));
        if (review) row.secondOpinion = review;
        checked.source.toolApprovals = [...rows, row];
        return publicToolApproval(row);
      }, () => requireToolRuntime(runtimeId)));
      requireToolRuntime(runtimeId);
      return saved;
    },
    /** Trusted parent lifecycle only. Seal synchronously before any pending registration can commit. */
    async invalidateToolApprovals(input) {
      exactKeys(input, ['runtimeId', 'outcome', 'reasonCode'], ['runtimeId']);
      const { runtimeId, outcome = 'unavailable', reasonCode = 'RUNTIME_UNAVAILABLE' } = input;
      const reasons = { RUNTIME_UNAVAILABLE: 'runtime_unavailable', SESSION_REPLACED: 'runtime_replaced', SERVICE_CLOSING: 'service_closing' };
      if (!TOOL_RUNTIME_ID.test(runtimeId ?? '') || outcome !== 'unavailable' || !Object.hasOwn(reasons, reasonCode)) {
        throw failure('INVALID_REQUEST');
      }
      context.closedToolRuntimeIds.add(runtimeId);
      for (const key of context.questionNativeTerminals.keys()) if (key.startsWith(`${runtimeId}|`)) context.questionNativeTerminals.delete(key);
      return context.serial(() => context.mutateRoot(nextRoot => {
        const at = new Date(context.timestamp()).toISOString();
        let invalidatedCount = 0;
        for (const account of Object.values(nextRoot.accounts)) for (const command of Object.values(account.commands)) {
          for (const row of command.userQuestions ?? []) if (row.runtimeId === runtimeId) invalidateUserQuestion(row, reasonCode, at);
          for (const row of command.toolApprovals ?? []) if (!isWorkSwitch(row) && row.runtimeId === runtimeId &&
              invalidateToolApproval(row, reasons[reasonCode], at)) invalidatedCount++;
          for (const row of command.toolExecutions ?? []) if (row.runtimeId === runtimeId) {
            if (row.state === 'running') { row.state = 'uncertain'; row.updatedAt = at; }
            if (['running', 'stopping'].includes(row.jobState)) { row.jobState = 'uncertain'; row.jobObservedAt = row.updatedAt = at; }
          }
        }
        return { runtimeId, invalidatedCount };
      }));
    }
  };
  return { ...operations,
    async waitToolApprovalRegistration(sessionId) {
      const work = [...(registering.get(sessionId) ?? [])];
      if (work.length) await withDeadline(() => Promise.allSettled(work), 6000).catch(() => {});
    },
    async trackToolApproval(input) {
      if (input.action !== 'register_approval') return operations.trackToolApproval(input);
      const pending = registering.get(input.sessionId) ?? new Set();
      registering.set(input.sessionId, pending);
      const work = operations.trackToolApproval(input); pending.add(work);
      try { return await work; }
      finally { pending.delete(work); if (!pending.size) registering.delete(input.sessionId); }
    }
  };
}
