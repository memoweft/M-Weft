import { randomUUID } from 'node:crypto';
import { memoryItemsFormedInWindow } from './world-projection.mjs';
import { manualItemView } from './curated.mjs';
import { evaluateMemoryWriteGate } from './quality-filter.mjs';
import { buildMemoryLinks, computeCompanionStats, maskSecretText } from './retention.mjs';
const KINDS = new Set(['cognition', 'entity', 'relationship', 'event']);
const ALL_EDITABLE_KINDS = new Set(['manual', 'episode', 'cognition', 'entity', 'relationship', 'event']);
const CONTEXT_KINDS = new Set(['interaction_commitment', 'interaction_context', 'evidence_context']);
const FORGET_SCOPE = /^forget-scope-v1:[a-f0-9]{64}$/;
const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const ITEM_ID = /^[A-Za-z0-9._:-]{1,512}$/;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_SNAPSHOT_ITEMS = 5_000;
const MAX_DETAIL_BYTES = 256 * 1024;

const failure = (code, status = 400) => Object.assign(new Error(code), { code, status });
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, allowed, required = []) => {
  if (!record(value) || Object.keys(value).some((key) => !allowed.includes(key)) ||
      required.some((key) => !Object.hasOwn(value, key))) throw failure('INVALID_REQUEST');
};
const bounded = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';
const safeNumber = (value) => Number.isSafeInteger(value) && value >= 0;
export const canonicalMemoryPathname = (pathname) => {
  if (typeof pathname !== 'string' || !pathname.startsWith('/personal/v1/memory/')) return null;
  if (!pathname.includes('%')) return pathname;
  if (/%(?:2f|5c)/i.test(pathname)) return null;
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (!decoded.startsWith('/personal/v1/memory/') || decoded.includes('%') || decoded.includes('\\') ||
      decoded.split('/').some((segment) => segment === '.' || segment === '..')) return null;
  return decoded;
};
async function ownerQuery(manager, ownerId, method, params) {
  try { return await manager.query(ownerId, method, params); }
  catch (cause) {
    if (['world_item_not_found', 'evidence_not_found'].includes(cause?.code)) throw failure('NOT_FOUND', 404);
    if (cause?.code === 'formation_in_progress') throw failure('MEMORY_FORMATION_PENDING', 409);
    throw cause;
  }
}

export function forgetPreviewView(result) {
  if (!record(result) || !safeNumber(result.world_revision) || !Array.isArray(result.items) ||
      result.item_count !== result.items.length || !safeNumber(result.evidence_count) || !Array.isArray(result.evidence_ids))
    throw failure('MEMORY_RESPONSE_INVALID', 503);
  return { worldRevision: result.world_revision, itemCount: result.item_count, evidenceCount: result.evidence_count,
    ...(result.forget_scope !== undefined ? { forgetScope: checkedForgetScope(result.forget_scope) } : {}),
    evidenceIds: result.evidence_ids, items: result.items.map(item => {
      if (!(KINDS.has(item.object_kind) || CONTEXT_KINDS.has(item.object_kind)) || typeof item.item_id !== 'string' || typeof item.name !== 'string')
        throw failure('MEMORY_RESPONSE_INVALID', 503);
      return { kind: item.object_kind, id: item.item_id, text: item.name, itemType: item.item_type };
    }) };
}

function checkedForgetScope(value) {
  if (typeof value !== 'string' || !FORGET_SCOPE.test(value)) throw failure('INVALID_REQUEST');
  return value;
}

function itemView(value) {
  if (!record(value) || typeof value.item_id !== 'string' || !ITEM_ID.test(value.item_id) ||
      !KINDS.has(value.object_kind) || !record(value.value)) throw failure('MEMORY_RESPONSE_INVALID', 503);
  const text = bounded(value.value.content ?? value.value.canonical_name, 4_000);
  return { id: value.item_id, kind: value.object_kind, text,
    truncated: typeof (value.value.content ?? value.value.canonical_name) === 'string' &&
      (value.value.content ?? value.value.canonical_name).length > 4_000,
    currentState: value.current_state === 'current' ? 'current' : 'not_current',
    createdAt: bounded(value.created_at, 64), updatedAt: bounded(value.updated_at, 64),
    lifecycle: { invalidAt: value.lifecycle?.invalid_at ?? null,
      archivedAt: value.lifecycle?.archived_at ?? null, mutedAt: value.lifecycle?.muted_at ?? null },
    sourceCount: Array.isArray(value.provenance) ? value.provenance.length : 0 };
}

function cursor(value, ownerId, kind, query, revision) {
  if (!value) return 0;
  if (typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw failure('INVALID_REQUEST');
  }
  let parsed;
  try { parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); }
  catch { throw failure('INVALID_REQUEST'); }
  if (!record(parsed) || parsed.ownerId !== ownerId || parsed.kind !== kind ||
      parsed.query !== query || !safeNumber(parsed.offset) || !safeNumber(parsed.worldRevision)) {
    throw failure('INVALID_REQUEST');
  }
  if (parsed.worldRevision !== revision) throw failure('MEMORY_REVISION_CHANGED', 409);
  return parsed.offset;
}

function publicReceipt(value, requestId) {
  const receipt = value?.receipt ?? value;
  if (!record(receipt) || !['applied', 'no_change', 'revision_conflict', 'rejected'].includes(receipt.result_state) ||
      !safeNumber(receipt.after_revision) || typeof receipt.command_id !== 'string') {
    throw failure('MEMORY_RESPONSE_INVALID', 503);
  }
  const rawReason = receipt.rejection_code;
  const isDelete = ['delete_evidence', 'delete_world_item'].includes(value?.operation);
  const reasonCode = receipt.result_state === 'rejected'
    ? isDelete && ['forget_scope_changed', 'forget_scope_required'].includes(rawReason) ? 'MEMORY_REVISION_CHANGED'
      : isDelete && rawReason === 'formation_in_progress' ? 'MEMORY_FORMATION_PENDING'
      : isDelete && rawReason === 'source_origin_unrecoverable' ? 'MEMORY_SOURCE_UNRECOVERABLE'
      : isDelete && ['shared_source', 'source_evidence_shared', 'source_origin_reused',
        'world_item_has_dependents'].includes(rawReason) ? 'MEMORY_DELETE_CONFLICT'
        : isDelete && rawReason === 'source_provenance_missing' ? 'MEMORY_DELETE_SOURCE_UNKNOWN'
          : 'MEMORY_COMMAND_REJECTED'
    : undefined;
  const cleanup = receipt.storage_cleanup;
  const storageCleanup = record(cleanup) && ['complete', 'pending'].includes(cleanup.state) &&
    ['current_journal_committed', 'current_wal_truncated', 'wal_reader_busy',
      'checkpoint_pending', 'host_journal_cleanup_pending'].includes(cleanup.detail_code)
    ? { state: cleanup.state, detailCode: cleanup.detail_code } : undefined;
  return { commandId: receipt.command_id, requestId, state: receipt.result_state,
    worldRevision: receipt.after_revision, ...(reasonCode ? { reasonCode } : {}),
    ...(storageCleanup ? { storageCleanup } : {}) };
}

