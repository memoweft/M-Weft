/** Per-owner layered curated memory store: profile/task items, topic versioning, revision history, TTL expiry, and portrait. */
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { durableWrite } from '../personal-access/store.mjs';
import { ensurePrivateDirectory, ensurePrivateFile } from '../private-host-storage.mjs';
import {
  MEMORY_LAYERS,
  LAYER_DEFAULT_TTL_DAYS,
  deriveTopicFromText,
  inferMemoryLayer,
  normalizeTopicKey,
  stripInternalPromptPrefixes,
} from './quality-filter.mjs';
import {
  computeRetentionMetrics,
  defaultStabilityDays,
  reinforcedStabilityDays,
} from './retention.mjs';

const MAX_MANUAL_ITEMS = 500;
const MAX_TEXT_LENGTH = 2000;
const MAX_TAGS_PER_ITEM = 8;
const MAX_TAG_LENGTH = 24;
const MAX_PORTRAIT_BULLETS = 8;
const MAX_BULLET_LENGTH = 160;
const MAX_REVISIONS = 10;
const DAY_MS = 86_400_000;

const failure = (code, status = 400) => Object.assign(new Error(code), { code, status });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const result = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.replace(/^#+/, '').trim().slice(0, MAX_TAG_LENGTH);
    if (!cleaned) continue;
    const key = cleaned.normalize('NFKC').toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
    if (result.length >= MAX_TAGS_PER_ITEM) break;
  }
  return result;
}

export function normalizeText(text) {
  if (typeof text !== 'string') throw failure('INVALID_REQUEST', 400);
  const trimmed = stripInternalPromptPrefixes(text).trim();
  if (!trimmed || trimmed.length > MAX_TEXT_LENGTH) throw failure('INVALID_REQUEST', 400);
  return trimmed;
}

export function normalizePortraitBullets(bullets) {
  if (!Array.isArray(bullets)) return [];
  const seen = new Set();
  const result = [];
  for (const raw of bullets) {
    if (typeof raw !== 'string') continue;
    const cleaned = stripInternalPromptPrefixes(raw)
      .replace(/^\s*(?:(?:[-*•·]+|\d{1,2}[.、)）])\s*)+/u, '')
      .trim()
      .slice(0, MAX_BULLET_LENGTH);
    if (!cleaned) continue;
    const key = cleaned.normalize('NFKC').toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
    if (result.length >= MAX_PORTRAIT_BULLETS) break;
  }
  return result;
}

function sanitizeSource(raw, fallbackTime) {
  if (!isObject(raw)) {
    return { sessionId: null, messageId: null, channel: 'manual', capturedAt: fallbackTime };
  }
  return {
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim().slice(0, 128) : null,
    messageId: typeof raw.messageId === 'string' && raw.messageId.trim() ? raw.messageId.trim().slice(0, 160) : null,
    channel: typeof raw.channel === 'string' && raw.channel.trim() ? raw.channel.trim().slice(0, 32) : 'manual',
    capturedAt: typeof raw.capturedAt === 'string' && Number.isFinite(Date.parse(raw.capturedAt)) ? raw.capturedAt : fallbackTime,
  };
}

function sanitizeRevisions(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(r => isObject(r) && typeof r.text === 'string' && r.text.trim())
    .map(r => ({
      version: Number.isSafeInteger(r.version) && r.version >= 1 ? r.version : 1,
      text: r.text.trim().slice(0, MAX_TEXT_LENGTH),
      updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : new Date().toISOString(),
      reason: typeof r.reason === 'string' ? r.reason.slice(0, 64) : 'updated',
      ...(isObject(r.source) ? { source: sanitizeSource(r.source, typeof r.updatedAt === 'string' ? r.updatedAt : new Date().toISOString()) } : {}),
    }))
    .slice(-MAX_REVISIONS);
}

