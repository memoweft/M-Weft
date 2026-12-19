/** Per-owner structured conversation event timeline ("episode" layer) for answering "我之前说过什么". */
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { durableWrite } from '../personal-access/store.mjs';
import { ensurePrivateDirectory, ensurePrivateFile } from '../private-host-storage.mjs';
import {
  LAYER_MAX_CHARS,
  LAYER_DEFAULT_TTL_DAYS,
  stripInternalPromptPrefixes,
  stripReferenceFileExcerpts,
  deriveTopicFromText,
  containsSecretMaterial,
  isIsolatedUrlText,
  isEphemeralStatusChatter,
  stripMarkdownForSummary,
} from './quality-filter.mjs';
import { computeRetentionMetrics, maskSecretText } from './retention.mjs';

const MAX_EPISODES = 800;
const DAY_MS = 86_400_000;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const TRIVIAL_EPISODE_RE = /^(?:好的?|好呀|行吧?|可以|嗯+|哦+|噢+|啊+|哈哈+|谢谢|收到|明白|知道了|继续|你好|在吗|晚安|早安|ok|yes|no|hi|hello|thanks)[。！!？?~～….,，、\s]*$/iu;

function emptyTimeline() {
  return { version: 1, episodes: [] };
}

function sanitizeEpisode(row) {
  if (!isObject(row) || typeof row.id !== 'string' || typeof row.summary !== 'string' || !row.summary.trim()) return null;
  const occurredAt = typeof row.occurredAt === 'string' && Number.isFinite(Date.parse(row.occurredAt))
    ? row.occurredAt : (typeof row.createdAt === 'string' ? row.createdAt : new Date().toISOString());
  const createdAt = typeof row.createdAt === 'string' ? row.createdAt : occurredAt;
  const expiresAt = typeof row.expiresAt === 'string' && Number.isFinite(Date.parse(row.expiresAt))
    ? row.expiresAt
    : new Date(Date.parse(occurredAt) + LAYER_DEFAULT_TTL_DAYS.episode * DAY_MS).toISOString();
  return {
    id: row.id,
    layer: 'episode',
    topic: typeof row.topic === 'string' && row.topic.trim() ? row.topic.trim().slice(0, 40) : '对话记录',
    topicKey: typeof row.topicKey === 'string' && row.topicKey.trim() ? row.topicKey.trim().slice(0, 64) : 'episode:general',
    summary: row.summary.trim().slice(0, LAYER_MAX_CHARS.episode),
    userQuote: typeof row.userQuote === 'string' ? row.userQuote.trim().slice(0, 280) : '',
    assistantOutcome: typeof row.assistantOutcome === 'string' ? row.assistantOutcome.trim().slice(0, 180) : '',
    sessionId: typeof row.sessionId === 'string' ? row.sessionId : '',
    sessionTitle: typeof row.sessionTitle === 'string' ? row.sessionTitle.slice(0, 80) : '',
    turn: Number.isSafeInteger(row.turn) ? row.turn : null,
    messageId: typeof row.messageId === 'string' ? row.messageId : null,
    channel: typeof row.channel === 'string' ? row.channel : 'desktop',
    eventId: typeof row.eventId === 'string' ? row.eventId : null,
    tags: Array.isArray(row.tags) ? row.tags.filter(t => typeof t === 'string').map(t => t.trim().slice(0, 24)).filter(Boolean).slice(0, 6) : [],
    occurredAt,
    createdAt,
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : createdAt,
    expiresAt,
  };
}

function sanitizeTimeline(raw) {
  if (!isObject(raw) || !Array.isArray(raw.episodes)) return emptyTimeline();
  const episodes = raw.episodes.map(sanitizeEpisode).filter(Boolean).slice(-MAX_EPISODES);
  return { version: 1, episodes };
}

