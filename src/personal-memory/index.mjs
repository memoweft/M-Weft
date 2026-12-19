import { enterProfileWrite } from '../personal-backup/write-barrier.mjs';
import { lstat, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { randomUUID,createHash } from 'node:crypto';
import path from 'node:path';
import { ensurePrivateDirectory, ensurePrivateFile } from '../private-host-storage.mjs';
import { MemoWeftRpc } from './rpc.mjs';
import { processingRouteIdentity } from './config.mjs';
import { createMemoryCommandJournal } from './journal.mjs';
import { createPersonalHealthStore, OBSERVED_PENDING } from '../personal-health/index.mjs';
import { semanticRecallStatus } from '../system-diagnostics.mjs';
import { normalizeApiBaseUrl } from '../stage2-config.ts';
import { modelTierFor } from '../model-tier.ts';
import { recallQuestions,recallEntries,isEnglishRecall } from './recall-questions.mjs';
import { createMemoryActions } from './actions.mjs';
import { classifyForgetRequest, scopedForgetPlan, checkForgetCompletion, forgetSourceText } from './forget-model.mjs';
import { createCuratedMemoryStore, manualItemView, normalizePortraitBullets } from './curated.mjs';
import { createConversationTimelineStore } from './timeline-store.mjs';
import { createMemoryCleanupQueue, cleanupReasonMessage } from './cleanup-queue.mjs';
import { buildMemoryDiagnostics } from './diagnostics.mjs';
import { assessMemoryQuality, containsSecretMaterial, stripInternalPromptPrefixes } from './quality-filter.mjs';
import { isSecretMemoryText } from './retention.mjs';
import { createMemoryConsolidator } from './consolidator.mjs';
import { openAICompatibleEndpoint } from '../openai-compatible-client.ts';

const OWNER = /^owner-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUIRED_METHODS = ['initialize', 'capabilities', 'health', 'shutdown', 'ingest_boundary',
  'preview_recall', 'query_interactions', 'query_world', 'query_evidence', 'query_provenance',
  'submit_command', 'query_command_receipt', 'retry_delete_storage_cleanup'];
const MAX_ACTIVE_OWNERS = 4;
// Settled jobs grow with every turn; only these states stay few enough to list.
const UNFINISHED_JOB_STATES = ['pending', 'processing', 'retry'];

async function recalledInteractionDependencies(rpc, interaction, modelTier) {
  if (!Array.isArray(interaction.items)) return { complete: false, ids: [] };
  const ids = new Set(interaction.items.map(item => item.id)), searches = new Map();
  let complete = true;
  for (const commitment of interaction.commitments ?? []) {
    const matches = item => item.conversation_id === commitment.conversation_id && item.episode_id === commitment.episode_id &&
      (commitment.assistant_message_id
        ? item.turns?.some(turn => turn.role === 'assistant' && turn.message_id === commitment.assistant_message_id)
        : item.turns?.filter(turn => turn.role === 'assistant').length === 1);
    let sources = interaction.items.filter(matches);
    if (!sources.length) {
      const query = (commitment.raw_quote || commitment.content).slice(0, 4000);
      try {
        if (!searches.has(query)) searches.set(query, await rpc.request('query_interactions', {
          query, projection: 'history', search_mode: 'history_search', model_tier: modelTier }));
        sources = (searches.get(query).items ?? []).filter(matches);
      } catch { complete = false; continue; }
    }
    if (sources.length !== 1) complete = false;
    else ids.add(sources[0].id);
  }
  return { complete, ids: [...ids] };
}

const error = (code) => Object.assign(new Error(code), { code });
const owner = (value) => {
  if (typeof value !== 'string' || !OWNER.test(value)) throw error('MEMORY_OWNER_UNAVAILABLE');
  return value;
};

/** Lazily owns one MemoWeft RPC v2 process and private data root per account. */
export function createPersonalMemoryManager({ root, enabled = false, python, pythonPath,
  baseUrl, model, credential = () => null, rpcFactory = (options) => new MemoWeftRpc(options),
  processingRoute = null, defaultProcessingRoute = null, maxActiveOwners = MAX_ACTIVE_OWNERS,
  formationWaitMs = 0, cleanupDeletedMemory = null, processingHealth = null, retainLocalWorker = false,
  language = () => 'zh',
  recallMaxItems = Number(process.env.WEFTMATE_MEMORY_RECALL_MAX_ITEMS ?? 6),
  recallMaxChars = Number(process.env.WEFTMATE_MEMORY_RECALL_MAX_CHARS ?? 1200) }) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || typeof enabled !== 'boolean' ||
      typeof credential !== 'function' || typeof rpcFactory !== 'function' ||
      processingRoute !== null && typeof processingRoute !== 'function' ||
      defaultProcessingRoute !== null && typeof defaultProcessingRoute !== 'function' ||
      !Number.isInteger(maxActiveOwners) || maxActiveOwners < 1 || maxActiveOwners > 16 ||
      !Number.isInteger(formationWaitMs) || formationWaitMs < 0 ||
      !Number.isInteger(recallMaxItems) || recallMaxItems < 1 ||
      !Number.isInteger(recallMaxChars) || recallMaxChars < 1 || recallMaxChars > 16_384 ||
      (enabled && (typeof python !== 'string' || !path.isAbsolute(python) ||
        typeof pythonPath !== 'string' || !path.isAbsolute(pythonPath) ||
        typeof baseUrl !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/(?:[A-Za-z0-9._/-]+\/)?v1$/.test(baseUrl) ||
        model !== '@current'))) {
    throw error('MEMORY_CONFIGURATION_INVALID');
  }
  const healthStore = createPersonalHealthStore({ root, onChange: flushObserved });
  const curated = createCuratedMemoryStore({ root });
  const timeline = createConversationTimelineStore({ root });
  const cleanupQueue = createMemoryCleanupQueue({
    root,
    executeItem: (ownerId, item) => manager.fastDeleteItem(ownerId, {
      kind: item.kind,
      id: item.targetId,
      deleteConversationSnippets: item.deleteConversationSnippets === true,
    }),
  });
  let idleChecker = null;
  const listAutoItemsForOwner = async (ownerId, store, now = Date.now()) => {
    const autoItems = [];
    if (!enabled || closing || erasingOwners.has(ownerId)) return autoItems;
    for (const kind of ['cognition', 'entity', 'relationship', 'event']) {
      try {
        const world = await manager.query(ownerId, 'query_world', { operation: 'list', object_kind: kind, include_history: false });
        for (const raw of world?.items ?? []) {
          const text = typeof (raw?.value?.content ?? raw?.value?.canonical_name) === 'string'
            ? (raw.value.content ?? raw.value.canonical_name).slice(0, 4000) : '';
          const base = {
            id: raw.item_id,
            kind: raw.object_kind,
            text,
            currentState: raw.current_state === 'current' ? 'current' : 'not_current',
            createdAt: raw.created_at ?? raw.updated_at ?? '',
            updatedAt: raw.updated_at ?? '',
            lifecycle: {
              invalidAt: raw.lifecycle?.invalid_at ?? null,
              archivedAt: raw.lifecycle?.archived_at ?? null,
              mutedAt: raw.lifecycle?.muted_at ?? null,
            },
            sourceCount: Array.isArray(raw.provenance) ? raw.provenance.length : 0,
          };
          autoItems.push(curated.applyOverlayToAutoItem(base, store, now));
        }
      } catch { /* World may be unavailable; continue with manual items. */ }
    }
    return autoItems;
  };
  const consolidator = createMemoryConsolidator({
    root,
    curated,
    listAutoItems: listAutoItemsForOwner,
    refreshPortrait: (ownerId, opts) => manager.generatePortrait(ownerId, opts),
    enqueueCleanup: (ownerId, items) => cleanupQueue.enqueue(ownerId, {
      items,
      source: 'idle_consolidation',
      requireApproval: false,
      reason: '空闲时段自动整理',
    }),
    pruneTimelineNoise: ownerId => timeline.pruneNoise(ownerId),
    isOwnerIdle: ownerId => (typeof idleChecker === 'function' ? idleChecker(ownerId) : { hasActiveRun: false, lastActivityMs: 0 }),
  });
  const entries = new Map();
  const erasingOwners=new Set();
  const failures = new Map();
  const boundaryFailures = new Map();
  const flushFlights = new Map();
  const retryTimers = new Map();
  const retryCounts = new Map();
  const activeCleanups = new Map();
  const cleanupRecoveryFlights = new Map();
  const runtimeFailures = new Map();
  const runtimeGenerations = new Map();
  const repairingOwners = new Set();
  const repairFlights = new Map();
  const startupWorlds = new Set();
  const formationOwners = new Set();
  const outboxQueues = new Map();
  const homePromises = new Map();
  const prepareConversationCleanup = async (ownerId, record) => {
    const plan = cleanupDeletedMemory
      ? await cleanupDeletedMemory(ownerId, { ...record.cleanup, prepareOnly: true, journalManaged: true })
      : { conversationTargets: [] };
    if (!Array.isArray(plan?.conversationTargets)) throw error('MEMORY_CLEANUP_PENDING');
    const pending = await queueOutbox(ownerId, () => readOutbox(ownerId));
    return { ...plan, pendingBoundaryIds: pending.items.filter(item => record.cleanup.sourceTexts?.some(text =>
      item.boundary.source_messages?.some(message => message.content.includes(text)))).map(item => item.boundary.event_id) };
  };
  const eraseConversationSnippets = async (ownerId, record) => {
    const result = await withOwner(ownerId, entry => entry.rpc.request('query_command_receipt', { command_id: record.command.command_id }));
    if(['rejected','revision_conflict'].includes((result.receipt??result).result_state))return {notApplied:true};
    if (!['applied', 'no_change'].includes((result.receipt ?? result).result_state)) throw error('MEMORY_CLEANUP_PENDING');
    await discardOutboxSources(ownerId, { sourceTexts: record.cleanup.sourceTexts, boundaryIds: record.cleanup.pendingBoundaryIds });
    return cleanupDeletedMemory ? cleanupDeletedMemory(ownerId, { ...record.cleanup, affectedIds: [], journalManaged: true }) : { snippetsVerified: true };
  };
  const journal = createMemoryCommandJournal({ root, prepareCleanup: prepareConversationCleanup, eraseSnippets: eraseConversationSnippets });
  const commandFlights = new Map();
  const actions = createMemoryActions({ root, manager: () => manager, schedule: scheduleRetry,
    redactJournal: (ownerId, row) => journal.redactTargets(ownerId,
      [row.arguments?.id, row.target?.id, row.command?.targetId, ...(row.affectedIds ?? [])].filter(Boolean),
      { sourceTexts: [row.arguments?.text, row.source?.text, row.source?.message?.content,
        row.command?.payload?.correction_text].filter(value => typeof value === 'string' && value) }) });
  let closing = false;
  let startQueue = Promise.resolve();
  let sourceVersion;
  const readSourceVersion = () => sourceVersion ??= readFile(path.join(path.dirname(pythonPath), 'pyproject.toml'), 'utf8')
    .then(text => text.match(/\[project\]([^]*?)(?=\n\[|$)/)?.[1]
      .match(/^version\s*=\s*"([0-9A-Za-z.+-]+)"/m)?.[1] ?? null).catch(() => null);

  async function resolveProcessingRoute(ownerId, sessionId = null) {
    let selected;
    try {
      selected = sessionId !== null && typeof processingRoute === 'function'
        ? await processingRoute(ownerId, sessionId)
        : typeof defaultProcessingRoute === 'function' ? await defaultProcessingRoute(ownerId)
        : { profileId: 'formal-local-memory-route', baseUrl, model,
          credential: await credential(ownerId), routeFingerprint: null, modelTier: 'local' };
    } catch { throw error('MEMORY_MODEL_UNAVAILABLE'); }
    if (!selected || typeof selected !== 'object' || Array.isArray(selected) ||
        typeof selected.profileId !== 'string' || !selected.profileId || selected.profileId.length > 160 ||
        typeof selected.baseUrl !== 'string' || selected.baseUrl.length > 2048 ||
        typeof selected.model !== 'string' || !/^[A-Za-z0-9._:/@-]{1,128}$/.test(selected.model) ||
        typeof selected.credential !== 'string' || !selected.credential || selected.credential.length > 4096 ||
        selected.routeFingerprint !== null &&
          (typeof selected.routeFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(selected.routeFingerprint))) {
      throw error('MEMORY_MODEL_UNAVAILABLE');
    }
    const normalizedBaseUrl = normalizeApiBaseUrl(selected.baseUrl);
    if (!normalizedBaseUrl) throw error('MEMORY_MODEL_UNAVAILABLE');
    const modelTier = modelTierFor(selected);
    const identity = processingRouteIdentity(normalizedBaseUrl);
    return { profileId: selected.profileId, baseUrl: normalizedBaseUrl, model: selected.model,
      credential: selected.credential, routeFingerprint: selected.routeFingerprint,
      modelTier,
      sessionScoped: identity.sessionScoped,
      key: JSON.stringify([selected.profileId, identity.baseUrl, selected.model,
        selected.routeFingerprint, modelTier]) };
  }

  async function preparePrivateHome(ownerId) {
    const accountRoot = await ensurePrivateDirectory(path.join(root, 'accounts', ownerId));
    const home = await ensurePrivateDirectory(path.join(accountRoot, 'memory-home'));
    const data = await ensurePrivateDirectory(path.join(home, 'memoweft'));
    for (const name of ['memoweft.sqlite3', 'memoweft.sqlite3-wal', 'memoweft.sqlite3-shm']) {
      const file = path.join(data, name);
      const info = await lstat(file).catch((cause) => {
        if (cause?.code === 'ENOENT') return null;
        throw cause;
      });
      if (info) await ensurePrivateFile(file);
    }
    return home;
  }
  function privateHome(ownerId) {
    if (!homePromises.has(ownerId)) {
      const work = preparePrivateHome(ownerId).catch((cause) => {
        homePromises.delete(ownerId);
        throw cause;
      });
      homePromises.set(ownerId, work);
    }
    return homePromises.get(ownerId);
  }

  const outboxFile = (ownerId) => path.join(root, 'accounts', ownerId, 'memory-home', 'boundary-outbox.json');
  function queueOutbox(ownerId, task) {
    const prior = outboxQueues.get(ownerId) ?? Promise.resolve();
    const work = prior.catch(() => {}).then(task);
    outboxQueues.set(ownerId, work.catch(() => {}));
    return work;
  }
  async function readOutbox(ownerId) {
    const file = outboxFile(ownerId);
    const info = await lstat(file).catch((cause) => cause?.code === 'ENOENT' ? null : Promise.reject(cause));
    if (!info) return { version: 2, ownerId, items: [],
      discardedBoundaryCount: 0, lastFailureCode: null };
    await ensurePrivateFile(file);
    if (!info.isFile()) throw error('MEMORY_OUTBOX_CORRUPT');
    let state;
    try { state = JSON.parse(await readFile(file, 'utf8')); }
    catch { throw error('MEMORY_OUTBOX_CORRUPT'); }
    if (![1, 2].includes(state?.version) || state?.ownerId !== ownerId || !Array.isArray(state.items)) {
      throw error('MEMORY_OUTBOX_CORRUPT');
    }
    const items = state.items.map((item) => state.version === 1
      ? { boundary: item, blocked: false, lastFailureCode: null } : item);
    if (items.some((item) => !item || typeof item !== 'object' ||
        !item.boundary || typeof item.boundary !== 'object' ||
        typeof item.boundary.event_id !== 'string' ||
        typeof item.blocked !== 'boolean' ||
        (item.lastFailureCode !== null &&
          (typeof item.lastFailureCode !== 'string' || item.lastFailureCode.length > 80)))) {
      throw error('MEMORY_OUTBOX_CORRUPT');
    }
    if (state.version === 2 &&
        (!Number.isSafeInteger(state.discardedBoundaryCount) || state.discardedBoundaryCount < 0 ||
          (state.lastFailureCode !== null &&
            (typeof state.lastFailureCode !== 'string' || state.lastFailureCode.length > 80)))) {
      throw error('MEMORY_OUTBOX_CORRUPT');
    }
    return { version: 2, ownerId, items,
      discardedBoundaryCount: state.version === 2 ? state.discardedBoundaryCount : 0,
      lastFailureCode: state.version === 2 ? state.lastFailureCode : null };
  }
  async function writeOutbox(ownerId, state) {
    const file = outboxFile(ownerId);
    const body = JSON.stringify(state);
    const releaseWrite = await enterProfileWrite(file);
    const tmp = `${file}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(tmp, 'wx', 0o600);
      await handle.writeFile(body, 'utf8');
      await handle.sync();
      await handle.close(); handle = null;
      await ensurePrivateFile(tmp);
      await rename(tmp, file);
      await ensurePrivateFile(file);
    } finally {
      await handle?.close().catch(() => {});
      await rm(tmp, { force: true }).catch(() => {});
      releaseWrite();
    }
  }

  const boundaryFailureCode = (cause) => {
    // Initialization failure is not a conflict in the source. Keep its existing
    // outbox row replayable after repair/restart, including Core internal_error.
    if (cause?.memoryRuntimeFailure) return 'MEMORY_PROCESS_UNAVAILABLE';
    if (cause?.code === 'hard_deleted_source') return 'MEMORY_SOURCE_DELETED';
    if (cause?.code === 'internal_error') return 'MEMORY_BOUNDARY_BLOCKED';
    if (['MEMORY_PROCESS_UNAVAILABLE', 'MEMORY_TIMEOUT', 'MEMORY_BUSY', 'MEMORY_CLOSING',
      'MEMORY_MODEL_UNAVAILABLE'].includes(cause?.code)) {
      return cause.code;
    }
    return 'MEMORY_BOUNDARY_FAILED';
  };
  async function noteBoundaryFailure(ownerId, eventId, cause, generation = runtimeGeneration(ownerId)) {
    const code = boundaryFailureCode(cause);
    if (runtimeCurrent(ownerId, generation)) boundaryFailures.set(ownerId, code);
    // A received failure still owns its durable source bookkeeping, even if
    // repair has retired the worker. Only live runtime state is generation-bound.
    await queueOutbox(ownerId, async () => {
      const latest = await readOutbox(ownerId);
      const row = latest.items.find((item) => item.boundary.event_id === eventId);
      if (!row) return;
      if (code === 'MEMORY_SOURCE_DELETED') {
        latest.items = latest.items.filter((item) => item !== row);
        latest.discardedBoundaryCount++;
        latest.lastFailureCode = code;
        await writeOutbox(ownerId, latest);
        return;
      }
      row.lastFailureCode = code;
      // Core currently reports both hard-deleted origins and ordinary evidence conflicts as
      // internal_error. Keep the original privately for review; never silently replay it.
      row.blocked = code === 'MEMORY_BOUNDARY_BLOCKED';
      await writeOutbox(ownerId, latest);
    });
    const backlog = await outboxStatus(ownerId);
    if (!runtimeCurrent(ownerId, generation)) return code;
    const entry = entries.get(ownerId);
    if (entry) entry.backlogCount = backlog.pendingBoundaryCount;
    if (code === 'MEMORY_SOURCE_DELETED' && backlog.pendingBoundaryCount === 0) {
      boundaryFailures.delete(ownerId);
    }
    return code;
  }
  async function outboxStatus(ownerId) {
    const state = await queueOutbox(ownerId, () => readOutbox(ownerId));
    const blockedBoundaryCount = state.items.filter((item) => item.blocked).length;
    return { pendingBoundaryCount: state.items.length, blockedBoundaryCount,
      discardedBoundaryCount: state.discardedBoundaryCount,
      lastFailureCode: state.items.findLast((item) => item.lastFailureCode)?.lastFailureCode ??
        state.lastFailureCode };
  }
  function runtimeStopped(ownerId) { return runtimeFailures.get(ownerId)?.stopped === true; }
  function runtimeGeneration(ownerId) { return runtimeGenerations.get(ownerId) ?? 0; }
  function runtimeCurrent(ownerId, generation) { return generation === runtimeGeneration(ownerId) && !repairingOwners.has(ownerId); }
  function assertRuntimeCurrent(ownerId, generation) {
    if (!runtimeCurrent(ownerId, generation)) throw Object.assign(error('MEMORY_CLOSING'), { runtimeCancelled: true });
  }
  function recordRuntimeFailure(ownerId, entry, cause, initializing = false) {
    if (!rpcFactory.managedRuntime || closing || !runtimeCurrent(ownerId, entry.generation)) return;
    // Core 2112aa8 protocol_v2.py:134-140,334-336 validates this immutable
    // initialization argument; 813-825 shows why internal_error is NOT safe here.
    const confirmed = ['MEMORY_COMPONENT_MISSING', 'MEMORY_COMPONENT_HASH_MISMATCH'].includes(cause?.code) ||
      cause?.executionFailure === true || initializing && cause?.coreError === true &&
      cause.requestMethod === 'initialize' && ['invalid_subject_id'].includes(cause.code);
    // A nonzero exit (even before capabilities) gives no cause. Unknown startup
    // failures share the same finite budget as disconnects and timeouts.
    if (!initializing && !confirmed &&
        !['MEMORY_PROCESS_UNAVAILABLE', 'MEMORY_TIMEOUT', 'MEMORY_PROTOCOL_ERROR'].includes(cause?.code)) return;
    cause.memoryRuntimeFailure = true;
    if (entry.runtimeFailure) return;
    entry.runtimeFailure = true;
    const attempts = (runtimeFailures.get(ownerId)?.attempts ?? 0) + 1;
    runtimeFailures.set(ownerId, { attempts, stopped: confirmed || attempts >= 3,
      code: cause?.code ?? 'MEMORY_UNAVAILABLE' });
    failures.set(ownerId, cause?.code ?? 'MEMORY_UNAVAILABLE');
    clearTimeout(retryTimers.get(ownerId)); retryTimers.delete(ownerId);
    // Reuse the startup/recovery path; no additional queue or timer.
    startupWorlds.add(ownerId);
    scheduleRetry(ownerId);
  }
  function scheduleRetry(ownerId, immediate = false, generation = runtimeGeneration(ownerId)) {
    if (closing || !runtimeCurrent(ownerId, generation) || runtimeStopped(ownerId) || retryTimers.has(ownerId)) return;
    const attempt = retryCounts.get(ownerId) ?? 0;
    const timer = setTimeout(() => {
      if (!runtimeCurrent(ownerId, generation) || retryTimers.get(ownerId) !== timer) return;
      retryTimers.delete(ownerId);
      const active = flushFlights.get(ownerId);
      if (active) {
        // This wake-up may belong to a boundary queued after the active drain's
        // snapshot. Keep it until that drain finishes instead of consuming it.
        void active.finally(() => scheduleRetry(ownerId, true, generation)).catch(() => {});
        return;
      }
      void flushPending(ownerId, generation).catch(() => {});
    }, immediate ? 0 : Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)));
    timer.unref?.(); retryTimers.set(ownerId, timer);
  }
  function flushPending(ownerId, generation = runtimeGeneration(ownerId)) {
    if (!runtimeCurrent(ownerId, generation)) return Promise.resolve(new Map());
    if (flushFlights.has(ownerId)) return flushFlights.get(ownerId);
    const work = drainPending(ownerId, generation).finally(() => {
      if (flushFlights.get(ownerId) === work) flushFlights.delete(ownerId);
      if (!closing && runtimeCurrent(ownerId,generation) && !cleanupRecoveryFlights.has(ownerId)) {
        const recovery=Promise.resolve().then(()=>manager.resumeAfterTurn(ownerId)).catch(()=>scheduleRetry(ownerId))
          .finally(()=>{if(cleanupRecoveryFlights.get(ownerId)===recovery)cleanupRecoveryFlights.delete(ownerId);});
        cleanupRecoveryFlights.set(ownerId,recovery);
      }
    });
    flushFlights.set(ownerId, work);
    return work;
  }
  async function drainPending(ownerId, generation) {
    const results = new Map();
    if (closing || !runtimeCurrent(ownerId, generation) || runtimeStopped(ownerId) || erasingOwners.has(ownerId)) return results;
    const retry = immediate => scheduleRetry(ownerId, immediate, generation);
    clearTimeout(retryTimers.get(ownerId)); retryTimers.delete(ownerId);
    let pending;
    try { pending = await queueOutbox(ownerId, () => readOutbox(ownerId)); }
    catch { if (runtimeCurrent(ownerId, generation)) failures.set(ownerId, 'MEMORY_OUTBOX_CORRUPT'); return results; }
    if (!runtimeCurrent(ownerId, generation)) return results;
    // An empty host outbox does not mean Core has finished formation. Open
    // existing worlds on startup even without a UI/status request, and use
    // the existing retry schedule if the model route is not yet available.
    if (!pending.items.length && startupWorlds.has(ownerId)) {
      try { await withOwner(ownerId, () => {}); }
      catch (cause) {
        if (!runtimeCurrent(ownerId, generation)) return results;
        failures.set(ownerId, cause?.code ?? 'MEMORY_UNAVAILABLE');
        retry();
        retryCounts.set(ownerId, (retryCounts.get(ownerId) ?? 0) + 1);
      }
    }
    for (const row of pending.items) {
      if (closing || !runtimeCurrent(ownerId, generation) || row.blocked) break;
      const boundary = row.boundary;
      try {
        const result = await withOwner(ownerId, entry => entry.rpc.request('ingest_boundary', { boundary }),
          row.offline === true ? null : boundary.parent_session_id);
        // Finish the issued delivery before retiring this drain. Its Core
        // acknowledgement must remove the existing row and reach the caller.
        formationOwners.add(ownerId);
        await queueOutbox(ownerId, async () => {
          const latest = await readOutbox(ownerId);
          latest.items = latest.items.filter(item => item.boundary.event_id !== boundary.event_id);
          await writeOutbox(ownerId, latest);
        });
        results.set(boundary.event_id, { state: 'accepted', jobState: result?.job_state ?? 'unknown' });
        if (!runtimeCurrent(ownerId, generation)) return results;
        retryCounts.delete(ownerId);
      } catch (cause) {
        // Cancellation before admission has no Core outcome to acknowledge.
        if (cause?.runtimeCancelled) return results;
        let code;
        try { code = await noteBoundaryFailure(ownerId, boundary.event_id, cause, generation); }
        catch { code = 'MEMORY_OUTBOX_CORRUPT'; if (runtimeCurrent(ownerId, generation)) failures.set(ownerId, code); }
        results.set(boundary.event_id, { state: code === 'MEMORY_SOURCE_DELETED' ? 'discarded'
          : ['MEMORY_BOUNDARY_BLOCKED', 'MEMORY_OUTBOX_CORRUPT'].includes(code) ? 'blocked' : 'queued', reasonCode: code });
        if (!runtimeCurrent(ownerId, generation)) return results;
        if (code === 'MEMORY_SOURCE_DELETED') continue;
        if (!['MEMORY_BOUNDARY_BLOCKED', 'MEMORY_OUTBOX_CORRUPT'].includes(code)) {
          retry(); retryCounts.set(ownerId, (retryCounts.get(ownerId) ?? 0) + 1);
        }
        break;
      }
    }
    const backlog = await outboxStatus(ownerId);
    if (!runtimeCurrent(ownerId, generation)) return results;
    const entry = entries.get(ownerId);
    if (entry) entry.backlogCount = backlog.pendingBoundaryCount;
    if (!backlog.pendingBoundaryCount) boundaryFailures.delete(ownerId);
    else if (!backlog.blockedBoundaryCount) retry();
    // Keep polling accepted jobs and durable user actions without requiring a UI read.
    void actions.resume(ownerId).catch(() => retry());
    try {
      if (formationOwners.has(ownerId)) {
        let pollingEntry;
        const poll = withOwner(ownerId, async entry => {
          pollingEntry = entry; entry.recoveryFlight = poll;
          if (!entry.capabilities?.methods?.includes('query_jobs')) return;
          const result = await entry.rpc.request('query_jobs', { operation: 'list', states: UNFINISHED_JOB_STATES });
          if (!runtimeCurrent(ownerId, generation)) return;
          // A settled job is never replayed here; the owner retries it from the memory warning.
          const pending = (result.jobs ?? []).some(job => ['pending', 'processing', 'retry'].includes(job.worker?.state));
          if (pending || await actions.pending(ownerId)) {
            if (!runtimeCurrent(ownerId, generation)) return;
            retryCounts.set(ownerId, (retryCounts.get(ownerId) ?? 0) + 1); retry();
          } else if (runtimeCurrent(ownerId, generation)) { retryCounts.delete(ownerId); formationOwners.delete(ownerId); }
        });
        try { await poll; }
        finally { if (pollingEntry?.recoveryFlight === poll) delete pollingEntry.recoveryFlight; }
      }
    } catch { retry(); }
    return results;
  }

  async function prepare(ownerId, sessionId = null, generation = runtimeGeneration(ownerId)) {
    if (closing) throw error('MEMORY_CLOSING');
    assertRuntimeCurrent(ownerId, generation);
    if (runtimeStopped(ownerId)) throw Object.assign(error(runtimeFailures.get(ownerId).code), { memoryRuntimeFailure: true });
    const existing = entries.get(ownerId);
    // A worker can disconnect between requests, with no pending RPC to reject.
    if (rpcFactory.managedRuntime && existing?.ready && !existing.rpc.child) {
      existing.ready = false;
      recordRuntimeFailure(ownerId, existing, error('MEMORY_PROCESS_UNAVAILABLE'));
      if (runtimeStopped(ownerId)) throw Object.assign(error(runtimeFailures.get(ownerId).code), { memoryRuntimeFailure: true });
    }
    let runtimeValidated = false;
    if (!existing?.ready || !existing.rpc.child) {
      try { await rpcFactory.validate?.(); }
      catch (cause) { recordRuntimeFailure(ownerId, { generation }, cause, true); throw cause; }
      assertRuntimeCurrent(ownerId, generation);
      runtimeValidated = true;
    }
    let selected = null;
    if (sessionId !== null || !existing?.ready || !existing.rpc.child) {
      try { selected = erasingOwners.has(ownerId) ? {baseUrl,model:'@current',credential:null,modelTier:'local',sessionScoped:false,key:'erased-read-only',readOnly:true} : await resolveProcessingRoute(ownerId, sessionId); }
      catch (cause) {
        // A freshly erased account has no model settings or credentials. Core
        // still opens the genuinely empty store for read-only list/search/export.
        const marker = sessionId === null && await readFile(path.join(root,'accounts',ownerId,'data-erased.json'),'utf8').then(JSON.parse).catch(()=>null);
        if (marker?.ownerId === ownerId) selected = {baseUrl,model:'@current',credential:null,modelTier:'local',sessionScoped:false,key:'erased-read-only',readOnly:true};
        else {
        if (sessionId !== null && existing && existing.active === 0 && !(retainLocalWorker && existing.modelTier === 'local')) {
          entries.delete(ownerId); await existing.rpc.close().catch(() => {});
        }
        throw cause;
        }
      }
    }
    assertRuntimeCurrent(ownerId, generation);
    if (existing?.ready && existing.rpc.child &&
        (selected === null || existing.routeKey === selected.key)) return existing;
    if (existing?.initializing) return existing.initializing;
    // Background status/retry polling must not turn a foreground model-route
    // switch into MEMORY_BUSY. It never calls DSH or changes the selected route.
    if (existing?.recoveryFlight) await existing.recoveryFlight.catch(() => {});
    assertRuntimeCurrent(ownerId, generation);
    if (existing?.active > 0) throw error('MEMORY_BUSY');
    if (existing) { entries.delete(ownerId); await existing.rpc.close().catch(() => {}); }
    assertRuntimeCurrent(ownerId, generation);
    if (entries.size >= maxActiveOwners) {
      const idle = [...entries.entries()].filter(([, entry]) => entry.active === 0 && !entry.initializing)
        .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      if (!idle) throw error('MEMORY_BUSY');
      entries.delete(idle[0]);
      await idle[1].rpc.close();
    }
    assertRuntimeCurrent(ownerId, generation);
    if (!runtimeValidated) {
      try { await rpcFactory.validate?.(); }
      catch (cause) { recordRuntimeFailure(ownerId, { generation }, cause, true); throw cause; }
      assertRuntimeCurrent(ownerId, generation);
    }
    const home = await privateHome(ownerId);
    assertRuntimeCurrent(ownerId, generation);
    if (closing) throw error('MEMORY_CLOSING');
    const rpc = rpcFactory({ python, pythonPath,
      env: { MEMOWEFT_BASE_URL: selected.baseUrl, MEMOWEFT_WORLD_MODEL: selected.model,
        MEMOWEFT_DSH_SESSION_SCOPE: selected.sessionScoped ? '1' : '0' } });
    const entry = { rpc, generation, ready: false, active: 0, lastUsed: Date.now(),
      capabilities: null, routeReady: false, backlogCount: null, initializing: null,
      routeKey: selected.key, modelTier: selected.modelTier };
    const request = rpc.request.bind(rpc);
    rpc.request = (method, ...args) => {
      // Admission only: old entries cannot issue the next RPC in a multi-step
      // action. An already-issued promise is never replaced or post-filtered;
      // its caller must receive the outcome and finish redaction/acknowledgement.
      // shutdown belongs to disposal, which must also work for retired entries.
      if (method !== 'shutdown') assertRuntimeCurrent(ownerId, generation);
      return request(method, ...args);
    };
    entries.set(ownerId, entry);
    entry.initializing = (async () => {
      const before = await rpc.request('capabilities');
      assertRuntimeCurrent(ownerId, generation);
      if (before?.protocol !== 'memoweft.dsh_rpc' || before?.protocol_version !== 2 ||
          before?.schema_version !== 1 || !Array.isArray(before?.methods) ||
          REQUIRED_METHODS.some((name) => !before.methods.includes(name))) {
        throw error('MEMORY_PROTOCOL_INCOMPATIBLE');
      }
      let lang = 'zh';
      try { if (await language() === 'en') lang = 'en'; } catch { /* No UI preference available; preserve Chinese. */ }
      const initialized = await rpc.request('initialize', {
        session_id: 'weftmate-personal-host', dsh_home: home, subject_id: ownerId,
        platform: 'dsh', model_tier: selected.modelTier, lang, auto_route: !selected.readOnly,
        model_api_key: selected.credential,
      });
      assertRuntimeCurrent(ownerId, generation);
      if (initialized?.runtime?.subject_id !== ownerId ||
          path.resolve(initialized.runtime.db_path ?? '') !== path.join(home, 'memoweft', 'memoweft.sqlite3')) {
        throw error('MEMORY_IDENTITY_MISMATCH');
      }
      const capabilities = initialized.capabilities;
      if (!capabilities || capabilities.subject_id !== ownerId ||
          !Array.isArray(capabilities?.services?.command?.operations)) {
        throw error('MEMORY_PROTOCOL_INCOMPATIBLE');
      }
      entry.capabilities = capabilities;
      const health = await rpc.request('health');
      assertRuntimeCurrent(ownerId, generation);
      if (health?.runtime?.subject_id !== ownerId) throw error('MEMORY_IDENTITY_MISMATCH');
      entry.routeReady = health.runtime.route_ready === true;
      const backlog = await outboxStatus(ownerId);
      assertRuntimeCurrent(ownerId, generation);
      entry.backlogCount = backlog.pendingBoundaryCount;
      if (backlog.pendingBoundaryCount > 0) boundaryFailures.set(ownerId,
        backlog.lastFailureCode === 'MEMORY_SOURCE_DELETED' ? 'MEMORY_BOUNDARY_PENDING'
          : backlog.lastFailureCode ?? 'MEMORY_BOUNDARY_PENDING');
      entry.ready = true;
      startupWorlds.delete(ownerId);
      entry.initializing = null;
      failures.delete(ownerId);
      scheduleRetry(ownerId, true, generation);
      return entry;
    })().catch(async (cause) => {
      entry.initializing = null;
      entry.ready = false;
      if (entries.get(ownerId) === entry) entries.delete(ownerId);
      // Preserve initialization provenance even after retirement. It describes
      // this failure, not a conflict in a boundary that has not been sent yet.
      if (rpcFactory.managedRuntime) cause.memoryRuntimeFailure = true;
      if (runtimeCurrent(ownerId, generation)) {
        failures.set(ownerId, cause?.code ?? 'MEMORY_UNAVAILABLE');
        recordRuntimeFailure(ownerId, entry, cause, true);
      }
      await rpc.close().catch(() => {});
      throw cause;
    });
    return entry.initializing;
  }

  function acquire(ownerId, sessionId = null) {
    owner(ownerId);
    if (!enabled) throw error('MEMORY_DISABLED');
    if (closing) throw error('MEMORY_CLOSING');
    const generation = runtimeGeneration(ownerId);
    assertRuntimeCurrent(ownerId, generation);
    const work = startQueue.then(() => prepare(ownerId, sessionId, generation));
    startQueue = work.catch(() => {});
    return work;
  }

  async function withOwner(ownerId, work, sessionId = null) {
    const entry = await acquire(ownerId, sessionId);
    assertRuntimeCurrent(ownerId, entry.generation);
    entry.active++;
    entry.lastUsed = Date.now();
    try { return await work(entry); }
    catch (cause) {
      // Preserve the original error too. A retired request cannot charge the
      // replacement's budget or overwrite its status, but still owns its result.
      if (runtimeCurrent(ownerId, entry.generation)) {
        recordRuntimeFailure(ownerId, entry, cause);
        if (cause?.code === 'MEMORY_PROCESS_UNAVAILABLE' || cause?.code === 'MEMORY_TIMEOUT' ||
            cause?.code === 'MEMORY_PROTOCOL_ERROR') {
          entry.ready = false;
          failures.set(ownerId, cause.code);
        }
      }
      throw cause;
    } finally { entry.active--; entry.lastUsed = Date.now(); }
  }

  async function flushObserved(ownerId) {
    if (!enabled) return healthStore.memoryStatus(ownerId);
    return withOwner(ownerId, (entry) => flushObservedEntry(ownerId, entry));
  }
  async function flushObservedEntry(ownerId, entry) {
    if (entry.capabilities?.observed_evidence !== 1 || entry.capabilities?.recall_model_tier !== true) {
      return healthStore.memoryStatus(ownerId);
    }
    return healthStore.flushObserved(ownerId, (method, params) => entry.rpc.request(method, params));
  }

  const commandOperations = (entry) => new Set(entry?.capabilities?.services?.command?.operations ?? []);
  const capabilities = (entry) => ({ list: Boolean(entry?.ready), source: Boolean(entry?.ready),
    inject: Boolean(entry?.ready && entry.routeReady),
    correct: Boolean(entry?.ready && commandOperations(entry).has('correct_world_item')),
    mute: Boolean(entry?.ready && commandOperations(entry).has('mute_world_item')),
    deleteEvidence: Boolean(entry?.ready && commandOperations(entry).has('delete_evidence')),
    deleteWorldItem: Boolean(entry?.ready && commandOperations(entry).has('delete_world_item')) });

  async function cleanupAfterDelete(ownerId, command, result, marker = null) {
    if (!['delete_evidence', 'delete_world_item'].includes(command.operation)) return result;
    const receipt = result?.receipt ?? result;
    if (!['applied', 'no_change'].includes(receipt?.result_state)) return result;
    if (marker?.cleanupCompleted === true && !marker.cleanup) return result;
    const cleanupKey = `${ownerId}\0${marker?.requestId ?? command.command_id}`;
    const cleanup = activeCleanups.get(cleanupKey) ?? { ownerId, count: 0,
      row: { requestId: marker?.requestId ?? command.command_id, kind: command.target_kind, id: command.target_id } };
    cleanup.count++; activeCleanups.set(cleanupKey, cleanup);
    const ids = [command.target_id, ...(Array.isArray(receipt.affected_ids)
      ? receipt.affected_ids.filter((id) => typeof id === 'string' && id.length <= 512) : [])];
    try {
      await actions.redact(ownerId, { affectedIds: ids, sourceTexts: marker?.cleanup?.sourceTexts ?? [], completedRequestId: marker?.requestId });
      // Drain outside the journal lock: a drain may inspect action receipts.
      await flushFlights.get(ownerId)?.catch(() => {});
      if (marker) await journal.finishCleanup(ownerId, marker.requestId, async current => {
        if (current.cleanup?.conversationId) return { snippetsVerified: true };
        await discardOutboxSources(ownerId, { sourceTexts: current.cleanup?.sourceTexts, boundaryIds: current.cleanup?.pendingBoundaryIds });
        return cleanupDeletedMemory ? cleanupDeletedMemory(ownerId, { ...current.cleanup, affectedIds: ids,
          sourceTexts: current.cleanup?.sourceTexts ?? [], deleteConversationSnippets: current.cleanup?.deleteConversationSnippets === true,
          journalManaged: true }) : { snippetsVerified: true };
      });
      else if (cleanupDeletedMemory) await cleanupDeletedMemory(ownerId, { affectedIds: ids, sourceTexts: [], deleteConversationSnippets: false });
      await journal.redactTargets(ownerId, ids, { sourceTexts: marker?.cleanup?.sourceTexts ?? [] });
      if (command.operation === 'delete_world_item') {
        await curated.removeAnnotation(ownerId, command.target_kind, command.target_id).catch(() => {});
      }
      if (marker?.cleanup?.sourceTexts?.length) {
        await timeline.eraseMatchingTexts(ownerId, marker.cleanup.sourceTexts).catch(() => {});
      }
      return result;
    }
    catch (cause) {
      console.error(`[weftmate-memory] cleanupAfterDelete pending (${marker?.requestId ?? command.command_id}): ${cause?.code || cause?.name || cause?.message || 'unknown'}`);
      const pending = { ...receipt,
        storage_cleanup: { state: 'pending', detail_code: 'host_journal_cleanup_pending' } };
      return result?.receipt ? { ...result, receipt: pending } : pending;
    } finally {
      if (--cleanup.count === 0) activeCleanups.delete(cleanupKey);
    }
  }

  async function discardOutboxSources(ownerId, { sessionId = null, sourceTexts = [], boundaryIds = [] } = {}) {
    if (!sessionId && !sourceTexts.length && !boundaryIds.length) return;
    await queueOutbox(ownerId, async () => {
      const state = await readOutbox(ownerId);
      const removed = state.items.filter(item => boundaryIds.includes(item.boundary.event_id) || sessionId && item.boundary.parent_session_id === sessionId ||
        sourceTexts.some(text => item.boundary.source_messages?.some(message => message.content.includes(text))));
      state.items = state.items.filter(item => !removed.includes(item));
      state.discardedBoundaryCount += removed.length;
      if (removed.length) state.lastFailureCode = 'MEMORY_SOURCE_DELETED';
      await writeOutbox(ownerId, state);
    });
  }

  const startup = enabled ? readdir(path.join(root, 'accounts')).then(async ids => {
    for (const id of ids) if (OWNER.test(id)) {
      const file = path.join(root, 'accounts', id, 'memory-home', 'memoweft', 'memoweft.sqlite3');
      // Metadata only: Core remains the sole reader/writer of its database.
      if (await lstat(file).catch(() => null)) { startupWorlds.add(id); formationOwners.add(id); }
      scheduleRetry(id, true);
    }
  }).catch(() => {}) : Promise.resolve();

  function deterministicPortraitBullets(items) {
    const ordered = [...items].sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) ||
      String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
    const bullets = [];
    for (const item of ordered) {
      let text = stripInternalPromptPrefixes(String(item.text ?? '')).replace(/\s+/g, ' ').trim();
      if (!text || item.secret === true || isSecretMemoryText(text)) continue;
      if (text.startsWith('用户') && text.length > 4) text = text.slice(2).trim();
      if (text.length > 36) text = `${text.slice(0, 35)}…`;
      if (text && !bullets.includes(text)) bullets.push(text);
      if (bullets.length >= 5) break;
    }
    return normalizePortraitBullets(bullets);
  }

  async function synthesizePortraitWithModel(ownerId, items) {
    const route = await resolveProcessingRoute(ownerId, null);
    if (!route?.baseUrl || !route?.credential) return null;
    const endpoint = openAICompatibleEndpoint(route.baseUrl, 'chat/completions');
    const lines = items.slice(0, 24).map((item, idx) =>
      `${idx + 1}. ${item.pinned ? '[置顶] ' : ''}[${item.topic || '画像'}] ${item.text}`).join('\n');
    const response = await fetch(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(12_000),
      headers: {
        authorization: `Bearer ${route.credential}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: route.model,
        temperature: 0.2,
        max_tokens: 320,
        stream: false,
        messages: [
          {
            role: 'system',
            content: '你是用户的个人记忆整理助手。请只根据给定的「用户画像层」有效记忆，提炼 3 到 5 条简洁、克制、可读的中文要点。严格规则：只基于给定记忆，不要编造；严禁输出任何密码、密钥、Token、一次性任务指令、界面吐槽或口语碎片；去掉生硬的“用户”开头，直接用自然短句（每条不超过 34 字）；置顶记忆必须优先保留；只输出 JSON 数组，例如 ["希望被称呼为…", "偏好简洁直观的回答"]，不要输出其他任何文字。',
          },
          { role: 'user', content: lines },
        ],
      }),
    });
    if (!response.ok) return null;
    const data = await response.json().catch(() => null);
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') return null;
    const start = content.indexOf('[');
    const end = content.lastIndexOf(']');
    if (start < 0 || end <= start) return null;
    const parsed = JSON.parse(content.slice(start, end + 1));
    const cleaned = normalizePortraitBullets(parsed);
    return cleaned.length ? cleaned : null;
  }

  const MANUAL_QUERY_STOPWORDS = /(?:还记得|记不记得|记得吗|记得|请问|帮我|告诉我|查一下|查查|看看|有没有|是什么|怎么样|怎么|一下|那个|这个|那些|这些|我的|你的|我们的|关于|之前|刚才|吗|呢|啊|吧|呀|的|了|我|你|他|她|它)/gu;

  function scoreManualMemoryMatch(item, query) {
    const hay = `${item.text} ${(item.tags ?? []).join(' ')}`.normalize('NFKC').toLocaleLowerCase();
    const rawQuery = String(query ?? '').normalize('NFKC').toLocaleLowerCase().trim();
    if (!rawQuery) return 0;
    let score = 0;
    const asciiTokens = rawQuery.match(/[a-z0-9][a-z0-9._-]{1,}/g) ?? [];
    for (const token of new Set(asciiTokens)) {
      if (hay.includes(token)) score += 4;
    }
    const stripped = rawQuery.replace(MANUAL_QUERY_STOPWORDS, ' ');
    const segments = stripped.split(/[\s，。！？,.!?、；;：:（）()【】\[\]《》“”"'`~～·\-—/]+/).filter(Boolean);
    const seenBigrams = new Set();
    for (const seg of segments) {
      if (seg.length >= 2 && hay.includes(seg)) score += 5;
      const cjk = seg.replace(/[^\p{Script=Han}]/gu, '');
      for (let i = 0; i + 2 <= cjk.length; i++) {
        const bi = cjk.slice(i, i + 2);
        if (seenBigrams.has(bi)) continue;
        seenBigrams.add(bi);
        if (hay.includes(bi)) score += 2;
      }
    }
    return score;
  }

  function curatedRecallContext(store, query, budget, { episodes = [], layer = 'all', includeExpired = false } = {}) {
    const now = Date.now();
    const pinnedLines = [];
    const pinnedMemories = [];
    const seenTexts = new Set();
    const seenTopics = new Map();
    const formatMeta = (item) => {
      const bits = [];
      if (item.layer === 'task') bits.push('任务');
      if (item.topic && item.topic !== '个人情况' && item.topic !== '任务上下文') bits.push(item.topic);
      if ((item.version ?? 1) > 1) bits.push(`v${item.version}`);
      if (item.corrected) bits.push('已纠正');
      if (item.expired) bits.push('已过期');
      return bits.length ? `[${bits.join(' · ')}] ` : '';
    };
    const pushPinned = (kind, id, text, extra = {}) => {
      const clean = stripInternalPromptPrefixes(String(text ?? '')).trim();
      if (!clean || seenTexts.has(clean)) return;
      seenTexts.add(clean);
      const prefix = formatMeta(extra);
      pinnedLines.push(`- ${prefix}${clean}`);
      pinnedMemories.push({
        kind, id, summary: clean.slice(0, 600), pinned: true,
        ...(extra.layer ? { layer: extra.layer } : {}),
        ...(extra.topic ? { topic: extra.topic, topicKey: extra.topicKey } : {}),
        ...(extra.version ? { version: extra.version } : {}),
        ...(extra.status ? { status: extra.status } : {}),
      });
    };
    const manualViews = store.manualItems.map(item => manualItemView(item, now));
    // Aggregate by concrete topicKey (keep highest version / most recent updatedAt)
    const aggregatedManual = [];
    for (const view of manualViews) {
      if (view.lifecycle?.mutedAt) continue;
      if ((view.expired || view.retentionStage === 'dormant') && !includeExpired) continue;
      if (layer !== 'all' && view.layer !== layer) continue;
      if (view.topicKey && !view.topicKey.endsWith(':general')) {
        const prevIdx = seenTopics.get(view.topicKey);
        if (prevIdx !== undefined) {
          const prev = aggregatedManual[prevIdx];
          if ((view.version ?? 1) > (prev.version ?? 1) ||
              ((view.version ?? 1) === (prev.version ?? 1) && String(view.updatedAt).localeCompare(String(prev.updatedAt)) > 0)) {
            aggregatedManual[prevIdx] = view;
          }
          continue;
        }
        seenTopics.set(view.topicKey, aggregatedManual.length);
      }
      aggregatedManual.push(view);
    }
    for (const item of aggregatedManual) {
      if (item.pinned) pushPinned('manual', item.id, item.text, item);
    }
    if (layer === 'all' || layer === 'profile') {
      for (const [key, ann] of Object.entries(store.annotations ?? {})) {
        if (ann?.pinned === true && ann?.muted !== true) {
          const sep = key.indexOf(':');
          const kind = sep > 0 ? key.slice(0, sep) : 'cognition';
          const id = sep > 0 ? key.slice(sep + 1) : key;
          const text = ann.editedText || ann.pinnedText;
          if (text) pushPinned(kind, id, text, { layer: ann.layer ?? 'profile', topic: ann.topic, version: ann.version, corrected: Boolean(ann.editedText) });
        }
      }
    }
    const profileLines = [];
    const taskLines = [];
    const manualMemories = [];
    const unpinnedManual = aggregatedManual.filter(item => !item.pinned);
    const ranked = unpinnedManual
      .map((item, idx) => ({ item, idx, score: scoreManualMemoryMatch(item, query) }))
      .sort((a, b) => b.score - a.score || Number(b.item.layer === 'profile') - Number(a.item.layer === 'profile') || a.idx - b.idx);
    for (const { item, score } of ranked) {
      if (score <= 0 && unpinnedManual.length > 6) continue;
      if (seenTexts.has(item.text)) continue;
      seenTexts.add(item.text);
      const tagSuffix = item.tags?.length ? ` [${item.tags.join(' / ')}]` : '';
      const line = `- ${formatMeta(item)}${item.text}${tagSuffix}`;
      if (item.layer === 'task') taskLines.push(line);
      else profileLines.push(line);
      manualMemories.push({
        kind: 'manual', id: item.id, layer: item.layer, topic: item.topic, topicKey: item.topicKey,
        version: item.version, status: item.status, expired: item.expired, corrected: item.corrected,
        summary: item.text.slice(0, 600), ...(item.tags?.length ? { tags: item.tags } : {}),
      });
      if (manualMemories.length >= 10) break;
    }
    const episodeLines = [];
    const episodeMemories = [];
    if ((layer === 'all' || layer === 'episode') && Array.isArray(episodes) && episodes.length) {
      for (const ep of episodes.slice(0, 4)) {
        const day = typeof ep.occurredAt === 'string' ? ep.occurredAt.slice(0, 10) : '';
        const statusTag = ep.expired ? ' · 已过期' : '';
        episodeLines.push(`- [${day}${ep.topic ? ` · ${ep.topic}` : ''}${statusTag}] ${ep.text}`);
        episodeMemories.push({
          kind: 'episode', id: ep.id, layer: 'episode', topic: ep.topic,
          occurredAt: ep.occurredAt, status: ep.status, summary: ep.text.slice(0, 240),
        });
      }
    }
    const sections = [];
    if (pinnedLines.length) {
      sections.push(`【核心画像（用户置顶，每次对话必须遵守）】\n${pinnedLines.join('\n')}`);
    }
    if (profileLines.length) {
      sections.push(`【用户画像与偏好（按主题聚合最新版本）】\n${profileLines.join('\n')}`);
    }
    if (taskLines.length) {
      sections.push(`【当前任务记忆（阶段上下文）】\n${taskLines.join('\n')}`);
    }
    if (episodeLines.length) {
      sections.push(`【相关对话事件时间线（过往讨论记录，可继续检索完整历史）】\n${episodeLines.join('\n')}`);
    }
    let text = sections.join('\n\n');
    if (text.length > budget) text = text.slice(0, budget);
    return {
      text,
      memories: [...pinnedMemories, ...manualMemories, ...episodeMemories],
      hasPinned: pinnedLines.length > 0,
      hasAny: pinnedLines.length > 0 || manualMemories.length > 0 || episodeMemories.length > 0,
    };
  }

  const manager = {
    enabled,
    curated,
    timeline,
    cleanupQueue,
    consolidator,
    setIdleChecker(fn) {
      idleChecker = typeof fn === 'function' ? fn : null;
    },
    async activateItem(ownerId, { kind, id }) {
      owner(ownerId);
      if (kind === 'manual') {
        return { item: await curated.activateItem(ownerId, 'manual', id), worldRevision: 0 };
      }
      if (!['cognition', 'entity', 'relationship', 'event'].includes(kind)) {
        throw error('INVALID_REQUEST');
      }
      await curated.activateItem(ownerId, kind, id);
      const store = await curated.read(ownerId);
      if (enabled && !closing && !erasingOwners.has(ownerId)) {
        try {
          const result = await this.query(ownerId, 'query_world', { operation: 'get', object_kind: kind, item_id: id, include_history: true });
          const raw = result?.item;
          if (raw) {
            const text = typeof (raw?.value?.content ?? raw?.value?.canonical_name) === 'string'
              ? (raw.value.content ?? raw.value.canonical_name).slice(0, 4000) : '';
            const base = {
              id: raw.item_id,
              kind: raw.object_kind,
              text,
              currentState: raw.current_state === 'current' ? 'current' : 'not_current',
              createdAt: raw.created_at ?? raw.updated_at ?? '',
              updatedAt: raw.updated_at ?? '',
              lifecycle: {
                invalidAt: raw.lifecycle?.invalid_at ?? null,
                archivedAt: raw.lifecycle?.archived_at ?? null,
                mutedAt: raw.lifecycle?.muted_at ?? null,
              },
              sourceCount: Array.isArray(raw.provenance) ? raw.provenance.length : 0,
            };
            return { item: curated.applyOverlayToAutoItem(base, store), worldRevision: result.world_revision ?? 0 };
          }
        } catch { /* Fall back to curated annotation confirmation when world is unavailable. */ }
      }
      return { item: { id, kind, retentionStage: 'active', strength: 1 }, worldRevision: 0 };
    },
    async fastDeleteItem(ownerId, { kind, id, deleteConversationSnippets = false } = {}) {
      owner(ownerId);
      if (kind === 'manual') {
        const res = await curated.deleteManual(ownerId, id);
        return res.deleted ? { ok: true, code: 'APPLIED', message: '已删除记忆。' } : { ok: true, code: 'NOT_FOUND', message: '记忆已不存在。' };
      }
      if (kind === 'episode') {
        const res = await timeline.deleteEpisode(ownerId, id);
        return res.deleted ? { ok: true, code: 'APPLIED', message: '已删除对话事件记录。' } : { ok: true, code: 'NOT_FOUND', message: '记录已不存在。' };
      }
      if (!enabled || closing || erasingOwners.has(ownerId)) {
        return { ok: false, code: 'MEMORY_UNAVAILABLE', message: cleanupReasonMessage('MEMORY_UNAVAILABLE') };
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const preview = await this.query(ownerId, 'preview_forget', { target_kind: kind, target_id: id });
          const requestId = `cq-del-${randomUUID()}`;
          const operation = kind === 'evidence' ? 'delete_evidence' : 'delete_world_item';
          const result = await this.submitCommand(ownerId, {
            requestId,
            expectedWorldRevision: preview.world_revision,
            operation,
            targetKind: kind,
            targetId: id,
            deleteConversationSnippets: deleteConversationSnippets === true,
            payload: {
              ...(deleteConversationSnippets === true ? { delete_conversation_snippets: true } : {}),
              ...(typeof preview.forget_scope === 'string' ? { forget_scope: preview.forget_scope } : {}),
            },
          });
          const receipt = result?.receipt ?? result;
          if (['applied', 'no_change'].includes(receipt?.result_state)) {
            return { ok: true, code: 'APPLIED', message: '已删除记忆。', worldRevision: receipt.after_revision };
          }
          if (receipt?.result_state === 'revision_conflict' || ['forget_scope_changed', 'forget_scope_required'].includes(receipt?.rejection_code)) {
            if (attempt === 0) continue;
            return { ok: false, code: 'MEMORY_REVISION_CHANGED', message: cleanupReasonMessage('MEMORY_REVISION_CHANGED') };
          }
          const code = receipt?.rejection_code === 'formation_in_progress' ? 'MEMORY_FORMATION_PENDING'
            : ['shared_source', 'source_evidence_shared', 'source_origin_reused', 'world_item_has_dependents'].includes(receipt?.rejection_code)
              ? 'MEMORY_DELETE_CONFLICT'
              : 'MEMORY_COMMAND_REJECTED';
          return { ok: false, code, message: cleanupReasonMessage(code) };
        } catch (cause) {
          if (cause?.code === 'world_item_not_found' || cause?.code === 'evidence_not_found' || cause?.code === 'NOT_FOUND') {
            return { ok: true, code: 'NOT_FOUND', message: '记忆已不存在。' };
          }
          const code = cause?.code === 'formation_in_progress' ? 'MEMORY_FORMATION_PENDING' : (cause?.code ?? 'MEMORY_UNAVAILABLE');
          return { ok: false, code, message: cleanupReasonMessage(code) };
        }
      }
      return { ok: false, code: 'MEMORY_REVISION_CHANGED', message: cleanupReasonMessage('MEMORY_REVISION_CHANGED') };
    },
    async skipBlockedBoundaries(ownerId) {
      owner(ownerId);
      let skipped = 0;
      await queueOutbox(ownerId, async () => {
        const state = await readOutbox(ownerId);
        const before = state.items.length;
        state.items = state.items.filter(item => item.blocked !== true);
        skipped = before - state.items.length;
        if (skipped > 0) {
          state.discardedBoundaryCount += skipped;
          state.lastFailureCode = state.items.length ? state.lastFailureCode : null;
          await writeOutbox(ownerId, state);
        }
      });
      const backlog = await outboxStatus(ownerId);
      const entry = entries.get(ownerId);
      if (entry) entry.backlogCount = backlog.pendingBoundaryCount;
      if (backlog.pendingBoundaryCount === 0) boundaryFailures.delete(ownerId);
      return { skipped, status: await this.status(ownerId) };
    },
    async retryBlockedBoundaries(ownerId) {
      owner(ownerId);
      let retried = 0;
      await queueOutbox(ownerId, async () => {
        const state = await readOutbox(ownerId);
        for (const item of state.items) {
          if (item.blocked || item.lastFailureCode) {
            item.blocked = false;
            item.lastFailureCode = null;
            retried++;
          }
        }
        if (retried > 0) {
          state.lastFailureCode = null;
          await writeOutbox(ownerId, state);
        }
      });
      retryCounts.delete(ownerId);
      boundaryFailures.delete(ownerId);
      scheduleRetry(ownerId, true);
      return { retried, status: await this.status(ownerId) };
    },
    async searchHistory(ownerId, { query = '', from = null, to = null, limit = 8, accountHits = [], modelTier = 'local' } = {}) {
      owner(ownerId);
      const safeLimit = Math.max(1, Math.min(20, Number.isInteger(limit) ? limit : 8));
      const episodeHits = await timeline.search(ownerId, { query, from, to, limit: safeLimit, includeExpired: true }).catch(() => []);
      const results = [];
      const seen = new Set();
      const pushHit = (hit) => {
        const dedupeKey = `${hit.sessionId || ''}|${(hit.quote || hit.summary || '').slice(0, 60)}`;
        if (seen.has(dedupeKey)) return;
        seen.add(dedupeKey);
        results.push(hit);
      };
      for (const ep of episodeHits) {
        pushHit({
          source: 'episode_timeline',
          id: ep.id,
          sessionId: ep.source?.sessionId ?? '',
          sessionTitle: ep.source?.sessionTitle ?? '',
          topic: ep.topic,
          occurredAt: ep.occurredAt,
          summary: ep.text,
          quote: ep.userQuote || ep.text,
          assistantOutcome: ep.assistantOutcome || '',
          expired: ep.expired === true,
          score: (ep.matchScore ?? 1) + 4,
        });
      }
      for (const row of Array.isArray(accountHits) ? accountHits : []) {
        const ts = row.occurredAt || row.at || '';
        if (from && ts && Date.parse(ts) < Date.parse(from)) continue;
        if (to && ts && Date.parse(ts) > Date.parse(to)) continue;
        pushHit({
          source: 'conversation_history',
          id: row.messageId || `${row.sessionId}:${row.seq ?? 0}`,
          sessionId: row.sessionId || '',
          sessionTitle: row.sessionTitle || '',
          topic: row.sessionTitle || '历史对话',
          occurredAt: ts,
          summary: String(row.snippet || row.text || '').slice(0, 180),
          quote: String(row.text || row.snippet || '').slice(0, 280),
          role: row.role || 'user',
          expired: false,
          score: 6,
        });
      }
      if (enabled && !closing && !erasingOwners.has(ownerId) && query.trim()) {
        try {
          const inter = await this.query(ownerId, 'query_interactions', {
            query: query.trim().slice(0, 500),
            projection: 'history',
            search_mode: 'history_search',
            model_tier: modelTier,
          });
          for (const item of inter?.items ?? []) {
            const userTurn = (item.turns ?? []).find(t => t.role === 'user');
            const quote = String(userTurn?.content ?? item.summary ?? '').trim();
            if (!quote) continue;
            const occurredAt = item.created_at || item.updated_at || '';
            if (from && occurredAt && Date.parse(occurredAt) < Date.parse(from)) continue;
            if (to && occurredAt && Date.parse(occurredAt) > Date.parse(to)) continue;
            pushHit({
              source: 'core_interaction',
              id: item.id || `inter-${results.length}`,
              sessionId: item.conversation_id || '',
              sessionTitle: '',
              topic: '对话记录',
              occurredAt,
              summary: quote.slice(0, 160),
              quote: quote.slice(0, 280),
              expired: false,
              score: 5,
            });
          }
        } catch { /* Core interaction search is best-effort alongside timeline & account index. */ }
      }
      results.sort((a, b) => String(b.occurredAt || '').localeCompare(String(a.occurredAt || '')) || (b.score - a.score));
      return { hits: results.slice(0, safeLimit), total: results.length };
    },
    async generatePortrait(ownerId, { force = false } = {}) {
      owner(ownerId);
      const store = await curated.read(ownerId);
      const now = Date.now();
      const autoItems = await listAutoItemsForOwner(ownerId, store, now);
      const portraitEligible = item =>
        item.currentState === 'current' &&
        !item.expired &&
        item.retentionStage !== 'dormant' &&
        (item.confidence ?? 0.8) >= 0.55 &&
        item.layer === 'profile' &&
        item.secret !== true &&
        !isSecretMemoryText(item.text) &&
        !containsSecretMaterial(item.text) &&
        (item.pinned || !assessMemoryQuality(item).suspect);
      const allActive = [
        ...store.manualItems.map(item => manualItemView(item, now)).filter(portraitEligible),
        ...autoItems.filter(portraitEligible),
      ];
      const fingerprint = createHash('sha256')
        .update(JSON.stringify(allActive.map(item => [item.kind, item.id, item.pinned === true, item.version ?? 1, item.text])))
        .digest('hex').slice(0, 16);
      const hasTruncatedAutoBullet = !store.portrait?.manual && Array.isArray(store.portrait?.bullets) &&
        store.portrait.bullets.some(b => typeof b === 'string' && /^年生(?:[，,、\s]|$)/u.test(b.trim()));
      if (!force && store.portrait && (store.portrait.manual || (store.portrait.fingerprint === fingerprint && !hasTruncatedAutoBullet))) {
        return { ...store.portrait, sourceCount: allActive.length };
      }
      if (!allActive.length) {
        return { bullets: [], updatedAt: store.portrait?.updatedAt ?? null, manual: false, sourceCount: 0 };
      }
      let bullets = null;
      if (force || allActive.length >= 2) {
        try { bullets = await synthesizePortraitWithModel(ownerId, allActive); }
        catch { bullets = null; }
      }
      if (!bullets || !bullets.length) bullets = deterministicPortraitBullets(allActive);
      const saved = await curated.savePortrait(ownerId, { bullets, manual: false, fingerprint });
      return { ...saved, sourceCount: allActive.length };
    },
    async smartCleanScan(ownerId) {
      owner(ownerId);
      const store = await curated.read(ownerId);
      const now = Date.now();
      const candidates = [];
      let scannedCount = 0;
      for (const raw of store.manualItems ?? []) {
        const item = manualItemView(raw, now);
        scannedCount++;
        if (item.pinned) continue;
        if (item.expired) {
          candidates.push({
            kind: 'manual',
            id: item.id,
            layer: item.layer,
            topic: item.topic,
            text: item.text,
            reason: '任务/临时记忆已超过有效期，建议清理归档',
            suggestedText: null,
            updatedAt: item.updatedAt,
            currentState: item.currentState,
          });
          continue;
        }
        const verdict = assessMemoryQuality(item);
        if (verdict.suspect) {
          candidates.push({
            kind: 'manual',
            id: item.id,
            layer: item.layer,
            topic: item.topic,
            text: item.text,
            reason: verdict.reason,
            suggestedText: verdict.suggestedText ?? null,
            updatedAt: item.updatedAt,
            currentState: item.currentState,
          });
        }
      }
      if (enabled && !closing && !erasingOwners.has(ownerId)) {
        for (const kind of ['cognition', 'entity', 'relationship', 'event']) {
          const world = await this.query(ownerId, 'query_world', { operation: 'list', object_kind: kind, include_history: true });
          for (const raw of world?.items ?? []) {
            const text = typeof (raw?.value?.content ?? raw?.value?.canonical_name) === 'string'
              ? (raw.value.content ?? raw.value.canonical_name).slice(0, 4000) : '';
            const item = curated.applyOverlayToAutoItem({
              id: raw.item_id,
              kind: raw.object_kind,
              text,
              currentState: raw.current_state === 'current' ? 'current' : 'not_current',
              updatedAt: raw.updated_at ?? '',
              lifecycle: {
                invalidAt: raw.lifecycle?.invalid_at ?? null,
                archivedAt: raw.lifecycle?.archived_at ?? null,
                mutedAt: raw.lifecycle?.muted_at ?? null,
              },
            }, store, now);
            scannedCount++;
            if (item.pinned) continue;
            const verdict = assessMemoryQuality(item);
            if (verdict.suspect) {
              candidates.push({
                kind: item.kind,
                id: item.id,
                layer: item.layer,
                topic: item.topic,
                text: item.text,
                reason: verdict.reason,
                suggestedText: verdict.suggestedText ?? null,
                updatedAt: item.updatedAt,
                currentState: item.currentState,
              });
            }
          }
        }
      }
      return { candidates, scannedCount };
    },
    repairRuntime(ownerId) {
      owner(ownerId);
      if (repairFlights.has(ownerId)) return repairFlights.get(ownerId);
      if (closing) return Promise.reject(error('MEMORY_CLOSING'));
      // Invalidate first, before waiting: old timers, queued starts and active
      // callbacks must never borrow the fresh budget during this asynchronous gap.
      runtimeGenerations.set(ownerId, runtimeGeneration(ownerId) + 1);
      repairingOwners.add(ownerId);
      clearTimeout(retryTimers.get(ownerId)); retryTimers.delete(ownerId);
      const previous = entries.get(ownerId);
      entries.delete(ownerId);
      const oldStarts = startQueue, oldDrain = flushFlights.get(ownerId);
      const work = (async () => {
        await Promise.allSettled([startup, oldStarts, oldDrain,
          Promise.resolve().then(() => previous?.rpc.close())].filter(Boolean));
        if (closing) throw error('MEMORY_CLOSING');
        runtimeFailures.delete(ownerId); retryCounts.delete(ownerId); failures.delete(ownerId);
        repairingOwners.delete(ownerId);
        scheduleRetry(ownerId, true);
        return this.status(ownerId);
      })().finally(() => {
        repairingOwners.delete(ownerId);
        if (repairFlights.get(ownerId) === work) repairFlights.delete(ownerId);
      });
      repairFlights.set(ownerId, work);
      return work;
    },
    async forgetFromMessage(ownerId, action) {
      owner(ownerId);
      let scope;
      try {
        const route = await resolveProcessingRoute(ownerId, action.sessionId);
        scope = await classifyForgetRequest({ ...route, signal: action.signal }, action.source.text);
      } catch {
        if (action.signal?.aborted) return { state: 'cancelled', message: '操作已停止，没有删除记忆。' };
        return { state: 'no_action', decision: { isForgetRequest: false, subject: 'unknown', topic: '',
          conditionsOrQuestions: false, authorized: false, reason: 'unavailable' } };
      }
      if (!scope.authorized) return { state: 'no_action', decision: scope };
      const result = await this.mutateFromTool(ownerId, { ...action, name: 'memory_forget', scope, automatic: true,
        arguments: { query: scope.topic } });
      return { ...result, ...(result.state === 'applied' ? { message: result.message.replace('已忘掉这件事。',
        `已删除关于“${scope.topic}”的记忆，包括旧版本和来源原文。`) } : {}), decision: scope };
    },
    async planForget(ownerId, action) {
      const route = await resolveProcessingRoute(ownerId, action.sessionId);
      action.signal?.throwIfAborted();
      return scopedForgetPlan(this, ownerId, action, { ...route, signal: action.signal });
    },
    async revalidateForget(ownerId, action, signal) {
      const text = forgetSourceText(action.source, true);
      if (text === null) return { authorized: false };
      try {
        const route = await resolveProcessingRoute(ownerId, action.sessionId);
        return await classifyForgetRequest({ ...route, signal }, text, action.scope ?? action.plan?.authorization);
      } catch {
        signal?.throwIfAborted();
        return { authorized: false };
      }
    },
    async checkForgetCompletion(ownerId, proposal) {
      const route = await resolveProcessingRoute(ownerId, null);
      return checkForgetCompletion(this, ownerId, proposal, route);
    },
    correctionSourceSupported(ownerId) {
      return withOwner(ownerId, entry => entry.capabilities?.services?.command?.correction_source === true);
    },
    forgetBatchSupported(ownerId) {
      return withOwner(ownerId, entry => entry.capabilities?.services?.command?.forget_batch === 1);
    },
    async mutateFromTool(ownerId, action) {
      owner(ownerId);
      if (!enabled || closing || erasingOwners.has(ownerId)) throw error('MEMORY_UNAVAILABLE');
      if (action.name === 'memory_forget') {
        const text = forgetSourceText(action.source);
        if (text === null) return { state: 'withheld', message: '无法完整核对遗忘请求，这次没有执行；请重新确认。' };
        // Only new host input enters here. submit() never overwrites an existing
        // record, so resubmission cannot manufacture an original for old work.
        action = { ...action, source: { ...action.source, message: action.source.message ?? { content: text } } };
      }
      if (action.name === 'memory_forget' && !action.scope) {
        let scope;
        try {
          const route = await resolveProcessingRoute(ownerId, action.sessionId);
          scope = await classifyForgetRequest({ ...route, signal: action.signal }, action.source?.text ?? '');
        } catch { return action.signal?.aborted
          ? { state: 'cancelled', message: '操作已停止，没有删除记忆。' }
          : { state: 'no_action', message: '这次还没确认要删除哪些记忆，没有删除，也没有排队重试。' }; }
        if (!scope.authorized) return { state: 'no_action', message: '这次没有删除记忆，也没有排队重试；请先说清要直接忘掉哪件事。' };
        return this.mutateFromTool(ownerId, { ...action, scope });
      }
      return actions.submit(ownerId, action);
    },
    async markAccountErased(ownerId) {
      owner(ownerId); await ensurePrivateDirectory(path.join(root,'accounts',ownerId));
      const { durableWrite } = await import('../personal-access/store.mjs');
      await durableWrite(path.join(root,'accounts',ownerId,'data-erased.json'),{version:1,ownerId});
    },
    accountDataRoot: ownerId => path.join(root, 'accounts', owner(ownerId)),
    portableExport(ownerId) { return withOwner(ownerId, entry => entry.rpc.request('portable_export', {})); },
    async eraseAccount(ownerId, progress = () => {}) {
      owner(ownerId); await startup;
      erasingOwners.add(ownerId);
      try {
      clearTimeout(retryTimers.get(ownerId)); retryTimers.delete(ownerId);
      await flushFlights.get(ownerId)?.catch(() => {});
      await actions.clear(ownerId);
      await curated.clearOwner(ownerId);
      await timeline.clearOwner(ownerId);
      await cleanupQueue.clearOwner(ownerId);
      await consolidator.clearOwner(ownerId);
      await this.invalidateOwnerRoute(ownerId);
      formationOwners.delete(ownerId);
      await queueOutbox(ownerId, async () => { const state = await readOutbox(ownerId); state.items = []; await writeOutbox(ownerId, state); });
      if (!enabled) return { erased: true, disabled: true };
      const eraseItem=async(kind,targetId)=>{
        const commandId=`account-erase-${createHash('sha256').update(`${ownerId}\0${kind}\0${targetId}`).digest('hex').slice(0,48)}`;
        let result;try{result=await withOwner(ownerId,entry=>entry.rpc.request('query_command_receipt',{command_id:commandId}));}catch(cause){if(cause.code!=='command_receipt_not_found')throw cause;}
        // Account erasure already authorizes the whole account and blocks new host writes.
        if(!result){const preview=await withOwner(ownerId,entry=>entry.rpc.request('preview_forget',{target_kind:kind,target_id:targetId}));const revision={world_revision:preview.world_revision};result=await withOwner(ownerId,entry=>entry.rpc.request('submit_command',{command:{schema_version:1,command_id:commandId,subject_id:ownerId,actor:`weftmate:${ownerId}`,expected_world_revision:revision.world_revision,submitted_at:new Date().toISOString(),operation:kind==='evidence'?'delete_evidence':'delete_world_item',target_kind:kind,target_id:targetId,payload:typeof preview.forget_scope==='string'?{forget_scope:preview.forget_scope}:{}}}));}
        if((result.receipt ?? result).storage_cleanup?.state==='pending')result=await withOwner(ownerId,entry=>entry.rpc.request('retry_delete_storage_cleanup',{command_id:commandId}));
        const receipt=result.receipt ?? result;if(!['applied','no_change'].includes(receipt.result_state)||receipt.storage_cleanup?.state==='pending')throw error('MEMORY_DELETE_CONFLICT');
      };
      for (const requestId of await journal.deletionRequestIds(ownerId)) {
        let previous;try {previous=await this.receiptByRequest(ownerId,requestId);}catch(cause){if(cause.code!=='command_receipt_not_found')throw cause;}
        if ((previous?.receipt ?? previous)?.storage_cleanup?.state === 'pending') {
          const retried=await this.retryCleanupByRequest(ownerId,requestId);
          if((retried.receipt ?? retried).storage_cleanup?.state==='pending')throw error('MEMORY_DELETE_CONFLICT');
        }
      }
      const evidence = await withOwner(ownerId, entry => entry.rpc.request('query_evidence', { operation: 'list' }));
      for (const item of evidence.evidence ?? []) {
        await eraseItem('evidence',item.evidence_id);
        progress({ category: 'memory', completed: 1 });
      }
      for (const kind of ['cognition','entity','relationship','event']) {
        const world = await withOwner(ownerId, entry => entry.rpc.request('query_world', { operation: 'list', object_kind: kind, include_history: true }));
        for (const item of world.items ?? []) {
          await eraseItem(kind,item.item_id);
        }
      }
      await this.invalidateOwnerRoute(ownerId);
      boundaryFailures.delete(ownerId); homePromises.delete(ownerId); startupWorlds.delete(ownerId);
      return { erased: true };
      } finally {erasingOwners.delete(ownerId);}
    },
    flushPending,
    async acceptedBoundaryIds(ownerId, boundaryIds) {
      return withOwner(ownerId, async entry => entry.capabilities?.methods?.includes('query_jobs')
        ? (await entry.rpc.request('query_jobs', { operation: 'list', boundary_event_ids: boundaryIds,
          projection: 'boundary_event_ids' })).boundary_event_ids ?? [] : []);
    },
    async discardPendingSources(ownerId, { sessionId = null, sourceTexts = [] } = {}) {
      await actions.redact(ownerId, { sessionId, sourceTexts });
      await flushFlights.get(ownerId)?.catch(() => {});
      await journal.redactTargets(ownerId, [], { sessionId, sourceTexts });
      await discardOutboxSources(ownerId, { sessionId, sourceTexts });
    },
    async pendingStatus(ownerId) { owner(ownerId); return outboxStatus(ownerId); },
    async discardOfflinePending(ownerId) {
      return queueOutbox(ownerId, async () => {
        const state = await readOutbox(ownerId);
        state.items = state.items.filter(item => item.offline !== true);
        await writeOutbox(ownerId, state);
      });
    },
    healthStore,
    flushObserved,
    // Expose remaining replay inputs; delivered revisions are acknowledged durably.
    async observedOutbox(ownerId) {
      const items = await healthStore.pendingObserved(ownerId);
      return { state: items.length ? 'queued' : 'empty',
        ...(items.length ? { reasonCode: OBSERVED_PENDING } : {}), items };
    },
    peek(ownerId) {
      owner(ownerId);
      if (!enabled) return 'disabled';
      const entry = entries.get(ownerId);
      return entry?.ready && entry.routeReady && entry.backlogCount === 0 && entry.rpc?.child &&
        !boundaryFailures.has(ownerId)
        ? 'connected' : 'unknown';
    },
    async retryFormation(ownerId, jobId, requestId) {
      return withOwner(ownerId, entry => entry.rpc.request('retry_formation', { job_id: jobId, request_id: requestId }));
    },
    async status(ownerId) {
      owner(ownerId);
      const cleanupSummary = await cleanupQueue.summary(ownerId).catch(() => null);
      if (!enabled) {
        const disabledStatus = { state: 'disabled', worldRevision: null, capabilities: capabilities(null),
          pendingBoundaryCount: 0, blockedBoundaryCount: 0, discardedBoundaryCount: 0,
          lastFailureCode: null, ...(cleanupSummary ? { cleanupQueue: cleanupSummary } : {}) };
        return { ...disabledStatus, diagnostics: buildMemoryDiagnostics(disabledStatus, { cleanupQueue: cleanupSummary }) };
      }
      let pendingCleanup = [];
      try {
        pendingCleanup = await journal.pendingCleanup(ownerId);
        return await withOwner(ownerId, async (entry) => {
          await flushObservedEntry(ownerId, entry);
          const health = await entry.rpc.request('health');
          const revisionResult = await entry.rpc.request('query_world', { operation: 'revision' });
          const backlog = await outboxStatus(ownerId);
          entry.backlogCount = backlog.pendingBoundaryCount;
          const revision = revisionResult?.world_revision ?? revisionResult?.revision;
          entry.routeReady = health?.runtime?.route_ready === true;
          const jobResult = entry.capabilities?.methods?.includes('query_jobs')
            ? await entry.rpc.request('query_jobs', { operation: 'list', states: [...UNFINISHED_JOB_STATES, 'dead'] }) : {};
          const jobs = jobResult.jobs ?? [];
          const formationIssues = (jobResult.formation_requests ?? []).filter(item => ['no_change', 'dead'].includes(item.state)).map(item => ({ jobId: item.job_id, evidenceId: item.evidence_id, sessionId: item.session_id, text: item.text, intent: item.intent, createdAt: item.created_at }));
          const failedCorrectionCount = formationIssues.filter(item => item.intent === 'correction').length;
          const pendingFormationCount = jobs.filter(job => ['pending', 'processing', 'retry'].includes(job.worker?.state)).length;
          const recoveringFormationCount = jobs.filter(job => ['pending', 'processing', 'retry'].includes(job.worker?.state)
            && ['restart_recovered', 'shutdown_recovered'].includes(job.worker?.last_error_type)).length;
          const failedFormationCount = jobs.filter(job => ['failed', 'blocked', 'uncertain', 'dead'].includes(job.worker?.state)
            && !(job.worker?.state === 'dead' && job.worker?.last_error_type === 'dispatch_outcome_unknown')).length;
          const routeState = processingHealth ? await processingHealth(ownerId).catch(() => 'unavailable') : 'ready';
          pendingCleanup = [...new Map([...pendingCleanup, ...[...activeCleanups.values()]
            .filter(cleanup => cleanup.ownerId === ownerId).map(cleanup => cleanup.row)]
            .map(row => [row.requestId, row])).values()];
          const ready = entry.routeReady && routeState === 'ready' && backlog.pendingBoundaryCount === 0 && !pendingFormationCount && !failedFormationCount && !formationIssues.length && !pendingCleanup.length;
          if (runtimeCurrent(ownerId, entry.generation)) {
            if (backlog.pendingBoundaryCount === 0) boundaryFailures.delete(ownerId);
            else boundaryFailures.set(ownerId, backlog.lastFailureCode === 'MEMORY_SOURCE_DELETED'
              ? 'MEMORY_BOUNDARY_PENDING' : backlog.lastFailureCode ?? 'MEMORY_BOUNDARY_PENDING');
          }
          const recovering = recoveringFormationCount > 0 && entry.routeReady && routeState === 'ready'
            && !backlog.pendingBoundaryCount && !failedFormationCount && !formationIssues.length;
          const statusPayload = { state: ready ? 'ready' : recovering ? 'recovering' : 'degraded',
            ...(health?.runtime && Object.hasOwn(health.runtime, 'semantic_recall')
              ? { semanticRecall: semanticRecallStatus(health.runtime.semantic_recall) } : {}),
            version: health?.version ?? health?.runtime?.version ?? await readSourceVersion(),
            worldRevision: Number.isSafeInteger(revision) ? revision : null,
            capabilities: { ...capabilities(entry), inject: entry.routeReady && backlog.pendingBoundaryCount === 0 && !pendingCleanup.length }, ...backlog,
            pendingFormationCount, recoveringFormationCount, failedFormationCount, failedCorrectionCount, formationIssues, pendingCleanup,
            ...(cleanupSummary ? { cleanupQueue: cleanupSummary } : {}),
            ...(!entry.routeReady || routeState === 'unavailable' ? { reasonCode: 'MEMORY_MODEL_UNAVAILABLE' }
              : routeState === 'waiting' ? { reasonCode: 'MEMORY_MODEL_WAITING' }
              : formationIssues.length || failedFormationCount ? { reasonCode: 'MEMORY_FORMATION_FAILED' }
              : recovering ? { reasonCode: 'MEMORY_FORMATION_RECOVERING' }
              : pendingFormationCount ? { reasonCode: 'MEMORY_FORMATION_PENDING' }
              : backlog.pendingBoundaryCount ? { reasonCode: backlog.lastFailureCode === 'MEMORY_SOURCE_DELETED'
                ? 'MEMORY_BOUNDARY_PENDING' : backlog.lastFailureCode ?? 'MEMORY_BOUNDARY_PENDING' } : {}) };
          return { ...statusPayload, diagnostics: buildMemoryDiagnostics(statusPayload, { cleanupQueue: cleanupSummary }) };
        });
      } catch (cause) {
        const code = cause?.code ?? failures.get(ownerId) ?? 'MEMORY_UNAVAILABLE';
        const backlog = await outboxStatus(ownerId).catch(() => ({ pendingBoundaryCount: null, blockedBoundaryCount: null, discardedBoundaryCount: null }));
        const unavailableStatus = { state: 'unavailable', worldRevision: null, capabilities: capabilities(null),
          ...backlog, pendingCleanup, ...(cleanupSummary ? { cleanupQueue: cleanupSummary } : {}),
          lastFailureCode: code, reasonCode: code };
        return { ...unavailableStatus, diagnostics: buildMemoryDiagnostics(unavailableStatus, { cleanupQueue: cleanupSummary }) };
      }
    },
    async eraseConversationContext(ownerId, sessionId) {
      const result = await withOwner(ownerId, entry => entry.rpc.request('erase_conversation_context', { conversation_id: sessionId }));
      const ids = result.affected_ids ?? [];
      await actions.redact(ownerId, { affectedIds: ids, sessionId });
      await timeline.eraseBySession(ownerId, sessionId).catch(() => {});
      // This is a source-scoped withdrawal, not a request to forget every
      // source/correction sharing one of Core's affected target IDs.
      await journal.redactTargets(ownerId, [], { sessionId });
      return result;
    },
    query(ownerId, method, params) { return withOwner(ownerId, async (entry) => {
      const observed = await flushObservedEntry(ownerId, entry);
      if (observed.state === 'queued' && entry.capabilities?.observed_evidence === 1) {
        throw error('MEMORY_OBSERVED_PENDING');
      }
      return entry.rpc.request(method, params);
    }); },
    async recall(ownerId, { query, sessionId, modelTier, layer = 'all', includeExpired = false }) {
      owner(ownerId);
      if (!enabled) throw error('MEMORY_DISABLED');
      if (typeof query !== 'string' || !query.trim() || query.length > 500 ||
          typeof sessionId !== 'string' || sessionId.length > 128 ||
          modelTier !== undefined && !['local', 'cloud'].includes(modelTier)) throw error('MEMORY_REQUEST_INVALID');
      const curatedStore = await curated.read(ownerId);
      const episodeHits = (layer === 'all' || layer === 'episode')
        ? await timeline.search(ownerId, { query, limit: 4, includeExpired }).catch(() => [])
        : [];
      const hasCuratedData = curatedStore.manualItems.length > 0 || Object.keys(curatedStore.annotations ?? {}).length > 0 || episodeHits.length > 0;
      const curatedBlock = hasCuratedData
        ? curatedRecallContext(curatedStore, query, Math.max(1800, Math.floor(recallMaxChars * 1.6)), { episodes: episodeHits, layer, includeExpired })
        : { text: '', memories: [], hasPinned: false, hasAny: false };
      const fallbackPinnedResult = () => ({
        state: 'ready',
        contextText: curatedBlock.text,
        memories: curatedBlock.memories,
        worldRevision: null,
        sourceCount: curatedBlock.memories.length,
      });
      const route = await resolveProcessingRoute(ownerId, sessionId);
      const destinationTier = modelTier ?? route.modelTier;
      // Formation uses the background route; recall permissions belong to the
      // foreground model that will receive this context.
      return withOwner(ownerId, async (entry) => {
        // Recheck the worker route too: a host route may have changed during acquire.
        if (entry.modelTier !== route.modelTier) return { state: 'withheld', reasonCode: 'MEMORY_DESTINATION_BLOCKED' };
        if (!entry.routeReady) return curatedBlock.hasAny ? fallbackPinnedResult() : { state: 'withheld', reasonCode: 'MEMORY_MODEL_UNAVAILABLE' };
        const backlog = await outboxStatus(ownerId);
        if (backlog.pendingBoundaryCount > 0) return curatedBlock.hasAny ? fallbackPinnedResult() : { state: 'withheld',
          reasonCode: backlog.lastFailureCode === 'MEMORY_SOURCE_DELETED'
            ? 'MEMORY_BOUNDARY_PENDING' : backlog.lastFailureCode ?? 'MEMORY_BOUNDARY_PENDING' };
        const observed = await flushObservedEntry(ownerId, entry);
        if (observed.state === 'queued' && entry.capabilities?.observed_evidence === 1) {
          return curatedBlock.hasAny ? fallbackPinnedResult() : { state: 'withheld', reasonCode: 'MEMORY_OBSERVED_PENDING' };
        }
        // Core owns the durable jobs and worker. A new turn can arrive before its
        // previous boundary's background model request finishes (local kick: 20s).
        // Wait only for already accepted work; ordinary chat still degrades on failure.
        if (entry.capabilities?.methods?.includes('query_jobs')) {
          const deadline = Date.now() + formationWaitMs;
          let acceptedJobs;
          while (Date.now() < deadline) {
            let result;
            try { result = await entry.rpc.request('query_jobs', { operation: 'list', states: UNFINISHED_JOB_STATES },
              Math.max(100, Math.min(15_000, deadline - Date.now()))); }
            catch (cause) { if (cause?.code === 'MEMORY_TIMEOUT') break; throw cause; }
            acceptedJobs ??= new Set((result.jobs ?? []).map(job => job.job_id));
            const pending = result.jobs?.some(job => acceptedJobs.has(job.job_id) &&
              ['pending', 'processing', 'retry'].includes(job.worker?.state));
            if (!pending) break;
            await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(250, deadline - Date.now()))));
          }
          // A stalled new job must not hide older usable memories. At the
          // deadline, recall the current World and let the foreground answer.
        }
        // Core canonicalizes first-person formation to “用户”; keep identity
        // lookup in that same vocabulary without reading unrestricted World.
        const queries = ['用户叫什么？',query, ...recallQuestions(query, recallMaxItems),
          // Standing conversational preferences apply even when today's topic
          // shares no words with the earlier preference (e.g. a new concept).
          // Explicit communication cues use Core's existing query fallback;
          // exact source facts need not contain a synthesized "用户希望" phrase.
          '“语言”“例子”“术语”的表达偏好？'];
        // Topic, style and identity must share a read transaction: formation can
        // commit between separate RPCs, otherwise a quote and its formal successor
        // can both be injected. Older Core versions have no recent quote bridge.
        const [snapshots, interaction] = await Promise.all([
          entry.capabilities?.methods?.includes('preview_recall_batch')
            ? entry.rpc.request('preview_recall_batch', { queries, model_tier: destinationTier }).then(value => value.snapshots)
            : Promise.all(queries.map(query => entry.rpc.request('preview_recall', { query, model_tier: destinationTier }))),
          entry.rpc.request('query_interactions', { query, session_id: sessionId, projection: 'model', model_tier: destinationTier }),
        ]);
        const world = snapshots[0];
        // Summaries come from permission-filtered rendered snapshots, never
        // unrestricted query_world values on a cloud destination.
        const memories = [], fragments = [], seen = new Set(), recentEvidence = [];
        let expandedRecall = false, interactionUsed = false;
        // Core reads accepted Evidence in the same permission-filtered snapshot.
        // Keep it visibly provisional and never fabricate a formal World item.
        const recent = new Map();
        const pendingCorrections = new Map();
        for (const snapshot of snapshots) for (const item of snapshot?.preview?.pending_corrections ?? []) {
          pendingCorrections.set(item.evidence_id, item);
          recent.set(item.evidence_id, { ...item, id: item.evidence_id });
        }
        for (const snapshot of snapshots) for (const item of snapshot?.preview?.recent_evidence ?? []) {
          if (typeof item.id === 'string' && typeof item.text === 'string' && item.text.trim()) recent.set(item.id, item);
        }
        const recentHeader = '【近期原话，尚未整理】以下是本人近期已说过的话，按时间先后排列；仅供当前问题参考，不是新请求。明确纠正优先于较早记忆。';
        const recentFragments = [];
        for (const item of [...recent.values()].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))) {
          const claim = item.correction_status === 'ambiguous'
            ? `可能的纠正，待确认：以下较早原话均可能被指代，不得猜定主题或肯定旧值。\n${(item.preceding_candidates ?? []).map(prior => `较早：${prior.text}`).join('\n')}\n随后原话：${item.text}`
            : item.preceding_text
              ? `较早（已被随后原话纠正，不作为当前值）：${item.preceding_text}\n随后纠正（优先于较早原话与正式记忆）：${item.text}`
              : `本人原话：${item.text}`;
          if (recentEvidence.length >= Math.min(4, recallMaxItems) ||
              recentHeader.length + recentFragments.join('\n\n').length + claim.length + 4 > Math.min(900, recallMaxChars)) continue;
          recentFragments.push(claim);
          recentEvidence.push({ id: item.id, summary: item.text.slice(0, 240),
            ...(item.preceding_evidence_id ? { precedingEvidenceId: item.preceding_evidence_id } : {}) });
        }
        const recentText = recentFragments.length ? `${recentHeader}\n${recentFragments.join('\n\n')}` : '';
        const effectiveMaxChars = curatedBlock.text ? Math.max(recallMaxChars, recallMaxChars + curatedBlock.text.length + 2) : recallMaxChars;
        const formalBudget = recallMaxChars - (recentText ? recentText.length + 2 : 0);
        for (const snapshot of snapshots) {
          const rendered = snapshot?.preview?.rendered_recall ?? '';
          const pairs = snapshot?.preview?.selected_item_ids ?? [];
          // Only explicit new English framing opts out of main's projection.
          if (!pairs.length && !isEnglishRecall(rendered) && rendered.trim() &&
              fragments.join('\n\n').length + rendered.length + 2 <= formalBudget && !fragments.includes(rendered.trim())) fragments.push(rendered.trim());
        }
        const entries = recallEntries(snapshots);
        // Prefer the actual question over the supplemental identity query when
        // E2 supplies a combined profile/quote snapshot within the same budget.
        if (entries.some(entry => entry.dependencies)) entries.sort((a, b) =>
          Number(b.snapshot === snapshots[1]) - Number(a.snapshot === snapshots[1]));
        const seenExpandedLines = new Set();
        for (const entry of entries) {
          const {snapshot,pair,header:recallHeader}=entry;
          const [kind, id] = Array.isArray(pair) ? pair : [];
          let claim = entry.claim;
          if (entry.dependencies) {
            const remaining = formalBudget - fragments.join('\n\n').length - 2;
            if (!claim?.trim() || remaining <= 0 || fragments.includes(claim)) continue;
            // Batch queries (identity, user turn, style) often return the exact
            // same E2 memory/quote lines in different orderings. Deduplicate by
            // normalized line so repeated snapshots never bloat or churn the prompt,
            // while still capturing every unseen dependency ID for provenance.
            const rawLines = claim.split('\n');
            const freshLines = [];
            for (const line of rawLines) {
              const normalized = line.trim();
              if (!normalized) {
                if (freshLines.length && freshLines.at(-1) !== '') freshLines.push('');
                continue;
              }
              if (seenExpandedLines.has(normalized)) continue;
              seenExpandedLines.add(normalized);
              freshLines.push(line);
            }
            while (freshLines.length && freshLines.at(-1) === '') freshLines.pop();
            const dedupedClaim = freshLines.join('\n').trim();
            if (!dedupedClaim) {
              expandedRecall = true;
              for (const [depKind, depId] of entry.dependencies) {
                if (!['cognition', 'entity', 'relationship', 'event', 'evidence'].includes(depKind) ||
                    typeof depId !== 'string' || seen.has(`${depKind}:${depId}`)) continue;
                seen.add(`${depKind}:${depId}`);
                memories.push({ kind: depKind, id: depId, summary: claim.trim().slice(0, 240) });
              }
              continue;
            }
            expandedRecall = true;
            const snippet = dedupedClaim.slice(0, remaining);
            fragments.push(snippet);
            for (const [kind, id] of entry.dependencies) {
              if (!['cognition', 'entity', 'relationship', 'event', 'evidence'].includes(kind) ||
                  typeof id !== 'string' || seen.has(`${kind}:${id}`)) continue;
              seen.add(`${kind}:${id}`);
              // E2 text is a shared context, not one attributed line per ID.
              memories.push({ kind, id, summary: snippet.trim().slice(0, 240) });
            }
            continue;
          }
          if (claim && (snapshot?.preview?.pending_corrections ?? []).length) {
            const header = claim.trimStart().match(recallHeader)?.[0];
            const body = pair === null ? claim : claim.replace(recallHeader, '');
            claim = header?.startsWith('Memory')
              ? `${header}Already corrected by the user; pending update. The following old content must not be used as a current fact. ${body}`
              : '记忆：已被用户纠正，待更新；以下旧内容不能作为当前事实。' + body;
          }
          if (pair === null) {
            if (claim?.trim() && fragments.join('\n\n').length + claim.length + 2 <= formalBudget &&
                !fragments.includes(claim)) fragments.push(claim);
            continue;
          }
          const ann = hasCuratedData ? curatedStore.annotations?.[`${kind}:${id}`] : null;
          if (ann?.muted === true) continue;
          if (ann?.pinned === true && (ann.editedText || ann.pinnedText)) {
            // Already injected unconditionally in the pinned core section.
            seen.add(`${kind}:${id}`);
            continue;
          }
          if (ann?.editedText && claim) {
            const header = claim.trimStart().match(recallHeader)?.[0] ?? '记忆：';
            claim = `${header}${ann.editedText}`;
          }
          const summary = (ann?.editedText || claim?.replace(recallHeader, '') || '').trim().slice(0, 240);
          if (!['cognition', 'entity', 'relationship', 'event', 'evidence'].includes(kind) ||
              typeof id !== 'string' || !summary || seen.has(`${kind}:${id}`) ||
              memories.length + recentEvidence.length >= recallMaxItems || fragments.join('\n\n').length + claim.length + 2 > formalBudget) continue;
          seen.add(`${kind}:${id}`);
          memories.push({ id, kind, summary }); fragments.push(claim);
        }
        if (!pendingCorrections.size && typeof interaction?.rendered_context === 'string' && interaction.rendered_context.trim()) {
          const remaining = formalBudget - fragments.join('\n\n').length - 2;
          if (interaction.rendered_context.trim().length <= remaining) {
            fragments.push(interaction.rendered_context.trim()); interactionUsed = true;
          }
        }
        if (recentText) fragments.push(recentText);
        if (curatedBlock.text) {
          fragments.unshift(curatedBlock.text);
          for (const cm of curatedBlock.memories) {
            if (!seen.has(`${cm.kind}:${cm.id}`)) {
              seen.add(`${cm.kind}:${cm.id}`);
              memories.unshift(cm);
            }
          }
        }
        const contextText = fragments.join('\n\n').slice(0, effectiveMaxChars);
        const interactionDependencies = expandedRecall && interactionUsed
          ? await recalledInteractionDependencies(entry.rpc, interaction, destinationTier) : { complete: true, ids: [] };
        const worldDependencies = [...new Map([...memories
          .filter(item => ['cognition', 'entity', 'relationship', 'event', 'evidence'].includes(item.kind))
          .map(item => ({ object_kind: item.kind, item_id: item.id })),
          ...recentEvidence.flatMap(item => [item.id, item.precedingEvidenceId].filter(Boolean)
            .map(item_id => ({ object_kind: 'evidence', item_id })))].map(item => [`${item.object_kind}:${item.item_id}`, item])).values()];
        const dependenciesComplete = interactionDependencies.complete && worldDependencies.length <= 64 && interactionDependencies.ids.length <= 64;
        // Reinforce Ebbinghaus retention on every recalled memory (fire-and-forget, never delays reply).
        if (memories.length) {
          void curated.recordRecalls(ownerId, memories.map(m => ({ kind: m.kind, id: m.id }))).catch(() => {});
        }
        return { state: 'ready', contextText, memories, ...(recentEvidence.length ? { recentEvidence } : {}), worldRevision: Number.isSafeInteger(world?.world_revision)
          ? world.world_revision : null, sourceCount: memories.length,
          ...(expandedRecall ? { model_context_dependencies: { schema_version: 1,
            capture_status: dependenciesComplete ? (worldDependencies.length || interactionDependencies.ids.length ? 'complete' : 'complete_empty') : 'unavailable',
            world_items: dependenciesComplete ? worldDependencies : [],
            interaction_ids: dependenciesComplete ? interactionDependencies.ids : [],
          } } : {}) };
      }, sessionId);
    },
    // Imports already have a read-only recovery source. Do not write another full-text outbox.
    ingestImport(ownerId, boundary, routeId) {
      owner(ownerId);
      if (!routeId?.startsWith('import-') || boundary?.parent_session_id !== routeId ||
          Buffer.byteLength(JSON.stringify(boundary), 'utf8') > 4 * 1024 * 1024) throw error('MEMORY_REQUEST_INVALID');
      return withOwner(ownerId, entry => entry.rpc.request('ingest_boundary', { boundary }), routeId);
    },
    async ingest(ownerId, boundary, { offline = false, defer = false } = {}) {
      owner(ownerId);
      if (!enabled) throw error('MEMORY_DISABLED');
      if (!boundary || typeof boundary !== 'object' || Array.isArray(boundary) ||
          typeof boundary.event_id !== 'string' || !/^[A-Za-z0-9._:-]{1,180}$/.test(boundary.event_id) ||
          Buffer.byteLength(JSON.stringify(boundary), 'utf8') > 4 * 1024 * 1024) throw error('MEMORY_REQUEST_INVALID');
      await rm(path.join(root,'accounts',ownerId,'data-erased.json'),{force:true});
      await privateHome(ownerId);
      // Preserve the complete source, including other facts in a mixed request.
      // Core owns boundary idempotency and current/successor deduplication.
      await queueOutbox(ownerId, async () => {
        const state = await readOutbox(ownerId);
        const prior = state.items.find((item) => item.boundary.event_id === boundary.event_id);
        if (prior) {
          if (JSON.stringify(prior.boundary) !== JSON.stringify(boundary)) throw error('MEMORY_EVENT_CONFLICT');
          return;
        }
        state.items.push({ boundary, blocked: false, lastFailureCode: null, ...(offline ? { offline: true } : {}) });
        await writeOutbox(ownerId, state);
      });
      const blocked = await queueOutbox(ownerId, async () => (await readOutbox(ownerId))
        .items.some((item) => item.boundary.event_id === boundary.event_id && item.blocked));
      if (blocked) {
        return { state: 'blocked', reasonCode: 'MEMORY_BOUNDARY_BLOCKED' };
      }
      scheduleRetry(ownerId, true);
      if (defer) return { state: 'queued', reasonCode: 'MEMORY_BOUNDARY_PENDING' };
      let results = await flushPending(ownerId);
      // Startup may already be draining an empty snapshot while this boundary
      // is appended. That completed flight never attempted the new row; drain
      // it now rather than losing the immediate retry behind that same flight.
      if (!results.has(boundary.event_id)) {
        const unattempted = await queueOutbox(ownerId, async () => (await readOutbox(ownerId)).items
          .some(item => item.boundary.event_id === boundary.event_id && !item.blocked && !item.lastFailureCode));
        if (unattempted) results = await flushPending(ownerId);
      }
      return results.get(boundary.event_id) ?? { state: 'queued', reasonCode: 'MEMORY_BOUNDARY_PENDING' };
    },
    submit(ownerId, command) { return withOwner(ownerId, (entry) => entry.rpc.request('submit_command', { command })); },
    receipt(ownerId, commandId) { return withOwner(ownerId, (entry) => entry.rpc.request('query_command_receipt',
      { command_id: commandId })); },
    async submitCommand(ownerId, proposal, assertActive = () => {}) {
      owner(ownerId);
      await privateHome(ownerId);
      assertActive();
      let cleanup;
      if (proposal.operation.startsWith('delete_')) {
        const prior = await journal.get(ownerId, proposal.requestId);
        // A deleted conversation's sources are not looked up again in, or erased from, other conversations.
        if (!prior && proposal.conversationId) cleanup = { conversationId: proposal.conversationId };
        else if (!prior) {
          let sources = [];
          const targets = [{ target_kind: proposal.targetKind, target_id: proposal.targetId },
            ...(proposal.payload?.additional_targets ?? [])];
          for (const target of targets) {
            if (target.target_kind === 'evidence') {
              const result = await withOwner(ownerId, entry => entry.rpc.request('query_evidence', { operation: 'get', evidence_id: target.target_id }));
              sources.push(result.evidence);
            } else {
              const result = await withOwner(ownerId, entry => entry.rpc.request('query_provenance', { object_kind: target.target_kind, item_id: target.target_id, projection: 'history' }));
              sources.push(...(result.provenance ?? []).map(source => source.evidence));
              if (target.target_kind === 'entity') {
                const mentions = value => typeof value === 'string' ? value === target.target_id
                  : Array.isArray(value) ? value.some(mentions)
                    : value && typeof value === 'object' ? Object.values(value).some(mentions) : false;
                for (const kind of ['relationship', 'cognition']) {
                  const related = await withOwner(ownerId, entry => entry.rpc.request('query_world', { operation: 'list', object_kind: kind, include_history: true }));
                  for (const item of related.items ?? []) if (mentions(item.value)) {
                    const provenance = await withOwner(ownerId, entry => entry.rpc.request('query_provenance', { object_kind: kind, item_id: item.item_id, projection: 'history' }));
                    sources.push(...(provenance.provenance ?? []).map(source => source.evidence));
                  }
                }
              }
            }
          }
          // Capture each source's own provenance before Core erases it. Job
          // acceptance links evidence IDs to sessions even without corrections;
          // never infer ownership from another command targeting the same item.
          const jobs = await withOwner(ownerId, entry => entry.capabilities?.methods?.includes('query_jobs')
            ? entry.rpc.request('query_jobs', { operation: 'list',
              evidence_ids: [...new Set(sources.map(source => source?.evidence_id).filter(id => typeof id === 'string' && id))],
              projection: 'evidence_sessions' }) : {});
          cleanup = { deleteConversationSnippets: proposal.deleteConversationSnippets === true,
            sourceTexts: [...new Set(sources.map(source => source?.raw_content).filter(text => typeof text === 'string' && text.length > 0))],
            sourceRefs: sources.filter(source => typeof source?.raw_content === 'string' && source.raw_content).map(source => ({
              textHash: createHash('sha256').update(source.raw_content).digest('hex'), evidenceId: source.evidence_id ?? null,
              sessionIds: [...new Set((jobs.evidence_sessions ?? []).filter(row => source.evidence_id && row.evidence_id === source.evidence_id)
                .flatMap(row => [row.parent_session_id, row.result_session_id]).filter(id => typeof id === 'string' && id))],
            })) };
          if (cleanup.deleteConversationSnippets) Object.assign(cleanup, await prepareConversationCleanup(ownerId, { cleanup }));
        }
      }
      const marker = await journal.reserve({ ownerId, ...proposal, cleanup }, assertActive);
      const command = marker.command;
      const key = `${ownerId}\0${proposal.requestId}`;
      if (commandFlights.has(key)) return commandFlights.get(key);
      const work = (async () => {
        let result;
        try { result = await withOwner(ownerId, (entry) => entry.rpc.request('query_command_receipt',
          { command_id: command.command_id })); }
        catch (cause) { if (cause?.code !== 'command_receipt_not_found') throw cause; }
        if (!result) {
          if (marker.redacted === true) throw error('MEMORY_REPLAY_REDACTED');
          result = await withOwner(ownerId, (entry) => {
            assertActive();
            return entry.rpc.request('submit_command', { command });
          });
        }
        return { ...await cleanupAfterDelete(ownerId, command, result, marker), operation: command.operation };
      })();
      commandFlights.set(key, work);
      try { return await work; } finally { commandFlights.delete(key); }
    },
    async receiptForAction(ownerId, proposal) {
      owner(ownerId);
      const marker = await journal.get(ownerId, proposal.requestId), command = marker?.command;
      if (!command || !['delete_evidence', 'delete_world_item'].includes(command.operation) ||
        command.operation !== proposal.operation || command.target_kind !== proposal.targetKind || command.target_id !== proposal.targetId ||
        command.expected_world_revision !== proposal.expectedWorldRevision) throw error('MEMORY_REQUEST_CONFLICT');
      // Completion inspection reads only the original Core receipt. Unlike the
      // public receipt getter, it must not trigger another host cleanup attempt.
      const result = await withOwner(ownerId, entry => entry.rpc.request('query_command_receipt', { command_id: command.command_id }));
      if ((result?.receipt ?? result)?.command_id !== command.command_id) throw error('MEMORY_RESPONSE_INVALID');
      return result;
    },
    async receiptByRequest(ownerId, requestId) {
      owner(ownerId);
      const marker = await journal.get(ownerId, requestId);
      if (!marker) throw error('command_receipt_not_found');
      const result = await withOwner(ownerId, (entry) => entry.rpc.request('query_command_receipt',
        { command_id: marker.command.command_id }));
      return { ...await cleanupAfterDelete(ownerId, marker.command, result, marker),
        operation: marker.command.operation };
    },
    async retryCleanupByRequest(ownerId, requestId) {
      owner(ownerId);
      const marker = await journal.get(ownerId, requestId);
      if (!marker) throw error('command_receipt_not_found');
      if (!['delete_evidence', 'delete_world_item'].includes(marker.command.operation)) {
        throw error('MEMORY_ACTION_UNSUPPORTED');
      }
      const key = `${ownerId}\0${requestId}`;
      if (commandFlights.has(key)) await commandFlights.get(key);
      const work = (async () => {
        const query = () => withOwner(ownerId, (entry) => entry.rpc.request('query_command_receipt',
          { command_id: marker.command.command_id }));
        let result = await query();
        const receipt = result?.receipt ?? result;
        if(!['applied','no_change'].includes(receipt?.result_state) && marker.cleanup?.snippetsPending)
          await journal.retryPendingRedaction(ownerId,requestId);
        if (['applied', 'no_change'].includes(receipt?.result_state) &&
            receipt?.storage_cleanup?.state === 'pending') {
          try {
            result = await withOwner(ownerId, (entry) => entry.rpc.request('retry_delete_storage_cleanup',
              { command_id: marker.command.command_id }));
          } catch { result = await query().catch(() => result); }
        }
        return { ...await cleanupAfterDelete(ownerId, marker.command, result, marker),
          operation: marker.command.operation };
      })();
      commandFlights.set(key, work);
      try { return await work; } finally { commandFlights.delete(key); }
    },
    async resumeAfterTurn(ownerId) {
      owner(ownerId);
      let retry=false;
      for (const row of await journal.pendingCleanup(ownerId,true))
        await this.retryCleanupByRequest(ownerId, row.requestId).catch(cause=>{if(cause.code!=='command_receipt_not_found')retry=true;});
      const pending = retry || (await journal.pendingCleanup(ownerId)).length > 0 || await actions.pending(ownerId);
      if (pending) {
        clearTimeout(retryTimers.get(ownerId)); retryTimers.delete(ownerId);
        retryCounts.set(ownerId,(retryCounts.get(ownerId)??0)+1);scheduleRetry(ownerId);
      }
      return { pending };
    },
    hasOperation(ownerId, operation) {
      owner(ownerId);
      return commandOperations(entries.get(ownerId)).has(operation);
    },
    async invalidateOwnerRoute(ownerId) {
      owner(ownerId);
      const work = startQueue.then(async () => {
        const entry = entries.get(ownerId);
        if (!entry) return;
        entries.delete(ownerId);
        await entry.rpc.close().catch(() => {});
      });
      startQueue = work.catch(() => {});
      await work;
    },
    async close() {
      if (closing) return;
      closing = true;
      await startup;
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      await Promise.allSettled([...flushFlights.values()]);
      await Promise.allSettled([...cleanupRecoveryFlights.values()]);
      await startQueue.catch(() => {});
      await Promise.allSettled([...repairFlights.values()]);
      await Promise.all([...outboxQueues.values()].map((pending) => pending.catch(() => {})));
      await Promise.all([...commandFlights.values()].map((pending) => pending.catch(() => {})));
      await consolidator.close();
      await cleanupQueue.close();
      await actions.close();
      await journal.close();
      await Promise.all([...entries.values()].map((entry) => entry.rpc.close().catch(() => {})));
      entries.clear();
    },
  };
  return manager;
}