function computeExpiresAt({ layer, pinned, ttlDays, explicitExpiresAt, baseMs = Date.now() }) {
  if (pinned === true) return null;
  if (explicitExpiresAt === null) return null;
  if (typeof explicitExpiresAt === 'string' && Number.isFinite(Date.parse(explicitExpiresAt))) {
    return new Date(Date.parse(explicitExpiresAt)).toISOString();
  }
  if (ttlDays === 0 || ttlDays === null) return null;
  if (Number.isInteger(ttlDays) && ttlDays > 0 && ttlDays <= 3650) {
    return new Date(baseMs + ttlDays * DAY_MS).toISOString();
  }
  const defaultDays = LAYER_DEFAULT_TTL_DAYS[layer] ?? null;
  return defaultDays ? new Date(baseMs + defaultDays * DAY_MS).toISOString() : null;
}

function emptyStore() {
  return { version: 2, manualItems: [], annotations: {}, portrait: null };
}

function sanitizeStore(raw) {
  if (!isObject(raw)) return emptyStore();
  const manualItems = Array.isArray(raw.manualItems)
    ? raw.manualItems.filter(item => isObject(item) && typeof item.id === 'string' && typeof item.text === 'string' && item.text.trim())
      .map(item => {
        const text = item.text.trim().slice(0, MAX_TEXT_LENGTH);
        const createdAt = typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString();
        const updatedAt = typeof item.updatedAt === 'string' ? item.updatedAt : createdAt;
        const layer = MEMORY_LAYERS.includes(item.layer) && item.layer !== 'episode'
          ? item.layer : inferMemoryLayer(text, 'manual');
        const derived = deriveTopicFromText(text, layer, typeof item.topic === 'string' ? item.topic : '');
        const pinned = item.pinned === true;
        const expiresAt = pinned
          ? null
          : typeof item.expiresAt === 'string' && Number.isFinite(Date.parse(item.expiresAt))
            ? item.expiresAt
            : null;
        return {
          id: item.id,
          text,
          layer,
          topic: typeof item.topic === 'string' && item.topic.trim() ? item.topic.trim().slice(0, 40) : derived.topic,
          topicKey: typeof item.topicKey === 'string' && item.topicKey.trim()
            ? item.topicKey.trim().slice(0, 64)
            : derived.topicKey,
          version: Number.isSafeInteger(item.version) && item.version >= 1 ? item.version : 1,
          corrected: item.corrected === true,
          revisions: sanitizeRevisions(item.revisions),
          source: sanitizeSource(item.source, createdAt),
          tags: normalizeTags(item.tags),
          pinned,
          muted: item.muted === true,
          expiresAt,
          recallCount: Number.isSafeInteger(item.recallCount) && item.recallCount >= 0 ? item.recallCount : 0,
          lastAccessedAt: typeof item.lastAccessedAt === 'string' && Number.isFinite(Date.parse(item.lastAccessedAt)) ? item.lastAccessedAt : null,
          stabilityDays: Number.isFinite(item.stabilityDays) && item.stabilityDays > 0 ? Math.min(3650, item.stabilityDays) : null,
          confidence: Number.isFinite(item.confidence) && item.confidence > 0 && item.confidence <= 1 ? item.confidence : null,
          agentNote: typeof item.agentNote === 'string' && item.agentNote.trim() ? item.agentNote.trim().slice(0, 160) : null,
          createdAt,
          updatedAt,
        };
      })
    : [];
  const annotations = {};
  if (isObject(raw.annotations)) {
    for (const [key, value] of Object.entries(raw.annotations)) {
      if (!isObject(value)) continue;
      annotations[key] = {
        ...(value.pinned === true ? { pinned: true } : {}),
        ...(typeof value.pinnedText === 'string' && value.pinnedText.trim() ? { pinnedText: value.pinnedText.trim().slice(0, MAX_TEXT_LENGTH) } : {}),
        ...(Array.isArray(value.tags) && value.tags.length ? { tags: normalizeTags(value.tags) } : {}),
        ...(value.muted === true ? { muted: true } : value.muted === false ? { muted: false } : {}),
        ...(typeof value.editedText === 'string' && value.editedText.trim() ? { editedText: value.editedText.trim().slice(0, MAX_TEXT_LENGTH) } : {}),
        ...(MEMORY_LAYERS.includes(value.layer) ? { layer: value.layer } : {}),
        ...(typeof value.topic === 'string' && value.topic.trim() ? { topic: value.topic.trim().slice(0, 40) } : {}),
        ...(typeof value.topicKey === 'string' && value.topicKey.trim() ? { topicKey: value.topicKey.trim().slice(0, 64) } : {}),
        ...(Number.isSafeInteger(value.version) && value.version >= 1 ? { version: value.version } : {}),
        ...(Array.isArray(value.revisions) && value.revisions.length ? { revisions: sanitizeRevisions(value.revisions) } : {}),
        ...(typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt)) ? { expiresAt: value.expiresAt } : {}),
        ...(Number.isSafeInteger(value.recallCount) && value.recallCount > 0 ? { recallCount: value.recallCount } : {}),
        ...(typeof value.lastAccessedAt === 'string' && Number.isFinite(Date.parse(value.lastAccessedAt)) ? { lastAccessedAt: value.lastAccessedAt } : {}),
        ...(Number.isFinite(value.stabilityDays) && value.stabilityDays > 0 ? { stabilityDays: Math.min(3650, value.stabilityDays) } : {}),
        ...(Number.isFinite(value.confidence) && value.confidence > 0 && value.confidence <= 1 ? { confidence: value.confidence } : {}),
        ...(typeof value.agentNote === 'string' && value.agentNote.trim() ? { agentNote: value.agentNote.trim().slice(0, 160) } : {}),
        ...(typeof value.updatedAt === 'string' ? { updatedAt: value.updatedAt } : {}),
      };
      if (Object.keys(annotations[key]).length === 0) delete annotations[key];
    }
  }
  const portrait = isObject(raw.portrait) && Array.isArray(raw.portrait.bullets)
    ? {
      bullets: normalizePortraitBullets(raw.portrait.bullets),
      updatedAt: typeof raw.portrait.updatedAt === 'string' ? raw.portrait.updatedAt : new Date().toISOString(),
      manual: raw.portrait.manual === true,
      ...(typeof raw.portrait.fingerprint === 'string' ? { fingerprint: raw.portrait.fingerprint } : {}),
    }
    : null;
  return { version: 2, manualItems, annotations, portrait };
}