export function episodeItemView(row, now = Date.now()) {
  const expired = Boolean(row.expiresAt && Date.parse(row.expiresAt) <= now);
  const rawSummary = String(row.summary ?? '')
    .replace(/^「[^」]{1,40}」(?:中提到|说过)[:：]\s*/u, '')
    .replace(/^说过[:：]\s*/u, '')
    .trim();
  const maskedSummary = maskSecretText(rawSummary || row.summary).text;
  const maskedQuote = maskSecretText(row.userQuote || '').text;
  const cleanOutcome = stripMarkdownForSummary(maskSecretText(row.assistantOutcome || '').text, 140);
  const base = {
    id: row.id,
    kind: 'episode',
    layer: 'episode',
    origin: 'timeline',
    topic: row.topic,
    topicKey: row.topicKey,
    version: 1,
    text: maskedSummary,
    userQuote: maskedQuote,
    assistantOutcome: cleanOutcome,
    truncated: false,
    pinned: false,
    tags: row.tags ?? [],
    status: expired ? 'expired' : 'active',
    expired,
    currentState: expired ? 'not_current' : 'current',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    occurredAt: row.occurredAt,
    expiresAt: row.expiresAt,
    source: {
      sessionId: row.sessionId || null,
      sessionTitle: row.sessionTitle || null,
      messageId: row.messageId || null,
      channel: row.channel || 'desktop',
      capturedAt: row.occurredAt,
    },
    lifecycle: {
      invalidAt: null,
      archivedAt: expired ? row.expiresAt : null,
      mutedAt: null,
      expiresAt: row.expiresAt,
    },
    sourceCount: row.sessionId ? 1 : 0,
    sourceConversationIds: row.sessionId ? [row.sessionId] : [],
  };
  return { ...base, ...computeRetentionMetrics(base, now) };
}

function extractTurnEpisode({ sessionId, sessionTitle = '', turn = null, boundary, channel = 'desktop' }) {
  const messages = Array.isArray(boundary?.source_messages) ? boundary.source_messages : [];
  const userMsgs = messages
    .filter(m => m?.role === 'user' && typeof m.content === 'string')
    .map(m => ({
      id: typeof m.message_id === 'string' ? m.message_id : null,
      timestamp: Number.isFinite(Number(m.timestamp)) ? Number(m.timestamp) * 1000 : null,
      raw: m.content,
      clean: stripInternalPromptPrefixes(stripReferenceFileExcerpts(m.content)).replace(/\s+/g, ' ').trim(),
    }))
    .filter(m => m.clean.length > 0);
  if (!userMsgs.length) return null;

  const combinedUser = userMsgs.map(m => m.clean).join('；').trim();
  const compact = combinedUser.replace(/[\s，。！？,.!?~～…\-—]+/g, '');
  if (compact.length < 4 || TRIVIAL_EPISODE_RE.test(combinedUser) || isEphemeralStatusChatter(combinedUser)) return null;
  if (isIsolatedUrlText(combinedUser)) return null;
  // Never store raw secret strings directly inside searchable episode quotes.
  if (containsSecretMaterial(combinedUser)) return null;

  const detectedChannel = userMsgs.some(m => m.raw.includes('【来自手机悬浮窗')) ? 'capsule_voice' : channel;
  const lastAssistant = messages.findLast(m => m?.role === 'assistant' && typeof m.content === 'string' && m.content.trim());
  const assistantOutcome = lastAssistant
    ? stripMarkdownForSummary(maskSecretText(lastAssistant.content).text, 140)
    : '';
  const occurredMs = userMsgs[0].timestamp && userMsgs[0].timestamp > 946_684_800_000
    ? userMsgs[0].timestamp
    : Date.now();
  const occurredAt = new Date(occurredMs).toISOString();
  const topicInfo = deriveTopicFromText(combinedUser, 'episode');
  const summaryBody = combinedUser.length > 130 ? `${combinedUser.slice(0, 128)}…` : combinedUser;
  const summary = summaryBody.slice(0, LAYER_MAX_CHARS.episode);
  const stableId = `ep-${createHash('sha256').update(`${sessionId}|${boundary?.event_id ?? turn ?? occurredAt}|${combinedUser.slice(0, 80)}`).digest('hex').slice(0, 20)}`;

  return sanitizeEpisode({
    id: stableId,
    topic: topicInfo.topic,
    topicKey: topicInfo.topicKey,
    summary,
    userQuote: combinedUser.slice(0, 280),
    assistantOutcome,
    sessionId,
    sessionTitle,
    turn,
    messageId: userMsgs[0].id,
    channel: detectedChannel,
    eventId: typeof boundary?.event_id === 'string' ? boundary.event_id : null,
    tags: topicInfo.tags,
    occurredAt,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    expiresAt: new Date(occurredMs + LAYER_DEFAULT_TTL_DAYS.episode * DAY_MS).toISOString(),
  });
}

