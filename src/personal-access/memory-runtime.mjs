import { handlePersonalMemoryHttp } from '../personal-memory/http.mjs';
import { forgetSourceText } from '../personal-memory/forget-model.mjs';
import { evaluateMemoryWriteGate } from '../personal-memory/quality-filter.mjs';

const failure = code => Object.assign(new Error(code), { code });

/** The parent resolves owner and model permissions before dispatching model output. */
export async function handlePersonalMemoryTool(manager, ownerId, tool, { sessionId, modelTier, memoryPolicy, signal, access = null } = {}) {
  const args = tool?.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw failure('MEMORY_REQUEST_INVALID');
  if (tool.name === 'memory_resume') {
    if (Object.keys(args).length) throw failure('MEMORY_REQUEST_INVALID');
    return manager.resumeAfterTurn(ownerId);
  }
  if (tool.name === 'memory_forget_request') {
    if (Object.keys(args).length || typeof tool.source?.text !== 'string' || !tool.source.text.trim() ||
        tool.source.text.length > 16000 || typeof tool.requestId !== 'string' || !/^memory-tool:[a-f0-9]{64}$/.test(tool.requestId)) throw failure('MEMORY_REQUEST_INVALID');
    if (memoryPolicy?.recall !== true) return { state: 'withheld', message: '这段对话没开记忆，这次没有按内容删除。' };
    return manager.forgetFromMessage(ownerId, { requestId: tool.requestId, source: tool.source, sessionId, modelTier, signal });
  }
  if (tool.name === 'memory_cleanup') {
    // Internal completion hook, not a registered model-facing tool. The durable
    // command journal already owns retrying cleanup after the active turn ends.
    if (Object.keys(args).some(key => key !== 'requestId') || typeof args.requestId !== 'string' ||
        !/^memory-tool:[a-f0-9]{64}$/.test(args.requestId)) throw failure('MEMORY_REQUEST_INVALID');
    const pathname = `/personal/v1/memory/commands/by-request/${args.requestId}/retry-cleanup`;
    return (await handlePersonalMemoryHttp({ manager, ownerId, pathname,
      url: new URL(pathname, 'http://memory'), request: { method: 'POST' }, readJson: async () => ({}) })).body;
  }
  if (tool.name === 'memory_search_history') {
    if (Object.keys(args).some(key => !['query', 'from', 'to', 'limit'].includes(key)) ||
        typeof args.query !== 'string' || !args.query.trim() || args.query.length > 500 ||
        (args.from !== undefined && (typeof args.from !== 'string' || !Number.isFinite(Date.parse(args.from)))) ||
        (args.to !== undefined && (typeof args.to !== 'string' || !Number.isFinite(Date.parse(args.to)))) ||
        (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 20))) {
      throw failure('MEMORY_REQUEST_INVALID');
    }
    if (memoryPolicy?.recall !== true) {
      return { state: 'withheld', reasonCode: 'RECALL_DISABLED', hits: [], message: '这段对话没开记忆，暂不检索历史对话。' };
    }
    if (typeof manager?.searchHistory !== 'function') {
      return { state: 'unavailable', reasonCode: 'MEMORY_UNAVAILABLE', hits: [], message: '对话时间线检索暂不可用。' };
    }
    const limit = args.limit ?? 8;
    const accountHits = typeof access?.searchAccountHistory === 'function'
      ? await access.searchAccountHistory(ownerId, { query: args.query.trim(), limit }).catch(() => [])
      : [];
    const res = await manager.searchHistory(ownerId, {
      query: args.query.trim(),
      from: args.from ?? null,
      to: args.to ?? null,
      limit,
      accountHits,
      modelTier,
    });
    return {
      state: 'ready',
      hits: res.hits ?? [],
      total: res.total ?? 0,
      message: res.hits?.length
        ? `已找到 ${res.hits.length} 条相关历史记录（按时间倒序）。`
        : '在可检索的对话历史与时间线中未找到匹配内容。',
    };
  }
  if (tool.name === 'memory_batch_cleanup') {
    if (Object.keys(args).some(key => !['action', 'items', 'reason'].includes(key))) {
      throw failure('MEMORY_REQUEST_INVALID');
    }
    const action = args.action ?? 'enqueue';
    if (!['enqueue', 'status', 'retry'].includes(action)) throw failure('MEMORY_REQUEST_INVALID');
    if (memoryPolicy?.recall !== true) {
      return { state: 'withheld', reasonCode: 'RECALL_DISABLED', message: '这段对话没开记忆，无法操作批量清理队列。' };
    }
    if (!manager?.cleanupQueue) {
      return { state: 'unavailable', reasonCode: 'MEMORY_UNAVAILABLE', message: '批量清理队列暂不可用。' };
    }
    if (action === 'status') {
      const list = await manager.cleanupQueue.list(ownerId);
      return { state: 'ready', ...list };
    }
    if (action === 'retry') {
      const retried = await manager.cleanupQueue.retryFailed(ownerId);
      return { state: 'applied', retried: retried.retried, summary: retried.summary, message: `已重新触发 ${retried.retried} 条失败清理项。` };
    }
    if (!Array.isArray(args.items) || !args.items.length || args.items.length > 50) {
      throw failure('MEMORY_REQUEST_INVALID');
    }
    const approvalCheck = typeof access?.approvalAnswererState === 'function'
      ? access.approvalAnswererState(ownerId, sessionId)
      : { requiresApproval: false, hasAnswerer: true };
    const requireApproval = approvalCheck.requiresApproval && !approvalCheck.hasAnswerer;
    const queued = await manager.cleanupQueue.enqueue(ownerId, {
      items: args.items,
      source: requireApproval ? 'approval_fallback' : 'agent',
      requireApproval,
      reason: typeof args.reason === 'string' ? args.reason : '助手发起批量清理',
    });
    if (requireApproval) {
      return {
        state: 'queued_for_approval',
        reasonCode: 'APPROVAL_NO_ANSWERER',
        batchId: queued.batchId,
        summary: queued.summary,
        message: `当前会话开启了审批且没有活跃审批窗口，已将 ${queued.added.length} 条清理任务安全放入记忆页「待确认队列」，打开记忆页可一键批准执行。`,
      };
    }
    return {
      state: 'applied',
      batchId: queued.batchId,
      addedCount: queued.added.length,
      summary: queued.summary,
      message: `已将 ${queued.added.length} 条记忆加入持久化批量清理队列，后台会按序执行并自动重试失败项。`,
    };
  }
  if (tool.name === 'memory_remember') {
    if (Object.keys(args).some(key => !['text', 'tags', 'pinned', 'layer', 'topic', 'ttlDays'].includes(key)) ||
        typeof args.text !== 'string' || !args.text.trim() || args.text.length > 2000 ||
        (args.tags !== undefined && (!Array.isArray(args.tags) || args.tags.some(t => typeof t !== 'string'))) ||
        (args.pinned !== undefined && typeof args.pinned !== 'boolean') ||
        (args.layer !== undefined && !['profile', 'task'].includes(args.layer)) ||
        (args.topic !== undefined && (typeof args.topic !== 'string' || args.topic.length > 60)) ||
        (args.ttlDays !== undefined && (!Number.isInteger(args.ttlDays) || args.ttlDays < 0 || args.ttlDays > 3650))) {
      throw failure('MEMORY_REQUEST_INVALID');
    }
    if (memoryPolicy?.ingest === false) {
      return { state: 'withheld', reasonCode: 'INGEST_DISABLED', message: '这段对话未开启记忆保存，这次没有写入长期记忆。' };
    }
    if (!manager?.curated || typeof manager.curated.addManual !== 'function') {
      return { state: 'unavailable', message: '记忆库暂不可用，这次还没记住，请稍后再试。' };
    }
    const gate = evaluateMemoryWriteGate({
      text: args.text,
      layer: args.layer ?? null,
      topic: args.topic ?? '',
      explicit: true,
    });
    if (!gate.accept) {
      return { state: 'rejected', reasonCode: gate.reasonCode, message: `未写入长期记忆：${gate.reason}` };
    }
    const item = await manager.curated.addManual(ownerId, {
      text: gate.normalizedText,
      layer: gate.layer,
      topic: args.topic ?? gate.topic,
      tags: Array.isArray(args.tags) ? args.tags : gate.suggestedTags,
      pinned: args.pinned === true,
      ttlDays: args.ttlDays,
      source: {
        sessionId: sessionId ?? null,
        messageId: tool.source?.id ?? null,
        channel: 'desktop',
        capturedAt: new Date().toISOString(),
      },
    });
    const versionNote = (item.version ?? 1) > 1 ? `（已聚合更新「${item.topic}」至 v${item.version}）` : '';
    return { state: 'applied', item, message: `已记住这条信息${versionNote}，后续换窗口也能查到。` };
  }
  if (tool.name === 'memory_query') {
    if (Object.keys(args).some(key => !['query', 'layer', 'includeExpired'].includes(key)) || typeof args.query !== 'string' ||
        !args.query.trim() || args.query.length > 500 ||
        (args.layer !== undefined && !['all', 'profile', 'episode', 'task'].includes(args.layer)) ||
        (args.includeExpired !== undefined && typeof args.includeExpired !== 'boolean')) throw failure('MEMORY_REQUEST_INVALID');
    if (memoryPolicy?.recall !== true) return { state: 'withheld', reasonCode: 'RECALL_DISABLED',
      message: '这段对话没开记忆。' };
    const recalled = await manager.recall(ownerId, {
      query: args.query,
      sessionId,
      modelTier,
      layer: args.layer ?? 'all',
      includeExpired: args.includeExpired === true,
    });
    return { state: recalled.state, reasonCode: recalled.reasonCode, worldRevision: recalled.worldRevision,
      items: [...(recalled.memories ?? []), ...(recalled.recentEvidence ?? []).map(item => ({
        id: item.id, kind: 'evidence', summary: item.summary,
      }))], contextText: recalled.contextText,
      ...(recalled.model_context_dependencies ? { model_context_dependencies: recalled.model_context_dependencies } : {}) };
  }
  const correct = tool.name === 'memory_correct';
  if (args.kind === 'manual' && typeof args.id === 'string' && /^manual-[A-Za-z0-9._:-]{1,128}$/.test(args.id) &&
      manager?.curated && ['memory_correct', 'memory_forget'].includes(tool.name)) {
    if (!correct) {
      if (memoryPolicy?.recall !== true) return { state: 'withheld',
        message: '这段对话没开记忆，这次没有删除；你可以到记忆页选择要删除的内容。' };
      const removed = await manager.curated.deleteManual(ownerId, args.id);
      return removed?.deleted
        ? { state: 'applied', deleted: true, message: '已忘掉这条记忆。' }
        : { state: 'not_found', message: '没找到这条记忆。' };
    }
    if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 2000) throw failure('MEMORY_REQUEST_INVALID');
    try {
      const updated = await manager.curated.updateManual(ownerId, args.id, { text: args.text.trim() });
      return { state: 'applied', item: updated, message: `已按你刚才的说法更新记忆（v${updated.version ?? 1}）。` };
    } catch (error) {
      if (error?.code === 'NOT_FOUND') return { state: 'not_found', message: '没找到这条记忆。' };
      throw error;
    }
  }
  if (!correct && args.kind === 'episode' && typeof args.id === 'string' && /^ep-[A-Za-z0-9._:-]{1,128}$/.test(args.id) && manager?.timeline) {
    if (memoryPolicy?.recall !== true) return { state: 'withheld', message: '这段对话没开记忆，这次没有删除。' };
    const removed = await manager.timeline.deleteEpisode(ownerId, args.id);
    return removed?.deleted
      ? { state: 'applied', deleted: true, message: '已删除这条对话事件记录。' }
      : { state: 'not_found', message: '没找到这条对话事件记录。' };
  }
  if (manager.mutateFromTool && ['memory_correct', 'memory_forget'].includes(tool.name)) {
    const byQuery = typeof args.query === 'string' && args.query.trim() && args.query.length <= 500;
    const byId = ['cognition', 'relationship', 'event', ...(correct ? [] : ['entity', 'evidence'])].includes(args.kind) &&
      typeof args.id === 'string' && /^[A-Za-z0-9._:-]{1,512}$/.test(args.id) &&
      Number.isSafeInteger(args.expectedWorldRevision) && args.expectedWorldRevision >= 0;
    if ((!byQuery && !byId) || byQuery && (args.id !== undefined || args.kind !== undefined) ||
        Object.keys(args).some(key => !['kind', 'id', 'expectedWorldRevision', 'query', ...(correct ? ['text', 'sourceQuote'] : [])].includes(key)) ||
        correct && (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 16000) ||
        correct && args.sourceQuote !== undefined && (typeof args.sourceQuote !== 'string' || !args.sourceQuote.trim() || args.sourceQuote.length > 16000) ||
        typeof tool.requestId !== 'string' || !/^memory-tool:[a-f0-9]{64}$/.test(tool.requestId)) throw failure('MEMORY_REQUEST_INVALID');
    // Subject classification reads candidates. An exact id must not bypass the
    // conversation's no-recall choice and send those facts to a model either.
    if (!correct && memoryPolicy?.recall !== true) return { state: 'withheld',
      message: '这段对话没开记忆，这次没有删除；你可以到记忆页选择要删除的内容。' };
    if (byQuery && memoryPolicy?.recall !== true) return { state: 'withheld', message: '这段对话没开记忆，请先开启记忆再按内容查找。' };
    if (!correct && forgetSourceText(tool.source) === null)
      return { state: 'withheld', message: '无法完整核对这条消息，这次没有执行遗忘；请单独发一条简短、明确的遗忘请求。' };
    const outcome = await manager.mutateFromTool(ownerId, { requestId: tool.requestId, name: tool.name, arguments: args,
      sessionId, modelTier, source: tool.source, signal });
    if (!correct && outcome?.state === 'cancelled') {
      return {
        ...outcome,
        reasonCode: signal?.aborted ? 'MEMORY_FORGET_CANCELLED_OR_TIMEOUT' : 'MEMORY_FORGET_CANCELLED',
        diagnostic: '若待删条目较多，建议改用批量清理队列或在记忆页使用「智能清理」一键处理。',
      };
    }
    return outcome;
  }
  if (!correct && tool.name !== 'memory_forget' ||
      !['cognition', 'entity', 'relationship', 'event', ...(correct ? [] : ['evidence'])].includes(args.kind) ||
      typeof args.id === 'string' === false || !/^[A-Za-z0-9._:-]{1,512}$/.test(args.id) ||
      Object.keys(args).some(key => !['kind', 'id', 'expectedWorldRevision', ...(correct ? ['text', 'sourceQuote'] : [])].includes(key))) {
    throw failure('MEMORY_REQUEST_INVALID');
  }
  const pathname = `/personal/v1/memory/${args.kind === 'evidence' ? 'evidence' : 'items/' + args.kind}/${args.id}${correct ? '/correct' : ''}`;
  // Reuse Core's established command, validation, conflict and receipt path.
  // Retain the user's original conversation; Core deletes the memory sources.
  const result = await handlePersonalMemoryHttp({ manager, ownerId, pathname,
    url: new URL(pathname, 'http://memory'), request: { method: correct ? 'POST' : 'DELETE' },
    readJson: async () => ({ requestId: tool.requestId, expectedWorldRevision: args.expectedWorldRevision,
      ...(correct ? { text: args.text } : {}) }),
  });
  return result.body;
}
