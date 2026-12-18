/* Named /personal/v1 data reads and writes for presentation components. */
globalThis.WeftUiCore.factories.client = (core) => {
    const write = (path, body, method = 'POST', options = {}) => core.accessApi(path, { method, protectedWrite: true, body, ...options });
    const authWrite = (path, body, method = 'POST') => core.api(path, { method, protectedWrite: true, body });
    let detailScope; const detailReads = new Map();
    function readTimelineDetail(sessionId, seq) {
        const scope = JSON.stringify([core.state.ownerId, core.state.identityGeneration, core.state.device?.id]);
        if (detailScope !== scope) { detailReads.clear(); detailScope = scope; }
        const key = JSON.stringify([sessionId, seq]);
        if (!detailReads.has(key)) {
            const read = core.accessApi(`/sessions/${encodeURIComponent(sessionId)}/events/${seq}/detail`);
            detailReads.set(key, read);
            read.catch(() => { if (detailReads.get(key) === read) detailReads.delete(key); });
        }
        return detailReads.get(key);
    }
    return {
        readTimelineOutput: (sessionId,seq,outputOffset) => core.accessApi(`/sessions/${encodeURIComponent(sessionId)}/events/${seq}/detail?outputOffset=${outputOffset}`),
        taskSourcePath: (taskId, snapshotId) => `/tasks/${encodeURIComponent(taskId)}/sources/${encodeURIComponent(snapshotId)}`,
        artifactPreviewPath: artifactId => `/artifacts/${encodeURIComponent(artifactId)}/preview`,
        artifactDownloadUrl: artifactId => `${core.accessBase}/artifacts/${encodeURIComponent(artifactId)}/download`,
        historyImageUrl: (sessionId, attachmentId) => `${core.accessBase}/sessions/${sessionId}/attachments/${attachmentId}`,
        stepImageUrl: (sessionId, seq) => `${core.accessBase}/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(String(seq))}/image`,
        readStepFile: (sessionId, seq, pathHint = '') => core.accessApi(`/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(String(seq))}/file${pathHint ? `?path=${encodeURIComponent(pathHint)}` : ''}`),
        sessionAttachmentUrl: (sessionId, attachmentId) => `${core.accessBase}/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`,
        syncAttachmentUrl: attachmentId => `${core.accessBase}/sync/attachments/${encodeURIComponent(attachmentId)}`,
        readHostStatus: () => core.accessApi('/status'),
        readMainChat: () => core.accessApi('/chats/main'),
        readChat: id => core.accessApi(`/chats/${encodeURIComponent(id)}`),
        readChatEvents: (id, params = {}, options) => core.accessApi(`/chats/${encodeURIComponent(id)}/events?${new URLSearchParams(params)}`, options),
        readChatChanges: (id, cursor, limit = 50, wait) => core.accessApi(`/chats/${encodeURIComponent(id)}/changes?${new URLSearchParams({ cursor, limit, ...(core.state.accountRevisionIdentity === core.state.identityGeneration && Number.isSafeInteger(core.state.accountRevision) ? { accountRevision:core.state.accountRevision } : {}),...(wait?{waitMs:wait.ms,liveRevision:wait.liveRevision}:{}) })}`,wait?{signal:wait.signal,timeoutMs:wait.ms+5000}:undefined),
        readChatDates: (id, from, to) => core.accessApi(`/chats/${encodeURIComponent(id)}/dates?${new URLSearchParams({ from, to })}`),
        locateChatDate: (id, date) => core.accessApi(`/chats/${encodeURIComponent(id)}/locate?${new URLSearchParams({ date })}`),
        searchChat: (id, params) => core.accessApi(`/chats/${encodeURIComponent(id)}/search?${new URLSearchParams(params)}`),
        createSideChat: body => write('/commands', { ...body, kind: 'session.side.create',
            ...(core.state.personalCapabilities?.creationReceipt === 1 ? { waitForReceipt: true } : {}) }, 'POST', { timeoutMs: 45000 }),
        readProfile: () => core.api('/me'),
        saveProfile: body => authWrite('/profile', body, 'PATCH'),
        readDevices: () => core.api('/devices'),
        readDeviceSync: () => core.accessApi('/devices/sync'),
        renameDevice: (id, name) => authWrite(`/devices/${encodeURIComponent(id)}`, { name }, 'PATCH'),
        revokeDevice: id => authWrite(`/devices/${encodeURIComponent(id)}`, undefined, 'DELETE'),
        readPendingDevices: () => core.accessApi('/cloud/devices/pending'),
        decideDevice: (id, decision) => write(`/cloud/devices/${encodeURIComponent(id)}/decision`, { decision }),
        readAccountModels: () => core.accessApi('/account/models'),
        saveAccountModel: (editing, body) => write(editing ? `/account/models/${encodeURIComponent(editing.id)}` : '/account/models', body, editing ? 'PATCH' : 'POST'),
        readProjects: () => core.accessApi('/projects'),
        ensureDefaultWorkspace: () => write('/projects/ensure-default', {}),
        registerProject: body => write('/projects', body),
        revokeProject: (id, requestId) => write(`/projects/${encodeURIComponent(id)}/revoke`, { requestId }),
        readBrowserWorkspace: () => core.accessApi('/workspaces/browser'),
        readDefaultApprovalMode: () => core.accessApi('/settings/approvals'),
        saveDefaultApprovalMode: mode => write('/settings/approvals', { mode }, 'PATCH'),
        checkModelConnection: body => write('/account/models/check', body),
        saveDefaultModel: async defaultModelProfileId => { const settings = await write('/settings/models', { defaultModelProfileId }, 'PATCH'); core.state.modelSettings = settings; return settings; },
        saveBackgroundModel: backgroundModelProfileId => write('/settings/models', { backgroundModelProfileId }, 'PATCH'),
        restartService: key => write(`/system/${key}/restart`, {}, 'POST', { timeoutMs: 360000 }),
        readCommand: id => core.accessApi(`/commands/${encodeURIComponent(id)}`),
        logout: () => authWrite('/logout'),
        changePassword: (currentPassword, newPassword) => authWrite('/change-password', { currentPassword, newPassword }),
        readMemoryPage: params => core.memoryRequest(`/items?${params}`),
        readMemoryItem: (kind, id) => core.memoryRequest(`/items/${kind}/${core.memoryPathId(id)}`),
        readMemorySources: (kind, id) => core.memoryRequest(`/items/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/sources`),
        readForgetPreview: (kind, id) => core.memoryRequest(`/${kind === 'evidence' ? 'evidence' : `items/${kind}`}/${core.memoryPathId(id)}/forget-preview`),
        requestMemoryCleanup: requestId => core.memoryRequest(`/commands/by-request/${encodeURIComponent(requestId)}/retry-cleanup`, { method: 'POST', body: {} }),
        submitMemoryCommand: (selected, operation, body) => core.memoryRequest(`/items/${selected.kind}/${core.memoryPathId(selected.id)}${operation === 'delete' ? '' : `/${operation}`}`, { method: operation === 'delete' ? 'DELETE' : 'POST', body }),
        readResource: path => core.accessApi(path),
        stopTask: (taskId, requestId) => core.accessApi(`/tasks/${encodeURIComponent(taskId)}/stop`, { method: 'POST', body: JSON.stringify({ requestId }) }),
        readTimelineDetail,
        writePhoneEvents: events => write('/sync/events', { events }),
        readPhoneEvents: afterSeq => core.accessApi(`/sync/events?afterSeq=${afterSeq}&limit=100`),
        readPhoneBridgeStatus: () => core.accessApi('/phone-bridge/status'),
        invokePhoneBridge: (action, args = {}, deviceId = null) =>
            write('/phone-bridge/invoke', { action, args, ...(deviceId ? { deviceId } : {}) }, 'POST', { timeoutMs: 30000 }),
    };
};
