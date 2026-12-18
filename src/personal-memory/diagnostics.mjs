/** Structured, user-readable capability diagnostics for the memory subsystem. */

export function buildMemoryDiagnostics(status, extras = {}) {
  if (!status || typeof status !== 'object') return [];
  const diagnostics = [];
  const caps = status.capabilities ?? {};
  const queueSummary = extras.cleanupQueue ?? status.cleanupQueue ?? null;
  const blocked = Number(status.blockedBoundaryCount ?? 0);
  const pendingBoundaries = Number(status.pendingBoundaryCount ?? 0);
  const activePending = Math.max(0, pendingBoundaries - blocked);
  const pendingCleanupCount = Array.isArray(status.pendingCleanup) ? status.pendingCleanup.length : 0;
  const formationIssueCount = Array.isArray(status.formationIssues) ? status.formationIssues.length : 0;
  const failedFormationCount = Number(status.failedFormationCount ?? 0);

  if (status.state === 'disabled') {
    diagnostics.push({
      id: 'memory-disabled',
      capability: '长期记忆引擎',
      level: 'unavailable',
      reasonCode: 'MEMORY_DISABLED',
      reasonText: '这台电脑当前未启用内置记忆组件，无法跨对话记住或召回长期信息。',
      affectedCount: 0,
      recoveryText: '下载并安装完整版 M-Weft 后重启应用即可启用。',
      recoveryAction: 'open_downloads',
      recoveryLabel: '前往下载',
    });
    return diagnostics;
  }

  if (status.reasonCode === 'MEMORY_MODEL_UNAVAILABLE' || status.reasonCode === 'MEMORY_MODEL_WAITING') {
    const waiting = status.reasonCode === 'MEMORY_MODEL_WAITING';
    diagnostics.push({
      id: 'memory-model-route',
      capability: '记忆处理模型与自动注入',
      level: waiting ? 'degraded' : 'unavailable',
      reasonCode: status.reasonCode,
      reasonText: waiting
        ? '记忆后台模型正在切换或预热中，暂时无法自动整理新对话或注入长期记忆。'
        : '记忆处理模型未配置、凭证失效或暂时连不上，新对话整理与自动召回已暂停。',
      affectedCount: pendingBoundaries,
      recoveryText: waiting ? '稍等几秒自动就绪，或在设置中确认模型可用。' : '打开「模型设置」检查当前可用模型与接口连通性。',
      recoveryAction: 'open_model_settings',
      recoveryLabel: '检查模型设置',
    });
  } else if (status.state === 'unavailable') {
    diagnostics.push({
      id: 'memory-runtime-down',
      capability: '记忆存储引擎',
      level: 'unavailable',
      reasonCode: status.reasonCode ?? status.lastFailureCode ?? 'MEMORY_UNAVAILABLE',
      reasonText: '本地记忆后台进程暂未响应，普通聊天仍可正常保存。',
      affectedCount: pendingBoundaries,
      recoveryText: '点击「修复记忆」自动重启记忆组件，已有记忆不会丢失。',
      recoveryAction: 'repair_runtime',
      recoveryLabel: '修复记忆',
    });
  }

  if (blocked > 0) {
    diagnostics.push({
      id: 'blocked-boundaries',
      capability: '历史对话记忆整理与注入',
      level: 'blocked',
      reasonCode: 'MEMORY_BOUNDARY_BLOCKED',
      reasonText: `有 ${blocked} 条历史消息在整理时遇到来源冲突已暂停自动重试；未清理前会阻塞自动记忆注入。`,
      affectedCount: blocked,
      recoveryText: '可以跳过这些异常消息立即恢复记忆自动注入，或尝试重新整理。',
      recoveryAction: 'skip_blocked_boundaries',
      recoveryLabel: '跳过阻塞项并恢复',
      secondaryAction: 'retry_blocked_boundaries',
      secondaryLabel: '重试整理',
    });
  } else if (activePending > 0) {
    diagnostics.push({
      id: 'pending-boundaries',
      capability: '新对话记忆同步',
      level: 'degraded',
      reasonCode: 'MEMORY_BOUNDARY_PENDING',
      reasonText: `还有 ${activePending} 轮新对话在队列中等待整理，整理完成前模型暂不注入未落库片段。`,
      affectedCount: activePending,
      recoveryText: '可等待几秒自动完成，或点击立即触发同步。',
      recoveryAction: 'retry_blocked_boundaries',
      recoveryLabel: '立即同步',
    });
  }

  if (pendingCleanupCount > 0) {
    diagnostics.push({
      id: 'pending-storage-cleanup',
      capability: '遗忘后的本地存储清理',
      level: 'degraded',
      reasonCode: 'MEMORY_CLEANUP_PENDING',
      reasonText: `有 ${pendingCleanupCount} 条已删除记忆的本地存储/日志尚未完成收尾清理，期间会暂停记忆注入以防旧内容回流。`,
      affectedCount: pendingCleanupCount,
      recoveryText: '点击「重试清理」完成收尾即可恢复正常。',
      recoveryAction: 'retry_cleanup',
      recoveryLabel: '重试清理',
    });
  }

  if (formationIssueCount > 0 || failedFormationCount > 0) {
    const count = Math.max(formationIssueCount, failedFormationCount);
    diagnostics.push({
      id: 'formation-issues',
      capability: '对话记忆提炼',
      level: 'degraded',
      reasonCode: 'MEMORY_FORMATION_FAILED',
      reasonText: `有 ${count} 条对话内容未能成功提炼为记忆（可能因上游模型临时波动或格式异常）。`,
      affectedCount: count,
      recoveryText: '可在健康详情中查看原话并重试整理。',
      recoveryAction: 'open_health_popover',
      recoveryLabel: '查看待重试项',
    });
  }

  if (queueSummary?.awaitingApproval > 0) {
    diagnostics.push({
      id: 'cleanup-awaiting-approval',
      capability: '批量清理审批确认',
      level: 'blocked',
      reasonCode: 'APPROVAL_NO_ANSWERER',
      reasonText: `有 ${queueSummary.awaitingApproval} 条由助手发起的记忆清理任务，因当时缺少活跃审批窗口未直接执行，已安全转入待确认队列。`,
      affectedCount: queueSummary.awaitingApproval,
      recoveryText: '核对队列内容后点击「一键批准清理」即可在后台批量完成。',
      recoveryAction: 'approve_cleanup_queue',
      recoveryLabel: '批准并清理',
    });
  }

  const failedQueueCount = Number(queueSummary?.failedRetryable ?? 0) + Number(queueSummary?.failedTerminal ?? 0);
  if (failedQueueCount > 0) {
    diagnostics.push({
      id: 'cleanup-queue-failed',
      capability: '批量记忆清理队列',
      level: 'degraded',
      reasonCode: 'MEMORY_CLEANUP_QUEUE_FAILED',
      reasonText: `批量清理队列中有 ${failedQueueCount} 条删除项暂未成功（可能因共用来源或服务正忙）。`,
      affectedCount: failedQueueCount,
      recoveryText: '点击「重试失败项」重新执行，或在队列中查看逐条原因。',
      recoveryAction: 'retry_cleanup_queue',
      recoveryLabel: '重试失败项',
    });
  }

  if (status.state !== 'unavailable' && (caps.deleteWorldItem === false || caps.correct === false)) {
    const missing = [];
    if (caps.correct === false) missing.push('纠正记忆');
    if (caps.deleteWorldItem === false) missing.push('删除记忆');
    diagnostics.push({
      id: 'core-capabilities-missing',
      capability: `记忆写操作（${missing.join(' / ')}）`,
      level: 'degraded',
      reasonCode: 'MEMORY_ACTION_UNSUPPORTED',
      reasonText: `当前运行的记忆核心未开放 ${missing.join('、')} 能力，可能是组件版本偏旧或启动未完全就绪。`,
      affectedCount: missing.length,
      recoveryText: '点击「修复记忆」重启组件，或升级到最新版 M-Weft。',
      recoveryAction: 'repair_runtime',
      recoveryLabel: '修复记忆',
    });
  }

  return diagnostics;
}
