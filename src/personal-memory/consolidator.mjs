/**
 * Idle-time autonomous memory consolidation & forgetting service.
 * Only runs inside configured idle windows when zero active conversations are running:
 * polishes colloquial wording, merges same-topic duplicates with version history,
 * softly archives noise/expired fragments (archiveOnly by default), updates decay stats,
 * and refreshes personal portrait (strictly excluding secrets).
 */
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { durableWrite } from '../personal-access/store.mjs';
import { ensurePrivateDirectory, ensurePrivateFile } from '../private-host-storage.mjs';
import { assessMemoryQuality } from './quality-filter.mjs';
import { manualItemView } from './curated.mjs';

const MAX_LOGS = 30;
const MIN_AUTO_INTERVAL_MS = 6 * 3600_000; // at most once per 6 hours automatically
const IDLE_30M_MS = 30 * 60_000;
const ALLOWED_WINDOWS = new Set(['night_02_05', 'night_23_06', 'idle_30m']);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function tokenizeForSimilarity(text) {
  const clean = String(text ?? '').normalize('NFKC').toLocaleLowerCase()
    .replace(/[\s，。！？,.!?、；;：:（）()【】\[\]《》「」“”"'`~～·\-—/]+/g, '');
  const grams = new Set();
  for (let i = 0; i + 2 <= clean.length; i++) grams.add(clean.slice(i, i + 2));
  return { clean, grams };
}

function areNearDuplicateTexts(aText, bText) {
  const a = tokenizeForSimilarity(aText);
  const b = tokenizeForSimilarity(bText);
  if (!a.clean || !b.clean) return false;
  if (a.clean === b.clean) return true;
  if (a.clean.length >= 8 && b.clean.length >= 8 && (a.clean.includes(b.clean) || b.clean.includes(a.clean))) {
    return true;
  }
  if (!a.grams.size || !b.grams.size) return false;
  let inter = 0;
  for (const g of a.grams) if (b.grams.has(g)) inter++;
  const union = a.grams.size + b.grams.size - inter;
  return union > 0 && (inter / union) >= 0.52;
}

export function defaultConsolidationConfig() {
  return {
    enabled: true,
    windowMode: 'idle_30m',
    autoPolish: true,
    autoMerge: true,
    autoCleanNoise: true,
    archiveOnly: true,
  };
}

function sanitizeConfig(raw) {
  const base = defaultConsolidationConfig();
  if (!isObject(raw)) return base;
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled,
    windowMode: ALLOWED_WINDOWS.has(raw.windowMode) ? raw.windowMode : base.windowMode,
    autoPolish: typeof raw.autoPolish === 'boolean' ? raw.autoPolish : base.autoPolish,
    autoMerge: typeof raw.autoMerge === 'boolean' ? raw.autoMerge : base.autoMerge,
    autoCleanNoise: typeof raw.autoCleanNoise === 'boolean' ? raw.autoCleanNoise : base.autoCleanNoise,
    archiveOnly: typeof raw.archiveOnly === 'boolean' ? raw.archiveOnly : base.archiveOnly,
  };
}

function sanitizeLogs(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(entry => isObject(entry) && typeof entry.summary === 'string' && entry.summary.trim())
    .map(entry => ({
      id: typeof entry.id === 'string' ? entry.id : `cons-${randomUUID()}`,
      at: typeof entry.at === 'string' ? entry.at : new Date().toISOString(),
      trigger: entry.trigger === 'manual' ? 'manual' : 'idle',
      summary: entry.summary.trim().slice(0, 220),
      stats: isObject(entry.stats) ? {
        scanned: Number(entry.stats.scanned) || 0,
        polished: Number(entry.stats.polished) || 0,
        merged: Number(entry.stats.merged) || 0,
        archived: Number(entry.stats.archived) || 0,
        dormant: Number(entry.stats.dormant) || 0,
        portraitRefreshed: entry.stats.portraitRefreshed === true,
      } : null,
    }))
    .slice(-MAX_LOGS);
}

function emptyState() {
  return {
    version: 1,
    config: defaultConsolidationConfig(),
    lastRunAt: null,
    logs: [],
  };
}

function sanitizeState(raw) {
  if (!isObject(raw)) return emptyState();
  return {
    version: 1,
    config: sanitizeConfig(raw.config),
    lastRunAt: typeof raw.lastRunAt === 'string' && Number.isFinite(Date.parse(raw.lastRunAt)) ? raw.lastRunAt : null,
    logs: sanitizeLogs(raw.logs),
  };
}

export function isInConsolidationWindow(config, { nowMs = Date.now(), lastActivityMs = 0, hasActiveRun = false } = {}) {
  if (!config?.enabled || hasActiveRun) return false;
  const dt = new Date(nowMs);
  const hour = dt.getHours();
  const min = dt.getMinutes();
  if (config.windowMode === 'night_02_05') {
    return hour >= 2 && hour < 5;
  }
  if (config.windowMode === 'night_23_06') {
    return (hour === 23 && min >= 30) || hour < 6;
  }
  // idle_30m: quiet for at least 30 minutes
  return !lastActivityMs || (nowMs - lastActivityMs >= IDLE_30M_MS);
}

export function createMemoryConsolidator({
  root,
  curated,
  listAutoItems = async () => [],
  refreshPortrait = async () => null,
  enqueueCleanup = null,
  pruneTimelineNoise = null,
  isOwnerIdle = null,
  nowFn = () => Date.now(),
}) {
  const queues = new Map();
  const activeRuns = new Map();
  let timer = null;
  let closed = false;

  const filePath = ownerId => path.join(root, 'accounts', ownerId, 'memory-home', 'consolidation.json');
  const serial = (ownerId, fn) => {
    const work = (queues.get(ownerId) ?? Promise.resolve()).catch(() => {}).then(fn);
    queues.set(ownerId, work.catch(() => {}));
    return work;
  };

  async function read(ownerId) {
    const file = filePath(ownerId);
    try {
      await ensurePrivateFile(file);
      return sanitizeState(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyState();
      throw error;
    }
  }

  async function write(ownerId, state) {
    const file = filePath(ownerId);
    await ensurePrivateDirectory(path.dirname(file));
    await durableWrite(file, state);
    return state;
  }

  async function update(ownerId, mutator) {
    return serial(ownerId, async () => {
      const state = await read(ownerId);
      const res = await mutator(state);
      await write(ownerId, state);
      return res;
    });
  }

  async function getState(ownerId) {
    const state = await serial(ownerId, () => read(ownerId));
    return {
      ...state,
      running: activeRuns.has(ownerId),
    };
  }

  async function updateConfig(ownerId, patch = {}) {
    return update(ownerId, state => {
      state.config = sanitizeConfig({ ...state.config, ...patch });
      return { ...state, running: activeRuns.has(ownerId) };
    });
  }

  async function runNow(ownerId, { manual = false } = {}) {
    if (closed) return { skipped: true, reason: 'closing' };
    if (activeRuns.has(ownerId)) return activeRuns.get(ownerId);

    const work = (async () => {
      const state = await serial(ownerId, () => read(ownerId));
      const cfg = state.config;
      const nowMs = nowFn();
      const nowIso = new Date(nowMs).toISOString();

      let scanned = 0;
      let polished = 0;
      let merged = 0;
      let archived = 0;
      let dormant = 0;
      let portraitRefreshed = false;

      const storeBefore = await curated.read(ownerId);
      const manualViews = storeBefore.manualItems.map(row => manualItemView(row, nowMs));
      const autoViews = await listAutoItems(ownerId, storeBefore, nowMs).catch(() => []);
      scanned = manualViews.length + autoViews.length;

      // 1. Auto-polish colloquial wording where quality-filter provides a clean rewrite.
      if (cfg.autoPolish) {
        for (const item of manualViews) {
          if (item.pinned || item.lifecycle?.mutedAt || item.expired) continue;
          const verdict = assessMemoryQuality(item);
          if (verdict.suspect && verdict.suggestedText && verdict.suggestedText !== item.text) {
            await curated.updateManual(ownerId, item.id, {
              text: verdict.suggestedText,
              agentNote: '空闲整理已润色口语表达',
            }).catch(() => {});
            polished++;
          }
        }
        for (const item of autoViews) {
          if (item.pinned || item.lifecycle?.mutedAt || item.expired) continue;
          const verdict = assessMemoryQuality(item);
          if (verdict.suspect && verdict.suggestedText && verdict.suggestedText !== item.text) {
            await curated.annotateAuto(ownerId, item.kind, item.id, {
              editedText: verdict.suggestedText,
              agentNote: '空闲整理已润色口语表达',
            }).catch(() => {});
            polished++;
          }
        }
      }

      // 2. Auto-merge unpinned duplicate manual memories sharing the exact same concrete topicKey.
      if (cfg.autoMerge) {
        const refreshedStore = await curated.read(ownerId);
        const byTopic = new Map();
        for (const row of refreshedStore.manualItems) {
          const view = manualItemView(row, nowMs);
          if (view.pinned || view.lifecycle?.mutedAt || view.expired) continue;
          if (!view.topicKey || view.topicKey.endsWith(':general')) continue;
          const bucket = byTopic.get(view.topicKey) ?? [];
          bucket.push(view);
          byTopic.set(view.topicKey, bucket);
        }
        for (const bucket of byTopic.values()) {
          if (bucket.length < 2) continue;
          bucket.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
          const kept = [];
          for (const candidate of bucket) {
            const match = kept.find(k => areNearDuplicateTexts(k.text, candidate.text));
            if (match && !candidate.secret && !match.secret) {
              const res = await curated.mergeManualDuplicate(ownerId, {
                targetId: match.id,
                duplicateId: candidate.id,
                reason: 'auto_merged',
              }, nowMs).catch(() => null);
              if (res) merged++;
            } else {
              kept.push(candidate);
            }
          }
        }
      }

      // 3. Auto-clean pure noise & expired fragments (archiveOnly by default -> soft mute/dormant).
      if (cfg.autoCleanNoise) {
        const refreshedStore = await curated.read(ownerId);
        const autoCleanupBatch = [];
        for (const row of refreshedStore.manualItems) {
          const item = manualItemView(row, nowMs);
          if (item.pinned || item.lifecycle?.mutedAt) continue;
          const verdict = assessMemoryQuality(item);
          const isPureNoise = verdict.suspect && !verdict.suggestedText;
          if (!isPureNoise && !item.expired) continue;
          if (cfg.archiveOnly) {
            await curated.updateManual(ownerId, item.id, {
              muted: true,
              agentNote: item.expired ? '超过有效期已归档休眠' : '空闲整理已归档碎片',
            }).catch(() => {});
            archived++;
          } else {
            await curated.deleteManual(ownerId, item.id).catch(() => {});
            archived++;
          }
        }
        for (const item of autoViews) {
          if (item.pinned || item.lifecycle?.mutedAt) continue;
          const verdict = assessMemoryQuality(item);
          const isPureNoise = verdict.suspect && !verdict.suggestedText;
          if (!isPureNoise && !item.expired) continue;
          if (cfg.archiveOnly) {
            await curated.annotateAuto(ownerId, item.kind, item.id, {
              muted: true,
              agentNote: item.expired ? '超过有效期已归档休眠' : '空闲整理已归档碎片',
            }).catch(() => {});
            archived++;
          } else {
            autoCleanupBatch.push({
              kind: item.kind,
              id: item.id,
              textPreview: String(item.text ?? '').slice(0, 100),
              reason: verdict.reason || '空闲整理清理碎片',
            });
          }
        }
        if (autoCleanupBatch.length && typeof enqueueCleanup === 'function') {
          await enqueueCleanup(ownerId, autoCleanupBatch).catch(() => {});
          archived += autoCleanupBatch.length;
        }
        if (typeof pruneTimelineNoise === 'function') {
          const pruned = await pruneTimelineNoise(ownerId).catch(() => ({ removed: 0 }));
          if (pruned?.removed > 0) archived += pruned.removed;
        }
      }

      // 4. Count naturally faded dormant items after consolidation.
      const finalStore = await curated.read(ownerId);
      const finalAuto = await listAutoItems(ownerId, finalStore, nowMs).catch(() => []);
      const allFinal = [
        ...finalStore.manualItems.map(row => manualItemView(row, nowMs)),
        ...finalAuto,
      ];
      dormant = allFinal.filter(item => item.retentionStage === 'dormant').length;

      // 5. Refresh personal portrait if anything changed, triggered manually, or portrait is empty (never overrides manual portrait unless forced).
      if (manual || polished > 0 || merged > 0 || archived > 0 || !finalStore.portrait?.bullets?.length) {
        const refreshed = await refreshPortrait(ownerId, { force: manual && !finalStore.portrait?.manual }).catch(() => null);
        if (refreshed?.bullets) portraitRefreshed = true;
      }

      const parts = [];
      if (polished > 0) parts.push(`润色 ${polished} 条表达`);
      if (merged > 0) parts.push(`合并 ${merged} 组同主题`);
      if (archived > 0) parts.push(cfg.archiveOnly ? `归档 ${archived} 条碎片` : `清理 ${archived} 条碎片`);
      if (portraitRefreshed) parts.push('已更新画像');
      const summary = parts.length
        ? parts.join(' · ')
        : `已巡检 ${scanned} 条记忆，当前状态整洁（${dormant} 条处于边界休眠）`;

      const report = {
        id: `cons-${randomUUID()}`,
        at: nowIso,
        trigger: manual ? 'manual' : 'idle',
        summary,
        stats: { scanned, polished, merged, archived, dormant, portraitRefreshed },
      };

      const nextState = await update(ownerId, s => {
        s.lastRunAt = nowIso;
        s.logs = [...s.logs, report].slice(-MAX_LOGS);
        return s;
      });

      return {
        report,
        consolidation: { ...nextState, running: false },
      };
    })().finally(() => {
      if (activeRuns.get(ownerId) === work) activeRuns.delete(ownerId);
    });

    activeRuns.set(ownerId, work);
    return work;
  }

  async function maybeRunIdleForOwner(ownerId) {
    if (closed || activeRuns.has(ownerId)) return { ran: false };
    const state = await serial(ownerId, () => read(ownerId));
    if (!state.config.enabled) return { ran: false, reason: 'disabled' };
    const nowMs = nowFn();
    if (state.lastRunAt && nowMs - Date.parse(state.lastRunAt) < MIN_AUTO_INTERVAL_MS) {
      return { ran: false, reason: 'recent' };
    }
    const idleInfo = typeof isOwnerIdle === 'function'
      ? await Promise.resolve(isOwnerIdle(ownerId)).catch(() => ({ hasActiveRun: true, lastActivityMs: nowMs }))
      : { hasActiveRun: false, lastActivityMs: 0 };
    if (!isInConsolidationWindow(state.config, {
      nowMs,
      lastActivityMs: idleInfo?.lastActivityMs ?? 0,
      hasActiveRun: idleInfo?.hasActiveRun === true,
    })) {
      return { ran: false, reason: 'outside_window' };
    }
    const res = await runNow(ownerId, { manual: false });
    return { ran: true, ...res };
  }

  function startScheduler(getOwnerIds, intervalMs = 15 * 60_000) {
    if (timer || closed || typeof getOwnerIds !== 'function') return;
    timer = setInterval(async () => {
      if (closed) return;
      const owners = await Promise.resolve(getOwnerIds()).catch(() => []);
      for (const ownerId of owners ?? []) {
        if (closed) break;
        await maybeRunIdleForOwner(ownerId).catch(() => {});
      }
    }, Math.max(60_000, intervalMs));
    timer.unref?.();
  }

  async function clearOwner(ownerId) {
    await activeRuns.get(ownerId)?.catch(() => {});
    await serial(ownerId, () => rm(filePath(ownerId), { force: true }).catch(() => {}));
  }

  async function close() {
    closed = true;
    if (timer) { clearTimeout(timer); clearInterval(timer); timer = null; }
    await Promise.allSettled([...activeRuns.values()]);
  }

  return {
    getState,
    updateConfig,
    runNow,
    maybeRunIdleForOwner,
    startScheduler,
    clearOwner,
    close,
  };
}