export function manualItemView(item, now = Date.now()) {
  const layer = MEMORY_LAYERS.includes(item.layer) && item.layer !== 'episode'
    ? item.layer : inferMemoryLayer(item.text, 'manual');
  const derived = deriveTopicFromText(item.text, layer, item.topic || '');
  const pinned = item.pinned === true;
  const muted = item.muted === true;
  const expiresAt = pinned ? null : (item.expiresAt ?? null);
  const expired = Boolean(expiresAt && Date.parse(expiresAt) <= now);
  const status = muted ? 'muted' : expired ? 'expired' : item.corrected ? 'corrected' : 'active';
  const base = {
    id: item.id,
    kind: 'manual',
    layer,
    origin: 'manual',
    topic: item.topic || derived.topic,
    topicKey: item.topicKey || derived.topicKey,
    version: item.version ?? 1,
    corrected: item.corrected === true,
    revisions: Array.isArray(item.revisions) ? item.revisions : [],
    source: item.source ?? { sessionId: null, messageId: null, channel: 'manual', capturedAt: item.createdAt },
    text: item.text,
    truncated: false,
    pinned,
    tags: normalizeTags(item.tags),
    status,
    expired,
    currentState: (muted || expired) ? 'not_current' : 'current',
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    expiresAt,
    lifecycle: {
      invalidAt: null,
      archivedAt: expired ? expiresAt : null,
      mutedAt: muted ? item.updatedAt : null,
      expiresAt,
    },
    sourceCount: item.source?.sessionId ? 1 : 0,
    sourceConversationIds: item.source?.sessionId ? [item.source.sessionId] : [],
  };
  const metrics = computeRetentionMetrics({
    ...base,
    recallCount: item.recallCount,
    lastAccessedAt: item.lastAccessedAt,
    stabilityDays: item.stabilityDays,
    confidence: item.confidence,
    agentNote: item.agentNote,
  }, now);
  return { ...base, ...metrics };
}

