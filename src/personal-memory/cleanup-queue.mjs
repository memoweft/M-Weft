/** Per-owner durable batch cleanup & retry queue for memory deletions and approval-held actions. */
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { durableWrite } from '../personal-access/store.mjs';
import { ensurePrivateDirectory, ensurePrivateFile } from '../private-host-storage.mjs';
import { maskSecretText } from './retention.mjs';

const MAX_QUEUE_ITEMS = 200;
const MAX_ATTEMPTS = 5;
const RETRY_DELAYS_MS = [3_000, 8_000, 20_000, 45_000, 90_000];
const ALLOWED_KINDS = new Set(['manual', 'cognition', 'entity', 'relationship', 'event', 'evidence', 'episode']);
const RETRYABLE_CODES = new Set([
  'MEMORY_BUSY',
  'MEMORY_FORMATION_PENDING',
  'MEMORY_REVISION_CHANGED',
  'MEMORY_TIMEOUT',
  'MEMORY_UNAVAILABLE',
  'MEMORY_PROCESS_UNAVAILABLE',
  'MEMORY_MODEL_UNAVAILABLE',
  'MEMORY_CLEANUP_PENDING',
  'SERVICE_UNAVAILABLE',
]);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const failure = (code, status = 400) => Object.assign(new Error(code), { code, status });

const REASON_MESSAGES = {
  MEMORY_BUSY: '记忆服务正忙，已自动排队重试。',
  MEMORY_FORMATION_PENDING: '刚完成的对话还在整理，稍后自动重试删除。',
  MEMORY_REVISION_CHANGED: '记忆版本刚更新，稍后自动重新核对并删除。',
  MEMORY_DELETE_CONFLICT: '该条记忆与其他未删除内容共用来源，未强行删除，请在记忆页单独核对。',
  MEMORY_FORGET_INCOMPLETE: '关联来源包含其他需保留的记忆，暂无法自动整条清除。',
  MEMORY_UNAVAILABLE: '记忆服务暂不可用，恢复后自动重试。',
  MEMORY_MODEL_UNAVAILABLE: '记忆处理模型暂不可用，请检查模型设置后重试。',
  APPROVAL_NO_ANSWERER: '当前会话启用了审批但没有活跃审批窗口，已转入记忆页待确认队列。',
  NOT_FOUND: '目标记忆已不存在，视作已清理。',
  INVALID_REQUEST: '目标参数无效。',
};

export function cleanupReasonMessage(code, fallback = '') {
  if (typeof fallback === 'string' && fallback.trim()) return fallback.trim().slice(0, 240);
  return REASON_MESSAGES[code] ?? '清理暂未完成，可点击重试或前往记忆页单独处理。';
}

function emptyQueue() {
  return { version: 1, items: [] };
}

function sanitizeQueue(raw) {
  if (!isObject(raw) || !Array.isArray(raw.items)) return emptyQueue();
  const items = [];
  for (const row of raw.items) {
    if (!isObject(row) || typeof row.id !== 'string' || !ALLOWED_KINDS.has(row.kind) || typeof row.targetId !== 'string' || !row.targetId) {
      continue;
    }
    const status = ['queued', 'running', 'awaiting_approval', 'succeeded', 'failed_retryable', 'failed_terminal'].includes(row.status)
      ? (row.status === 'running' ? 'queued' : row.status)
      : 'queued';
    items.push({
      id: row.id,
      batchId: typeof row.batchId === 'string' && row.batchId ? row.batchId : row.id,
      kind: row.kind,
      targetId: row.targetId,
      textPreview: typeof row.textPreview === 'string' ? maskSecretText(row.textPreview).text.slice(0, 120) : '',
      reason: typeof row.reason === 'string' ? row.reason.slice(0, 160) : '',
      deleteConversationSnippets: row.deleteConversationSnippets === true,
      status,
      attempts: Number.isSafeInteger(row.attempts) && row.attempts >= 0 ? row.attempts : 0,
      maxAttempts: Number.isSafeInteger(row.maxAttempts) && row.maxAttempts >= 1 ? row.maxAttempts : MAX_ATTEMPTS,
      lastErrorCode: typeof row.lastErrorCode === 'string' ? row.lastErrorCode : null,
      lastErrorMessage: typeof row.lastErrorMessage === 'string' ? row.lastErrorMessage.slice(0, 240) : null,
      nextRetryAt: typeof row.nextRetryAt === 'string' ? row.nextRetryAt : null,
      source: typeof row.source === 'string' ? row.source : 'user',
      createdAt: typeof row.createdAt === 'string' ? row.createdAt : new Date().toISOString(),
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : new Date().toISOString(),
      completedAt: typeof row.completedAt === 'string' ? row.completedAt : null,
    });
  }
  return { version: 1, items: items.slice(-MAX_QUEUE_ITEMS) };
}