/** Authenticated owner has already been resolved by personal-access. */
export async function handlePersonalMemoryHttp({ manager, ownerId, request, pathname, url, readJson, beforeSubmit }) {
  const method = request.method;
  const path = canonicalMemoryPathname(pathname);
  if (path === null) throw failure('INVALID_REQUEST');
  const retryFormation = path.match(/^\/personal\/v1\/memory\/formation\/([^/]+)\/retry$/);
  if (method === 'POST' && retryFormation) {
    const body = await readJson(request);
    if (url.search) throw failure('INVALID_REQUEST');
    if (!record(body) || typeof body.requestId !== 'string' || !body.requestId.trim() || body.requestId.length > 128) throw failure('INVALID_REQUEST');
    return { status: 202, body: await manager.retryFormation(ownerId, retryFormation[1], body.requestId) };
  }
  if (method === 'GET' && path === '/personal/v1/memory/status') {
    if (url.search) throw failure('INVALID_REQUEST');
    return { status: 200, body: await manager.status(ownerId) };
  }
  if (method === 'GET' && path === '/personal/v1/memory/portrait') {
    if (url.search) throw failure('INVALID_REQUEST');
    if (typeof manager.generatePortrait !== 'function') throw failure('MEMORY_UNAVAILABLE', 503);
    return { status: 200, body: { portrait: await manager.generatePortrait(ownerId, { force: false }) } };
  }
  if (method === 'POST' && path === '/personal/v1/memory/portrait') {
    if (url.search) throw failure('INVALID_REQUEST');
    if (!manager.curated || typeof manager.generatePortrait !== 'function') throw failure('MEMORY_UNAVAILABLE', 503);
    const body = await readJson(request, 16 * 1024);
    keys(body, ['action', 'bullets'], ['action']);
    if (body.action === 'refresh') {
      return { status: 200, body: { portrait: await manager.generatePortrait(ownerId, { force: true }) } };
    }
    if (body.action === 'save') {
      if (!Array.isArray(body.bullets)) throw failure('INVALID_REQUEST');
      const portrait = await manager.curated.savePortrait(ownerId, { bullets: body.bullets, manual: true });
      return { status: 200, body: { portrait } };
    }
    throw failure('INVALID_REQUEST');
  }
  if (method === 'POST' && path === '/personal/v1/memory/smart-clean') {
    if (url.search) throw failure('INVALID_REQUEST');
    if (typeof manager.smartCleanScan !== 'function') throw failure('MEMORY_UNAVAILABLE', 503);
    await readJson(request, 4 * 1024).catch(() => ({}));
    return { status: 200, body: await manager.smartCleanScan(ownerId) };
  }
  if (method === 'GET' && path === '/personal/v1/memory/consolidation') {
    if (url.search) throw failure('INVALID_REQUEST');
    if (!manager.consolidator) throw failure('MEMORY_UNAVAILABLE', 503);
    return { status: 200, body: { consolidation: await manager.consolidator.getState(ownerId) } };
  }
  if (method === 'PATCH' && path === '/personal/v1/memory/consolidation') {
    if (url.search) throw failure('INVALID_REQUEST');
    if (!manager.consolidator) throw failure('MEMORY_UNAVAILABLE', 503);
    const body = await readJson(request, 8 * 1024);
    keys(body, ['enabled', 'windowMode', 'autoPolish', 'autoMerge', 'autoCleanNoise', 'archiveOnly']);
    if (Object.keys(body).length === 0) throw failure('INVALID_REQUEST');
    if (body.windowMode !== undefined && !['night_02_05', 'night_23_06', 'idle_30m'].includes(body.windowMode)) {
      throw failure('INVALID_REQUEST');
    }
    for (const k of ['enabled', 'autoPolish', 'autoMerge', 'autoCleanNoise', 'archiveOnly']) {
      if (body[k] !== undefined && typeof body[k] !== 'boolean') throw failure('INVALID_REQUEST');
    }
    return { status: 200, body: { consolidation: await manager.consolidator.updateConfig(ownerId, body) } };
  }
  if (method === 'POST' && path === '/personal/v1/memory/consolidation/run') {
    if (url.search) throw failure('INVALID_REQUEST');
    if (!manager.consolidator) throw failure('MEMORY_UNAVAILABLE', 503);
    await readJson(request, 4 * 1024).catch(() => ({}));
    return { status: 200, body: await manager.consolidator.runNow(ownerId, { manual: true }) };
  }
  if (method === 'GET' && path === '/personal/v1/memory/sphere') {
    if ([...url.searchParams.keys()].some(k => !['limit', 'includeEpisodes'].includes(k))) {
      throw failure('INVALID_REQUEST');
    }
    const maxItems = Math.max(10, Math.min(500, Number(url.searchParams.get('limit') ?? '400') || 400));
    const includeEpisodes = url.searchParams.get('includeEpisodes') !== 'false';
    const now = Date.now();
    const store = manager.curated ? await manager.curated.read(ownerId) : null;
    let worldRevision = 0;
    const autoItems = [];
    const rawWorldItems = [];
    if (typeof manager.query === 'function') {
      try {
        const snapshots = await Promise.all([...KINDS].map(object_kind =>
          manager.query(ownerId, 'query_world', { operation: 'list', object_kind, include_history: true })));
        if (snapshots.length && safeNumber(snapshots[0]?.world_revision)) {
          worldRevision = snapshots[0].world_revision;
        }
        for (const snap of snapshots) {
          for (const raw of snap?.items ?? []) {
            rawWorldItems.push(raw);
            const base = itemView(raw);
            autoItems.push(store ? manager.curated.applyOverlayToAutoItem(base, store, now) : base);
          }
        }
      } catch { /* World may be temporarily unavailable; serve curated + timeline cleanly. */ }
    }
    const manualItems = store ? store.manualItems.map(row => manualItemView(row, now)) : [];
    const rawEpisodeItems = (includeEpisodes && manager.timeline)
      ? await manager.timeline.list(ownerId, { includeExpired: false, limit: 120 }).catch(() => [])
      : [];
    const episodeItems = rawEpisodeItems.filter(ep => {
      const q = String(ep.userQuote || ep.text || '').trim();
      return q.length >= 4 && !ep.secret;
    });
    // Attach sourceConversationIds for auto items in one batch query when available.
    const evidenceIds = [...new Set(rawWorldItems.flatMap(raw =>
      (raw?.provenance ?? []).filter(s => !['evidence_deleted', 'evidence_missing', 'evidence_subject_mismatch'].includes(s.currentness_state))
        .map(s => s.evidence_id).filter(Boolean)))];
    let jobs = null;
    if (evidenceIds.length && typeof manager.query === 'function') {
      try {
        jobs = await manager.query(ownerId, 'query_jobs', { operation: 'list', evidence_ids: evidenceIds.slice(0, 400), projection: 'evidence_sessions' });
      } catch { /* Older Core versions may omit evidence_sessions. */ }
    }
    for (const item of autoItems) {
      const raw = rawWorldItems.find(v => v.object_kind === item.kind && v.item_id === item.id);
      const evSet = new Set((raw?.provenance ?? [])
        .filter(s => !['evidence_deleted', 'evidence_missing', 'evidence_subject_mismatch'].includes(s.currentness_state))
        .map(s => s.evidence_id));
      item.sourceEvidenceIds = [...evSet];
      item.sourceConversationIds = [...new Set((jobs?.evidence_sessions ?? [])
        .filter(row => evSet.has(row.evidence_id))
        .map(row => row.parent_session_id)
        .filter(id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(id)))];
    }
    // Keep the 3D star sphere purely for durable long-term memories (manual + world);
    // conversation episodes belong in the dedicated `episodes` timeline array so transient chat turns don't clutter stars.
    const combined = [...manualItems, ...autoItems]
      .sort((a, b) =>
        (Number(b.pinned === true) - Number(a.pinned === true)) ||
        ((b.strength ?? 0.5) - (a.strength ?? 0.5)) ||
        String(b.occurredAt || b.updatedAt || '').localeCompare(String(a.occurredAt || a.updatedAt || '')))
      .slice(0, maxItems);
    const linkMap = buildMemoryLinks(combined);
    const enriched = combined.map(item => ({
      ...item,
      links: linkMap.get(`${item.kind}:${item.id}`) ?? [],
    }));
    const stats = computeCompanionStats(enriched, now);
    const portrait = typeof manager.generatePortrait === 'function'
      ? await manager.generatePortrait(ownerId, { force: false }).catch(() => store?.portrait ?? null)
      : (store?.portrait ?? null);
    const consolidation = manager.consolidator
      ? await manager.consolidator.getState(ownerId).catch(() => null)
      : null;
    const cleanupQueue = manager.cleanupQueue
      ? await manager.cleanupQueue.list(ownerId).catch(() => null)
      : null;
    return {
      status: 200,
      body: {
        items: enriched,
        episodes: episodeItems,
        worldRevision,
        stats,
        portrait,
        consolidation,
        cleanupQueue,
      },
    };
  }
  if (method === 'GET' && path === '/personal/v1/memory/cleanup-queue') {
    if (url.search) throw failure('INVALID_REQUEST');
    if (!manager.cleanupQueue) throw failure('MEMORY_UNAVAILABLE', 503);
    return { status: 200, body: await manager.cleanupQueue.list(ownerId) };
  }
  if (method === 'POST' && path === '/personal/v1/memory/cleanup-queue') {
    if (url.search) throw failure('INVALID_REQUEST');
    if (!manager.cleanupQueue) throw failure('MEMORY_UNAVAILABLE', 503);
    const body = await readJson(request, 64 * 1024);
    keys(body, ['action', 'items', 'ids', 'deleteConversationSnippets', 'reason'], ['action']);
    if (body.action === 'enqueue') {
      if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50) throw failure('INVALID_REQUEST');
      const store = manager.curated ? await manager.curated.read(ownerId).catch(() => null) : null;
      const episodes = manager.timeline ? await manager.timeline.list(ownerId, { includeExpired: true, limit: 300 }).catch(() => []) : [];
      const enrichedItems = body.items.map(raw => {
        if (!record(raw)) return raw;
        let preview = typeof raw.textPreview === 'string' ? raw.textPreview.trim() : '';
        if (!preview && typeof raw.id === 'string') {
          if (raw.kind === 'manual' && store) {
            preview = store.manualItems.find(m => m.id === raw.id)?.text ?? '';
          } else if (raw.kind === 'episode') {
            preview = episodes.find(e => e.id === raw.id)?.text ?? '';
          } else if (store?.annotations?.[`${raw.kind}:${raw.id}`]) {
            const ann = store.annotations[`${raw.kind}:${raw.id}`];
            preview = ann.editedText || ann.pinnedText || '';
          }
        }
        return {
          ...raw,
          textPreview: preview ? maskSecretText(preview).text.slice(0, 100) : '',
        };
      });
      const queued = await manager.cleanupQueue.enqueue(ownerId, {
        items: enrichedItems,
        source: 'user',
        requireApproval: false,
        deleteConversationSnippets: body.deleteConversationSnippets === true,
        reason: typeof body.reason === 'string' ? body.reason : '批量清理',
      });
      return { status: 202, body: queued };
    }
    if (body.action === 'approve') {
      return { status: 200, body: await manager.cleanupQueue.approve(ownerId, { ids: body.ids }) };
    }
    if (body.action === 'retry') {
      return { status: 200, body: await manager.cleanupQueue.retryFailed(ownerId, { ids: body.ids }) };
    }
    if (body.action === 'remove') {
      if (!Array.isArray(body.ids) || !body.ids.length) throw failure('INVALID_REQUEST');
      return { status: 200, body: await manager.cleanupQueue.remove(ownerId, { ids: body.ids }) };
    }
    if (body.action === 'clear_completed') {
      return { status: 200, body: await manager.cleanupQueue.clearCompleted(ownerId) };
    }
    throw failure('INVALID_REQUEST');
  }
  if (method === 'POST' && path === '/personal/v1/memory/diagnostics/recover') {
    if (url.search) throw failure('INVALID_REQUEST');
    const body = await readJson(request, 8 * 1024);
    keys(body, ['action'], ['action']);
    if (body.action === 'skip_blocked_boundaries') {
      if (typeof manager.skipBlockedBoundaries !== 'function') throw failure('MEMORY_UNAVAILABLE', 503);
      return { status: 200, body: await manager.skipBlockedBoundaries(ownerId) };
    }
    if (body.action === 'retry_blocked_boundaries') {
      if (typeof manager.retryBlockedBoundaries !== 'function') throw failure('MEMORY_UNAVAILABLE', 503);
      return { status: 200, body: await manager.retryBlockedBoundaries(ownerId) };
    }
    if (body.action === 'approve_cleanup_queue') {
      if (!manager.cleanupQueue) throw failure('MEMORY_UNAVAILABLE', 503);
      const res = await manager.cleanupQueue.approve(ownerId);
      return { status: 200, body: { ...res, status: await manager.status(ownerId) } };
    }
    if (body.action === 'retry_cleanup_queue') {
      if (!manager.cleanupQueue) throw failure('MEMORY_UNAVAILABLE', 503);
      const res = await manager.cleanupQueue.retryFailed(ownerId);
      return { status: 200, body: { ...res, status: await manager.status(ownerId) } };
    }
    throw failure('INVALID_REQUEST');
  }
  if (method === 'GET' && path === '/personal/v1/memory/history') {
    if ([...url.searchParams.keys()].some(k => !['query', 'from', 'to', 'limit'].includes(k))) throw failure('INVALID_REQUEST');
    if (typeof manager.searchHistory !== 'function') throw failure('MEMORY_UNAVAILABLE', 503);
    const q = (url.searchParams.get('query') ?? '').trim().slice(0, 200);
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    const limit = Number(url.searchParams.get('limit') ?? '12');
    if (!Number.isInteger(limit) || limit < 1 || limit > 30) throw failure('INVALID_REQUEST');
    if ((from && !Number.isFinite(Date.parse(from))) || (to && !Number.isFinite(Date.parse(to)))) throw failure('INVALID_REQUEST');
    const accountHits = typeof request.accountHistorySearch === 'function'
      ? await request.accountHistorySearch(q, limit).catch(() => [])
      : [];
    return { status: 200, body: await manager.searchHistory(ownerId, { query: q, from, to, limit, accountHits }) };
  }
  if (method === 'POST' && path === '/personal/v1/memory/manual') {
    if (url.search) throw failure('INVALID_REQUEST');
    if (!manager.curated) throw failure('MEMORY_UNAVAILABLE', 503);
    const body = await readJson(request, 16 * 1024);
    keys(body, ['text', 'tags', 'pinned', 'layer', 'topic', 'ttlDays'], ['text']);
    if (body.pinned !== undefined && typeof body.pinned !== 'boolean') throw failure('INVALID_REQUEST');
    if (body.tags !== undefined && !Array.isArray(body.tags)) throw failure('INVALID_REQUEST');
    if (body.layer !== undefined && !['profile', 'task'].includes(body.layer)) throw failure('INVALID_REQUEST');
    if (body.topic !== undefined && (typeof body.topic !== 'string' || body.topic.length > 60)) throw failure('INVALID_REQUEST');
    if (body.ttlDays !== undefined && body.ttlDays !== null && (!Number.isInteger(body.ttlDays) || body.ttlDays < 0 || body.ttlDays > 3650)) {
      throw failure('INVALID_REQUEST');
    }
    const gate = evaluateMemoryWriteGate({ text: body.text, layer: body.layer ?? null, topic: body.topic ?? '', explicit: true });
    const item = await manager.curated.addManual(ownerId, {
      text: gate.accept ? gate.normalizedText : body.text,
      layer: body.layer ?? (gate.accept ? gate.layer : 'profile'),
      topic: body.topic ?? '',
      tags: body.tags ?? (gate.accept ? gate.suggestedTags : []),
      pinned: body.pinned === true,
      ttlDays: body.ttlDays,
      source: { sessionId: null, messageId: null, channel: 'manual', capturedAt: new Date().toISOString() },
    });
    return { status: 201, body: { item } };
  }
  const manualDeleteMatch = /^\/personal\/v1\/memory\/manual\/([A-Za-z0-9._:-]+)$/.exec(path);
  if (method === 'DELETE' && manualDeleteMatch) {
    if (url.search || !ITEM_ID.test(manualDeleteMatch[1])) throw failure('INVALID_REQUEST');
    if (!manager.curated) throw failure('MEMORY_UNAVAILABLE', 503);
    const res = await manager.curated.deleteManual(ownerId, manualDeleteMatch[1]);
    if (!res.deleted) throw failure('NOT_FOUND', 404);
    return { status: 200, body: { deleted: true, id: manualDeleteMatch[1] } };
  }
  if (method === 'POST' && path === '/personal/v1/memory/batch-delete') {
    if (url.search) throw failure('INVALID_REQUEST');
    const body = await readJson(request, 64 * 1024);
    keys(body, ['items', 'deleteConversationSnippets'], ['items']);
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50) throw failure('INVALID_REQUEST');
    const deleteSnippets = body.deleteConversationSnippets === true;
    const deleted = [];
    const failed = [];
    for (const target of body.items) {
      if (!record(target) || !ALL_EDITABLE_KINDS.has(target.kind) || typeof target.id !== 'string' || !ITEM_ID.test(target.id)) {
        failed.push({ kind: target?.kind ?? 'unknown', id: target?.id ?? '', reasonCode: 'INVALID_REQUEST' });
        continue;
      }
      if (target.kind === 'manual') {
        if (!manager.curated) { failed.push({ ...target, reasonCode: 'MEMORY_UNAVAILABLE' }); continue; }
        const res = await manager.curated.deleteManual(ownerId, target.id);
        if (res.deleted) deleted.push({ kind: 'manual', id: target.id });
        else failed.push({ kind: 'manual', id: target.id, reasonCode: 'NOT_FOUND' });
        continue;
      }
      if (target.kind === 'episode') {
        if (!manager.timeline) { failed.push({ ...target, reasonCode: 'MEMORY_UNAVAILABLE' }); continue; }
        const res = await manager.timeline.deleteEpisode(ownerId, target.id);
        if (res.deleted) deleted.push({ kind: 'episode', id: target.id });
        else failed.push({ kind: 'episode', id: target.id, reasonCode: 'NOT_FOUND' });
        continue;
      }
      try {
        const preview = await ownerQuery(manager, ownerId, 'preview_forget', {
          target_kind: target.kind,
          target_id: target.id,
        });
        const requestId = `batch-${randomUUID()}`;
        const result = await manager.submitCommand(ownerId, {
          requestId,
          expectedWorldRevision: preview.world_revision,
          operation: 'delete_world_item',
          targetKind: target.kind,
          targetId: target.id,
          deleteConversationSnippets: deleteSnippets,
          payload: {
            ...(deleteSnippets ? { delete_conversation_snippets: true } : {}),
            ...(typeof preview.forget_scope === 'string' ? { forget_scope: preview.forget_scope } : {}),
          },
        });
        const receipt = publicReceipt({ ...result, operation: 'delete_world_item' }, requestId);
        if (['applied', 'no_change'].includes(receipt.state)) {
          deleted.push({ kind: target.kind, id: target.id });
        } else {
          failed.push({ kind: target.kind, id: target.id, reasonCode: receipt.reasonCode ?? 'MEMORY_COMMAND_REJECTED' });
        }
      } catch (cause) {
        if (cause?.code === 'NOT_FOUND' || cause?.code === 'world_item_not_found') {
          deleted.push({ kind: target.kind, id: target.id });
        } else {
          failed.push({ kind: target.kind, id: target.id, reasonCode: cause?.code ?? 'MEMORY_UNAVAILABLE' });
        }
      }
    }
    return { status: 200, body: { deleted, failed } };
  }
  const previewMatch = /^\/personal\/v1\/memory\/(?:items\/(entity|relationship|event|cognition)|(?<evidence>evidence))\/([^/]+)\/forget-preview$/.exec(path);
  if (method === 'GET' && previewMatch) {
    if (url.search || !ITEM_ID.test(previewMatch[3])) throw failure('INVALID_REQUEST');
    const result = await ownerQuery(manager, ownerId, 'preview_forget', {
      target_kind: previewMatch[1] ?? 'evidence', target_id: previewMatch[3],
    });
    return { status: 200, body: forgetPreviewView(result) };
  }
  if (method === 'GET' && path === '/personal/v1/memory/items') {
    if ([...url.searchParams.keys()].some((key) => !['kind', 'query', 'limit', 'after', 'includeSources', 'from', 'to', 'filter', 'tag', 'layer'].includes(key))) {
      throw failure('INVALID_REQUEST');
    }
    const kind = url.searchParams.get('kind') ?? 'cognition';
    const filter = url.searchParams.get('filter') ?? 'all';
    const layer = url.searchParams.get('layer') ?? 'all';
    const rawTag = url.searchParams.get('tag') ?? '';
    const tagKey = rawTag.replace(/^#+/, '').trim().normalize('NFKC').toLocaleLowerCase();
    const rawQuery = url.searchParams.get('query') ?? '';
    const query = rawQuery.normalize('NFKC').trim().toLocaleLowerCase();
    const from=url.searchParams.get('from'),to=url.searchParams.get('to');
    if((from||to)&&(!from||!to||!Number.isFinite(Date.parse(from))||!Number.isFinite(Date.parse(to))||Date.parse(from)>=Date.parse(to)))throw failure('INVALID_REQUEST');
    const cursorQuery = from || filter !== 'all' || layer !== 'all' || tagKey
      ? JSON.stringify([query, from ?? null, to ?? null, filter, tagKey, layer])
      : query;
    const limit = Number(url.searchParams.get('limit') ?? '50');
    if (!(KINDS.has(kind) || kind === 'all' || kind === 'manual' || kind === 'episode') ||
        !['all', 'pinned', 'muted', 'expired'].includes(filter) ||
        !['all', 'profile', 'episode', 'task'].includes(layer) ||
        rawTag.length > 32 ||
        rawQuery.length > 120 || !Number.isInteger(limit) || limit < 1 || limit > 50 || url.searchParams.has('includeSources') && url.searchParams.get('includeSources') !== 'true') {
      throw failure('INVALID_REQUEST');
    }
    const now = Date.now();
    const store = manager.curated ? await manager.curated.read(ownerId) : null;
    let result = { world_revision: 0, items: [] };
    if (kind !== 'manual' && kind !== 'episode') {
      const snapshots = await Promise.all([...(kind === 'all' ? KINDS : [kind])].map(object_kind => manager.query(ownerId, 'query_world', {operation:'list',object_kind,include_history:true})));
      result = {world_revision:snapshots[0]?.world_revision,items:snapshots.flatMap(snapshot => snapshot.items ?? [])};
      if (snapshots.some(snapshot => !Array.isArray(snapshot.items) || snapshot.world_revision !== result.world_revision)) throw failure('MEMORY_REVISION_CHANGED',409);
      if (!record(result) || !safeNumber(result.world_revision) || !Array.isArray(result.items) ||
          result.items.length > MAX_SNAPSHOT_ITEMS ||
          Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_SNAPSHOT_BYTES) {
        throw failure('MEMORY_SEARCH_LIMIT', 413);
      }
    }
    const candidates = from ? memoryItemsFormedInWindow(result.items, from, to) : result.items;
    const autoEntries = candidates.map(raw => {
      const base = itemView(raw);
      const view = store ? manager.curated.applyOverlayToAutoItem(base, store, now) : base;
      const ann = store?.annotations?.[`${raw.object_kind}:${raw.item_id}`];
      const fullText = ann?.editedText ?? raw?.value?.content ?? raw?.value?.canonical_name ?? '';
      return { raw, view, fullText };
    });
    const manualEntries = (store && (kind === 'all' || kind === 'manual') && !from)
      ? store.manualItems.map(row => {
        const view = manualItemView(row, now);
        return { raw: null, view, fullText: row.text };
      })
      : [];
    const episodeEntries = (manager.timeline && (kind === 'all' || kind === 'episode') && !from)
      ? (await manager.timeline.list(ownerId, { includeExpired: true, limit: 200 }).catch(() => []))
        .map(view => ({ raw: null, view, fullText: `${view.text} ${view.userQuote ?? ''} ${view.topic ?? ''}` }))
      : [];
    const allEntries = [...manualEntries, ...autoEntries, ...episodeEntries];
    const tagMap = new Map();
    let pinnedCount = 0;
    let mutedCount = 0;
    let expiredCount = 0;
    const layerCounts = { all: 0, profile: 0, episode: 0, task: 0 };
    for (const entry of allEntries) {
      layerCounts.all++;
      const l = entry.view.layer ?? 'profile';
      if (l in layerCounts) layerCounts[l]++;
      if (entry.view.pinned) pinnedCount++;
      if (entry.view.lifecycle?.mutedAt) mutedCount++;
      if (entry.view.expired || entry.view.status === 'expired') expiredCount++;
      for (const tag of entry.view.tags ?? []) {
        const key = tag.normalize('NFKC').toLocaleLowerCase();
        const existing = tagMap.get(key);
        if (existing) existing.count++;
        else tagMap.set(key, { name: tag, count: 1 });
      }
    }
    const filteredEntries = allEntries.filter(({ view, fullText }) => {
      if (layer !== 'all' && (view.layer ?? 'profile') !== layer) return false;
      if (filter === 'pinned' && !view.pinned) return false;
      if (filter === 'muted' && !view.lifecycle?.mutedAt) return false;
      if (filter === 'expired' && !(view.expired || view.status === 'expired')) return false;
      if (tagKey && !(view.tags ?? []).some(t => t.normalize('NFKC').toLocaleLowerCase() === tagKey)) return false;
      if (!query) return true;
      const textHit = typeof fullText === 'string' && fullText.normalize('NFKC').toLocaleLowerCase().includes(query);
      const topicHit = typeof view.topic === 'string' && view.topic.normalize('NFKC').toLocaleLowerCase().includes(query);
      const tagHit = (view.tags ?? []).some(t => t.normalize('NFKC').toLocaleLowerCase().includes(query));
      return textHit || topicHit || tagHit;
    });
    const items = filteredEntries.map(entry => entry.view);
    if (kind === 'all' || kind === 'manual' || kind === 'episode') {
      items.sort((a, b) =>
        (Number(b.pinned === true) - Number(a.pinned === true)) ||
        String(b.occurredAt || b.updatedAt).localeCompare(String(a.occurredAt || a.updatedAt)) ||
        a.kind.localeCompare(b.kind) ||
        a.id.localeCompare(b.id));
    }
    const offset = cursor(url.searchParams.get('after'), ownerId, kind, cursorQuery, result.world_revision);
    if (offset > items.length) throw failure('INVALID_REQUEST');
    const page = items.slice(offset, offset + limit);
    if (url.searchParams.get('includeSources') === 'true') {
      let jobs;
      const pageEvidenceIds = [...new Set(page
        .filter(item => item.kind !== 'manual' && item.kind !== 'episode')
        .flatMap(item => (result.items.find(value => value.object_kind === item.kind && value.item_id === item.id)?.provenance ?? []).map(source => source.evidence_id)))];
      if (pageEvidenceIds.length) {
        try { jobs = await manager.query(ownerId,'query_jobs',{operation:'list',evidence_ids:pageEvidenceIds,projection:'evidence_sessions'}); } catch { /* Older Core versions may lack the job ledger. */ }
        if (jobs && jobs.world_revision !== result.world_revision) throw failure('MEMORY_REVISION_CHANGED',409);
      }
      for (const item of page) {
        if (item.kind === 'manual' || item.kind === 'episode') {
          item.sourceEvidenceIds = [];
          item.sourceConversationIds = item.source?.sessionId ? [item.source.sessionId] : [];
          continue;
        }
        const raw = result.items.find(value => value.object_kind === item.kind && value.item_id === item.id);
        const evidence = new Set((raw?.provenance ?? []).filter(source => !['evidence_deleted','evidence_missing','evidence_subject_mismatch'].includes(source.currentness_state)).map(source => source.evidence_id));
        item.sourceEvidenceIds=[...evidence];
        item.sourceConversationIds = [...new Set((jobs?.evidence_sessions ?? []).filter(row => evidence.has(row.evidence_id)).map(row => row.parent_session_id).filter(id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(id)))];
      }
    }
    const hasMore = offset + page.length < items.length;
    const nextCursor = hasMore ? Buffer.from(JSON.stringify({ ownerId, kind, query:cursorQuery,
      worldRevision: result.world_revision, offset: offset + page.length })).toString('base64url') : null;
    const allTags = [...tagMap.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    return { status: 200, body: { items: page, worldRevision: result.world_revision,
      nextCursor, hasMore, searchScope: 'account_snapshot',
      totalCount: (from || filter !== 'all' || layer !== 'all' || tagKey) ? items.length : allEntries.length,
      ...(store ? { allTags, pinnedCount, mutedCount, expiredCount, layerCounts, manualCount: manualEntries.length } : {}) } };
  }
  if (method === 'GET' && path === '/personal/v1/memory/export') {
    keys(Object.fromEntries(url.searchParams), ['format']);
    const format = url.searchParams.get('format') ?? 'json';
    if (!['json', 'markdown'].includes(format)) throw failure('INVALID_REQUEST');
    const exported = [];
    let revision = null;
    for (const kind of KINDS) {
      const result = await ownerQuery(manager, ownerId, 'query_world', {
        operation: 'list', object_kind: kind, include_history: true,
      });
      if (!safeNumber(result.world_revision) || !Array.isArray(result.items)) throw failure('MEMORY_RESPONSE_INVALID', 503);
      if (revision !== null && revision !== result.world_revision) throw failure('MEMORY_REVISION_CHANGED', 409);
      revision = result.world_revision;
      for (const item of result.items) {
        const provenance = await ownerQuery(manager, ownerId, 'query_provenance', {
          object_kind: kind, item_id: item.item_id, projection: 'history',
        });
        if (provenance.world_revision !== revision || !Array.isArray(provenance.provenance)) throw failure('MEMORY_REVISION_CHANGED', 409);
        exported.push({ ...itemView(item), value: item.value, sources: provenance.provenance.map(source => ({
          evidenceId: source.evidence_id, currentnessState: source.currentness_state,
          summary: source.evidence?.content_available === true
            ? (bounded(source.evidence.summary, 2000).trim() || bounded(source.evidence.raw_content, 240) || null) : null,
          recordedAt: source.evidence?.recorded_at ?? null,
        })) });
      }
    }
    // Check again after the final read: an export is one coherent World revision.
    const final = await manager.query(ownerId, 'query_world', { operation: 'revision' });
    if (final.world_revision !== revision) throw failure('MEMORY_REVISION_CHANGED', 409);
    const exportStore = manager.curated ? await manager.curated.read(ownerId) : null;
    const allExported = exportStore
      ? [
        ...exportStore.manualItems.map(row => ({ ...manualItemView(row), value: { content: row.text }, sources: [] })),
        ...exported.map(item => {
          const overlaid = manager.curated.applyOverlayToAutoItem(item, exportStore);
          return { ...overlaid, value: { ...item.value, content: overlaid.text }, sources: item.sources };
        }),
      ]
      : exported;
    const bundle = { schemaVersion: 1, worldRevision: revision, exportedAt: new Date().toISOString(), items: allExported };
    const content = format === 'json' ? JSON.stringify(bundle, null, 2) :
      ['# 我的记忆', '', `导出时间：${bundle.exportedAt}`, '', ...allExported.flatMap(item => [
        `## ${item.kind} · ${item.id}${item.pinned ? '（置顶）' : ''}`, '', item.text || item.value?.content || item.value?.canonical_name || '', '',
        ...(item.tags?.length ? [`标签：${item.tags.map(t => `#${t}`).join(' ')}`, ''] : []),
        ...item.sources.map(source => `- 来源摘要：${source.summary ?? '当前不可读'}（${source.recordedAt ?? '时间未记录'}）`), '',
      ])].join('\n');
    return { status: 200, body: { format, filename: `weftmate-memory.${format === 'json' ? 'json' : 'md'}`,
      contentType: format === 'json' ? 'application/json' : 'text/markdown', content, worldRevision: revision } };
  }
  const itemMatch = /^\/personal\/v1\/memory\/items\/(manual|episode|cognition|entity|relationship|event)\/([A-Za-z0-9._:-]+)(?:\/(sources|correct|mute|restore-revision|activate))?$/.exec(path);
  if (itemMatch) {
    const [, kind, id, action] = itemMatch;
    if (!ITEM_ID.test(id) || url.search) throw failure('INVALID_REQUEST');
    if (method === 'POST' && action === 'activate') {
      if (typeof manager.activateItem !== 'function') throw failure('MEMORY_UNAVAILABLE', 503);
      await readJson(request, 4 * 1024).catch(() => ({}));
      return { status: 200, body: await manager.activateItem(ownerId, { kind, id }) };
    }
    if (kind === 'episode') {
      if (!manager.timeline) throw failure('MEMORY_UNAVAILABLE', 503);
      if (method === 'GET' && !action) {
        const list = await manager.timeline.list(ownerId, { includeExpired: true, limit: 800 });
        const found = list.find(row => row.id === id);
        if (!found) throw failure('NOT_FOUND', 404);
        return {
          status: 200,
          body: {
            item: found,
            worldRevision: 0,
            availableActions: { correct: { available: false, reasonCode: 'MEMORY_ACTION_UNSUPPORTED' }, mute: { available: false, reasonCode: 'MEMORY_ACTION_UNSUPPORTED' }, delete: { available: true } },
          },
        };
      }
      if (method === 'GET' && action === 'sources') {
        return { status: 200, body: { sources: [], worldRevision: 0 } };
      }
      if (method === 'DELETE' && !action) {
        const res = await manager.timeline.deleteEpisode(ownerId, id);
        if (!res.deleted) throw failure('NOT_FOUND', 404);
        return { status: 200, body: { deleted: true, id } };
      }
      throw failure('METHOD_NOT_ALLOWED', 405);
    }
    if (kind === 'manual' && method === 'POST' && action === 'restore-revision') {
      if (!manager.curated) throw failure('MEMORY_UNAVAILABLE', 503);
      const body = await readJson(request, 4 * 1024);
      keys(body, ['version'], ['version']);
      if (!Number.isInteger(body.version) || body.version < 1) throw failure('INVALID_REQUEST');
      const item = await manager.curated.restoreRevision(ownerId, id, body.version);
      return { status: 200, body: { item, worldRevision: 0 } };
    }
    if (method === 'PATCH' && !action) {
      if (!manager.curated) throw failure('MEMORY_UNAVAILABLE', 503);
      const body = await readJson(request, 16 * 1024);
      keys(body, ['text', 'tags', 'pinned', 'muted', 'layer', 'topic', 'ttlDays', 'expiresAt']);
      if (Object.keys(body).length === 0) throw failure('INVALID_REQUEST');
      if (body.pinned !== undefined && typeof body.pinned !== 'boolean') throw failure('INVALID_REQUEST');
      if (body.muted !== undefined && typeof body.muted !== 'boolean') throw failure('INVALID_REQUEST');
      if (body.tags !== undefined && !Array.isArray(body.tags)) throw failure('INVALID_REQUEST');
      if (body.layer !== undefined && !['profile', 'task'].includes(body.layer)) throw failure('INVALID_REQUEST');
      if (body.topic !== undefined && (typeof body.topic !== 'string' || body.topic.length > 60)) throw failure('INVALID_REQUEST');
      if (kind === 'manual') {
        const item = await manager.curated.updateManual(ownerId, id, body);
        return { status: 200, body: { item, worldRevision: 0 } };
      }
      const result = await ownerQuery(manager, ownerId, 'query_world', {
        operation: 'get', object_kind: kind, item_id: id, include_history: true,
      });
      if (!record(result) || !safeNumber(result.world_revision)) throw failure('MEMORY_RESPONSE_INVALID', 503);
      const base = itemView(result.item);
      const beforeStore = await manager.curated.read(ownerId);
      const existingAnn = beforeStore.annotations?.[`${kind}:${id}`];
      const willBePinned = typeof body.pinned === 'boolean' ? body.pinned : existingAnn?.pinned === true;
      const effectiveText = body.text !== undefined ? body.text : (existingAnn?.editedText ?? base.text);
      await manager.curated.annotateAuto(ownerId, kind, id, {
        ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
        ...(body.tags !== undefined ? { tags: body.tags } : {}),
        ...(typeof body.muted === 'boolean' ? { muted: body.muted } : {}),
        ...(body.layer !== undefined ? { layer: body.layer } : {}),
        ...(body.topic !== undefined ? { topic: body.topic } : {}),
        ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
        ...(body.text !== undefined ? { editedText: body.text } : {}),
        ...(willBePinned ? { pinnedText: effectiveText } : {}),
      });
      const afterStore = await manager.curated.read(ownerId);
      return {
        status: 200,
        body: {
          item: manager.curated.applyOverlayToAutoItem(base, afterStore),
          worldRevision: result.world_revision,
        },
      };
    }
    if (kind === 'manual') {
      if (!manager.curated) throw failure('MEMORY_UNAVAILABLE', 503);
      if (method === 'GET' && !action) {
        const store = await manager.curated.read(ownerId);
        const found = store.manualItems.find(row => row.id === id);
        if (!found) throw failure('NOT_FOUND', 404);
        return {
          status: 200,
          body: {
            item: manualItemView(found),
            worldRevision: 0,
            availableActions: {
              correct: { available: true },
              mute: { available: true },
              delete: { available: true },
            },
          },
        };
      }
      if (method === 'GET' && action === 'sources') {
        return { status: 200, body: { sources: [], worldRevision: 0 } };
      }
      if (method === 'DELETE' && !action) {
        const res = await manager.curated.deleteManual(ownerId, id);
        if (!res.deleted) throw failure('NOT_FOUND', 404);
        return { status: 200, body: { deleted: true, id } };
      }
      throw failure('METHOD_NOT_ALLOWED', 405);
    }
    if (method === 'GET' && !action) {
      const status = await manager.status(ownerId);
      const result = await ownerQuery(manager, ownerId, 'query_world', {
        operation: 'get', object_kind: kind, item_id: id, include_history: true,
      });
      if (!record(result) || !safeNumber(result.world_revision) ||
          Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_DETAIL_BYTES) {
        throw failure('MEMORY_RESPONSE_INVALID', 503);
      }
      const baseItem = itemView(result.item);
      const store = manager.curated ? await manager.curated.read(ownerId) : null;
      const item = store ? manager.curated.applyOverlayToAutoItem(baseItem, store) : baseItem;
      const current = item.currentState === 'current';
      const noAction = (reasonCode) => ({ available: false, reasonCode });
      return { status: 200, body: { item, worldRevision: result.world_revision,
        availableActions: {
          correct: kind === 'entity' ? noAction('MEMORY_ACTION_UNSUPPORTED')
            : status.capabilities.correct && current ? { available: true }
              : noAction(status.capabilities.correct ? 'MEMORY_NOT_CURRENT' : 'MEMORY_UNAVAILABLE'),
          mute: status.capabilities.mute && current ? { available: true }
            : noAction(status.capabilities.mute ? 'MEMORY_NOT_CURRENT' : 'MEMORY_UNAVAILABLE'),
          delete: status.capabilities.deleteWorldItem ? { available: true }
            : noAction('MEMORY_DELETE_UNAVAILABLE'),
        } } };
    }
    if (method === 'GET' && action === 'sources') {
      const result = await ownerQuery(manager, ownerId, 'query_provenance', {
        object_kind: kind, item_id: id, projection: 'history',
      });
      if (!record(result) || !safeNumber(result.world_revision) || !Array.isArray(result.provenance) ||
          result.provenance.length > 200 || Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_DETAIL_BYTES) {
        throw failure('MEMORY_RESPONSE_INVALID', 503);
      }
      const sources = [...result.provenance, ...(result.successor_provenance ?? []).map(source => ({...source, relation: 'superseded_by'}))].flatMap((source) => {
        const userSource = {
        evidenceId: bounded(source.evidence_id, 512), relation: bounded(source.relation, 64),
        currentnessState: bounded(source.currentness_state, 64),
        permissions: { allowLocalRead: source.permissions?.allow_local_read === true,
          allowCloudRead: source.permissions?.allow_cloud_read === true,
          allowInference: source.permissions?.allow_inference === true },
        contentAvailable: source.evidence?.content_available === true,
        summary: typeof source.evidence?.summary === 'string'
          ? bounded(source.evidence.summary, 2_000) : null,
        rawContent: typeof source.evidence?.raw_content === 'string'
          ? bounded(source.evidence.raw_content, 8_192) : null,
        rawContentTruncated: typeof source.evidence?.raw_content === 'string' &&
          source.evidence.raw_content.length > 8_192,
        recordedAt: bounded(source.evidence?.recorded_at, 64),
        };
        return [userSource, ...(source.evidence?.content_available === true && Array.isArray(source.assistant_sources) ? source.assistant_sources : []).map(proposal => ({
          ...userSource, role: 'assistant', messageId: bounded(proposal.message_id, 160),
          conversationId: bounded(proposal.conversation_id, 160),
          summary: '助手提议（经用户确认）', rawContent: bounded(proposal.content, 8_192),
          rawContentTruncated: typeof proposal.content === 'string' && proposal.content.length > 8_192,
          recordedAt: bounded(proposal.recorded_at, 64),
        }))];
      });
      if (sources.length > 200) throw failure('MEMORY_RESPONSE_INVALID', 503);
      return { status: 200, body: { sources, worldRevision: result.world_revision } };
    }
    if (method === 'POST' && ['correct', 'mute'].includes(action)) {
      const body = await readJson(request, 16 * 1024);
      keys(body, action === 'correct' ? ['requestId', 'expectedWorldRevision', 'text']
        : ['requestId', 'expectedWorldRevision'], ['requestId', 'expectedWorldRevision',
        ...(action === 'correct' ? ['text'] : [])]);
      if (action === 'correct' && (kind === 'entity' || typeof body.text !== 'string' ||
          !body.text.trim() || body.text.length > 4_000)) throw failure('MEMORY_ACTION_UNSUPPORTED', 422);
      return submit({ manager, ownerId, body, operation: action === 'correct' ? 'correct_world_item' : 'mute_world_item',
        targetKind: kind, targetId: id, payload: action === 'correct' ? { correction_text: body.text } : {} });
    }
    if (method === 'DELETE' && !action) {
      const body = await readJson(request, 12 * 1024);
      keys(body, ['requestId', 'expectedWorldRevision', 'deleteConversationSnippets', 'forgetScope', 'confirmedPreview'], ['requestId', 'expectedWorldRevision']);
      if (body.deleteConversationSnippets !== undefined && typeof body.deleteConversationSnippets !== 'boolean') throw failure('INVALID_REQUEST');
      if (body.confirmedPreview !== undefined && typeof body.confirmedPreview !== 'boolean') throw failure('INVALID_REQUEST');
      return submit({ manager, ownerId, body, beforeSubmit, operation: 'delete_world_item', targetKind: kind,
        targetId: id, payload: { ...(body.deleteConversationSnippets === true ? { delete_conversation_snippets: true } : {}),
          ...(body.forgetScope !== undefined ? { forget_scope: checkedForgetScope(body.forgetScope) } : {}) } });
    }
  }
  const evidenceMatch = /^\/personal\/v1\/memory\/evidence\/([A-Za-z0-9._:-]+)$/.exec(path);
  if (method === 'DELETE' && evidenceMatch) {
    if (url.search || !ITEM_ID.test(evidenceMatch[1])) throw failure('INVALID_REQUEST');
    const body = await readJson(request, 12 * 1024);
    keys(body, ['requestId', 'expectedWorldRevision', 'deleteConversationSnippets', 'forgetScope', 'confirmedPreview'], ['requestId', 'expectedWorldRevision']);
    if (body.deleteConversationSnippets !== undefined && typeof body.deleteConversationSnippets !== 'boolean') throw failure('INVALID_REQUEST');
    if (body.confirmedPreview !== undefined && typeof body.confirmedPreview !== 'boolean') throw failure('INVALID_REQUEST');
    return submit({ manager, ownerId, body, operation: 'delete_evidence', targetKind: 'evidence',
      targetId: evidenceMatch[1], payload: { ...(body.deleteConversationSnippets === true ? { delete_conversation_snippets: true } : {}),
          ...(body.forgetScope !== undefined ? { forget_scope: checkedForgetScope(body.forgetScope) } : {}) } });
  }
  const receiptMatch = /^\/personal\/v1\/memory\/commands\/by-request\/([A-Za-z0-9_.:-]+)$/.exec(path);
  if (method === 'GET' && receiptMatch) {
    if (url.search || !REQUEST_ID.test(receiptMatch[1])) throw failure('INVALID_REQUEST');
    try {
      const result = await manager.receiptByRequest(ownerId, receiptMatch[1]);
      return { status: 200, body: { receipt: publicReceipt(result, receiptMatch[1]) } };
    } catch (cause) {
      if (cause?.code === 'command_receipt_not_found') throw failure('NOT_FOUND', 404);
      throw cause;
    }
  }
  const cleanupMatch = /^\/personal\/v1\/memory\/commands\/by-request\/([A-Za-z0-9_.:-]+)\/retry-cleanup$/.exec(path);
  if (method === 'POST' && cleanupMatch) {
    if (url.search || !REQUEST_ID.test(cleanupMatch[1])) throw failure('INVALID_REQUEST');
    keys(await readJson(request, 1024), [], []);
    let result;
    try { result = await manager.retryCleanupByRequest(ownerId, cleanupMatch[1]); }
    catch (cause) {
      if (cause?.code === 'command_receipt_not_found') throw failure('NOT_FOUND', 404);
      if (cause?.code === 'MEMORY_ACTION_UNSUPPORTED') throw failure('MEMORY_ACTION_UNSUPPORTED', 422);
      throw failure('SERVICE_UNAVAILABLE', 503);
    }
    return { status: 200, body: { receipt: publicReceipt(result, cleanupMatch[1]) } };
  }
  throw failure('NOT_FOUND', 404);
}

async function submit({ manager, ownerId, body, operation, targetKind, targetId, payload, beforeSubmit }) {
  if (!REQUEST_ID.test(body.requestId) || !safeNumber(body.expectedWorldRevision)) throw failure('INVALID_REQUEST');
  const status = await manager.status(ownerId);
  if (status.state === 'disabled' || status.state === 'unavailable') throw failure('MEMORY_UNAVAILABLE', 503);
  const operationAllowed = operation === 'correct_world_item' ? status.capabilities.correct
    : operation === 'mute_world_item' ? status.capabilities.mute
      : operation === 'delete_evidence' ? status.capabilities.deleteEvidence
        : status.capabilities.deleteWorldItem;
  if (!operationAllowed) throw failure(operation.startsWith('delete_')
    ? 'MEMORY_DELETE_UNAVAILABLE' : 'MEMORY_ACTION_UNSUPPORTED', 503);
  if (targetKind === 'evidence') await ownerQuery(manager, ownerId, 'query_evidence',
    { operation: 'get', evidence_id: targetId });
  else await ownerQuery(manager, ownerId, 'query_world',
    { operation: 'get', object_kind: targetKind, item_id: targetId, include_history: true });
  if (operation.startsWith('delete_') && body.confirmedPreview !== true) {
    let completion;
    try { completion = await manager.checkForgetCompletion?.(ownerId, { targetKind, targetId, expectedWorldRevision: body.expectedWorldRevision }); }
    catch { /* Missing processing configuration/permission cannot prove completion. */ }
    if (completion?.reasonCode === 'MEMORY_FORMATION_PENDING') return {
      status: 409, body: { state: 'withheld', error: { code: 'MEMORY_FORMATION_PENDING' },
        message: '刚才的对话还在整理，本次没有删除。请稍后重新打开遗忘范围并确认。' } };
    if (completion?.reasonCode === 'MEMORY_REVISION_CHANGED') return {
      status: 409, body: { state: 'withheld', error: { code: 'MEMORY_REVISION_CHANGED' },
        message: '记忆在确认期间有更新，这次没有删除。请查看最新范围后重新确认。' } };
    if (completion?.state !== 'complete' || completion.worldRevision !== body.expectedWorldRevision) return {
      status: 409, body: { state: 'withheld', error: { code: 'MEMORY_FORGET_INCOMPLETE' },
        message: '这次没有执行遗忘：相关来源仍无法完整处理。独立记忆和原聊天保留。' } };
  }
  beforeSubmit?.();
  let result;
  try {
    result = await manager.submitCommand(ownerId, { requestId: body.requestId,
      expectedWorldRevision: body.expectedWorldRevision, operation, targetKind, targetId, payload,
      ...(operation.startsWith('delete_') ? { deleteConversationSnippets: body.deleteConversationSnippets === true } : {}) });
  } catch (cause) {
    if (cause?.code === 'MEMORY_REQUEST_CONFLICT') throw failure('MEMORY_REQUEST_CONFLICT', 409);
    if (cause?.code === 'MEMORY_REPLAY_REDACTED') throw failure('MEMORY_REPLAY_REDACTED', 409);
    // Once dispatch was entered, even a named RPC error may follow a committed command.
    // Never reuse an error code that the client treats as certainly pre-dispatch.
    throw failure('SERVICE_UNAVAILABLE', 503);
  }
  const receipt = publicReceipt({ ...result, operation }, body.requestId);
  return { status: ['applied', 'no_change'].includes(receipt.state) ? 200 : 409, body: { receipt } };
}
