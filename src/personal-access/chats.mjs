import { isRemoteSession, isSharedSession } from './backend-boundary.mjs';
import { memorySettings, hasPrivateContent } from './temporary-chats.mjs';
import { modeProjection } from './work-and-chat.mjs';
import { randomUUID } from 'node:crypto';
import { bounded, digest, exactKeys, failure, validId } from './common.mjs';
import { chatForSession } from './chat-identity.mjs';
import { REQUEST_ID } from './constants.mjs';
import { readSnapshotSeq } from './session-status.mjs';

export function createChatOperations(context) {
  const pages = new Map();
  const invalidateSearch = ownerId => { for (const [cursor,page] of pages) if (page.ownerId===ownerId && page.generation) pages.delete(cursor); };
  async function search(ownerId, params) {
    if ([...params.keys()].some(key => !['scope','q','limit','cursor'].includes(key) || params.getAll(key).length !== 1)) throw failure('INVALID_REQUEST');
    const q = (params.get('q') ?? '').trim(), size = params.get('limit') ?? '50';
    if (q.length > 120 || !/^\d+$/.test(size) || Number(size) < 1 || Number(size) > 200) throw failure('INVALID_REQUEST');
    const account = context.accountState(ownerId);
    const excluded = new Set();
    for (const segment of Object.values(account.chatIdentity.segments)) { const session = account.sessions[segment.sessionId]; if (!session || session.deleting || hasPrivateContent(session)) excluded.add(segment.chatId); }
    const candidates = Object.values(account.chatIdentity.chats).filter(chat => !excluded.has(chat.chatId));
    const generation = digest(JSON.stringify([account.activity?.generation ?? 0, candidates.map(chat => [chat.chatId,chat.revision,chat.contentRevision]) ]));
    const cursor = params.get('cursor'), filter = JSON.stringify([q,size]);
    let rows, indexState = 'ready', total;
    if (cursor) {
      const saved = pages.get(cursor);
      if (!saved || saved.ownerId !== ownerId || saved.filter !== filter || saved.generation !== generation) throw failure('CURSOR_RESET_REQUIRED', 409);
      rows = saved.rows; indexState = saved.indexState; total = saved.total;
    } else {
      const snapshot = await context.sessionOperations.describe(ownerId, candidates.map(chat => account.chatIdentity.segments[chat.activeSegmentId]?.sessionId).filter(Boolean));
      const views = await Promise.all(candidates.map(chat => view(ownerId, chat.chatId, snapshot)));
      const byChat = new Map(views.map(chat => [chat.chatId,chat]));
      rows = views.filter(chat => !q || chat.title.toLowerCase().includes(q.toLowerCase())).map(chat => ({...chat, match:'title'}));
      if (q) {
        const bodies = await context.chatTimeline.searchAccount(ownerId, candidates.map(chat => chat.chatId), q); indexState = bodies.indexState;
        rows.push(...bodies.hits.map(hit => ({...byChat.get(hit.chatId),...hit,match:'content'})));
      }
      rows.sort((a,b) => Number(b.match === 'title') - Number(a.match === 'title') || Number(b.pinned) - Number(a.pinned) || String(b.at ?? b.updatedAt ?? b.createdAt ?? '').localeCompare(String(a.at ?? a.updatedAt ?? a.createdAt ?? '')) || a.chatId.localeCompare(b.chatId) || String(a.eventId??'').localeCompare(String(b.eventId??'')));
    }
    if (account.sessions !== context.accountState(ownerId).sessions && generation !== digest(JSON.stringify([context.accountState(ownerId).activity?.generation ?? 0,candidates.map(chat => {const latest=context.accountState(ownerId).chatIdentity.chats[chat.chatId];return [latest?.chatId,latest?.revision,latest?.contentRevision];})]))) throw failure('CURSOR_RESET_REQUIRED', 409);
    const candidateIds = new Set(candidates.map(chat=>chat.chatId));
    for (const segment of Object.values(context.accountState(ownerId).chatIdentity.segments)) if (candidateIds.has(segment.chatId) && hasPrivateContent(context.accountState(ownerId).sessions[segment.sessionId])) throw failure('CURSOR_RESET_REQUIRED', 409);
    total ??= rows.length;
    const items = rows.slice(0,Number(size)), remaining = rows.slice(Number(size));
    const nextCursor = remaining.length ? `chat-search-${randomUUID()}` : null;
    if (nextCursor) pages.set(nextCursor,{ownerId,filter,generation,rows:remaining,indexState,total});
    return {items,total,hasMore:remaining.length>0,nextCursor,indexState};
  }
  function requireChat(ownerId, chatId) {
    const account = context.accountState(ownerId);
    if (!account.chatIdentity) throw failure('CHAT_INITIALIZING', 503);
    const chat = account.chatIdentity.chats[chatId];
    if (!validId(chatId) || !chat) throw failure('CHAT_UNAVAILABLE', 404);
    return chat;
  }
  async function view(ownerId, chatId, snapshot) {
    const chat = requireChat(ownerId, chatId), account = context.accountState(ownerId), identity = account.chatIdentity;
    const segment = identity.segments[chat.activeSegmentId], session = account.sessions[segment?.sessionId];
    const base = { chatId, kind: chat.kind, revision: chat.revision, contentRevision: chat.contentRevision,
      approvalMode: chat.approvalMode ?? session?.approvalMode ?? account.defaultApprovalMode ?? 'auto',
      ...modeProjection(session, account, segment?.sessionId), ...(chat.wasMain || chat.kind === 'main' ? { logicalHistory: true } : {}),
      ...(chat.kind === 'main' ? { displayTitle: session?.title || '小纬' } : {}),
      ...(session?.phoneHistory ? {phoneHistory:true,readOnly:true,source:'phone'} : {}),
      activeSegmentId: segment?.segmentId ?? null, activeSessionId: segment?.sessionId ?? null,
      ...(session?.sideChat ? { originRefs: session.sideChat.contextTransfer.sourceRefs,
        contextTransfer: session.sideChat.contextTransfer } : {}),
      deepThinking: chat.deepThinking ?? session?.deepThinking ?? false,
      thinkingEffort: chat.thinkingEffort ?? session?.thinkingEffort ?? ((chat.deepThinking ?? session?.deepThinking) === true ? 'high' : 'off'),
      selectedModelProfileId: session?.pendingModelProfileId ?? session?.modelProfileId ?? account.defaultModelProfileId ?? null,
      timeZone: identity.timeZone, ...memorySettings(session),
      parent: session?.projectId ? { kind: 'project', id: session.projectId } : null };
    if (!session) return { ...base, title: 'WeftMate', pinned: true, archived: false,
      unread: chat.unread, groupId: null, projectId: null, running: false, sendAvailable: true,
      taskAvailable: false, attention: null, lastOutcome: null };
    let described, summary;
    try {
      described = (snapshot ?? await context.sessionOperations.describe(ownerId,[segment.sessionId])).get(segment.sessionId);
      // A delayed native snapshot must not reintroduce pre-erasure titles or sources.
      if (account.sessions !== context.accountState(ownerId).sessions) return view(ownerId,chatId);
      if (!described || described.unavailable) throw failure('SESSION_UNAVAILABLE', 404);
      summary = await context.sessionOperations.summary(ownerId, segment.sessionId);
    } catch {
      if (account.sessions !== context.accountState(ownerId).sessions) return view(ownerId,chatId);
      summary = session.deleting ? {} : await context.sessionOperations.summary(ownerId,segment.sessionId);
      return { ...base, title: session.title ?? '', pinned: chat.kind === 'main' || session.pinned === true,
      archived: session.archived === true, unread: session.unread === true, groupId: session.groupId ?? null,
      projectId: session.projectId ?? null, attention: null, lastOutcome: null, ...summary, running: false, sendAvailable: false, taskAvailable: false, unavailable: true }; }
    const project = account.projects?.[session.projectId];
    const canSend = !session.deleting && !session.archived && context.messageModelUsable(ownerId, session) &&
      (session.origin === 'personal-remote' && isRemoteSession(described) &&
        (!session.projectId || project?.revoked === false && project.revision === session.projectRevision &&
          described.modelProfileId === session.modelProfileId) &&
        (!session.workspaceKind || context.browserReader?.status()?.available === true && described.modelProfileId === session.modelProfileId) ||
       session.origin === 'shared-chat' && isSharedSession(described));
    return { ...base, ...summary, unread: chat.kind === 'main' ? chat.unread === true || summary.unread : summary.unread,
      title: chat.kind === 'main' ? 'WeftMate' : summary.title ?? bounded(described.title, 256) ?? '',
      pinned: chat.kind === 'main' || summary.pinned, archived: session.archived === true,
      projectId: session.projectId ?? null, ...(project ? { projectName: project.name, projectRevoked: project.revoked } : {}),
      ...(session.projectNotice ? { projectNotice: session.projectNotice } : {}),
      ...(session.conversationId ? { conversationId: session.conversationId } : {}),
      ...(session.workspaceKind ? { workspaceKind: session.workspaceKind } : {}),
      modelProfileId: session.modelProfileId ?? described.modelProfileId ?? null,
      running: described.running === true, sendAvailable: Boolean(canSend), taskAvailable: session.origin === 'personal-remote',
      ...(described.contextUsage ? { contextUsage: described.contextUsage } : {}),
      ...(described.running && described.processing ? { processing: described.processing } : {}) };
  }
  return {
    requireChat, view, invalidateSearch,
    async metadata(ownerId, chatId, body) {
      exactKeys(body, ['requestId', 'expectedRevision', 'unread', 'title', 'pinned', 'groupId', 'projectId', 'memoryMode', 'recallEnabled', 'autoDeleteDays'], ['requestId', 'expectedRevision']);
      if (typeof body.requestId !== 'string' || !REQUEST_ID.test(body.requestId) || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) throw failure('INVALID_REQUEST');
      const fingerprint = digest(JSON.stringify({ chatId, ...Object.fromEntries(Object.entries(body).sort(([a], [b]) => a.localeCompare(b))) }));
      return context.serial(async () => {
        const account = context.accountState(ownerId), prior = account.chatOperations?.[body.requestId];
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw failure('REQUEST_CONFLICT', 409);
          return structuredClone(prior.response);
        }
        if (context.requestIdUsed(account, body.requestId)) throw failure('REQUEST_CONFLICT', 409);
        const chat = requireChat(ownerId, chatId);
        if (chat.kind !== 'main') throw failure('NOT_FOUND', 404); // Side writes retain the original session routes in 2.1.
        if (Object.keys(body).some(key => !['requestId', 'expectedRevision', 'unread'].includes(key))) throw failure('MAIN_CHAT_PROTECTED', 409);
        if (typeof body.unread !== 'boolean') throw failure('INVALID_REQUEST');
        if (body.expectedRevision !== chat.revision) throw failure('REVISION_CHANGED', 409);
        const projected = await view(ownerId, chatId);
        const active = account.chatIdentity.segments[chat.activeSegmentId];
        const knownReadSeq = active ? context.sessionOperations.readSeq(ownerId,active.sessionId) : -1;
        const readPage = !body.unread && active ? await context.callBackend(() => context.backend.readEvents({ ownerId, sessionId: active.sessionId, limit: 200 })) : null;
        const response = { chat: { ...projected, unread: body.unread, revision: chat.revision + 1 } };
        await context.mutate(ownerId, next => {
          const current = next.chatIdentity.chats[chatId]; current.unread = body.unread; current.revision++;
          if (readPage) {
            const session = next.sessions[active.sessionId]; session.unread = false;
            session.readMessageSeq = Math.max(session.readMessageSeq ?? -1,readSnapshotSeq(readPage,knownReadSeq));
            current.sessionRevision = digest(JSON.stringify(session));
          }
          next.chatOperations ??= {};
          next.chatOperations[body.requestId] = { fingerprint, response };
        });
        return response;
      });
    },
    async main(ownerId) { return { chat: await view(ownerId, context.accountState(ownerId).chatIdentity?.mainChatId) }; },
    resolveSession(ownerId, sessionId) {
      const account = context.accountState(ownerId), chat = chatForSession(account, sessionId);
      if (!chat) throw failure('SESSION_UNAVAILABLE', 404);
      return { chatId: chat.chatId, segmentId: account.chatIdentity.sessionSegments[sessionId],
        kind: chat.kind, archived: account.sessions[sessionId].archived === true };
    },
    async list(ownerId, params) {
      if (params.get('scope') === 'search') return search(ownerId, params);
      const allowed = ['kind', 'parentKind', 'parentId', 'archived', 'q', 'cursor', 'limit'];
      if ([...params.keys()].some(key => !allowed.includes(key) || params.getAll(key).length !== 1)) throw failure('INVALID_REQUEST');
      const limit = params.get('limit') ?? '50', kind = params.get('kind') ?? 'side', archived = params.get('archived') ?? 'false';
      const parentKind = params.get('parentKind'), parentId = params.get('parentId'), q = params.get('q') ?? '';
      if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 200 || kind !== 'side' ||
          !['true', 'false', 'all'].includes(archived) || parentKind && !['main', 'project'].includes(parentKind) ||
          parentId && !validId(parentId) || q.length > 256) throw failure('INVALID_REQUEST');
      const filter = JSON.stringify({ kind, archived, parentKind, parentId, q, limit }), account = context.accountState(ownerId);
      const cursor = params.get('cursor');
      let ids;
      if (cursor) {
        const page = pages.get(cursor);
        if (!page || page.ownerId !== ownerId || page.filter !== filter) throw failure('CURSOR_RESET_REQUIRED', 409);
        ids = page.ids;
      } else {
        const candidates = Object.values(account.chatIdentity.chats).filter(chat => chat.kind === 'side');
        const rows = [];
        const activityBySession = new Map();
        for (const command of Object.values(account.commands)) if (command.sessionId && command.updatedAt > (activityBySession.get(command.sessionId) ?? '')) activityBySession.set(command.sessionId,command.updatedAt);
        const searchSnapshot = q ? await context.sessionOperations.describe(ownerId,candidates.map(chat => account.chatIdentity.segments[chat.activeSegmentId].sessionId)) : null;
        for (const chat of candidates) {
          const segment = account.chatIdentity.segments[chat.activeSegmentId], session = account.sessions[segment.sessionId];
          if (archived !== 'all' && (session.archived === true) !== (archived === 'true') ||
              parentKind && parentKind !== (session.projectId ? 'project' : null) ||
              parentId && parentId !== session.projectId) continue;
          // Titles remain native; only title search needs description of every candidate.
          const title = q ? session.title ?? searchSnapshot.get(segment.sessionId)?.title ?? '' : '';
          if (q && !title.toLocaleLowerCase().includes(q.toLocaleLowerCase())) continue;
          const activity = [activityBySession.get(segment.sessionId),context.sessionOperations.activityTime(ownerId,segment.sessionId),chat.createdAt].filter(Boolean).sort().at(-1);
          rows.push({ id: chat.chatId, pinned: session.pinned === true, activity });
        }
        rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.activity.localeCompare(a.activity) || a.id.localeCompare(b.id));
        ids = rows.map(row => row.id);
      }
      const selected = ids.slice(0, Number(limit)), remaining = ids.slice(Number(limit));
      const items = [];
      const snapshot = await context.sessionOperations.describe(ownerId, selected.map(id => account.chatIdentity.segments[account.chatIdentity.chats[id]?.activeSegmentId]?.sessionId).filter(Boolean));
      for (const chatId of selected) if (context.accountState(ownerId).chatIdentity.chats[chatId]) items.push(await view(ownerId, chatId,snapshot));
      const nextCursor = remaining.length ? `chat-page-${digest(JSON.stringify({ownerId,filter,ids:remaining}))}` : null;
      if (nextCursor) pages.set(nextCursor, { ownerId, filter, ids: remaining });
      return { items, nextCursor, hasMore: remaining.length > 0,
        statusSummary: await context.sessionOperations.statusSummary(ownerId,snapshot),
        groups: Object.values(account.sessionGroups ?? {}), indexState: 'ready' };
    },
  };
}
