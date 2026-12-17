/**
 * Lightweight durable path cache for embedded M-Weft GUI Pilot.
 * Maps (platform, appId, pageSig, normalizedGoal) -> verified DSL lines for 0ms/0-token repeat hits.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const MAX_ENTRIES = 500;

function normalizeGoal(goal) {
  return String(goal ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function cacheKey(platform, appId, pageSig, goal) {
  const raw = `${platform}|${appId}|${pageSig}|${normalizeGoal(goal)}`;
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32);
}

export class ActionCache {
  constructor(filePath = null) {
    this.filePath = filePath;
    this.entries = new Map();
    if (filePath) this.#load();
  }

  #load() {
    try {
      if (!existsSync(this.filePath)) return;
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.items)) {
        for (const item of parsed.items) {
          if (item && typeof item.key === 'string' && Array.isArray(item.actions) && item.actions.length) {
            this.entries.set(item.key, item);
          }
        }
      }
    } catch { /* corrupt cache starts clean */ }
  }

  #save() {
    if (!this.filePath) return;
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true });
      const items = [...this.entries.values()]
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, MAX_ENTRIES);
      const tmp = `${this.filePath}.tmp`;
      writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, items }, null, 2), 'utf8');
      renameSync(tmp, this.filePath);
    } catch { /* best effort persistence */ }
  }

  lookup(platform, appId, pageSig, goal) {
    if (!pageSig || !goal) return null;
    const key = cacheKey(platform, appId || '', pageSig, goal);
    const hit = this.entries.get(key);
    if (!hit || (hit.failCount || 0) >= 2) return null;
    hit.hits = (hit.hits || 0) + 1;
    hit.updatedAt = Date.now();
    return Array.isArray(hit.actions) ? [...hit.actions] : null;
  }

  recordSuccess(platform, appId, pageSig, goal, actions) {
    if (!pageSig || !goal || !Array.isArray(actions) || !actions.length) return;
    const clean = actions.filter((line) => typeof line === 'string' && line.trim()
      && !line.trim().startsWith('done')
      && !line.trim().startsWith('ask_human')
      && !line.trim().startsWith('vision'));
    if (!clean.length) return;
    const key = cacheKey(platform, appId || '', pageSig, goal);
    const prev = this.entries.get(key);
    this.entries.set(key, {
      key,
      platform,
      appId: appId || '',
      pageSig,
      goal: normalizeGoal(goal).slice(0, 120),
      actions: clean,
      hits: prev?.hits || 0,
      failCount: 0,
      updatedAt: Date.now(),
    });
    this.#save();
  }

  recordFailure(platform, appId, pageSig, goal) {
    if (!pageSig || !goal) return;
    const key = cacheKey(platform, appId || '', pageSig, goal);
    const prev = this.entries.get(key);
    if (!prev) return;
    prev.failCount = (prev.failCount || 0) + 1;
    if (prev.failCount >= 2) this.entries.delete(key);
    this.#save();
  }
}
