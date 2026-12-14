/** Per-owner curated memory store: manual memories, pins, tags, edits, and "AI 眼中的你" portrait. */
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { durableWrite } from '../personal-access/store.mjs';
import { ensurePrivateDirectory, ensurePrivateFile } from '../private-host-storage.mjs';

const MAX_MANUAL_ITEMS = 500;
const MAX_TEXT_LENGTH = 2000;
const MAX_TAGS_PER_ITEM = 8;
const MAX_TAG_LENGTH = 24;
const MAX_PORTRAIT_BULLETS = 8;
const MAX_BULLET_LENGTH = 200;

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
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_TEXT_LENGTH) throw failure('INVALID_REQUEST', 400);
  return trimmed;
}

export function normalizePortraitBullets(bullets) {
  if (!Array.isArray(bullets)) return [];
  const seen = new Set();
  const result = [];
  for (const raw of bullets) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.replace(/^[\s\-*•·0-9.、]+/, '').trim().slice(0, MAX_BULLET_LENGTH);
    if (!cleaned) continue;
    const key = cleaned.normalize('NFKC').toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
    if (result.length >= MAX_PORTRAIT_BULLETS) break;
  }
  return result;
}

function emptyStore() {
  return { version: 1, manualItems: [], annotations: {}, portrait: null };
}

function sanitizeStore(raw) {
  if (!isObject(raw)) return emptyStore();
  const manualItems = Array.isArray(raw.manualItems)
    ? raw.manualItems.filter(item => isObject(item) && typeof item.id === 'string' && typeof item.text === 'string' && item.text.trim())
      .map(item => ({
        id: item.id,
        text: item.text.trim().slice(0, MAX_TEXT_LENGTH),
        tags: normalizeTags(item.tags),
        pinned: item.pinned === true,
        muted: item.muted === true,
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
      }))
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
  return { version: 1, manualItems, annotations, portrait };
}

export function manualItemView(item) {
  return {
    id: item.id,
    kind: 'manual',
    origin: 'manual',
    text: item.text,
    truncated: false,
    pinned: item.pinned === true,
    tags: normalizeTags(item.tags),
    currentState: item.muted ? 'not_current' : 'current',
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    lifecycle: {
      invalidAt: null,
      archivedAt: null,
      mutedAt: item.muted ? item.updatedAt : null,
    },
    sourceCount: 0,
    sourceConversationIds: [],
  };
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
      return emptyStore();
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
    async addManual(ownerId, { text, tags = [], pinned = false }) {
      const normalized = normalizeText(text);
      const cleanTags = normalizeTags(tags);
      return update(ownerId, data => {
        const now = new Date().toISOString();
        const existing = data.manualItems.find(row => !row.muted && row.text === normalized);
        if (existing) {
          existing.tags = normalizeTags([...(existing.tags ?? []), ...cleanTags]);
          if (pinned === true) existing.pinned = true;
          existing.updatedAt = now;
          return manualItemView(existing);
        }
        if (data.manualItems.length >= MAX_MANUAL_ITEMS) throw failure('MEMORY_LIMIT_REACHED', 409);
        const item = {
          id: `manual-${randomUUID()}`,
          text: normalized,
          tags: cleanTags,
          pinned: pinned === true,
          muted: false,
          createdAt: now,
          updatedAt: now,
        };
        data.manualItems.unshift(item);
        return manualItemView(item);
      });
    },
    async updateManual(ownerId, id, patch = {}) {
      return update(ownerId, data => {
        const item = data.manualItems.find(row => row.id === id);
        if (!item) throw failure('NOT_FOUND', 404);
        if (patch.text !== undefined) item.text = normalizeText(patch.text);
        if (patch.tags !== undefined) item.tags = normalizeTags(patch.tags);
        if (typeof patch.pinned === 'boolean') item.pinned = patch.pinned;
        if (typeof patch.muted === 'boolean') item.muted = patch.muted;
        item.updatedAt = new Date().toISOString();
        return manualItemView(item);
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
        if (typeof patch.pinned === 'boolean') {
          if (patch.pinned) current.pinned = true;
          else {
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
        if (patch.editedText !== undefined) {
          if (patch.editedText === null || patch.editedText === '') delete current.editedText;
          else current.editedText = normalizeText(patch.editedText);
        }
        if (Object.keys(current).filter(k => k !== 'updatedAt').length === 0) {
          delete data.annotations[key];
          return {};
        }
        current.updatedAt = new Date().toISOString();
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
    applyOverlayToAutoItem(item, store) {
      const ann = store?.annotations?.[`${item.kind}:${item.id}`];
      const mutedAt = ann?.muted === true
        ? (item.lifecycle?.mutedAt ?? ann.updatedAt ?? new Date().toISOString())
        : ann?.muted === false
          ? null
          : (item.lifecycle?.mutedAt ?? null);
      const effectiveText = ann?.editedText || item.text;
      const effectiveCurrent = !mutedAt && !item.lifecycle?.invalidAt && !item.lifecycle?.archivedAt && item.currentState === 'current';
      return {
        ...item,
        origin: 'auto',
        text: effectiveText,
        pinned: ann?.pinned === true,
        tags: normalizeTags(ann?.tags ?? []),
        currentState: effectiveCurrent ? 'current' : 'not_current',
        lifecycle: {
          ...(item.lifecycle ?? {}),
          mutedAt,
        },
        ...(ann?.editedText ? { originalText: item.text } : {}),
      };
    },
  };
}