const QUERY_STOPWORDS = /(?:我之前|之前|上次|以前|曾经|说过|聊过|提过|讲过|问过|讨论过|什么|哪些|哪件事|还记得|记不记得|请问|帮我|查一下|看看|一下|吗|呢|啊|吧|呀|的|了|我|你|我们)/gu;

function scoreEpisodeMatch(ep, query) {
  const raw = String(query ?? '').normalize('NFKC').toLocaleLowerCase().trim();
  if (!raw) return 1;
  const hay = `${ep.summary} ${ep.userQuote} ${ep.assistantOutcome} ${ep.topic} ${ep.sessionTitle} ${(ep.tags ?? []).join(' ')}`
    .normalize('NFKC').toLocaleLowerCase();
  let score = 0;
  if (hay.includes(raw)) score += 12;
  const ascii = raw.match(/[a-z0-9][a-z0-9._-]{1,}/g) ?? [];
  for (const tok of new Set(ascii)) if (hay.includes(tok)) score += 5;
  const stripped = raw.replace(QUERY_STOPWORDS, ' ');
  const parts = stripped.split(/[\s，。！？,.!?、；;：:（）()【】\[\]《》“”"'`~～·\-—/]+/).filter(Boolean);
  const seen = new Set();
  for (const part of parts) {
    if (part.length >= 2 && hay.includes(part)) score += 6;
    const han = part.replace(/[^\p{Script=Han}]/gu, '');
    for (let i = 0; i + 2 <= han.length; i++) {
      const bi = han.slice(i, i + 2);
      if (seen.has(bi)) continue;
      seen.add(bi);
      if (hay.includes(bi)) score += 2;
    }
  }
  return score;
}

export function createConversationTimelineStore({ root }) {
  const queues = new Map();
  const filePath = ownerId => path.join(root, 'accounts', ownerId, 'memory-home', 'conversation-timeline.json');
  const serial = (ownerId, fn) => {
    const work = (queues.get(ownerId) ?? Promise.resolve()).catch(() => {}).then(fn);
    queues.set(ownerId, work.catch(() => {}));
    return work;
  };

  async function read(ownerId) {
    const file = filePath(ownerId);
    try {
      await ensurePrivateFile(file);
      return sanitizeTimeline(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyTimeline();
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
    async recordBoundary(ownerId, { sessionId, sessionTitle = '', turn = null, boundary, channel = 'desktop' }) {
      const episode = extractTurnEpisode({ sessionId, sessionTitle, turn, boundary, channel });
      if (!episode) return null;
      return update(ownerId, data => {
        const idx = data.episodes.findIndex(item => item.id === episode.id || (episode.eventId && item.eventId === episode.eventId));
        if (idx >= 0) {
          data.episodes[idx] = { ...data.episodes[idx], ...episode, updatedAt: new Date().toISOString() };
          return data.episodes[idx];
        }
        data.episodes.push(episode);
        // Prune expired episodes older than retention window when exceeding cap
        const now = Date.now();
        if (data.episodes.length > MAX_EPISODES) {
          data.episodes = data.episodes
            .filter(item => !item.expiresAt || Date.parse(item.expiresAt) > now)
            .slice(-MAX_EPISODES);
        }
        return episode;
      });
    },
    async list(ownerId, { includeExpired = false, limit = 100 } = {}) {
      const data = await serial(ownerId, () => read(ownerId));
      const now = Date.now();
      return data.episodes
        .filter(row => {
          const q = (row.userQuote || row.summary || '')
            .replace(/^「[^」]{1,40}」(?:中提到|说过)[:：]\s*/u, '')
            .replace(/^说过[:：]\s*/u, '')
            .trim();
          return Boolean(q) && !isIsolatedUrlText(q) && !isEphemeralStatusChatter(q);
        })
        .map(row => episodeItemView(row, now))
        .filter(item => includeExpired || item.status !== 'expired')
        .sort((a, b) => String(b.occurredAt).localeCompare(String(a.occurredAt)))
        .slice(0, limit);
    },
    async search(ownerId, { query = '', from = null, to = null, limit = 8, includeExpired = false } = {}) {
      const data = await serial(ownerId, () => read(ownerId));
      const now = Date.now();
      const fromMs = from && Number.isFinite(Date.parse(from)) ? Date.parse(from) : null;
      const toMs = to && Number.isFinite(Date.parse(to)) ? Date.parse(to) : null;
      const trimmedQuery = String(query ?? '').trim();
      const isGenericHistoryAsk = !trimmedQuery || /^(?:我之前说过什么|之前说过什么|上次聊了什么|最近聊了什么|我们聊过什么|对话历史|历史记录)$/u.test(trimmedQuery);
      const candidates = data.episodes
        .filter(row => {
          const q = (row.userQuote || row.summary || '')
            .replace(/^「[^」]{1,40}」(?:中提到|说过)[:：]\s*/u, '')
            .replace(/^说过[:：]\s*/u, '')
            .trim();
          return Boolean(q) && !isIsolatedUrlText(q) && !isEphemeralStatusChatter(q);
        })
        .map(row => {
          const ts = Date.parse(row.occurredAt) || 0;
          const expired = Boolean(row.expiresAt && Date.parse(row.expiresAt) <= now);
          const score = isGenericHistoryAsk ? 1 : scoreEpisodeMatch(row, trimmedQuery);
          return { row, ts, expired, score };
        })
        .filter(item => {
          if (!includeExpired && item.expired) return false;
          if (fromMs !== null && item.ts < fromMs) return false;
          if (toMs !== null && item.ts > toMs) return false;
          return isGenericHistoryAsk || item.score > 0;
        })
        .sort((a, b) => (isGenericHistoryAsk ? 0 : b.score - a.score) || b.ts - a.ts)
        .slice(0, Math.max(1, Math.min(20, limit)));
      return candidates.map(({ row, expired, score }) => ({
        ...episodeItemView(row, now),
        matchScore: score,
        expired,
      }));
    },
    async deleteEpisode(ownerId, id) {
      return update(ownerId, data => {
        const before = data.episodes.length;
        data.episodes = data.episodes.filter(row => row.id !== id);
        return { deleted: data.episodes.length < before };
      });
    },
    async eraseBySession(ownerId, sessionId) {
      if (!sessionId) return { removed: 0 };
      return update(ownerId, data => {
        const before = data.episodes.length;
        data.episodes = data.episodes.filter(row => row.sessionId !== sessionId);
        return { removed: before - data.episodes.length };
      });
    },
    async eraseMatchingTexts(ownerId, texts = []) {
      const needles = texts.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim());
      if (!needles.length) return { removed: 0 };
      return update(ownerId, data => {
        const before = data.episodes.length;
        data.episodes = data.episodes.filter(row =>
          !needles.some(needle => row.userQuote.includes(needle) || row.summary.includes(needle)));
        return { removed: before - data.episodes.length };
      });
    },
    async pruneNoise(ownerId) {
      return update(ownerId, data => {
        const before = data.episodes.length;
        data.episodes = data.episodes.filter(row => {
          const quote = (row.userQuote || row.summary || '')
            .replace(/^「[^」]{1,40}」(?:中提到|说过)[:：]\s*/u, '')
            .replace(/^说过[:：]\s*/u, '')
            .trim();
          if (!quote || isIsolatedUrlText(quote) || isEphemeralStatusChatter(quote) || containsSecretMaterial(quote)) {
            return false;
          }
          return true;
        });
        return { removed: before - data.episodes.length };
      });
    },
    async clearOwner(ownerId) {
      await serial(ownerId, () => rm(filePath(ownerId), { force: true }).catch(() => {}));
    },
  };
}
