/* Main chat integration. Execution, approvals and receipts remain native session facts. */
globalThis.WeftUiCore.factories.mainChat = (core, effects, environment) => {
    // IA-4 opts in after supplying logical-chat presentation effects.
    if (environment.mobileState && environment.logicalChats !== true) return {};
    const legacy = Object.fromEntries(['refreshSessions', 'refreshHistory', 'loadOlderHistory', 'startNewConversation',
        'composerState', 'loadConversationResources', 'clearSession'].map(key => [key, core[key]]));
    const historyWindow = globalThis.WeftUiCore.ChatWindow.create();
    const drafts = new Map();
    let sideWaitScope,sideWaitCursor,sideWaitRevision=0,sideWaitRead;
    let selectionGeneration = 0, reconciledIdleScope = null;
    core.state.chatWindow = historyWindow.state;
    const supports = name => core.state.personalCapabilities?.[name] === 1;
    const inHome = () => !!core.state.mainChat && core.state.selectedChatId === core.state.mainChat.chatId && core.state.activeChatSource === 'desktop';
    const timelineChat = () => core.state.workTimeline || core.state.mainChat;

    const inLogicalTimeline = () => inHome() || !!core.state.workTimeline && core.state.selectedChatId === core.state.workTimeline.chatId && core.state.activeChatSource === 'desktop';
    const scope = () => `${core.state.identityGeneration}:${core.state.ownerId}:${core.state.historyGeneration}:${core.state.selectedChatId}`;
    const notify = () => { effects.renderMainChat?.(); effects.renderOlderControl(); core.refreshHeld?.(); effects.updateAvailability(); };
    function rememberConversationDraft() {
        if (!core.state.sessionSelecting && !core.state.sideCreating)
            drafts.set(core.state.selectedChatId || core.state.selectedSessionId, effects.readMessageDraft());
    }
    function clearLogical(purge = false) {
        core.historyWaitAbort?.abort();
        sideWaitScope=null;sideWaitCursor=null;sideWaitRevision=0;reconciledIdleScope=null;
        if (purge) {
            core.resetMessageProcesses?.();core.state.tasks=[];
            effects.removeResourcePreview();effects.closePhoneImagePreview();
        }
        historyWindow.reset(); core.state.historyGeneration++; core.resourceCache = null;
        core.resetConversationApprovals(); core.resetConversationQuestions();
        core.conversationTasks.generation++;core.conversationTasks.entries.clear();core.conversationTasks.inFlight=null;
        effects.clearHistoryView(); effects.resetMainChatView?.();
        effects.renderConversationApprovals();effects.renderConversationQuestions();
    }
    async function logicalRead(read) {
        const token = scope(), generation = historyWindow.state.generation;
        try {
            const result = await read();
            if (token !== scope() || generation !== historyWindow.state.generation) return null;
            if (historyWindow.state.contentRevision !== null && result.contentRevision !== undefined && result.contentRevision !== historyWindow.state.contentRevision) {
                clearLogical(true); notify(); await readPage({}, 'tail'); return null;
            }
            return result;
        } catch (error) {
            if (token !== scope() || generation !== historyWindow.state.generation) return null;
            if (error.code === 'CURSOR_RESET_REQUIRED') { clearLogical(true); notify(); await readPage({}, 'tail'); return null; }
            throw error;
        }
    }
    function installMain(chat) {
        core.state.mainChat = chat;
        core.state.sessions = core.state.sessions.filter(row => row.kind !== 'main');
        if (chat.activeSessionId) core.state.sessions.push({ ...chat, kind: 'main', sessionId: chat.activeSessionId,
            title: core.supportsWorkModes?.() ? chat.displayTitle || '小纬' : 'M-Weft', pinned: !core.supportsWorkModes?.(), taskAvailable: true });
        if (inHome()) core.state.selectedSessionId = chat.activeSessionId;
    }
    let readingLatest = false;
    async function markLatestChatRead() {
        if (!inHome() || !supports('sessionStatus') || historyWindow.state.hasNewer || !core.state.mainChat.unread || readingLatest) return;
        const token = scope(), chat = core.state.mainChat; readingLatest = true;
        try {
            const result = await core.accessApi(`/chats/${encodeURIComponent(chat.chatId)}/metadata`, {method:'PATCH',protectedWrite:true,
                body:{requestId:environment.crypto.randomUUID(),expectedRevision:chat.revision,unread:false}});
            if (scope() !== token) return;
            installMain(result.chat); await refreshSessions();
        } catch { /* A stale revision/connection preserves unread until the next latest-position read. */ }
        finally { readingLatest = false; }
    }
    async function refreshSessions() {
        if (!supports('chats')) return legacy.refreshSessions(true);
        const identity = core.state.identityGeneration;
        if (!environment.mobileState && !core.state.selectedChatId && !core.state.selectedSessionId && !core.state.newConversation)
            await core.startSidebarConversation({ restore: true });
        const listGeneration = core.state.sessionListGeneration || 0;
        const params = new URLSearchParams({archived:'all',limit:100,...(core.state.sessionListQuery ? {q:core.state.sessionListQuery} : {})});
        const sessionParams = new URLSearchParams(params), chatParams = new URLSearchParams(params);
        if (core.state.sessionListCursor) sessionParams.set('cursor',core.state.sessionListCursor);
        if (core.state.chatListCursor) chatParams.set('cursor',core.state.chatListCursor);
        let sessions, chats;
        try { [sessions, chats] = await Promise.all([core.accessApi('/sessions?'+sessionParams), core.accessApi('/chats?'+chatParams)]); }
        catch(error) {
            if (identity === core.state.identityGeneration && listGeneration === (core.state.sessionListGeneration || 0) && error.code === 'CURSOR_RESET_REQUIRED') {
                core.state.sessionListCursor=null;core.state.chatListCursor=null;return refreshSessions();
            }
            throw error;
        }
        if (listGeneration !== (core.state.sessionListGeneration || 0)) return;
        if (identity !== core.state.identityGeneration) return;
        core.acceptAccountChanges?.(sessions.accountChanges);
        core.state.chats = chats.items || [];
        if (core.state.workTimeline || core.state.chats.some(row => row.chatId === core.state.selectedChatId && row.logicalHistory))
            core.state.workTimeline = core.state.chats.find(row => row.chatId === core.state.selectedChatId && row.logicalHistory) || null;
        core.state.sessionListNextCursor = sessions.nextCursor;
        core.state.chatListNextCursor = chats.nextCursor;
        // Keep the native snapshot clock when projecting logical chats. The
        // composer compares newer native turn events against this clock so a
        // sidebar poll is not a prerequisite for showing the stop button.
        core.state.sessionSnapshotAt = sessions.snapshotAt ?? null;
        core.state.sessionStatusSummary = sessions.statusSummary ?? chats.statusSummary ?? null;
        const bySession = new Map(core.state.chats.map(chat => [chat.activeSessionId, chat]));
        const selected = core.state.sessions.find(row => row.sessionId === core.state.selectedSessionId);
        core.state.sessions = (sessions.sessions || []).map(row => ({ ...row, ...bySession.get(row.sessionId) }));
        if (selected && !core.state.sessions.some(row => row.sessionId === selected.sessionId)) core.state.sessions.push(selected);
        core.state.sessionGroups = sessions.groups || [];
        if (core.state.activeChatSource === 'desktop' && !core.state.newConversation && !core.state.approvalModeLoading && !core.state.approvalModeSaving) {
            const activeSession = core.state.sessions.find(row => row.sessionId === core.state.selectedSessionId);
            const activeChat = core.state.chats.find(row => row.chatId === core.state.selectedChatId);
            const serverMode = activeSession?.approvalMode ?? activeChat?.approvalMode;
            if (serverMode && core.approvalModes?.some(row => row[0] === serverMode) && core.currentApprovalMode !== serverMode) {
                core.currentApprovalMode = serverMode;
                effects.renderApprovalMode?.();
            }
        }
        await core.refreshSessionProjects(); effects.renderSessions();
        // A sidebar refresh updates the current row without restarting the phone's selected conversation.
        if (environment.mobileState) effects.renderSharedConversation();
        else effects.paintSelectedSession(core.state.selectedSessionId);
        notify();
        if (core.state.activeChatSource === 'desktop' && !core.state.newConversation && core.state.selectedSessionId && !core.state.submitting) {
            const activeSid = core.state.selectedSessionId;
            const serverRow = core.state.sessions.find(row => row.sessionId === activeSid);
            const hasSending = core.optimisticMessages?.().some(row => (!row.sessionId || row.sessionId === activeSid) && ['sending', 'confirming'].includes(row.status));
            const isActiveLive = event => event?.data?.live === true && (event.data.streaming === true || event.data.thinkingActive === true);
            const localLiveCount = [...core.state.historyEvents.values()].filter(isActiveLive).length;
            const logicalLiveCount = inLogicalTimeline() ? (historyWindow.state.liveEvents || []).filter(isActiveLive).length : 0;
            const localStuckRunning = inLogicalTimeline()
                ? (logicalLiveCount > 0 || core.mainReplyActive?.() === true)
                : (core.state.turnStatus === 'running' || localLiveCount > 0);
            if (serverRow && serverRow.running === false && !hasSending && localStuckRunning) {
                const idleKey = `${activeSid}:${core.state.historyGeneration}:${core.state.afterSeq}:${localLiveCount}:${historyWindow.state.events.size}:${logicalLiveCount}`;
                if (reconciledIdleScope !== idleKey) {
                    reconciledIdleScope = idleKey;
                    void refreshHistory(false, false).catch(() => {});
                }
            } else {
                reconciledIdleScope = null;
            }
        }
    }
    async function pageSessions(older = true) {
        core.state.sessionListGeneration = (core.state.sessionListGeneration || 0) + 1;
        core.state.sessionListCursor = older ? core.state.sessionListNextCursor : null;
        core.state.chatListCursor = older ? core.state.chatListNextCursor : null;
        await refreshSessions();
    }
    async function searchSessions(query) {
        core.state.sessionListQuery = query.trim();
        await pageSessions(false);
    }
    function cancelSessionSelection() { selectionGeneration++;core.state.sessionSelecting=false;core.state.sideCreating=null;core.refreshHeld?.(); effects.updateAvailability(); }
    async function selectMainChat(anchor, { restore = false } = {}) {
        if (!supports('chats') || !core.state.mainChat) return;
        if (!anchor && core.state.activeChatSource === 'desktop' && core.state.selectedChatId === core.state.mainChat.chatId && !core.state.newConversation) {
            effects.showConversation({ restore }); if (!restore) effects.closeRail(); return;
        }
        core.state.workTimeline = null;
        rememberConversationDraft();
        selectionGeneration++; core.state.sessionSelecting = false;core.state.sideCreating=null;
        core.cancelAttachmentUpload(); core.state.activeChatSource = 'desktop'; core.state.selectedPhoneConversationId = null;
        core.state.selectedChatId = core.state.mainChat.chatId; core.state.selectedSessionId = core.state.mainChat.activeSessionId;
        if (core.state.mainChat.selectedModelProfileId || core.state.mainChat.modelProfileId) { core.state.modelProfileId = core.state.mainChat.selectedModelProfileId || core.state.mainChat.modelProfileId; effects.paintModels(); }
        core.state.newConversation = false; core.state.newConversationTemporary = false; core.state.historyGeneration++; core.state.historyEvents.clear(); core.state.seenSeq.clear();
        core.resetConversationApprovals(); core.resetConversationQuestions(); core.state.turnStatus = null;
        clearLogical(); effects.restoreMainChatDraft?.(drafts.get(core.state.selectedChatId) || '');
        effects.paintSelectedSession(core.state.selectedSessionId); effects.renderSessions(); effects.showConversation({ restore }); if (!restore) effects.closeRail();
        notify();
        if (supports('chatTimeline')) await readPage(anchor ? { around: anchor } : {}, 'tail');
        else effects.historyNotice('这台电脑尚不支持主对话历史，请更新电脑程序。');
        if (anchor) {
            const event = historyWindow.state.events.get(anchor);
            if (event) { historyWindow.state.expanded.add(globalThis.WeftUiCore.ChatWindow.day(event.at,historyWindow.state.timeZone)); notify(); }
            effects.focusMainEvent?.(anchor);
        } else { effects.scrollToLatest(); void markLatestChatRead(); }
        await core.refreshConversationTasks();
        void core.refreshApprovalMode(core.state.selectedSessionId);
    }
    async function selectSession(id, {empty = false, creating = false, restore = false} = {}) {
        if (!creating && core.state.activeChatSource === 'desktop' && core.state.selectedSessionId === id && !core.state.newConversation) {
            effects.showConversation({ restore }); if (!restore) effects.closeRail(); return;
        }
        if (core.state.mainChat?.activeSessionId === id) return selectMainChat(undefined, { restore });
        rememberConversationDraft();
        const logical = core.state.chats?.find(row => row.activeSessionId === id && row.logicalHistory);
        if (logical) {
            const generation = ++selectionGeneration, identity = core.state.identityGeneration;
            core.state.sessionSelecting = false; core.state.sideCreating = null;
            core.cancelAttachmentUpload(); core.state.workTimeline = logical; core.state.activeChatSource = 'desktop';
            core.state.selectedPhoneConversationId = null; core.state.selectedSessionId = id; core.state.selectedChatId = logical.chatId;
            core.state.modelProfileId = logical.modelProfileId || logical.selectedModelProfileId || core.state.modelProfileId;
            core.state.newConversation = false; core.state.historyEvents.clear(); core.state.seenSeq.clear(); clearLogical();
            effects.paintSelectedSession(id); effects.renderSessions(); effects.showConversation({ restore }); if (!restore) effects.closeRail();
            await readPage({}, 'tail');
            if (generation !== selectionGeneration || identity !== core.state.identityGeneration) return;
            effects.restoreMainChatDraft?.(drafts.get(logical.chatId) || '');
            effects.scrollToLatest(); await core.refreshConversationTasks();
            void core.refreshApprovalMode?.(id); return;
        }
        core.state.workTimeline = null;
        if(!creating)core.state.sideCreating=null;
        const generation = ++selectionGeneration, identity = core.state.identityGeneration;
        core.state.selectingDraft = {sessionId:core.state.selectedSessionId,draftId:core.state.newConversationId};
        core.state.sessionSelecting = true; core.cancelAttachmentUpload(); notify();
        core.state.selectedChatId = null; clearLogical();
        try {
            if (supports('chats') && !core.state.chats?.some(row => row.activeSessionId === id)) {
                const resolved = await core.accessApi(`/sessions/${encodeURIComponent(id)}/chat`);
                const chat = (await core.readChat(resolved.chatId)).chat;
                if (generation !== selectionGeneration || identity !== core.state.identityGeneration) return;
                (core.state.chats ||= []).push(chat);
            }
            if (environment.mobileState) await effects.selectNativeSideSession(id, empty, () => generation === selectionGeneration && identity === core.state.identityGeneration);
            else await core.selectNativeSession(id, !empty, { restore });
            if (generation !== selectionGeneration || identity !== core.state.identityGeneration) return;
            const chat = core.state.chats?.find(row => row.activeSessionId === id);
            core.state.selectedChatId = chat?.chatId || null;
            const sessionModel = chat?.selectedModelProfileId || chat?.modelProfileId;
            if (sessionModel && core.state.models.some(model => model.id === sessionModel) && core.state.modelProfileId !== sessionModel) {
                core.state.modelProfileId = sessionModel;
                effects.paintModels?.();
            }
            if (!creating) effects.restoreMainChatDraft?.(drafts.get(chat?.chatId || id) || '');
            effects.renderChatOrigin?.(chat);
        } finally {
            if (generation === selectionGeneration && identity === core.state.identityGeneration) { core.state.sessionSelecting = false; core.state.selectingDraft=null; notify(); }
        }
    }
    async function readPage(params, direction) {
        const token = scope(), generation = historyWindow.state.generation;
        const isInitialLogical = historyWindow.state.contentRevision === null && !historyWindow.state.events.size;
        core.state.logicalHistoryLoading = isInitialLogical;
        notify();
        try {
            const page = await core.readChatEvents(core.state.selectedChatId, { limit: 200, ...params });
            if (token !== scope() || generation !== historyWindow.state.generation) return {kind:'cancelled'};
            if (historyWindow.state.contentRevision !== null && historyWindow.state.contentRevision !== page.contentRevision)
                return failedRead({code:'CURSOR_RESET_REQUIRED',status:409}, token);
            if (page.items?.some(event => event.data?.truncated))
                page.items = await core.completeHistoryEvents(page.items, historyWindow.state.events);
            if (token !== scope() || generation !== historyWindow.state.generation) return {kind:'cancelled'};
            core.acceptAccountChanges?.(page.accountChanges);
            historyWindow.merge(page, direction); core.observeOptimistic(page.items || []); notify();
            void Promise.all([core.refreshConversationApprovals(),core.refreshConversationQuestions()]).catch(()=>{});
            void refreshChatDates().catch(() => {});
            if (page.deletedAnchor) effects.historyNotice('原消息已删除，已显示邻近内容。');
            return core.historyReadResult('changed');
        } catch (error) {
            if (token !== scope() || generation !== historyWindow.state.generation) return {kind:'cancelled'};
            effects.historyNotice('历史暂时无法读取，请重试。', 'read-failure');
            return failedRead(error, token);
        } finally {
            if (token === scope() && generation === historyWindow.state.generation) { core.state.logicalHistoryLoading = false; notify(); }
        }
    }
    async function refreshChatDates() {
        const events = historyWindow.ordered(); if (!events.length) return;
        const token = scope(), generation = historyWindow.state.generation;
        const first = globalThis.WeftUiCore.ChatWindow.day(events[0].at, historyWindow.state.timeZone), last = globalThis.WeftUiCore.ChatWindow.day(events.at(-1).at, historyWindow.state.timeZone);
        // Read each visible month independently; the API accepts at most 31 days.
        const months = [...new Set([first.slice(0, 7), last.slice(0, 7)])];
        for (const month of months) {
            const [year, number] = month.split('-').map(Number), end = new Date(Date.UTC(year, number, 0)).getUTCDate();
            const page = await logicalRead(() => core.readChatDates(core.state.selectedChatId, `${month}-01`, `${month}-${end}`));
            if (!page) return;
            if (token !== scope() || generation !== historyWindow.state.generation) return;
            if (historyWindow.state.contentRevision !== page.contentRevision) { clearLogical(true); await readPage({}, 'tail'); return; }
            for (const date of page.days) historyWindow.state.dayCounts.set(date.date, date.count);
        }
        notify();
    }
    let resetAttempted = false, resetScope;
    async function failedRead(error, token) {
        if (token !== scope() || error.code === 'ABORTED' || error.name === 'AbortError') return core.historyReadResult('cancelled');
        if (error.code === 'CURSOR_RESET_REQUIRED' || error.status === 409) {
            // A continuous 409 may rebuild the tail once, never on every retry.
            if (resetScope !== token) { resetScope = token; resetAttempted = false; }
            if (!resetAttempted) {
                resetAttempted = true;
                if (inLogicalTimeline()) { clearLogical(true); resetScope = scope(); notify(); await readPage({}, 'tail'); }
                else sideWaitCursor = null;
            }
            return core.historyReadResult('reset', { error });
        }
        if (error.status === 404 || ['NOT_FOUND','CHAT_UNAVAILABLE','SESSION_UNAVAILABLE'].includes(error.code)) {
            clearLogical(true);
            core.state.selectedChatId = null; core.state.selectedSessionId = null;
            notify();
        }
        core.connectionFailed?.(error);
        return core.historyReadResult('failed', { error, terminal:!!globalThis.WeftUiCore.Presence.authState(error) });
    }
    async function refreshHistory(reset = false, waitForChange = false) {
        if (!reset && !core.historyReadAllowed()) return core.state.historyReadResult;
        if (!inLogicalTimeline()) {
            if (waitForChange && core.canWaitForReply() && core.state.selectedChatId && !reset) {
                if (sideWaitRead) return sideWaitRead;
                const token = scope(), chatId = core.state.selectedChatId, controller = new AbortController();
                core.historyWaitAbort = controller;
                sideWaitRead = (async () => {
                    if (sideWaitScope !== token || !sideWaitCursor) {
                        const page = await core.readChatEvents(chatId, {limit:1}, {signal:controller.signal});
                        if (token !== scope() || controller.signal.aborted) return core.historyReadResult('cancelled');
                        core.acceptAccountChanges?.(page.accountChanges);
                        // The baseline cursor already includes changes since the
                        // initial session read. Catch up native history before
                        // waiting for changes *after* that cursor, or an existing
                        // message/approval can stay hidden for the whole wait.
                        if (core.state.historyInFlight?.generation === core.state.historyGeneration) await core.state.historyInFlight.promise;
                        if (token !== scope() || controller.signal.aborted) return core.historyReadResult('cancelled');
                        const history = await legacy.refreshHistory(false, true);
                        if (token !== scope() || controller.signal.aborted) return core.historyReadResult('cancelled');
                        if (['failed','reset','cancelled'].includes(history?.kind)) return history;
                        sideWaitScope = token; sideWaitCursor = page.syncCursor; sideWaitRevision = page.liveRevision ?? 0;
                        return core.historyReadResult(history.kind, {immediateRenew:true});
                    }
                    const waitMs = Math.min(core.replyWaitMilliseconds(), 12000);
                    const waitGuard = typeof setTimeout === 'function' ? setTimeout(() => controller.abort(), waitMs + 6000) : null;
                    let page;
                    try {
                        page = await core.readChatChanges(chatId, sideWaitCursor, 200,
                            {ms:waitMs, liveRevision:sideWaitRevision, signal:controller.signal});
                    } finally {
                        if (waitGuard !== null && typeof clearTimeout === 'function') clearTimeout(waitGuard);
                    }
                    if (token !== scope() || controller.signal.aborted) return core.historyReadResult('cancelled');
                    const nextCursor = page.nextCursor, nextRevision = page.liveRevision;
                    const liveChanged = nextRevision !== sideWaitRevision;
                    core.acceptAccountChanges?.(page.accountChanges);
                    const upserts = page.upserts || [];
                    let changed = false;
                    if (Array.isArray(page.subagents)) {
                        core.state.sessionSubagents ||= {};
                        const sid = core.state.selectedSessionId;
                        if (sid && JSON.stringify(core.state.sessionSubagents[sid] || []) !== JSON.stringify(page.subagents)) {
                            core.state.sessionSubagents[sid] = page.subagents;
                            changed = true;
                        }
                    }
                    const hasUnconfirmedAccepted = core.optimisticMessages?.().some(row =>
                        row.sessionId === core.state.selectedSessionId && ['sending', 'accepted'].includes(row.status));
                    const hasLocalLive = [...core.state.historyEvents.values()].some(event => event?.data?.live === true && (event.data.streaming === true || event.data.thinkingActive === true));
                    const liveCleared = (liveChanged || hasLocalLive) && page.liveEvents !== undefined && !(page.liveEvents?.length);
                    const serverHigh = Number.isSafeInteger(page.latestNativeSeq) ? page.latestNativeSeq : null;
                    const behindServer = serverHigh !== null && serverHigh > (core.state.afterSeq ?? -1);
                    const runningTimeout = page.waitOutcome === 'timeout' &&
                        (core.state.turnStatus === 'running' || core.conversationRunning?.(core.state.selectedSessionId) === true || hasLocalLive);
                    const serverIdleWithLive = hasLocalLive && core.conversationRunning?.(core.state.selectedSessionId) === false;
                    const needsNativeSync = !!(page.removals?.length ||
                        upserts.some(event => !event.data?.live || /^turn\./.test(event.type)) ||
                        liveCleared ||
                        behindServer ||
                        runningTimeout ||
                        serverIdleWithLive ||
                        page.waitOutcome === 'timeout' ||
                        (hasUnconfirmedAccepted && ['changed', 'timeout', 'snapshot'].includes(page.waitOutcome)));
                    if (needsNativeSync) {
                        // Never share an older in-flight native read started before these new events committed.
                        if (core.state.historyInFlight?.generation === core.state.historyGeneration) {
                            await core.state.historyInFlight.promise;
                            if (token !== scope() || controller.signal.aborted) return core.historyReadResult('cancelled');
                        }
                        const history = await legacy.refreshHistory(false, true);
                        if (token !== scope() || controller.signal.aborted) return core.historyReadResult('cancelled');
                        if (['failed','reset','cancelled'].includes(history?.kind)) return history;
                        changed = changed || history?.kind === 'changed' || !!(upserts.length || page.removals?.length);
                    } else if (upserts.length || liveChanged && page.liveEvents !== undefined) {
                        const live = (page.liveEvents ?? upserts).filter(event =>
                            (event.sourceRef?.sessionId ?? event.sessionId ?? core.state.selectedSessionId) === core.state.selectedSessionId)
                            .map(event => ({...event, seq:event.sourceRef?.seq ?? event.seq}));
                        changed = core.appendHistory([], live) || changed;
                    }
                    const stillBehind = serverHigh !== null && serverHigh > (core.state.afterSeq ?? -1);
                    if (!stillBehind) {
                        sideWaitCursor = nextCursor; sideWaitRevision = nextRevision;
                    }
                    if (changed) effects.updateAvailability?.();
                    resetAttempted = false;
                    return core.historyReadResult(changed ? 'changed' : 'unchanged',
                        {immediateRenew:stillBehind || ['timeout','changed'].includes(page.waitOutcome) || page.waitOutcome==='snapshot' && (changed || liveChanged || page.hasMore===true)});
                })().catch(error => failedRead(error, token)).finally(() => {
                    if (core.historyWaitAbort === controller) core.historyWaitAbort = null;
                    sideWaitRead = null;
                });
                return sideWaitRead;
            }
            if (sideWaitRead) { core.historyWaitAbort?.abort(); await sideWaitRead; }
            if (reset) { sideWaitCursor = null; sideWaitRevision = 0; }
            return legacy.refreshHistory(reset, true);
        }
        if (!supports('chatTimeline')) return core.historyReadResult('cancelled');
        if (reset || !historyWindow.state.syncCursor) {
            if (reset) clearLogical(true);
            return readPage({}, 'tail');
        }
        if (core.mainChatRefreshing) {
            if (!waitForChange && core.historyWaitAbort) {
                core.historyWaitAbort.abort(); await core.mainChatRefreshPromise; return refreshHistory(reset, false);
            }
            return core.mainChatRefreshPromise;
        }
        let release;
        core.mainChatRefreshPromise = new Promise(resolve => { release = resolve; });
        core.mainChatRefreshing = true;
        const token = scope(), generation = historyWindow.state.generation;
        let outcome;
        try {
            const waiting = waitForChange && core.canWaitForReply() && !core.state.submitting;
            const controller = waiting ? new AbortController() : null;
            if (controller) core.historyWaitAbort = controller;
            const logicalWaitMs = Math.min(core.replyWaitMilliseconds(), 12000);
            const logicalGuard = controller ? setTimeout(() => controller.abort(), logicalWaitMs + 6000) : null;
            let page;
            try {
                page = await core.readChatChanges(core.state.selectedChatId, historyWindow.state.syncCursor, 200,
                    controller ? {ms:logicalWaitMs,liveRevision:historyWindow.state.liveRevision ?? 0,signal:controller.signal} : undefined);
            } finally {
                if (logicalGuard) clearTimeout(logicalGuard);
            }
            if (token !== scope() || generation !== historyWindow.state.generation || controller?.signal.aborted)
                return outcome = core.historyReadResult('cancelled');
            if (historyWindow.state.contentRevision !== page.contentRevision)
                return outcome = await failedRead({code:'CURSOR_RESET_REQUIRED',status:409}, token);
            historyWindow.state.anchorId = effects.mainChatAnchor?.() || null;
            if (page.upserts?.some(event => event.data?.truncated))
                page.upserts = await core.completeHistoryEvents(page.upserts, historyWindow.state.events);
            if (token !== scope() || generation !== historyWindow.state.generation) return outcome = core.historyReadResult('cancelled');
            const before = JSON.stringify(historyWindow.ordered());
            historyWindow.merge(page, 'changes'); core.observeOptimistic(page.upserts || []);
            if (before !== JSON.stringify(historyWindow.ordered())) {
                if (!(page.upserts?.length || page.removals?.length)) { if (effects.paintLiveChatMessages?.() !== true) effects.renderMainChat?.(); }
                else notify();
            }
            core.acceptAccountChanges?.(page.accountChanges);
            if (page.upserts?.some(event => ['approval.requested', 'approval.resolved', 'question.asked', 'question.answered'].includes(event.type) ||
                ['step.started', 'step.completed'].includes(event.type) && event.data?.toolName === 'exit_plan_mode')) {
                void Promise.all([core.refreshConversationApprovals?.(), core.refreshConversationQuestions?.()]).catch(() => {});
            }
            if (page.upserts?.length || page.removals?.length) void core.refreshConversationFacts?.();
            if (page.upserts?.length || page.removals?.length || (page.waitOutcome === 'timeout' && timelineChat().running)) {
                const main = core.state.workTimeline ? await core.readChat(core.state.selectedChatId) : await core.readMainChat();
                if (token === scope()) { const changed = JSON.stringify(timelineChat()) !== JSON.stringify(main.chat);
                    if (core.state.workTimeline) core.state.workTimeline = main.chat; else installMain(main.chat); if (changed) notify(); }
            }
            resetAttempted = false;
            const logicalChanged = before !== JSON.stringify(historyWindow.ordered());
            return outcome = core.historyReadResult(logicalChanged ? 'changed' : 'unchanged',
                {immediateRenew:waiting && (['timeout','changed'].includes(page.waitOutcome) || page.waitOutcome==='snapshot' && (logicalChanged || page.hasMore===true))});
        } catch (error) { return outcome = await failedRead(error, token); }
        finally { core.mainChatRefreshing = false; core.historyWaitAbort = null; release(outcome); }
    }
    async function loadOlderHistory(direction = 'older') {
        if (!inLogicalTimeline()) return legacy.loadOlderHistory(true);
        if (core.state.olderLoading || !historyWindow.state[direction === 'older' ? 'hasOlder' : 'hasNewer']) return;
        const events = historyWindow.ordered(), cursor = historyWindow.state[direction === 'older' ? 'olderCursor' : 'newerCursor'];
        if (!events.length) return;
        core.state.olderLoading = true; effects.beginOlderHistory();
        try {
            await readPage(cursor ? { [direction === 'older' ? 'before' : 'after']: cursor } : { around: (direction === 'older' ? events[0] : events.at(-1)).eventId }, direction);
            effects.restoreOlderHistoryPosition();
        } finally { core.state.olderLoading = false; notify(); }
    }
    async function jumpChatDate(date) {
        if (!supports('chatTimeline')) return effects.historyNotice('请更新电脑程序以跳转主对话日期。');
        const token = scope(); const result = await logicalRead(() => core.locateChatDate(core.state.selectedChatId, date));
        if (!result) return;
        if (token !== scope()) return;
        historyWindow.state.indexState = result.indexState;
        if (!result.eventId) { effects.historyNotice(result.indexState === 'building' ? '仍在整理历史，请稍后再试。' : result.indexState === 'failed' ? '历史整理失败，请重新打开主对话。' : '这一天没有记录。'); return; }
        historyWindow.state.events.clear(); historyWindow.state.expanded.add(date); await readPage({ around: result.eventId }, 'tail'); effects.focusMainEvent?.(result.eventId);
    }
    async function searchMainChat(query, more = false) {
        if (!supports('chatSearch')) return effects.historyNotice('请更新电脑程序以搜索主对话。');
        const token = scope(), generation = historyWindow.state.generation;
        const search = historyWindow.state.search;
        if (!more) historyWindow.state.search = { query, hits: [], index: -1 };
        if (!query.trim()) { notify(); return; }
        const result = await logicalRead(() => core.searchChat(core.state.selectedChatId, { q: query, limit: 100, ...(more && search.nextCursor ? { cursor: search.nextCursor } : {}) }));
        if (!result) return;
        if (token !== scope() || generation !== historyWindow.state.generation || historyWindow.state.search.query !== query) return;
        historyWindow.state.search.hits = more ? [...search.hits, ...result.hits] : result.hits;
        historyWindow.state.search.nextCursor = result.nextCursor; historyWindow.state.search.hasMore = result.hasMore;
        historyWindow.state.indexState = result.indexState; notify();
        if (historyWindow.state.search.hits.length) await moveSearchHit(1);
    }
    async function moveSearchHit(delta) {
        const search = historyWindow.state.search; if (!search.hits.length) return;
        search.index = (search.index + delta + search.hits.length) % search.hits.length;
        const hit = search.hits[search.index];
        historyWindow.state.expanded.add(globalThis.WeftUiCore.ChatWindow.day(hit.at, historyWindow.state.timeZone));
        if (!historyWindow.state.events.has(hit.eventId)) { historyWindow.state.events.clear(); await readPage({ around: hit.eventId }, 'tail'); }
        notify(); effects.focusMainEvent?.(hit.eventId);
    }
    async function openSideChat(fields = {}) {
        if (!supports('sideChats')) return legacy.startNewConversation(true);
        const token = scope(), source = core.state.chats?.find(chat => chat.chatId === core.state.selectedChatId);
        const {parent = source?.projectId ? {kind:'project',id:source.projectId} : null, ...options} = fields;
        const sourceDraftId = core.state.selectedChatId || core.state.selectedSessionId, sourceAttachmentKey = core.attachmentDraftKey();
        const draft = effects.readMessageDraft(), files = [...core.currentAttachmentDrafts()];
        drafts.set(sourceDraftId,draft);
        core.sideCreateIntent ||= { requestId: environment.crypto.randomUUID(), kind: 'session.side.create', targetDeviceId: core.state.hostId,
            ...(parent ? {parent} : {}), modelProfileId: core.state.modelProfileId, ...options };
        const intent = core.sideCreateIntent;
        const creating=core.state.sideCreating ||= {requestId:intent.requestId,identity:core.state.identityGeneration};notify();
        try {
        core.rememberMarker({requestId:intent.requestId,kind:'session.side.create'});
        core.trackRequestState(true,intent.requestId);
        let command;
        try { command = (await core.accessApi(`/commands/by-request/${encodeURIComponent(intent.requestId)}`)).command; }
        catch (error) { if (error.code !== 'NOT_FOUND') throw error; }
        if (!command) {
            try { command = (await core.createSideChat(intent)).command; }
            catch (error) {
                if (error.status >= 400 && error.status < 500 && error.code !== 'REQUEST_CONFLICT') {core.sideCreateIntent=null;core.forgetMarker(intent.requestId);core.operation('对话未创建，请核对后重试。',false,intent.requestId);}
                throw error;
            }
        }
        for (let n = 0; n < 180 && ['pending', 'dispatching'].includes(command?.state); n++) {
            await new Promise(resolve => setTimeout(resolve, 250)); command = (await core.accessApi(`/commands/by-request/${encodeURIComponent(intent.requestId)}`)).command;
            if (token !== scope()) return;
        }
        if (command?.state !== 'accepted_by_dsh') {
            if (['rejected','failed'].includes(command?.state)) {core.sideCreateIntent=null;core.forgetMarker(intent.requestId);core.operation('对话未创建，请重试。',false,intent.requestId);}
            throw { code: command?.errorCode || 'NETWORK' };
        }
        if (token !== scope()) return;
        core.updateFromCommand(command);
        core.sideCreateIntent = null;
        if (token !== scope()) return;
        // Read just the accepted entity; the sidebar poll is independent of input readiness.
        const created = (await core.readChat(command.chatId)).chat;
        if (token !== scope()) return;
        core.state.chats = [created, ...core.state.chats.filter(row => row.chatId !== created.chatId)].slice(0,100);
        core.state.sessions = [{ ...created, sessionId: command.sessionId }, ...core.state.sessions.filter(row => row.sessionId !== command.sessionId && row.kind !== 'main')].slice(0,100);
        const identity = core.state.identityGeneration;
        creating.sessionId=command.sessionId;
        await selectSession(command.sessionId, {empty:!created.originRefs?.length,creating:true});
        if (identity !== core.state.identityGeneration || core.state.selectedSessionId !== command.sessionId) return;
        const selectedScope=scope();core.state.sessionSelecting=true;notify();
        try {
            const held=creating.heldDraft;
            effects.restoreMainChatDraft?.(held?.text===draft ? '' : draft);
            const transfer=held ? files.filter(item=>!held.captured.includes(item)) : files;
            if (transfer.length && environment.mobileState) await effects.transferNativeAttachments(sourceAttachmentKey, core.attachmentDraftKey(), transfer);
            else if (transfer.length) core.state.attachmentDrafts.set(core.attachmentDraftKey(), transfer);
            if (selectedScope !== scope()) return;
            drafts.set(sourceDraftId,'');if(sourceAttachmentKey)core.state.attachmentDrafts.delete(sourceAttachmentKey);
            effects.renderAttachmentDrafts(); effects.renderChatOrigin?.(created);
        } finally { if(selectedScope===scope()){core.state.sessionSelecting=false;notify();} }
        } catch(error) {
            creating.failed=true;
            if(creating.identity===core.state.identityGeneration && core.sideCreateIntent===intent)
                core.operation('对话创建结果尚未确认，请核对后重试。',true,intent.requestId);
            throw error;
        } finally {if(core.state.sideCreating===creating){core.state.sideCreating=null;notify();}}
    }
    function composerState(text) {
        const view = legacy.composerState(text, true);
        if (core.state.sessionSelecting || core.state.sideCreating) return { ...view, messageDisabled: true, attachmentsDisabled: true, voiceDisabled: true, hint: core.state.sideCreating?'正在创建对话…':'' };
        if (inHome()) return { ...view, messageDisabled: true, sendDisabled: true, attachmentsDisabled: true, voiceDisabled: true, hint: '旧主对话只能查看，新建对话继续聊。' };
        return view;
    }
    async function loadConversationResources() {
        if (!inLogicalTimeline()) return legacy.loadConversationResources(true);
        if (!supports('chatResources')) throw {code:'CAPABILITY_UNAVAILABLE'};
        const token = scope(), generation = historyWindow.state.generation;
        const outputs = new Map(), sources = new Map(); let cursor;
        do {
            const page = await logicalRead(() => core.accessApi(`/chats/${encodeURIComponent(core.state.selectedChatId)}/resources?${new URLSearchParams({ limit: 200, ...(cursor ? { cursor } : {}) })}`));
            if (!page) throw {code:'STALE_CONTEXT'};
            if (token !== scope() || generation !== historyWindow.state.generation) throw { code: 'STALE_CONTEXT' };
            if (historyWindow.state.contentRevision !== null && page.contentRevision !== historyWindow.state.contentRevision) { clearLogical(true); await readPage({}, 'tail'); throw { code: 'STALE_CONTEXT' }; }
            for (const output of page.outputs) outputs.set(output.artifactId, output);
            for (const source of page.sources) {
                const prior = sources.get(source.key), uses = new Map([...(prior?.uses || []), ...(source.uses || [])].map(use => [use.callId || use.id, use]));
                sources.set(source.key, { ...source, uses: [...uses.values()] });
            }
            cursor = page.hasMore ? page.nextCursor : null;
        } while (cursor);
        return { outputs: core.deduplicateOutputs([...outputs.values()]), sources: [...sources.values()] };
    }
    return { rememberConversationDraft, selectMainChat, inMainChat: inHome, markLatestChatRead, cancelSessionSelection, pageSessions, searchSessions, supportsChat: supports, inLogicalTimeline, currentTimelineChat: timelineChat, refreshLogicalSessions: refreshSessions, selectLogicalSession: selectSession, refreshLogicalHistory: refreshHistory, loadOlderLogicalHistory: loadOlderHistory, jumpChatDate, searchMainChat, moveSearchHit,
        mainChatDays: () => historyWindow.days(),
        mainReplyActive: () => {const last=historyWindow.ordered().filter(event=>['user.message','assistant.message','turn.started','turn.ended'].includes(event.type)).at(-1);return inLogicalTimeline()&&(timelineChat().running||last?.data?.live===true||['user.message','turn.started'].includes(last?.type));}, expandChatDay: date => { historyWindow.state.expanded.add(date); notify(); }, openSideChat,
        mainComposerState: composerState, loadMainResources: loadConversationResources,
        resetLogicalSession: () => { selectionGeneration++;reconciledIdleScope=null;core.state.sessionSelecting=false;core.state.sideCreating=null;core.state.sessionListCursor=null;core.state.chatListCursor=null;core.state.sessionListQuery='';core.state.sessionListGeneration=(core.state.sessionListGeneration||0)+1;historyWindow.reset();core.resourceCache=null;effects.resetMainChatView?.(); drafts.clear(); core.state.mainChat = null; core.state.workTimeline = null; core.state.selectedChatId = null; core.state.chats = []; core.state.sessionStatusSummary = null; }
    };
};