export function summarizeCleanupQueue(items = []) {
  const summary = {
    total: items.length,
    queued: 0,
    running: 0,
    awaitingApproval: 0,
    failedRetryable: 0,
    failedTerminal: 0,
    succeeded: 0,
  };
  for (const row of items) {
    if (row.status === 'queued') summary.queued++;
    else if (row.status === 'running') summary.running++;
    else if (row.status === 'awaiting_approval') summary.awaitingApproval++;
    else if (row.status === 'failed_retryable') summary.failedRetryable++;
    else if (row.status === 'failed_terminal') summary.failedTerminal++;
    else if (row.status === 'succeeded') summary.succeeded++;
  }
  return summary;
}

export function createMemoryCleanupQueue({ root, executeItem, onChanged = () => {} }) {
  const serialQueues = new Map();
  const activeDrains = new Map();
  const retryTimers = new Map();
  let closed = false;

  const filePath = ownerId => path.join(root, 'accounts', ownerId, 'memory-home', 'cleanup-queue.json');
  const serial = (ownerId, fn) => {
    const work = (serialQueues.get(ownerId) ?? Promise.resolve()).catch(() => {}).then(fn);
    serialQueues.set(ownerId, work.catch(() => {}));
    return work;
  };

  async function read(ownerId) {
    const file = filePath(ownerId);
    try {
      await ensurePrivateFile(file);
      return sanitizeQueue(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyQueue();
      throw error;
    }
  }

  async function write(ownerId, data) {
    const file = filePath(ownerId);
    await ensurePrivateDirectory(path.dirname(file));
    await durableWrite(file, data);
    return data;
  }

  async function update(ownerId, mutator) {
    return serial(ownerId, async () => {
      const data = await read(ownerId);
      const result = await mutator(data);
      await write(ownerId, data);
      return result;
    });
  }

  function scheduleTimer(ownerId, delayMs) {
    if (closed) return;
    if (retryTimers.has(ownerId)) clearTimeout(retryTimers.get(ownerId));
    const timer = setTimeout(() => {
      if (retryTimers.get(ownerId) === timer) retryTimers.delete(ownerId);
      void drain(ownerId).catch(() => {});
    }, Math.max(250, delayMs));
    timer.unref?.();
    retryTimers.set(ownerId, timer);
  }

  function drain(ownerId) {
    if (closed) return Promise.resolve();
    if (activeDrains.has(ownerId)) return activeDrains.get(ownerId);
    const work = (async () => {
      while (!closed) {
        const now = Date.now();
        const picked = await update(ownerId, data => {
          const next = data.items.find(row =>
            row.status === 'queued' ||
            (row.status === 'failed_retryable' && (!row.nextRetryAt || Date.parse(row.nextRetryAt) <= now)));
          if (!next) return null;
          next.status = 'running';
          next.attempts += 1;
          next.updatedAt = new Date().toISOString();
          return { ...next };
        });
        if (!picked) break;

        let outcome;
        try {
          outcome = await executeItem(ownerId, picked);
        } catch (error) {
          outcome = {
            ok: false,
            code: error?.code ?? 'MEMORY_UNAVAILABLE',
            message: cleanupReasonMessage(error?.code, error?.message),
          };
        }

        await update(ownerId, data => {
          const row = data.items.find(item => item.id === picked.id);
          if (!row) return;
          const finishedAt = new Date().toISOString();
          row.updatedAt = finishedAt;
          if (outcome?.ok === true || outcome?.code === 'NOT_FOUND' || outcome?.code === 'world_item_not_found') {
            row.status = 'succeeded';
            row.completedAt = finishedAt;
            row.lastErrorCode = null;
            row.lastErrorMessage = null;
            row.nextRetryAt = null;
            if (row.textPreview) {
              row.textPreview = maskSecretText(row.textPreview).text.slice(0, 80);
            }
          } else if (outcome?.requireApproval === true) {
            row.status = 'awaiting_approval';
            row.lastErrorCode = outcome.code ?? 'APPROVAL_NO_ANSWERER';
            row.lastErrorMessage = cleanupReasonMessage(row.lastErrorCode, outcome.message);
            row.nextRetryAt = null;
          } else {
            const code = outcome?.code ?? 'MEMORY_UNAVAILABLE';
            const canRetry = RETRYABLE_CODES.has(code) && row.attempts < row.maxAttempts;
            row.lastErrorCode = code;
            row.lastErrorMessage = cleanupReasonMessage(code, outcome?.message);
            if (canRetry) {
              const delay = RETRY_DELAYS_MS[Math.min(row.attempts - 1, RETRY_DELAYS_MS.length - 1)];
              row.status = 'failed_retryable';
              row.nextRetryAt = new Date(Date.now() + delay).toISOString();
            } else {
              row.status = 'failed_terminal';
              row.nextRetryAt = null;
            }
          }
        });
        try { onChanged(ownerId); } catch {}
      }

      const state = await serial(ownerId, () => read(ownerId));
      const nextDue = state.items
        .filter(row => row.status === 'failed_retryable' && row.nextRetryAt)
        .map(row => Date.parse(row.nextRetryAt))
        .filter(Number.isFinite)
        .sort((a, b) => a - b)[0];
      if (Number.isFinite(nextDue) && !closed) {
        scheduleTimer(ownerId, Math.max(500, nextDue - Date.now()));
      }
    })().finally(() => {
      if (activeDrains.get(ownerId) === work) activeDrains.delete(ownerId);
    });
    activeDrains.set(ownerId, work);
    return work;
  }

  return {
    async list(ownerId) {
      const data = await serial(ownerId, () => read(ownerId));
      return { items: data.items, summary: summarizeCleanupQueue(data.items) };
    },
    async summary(ownerId) {
      const data = await serial(ownerId, () => read(ownerId));
      return summarizeCleanupQueue(data.items);
    },
    async enqueue(ownerId, { items = [], source = 'user', requireApproval = false, deleteConversationSnippets = false, reason = '' } = {}) {
      if (!Array.isArray(items) || !items.length) throw failure('INVALID_REQUEST');
      const batchId = `cq-batch-${randomUUID()}`;
      const result = await update(ownerId, data => {
        const now = new Date().toISOString();
        const added = [];
        const skipped = [];
        // Prune oldest completed items if nearing capacity.
        if (data.items.length + items.length > MAX_QUEUE_ITEMS) {
          data.items = data.items.filter(row => row.status !== 'succeeded').slice(-(MAX_QUEUE_ITEMS - items.length));
        }
        for (const raw of items) {
          if (!isObject(raw) || !ALLOWED_KINDS.has(raw.kind) || typeof raw.id !== 'string' || !raw.id.trim()) {
            skipped.push({ kind: raw?.kind ?? 'unknown', id: raw?.id ?? '', reason: 'INVALID_REQUEST' });
            continue;
          }
          const targetId = raw.id.trim();
          const existing = data.items.find(row =>
            row.kind === raw.kind && row.targetId === targetId &&
            ['queued', 'running', 'awaiting_approval', 'failed_retryable'].includes(row.status));
          if (existing) {
            if (!requireApproval && existing.status === 'awaiting_approval') {
              existing.status = 'queued';
              existing.updatedAt = now;
            }
            added.push(existing);
            continue;
          }
          const entry = {
            id: `cq-${randomUUID()}`,
            batchId,
            kind: raw.kind,
            targetId,
            textPreview: typeof raw.textPreview === 'string' ? maskSecretText(raw.textPreview.trim()).text.slice(0, 120) : '',
            reason: typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim().slice(0, 160) : String(reason || '').slice(0, 160),
            deleteConversationSnippets: raw.deleteConversationSnippets === true || deleteConversationSnippets === true,
            status: requireApproval ? 'awaiting_approval' : 'queued',
            attempts: 0,
            maxAttempts: MAX_ATTEMPTS,
            lastErrorCode: requireApproval ? 'APPROVAL_NO_ANSWERER' : null,
            lastErrorMessage: requireApproval ? cleanupReasonMessage('APPROVAL_NO_ANSWERER') : null,
            nextRetryAt: null,
            source,
            createdAt: now,
            updatedAt: now,
            completedAt: null,
          };
          data.items.push(entry);
          added.push(entry);
        }
        return { batchId, added, skipped, items: data.items, summary: summarizeCleanupQueue(data.items) };
      });
      if (!requireApproval && result.added.some(row => row.status === 'queued')) {
        void drain(ownerId).catch(() => {});
      }
      return result;
    },
    async approve(ownerId, { ids = null } = {}) {
      const idSet = Array.isArray(ids) && ids.length ? new Set(ids) : null;
      const res = await update(ownerId, data => {
        const now = new Date().toISOString();
        let approved = 0;
        for (const row of data.items) {
          if (row.status !== 'awaiting_approval') continue;
          if (idSet && !idSet.has(row.id)) continue;
          row.status = 'queued';
          row.lastErrorCode = null;
          row.lastErrorMessage = null;
          row.nextRetryAt = null;
          row.updatedAt = now;
          approved++;
        }
        return { approved, items: data.items, summary: summarizeCleanupQueue(data.items) };
      });
      if (res.approved > 0) void drain(ownerId).catch(() => {});
      return res;
    },
    async retryFailed(ownerId, { ids = null } = {}) {
      const idSet = Array.isArray(ids) && ids.length ? new Set(ids) : null;
      const res = await update(ownerId, data => {
        const now = new Date().toISOString();
        let retried = 0;
        for (const row of data.items) {
          if (!['failed_retryable', 'failed_terminal'].includes(row.status)) continue;
          if (idSet && !idSet.has(row.id)) continue;
          row.status = 'queued';
          row.attempts = 0;
          row.nextRetryAt = null;
          row.updatedAt = now;
          retried++;
        }
        return { retried, items: data.items, summary: summarizeCleanupQueue(data.items) };
      });
      if (res.retried > 0) void drain(ownerId).catch(() => {});
      return res;
    },
    async remove(ownerId, { ids = [] } = {}) {
      const idSet = new Set(Array.isArray(ids) ? ids : []);
      return update(ownerId, data => {
        const before = data.items.length;
        data.items = data.items.filter(row => !idSet.has(row.id) || row.status === 'running');
        return { removed: before - data.items.length, items: data.items, summary: summarizeCleanupQueue(data.items) };
      });
    },
    async clearCompleted(ownerId) {
      return update(ownerId, data => {
        const before = data.items.length;
        data.items = data.items.filter(row => row.status !== 'succeeded');
        return { cleared: before - data.items.length, items: data.items, summary: summarizeCleanupQueue(data.items) };
      });
    },
    async clearOwner(ownerId) {
      if (retryTimers.has(ownerId)) { clearTimeout(retryTimers.get(ownerId)); retryTimers.delete(ownerId); }
      await activeDrains.get(ownerId)?.catch(() => {});
      await serial(ownerId, () => rm(filePath(ownerId), { force: true }).catch(() => {}));
    },
    drain,
    async close() {
      closed = true;
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      await Promise.allSettled([...activeDrains.values()]);
    },
  };
}
