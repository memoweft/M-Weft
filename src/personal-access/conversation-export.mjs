import { failure } from './common.mjs';

const MAX_COLLECT_EVENTS = 4_000;
const PAGE_LIMIT = 200;

function formatLocalTime(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export async function collectSessionEvents(context, ownerId, sessionId, { maxEvents = MAX_COLLECT_EVENTS } = {}) {
  const all = [];
  let afterSeq = -1;
  const seen = new Set();
  for (let guard = 0; guard < 40 && all.length < maxEvents; guard++) {
    const page = await context.callBackend(() =>
      context.backend.readEvents({ sessionId, afterSeq, limit: PAGE_LIMIT, ownerId }),
    );
    const batch = Array.isArray(page?.events) ? page.events : [];
    for (const event of batch) {
      if (!event || !Number.isSafeInteger(event.seq) || seen.has(event.seq)) continue;
      seen.add(event.seq);
      all.push(event);
      if (all.length >= maxEvents) break;
    }
    const nextSeq = Number.isSafeInteger(page?.nextSeq) ? page.nextSeq : afterSeq;
    if (!page?.hasMore || nextSeq <= afterSeq || batch.length === 0) break;
    afterSeq = nextSeq;
  }
  all.sort((a, b) => a.seq - b.seq);
  return all;
}

export function resolveOwnedSession(account, rawId) {
  if (!account?.sessions || typeof rawId !== 'string') return null;
  const trimmed = rawId.trim();
  if (!trimmed) return null;
  if (Object.hasOwn(account.sessions, trimmed) && !account.sessions[trimmed]?.deleting) {
    return trimmed;
  }
  const normalized = trimmed.startsWith('session-') ? trimmed : `session-${trimmed}`;
  if (Object.hasOwn(account.sessions, normalized) && !account.sessions[normalized]?.deleting) {
    return normalized;
  }
  const lower = trimmed.toLowerCase();
  const matches = Object.keys(account.sessions).filter((sid) => {
    if (account.sessions[sid]?.deleting) return false;
    const sLow = sid.toLowerCase();
    return sLow.startsWith(lower) || sLow.startsWith(`session-${lower}`);
  });
  if (matches.length === 1) return matches[0];
  return null;
}

export function listOwnedConversations(account, { query = '', limit = 20 } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const cap = Math.max(1, Math.min(50, Number.isSafeInteger(limit) ? limit : 20));
  const projects = account?.projects || {};
  const rows = [];
  for (const [sessionId, meta] of Object.entries(account?.sessions || {})) {
    if (!meta || meta.deleting) continue;
    const title = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : '未命名对话';
    const projectName = meta.projectId && projects[meta.projectId]?.name ? projects[meta.projectId].name : '';
    const updatedAt = meta.updatedAt || meta.attachedAt || '';
    if (q) {
      const hay = `${sessionId}\n${title}\n${projectName}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    rows.push({
      sessionId,
      title,
      ...(projectName ? { projectName } : {}),
      archived: meta.archived === true,
      pinned: meta.pinned === true,
      updatedAt,
    });
  }
  rows.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
  return rows.slice(0, cap);
}

function extractMessagesFromEvents(events, { includeSteps = true, includeThinking = false } = {}) {
  const entries = [];
  let pendingSteps = [];
  let pendingThinking = [];

  const flushPendingIntoAssistant = (msg) => {
    if (pendingSteps.length) {
      msg.steps = [...pendingSteps];
      pendingSteps = [];
    }
    if (pendingThinking.length) {
      msg.thinking = [...pendingThinking];
      pendingThinking = [];
    }
  };

  for (const event of events) {
    if (!event || typeof event.type !== 'string') continue;
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    if (event.type === 'user.message') {
      pendingSteps = [];
      pendingThinking = [];
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      const attachments = Array.isArray(data.originalAttachments)
        ? data.originalAttachments.map((a) => a?.name).filter((n) => typeof n === 'string' && n.trim())
        : Array.isArray(data.attachments)
          ? data.attachments.map((a) => a?.name).filter((n) => typeof n === 'string' && n.trim())
          : [];
      if (!text && !attachments.length) continue;
      entries.push({
        role: 'user',
        seq: event.seq,
        at: event.at || '',
        text,
        attachments,
      });
    } else if (event.type === 'step.completed' && includeSteps) {
      const summary = typeof data.summary === 'string' && data.summary.trim()
        ? data.summary.trim()
        : typeof data.toolName === 'string' && data.toolName.trim()
          ? data.toolName.trim()
          : '';
      if (summary) {
        const stateTag = data.state === 'failed' ? '（失败）' : '';
        pendingSteps.push(`${summary}${stateTag}`);
      }
    } else if (event.type === 'assistant.message') {
      if (data.live === true) continue;
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      const thinking = includeThinking && typeof data.modelThinking === 'string' ? data.modelThinking.trim() : '';
      if (thinking) pendingThinking.push(thinking);
      if (!text && !pendingSteps.length && !pendingThinking.length) continue;
      const entry = {
        role: 'assistant',
        seq: event.seq,
        at: event.at || '',
        text,
        steps: [],
        thinking: [],
      };
      flushPendingIntoAssistant(entry);
      entries.push(entry);
    } else if (event.type === 'turn.ended') {
      if (pendingSteps.length || pendingThinking.length) {
        const reasonLabel = data.reason === 'aborted'
          ? '（本轮已中断）'
          : data.reason === 'error'
            ? `（本轮执行出错${data.errorDetail ? `：${data.errorDetail}` : ''}）`
            : '';
        const entry = {
          role: 'assistant',
          seq: event.seq,
          at: event.at || '',
          text: reasonLabel,
          steps: [],
          thinking: [],
        };
        flushPendingIntoAssistant(entry);
        entries.push(entry);
      }
    }
  }
  return entries;
}

function renderEntryMarkdown(entry) {
  const roleLabel = entry.role === 'user' ? '用户' : 'M-Weft';
  const timeLabel = formatLocalTime(entry.at);
  const heading = timeLabel ? `## ${roleLabel} · ${timeLabel}` : `## ${roleLabel}`;
  const blocks = [heading];
  if (entry.attachments?.length) {
    blocks.push(`> 附件：${entry.attachments.map((n) => `\`${n}\``).join('、')}`);
  }
  if (entry.steps?.length) {
    const compact = entry.steps.length > 20
      ? [...entry.steps.slice(0, 20), `…其余 ${entry.steps.length - 20} 步`]
      : entry.steps;
    blocks.push(`> 执行步骤：${compact.join(' → ')}`);
  }
  if (entry.thinking?.length) {
    const joined = entry.thinking.join('\n\n').slice(0, 1200);
    blocks.push(`> 思考摘要：${joined.replace(/\r?\n/g, '\n> ')}`);
  }
  if (entry.text) {
    blocks.push(entry.text);
  }
  return blocks.join('\n\n');
}

export function formatConversationMarkdown({
  sessionId,
  title = '',
  projectName = '',
  events = [],
  includeSteps = true,
  includeThinking = false,
  offset = 0,
  limit = null,
  tail = false,
  maxChars = null,
} = {}) {
  const entries = extractMessagesFromEvents(events, { includeSteps, includeThinking });
  const totalMessages = entries.length;
  const safeLimit = limit && Number.isSafeInteger(limit) && limit > 0 ? limit : totalMessages || 1;
  let start = 0;
  let end = totalMessages;
  if (limit && Number.isSafeInteger(limit) && limit > 0 && totalMessages > 0) {
    if (tail && (!offset || offset <= 0)) {
      start = Math.max(0, totalMessages - safeLimit);
      end = totalMessages;
    } else {
      start = Math.max(0, Math.min(totalMessages, Number.isSafeInteger(offset) ? offset : 0));
      end = Math.min(totalMessages, start + safeLimit);
    }
  }

  const sliced = entries.slice(start, end);
  const headingTitle = typeof title === 'string' && title.trim() ? title.trim() : 'M-Weft 对话记录';
  const metaLines = [
    `# ${headingTitle}`,
    '',
    `- **对话 ID**：\`${sessionId}\``,
    ...(projectName ? [`- **所属项目**：${projectName}`] : []),
    `- **导出时间**：${formatLocalTime(new Date().toISOString())}`,
    `- **消息数量**：共 ${totalMessages} 条${sliced.length < totalMessages ? `（当前展示第 ${start + 1}–${end} 条）` : ''}`,
    '',
    '---',
  ];
  const header = metaLines.join('\n');

  const renderedBlocks = [];
  let usedChars = header.length;
  let truncated = false;
  let returnedCount = 0;
  const charBudget = maxChars && Number.isSafeInteger(maxChars) && maxChars > 500 ? maxChars : null;

  if (tail && charBudget) {
    // When reading from tail under a char budget, keep the newest messages that fit.
    const picked = [];
    for (let i = sliced.length - 1; i >= 0; i--) {
      const block = renderEntryMarkdown(sliced[i]);
      const addLen = block.length + 2;
      if (picked.length > 0 && usedChars + addLen > charBudget) {
        truncated = true;
        break;
      }
      picked.push(block.length > charBudget - header.length && picked.length === 0
        ? block.slice(0, Math.max(400, charBudget - header.length - 32)) + '\n\n…（单条消息过长已截断）'
        : block);
      usedChars += addLen;
    }
    picked.reverse();
    renderedBlocks.push(...picked);
    returnedCount = picked.length;
    start = end - returnedCount;
  } else {
    for (const entry of sliced) {
      const block = renderEntryMarkdown(entry);
      const addLen = block.length + 2;
      if (charBudget && renderedBlocks.length > 0 && usedChars + addLen > charBudget) {
        truncated = true;
        break;
      }
      if (charBudget && block.length + header.length > charBudget && renderedBlocks.length === 0) {
        renderedBlocks.push(block.slice(0, Math.max(400, charBudget - header.length - 32)) + '\n\n…（单条消息过长已截断）');
        truncated = true;
        returnedCount = 1;
        break;
      }
      renderedBlocks.push(block);
      usedChars += addLen;
      returnedCount++;
    }
    end = start + returnedCount;
  }

  const body = renderedBlocks.length
    ? `${header}\n\n${renderedBlocks.join('\n\n---\n\n')}\n`
    : `${header}\n\n（当前对话暂无可导出的文本消息）\n`;

  return {
    sessionId,
    title: headingTitle,
    ...(projectName ? { projectName } : {}),
    totalMessages,
    eventCount: events.length,
    returnedStart: start,
    returnedEnd: end,
    truncated: truncated || start > 0 || end < totalMessages,
    hasEarlier: start > 0,
    hasMore: end < totalMessages,
    markdown: body,
  };
}

export async function exportOwnedConversation(context, ownerId, rawSessionId, options = {}) {
  const account = context.accountState(ownerId);
  const resolvedId = resolveOwnedSession(account, rawSessionId);
  if (!resolvedId) throw failure('SESSION_UNAVAILABLE', 404);
  const meta = account.sessions[resolvedId];
  const projectName = meta?.projectId && account.projects?.[meta.projectId]?.name
    ? account.projects[meta.projectId].name
    : '';
  let title = typeof meta?.title === 'string' && meta.title.trim() ? meta.title.trim() : '';
  if (!title && typeof context.backend.describeSession === 'function') {
    try {
      const described = await context.callBackend(() => context.backend.describeSession(resolvedId, ownerId));
      if (typeof described?.title === 'string' && described.title.trim()) title = described.title.trim();
    } catch { /* fallback to default title */ }
  }
  const events = await collectSessionEvents(context, ownerId, resolvedId);
  return formatConversationMarkdown({
    sessionId: resolvedId,
    title,
    projectName,
    events,
    ...options,
  });
}
