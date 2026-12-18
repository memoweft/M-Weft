/** Thin host callbacks for the authenticated personal access service. */
import { checkModelConnection, canonicalProviderModelId } from './model-connection-check.mjs'
import { discoverOpenAICompatibleModels, openAICompatibleEndpoint } from './openai-compatible-client.ts'
import { modelTierFor } from './model-tier.ts'
import { modelRouteFingerprint } from './model-route-fingerprint.mjs'
import { reasoningCapability, modelReasoning } from './model-reasoning.mjs'
import { anthropicCompletionBody, openAIAnthropicResponse } from './anthropic-compatible-client.mjs';
import { queryServiceCatalog } from './model-service-catalog.mjs';
import { selfHostedEndpointId } from './background-model-selection.mjs';
import path from 'node:path'
import { mkdir, rm, cp, access } from 'node:fs/promises'
import { sessionWorkspace } from './personal-access/session-workspace.mjs'
import { removeAccountPath } from './personal-data/paths.mjs';
import { fetchRuntimeWithCookie } from './host-mode.mjs';
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/
const fail = (code) => { const error = new Error(code); error.code = code; throw error }

export function createPersonalAccessBackend({ currentOrigin, referenceScan, profiles, hasCredential,
  routeForProfile, listSessions, resolveSession, ensureKnownSession, gateway, queue, bindSession,
  sessionQueue = (sessionId, work) => queue(work),
  credentialForProfile = null, modelFetch = async (url, { onStart, priority, ...options }) => { await onStart?.(); return fetch(url, options); }, processingStatus = async () => null,
  prepareModelReasoning = null,
  reasoningSettings = null,
  sessionProfileId = null,
  sessionProfileIds = null,
  unbindSession = () => {},
  hostOwnerId = () => null, getRuntimeId = () => null,
  ownerForSession = () => null,
  modelAllowed = () => true,
  moduleStatus = () => ({}),
  desktopTask = null, taskStop = null, toolResultProof = null, replyEvidence = null,
  sessionWorkspaceRoot = null,
  naturalLanguageDesktopReady = () => false,
  naturalLanguageDesktopVerified = () => false, inferenceVerified = () => false,
  onQuestionDiagnostic = null }) {
  const requireRuntime = () => { if (!currentOrigin()) fail('RUNTIME_UNAVAILABLE') }
  const captureQuestionRuntime = () => {
    const runtimeId = getRuntimeId(), origin = currentOrigin();
    if (!origin || typeof runtimeId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(runtimeId)) fail('RUNTIME_UNAVAILABLE');
    return { runtimeId, origin };
  }
  const requireQuestionRuntime = snapshot => {
    if (getRuntimeId() !== snapshot.runtimeId || currentOrigin() !== snapshot.origin) fail('RUNTIME_UNAVAILABLE');
  }
  const presetForOwner = (ownerId) => {
    const originalOwner = hostOwnerId()
    if (originalOwner === null) return 'personal-remote' // Standalone backend fixtures.
    if (typeof ownerId !== 'string' || !ownerId) fail('SESSION_UNAVAILABLE')
    return ownerId === originalOwner ? 'personal-remote' : 'personal-shared-chat'
  }
  const modelProfile = (id) => {
    const profile = profiles().find((item) => item.id === id)
    if (!profile || !profile.model || !hasCredential(profile)) fail('MODEL_UNAVAILABLE')
    return profile
  }
  const requireModelAllowed = (ownerId, profileId, usage = 'bound') => {
    if (modelAllowed(ownerId, profileId, usage) !== true) fail('MODEL_UNAVAILABLE')
  }
  const requireCatalogRoute = async (profile) => {
    const route = routeForProfile(profile.id)
    let catalog
    try { catalog = await gateway('/models') } catch { fail('MODEL_UNAVAILABLE') }
    const found = Array.isArray(catalog?.groups) && catalog.groups.find((group) =>
      group?.id === route.provider && Array.isArray(group.models) &&
      group.models.some((model) => model?.id === profile.model))?.models.find(model => model.id === profile.model)
    if (!found) fail('MODEL_UNAVAILABLE')
    return found
  }
  // stageOneGateway preserves native errors inside BACKEND_UNAVAILABLE. Only
  // an explicit missing-session answer permits creation; transport/5xx errors
  // must retain their unavailability rather than masquerading as missing data.
  const readSession = async (id, optional = false) => {
    try { return await gateway(`/sessions/${encodeURIComponent(id)}`) }
    catch (error) {
      const missing = error?.code === 'session-not-found' || error?.code === 'SESSION_UNAVAILABLE'
        || error?.nativeStatus === 404 && error?.nativeCode === 'session-not-found';
      if (!missing) throw error;
      if (optional) return null;
      fail('SESSION_UNAVAILABLE');
    }
  }
  const requireSessionRecord = async (id, ownerId, optional = false) => {
    if (typeof id !== 'string' || !idPattern.test(id)) fail('SESSION_UNAVAILABLE')
    const current = await readSession(id, optional)
    if (!current && optional) return null;
    if (current?.sessionId !== id) fail('SESSION_UNAVAILABLE')
    if (current.agentPreset !== presetForOwner(ownerId)) fail('SESSION_READ_ONLY')
    return current;
  }
  const requireSession = async (id, ownerId) => {
    const current = await requireSessionRecord(id, ownerId)
    try { return await resolveSession(id, { items: [current] }) }
    catch { fail('SESSION_UNAVAILABLE') }
  }
  const describeItem = async (item, sessionSnapshot, bindings) => {
    const sessionId = item.sessionId
    let modelProfileId = null
    // Sidebar projection uses the durable binding. Sending still resolves and
    // verifies the native route in requireSession/ensureKnownSession.
    try { modelProfileId = bindings ? bindings[sessionId] ?? null : sessionProfileId ? sessionProfileId(sessionId) : (await resolveSession(sessionId, sessionSnapshot))?.profile?.id ?? null } catch { /* History may remain readable. */ }
    return { sessionId, title: typeof item.title === 'string' ? item.title : '新对话',
      running: item.running === true, agentPreset: item.agentPreset ?? null,
      modelProfileId, ...(item.contextUsage ? {contextUsage: item.contextUsage} : {}),
      ...(item.running === true ? { processing: await processingStatus(sessionId) } : {}) }
  }
  return {
    async listSlashCommands({sessionId,ownerId}) {
      requireRuntime();await requireSession(sessionId,ownerId);
      return gateway(`/sessions/${encodeURIComponent(sessionId)}/slash-commands`);
    },
    async executeSlashCommand({sessionId,ownerId,line}) {
      requireRuntime();await requireSession(sessionId,ownerId);
      return gateway(`/sessions/${encodeURIComponent(sessionId)}/slash-commands`,{method:'POST',body:JSON.stringify({line})});
    },
    async speechStatus() {
      requireRuntime();
      return gateway('/speech/status');
    },
    async speechPrepare(payload = {}) {
      requireRuntime();
      return gateway('/speech/prepare', { method: 'POST', body: JSON.stringify(payload) });
    },
    async speechTranscribe(payload = {}) {
      requireRuntime();
      return gateway('/speech/transcribe', { method: 'POST', body: JSON.stringify(payload), timeoutMs: 130_000 });
    },
    async getStatus() {
      const running = Boolean(currentOrigin())
      let chat = false
      if (running) {
        const candidates = profiles().filter((profile) => profile.model && hasCredential(profile))
        if (candidates.length) {
          try {
            const catalog = await gateway('/models')
            chat = Array.isArray(catalog?.groups) && candidates.some((profile) =>
              catalog.groups.some((group) => group?.id === routeForProfile(profile.id).provider &&
                Array.isArray(group.models) && group.models.some((model) => model?.id === profile.model)))
          } catch { chat = false }
        }
      }
      let desktop = false
      if (running && desktopTask) {
        try { await desktopTask.preflight('notepad'); desktop = true } catch { /* capability unavailable */ }
      }
      return { runtime: running ? 'ready' : 'unavailable', referenceScan: referenceScan().state,
        modules: moduleStatus(),
        capabilities: {
          chat: { available: chat, inferenceVerified: chat && inferenceVerified(),
            ...(!chat ? { reasonCode: running ? 'MODEL_UNAVAILABLE' : 'RUNTIME_UNAVAILABLE' }
              : !inferenceVerified() ? { reasonCode: 'INFERENCE_UNVERIFIED' } : {}) },
          desktopOpenApp: { available: desktop, appIds: desktop ? ['notepad'] : [],
            ...(!desktop ? { reasonCode: 'CAPABILITY_UNAVAILABLE' } : {}) },
          naturalLanguageDesktop: { available: chat && desktop && naturalLanguageDesktopReady(),
            inferenceVerified: naturalLanguageDesktopVerified(),
            ...(!(chat && desktop && naturalLanguageDesktopReady()) ? { reasonCode: 'CAPABILITY_UNAVAILABLE' } : {}) },
        } }
    },
    listModels() {
      const project = (settings = {}) => {
      const capability = profile => {
        const model = settings[routeForProfile?.(profile.id)?.provider]?.models?.find(row => row.id === profile.model);
        return model?.reasoningEfforts !== undefined ? {supported:!!model.reasoningEfforts?.high,
          ...(model.reasoningEfforts?.high ? {effort:'high',...(profile.deepThinking?.type ? {type:profile.deepThinking.type} : {})} : {})} : reasoningCapability(profile);
      };
      return profiles().map((profile) => ({ id: profile.id, name: profile.name, model: profile.model,
      configured: hasCredential(profile), source: 'host', deepThinking: capability(profile),
      routeFingerprint: (() => { try { return modelRouteFingerprint(
        openAICompatibleEndpoint(profile.baseUrl, 'chat/completions').href, profile.model) }
      catch { return null } })(),
      modelTier: profile.modelTier ?? 'auto', sourceKind: modelTierFor(profile),
      ...(selfHostedEndpointId(profile.baseUrl) ? { selfHostedEndpointId: selfHostedEndpointId(profile.baseUrl) } : {}),
      location: modelTierFor(profile) === 'cloud' ? 'cloud' : ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(profile.baseUrl).hostname) ? 'computer' : 'lan' })) };
      return reasoningSettings && currentOrigin() ? Promise.resolve().then(reasoningSettings).then(project, () => project()) : project();
    },
    async verifyModelProfile(profileId, ownerId) {
      requireModelAllowed(ownerId, profileId, 'new')
      const profile = modelProfile(profileId)
      if (typeof credentialForProfile !== 'function') fail('MODEL_UNAVAILABLE')
      const apiKey = credentialForProfile(profile)
      if (!apiKey) fail('MODEL_UNAVAILABLE')
      if (profile.interfaceType === 'anthropic') {
        const result = await queryServiceCatalog({ baseUrl: profile.baseUrl, apiKey, interfaceType: 'anthropic', fetchImpl: modelFetch });
        return { configured: true, reachable: !['offline', 'unchecked'].includes(result.status), modelListed: result.models.some(row => row.modelId === profile.model),
          inferenceVerified: false, authentication: result.status === 'authentication_failed' ? 'rejected' : result.status === 'available' ? 'accepted' : 'unchecked',
          address: result.status === 'offline' ? 'unreachable' : 'reachable', catalog: result.status === 'available' ? 'available' : result.status === 'unsupported' ? 'unsupported' : 'failed', httpStatus: result.httpStatus };
      }
      return checkModelConnection({ baseUrl: profile.baseUrl, modelId: profile.model, apiKey, fetchImpl: modelFetch })
    },
    resolveModelEndpoint(profileId, ownerId) {
      if (!profileId) return null
      try {
        requireModelAllowed(ownerId, profileId, 'new')
        const profile = modelProfile(profileId)
        if (!profile || profile.interfaceType === 'anthropic' || typeof credentialForProfile !== 'function') return null
        const apiKey = credentialForProfile(profile) || ''
        const modelLower = String(profile.model || '').toLowerCase()
        const textOnly = /(?:deepseek-chat|deepseek-reasoner|deepseek-v3|deepseek-r1)/.test(modelLower)
          && !modelLower.includes('vl') && !modelLower.includes('vision')
        return {
          profileId: profile.id,
          baseUrl: profile.baseUrl,
          model: profile.model,
          apiKey,
          supportsVision: !textOnly,
        }
      } catch {
        return null
      }
    },
    async modelCompletion({ profileId, body, signal, ownerId, priority, purpose, onStart }) {
      requireModelAllowed(ownerId, profileId, 'new')
      const profile = modelProfile(profileId)
      if (body.model !== profile.model || typeof credentialForProfile !== 'function') fail('MODEL_UNAVAILABLE')
      const apiKey = credentialForProfile(profile)
      if (!apiKey) fail('MODEL_UNAVAILABLE')
      requireModelAllowed(ownerId, profileId, 'new')
      if (profile.interfaceType === 'anthropic') {
        const response = await modelFetch(openAICompatibleEndpoint(profile.baseUrl, 'messages'), {
          method: 'POST', redirect: 'error', signal, ...(priority ? { priority } : {}), ...(onStart ? { onStart } : {}),
          headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }, body: JSON.stringify(anthropicCompletionBody(body)),
        });
        return openAIAnthropicResponse(response, body.stream === true);
      }
      let declaredEfforts;
      if (priority === 'suggestion' && modelReasoning(profile)?.compat?.thinkingFormat === 'openai' && reasoningSettings && currentOrigin()) {
        signal?.throwIfAborted();
        const settings = await reasoningSettings(), route = routeForProfile(profile.id);
        declaredEfforts = settings[route.provider]?.models?.find(row => row.id === profile.model)?.reasoningEfforts;
        signal?.throwIfAborted();
      }
      return modelFetch(openAICompatibleEndpoint(profile.baseUrl, 'chat/completions'), {
        method: 'POST', redirect: 'error', signal,
        ...(priority ? { priority } : {}), ...(onStart ? { onStart } : {}),
        headers: { 'content-type': 'application/json', accept: body.stream ? 'text/event-stream' : 'application/json',
          authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ ...(priority === 'suggestion' || ['second-opinion','health-insight'].includes(purpose) ? suggestionCompletionBody(profile, body, declaredEfforts) : body), model: canonicalProviderModelId(profile.baseUrl, body.model) }),
      })
    },
    async preflight(command) {
      requireRuntime()
      const preset = presetForOwner(command?.ownerId)
      if (command?.kind === 'session.create') {
        requireModelAllowed(command.ownerId, command.modelProfileId, 'new')
        await requireCatalogRoute(modelProfile(command.modelProfileId))
      }
      else if (command?.kind === 'desktop.open_app') {
        if (preset !== 'personal-remote') fail('CAPABILITY_UNAVAILABLE')
        if (command.appId !== 'notepad' || !desktopTask) fail('CAPABILITY_UNAVAILABLE')
        await desktopTask.preflight(command.appId)
      }
      else if (command?.kind === 'desktop.write_artifact') {
        if (preset !== 'personal-remote') fail('CAPABILITY_UNAVAILABLE')
        await requireSession(command.sessionId, command.ownerId)
      }
      else if (command?.kind === 'session.message') {
        if (command.mode !== undefined && !['queue', 'steer'].includes(command.mode)) fail('INVALID_COMMAND')
        const session = await requireSession(command.sessionId, command.ownerId)
        requireModelAllowed(command.ownerId, session.profile?.id)
        await requireCatalogRoute(session.profile)
        if (command.modelProfileId && session.profile?.id !== command.modelProfileId) fail('MODEL_UNAVAILABLE')
      } else if (command?.kind === 'session.cancel') {
        const listed = await listSessions().catch(() => { fail('SESSION_UNAVAILABLE') })
        if (!listed?.items?.some((item) => item.sessionId === command.sessionId)) fail('SESSION_UNAVAILABLE')
      } else fail('INVALID_COMMAND')
      return { ok: true }
    },
    async createSession({ sessionId, modelProfileId, ownerId, project, title, workspaceChatId, deepThinking }) {
      requireRuntime()
      if (typeof sessionId !== 'string' || !idPattern.test(sessionId)) fail('SESSION_UNAVAILABLE')
      const preset = presetForOwner(ownerId)
      return sessionQueue(sessionId, async () => {
        requireModelAllowed(ownerId, modelProfileId, 'new')
        const profile = modelProfile(modelProfileId)
        const nativeModel = await requireCatalogRoute(profile)
        let initialReasoningEffort = profile.reasoningEffort && profile.reasoningEffort !== 'off' ? profile.reasoningEffort : undefined
        if (deepThinking === true && (reasoningCapability(profile).supported || nativeModel?.reasoning?.efforts?.some(row => row.id === 'high'))) {
          if (prepareModelReasoning) await prepareModelReasoning(profile).catch(() => false)
          initialReasoningEffort = 'high'
        }
        const cwd = project?.rootPath ?? (sessionWorkspaceRoot
          ? sessionWorkspace(sessionWorkspaceRoot, ownerId ?? 'fixture', workspaceChatId ?? sessionId) : undefined)
        if (cwd && !project) await mkdir(cwd, { recursive: true, mode: 0o700 })
        const exists = workspaceChatId && (await readSession(sessionId, true))?.sessionId === sessionId;
        const created = exists ? { sessionId } : await gateway('/sessions', { method: 'POST',
          body: JSON.stringify({ sessionId, agentPreset: preset, ...(cwd ? { cwd } : {}) }) })
        if (created?.sessionId !== sessionId) fail('SESSION_UNAVAILABLE')
        const current = await readSession(sessionId)
        if (current?.sessionId !== sessionId || current.agentPreset !== preset) {
          fail('SESSION_READ_ONLY')
        }
        bindSession(sessionId, profile.id)
        const route = routeForProfile(profile.id)
        await gateway(`/sessions/${encodeURIComponent(sessionId)}/models`, { method: 'PUT',
          body: JSON.stringify({ provider: route.provider, model: profile.model,
            ...(initialReasoningEffort ? { reasoningEffort: initialReasoningEffort } : {}) }) })
        if (title) await gateway(`/sessions/${encodeURIComponent(sessionId)}/rename`, { method: 'POST', body: JSON.stringify({ title }) })
        return { sessionId }
      })
    },
    async selectSessionModel({ sessionId, ownerId, modelProfileId }) {
      requireRuntime();
      return queue(async () => {
        await requireSession(sessionId, ownerId);
        requireModelAllowed(ownerId, modelProfileId, 'new');
        const current = await readSession(sessionId);
        if (current.running === true) return { pending: true };
        const profile = modelProfile(modelProfileId); await requireCatalogRoute(profile);
        // A route registration can restart the shared runtime. Reading native
        // models resumes its handle, but the gateway's writable session record
        // is re-established only by the supported resume path.
        await ensureKnownSession(sessionId);
        if ((await readSession(sessionId)).running === true) return { pending: true };
        const route = routeForProfile(profile.id);
        await gateway(`/sessions/${encodeURIComponent(sessionId)}/models`, { method: 'PUT',
          body: JSON.stringify({ provider: route.provider, model: profile.model }) });
        bindSession(sessionId, profile.id);
        return { modelProfileId: profile.id };
      });
    },
    async adoptSession({ sessionId, ownerId, modelProfileId, title }) {
      requireRuntime();
      return sessionQueue(sessionId, async () => {
        await requireSessionRecord(sessionId, ownerId);
        requireModelAllowed(ownerId, modelProfileId, 'new');
        const profile = modelProfile(modelProfileId);
        await requireCatalogRoute(profile);
        bindSession(sessionId, profile.id);
        await gateway(`/sessions/${encodeURIComponent(sessionId)}/resume`, { method: 'POST', body: '{}' });
        const route = routeForProfile(profile.id);
        await gateway(`/sessions/${encodeURIComponent(sessionId)}/models`, { method: 'PUT',
          body: JSON.stringify({ provider: route.provider, model: profile.model }) });
        if (title) await gateway(`/sessions/${encodeURIComponent(sessionId)}/rename`, { method: 'POST', body: JSON.stringify({ title }) }).catch(() => {});
        return { sessionId, modelProfileId: profile.id };
      });
    },
    async renameSession({ sessionId, ownerId, title }) {
      await requireSession(sessionId, ownerId)
      return gateway(`/sessions/${encodeURIComponent(sessionId)}/rename`, { method: 'POST', body: JSON.stringify({ title }) })
    },
    async installChatHandoff({ sessionId, ownerId, handoff }) {
      await requireSession(sessionId, ownerId);
      return gateway(`/sessions/${encodeURIComponent(sessionId)}/chat-handoff`, { method: 'POST', body: JSON.stringify({ action: 'install', handoff }) });
    },
    async forkSession({ sessionId, ownerId, childId, modelProfileId, title: sourceTitle, beforeSeq }) {
      requireRuntime()
      const source = await requireSession(sessionId, ownerId)
      const profile = modelProfile(modelProfileId ?? source.profile.id)
      requireModelAllowed(ownerId, profile.id, 'new')
      const cwd = sessionWorkspace(sessionWorkspaceRoot, ownerId ?? 'fixture', childId)
      const sourceCwd = sessionWorkspace(sessionWorkspaceRoot, ownerId ?? 'fixture', sessionId)
      await mkdir(cwd, { recursive: true, mode: 0o700 })
      try {
        try { await access(sourceCwd); await cp(sourceCwd, cwd, { recursive: true }) } catch (error) { if (error.code !== 'ENOENT') throw error }
        const result = await gateway(`/sessions/${encodeURIComponent(sessionId)}/fork`, { method: 'POST', body: JSON.stringify({ sessionId: childId, cwd, copyWorkspace: false, ...(beforeSeq !== undefined ? { beforeSeq } : {}) }) })
        if (result.sessionId !== childId) fail('SESSION_UNAVAILABLE')
        bindSession(childId, profile.id)
        const route = routeForProfile(profile.id)
        await gateway(`/sessions/${encodeURIComponent(childId)}/models`, { method: 'PUT', body: JSON.stringify({ provider: route.provider, model: profile.model }) })
        const title = `${(sourceTitle || (await this.describeSession(sessionId)).title).slice(0, 252)}（分叉）`
        const accepted = await gateway(`/sessions/${encodeURIComponent(childId)}/rename`, { method: 'POST', body: JSON.stringify({ title }) })
        return { ...result, title: accepted.title, modelProfileId: profile.id }
      } catch (error) {
        await gateway(`/sessions/${encodeURIComponent(childId)}`, { method: 'DELETE', body: '{}' }).catch(() => {})
        await rm(cwd, { recursive: true, force: true }); throw error
      }
    },
    async cleanupMemoryCopies({ sessionId, sourceTexts = [], affectedIds = [], deleteConversationSnippets = false, scheduleIds = [], goalIds = [], prepareOnly = false, snippetTargets }) {
      requireRuntime()
      const listed = await listSessions()
      if (!listed?.items?.some(item => item.sessionId === sessionId)) return { cleaned: true, changed: false, snippetsVerified: true, snippetTargets: [] }
      return gateway(`/sessions/${encodeURIComponent(sessionId)}/memory-cleanup`, { method: 'POST',
        body: JSON.stringify({ sourceTexts, deleteConversationSnippets, scheduleIds, goalIds, prepareOnly, snippetTargets, ...(affectedIds.length ? {affectedIds} : {}) }) })
    },
    accountWorkspaceRoot(ownerId) { return sessionWorkspaceRoot ? sessionWorkspace(sessionWorkspaceRoot, ownerId, 'account').replace(/[\\/]account$/, '') : null; },
    async sessionStorage({ sessionId, ownerId }) {
      await requireSession(sessionId, ownerId);
      return gateway(`/sessions/${encodeURIComponent(sessionId)}/storage`);
    },
    async deleteSession({ sessionId, ownerId }) {
      requireRuntime()
      const listed = await listSessions()
      if (listed?.items?.some(item => item.sessionId === sessionId)) {
        const result = await gateway(`/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', body: '{}' })
        if (result?.deleted !== true) fail('SESSION_UNAVAILABLE')
      }
      if (sessionWorkspaceRoot) await removeAccountPath(this.accountWorkspaceRoot(ownerId ?? 'fixture'), sessionWorkspace(sessionWorkspaceRoot, ownerId ?? 'fixture', sessionId));
      // Older releases used a session-only directory. It is owned by this exact
      // UUID session, and is never a project or a user-selected working folder.
      if (sessionWorkspaceRoot && /^session-[A-Za-z0-9_-]+$/.test(sessionId)) {
        const legacy = path.join(sessionWorkspaceRoot, sessionId);
        await removeAccountPath(legacy, legacy);
      }
      await unbindSession(sessionId);
      return { deleted: true }
    },
    async schedules({ sessionId, ownerId, ...input }) {
      requireRuntime()
      if (['forget','erase'].includes(input.action)) {
        if (!await requireSessionRecord(sessionId, ownerId, true)) return {ok:true,removedNativeIds:[]};
      } else await requireSession(sessionId, ownerId)
      const response = await fetchRuntimeWithCookie(currentOrigin(), `/weftmate/schedules/${encodeURIComponent(sessionId)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
      const value = await response.json()
      if (!response.ok) throw Object.assign(new Error(value.error ?? 'BACKEND_UNAVAILABLE'), { code: value.error, status: response.status })
      return value
    },
    async goals({ sessionId, ownerId, ...input }) {
      requireRuntime();
      if (['forget','erase'].includes(input.action)) {
        if (!await requireSessionRecord(sessionId, ownerId, true)) return {cleared:true,clearedGoalIds:[]};
      } else await requireSession(sessionId, ownerId);
      const response = await fetchRuntimeWithCookie(currentOrigin(), `/weftmate/goals/${encodeURIComponent(sessionId)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
      const value = await response.json();
      if (!response.ok) throw Object.assign(new Error(value.error ?? 'BACKEND_UNAVAILABLE'), { code: value.error, status: response.status });
      return value;
    },
    async scheduleNotificationSources(sessionIds) {
      requireRuntime()
      const sources = new Set()
      // The private schedules endpoint accepts at most 32 KiB per request.
      for (let offset = 0; offset < sessionIds.length; offset += 128) {
        const batch = sessionIds.slice(offset, offset + 128)
        const response = await fetchRuntimeWithCookie(currentOrigin(), '/weftmate/schedules/notifications/sources', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionIds: batch })
        })
        if (!response.ok) fail('BACKEND_UNAVAILABLE')
        const { sessionIds: recorded } = await response.json()
        if (!Array.isArray(recorded) || recorded.some(id => !batch.includes(id))) fail('BACKEND_UNAVAILABLE')
        for (const id of recorded) sources.add(id)
      }
      return sources
    },
    async restoreSchedules(sessionIds) {
      if (!sessionIds.length) return
      requireRuntime()
      const response = await fetchRuntimeWithCookie(currentOrigin(), '/weftmate/schedules/restore', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionIds }) })
      if (!response.ok) fail('BACKEND_UNAVAILABLE')
    },
    /** Errors before the prompt carry `beforeSend`: nothing reached the model. */
    async sendMessage({ sessionId, text, mode = 'queue', ownerId, attachments = [], deepThinking, thinkingEffort, modelProfileId }) {
      const beforeSend = (error) => { throw Object.assign(error, { beforeSend: true }) }
      try {
        requireRuntime()
        if (typeof text !== 'string' || (!text.trim() && attachments.length === 0) || text.length > 65_536 ||
            !['queue', 'steer'].includes(mode) || !Array.isArray(attachments) || attachments.length > 4 ||
            attachments.some((item) => typeof item?.data !== 'string' || typeof item?.name !== 'string' ||
              !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(item?.contentType))) fail('INVALID_COMMAND')
      } catch (error) { beforeSend(error) }
      return sessionQueue(sessionId, async () => {
        let session
        try {
          session = await requireSession(sessionId, ownerId)
          if (modelProfileId && session.profile?.id !== modelProfileId) fail('MODEL_UNAVAILABLE')
          const nativeModel = await requireCatalogRoute(session.profile)
          // ensureKnownSession resumes the native session; it needs no second resume.
          try { await ensureKnownSession(sessionId, session) }
          catch (error) { fail(error?.code === 'session-model-ownership-unknown' ? 'MODEL_ROUTE_BLOCKED' : 'SESSION_UNAVAILABLE') }
          if (deepThinking === true && (reasoningCapability(session.profile).supported || nativeModel?.reasoning?.efforts?.some(row => row.id === 'high'))) {
            if (prepareModelReasoning && !await prepareModelReasoning(session.profile)) fail('MODEL_UNAVAILABLE');
          }
          requireModelAllowed(ownerId, session.profile?.id)
        } catch (error) { beforeSend(error) }
        const content = attachments.length ? [
          ...(text ? [{ type: 'text', text }] : []),
          ...attachments.map((item) => ({ type: 'image', mediaType: item.contentType,
            data: item.data, name: item.name })),
        ] : text
        const result = await gateway(`/sessions/${encodeURIComponent(sessionId)}/messages`, { method: 'POST',
          body: JSON.stringify({ content, mode,
            ...(typeof deepThinking === 'boolean' ? { deepThinking } : {}),
            ...(typeof thinkingEffort === 'string' ? { thinkingEffort } : {}) }) })
        return { accepted: result?.accepted === true,
          ...(result?.rejected === true && result?.errorCode === 'IMAGE_REJECTED'
            ? { rejected: true, errorCode: 'IMAGE_REJECTED',
              ...(typeof result.imageReasonCode === 'string' ? { imageReasonCode: result.imageReasonCode } : {}) } : {}),
          ...(result?.receiptId ? { receiptId: result.receiptId } : {}),
          ...(result?.steeredReceiptId ? { steeredReceiptId: result.steeredReceiptId } : {}) }
      })
    },
    async readAttachment({ sessionId, attachmentId, ownerId }) {
      requireRuntime()
      await requireSession(sessionId, ownerId)
      if (typeof attachmentId !== 'string' || !idPattern.test(attachmentId)) fail('INVALID_COMMAND')
      await gateway(`/sessions/${encodeURIComponent(sessionId)}/resume`, { method: 'POST', body: '{}' })
      const result = await gateway(`/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`)
      const ref = result?.attachment
      const data = result?.data
      if (typeof data !== 'string' || data.length > 7_000_000 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(data) ||
          !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(ref?.mediaType)) fail('BACKEND_UNAVAILABLE')
      const bytes = Buffer.from(data, 'base64')
      if (bytes.length < 1 || bytes.length > 5 * 1024 * 1024 || bytes.toString('base64') !== data) fail('BACKEND_UNAVAILABLE')
      return { contentType: ref.mediaType, bytes }
    },
    async cancelSession({ sessionId }) {
      requireRuntime()
      return sessionQueue(sessionId, async () => {
        const listed = await listSessions()
        if (!listed?.items?.some((item) => item.sessionId === sessionId)) fail('SESSION_UNAVAILABLE')
        const result = await gateway(`/sessions/${encodeURIComponent(sessionId)}/cancel`, { method: 'POST', body: '{}' })
        return { accepted: result?.accepted === true }
      })
    },
    async stopTask({ sessionId, ownerId, requestId, receiptIds, queuedOnly }) {
      requireRuntime()
      if (typeof taskStop !== 'function') fail('CAPABILITY_UNAVAILABLE')
      if (hostOwnerId() !== null && ownerId !== hostOwnerId()) fail('SESSION_READ_ONLY')
      if (typeof requestId !== 'string' || !idPattern.test(requestId) ||
          !Array.isArray(receiptIds) || receiptIds.length < 1 || receiptIds.length > 16 ||
          new Set(receiptIds).size !== receiptIds.length ||
          receiptIds.some((value) => typeof value !== 'string' || !idPattern.test(value))) fail('INVALID_COMMAND')
      await requireSession(sessionId, ownerId)
      const result = await taskStop({ sessionId, requestId, receiptIds, ...(queuedOnly ? { queuedOnly: true } : {}) })
      if (!Array.isArray(result?.outcomes) || result.outcomes.length !== receiptIds.length ||
          new Set(result.outcomes.map((item) => item?.receiptId)).size !== receiptIds.length ||
          result.outcomes.some((item) => !receiptIds.includes(item?.receiptId) ||
            !['cancel_requested', 'queue_removed', 'unconfirmed'].includes(item?.status))) fail('BACKEND_UNAVAILABLE')
      return result
    },
    async verifyToolResult({ sessionId, turn, readCallId, snapshotId, sourceReceiptId, beforeCallId,
      readTool = 'personal_read_project_file', beforeTool = 'personal_save_document' }) {
      requireRuntime()
      if (typeof toolResultProof !== 'function') return false
      if (typeof sessionId !== 'string' || !idPattern.test(sessionId) ||
          !Number.isSafeInteger(turn) || turn < 1 ||
          [readCallId, sourceReceiptId, beforeCallId].some((id) =>
            typeof id !== 'string' || !idPattern.test(id)) ||
          typeof snapshotId !== 'string' || !idPattern.test(snapshotId) ||
          !['personal_read_project_file', 'personal_browser_open', 'personal_browser_follow',
            'personal_browser_read_segment'].includes(readTool) ||
          !['personal_save_document', 'personal_browser_follow',
            'personal_browser_read_segment'].includes(beforeTool) ||
          readCallId === beforeCallId) return false
      try {
        await requireSession(sessionId, hostOwnerId())
        return await toolResultProof({ sessionId, turn, readCallId, snapshotId,
          sourceReceiptId, beforeCallId, readTool, beforeTool }) === true
      } catch { return false }
    },
    async listUserQuestions({ sessionId, ownerId, modelProfileId }) {
      const runtime = captureQuestionRuntime();
      if (hostOwnerId() !== null && ownerId !== hostOwnerId()) fail('SESSION_READ_ONLY');
      const session = await requireSession(sessionId, ownerId);
      requireQuestionRuntime(runtime);
      requireModelAllowed(ownerId, session.profile?.id);
      if (modelProfileId !== undefined && session.profile?.id !== modelProfileId) fail('MODEL_UNAVAILABLE');
      const page = await gateway(`/sessions/${encodeURIComponent(sessionId)}/questions`);
      requireQuestionRuntime(runtime);
      if (!Array.isArray(page?.questions)) fail('BACKEND_UNAVAILABLE');
      const notReady = page.questions.filter(row => row && row.sourceReady !== true).length;
      if (notReady > 0) onQuestionDiagnostic?.({ stage: 'list_not_ready', sessionId, count: page.questions.length, readyCount: page.questions.length - notReady });
      return { runtimeId: runtime.runtimeId, questions: page.questions };
    },
    onQuestionDiagnostic,
    async respondUserQuestion({ ownerId, runtimeId, sessionId, questionRpcId, answer, modelProfileId }) {
      const runtime = captureQuestionRuntime();
      if (runtimeId !== runtime.runtimeId) fail('RUNTIME_UNAVAILABLE');
      if (hostOwnerId() !== null && ownerId !== hostOwnerId()) fail('SESSION_READ_ONLY');
      if (typeof questionRpcId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(questionRpcId) ||
          !answer || !Array.isArray(answer.answers)) fail('INVALID_COMMAND');
      const session = await requireSession(sessionId, ownerId);
      requireQuestionRuntime(runtime);
      requireModelAllowed(ownerId, session.profile?.id);
      if (modelProfileId !== undefined && session.profile?.id !== modelProfileId) fail('MODEL_UNAVAILABLE');
      const result = await gateway(`/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(questionRpcId)}`, {
        method: 'POST', body: JSON.stringify({ answer }),
      });
      requireQuestionRuntime(runtime);
      if (result?.accepted === true) return { accepted: true };
      if (result?.accepted === false && ['not-pending', 'bad-response'].includes(result.reason)) return { accepted: false, reason: result.reason };
      fail('BACKEND_UNAVAILABLE');
    },
    async getTaskReplyEvidence({ sessionId, rootTaskId, receiptId, turn, ownerId }) {
      const unknown = { status: 'unconfirmed', turn: null, assistantChunks: 0,
        textChunks: 0, reasoningChunks: 0, assistantMessages: 0, toolSaveObserved: false }
      if (typeof replyEvidence !== 'function' || typeof sessionId !== 'string' ||
          !idPattern.test(sessionId) || typeof rootTaskId !== 'string' ||
          !idPattern.test(rootTaskId) || typeof receiptId !== 'string' ||
          !idPattern.test(receiptId) || typeof ownerId !== 'string' ||
          ownerForSession(sessionId) !== ownerId) return unknown
      try {
        const listed = await listSessions()
        if (!Array.isArray(listed?.items) || !listed.items.some((item) =>
          item?.sessionId === sessionId && item.agentPreset === presetForOwner(ownerId))) return unknown
        return await replyEvidence({ sessionId, receiptId, ...(turn === undefined ? {} : { turn }) }) ?? unknown
      } catch { return unknown }
    },
    async getTaskStopState({ sessionId, receiptId, turn, stopRequestedAt, ownerId }) {
      requireRuntime()
      if (typeof sessionId !== 'string' || !idPattern.test(sessionId) ||
          typeof receiptId !== 'string' || !idPattern.test(receiptId) ||
          turn !== undefined && (!Number.isSafeInteger(turn) || turn < 1) ||
          typeof stopRequestedAt !== 'string' || !Number.isFinite(Date.parse(stopRequestedAt))) fail('INVALID_COMMAND')
      if (hostOwnerId() !== null && (ownerId !== hostOwnerId() || ownerForSession(sessionId) !== ownerId)) fail('SESSION_READ_ONLY')
      // Unlike requireSession, this read must reach DSH when the historical
      // session itself is missing. Stored owner binding still fences it.
      const runtimeId = getRuntimeId(), origin = currentOrigin()
      const result = await gateway(`/sessions/${encodeURIComponent(sessionId)}/stop-state?receiptId=${encodeURIComponent(receiptId)}&stopRequestedAt=${encodeURIComponent(stopRequestedAt)}${turn === undefined ? '' : `&turn=${turn}`}`)
      if (getRuntimeId() !== runtimeId || currentOrigin() !== origin) fail('RUNTIME_UNAVAILABLE')
      return result
    },
    async openDesktopApp({ appId, ownerId }) {
      requireRuntime()
      if (presetForOwner(ownerId) !== 'personal-remote') fail('CAPABILITY_UNAVAILABLE')
      if (appId !== 'notepad' || !desktopTask) fail('CAPABILITY_UNAVAILABLE')
      return queue(() => desktopTask.open({ appId }))
    },
    async readSourceEvents({ sessionId, receiptId, turn, ownerId }) {
      requireRuntime()
      if (!idPattern.test(sessionId) || !idPattern.test(receiptId) ||
          turn !== undefined && (!Number.isSafeInteger(turn) || turn < 1)) fail('INVALID_COMMAND')
      const listed = await listSessions()
      if (!listed?.items?.some(item => item.sessionId === sessionId && item.agentPreset === presetForOwner(ownerId)) ||
          hostOwnerId() !== null && ownerForSession(sessionId) !== ownerId) fail('SESSION_UNAVAILABLE')
      return gateway(`/sessions/${encodeURIComponent(sessionId)}/source?receiptId=${encodeURIComponent(receiptId)}${turn === undefined ? '' : `&turn=${turn}`}`)
    },
    async readMemoryBoundaries({ sessionId, ownerId, afterSeq = -1 }) {
      requireRuntime()
      if (!idPattern.test(sessionId) || ownerForSession(sessionId) !== ownerId) fail('SESSION_UNAVAILABLE')
      if (!Number.isSafeInteger(afterSeq) || afterSeq < -1) fail('INVALID_COMMAND')
      return gateway(`/sessions/${encodeURIComponent(sessionId)}/memory-boundaries?afterSeq=${afterSeq}`)
    },
    async waitForEvents({sessionId,seq,timeoutMs,signal}) {
      requireRuntime();if(!idPattern.test(sessionId)||!Number.isInteger(seq)||seq< -1)fail('INVALID_COMMAND');
      return gateway(`/sessions/${encodeURIComponent(sessionId)}/history?limit=1&waitMs=${timeoutMs}&waitSeq=${seq}&waitOnly=1`,{signal});
    },
    async readEvents({ sessionId, afterSeq, beforeSeq, limit = 50 }) {
      requireRuntime()
      if (typeof sessionId !== 'string' || !idPattern.test(sessionId)
        || afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < -1)
        || beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0)
        || afterSeq !== undefined && beforeSeq !== undefined || !Number.isInteger(limit) || limit < 1 || limit > 200) fail('INVALID_COMMAND')
      const query = `includeThinking=true&limit=${limit}${afterSeq === undefined ? '' : `&afterSeq=${afterSeq}`}${beforeSeq === undefined ? '' : `&beforeSeq=${beforeSeq}`}`
      return gateway(`/sessions/${encodeURIComponent(sessionId)}/history?${query}`)
    },
    async readEventDetail({ sessionId, seq, outputOffset }) {
      requireRuntime()
      if (!idPattern.test(sessionId) || !Number.isSafeInteger(seq) || seq < 0) fail('INVALID_COMMAND')
      if(outputOffset!==undefined && (!Number.isSafeInteger(outputOffset) || outputOffset<0))fail('INVALID_COMMAND');
      return gateway(`/sessions/${encodeURIComponent(sessionId)}/history?detailSeq=${seq}${outputOffset===undefined?'':`&outputOffset=${outputOffset}`}`)
    },
    async readSubagentEvents({ parentSessionId, subagentId, afterSeq, beforeSeq, limit = 200 }) {
      requireRuntime()
      if (typeof parentSessionId !== 'string' || !idPattern.test(parentSessionId) ||
          typeof subagentId !== 'string' || !idPattern.test(subagentId) ||
          afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < -1) ||
          beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0) ||
          afterSeq !== undefined && beforeSeq !== undefined || !Number.isInteger(limit) || limit < 1 || limit > 200) fail('INVALID_COMMAND')
      const query = `includeThinking=true&limit=${limit}${afterSeq === undefined ? '' : `&afterSeq=${afterSeq}`}${beforeSeq === undefined ? '' : `&beforeSeq=${beforeSeq}`}`
      return gateway(`/sessions/${encodeURIComponent(parentSessionId)}/subagents/${encodeURIComponent(subagentId)}/history?${query}`)
    },
    async readSubagentEventDetail({ parentSessionId, subagentId, seq, outputOffset }) {
      requireRuntime()
      if (!idPattern.test(parentSessionId) || !idPattern.test(subagentId) || !Number.isSafeInteger(seq) || seq < 0) fail('INVALID_COMMAND')
      if (outputOffset !== undefined && (!Number.isSafeInteger(outputOffset) || outputOffset < 0)) fail('INVALID_COMMAND')
      return gateway(`/sessions/${encodeURIComponent(parentSessionId)}/subagents/${encodeURIComponent(subagentId)}/history?detailSeq=${seq}${outputOffset === undefined ? '' : `&outputOffset=${outputOffset}`}`)
    },
    async describeSession(sessionId) {
      requireRuntime()
      const item = await readSession(sessionId)
      if (item?.sessionId !== sessionId) fail('SESSION_UNAVAILABLE')
      return describeItem(item, { items: [item] })
    },
    async describeSessions(sessionIds) {
      requireRuntime()
      if (sessionIds.length === 1) return [await this.describeSession(sessionIds[0])]
      const listed = await listSessions(), requested = new Set(sessionIds)
      const bindings = sessionProfileIds?.();
      return Promise.all(listed.items.filter(item => requested.has(item.sessionId)).map(item => describeItem(item, listed, bindings)))
    },
  }
}

/** Speculation uses the existing provider declaration at its lightest supported mode. */
export function suggestionReasoning(profile) {
  const format = modelReasoning(profile)?.compat?.thinkingFormat;
  return format === 'deepseek' ? { thinking: { type: 'disabled' } }
    : format === 'qwen' ? { enable_thinking: false }
    : format === 'openai' ? { reasoning_effort: 'low' } : {};
}

export function suggestionCompletionBody(profile, body, declaredEfforts = undefined) {
  if (modelReasoning(profile)?.compat?.thinkingFormat !== 'openai') return { ...body, ...suggestionReasoning(profile) };
  // Reasoning chat models reject temperature at low effort and require the
  // total completion budget to include hidden reasoning as well as the JSON.
  const { temperature, max_tokens, ...rest } = body;
  if (declaredEfforts === false) return { ...rest, max_completion_tokens: max_tokens ?? 160 };
  if (declaredEfforts !== undefined && !declaredEfforts?.low) fail('MODEL_SUGGESTION_UNAVAILABLE');
  return { ...rest, ...suggestionReasoning(profile), reasoning_effort: declaredEfforts?.low ?? 'low', max_completion_tokens: 1024 };
}