export function createCuratedMemoryStore({ root }) {
  const queues = new Map();
  const filePath = ownerId => path.join(root, 'accounts', ownerId, 'memory-home', 'curated-memories.json');
  const serial = (ownerId, fn) => {
    const work = (queues.get(ownerId) ?? Promise.resolve()).catch(() => {}).then(fn);
    queues.set(ownerId, work.catch(() => {}));
    return work;
  };

  async function read(ownerId) {
    const file = filePath(ownerId);
    try {
      await ensurePrivateFile(file);
      return sanitizeStore(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyStore();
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

  return {
    read,
    async addManual(ownerId, {
      text, tags = [], pinned = false, layer = null, topic = '', ttlDays = undefined, expiresAt: requestedExpiresAt = undefined, source = null,
    } = {}) {
      const normalized = normalizeText(text);
      const resolvedLayer = MEMORY_LAYERS.includes(layer) && layer !== 'episode'
        ? layer : inferMemoryLayer(normalized, 'manual');
      const explicitTopic = typeof topic === 'string' ? topic.trim().slice(0, 40) : '';
      const topicInfo = deriveTopicFromText(normalized, resolvedLayer, explicitTopic);
      const cleanTags = normalizeTags([...(tags ?? []), ...topicInfo.tags]);
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const sourceRecord = sanitizeSource(source, now);
      const expiresAt = computeExpiresAt({
        layer: resolvedLayer,
        pinned: pinned === true,
        ttlDays,
        explicitExpiresAt: requestedExpiresAt,
        baseMs: nowMs,
      });

      return update(ownerId, data => {
        // 1. Exact duplicate match -> refresh metadata without creating duplicates.
        const exact = data.manualItems.find(row => !row.muted && row.text === normalized);
        if (exact) {
          exact.tags = normalizeTags([...(exact.tags ?? []), ...cleanTags]);
          if (pinned === true) { exact.pinned = true; exact.expiresAt = null; }
          if (explicitTopic) {
            exact.topic = topicInfo.topic;
            exact.topicKey = topicInfo.topicKey;
          }
          exact.source = sourceRecord;
          exact.updatedAt = now;
          return manualItemView(exact, nowMs);
        }
        // 2. Same-topic aggregation with version bump when caller specifies a concrete topic.
        if (explicitTopic && !topicInfo.topicKey.endsWith(':general')) {
          const sameTopic = data.manualItems.find(row =>
            !row.muted && row.layer === resolvedLayer && row.topicKey === topicInfo.topicKey);
          if (sameTopic) {
            sameTopic.revisions = sanitizeRevisions([
              ...(sameTopic.revisions ?? []),
              {
                version: sameTopic.version ?? 1,
                text: sameTopic.text,
                updatedAt: sameTopic.updatedAt,
                reason: 'topic_updated',
                source: sameTopic.source,
              },
            ]);
            sameTopic.version = (sameTopic.version ?? 1) + 1;
            sameTopic.corrected = true;
            sameTopic.text = normalized;
            sameTopic.tags = normalizeTags([...(sameTopic.tags ?? []), ...cleanTags]);
            if (pinned === true) sameTopic.pinned = true;
            sameTopic.expiresAt = sameTopic.pinned ? null : expiresAt;
            sameTopic.source = sourceRecord;
            sameTopic.updatedAt = now;
            return manualItemView(sameTopic, nowMs);
          }
        }
        if (data.manualItems.length >= MAX_MANUAL_ITEMS) throw failure('MEMORY_LIMIT_REACHED', 409);
        const item = {
          id: `manual-${randomUUID()}`,
          text: normalized,
          layer: resolvedLayer,
          topic: topicInfo.topic,
          topicKey: topicInfo.topicKey,
          version: 1,
          corrected: false,
          revisions: [],
          source: sourceRecord,
          tags: cleanTags,
          pinned: pinned === true,
          muted: false,
          expiresAt,
          recallCount: 0,
          lastAccessedAt: now,
          stabilityDays: defaultStabilityDays({ layer: resolvedLayer, origin: 'manual', pinned: pinned === true }),
          confidence: pinned === true ? 0.98 : 0.92,
          agentNote: null,
          createdAt: now,
          updatedAt: now,
        };
        data.manualItems.unshift(item);
        return manualItemView(item, nowMs);
      });
    },
    async updateManual(ownerId, id, patch = {}) {
      return update(ownerId, data => {
        const item = data.manualItems.find(row => row.id === id);
        if (!item) throw failure('NOT_FOUND', 404);
        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        if (patch.layer !== undefined && MEMORY_LAYERS.includes(patch.layer) && patch.layer !== 'episode') {
          item.layer = patch.layer;
        }
        if (patch.text !== undefined) {
          const nextText = normalizeText(patch.text);
          if (nextText !== item.text) {
            item.revisions = sanitizeRevisions([
              ...(item.revisions ?? []),
              { version: item.version ?? 1, text: item.text, updatedAt: item.updatedAt, reason: 'edited', source: item.source },
            ]);
            item.version = (item.version ?? 1) + 1;
            item.corrected = true;
            item.text = nextText;
          }
        }
        if (typeof patch.topic === 'string' && patch.topic.trim()) {
          item.topic = patch.topic.trim().slice(0, 40);
          item.topicKey = normalizeTopicKey(item.topic, item.layer);
        }
        if (patch.tags !== undefined) item.tags = normalizeTags(patch.tags);
        if (typeof patch.pinned === 'boolean') {
          item.pinned = patch.pinned;
          if (item.pinned) item.expiresAt = null;
        }
        if (typeof patch.muted === 'boolean') item.muted = patch.muted;
        if (typeof patch.agentNote === 'string') item.agentNote = patch.agentNote.trim().slice(0, 160) || null;
        if (patch.agentNote === null) item.agentNote = null;
        if (Number.isFinite(patch.confidence) && patch.confidence > 0 && patch.confidence <= 1) item.confidence = patch.confidence;
        if (Number.isFinite(patch.stabilityDays) && patch.stabilityDays > 0) item.stabilityDays = Math.min(3650, patch.stabilityDays);
        if (patch.ttlDays !== undefined || patch.expiresAt !== undefined) {
          item.expiresAt = computeExpiresAt({
            layer: item.layer,
            pinned: item.pinned,
            ttlDays: patch.ttlDays,
            explicitExpiresAt: patch.expiresAt,
            baseMs: nowMs,
          });
        }
        item.updatedAt = now;
        return manualItemView(item, nowMs);
      });
    },
    async restoreRevision(ownerId, id, targetVersion) {
      return update(ownerId, data => {
        const item = data.manualItems.find(row => row.id === id);
        if (!item) throw failure('NOT_FOUND', 404);
        const rev = (item.revisions ?? []).find(r => r.version === targetVersion);
        if (!rev) throw failure('NOT_FOUND', 404);
        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        item.revisions = sanitizeRevisions([
          ...(item.revisions ?? []),
          { version: item.version ?? 1, text: item.text, updatedAt: item.updatedAt, reason: 'restored_from', source: item.source },
        ]);
        item.version = (item.version ?? 1) + 1;
        item.text = rev.text;
        item.corrected = true;
        item.muted = false;
        item.updatedAt = now;
        return manualItemView(item, nowMs);
      });
    },
    async deleteManual(ownerId, id) {
      return update(ownerId, data => {
        const index = data.manualItems.findIndex(row => row.id === id);
        if (index < 0) return { deleted: false };
        data.manualItems.splice(index, 1);
        return { deleted: true };
      });
    },
    async annotateAuto(ownerId, kind, id, patch = {}) {
      const key = `${kind}:${id}`;
      return update(ownerId, data => {
        const current = { ...(data.annotations[key] ?? {}) };
        const now = new Date().toISOString();
        if (typeof patch.pinned === 'boolean') {
          if (patch.pinned) {
            current.pinned = true;
            delete current.expiresAt;
          } else {
            delete current.pinned;
            delete current.pinnedText;
          }
        }
        if (typeof patch.pinnedText === 'string' && patch.pinnedText.trim() && current.pinned) {
          current.pinnedText = patch.pinnedText.trim().slice(0, MAX_TEXT_LENGTH);
        }
        if (patch.tags !== undefined) {
          const cleanTags = normalizeTags(patch.tags);
          if (cleanTags.length) current.tags = cleanTags;
          else delete current.tags;
        }
        if (typeof patch.muted === 'boolean') current.muted = patch.muted;
        if (typeof patch.agentNote === 'string') {
          const cleanNote = patch.agentNote.trim().slice(0, 160);
          if (cleanNote) current.agentNote = cleanNote;
          else delete current.agentNote;
        } else if (patch.agentNote === null) {
          delete current.agentNote;
        }
        if (Number.isFinite(patch.confidence) && patch.confidence > 0 && patch.confidence <= 1) {
          current.confidence = patch.confidence;
        }
        if (Number.isFinite(patch.stabilityDays) && patch.stabilityDays > 0) {
          current.stabilityDays = Math.min(3650, patch.stabilityDays);
        }
        if (Number.isSafeInteger(patch.recallCount) && patch.recallCount >= 0) {
          if (patch.recallCount > 0) current.recallCount = patch.recallCount;
          else delete current.recallCount;
        }
        if (typeof patch.lastAccessedAt === 'string' && Number.isFinite(Date.parse(patch.lastAccessedAt))) {
          current.lastAccessedAt = patch.lastAccessedAt;
        }
        if (patch.layer !== undefined && MEMORY_LAYERS.includes(patch.layer)) {
          current.layer = patch.layer;
        }
        if (typeof patch.topic === 'string' && patch.topic.trim()) {
          current.topic = patch.topic.trim().slice(0, 40);
          current.topicKey = normalizeTopicKey(current.topic, current.layer ?? 'profile');
        }
        if (patch.editedText !== undefined) {
          if (patch.editedText === null || patch.editedText === '') {
            delete current.editedText;
          } else {
            const nextText = normalizeText(patch.editedText);
            if (current.editedText && current.editedText !== nextText) {
              current.revisions = sanitizeRevisions([
                ...(current.revisions ?? []),
                { version: current.version ?? 1, text: current.editedText, updatedAt: current.updatedAt ?? now, reason: 'edited' },
              ]);
              current.version = (current.version ?? 1) + 1;
            } else if (!current.version) {
              current.version = 2;
            }
            current.editedText = nextText;
          }
        }
        if (patch.expiresAt !== undefined) {
          if (patch.expiresAt === null || current.pinned) delete current.expiresAt;
          else if (typeof patch.expiresAt === 'string' && Number.isFinite(Date.parse(patch.expiresAt))) {
            current.expiresAt = patch.expiresAt;
          }
        }
        if (Object.keys(current).filter(k => k !== 'updatedAt').length === 0) {
          delete data.annotations[key];
          return {};
        }
        current.updatedAt = now;
        data.annotations[key] = current;
        return current;
      });
    },
    async removeAnnotation(ownerId, kind, id) {
      const key = `${kind}:${id}`;
      return update(ownerId, data => {
        delete data.annotations[key];
      });
    },
    async recordRecalls(ownerId, refs = [], nowMs = Date.now()) {
      if (!Array.isArray(refs) || !refs.length) return;
      const nowIso = new Date(nowMs).toISOString();
      return update(ownerId, data => {
        for (const ref of refs.slice(0, 24)) {
          if (!ref || typeof ref.kind !== 'string' || typeof ref.id !== 'string') continue;
          if (ref.kind === 'manual') {
            const item = data.manualItems.find(row => row.id === ref.id);
            if (!item || item.muted) continue;
            item.recallCount = (item.recallCount ?? 0) + 1;
            item.lastAccessedAt = nowIso;
            item.stabilityDays = reinforcedStabilityDays(item.stabilityDays, item.recallCount, item.layer, 'manual');
          } else if (['cognition', 'entity', 'relationship', 'event'].includes(ref.kind)) {
            const key = `${ref.kind}:${ref.id}`;
            const cur = { ...(data.annotations[key] ?? {}) };
            if (cur.muted === true) continue;
            cur.recallCount = (cur.recallCount ?? 0) + 1;
            cur.lastAccessedAt = nowIso;
            cur.stabilityDays = reinforcedStabilityDays(cur.stabilityDays, cur.recallCount, cur.layer ?? 'profile', 'auto');
            cur.updatedAt = cur.updatedAt ?? nowIso;
            data.annotations[key] = cur;
          }
        }
      });
    },
    async activateItem(ownerId, kind, id, nowMs = Date.now()) {
      const nowIso = new Date(nowMs).toISOString();
      return update(ownerId, data => {
        if (kind === 'manual') {
          const item = data.manualItems.find(row => row.id === id);
          if (!item) throw failure('NOT_FOUND', 404);
          item.muted = false;
          if (item.expiresAt && Date.parse(item.expiresAt) <= nowMs) item.expiresAt = null;
          item.recallCount = (item.recallCount ?? 0) + 1;
          item.lastAccessedAt = nowIso;
          item.stabilityDays = Math.max(30, reinforcedStabilityDays(item.stabilityDays, item.recallCount, item.layer, 'manual'));
          item.agentNote = '已重新激活';
          item.updatedAt = nowIso;
          return manualItemView(item, nowMs);
        }
        const key = `${kind}:${id}`;
        const cur = { ...(data.annotations[key] ?? {}) };
        cur.muted = false;
        delete cur.expiresAt;
        cur.recallCount = (cur.recallCount ?? 0) + 1;
        cur.lastAccessedAt = nowIso;
        cur.stabilityDays = Math.max(30, reinforcedStabilityDays(cur.stabilityDays, cur.recallCount, cur.layer ?? 'profile', 'auto'));
        cur.agentNote = '已重新激活';
        cur.updatedAt = nowIso;
        data.annotations[key] = cur;
        return cur;
      });
    },
    async mergeManualDuplicate(ownerId, { targetId, duplicateId, mergedText = null, reason = 'auto_merged' }, nowMs = Date.now()) {
      const nowIso = new Date(nowMs).toISOString();
      return update(ownerId, data => {
        const target = data.manualItems.find(row => row.id === targetId);
        const dupIdx = data.manualItems.findIndex(row => row.id === duplicateId);
        if (!target || dupIdx < 0 || targetId === duplicateId) return null;
        const dup = data.manualItems[dupIdx];
        const prevRevs = [...(target.revisions ?? [])];
        prevRevs.push({
          version: target.version ?? 1,
          text: dup.text,
          updatedAt: dup.updatedAt ?? dup.createdAt ?? nowIso,
          reason,
          source: dup.source,
        });
        if (mergedText && mergedText.trim() && mergedText.trim() !== target.text) {
          prevRevs.push({
            version: (target.version ?? 1) + 1,
            text: target.text,
            updatedAt: target.updatedAt ?? nowIso,
            reason: 'auto_polished',
            source: target.source,
          });
          target.text = mergedText.trim().slice(0, MAX_TEXT_LENGTH);
          target.version = (target.version ?? 1) + 2;
        } else {
          target.version = (target.version ?? 1) + 1;
        }
        target.revisions = sanitizeRevisions(prevRevs);
        target.tags = normalizeTags([...(target.tags ?? []), ...(dup.tags ?? [])]);
        target.recallCount = (target.recallCount ?? 0) + (dup.recallCount ?? 0);
        target.confidence = Math.max(target.confidence ?? 0.9, dup.confidence ?? 0.85, 0.92);
        target.agentNote = '空闲整理已合并同主题重复记录';
        target.updatedAt = nowIso;
        data.manualItems.splice(dupIdx, 1);
        return manualItemView(target, nowMs);
      });
    },
    async savePortrait(ownerId, { bullets, manual = false, fingerprint = '' }) {
      const cleanBullets = normalizePortraitBullets(bullets);
      return update(ownerId, data => {
        data.portrait = {
          bullets: cleanBullets,
          updatedAt: new Date().toISOString(),
          manual: manual === true,
          ...(fingerprint ? { fingerprint } : {}),
        };
        return data.portrait;
      });
    },
    async clearOwner(ownerId) {
      return serial(ownerId, async () => {
        await rm(filePath(ownerId), { force: true }).catch(() => {});
      });
    },
    applyOverlayToAutoItem(item, store, now = Date.now()) {
      const ann = store?.annotations?.[`${item.kind}:${item.id}`];
      const mutedAt = ann?.muted === true
        ? (item.lifecycle?.mutedAt ?? ann.updatedAt ?? new Date().toISOString())
        : ann?.muted === false
          ? null
          : (item.lifecycle?.mutedAt ?? null);
      const effectiveText = stripInternalPromptPrefixes(ann?.editedText || item.text || '');
      const layer = ann?.layer ?? inferMemoryLayer(effectiveText, item.kind);
      const derived = deriveTopicFromText(effectiveText, layer, ann?.topic ?? '');
      const pinned = ann?.pinned === true;
      const expiresAt = pinned ? null : (ann?.expiresAt ?? item.lifecycle?.expiresAt ?? null);
      const expired = Boolean(expiresAt && Date.parse(expiresAt) <= now);
      const corrected = Boolean(ann?.editedText || item.corrected);
      const effectiveCurrent = !mutedAt && !expired && !item.lifecycle?.invalidAt && !item.lifecycle?.archivedAt && item.currentState === 'current';
      const status = mutedAt ? 'muted'
        : (item.lifecycle?.invalidAt ? 'corrected' : expired ? 'expired' : corrected ? 'corrected' : (effectiveCurrent ? 'active' : 'expired'));
      const overlaid = {
        ...item,
        origin: 'auto',
        layer,
        topic: ann?.topic || derived.topic,
        topicKey: ann?.topicKey || derived.topicKey,
        version: ann?.version ?? item.version ?? 1,
        corrected,
        revisions: ann?.revisions ?? [],
        text: effectiveText,
        pinned,
        tags: normalizeTags([...(ann?.tags ?? []), ...(derived.tags ?? [])]),
        status,
        expired,
        expiresAt,
        currentState: effectiveCurrent ? 'current' : 'not_current',
        lifecycle: {
          ...(item.lifecycle ?? {}),
          mutedAt,
          expiresAt,
        },
        ...(ann?.editedText ? { originalText: item.text } : {}),
      };
      const metrics = computeRetentionMetrics({
        ...overlaid,
        recallCount: ann?.recallCount,
        lastAccessedAt: ann?.lastAccessedAt,
        stabilityDays: ann?.stabilityDays,
        confidence: ann?.confidence,
        agentNote: ann?.agentNote,
      }, now);
      return { ...overlaid, ...metrics };
    },
  };
}
