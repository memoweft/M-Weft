/* Shared shell state, data and actions. Presentation is supplied through named effects. */
// Shared request cadence. Hidden surfaces keep only the presence probe; view
// timers check foreground before reading. Native facts, rather than body
// repainting, trigger task/approval/question refreshes. Without native change
// waits, read within a 120Hz frame; rendering still coalesces arrivals per frame.
globalThis.WeftUiCore.polling = Object.freeze({stream:8,idle:1500,legacy:3000,overview:4500,presence:15000,background:60000,settings:30000,configuration:30000,readRetryBase:1500,readRetryCap:1750,releaseRetry:30000,waitWeb:30000,waitNative:15000});
globalThis.WeftUiCore.factories.shell = (core, effects, environment) => {
    let overviewRead, factsRead, factsScope, factsSignature;
    let configurationRead, configurationAt = 0, configurationIdentity, accountSnapshot, historyRetryScope;
    let historyRetryAt = 0;
    let operationNotice = null;
    let historyAuthorizationIdentity = null;
    let refreshSuspendedByView = false;
    const historyBackoff = globalThis.WeftUiCore.Presence.create({ random: environment.random || Math.random });
    const retryScope = () => [core.state.identityGeneration, core.state.historyGeneration, core.state.selectedChatId, core.state.selectedSessionId].join(':');
    function historyReadAllowed() {
        if (historyAuthorizationIdentity === core.state.identityGeneration) return false;
        if (historyRetryScope !== retryScope()) { historyRetryScope = retryScope(); historyRetryAt = 0; historyBackoff.reset(); }
        return Date.now() >= historyRetryAt;
    }
    function historyReadResult(kind, fields = {}) {
        if (kind === 'failed' || kind === 'reset') {
            if (fields.terminal) historyAuthorizationIdentity = core.state.identityGeneration;
            // Share the connection strategy's bounded exponential jitter. The
            // short read cap also lets a recovered endpoint resume within 2s.
            historyRetryScope = retryScope();
            const delay = historyBackoff.delay(false, { base: polling.readRetryBase, cap: polling.readRetryCap, floor: polling.idle });
            historyRetryAt = Date.now() + delay;
            return core.state.historyReadResult = { kind, retryAfter: delay, ...fields };
        }
        if (kind === 'changed' || kind === 'unchanged') { historyBackoff.reset(); historyRetryAt = 0; }
        return core.state.historyReadResult = { kind, ...fields };
    }
    function historyPollDelay(result) {
        if (historyAuthorizationIdentity === core.state.identityGeneration) return polling.idle;
        if (!historyReadAllowed()) return Math.max(1, historyRetryAt - Date.now());
        if (result?.immediateRenew && ['changed','unchanged'].includes(result.kind)) return 0;
        return core.state.personalCapabilities?.replyStreaming === 1 && (core.mainReplyActive?.() || core.state.turnStatus === 'running' ||
            environment.mobileState?.sharedRunning || environment.mobileState?.sharedPending || core.state.submitting || core.state.unresolvedSubmission)
            ? polling.stream : core.state.personalCapabilities?.replyStreaming === 1 ? polling.idle : polling.legacy;
    }
    async function refreshConfiguration(changed) {
        if (!foreground() || !core.state.csrfToken) return;
        const identity = core.state.identityGeneration;
        if (configurationIdentity !== identity) { configurationIdentity = identity; configurationAt = 0; accountSnapshot = null; }
        if (!changed && Date.now() - configurationAt < polling.configuration) return;
        if (configurationRead) { await configurationRead; if (changed) return refreshConfiguration(changed); return; }
        configurationRead = (async () => {
            const reads = [];
            if (!changed || changed.models || changed.modelSettings) reads.push(core.refreshModels());
            if (!changed || changed.personalization) reads.push(core.loadPersonalization());
            await Promise.all(reads);
            if (identity === core.state.identityGeneration) configurationAt = Date.now();
        })().finally(() => { configurationRead = null; });
        return configurationRead;
    }
    function acceptAccountChanges(snapshot) {
        if (!snapshot) return;
        if (configurationIdentity !== core.state.identityGeneration) { configurationIdentity = core.state.identityGeneration; accountSnapshot = null; configurationAt = Date.now(); }
        const previous = accountSnapshot;
        // Accept the revision before launching reads, avoiding repeat invalidation.
        accountSnapshot = { ...previous, ...snapshot };
        core.state.accountRevision = snapshot.revision;
        core.state.accountRevisionIdentity = core.state.identityGeneration;
        if (!previous) return;
        // A native approval/question frame can arrive before its durable
        // registration. An account commit invalidates that earlier empty read
        // even when the next timeline response has no new native entries.
        if (previous.revision !== snapshot.revision && foreground()) {
            if (core.mobileDecisions) {
                const context = core.mobileDecisions.context();
                void Promise.all([core.mobileDecisions.refresh(context, true),
                    core.mobileDecisions.refresh(context, true, true)]).catch(() => {});
            } else {
                const context = core.approvalContext?.();
                void Promise.all([core.refreshConversationApprovals?.(context, true),
                    core.refreshConversationQuestions?.(context, true)]).catch(() => {});
            }
        }
        const changed = Object.fromEntries(['models','modelSettings','personalization'].map(key => [key, snapshot[key] !== undefined && previous[key] !== snapshot[key]]));
        if (Object.values(changed).some(Boolean)) void refreshConfiguration(changed).catch(() => {});
        if (previous.sessions !== snapshot.sessions) void (environment.mobileState ? core.listMobileSessions() : refreshAssistantOverview()).catch(() => {});
        if (foreground() && snapshot.phoneSync !== undefined && previous.phoneSync !== snapshot.phoneSync && core.state.syncAvailable)
            void core.refreshPhoneRecords().catch(() => {});
    }
    const polling = globalThis.WeftUiCore.polling;
    const canWaitForReply=()=>core.state.personalCapabilities?.replyWait===1&&environment.canWaitForReply?.()!==false;
    const replyWaitMilliseconds=()=>environment.nativeMobile?polling.waitNative:polling.waitWeb;
    function foreground() { return core.state.background !== true; }
    async function refreshAssistantOverview() {
        if (!foreground() || !core.state.csrfToken) return;
        if(core.state.personalCapabilities?.replyStreaming!==1)return core.refreshAssistant();
        if(!core.state.online)return;
        if (overviewRead) return overviewRead;
        overviewRead = Promise.all([core.refreshSessions(), core.refreshActivity?.(), refreshConfiguration()]).catch(() => {}).finally(() => { overviewRead = null; });
        return overviewRead;
    }
    async function refreshConversationFacts(force = false) {
        const context = core.conversationTaskContext();
        if (!foreground() || !core.conversationTaskCurrent(context)) return;
        const scope = JSON.stringify(context);
        const signature = JSON.stringify(core.timelineEventsForContext(context).filter(event => !event.data?.live &&
            /^(user\.|turn\.|task\.|step\.|tool\.|approval\.|question\.|artifact\.)/.test(event.type)).map(event => [event.seq,event.eventId,event.type]));
        if (!force && scope === factsScope && signature === factsSignature) return factsRead?.promise;
        if (factsRead?.scope===scope) { await factsRead.promise; return refreshConversationFacts(force); }
        factsScope = scope; factsSignature = signature;
        const owned={scope};
        owned.promise = (async () => {
            if (!(core.state.personalCapabilities?.replyStreaming === 1 || core.inLogicalTimeline?.())) {
                await core.refreshTasks(false, false);
                if (core.conversationTaskCurrent(context)) await core.refreshConversationTasks();
            }
            if (core.conversationTaskCurrent(context) && core.state.turnStatus !== 'running') void core.refreshUsageBudget?.();
        })().catch(() => { if (factsScope === scope) factsSignature = null; }).finally(() => { if(factsRead===owned)factsRead = null; });
        factsRead=owned;return owned.promise;
    }
    function failureMessage(error, context) {
        switch (error?.code) {
            case 'COMPUTER_OFFLINE': return '这台电脑不在线，连接后再试。';
            case 'COMPUTER_REMOVED': return '这台电脑已移除，请选择另一台电脑开始新对话。';
            case 'CLOUD_LOGIN_REQUIRED': return '请更新客户端并使用邮箱登录，远程访问需要云账号。';
            case 'LOCAL_SESSION_REQUIRED': return '请在装着数据的电脑上操作。';
            case 'USAGE_LIMIT_REACHED': return '本月用量已达到上限，云端模型请求已暂停。请在设置 → 用量提高本月上限，或切换本地模型。';
            case 'INVALID_CREDENTIALS': return '账户名或密码不正确。';
            case 'LOGIN_RATE_LIMITED': return '登录尝试过于频繁，请稍后再试。';
            case 'INVALID_SETUP_GRANT': return '设置链接已失效，请在这台电脑上重新发起设置。';
            case 'ACCOUNT_ALREADY_CONFIGURED': return '账户已设置，请直接登录。';
            case 'ACCOUNT_ALREADY_EXISTS': return '这个账户名已经有人使用，请换一个名称或直接登录。';
            case 'FORBIDDEN': return '当前登录没有执行这项操作的权限。';
            case 'UNAUTHORIZED': return '登录已失效，请重新登录。';
            case 'COMPUTER_UPDATE_REQUIRED': return '这台电脑的 M-Weft 需要更新，之后就能使用这项功能。';
            case 'BROWSER_DNS_TIMEOUT': return '网页域名解析超时，本次没有取得可引用的页面正文。';
            case 'BROWSER_DOWNGRADE_BLOCKED': return '网页从 HTTPS 跳到不安全的 HTTP，已阻止继续读取。';
            case 'BROWSER_PAGE_CHANGED': return '网页读取时发生跳转或变化，本次正文不能作为来源，请重试。';
            case 'BROWSER_RECONNECTING': return '本地服务正在重启或页面恢复中，正在自动重连。';
            case 'BROWSER_CLEANUP_FAILED': return '隔离浏览会话清理未能确认，请稍后重新核对网页任务。';
            default: return context === 'network' ? '暂时无法连接宿主，请稍后重试。' : '操作未完成，请重试。';
        }
    }
    async function requestJson(url, { method = 'GET', body, protectedWrite = false, timeoutMs = 15000, signal } = {}) {
        const headers = {};
        if (body !== undefined)
            headers['content-type'] = 'application/json';
        if (protectedWrite) {
            if (!core.state.csrfToken)
                throw { code: 'UNAUTHORIZED' };
            headers['X-WeftMate-CSRF'] = core.state.csrfToken;
        }
        const deadline = AbortSignal.timeout(timeoutMs);
        let requestSignal = deadline, releaseSignal = () => {};
        if (signal) {
            if (typeof AbortSignal.any === 'function') requestSignal = AbortSignal.any([signal, deadline]);
            else {
                // Older Android WebViews support cancellation and deadlines,
                // but not AbortSignal.any. Keep both without blocking requests.
                const controller = new AbortController(), abort = () => controller.abort();
                if (signal.aborted || deadline.aborted) abort();
                else { signal.addEventListener('abort', abort, {once:true}); deadline.addEventListener('abort', abort, {once:true}); }
                requestSignal = controller.signal;
                releaseSignal = () => { signal.removeEventListener('abort', abort); deadline.removeEventListener('abort', abort); };
            }
        }
        try {
        let response;
        try {
            response = await environment.fetch(url, {
                method, headers, credentials: 'same-origin', cache: 'no-store',
                signal: requestSignal,
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            });
        }
        catch {
            if (signal?.aborted) throw { code: 'ABORTED' };
            throw { code: 'NETWORK' };
        }
        const payload = await response.json().catch(() => ({}));
        if (!response.ok)
            throw { code: payload?.error?.code || 'REQUEST_FAILED', status: response.status,
                ...(Array.isArray(payload?.error?.invalidGroups)?{invalidGroups:payload.error.invalidGroups}:{}),
                ...(payload?.error?.usage?{usage:payload.error.usage}:{}) };
        return payload;
        } finally { releaseSignal(); }
    }
    async function accessApi(path, options) {
        const identityAtStart = core.state.csrfToken;
        try {
            const value = await core.requestJson(`${core.accessBase}${path}`, options);
            const reachable = !environment.nativeMobile || path === '/status' || value.hostAvailable === true || value.connectionVerified === true;
            if (reachable && core.state.csrfToken === identityAtStart && identityAtStart && value.hostAvailable !== false && value.cached !== true && value.connectionVerified !== false)
                core.setOnline(true);
            return value;
        }
        catch (error) {
            if (core.state.csrfToken === identityAtStart)
                core.connectionFailed?.(error);
            if (error.code === 'UNAUTHORIZED' && core.state.csrfToken === identityAtStart)
                core.sessionExpired();
            throw error;
        }
    }
    // A native shell signs in and watches the connection itself; the engine takes that identity and online state for
    // its own protected writes without repainting or running its own reconnection.
    function adoptNativeSession(payload) {
        const ownerId = payload?.account?.ownerId, deviceId = payload?.device?.id;
        if (typeof ownerId !== 'string' || !ownerId || typeof deviceId !== 'string' || !deviceId ||
            typeof payload?.csrfToken !== 'string' || !payload.csrfToken) throw { code: 'REQUEST_FAILED' };
        if (core.state.ownerId !== ownerId || core.state.device?.id !== deviceId) {
            core.state.identityGeneration++;
            core.state.submitting = false;
        }
        Object.assign(core.state, {
            ownerId, account: payload.account, device: payload.device, csrfToken: payload.csrfToken, online: true,
            nativeSessionAdopted: true,
        });
    }
    function acceptSession(payload) {
        if (typeof payload?.account?.username !== 'string' || typeof payload?.device?.id !== 'string'
            || typeof payload?.csrfToken !== 'string' || !payload.csrfToken)
            throw { code: 'REQUEST_FAILED' };
        core.state.identityGeneration++;
        core.state.allModels = []; core.state.modelChecks = {}; core.state.modelSettings = null;
        core.state.modelCheckGeneration = (core.state.modelCheckGeneration || 0) + 1;
        core.resetConversationApprovals();
        core.resetConversationQuestions();
        core.resetMemoryIdentity();
        core.state.avatarGeneration++;
        core.state.avatarSelectionGeneration++;
        core.state.deviceFetchGeneration++;
        core.state.profileFetchGeneration++;
        core.state.profileOperationGeneration++;
        core.state.profileSaving = false;
        core.state.avatarChecking = false;
        effects.releaseAvatarUrl();
        core.state.profileDraftAvatar = undefined;
        core.state.profileDraftGeneration++;
        core.state.profileConflict = false;
        core.state.deviceEditing = null;
        core.state.account = payload.account;
        core.state.device = payload.device;
        core.state.csrfToken = payload.csrfToken;
        void core.refreshPendingDevices();
        effects.paintIdentity(payload);
        if (core.state.currentView === 'account')
            effects.resetProfileDraft();
    }
    function accountToken() {
        return { generation: core.state.identityGeneration, view: core.state.accountViewGeneration,
            ownerId: core.state.account?.ownerId, deviceId: core.state.device?.id, csrf: core.state.csrfToken };
    }
    function accountCurrent(token) {
        return core.state.currentView === 'account' && token.generation === core.state.identityGeneration
            && token.view === core.state.accountViewGeneration && token.ownerId === core.state.account?.ownerId
            && token.deviceId === core.state.device?.id && token.csrf === core.state.csrfToken;
    }
    function setOnline(online) {
        if (core.presence) {
            if (online) core.connectionSucceeded();
            else core.connectionFailed({ code: 'NETWORK' });
            return;
        }
        core.state.online = online;
        effects.paintConnection(online);
        core.refreshHeld?.(); effects.updateAvailability();
    }
    function updateRequestState(locked, requestId, reviewable) {
        if (requestId) {
            if (locked) {
                core.state.unresolvedRequests.add(requestId);
                if (reviewable) {
                    core.state.reviewableRequests.add(requestId);
                    core.state.reviewRequestId = requestId;
                }
                else
                    core.state.reviewableRequests.delete(requestId);
            }
            else {
                core.state.unresolvedRequests.delete(requestId);
                core.state.reviewableRequests.delete(requestId);
            }
            if (!core.state.reviewableRequests.has(core.state.reviewRequestId)) {
                core.state.reviewRequestId = [...core.state.reviewableRequests].at(-1) ?? null;
            }
        }
        core.state.unresolvedSubmission = core.state.unresolvedRequests.size > 0;
    }
    function trackRequestState(locked = false, requestId = null, reviewable = locked) {
        updateRequestState(locked, requestId, reviewable);
        if (operationNotice !== null) {
            if (core.state.unresolvedSubmission) effects.paintOperation(operationNotice);
            else { operationNotice = null; effects.clearOperation(); }
        }
        core.refreshHeld?.(); effects.updateAvailability();
    }
    function operation(message, locked = false, requestId = null, reviewable = locked) {
        updateRequestState(locked, requestId, reviewable);
        const visibleMessage = core.state.unresolvedSubmission && !locked
            ? core.state.reviewableRequests.size ? '仍有请求结果待核对；不会自动重复发送。请查看事情记录后确认。'
                : '仍有请求正在处理；会继续核对原请求。' : message;
        operationNotice = visibleMessage || null;
        effects.paintOperation(visibleMessage);
        core.refreshHeld?.(); effects.updateAvailability();
    }
    async function refreshStatus() {
        const statusIdentity = core.state.identityGeneration, statusOwner = core.state.ownerId;
        let payload;
        try {
            payload = await core.accessApi('/status');
        }
        catch (error) {
            throw error;
        }
        if (statusIdentity !== core.state.identityGeneration) return false;
        if (typeof payload.ownerId !== 'string' || typeof payload.hostId !== 'string')
            throw { code: 'REQUEST_FAILED' };
        // A verified current status can restore reads after a credential renewal.
        // An old computer/account response must never publish that authority.
        if (historyAuthorizationIdentity === statusIdentity && payload.ownerId === statusOwner && payload.presence?.authorization === 'active') {
            historyAuthorizationIdentity = null; historyRetryAt = 0; historyBackoff.reset();
        }
        core.state.hostStatusSnapshot = {payload,at:Date.now(),identity:core.state.identityGeneration};
        if (core.state.ownerId !== payload.ownerId) {
            core.state.ownerId = payload.ownerId;
            core.state.unresolvedRequests = new Set(core.readMarkers().filter((marker) => marker.kind !== 'desktop.open_app' || !marker.commandId).map((marker) => marker.requestId));
            core.state.reviewableRequests.clear();
            core.state.reviewRequestId = null;
            core.state.acknowledgedDesktop = new Set(core.readDesktopAcknowledgements());
            core.state.unresolvedSubmission = core.state.unresolvedRequests.size > 0;
            if (core.state.unresolvedSubmission)
                core.operation('正在核对上次请求。');
        }
        core.state.hostId = payload.hostId;
        core.state.hostName = payload.hostName;
        core.state.personalCapabilities = payload.personalCapabilities ?? {};
        core.state.capabilities = payload.backend?.capabilities ?? null;
        core.state.executionAccount = payload.executionAccount;
        core.state.executionAccountName = payload.executionAccountName;
        core.state.syncAvailable = payload.sync?.available === true;
        core.connectionSucceeded?.(payload.presence || { runtime: payload.backend?.runtime === 'unavailable' ? 'unavailable' : 'ready' });
        effects.paintMemoryAvailability?.(payload.memory ?? { state: payload.backend?.modules?.memory });
        if (!core.state.syncAvailable && core.state.phonePane)
            effects.showConversation();
        core.refreshHeld?.(); effects.updateAvailability();
    }
    async function refreshModels() {
        const identity = core.state.identityGeneration;
        const directory = await core.refreshModelServices?.();
        // A failed directory read shares the configuration retry interval. Keep
        // the previous usable models rather than starting the legacy reads.
        if (core.refreshModelServices && directory === undefined) return;
        if (identity !== core.state.identityGeneration) return;
        // Older service responses lack the additive projections. Retain their
        // legacy reads; the current host supplies both in one directory request.
        const payload = Array.isArray(directory?.models) ? directory : await core.accessApi('/models');
        if (identity !== core.state.identityGeneration) return;
        core.state.modelsKnown=Array.isArray(payload.models);
        core.state.allModels = Array.isArray(payload.models) ? payload.models : [];
        const modelSettings = directory?.modelSettings ?? await core.accessApi('/settings/models').catch(() => ({}));
        if (identity !== core.state.identityGeneration) return;
        core.state.modelSettings = modelSettings;
        core.state.models = Array.isArray(payload.models) ? payload.models.filter((item) => item?.configured === true &&
            typeof item.id === 'string' && typeof item.name === 'string') : [];
        core.state.modelProfileId = core.state.models.some(item => item.id === core.state.modelProfileId) ? core.state.modelProfileId : modelSettings.defaultModelProfileId ?? core.state.models[0]?.id ?? null;
        effects.paintModels();
        effects.renderAccountModels?.();
        core.refreshHeld?.(); effects.updateAvailability();
        if (core.state.currentView === 'account' && core.state.browserAvailable)
            effects.renderBrowserModels();
    }
    function stopAssistantRefresh({ suspendForView = false } = {}) {
        const wasRunning = Boolean(core.state.refreshTimer || core.state.liveRefreshTimer);
        refreshSuspendedByView = suspendForView && (wasRunning || refreshSuspendedByView);
        core.historyWaitAbort?.abort();
        core.stopConnection?.();
        if (core.state.refreshTimer)
            clearInterval(core.state.refreshTimer);
        core.state.refreshTimer = null;
        clearInterval(core.state.liveRefreshTimer);
        core.state.liveRefreshTimer = null;
    }
    let markersRefreshing = false;
    async function refreshPendingMarkers() {
        if (markersRefreshing || !core.state.csrfToken || !core.state.online) return;
        const markers = core.readMarkers()
            // Let the original POST own its receipt until it returns.
            .filter(marker => !core.state.submitting && !core.state.cancelSubmitting && core.state.sideCreating?.requestId !== marker.requestId && ['session.create', 'session.message', 'session.cancel', 'session.side.create'].includes(marker.kind));
        if (!markers.length) return;
        markersRefreshing = true;
        try {
            await Promise.all(markers.map(marker => core.lookupRequest(marker)));
        } finally { markersRefreshing = false; }
    }
    async function refreshLiveConversation() {
        if (!core.state.csrfToken || !core.state.online) return;
        // Pending command receipts must never be starved by a 30s history long-poll.
        const markersPromise = refreshPendingMarkers();
        if (core.state.liveRefreshing || !historyReadAllowed()) { await markersPromise; return; }
        core.state.liveRefreshing = true;
        try {
            // Receipts and native history control the composer. Model settings,
            // host diagnostics and the complete session list must not delay them.
            const [result] = await Promise.all([core.refreshHistory(false,false,true), markersPromise]);
            return result;
        } finally { core.state.liveRefreshing = false; }
    }
    async function refreshAssistant(personalizationLoaded = false) {
        if (core.state.refreshing || !core.state.csrfToken || core.state.connection && core.state.connection.kind !== 'online' && (core.state.connection.failures > 0 || core.state.connection.kind !== 'connecting'))
            return;
        core.state.refreshing = true;
        try {
            await core.refreshStatus();
            if (!personalizationLoaded) await core.loadPersonalization().catch(() => {});
            await core.refreshActivity?.();
            await core.refreshModels();
            // The session selector owns its initial history and decisions.
            // On later refreshes this routine owns those reads instead.
            await core.refreshTasks(false, false);
            const history = core.state.historyGeneration;
            await core.refreshSessions();
            const selected = history !== core.state.historyGeneration;
            if (!selected) await core.refreshHistory();
            void core.refreshUsageBudget?.();
            if (core.state.syncAvailable)
                await core.refreshPhoneRecords();
            if (!selected) await core.refreshConversationTasks();
            else await core.conversationTasks.inFlight?.promise;
            await core.restoreRequests();
        }
        catch (error) {
            if (error.code === 'NETWORK') {
                for (const entry of core.conversationTasks.entries.values())
                    entry.notice = '连接中断，执行进展待更新。重连后可重新核对。';
                effects.renderConversationTasks();
            }
            else if (error.code !== 'UNAUTHORIZED')
                effects.toast('部分状态暂时无法读取，稍后会重试。');
        }
        finally {
            core.state.refreshing = false;
        }
    }
    async function enterAssistant() {
        core.show('assistant');
        effects.closeRail();
        await core.loadMessageModePreference();
        await core.refreshAssistant(true);
        if (core.state.currentView === 'assistant' && core.state.csrfToken && !core.state.liveRefreshTimer && !core.state.refreshTimer)
            effects.startAssistantRefresh();
        await effects.resumeOnboarding?.();
    }
    async function load() {
        core.show('loading');
        try {
            const accountState = await core.api('/state');
            if (await effects.startOnboarding?.(accountState)) return;
            if (core.state.setupGrant) {
                core.clearSession();
                effects.showRegistration();
                return;
            }
            try {
                core.acceptSession(await core.api('/me'));
                await core.enterAssistant();
            }
            catch (error) {
                if (error.code === 'UNAUTHORIZED') {
                    core.clearSession();
                    if (core.state.setupGrant || accountState.configured !== true)
                        effects.showRegistration();
                    else
                        core.show('login');
                }
                else
                    throw error;
            }
        }
        catch (error) {
            core.show('owner');
            effects.setupError('');
            effects.toast(core.failureMessage(error, 'network'));
        }
    }
    function clearSession() {
        core.state.rememberedCallName = '';
        core.state.preferredCallName = '';
        core.presence?.reset();
        core.resetMessageBodies?.();
        core.resetActivity?.();
        core.resetLogicalSession?.();
        effects.cancelCloudLogin();
        effects.removeResourcePreview();
        core.cancelAttachmentUpload();
        core.stopAssistantRefresh();
        core.conversationTasks.generation++;
        core.conversationTasks.entries.clear();
        core.conversationTasks.inFlight = null;
        core.resetConversationApprovals();
        core.resetConversationQuestions();
        core.resetMemoryIdentity();
        core.state.identityGeneration++;
        core.state.allModels = []; core.state.modelChecks = {}; core.state.modelSettings = null;
        core.state.modelCheckGeneration = (core.state.modelCheckGeneration || 0) + 1;
        core.state.avatarGeneration++;
        core.state.avatarSelectionGeneration++;
        core.state.deviceFetchGeneration++;
        core.state.profileFetchGeneration++;
        core.state.profileDraftAvatar = undefined;
        core.state.profileDraftGeneration++;
        core.state.profileConflict = false;
        core.state.profileSaving = false;
        core.state.profileOperationGeneration++;
        core.state.avatarChecking = false;
        effects.releaseAvatarUrl();
        core.state.deviceEditing = null;
        core.state.deviceNotice = '';
        core.state.cachedDevices = [];
        effects.resetAccountControls();
        core.state.csrfToken = null;
        core.state.nativeSessionAdopted = false;
        core.state.account = null;
        core.state.device = null;
        effects.resetIdentityControls();
        core.state.revokeId = null;
        core.state.ownerId = null;
        core.state.unresolvedRequests.clear();
        core.state.reviewableRequests.clear();
        core.state.reviewRequestId = null;
        core.state.acknowledgedDesktop.clear();
        core.state.syncAvailable = false;
        core.state.phonePane = false;
        core.state.phoneEvents = [];
        core.state.phoneAfterSeq = 0;
        core.state.phoneHasMore = true;
        core.state.phoneLoading = false;
        core.state.selectedPhoneConversationId = null;
        core.state.activeChatSource = 'desktop';
        core.state.phoneSending = false;
        core.state.phoneSendNotice = '';
        core.state.phoneDrafts.clear();
        core.state.phoneBindings.clear();
        core.state.phoneHostEvents.clear();
        core.state.phoneHistoryCursors.clear();
        core.state.phoneHandoffBusy = false;
        core.state.phoneHandoffSelections.clear();
        core.state.accountModels = [];
        core.state.modelServices = undefined;
        core.state.modelServicesRefreshAt = undefined;
        core.state.modelServicesCanManage = false;
        core.state.accountModelsCanManage = false;
        core.state.accountModelFetchGeneration++;
        core.state.accountModelEditing = null;
        core.state.accountModelBusy = false;
        effects.showAccountModels(false);
        core.state.desktopDraft = '';
        core.state.attachmentDrafts.clear();
        core.state.attachmentGroups.clear();
        core.state.attachmentAttempts.clear();
        core.state.attachmentStatus = '';
        effects.closePhoneImagePreview();
        core.state.phoneDeviceNames.clear();
        core.state.hostId = null;
        core.state.online = false;
        core.state.submitting = false;
        core.state.cancelSubmitting = false;
        core.state.capabilities = null;
        core.state.executionAccount = undefined;
        core.state.executionAccountName = undefined;
        core.state.sessions = [];
        core.state.sessionGroups = [];
        core.state.models = []; core.state.modelsKnown=false;
        core.state.tasks = [];
        core.state.projects = [];
        core.state.projectCanManage = false;
        core.state.projectPending = null;
        core.state.projectFetchGeneration++;
        core.state.browserHostId = null;
        core.state.browserAvailable = false;
        core.state.browserFetchGeneration++;
        core.state.selectedSessionId = null;
        core.state.newConversation = false;
        core.state.afterSeq = -1;
        core.state.historyGeneration++;
        core.state.historyInFlight = null;
        core.state.historyHasMore = false;
        core.state.turnStatus = null;
        core.state.turnEndReasonKind = null;
        core.state.turnEndError = null;
        core.state.seenSeq.clear();
        core.state.historyEvents.clear();
        effects.resetConversationControls();
        effects.renderAttachmentDrafts();
        core.operation('');
    }
    function show(view) {
        const previousView = core.state.currentView;
        if (view !== previousView)
            effects.closeResourcePreview();
        effects.closeAccountMenu();
        effects.closeModelMenu();
        if (view !== 'assistant')
            effects.stopVoiceInput();
        if (view !== 'assistant' && previousView === 'assistant')
            core.cancelAttachmentUpload();
        if (previousView === 'memory' && view !== 'memory') {
            core.memory.viewGeneration++;
            core.closeMemoryDetail();
        }
        if (view === 'memory' && previousView !== 'memory')
            core.memory.viewGeneration++;
        if (previousView === 'account' && view !== 'account') {
            effects.stopCloudPairing();
            effects.resetOtherDeviceInstall();
            core.state.profileOperationGeneration++;
            core.state.profileSaving = false;
            core.state.avatarSelectionGeneration++;
            core.state.avatarChecking = false;
            effects.releaseAvatarUrl();
        }
        if (previousView !== view) {
            core.state.currentView = view;
            core.state.accountViewGeneration++;
            core.state.avatarGeneration++;
        }
        effects.paintScreen(view);
        if (view === 'assistant' && previousView !== 'assistant' && refreshSuspendedByView && core.state.csrfToken) {
            refreshSuspendedByView = false;
            effects.startAssistantRefresh?.();
            void core.refreshAssistantOverview?.();
            void core.refreshLiveConversation?.();
        }
    }
    return { polling, historyReadAllowed, historyReadResult, historyPollDelay, refreshConfiguration, acceptAccountChanges, canWaitForReply, replyWaitMilliseconds, foreground, refreshAssistantOverview, refreshConversationFacts, failureMessage, requestJson, accessApi, acceptSession, adoptNativeSession, accountToken, accountCurrent, setOnline, trackRequestState, operation, refreshStatus, refreshModels, stopAssistantRefresh, refreshLiveConversation, refreshAssistant, enterAssistant, load, clearSession, show };
};
