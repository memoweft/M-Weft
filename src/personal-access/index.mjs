import { migratePermissionRules } from '../plugins/personal-permission-rules.mjs';
import { browserConversationScope } from '../personal-browser/scope.mjs';
import { conversationMode } from './work-and-chat.mjs';
import { createConnectors } from '../personal-connectors/index.mjs';
import { connectorExecution } from '../personal-connectors/access.mjs';
import { createLibrary } from './library.mjs';
import { createDataControls } from '../personal-data/index.mjs';
import { finalizeNotifications } from './notification-settings.mjs';
import { sendHostPush } from './push.mjs';
import { accountPersonalization } from './personalization.mjs';
import { createMemoryIngestion } from './memory-ingestion.mjs';
import { createHistoryImport } from './history-import.mjs';
import { createPhoneHistory } from './phone-history.mjs';
import { modelTierFor } from '../model-tier.ts';
import { currentChatProfile } from '../background-model-selection.mjs';
import { createBackgroundModels } from './background-model.mjs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, failure, plainObject, withDeadline } from './common.mjs';
import { ensurePrivateDirectory, ensurePrivateFile } from '../private-host-storage.mjs';
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import {
  CLOSE_TIMEOUT_MS,
  DISPATCH_TIMEOUT_MS,
  INTERNAL_ARTIFACT_KIND,
  LEGACY_VERSION,
  SINGLE_ACCOUNT_VERSION,
  VERSION
} from './constants.mjs';
import { durableWrite, validateSingleStore, validateStore, validSharedProfile } from './store.mjs';
import { randomUUID, randomBytes, createHmac } from 'node:crypto';
import { createPersonalArtifactStore } from '../personal-artifacts/index.mjs';
import { invalidateToolApproval, invalidateUserQuestion } from './interaction-policy.mjs';
import { createPersonalSyncStore } from '../personal-sync/index.mjs';
import { createAttachmentStore } from '../personal-sync/attachments.mjs';
import { createSharedAttachmentStore } from './shared-attachments.mjs';
import { createMobileUiPublisher } from './mobile-ui-release.mjs';
import { createNativeDownloadPublisher } from './native-downloads.mjs';
import { createServer } from 'node:http';
import { createSessionOperations } from './sessions.mjs';
import { exportOwnedConversation, listOwnedConversations, resolveOwnedSession } from './conversation-export.mjs';
import { createAuthenticationOperations } from './authentication.mjs';
import { createUserQuestionOperations } from './user-questions.mjs';
import { createApprovalOperations } from './approvals.mjs';
import { createTaskOperations } from './tasks.mjs';
import { createWorkspaceOperations } from './workspaces.mjs';
import { migrateProjects } from '../personal-projects/projects.mjs';
import { sessionWorkspace } from './session-workspace.mjs';
import { createCommandOperations } from './commands.mjs';
import { createAccountModelOperations } from './account-models.mjs';
import { createModelServiceOperations } from './model-services.mjs';
import { createVoiceApiStore } from '../personal-voice/voice-api.mjs';
import { createArtifactOperations } from './artifacts.mjs';
import { createNativeBrowserOperations } from './native-browser.mjs';
import { createPhoneBridge } from './phone-bridge.mjs';
import { createDesktopBridge } from './desktop-bridge.mjs';
import { createTerminalOperations } from './terminals.mjs';
import { createHttpHandler } from './http.mjs';
import { createMemoryHttpHandler } from './memory-http.mjs';
import { createPersonalHealthStore } from '../personal-health/index.mjs';
import { createHealthRecordsStore } from '../personal-health/records-store.mjs';
import { createHealthOperations } from '../personal-health/records-http.mjs';
import { createHealthInsights } from '../personal-health/insight.mjs';
import { mergeComputerBuckets } from './computer-usage.mjs';
import { notificationSettings as computerNotificationSettings } from './notification-policy.mjs';
import { dailyDigestState, pruneDailyDigests } from './daily-digest.mjs';
import { createHostCloudIdentity } from '../personal-cloud/index.mjs';
import { createHostRelay } from '../personal-relay/index.mjs';
import { backupBeforeCloud } from '../personal-cloud/storage.mjs';
import { createUsageStore } from './usage.mjs';
import { createNextSuggestions } from './next-suggestions.mjs';
import { createScheduleOperations } from './schedules.mjs';
import { createGoalOperations } from './goals.mjs';
import { createOfflineService } from '../personal-offline/index.mjs';
import { reconcileChatIdentity, retireMainChatResults, chatForSession } from './chat-identity.mjs';
import { createTemporaryChats } from './temporary-chats.mjs';
import { createChatOperations } from './chats.mjs';
import { createChatTimeline } from './chat-timeline.mjs';
import { eraseChatCopies } from './chat-erasure.mjs';
import { createReminderChat } from './reminder-chat.mjs';
import { createChatLifecycle } from './chat-lifecycle.mjs';
import { createSideChats } from './side-chats.mjs';
import { createActivity } from './activity.mjs';
import { activityState, reconcileActivity } from './activity-store.mjs';
export { explicitNotepadOpenIntent } from './command-policy.mjs';
export { uniqueSessionOwner } from './store.mjs';

/**
 * Create one owner-scoped access service in the Electron main process.
 * Factory restores durable state without listening. `start()` binds 127.0.0.1;
 * port 0 is for isolated tests. Enrollment, revocation and attachSession are
 * local-host management calls and are never exposed over HTTP.
 *
 * Backend callbacks: getStatus(), listModels(), preflight(command),
 * createSession({sessionId,modelProfileId}), sendMessage({sessionId,text,mode}),
 * cancelSession({sessionId}), readEvents({sessionId,afterSeq,limit}),
 * describeSession(sessionId). `preflight` must not send a model request.
 * Message mode is the DSH mode `queue` or `steer`, defaulting to `queue`.
 * readEvents must project durable DSH history into increasing seq values;
 * nextSeq is the scanned durable-history watermark, including filtered records.
 */
export async function createPersonalAccessService({ root, port, backend, uiHandler, androidPackagePath = null,
  mobileUiDir = null, mobileUiTrustedKeys = null, hostVersion = '0.1.0', sharedProfileIsFormal = () => false, memoryManager = null,
  allowedOrigins = [], trustedProxy = false, clock = Date.now, verifyToolResult = null,
  browserReader = null, accountModelManager = null, systemManager = null, cloudIdentity = null, relay = null, backupManager = null, cloudBackup = null, updateStatus = null, nativeMinimumVersions = {}, libraryNativeActions = null, connectorVault = null, connectorRuntime = null, projectRootInspector = null, voiceSynthesizer = null }) {
  if (typeof root !== 'string' || !path.isAbsolute(root) ||
      !Number.isInteger(port) || port < 0 || port > 65535 || !plainObject(backend) ||
      (uiHandler !== undefined && typeof uiHandler !== 'function') ||
      typeof sharedProfileIsFormal !== 'function' ||
      (projectRootInspector !== null && typeof projectRootInspector !== 'function') ||
      (accountModelManager !== null && (typeof accountModelManager.stageSecret !== 'function' ||
        typeof accountModelManager.apply !== 'function' ||
        typeof accountModelManager.inspect !== 'function' ||
        typeof accountModelManager.hasCredential !== 'function' ||
        typeof accountModelManager.test !== 'function' ||
        typeof accountModelManager.disable !== 'function' ||
        typeof accountModelManager.readSecret !== 'function')) ||
      (memoryManager !== null && (typeof memoryManager.status !== 'function' ||
        typeof memoryManager.peek !== 'function' || typeof memoryManager.query !== 'function' ||
        typeof memoryManager.submitCommand !== 'function' ||
        typeof memoryManager.receiptByRequest !== 'function' ||
        typeof memoryManager.retryCleanupByRequest !== 'function')) ||
      (androidPackagePath !== null && (typeof androidPackagePath !== 'string' ||
        !path.isAbsolute(androidPackagePath) || path.basename(androidPackagePath).toLowerCase() !== 'android-candidate.apk')) ||
      (mobileUiDir !== null && (typeof mobileUiDir !== 'string' || !path.isAbsolute(mobileUiDir))) ||
      !Array.isArray(allowedOrigins) || typeof trustedProxy !== 'boolean' ||
      (verifyToolResult !== null && typeof verifyToolResult !== 'function') ||
      (browserReader !== null && (typeof browserReader.read !== 'function' ||
        typeof browserReader.cancelTask !== 'function' || typeof browserReader.close !== 'function' ||
        typeof browserReader.status !== 'function' || typeof browserReader.canonicalUrl !== 'function')) ||
      (allowedOrigins.length > 0 && !trustedProxy) || allowedOrigins.some((value) => {
        try { return new URL(value).origin !== value || !value.startsWith('https://'); }
        catch { return true; }
      }) || typeof clock !== 'function') {
    throw failure('INVALID_CONFIGURATION');
  }
  for (const method of ['getStatus', 'listModels', 'preflight', 'createSession',
    'sendMessage', 'cancelSession', 'readEvents', 'describeSession']) {
    if (typeof backend[method] !== 'function') throw failure('INVALID_CONFIGURATION');
  }
  if (backend.getTaskReplyEvidence !== undefined &&
      typeof backend.getTaskReplyEvidence !== 'function') throw failure('INVALID_CONFIGURATION');
  await ensurePrivateDirectory(root);
  const connectors = connectorVault && connectorRuntime ? await createConnectors({ root, runtime: connectorRuntime, vault: connectorVault }) : null;
  if (cloudIdentity) await backupBeforeCloud(root);
  let hostRelay = null;
  const storeFile = path.join(root, 'store.json');
  const restoredCloudOwners = await readFile(path.join(root, 'backup-cloud-owners.json'), 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  let rootState;
  let dataControls = null;
  let freshInstallation = false;
  const accountWaiters = new Set();
  const closingController = new AbortController();
  const configCatalogs = new Map();
  const accountRevisions = new Map();
  const accountSnapshots = new Map();
  const changeKey = randomBytes(32);
  let accountRevision = 0;
  const revisionFor = ownerId => accountRevisions.get(ownerId) ?? 0;
  const changeDigest = (ownerId, field, value) => createHmac('sha256', changeKey)
    .update(JSON.stringify([ownerId, field, value])).digest('hex');
  function publishAccountChange(previousRoot, changedOwners) {
    accountRevision++;
    const sharedChanged = !isDeepStrictEqual(previousRoot.sharedModelProfiles, rootState.sharedModelProfiles) ||
      (previousRoot.executionOwnerId ?? previousRoot.legacyOwnerId) !== (rootState.executionOwnerId ?? rootState.legacyOwnerId);
    changedOwners ??= new Set([...Object.keys(previousRoot.accounts), ...Object.keys(rootState.accounts)]
      .filter(ownerId => sharedChanged || !isDeepStrictEqual(previousRoot.accounts[ownerId], rootState.accounts[ownerId])));
    for (const ownerId of changedOwners) {
      accountRevisions.set(ownerId, revisionFor(ownerId) + 1);
      accountSnapshots.delete(ownerId);
    }
    for (const wake of [...accountWaiters]) if (changedOwners.has(wake.ownerId)) wake();
  }
  async function accountChanges(ownerId, signal) {
    // Capture the account and revision before starting the catalog read. Never
    // label its result with a commit that happened while that read was pending.
    const revision = revisionFor(ownerId), root = rootState, account = accountState(ownerId);
    let snapshot = accountSnapshots.get(ownerId);
    if (!snapshot || snapshot.revision !== revision) {
      snapshot = Object.freeze({ revision,
        modelSettings: changeDigest(ownerId, 'modelSettings', [account.defaultModelProfileId, account.backgroundModelProfileId]),
        personalization: changeDigest(ownerId, 'personalization', account.personalization ?? {}),
        sessions: changeDigest(ownerId, 'sessions', [account.sessions, account.chatIdentity, account.projects]),
        phoneSync: changeDigest(ownerId, 'phoneSync', context.syncStores.get(ownerId)?.watermark ?? 0) });
      accountSnapshots.set(ownerId, snapshot);
    }
    let catalog = configCatalogs.get(ownerId);
    if (!catalog || catalog.revision !== revision) {
      // This shared read owns its deadline and service-close cancellation.
      // Disconnecting one reader must not cancel another reader's catalog.
      const promise = new Promise(resolve => {
        let timer, settled = false;
        const finish = models => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          closingController.signal.removeEventListener('abort', abort);
          resolve(models);
        };
        const abort = () => finish(undefined);
        closingController.signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(abort, DISPATCH_TIMEOUT_MS);
        Promise.resolve().then(() => { requireOpen(); return backend.listModels({ ownerId }); })
          .then(models => { if (!settled) finish(changeDigest(ownerId, 'models', visibleModels(ownerId, models, account, root))); })
          .catch(abort);
        if (closingController.signal.aborted) abort();
      });
      catalog = { revision, promise };
      configCatalogs.set(ownerId, catalog);
      const owned = catalog;
      promise.then(models => { if (models === undefined && configCatalogs.get(ownerId) === owned) configCatalogs.delete(ownerId); });
    }
    // Each HTTP reader races the shared read against its own cancellation.
    let abort;
    try {
      const cancelled = new Promise(resolve => {
        abort = () => resolve(undefined);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      });
      const models = await Promise.race([catalog.promise, cancelled]);
      return { ...snapshot, ...(models !== undefined ? { models } : {}) };
    } finally { signal?.removeEventListener('abort', abort); }
  }
  const usage = await createUsageStore({ root, clock });
  // Accessors preserve the original service's live state across module boundaries.
  const context = {
    connectors,
    get accountRevision() { return accountRevision; },
    accountRevisionFor: revisionFor,
    closingSignal: closingController.signal,
    accountChanges,
    notifyPhoneSync(ownerId) {
      accountRevisions.set(ownerId, revisionFor(ownerId) + 1);
      accountSnapshots.delete(ownerId);
      for (const wake of [...accountWaiters]) if (wake.ownerId === ownerId) wake();
    },
    waitAccountChange(revision, signal, ownerId) {
      if (revision !== revisionFor(ownerId) || signal.aborted || closingController.signal.aborted) return Promise.resolve();
      return new Promise(resolve => {
        const wake = () => {
          accountWaiters.delete(wake);
          signal.removeEventListener('abort', wake);
          resolve();
        };
        wake.ownerId = ownerId;
        accountWaiters.add(wake);
        signal.addEventListener('abort', wake, { once: true });
        // Registration and this recheck run in the same JavaScript turn.
        if (revision !== revisionFor(ownerId) || signal.aborted) wake();
      });
    },
    get dataControls() { return dataControls; },
    async clearRestoredCloudOwner(ownerId) {
      if (!Array.isArray(restoredCloudOwners) || !restoredCloudOwners.some(row=>row.ownerId===ownerId)) return;
      const next=restoredCloudOwners.filter(row=>row.ownerId!==ownerId);await durableWrite(path.join(root,'backup-cloud-owners.json'),next);restoredCloudOwners.splice(0,restoredCloudOwners.length,...next);
    },
    get activity() { return activity; },
    get library() { return library; },
    get libraryDesktopToken() { return libraryDesktopToken; },
    ownerIds: () => Object.keys(rootState.accounts),
    get chats() { return chats; },
    get chatTimeline() { return chatTimeline; },
    get sideChats() { return sideChats; },
    get terminals() { return terminals; },
    get reminderChat() { return reminderChat; },
    get chatLifecycle() { return chatLifecycle; },
    eraseChatCopies,
    get offline() { return offline; },
    get backupManager() { return backupManager; },
    get projectRootInspector() { return projectRootInspector; },
    get cloudBackupManager() { return hostCloudBackup; },
    backupOwner: ownerId => hostOwner(ownerId) || hostCloudIdentity?.isInstallationOwner(ownerId) === true,
    restoredCloudOwner: (issuer, sub) => Array.isArray(restoredCloudOwners) ? restoredCloudOwners.find(row => row.issuer === issuer && row.sub === sub && rootState.accounts[row.ownerId])?.ownerId : undefined,
    get usage() { return usage; },
    get nextSuggestions() { return nextSuggestions; },
    get scheduleOperations() { return scheduleOperations; },
    get goalOperations() { return goalOperations; },
    get root() { return root; },
    get cloudIdentity() { return hostCloudIdentity; },
    get accountModelForProfile() { return accountModelForProfile; },
    get accountModelManager() { return accountModelManager; },
    get modelServices() { return modelServices; },
    get terminalOperations() { return terminals; },
    get nativeBrowser() { return nativeBrowser; },
    get voiceApi() { return voiceApi; },
    get voiceSynthesizer() { return voiceSynthesizer; },
    get systemManager() { return systemManager; },
    get nativeMinimumVersions() { return nativeMinimumVersions; },
    async updateStatus() {
      if (updateStatus) {
        const value = await updateStatus();
        // Only version/status metadata crosses the API; no source URLs, paths or installer actions.
        return { layers: value.layers.map(({ layer, currentVersion, availableVersion, status, channel }) =>
          ({ layer, currentVersion, availableVersion, status, channel })) };
      }
      let manifest = null;
      try { manifest = await mobileUi?.current(); } catch { /* Unavailable publisher is shown explicitly. */ }
      return { layers: [
        { layer: 'ui', currentVersion: null, status: 'unknown' },
        { layer: 'app', currentVersion: hostVersion, status: 'disabled' },
        { layer: 'mobile-ui', currentVersion: manifest?.version || manifest?.uiVersion || null,
          status: manifest ? 'current' : 'disabled', channel: manifest?.channel || 'stable' },
      ] };
    },
    get accountModelView() { return accountModelView; },
    get accountState() { return accountState; },
    get active() { return active; },
    get activeByCommand() { return activeByCommand; },
    get activeModelOperations() { return activeModelOperations; },
    get allowedOrigins() { return allowedOrigins; },
    get androidPackageEntry() { return androidPackageEntry; },
    get androidPackagePath() { return androidPackagePath; },
    get answerToolApproval() { return answerToolApproval; },
    get continueWorkProposal() { return continueWorkProposal; },
    get answerUserQuestion() { return answerUserQuestion; },
    get approvalLivenessChecks() { return approvalLivenessChecks; },
    get artifactStore() { return artifactStore; },
    get attachmentStores() { return attachmentStores; },
    get authenticate() { return authenticate; },
    get backend() { return backend; },
    waitToolApprovalRegistration: sessionId => approvals.waitToolApprovalRegistration(sessionId),
    get sessionOperations() { return sessions; },
    get browserReader() { return browserReader; },
    get browserToolSource() { return browserToolSource; },
    get callBackend() { return callBackend; },
    get changeAccountPassword() { return changeAccountPassword; },
    get checkedBrowserSession() { return checkedBrowserSession; },
    get checkedProjectSession() { return checkedProjectSession; },
    get clearCookie() { return clearCookie; },
    get closedToolRuntimeIds() { return closedToolRuntimeIds; },
    get closing() { return closing; },
    set closing(value) { closing = value; },
    get commandReferencesOriginal() { return commandReferencesOriginal; },
    get conversationProjection() { return conversationProjection; },
    get conversationSnapshot() { return conversationSnapshot; },
    get deviceName() { return deviceName; },
    get driveTaskStop() { return driveTaskStop; },
    get handleMemoryHttp() { return handleMemoryHttp; },
    get syncedMemoryCommand() { return syncedMemoryCommand; },
    get hashQueue() { return hashQueue; },
    get hashWork() { return hashWork; },
    set hashQueue(value) { hashQueue = value; },
    get hostOwner() { return hostOwner; },
    executionAccountName: () => {
      const name = rootState.accounts[executionOwnerId()]?.account?.displayName;
      return typeof name === 'string' && !name.includes('@') ? name : '原账号';
    },
    get interactionRequestIdUsed() { return interactionRequestIdUsed; },
    get json() { return json; },
    get localTurnState() { return localTurnState; },
    get loginAccount() { return loginAccount; },
    get matchingOrigin() { return matchingOrigin; },
    get memoryIngestion() { return memoryIngestion; },
    get historyImport() { return historyImport; },
    get phoneHistory() { return phoneHistory; },
    get phoneBridge() { return phoneBridge; },
    get desktopBridge() { return desktopBridge; },
    get memoryManager() { return memoryManager; },
    get searchAccountHistory() { return searchAccountHistory; },
    get healthStore() { return healthStore; },
    get healthRecords() { return healthRecords; },
    get healthOperations() { return healthOperations; },
    get healthInsights() { return healthInsights; },
    get messageModelUsable() { return messageModelUsable; },
    get mobileUi() { return mobileUi; },
    get modelOperationResponse() { return modelOperationResponse; },
    get modelSelectable() { return modelSelectable; },
    get visibleModels() { return visibleModels; },
    get modelVisible() { return modelVisible; },
    get mutate() { return mutate; },
    get mutateRoot() { return mutateRoot; },
    get nativeDownloads() { return nativeDownloads; },
    get origin() { return origin; },
    set origin(value) { origin = value; },
    get ownerForRequest() { return ownerForRequest; },
    get pendingPreflights() { return pendingPreflights; },
    get personalExecutionSource() { return personalExecutionSource; },
    get projectGrant() { return projectGrant; },
    get projectToolSource() { return projectToolSource; },
    get publicAuth() { return publicAuth; },
    get publicHistoryEvent() { return publicHistoryEvent; },
    publicLiveEvents: (...args) => context.sessionOperations.publicLiveEvents(...args),
    get questionDeliveries() { return questionDeliveries; },
    get questionNativeTerminals() { return questionNativeTerminals; },
    get queuedHashes() { return queuedHashes; },
    set queuedHashes(value) { queuedHashes = value; },
    get readJson() { return readJson; },
    get reconcileModelOperation() { return reconcileModelOperation; },
    get refreshToolApprovals() { return refreshToolApprovals; },
    get registerAccount() { return registerAccount; },
    get registeredAccountCount() { return registeredAccountCount; },
    get requestAuthority() { return requestAuthority; },
    get requestIdUsed() { return requestIdUsed; },
    get requireBrowserOrigin() { return requireBrowserOrigin; },
    get requireLocalDesktop() { return requireLocalDesktop; },
    get requireDirectLocal() { return requireDirectLocal; },
    get localAccounts() { return localAccounts; },
    get desktopSession() { return desktopSession; },
    get requireOpen() { return requireOpen; },
    get requireOriginalAttachments() { return requireOriginalAttachments; },
    get requireToolRuntime() { return requireToolRuntime; },
    get rootState() { return rootState; },
    set rootState(value) { rootState = value; },
    get schedule() { return schedule; },
    get scheduled() { return scheduled; },
    get scheduleModelOperation() { return scheduleModelOperation; },
    get serial() { return serial; },
    get service() { return service; },
    get sessionCookie() { return sessionCookie; },
    get setupAccount() { return setupAccount; },
    get sharedAttachmentStores() { return sharedAttachmentStores; },
    get sharedProfileIsFormal() { return sharedProfileIsFormal; },
    get sourceDevicesUpgraded() { return sourceDevicesUpgraded; },
    get stopping() { return stopping; },
    get stopTargets() { return stopTargets; },
    get storageFault() { return storageFault; },
    set storageFault(value) { storageFault = value; },
    get syncRoot() { return syncRoot; },
    get syncStores() { return syncStores; },
    get syncUserQuestions() { return syncUserQuestions; },
    get taskChildren() { return taskChildren; },
    get taskDetail() { return taskDetail; },
    get taskHasUnknownEffects() { return taskHasUnknownEffects; },
    get taskSource() { return taskSource; },
    get taskStopEvidence() { return taskStopEvidence; },
    get timestamp() { return timestamp; },
    get trustedProxy() { return trustedProxy; },
    get uiHandler() { return uiHandler; },
    get updateAccountProfile() { return updateAccountProfile; },
    get verifiedSyncUserEvent() { return verifiedSyncUserEvent; },
    get verifyToolResult() { return verifyToolResult; },
  };
  const sessions = createSessionOperations(context);
  const nativeBackend = backend;
  const backgroundModels = createBackgroundModels(context);
  const observeNativeEvents = async input => {
    const page = await nativeBackend.readEvents(input);
    if (input.ownerId && Array.isArray(page?.events)) sessions.observe(input.ownerId,input.sessionId,page.events);
    return page;
  };
  backend = new Proxy(nativeBackend,{get(target,name) {
    if(name==='readEvents')return observeNativeEvents;
    if(name==='modelCompletion' && typeof target.modelCompletion === 'function') return input => input.priority === 'background'
      ? backgroundModels.completion(target.modelCompletion.bind(target), input) : target.modelCompletion(input);
    const value=Reflect.get(target,name,target);return typeof value==='function'?value.bind(target):value;
  }});
  const chats = createChatOperations(context);
  const chatTimeline = createChatTimeline(context);
  async function searchAccountHistory(ownerId, { query = '', limit = 8 } = {}) {
    const account = accountState(ownerId);
    const q = String(query ?? '').trim();
    const chatIds = Object.keys(account.chatIdentity?.chats ?? {});
    if (!chatIds.length) return [];
    const hits = [];
    if (q && typeof chatTimeline.searchAccount === 'function') {
      const matchedMap = await chatTimeline.searchAccount(ownerId, chatIds, q).catch(() => new Map());
      for (const [chatId, rows] of matchedMap.entries()) {
        const chat = account.chatIdentity?.chats?.[chatId];
        const sid = chat?.activeSessionId || chatId;
        const title = account.sessions?.[sid]?.title || chat?.title || '';
        for (const row of rows.slice(0, 3)) {
          hits.push({
            sessionId: sid,
            sessionTitle: title,
            messageId: row.id || null,
            seq: row.seq ?? 0,
            role: row.type === 'user.message' ? 'user' : 'assistant',
            occurredAt: row.at || '',
            text: String(row.text || '').slice(0, 280),
            snippet: String(row.text || '').slice(0, 180),
          });
        }
      }
    }
    hits.sort((a, b) => String(b.occurredAt || '').localeCompare(String(a.occurredAt || '')));
    return hits.slice(0, Math.max(1, Math.min(20, limit)));
  }
  const sideChats = createSideChats(context);
  const reminderChat = createReminderChat(context);
  const chatLifecycle = createChatLifecycle(context);
  const {
    requireOriginalAttachments, commandReferencesOriginal, publicHistoryEvent,
    conversationSnapshot, conversationProjection, verifiedSyncUserEvent, sourceDevicesUpgraded,
    localTurnState,
  } = sessions;
  const authentication = createAuthenticationOperations(context);
  const {
    hashWork, requestAuthority, matchingOrigin, requireBrowserOrigin, requireLocalDesktop, requireDirectLocal, localAccounts, desktopSession, cookieToken, ownerForRequest,
    authenticate, json, sessionCookie, clearCookie, newPasswordDevice, rotatePasswordDevice,
    publicAuth, readJson, deviceName, assertLoginWindow, recordFailedPassword, setupAccount,
    registerAccount, updateAccountProfile, loginAccount, loginAccountForOwner,
    changeAccountPassword,
  } = authentication;
  const userQuestions = createUserQuestionOperations(context);
  const {
    interactionRequestIdUsed, questionKey, questionIdentityFields, questionMatches, questionSource,
    questionUnavailableReason, requireQuestionPending, validateQuestionIdentity,
    nativeUserQuestionSnapshot, trackUserQuestion, syncUserQuestions, scheduleUserQuestionDelivery,
    answerUserQuestion,
  } = userQuestions;
  const approvals = createApprovalOperations(context);
  const {
    requireToolRuntime, personalExecutionSource, approvalMatches, approvalUnavailableReason,
    liveToolApprovalSource, refreshToolApprovals, answerToolApproval, continueWorkProposal,
  } = approvals;
  const tasks = createTaskOperations(context);
  const {
    taskSource, taskChildren, taskHasUnknownEffects, stopTargets, latestStop, taskStopEvidence,
    taskDetail, driveTaskStop,
  } = tasks;
  const workspaces = createWorkspaceOperations(context);
  const {
    frozenBrowserCapture, projectGrant, projectToolSource, checkedProjectSession,
    checkedBrowserSession, browserToolSource,
  } = workspaces;
  const commands = createCommandOperations(context);
  const nextSuggestions = createNextSuggestions(context);
  const { requestIdUsed, dispatch, schedule } = commands;
  const accountModels = createAccountModelOperations(context);
  const {
    accountModelForProfile, modelVisible, modelSelectable, visibleModels, messageModelUsable, accountModelView,
    modelOperationResponse, completeModelOperation, reconcileModelOperation, driveModelOperation,
    scheduleModelOperation,
  } = accountModels;
  const modelServices = createModelServiceOperations(context);
  const artifacts = createArtifactOperations(context);
  const nativeBrowser = createNativeBrowserOperations(context);
  const phoneBridge = createPhoneBridge({ clock });
  const resolveDesktopPilotModel = async ({ ownerId, sessionId, requireVision = false }) => {
    if (!ownerId || typeof backend.resolveModelEndpoint !== 'function') return null;
    const account = accountState(ownerId);
    const session = sessionId ? account?.sessions?.[sessionId] : null;
    const candidates = [
      session?.modelProfileId,
      account?.defaultModelProfileId,
      account?.backgroundModelProfileId,
    ].filter(Boolean);
    const catalog = await backend.listModels({ ownerId }).catch(() => []);
    for (const row of catalog) {
      if (row?.id && row.configured !== false && !candidates.includes(row.id)) {
        candidates.push(row.id);
      }
    }
    let fallback = null;
    for (const profileId of candidates) {
      const resolved = backend.resolveModelEndpoint(profileId, ownerId);
      if (!resolved?.baseUrl || !resolved?.model) continue;
      if (!requireVision || resolved.supportsVision !== false) return resolved;
      if (!fallback) fallback = resolved;
    }
    return fallback;
  };
  const desktopBridge = createDesktopBridge({
    root,
    resolveModel: resolveDesktopPilotModel,
  });
  const terminals = createTerminalOperations(context);
  const http = createHttpHandler(context);
  const { handle, handleScoped } = http;
  const { handleMemoryHttp, syncedMemoryCommand } = createMemoryHttpHandler(context);

  try {
    await ensurePrivateFile(storeFile);
    rootState = JSON.parse(await readFile(storeFile, 'utf8'));
    if (rootState.version === VERSION) {
      let upgraded = false;
      for (const account of Object.values(rootState.accounts)) {
        const projectsChanged=migrateProjects(account), rulesChanged=migratePermissionRules(account);
        const resultsRemoved=retireMainChatResults(account, new Date(clock()).toISOString());
        if (projectsChanged || rulesChanged || resultsRemoved) upgraded=true;
      }
      if (!Object.hasOwn(rootState, 'unknownAuthLimits')) {
        rootState.unknownAuthLimits = { failures: 0, lastFailureAt: 0, lockUntil: 0 };
        upgraded = true;
      }
      if (Array.isArray(rootState.sharedModelProfiles) &&
          rootState.sharedModelProfiles.some((item) => typeof item === 'string')) {
        rootState.sharedModelProfiles = []; // Pre-release ID-only markers cannot prove formal source.
        upgraded = true;
      }
      validateStore(rootState);
      if (upgraded) await durableWrite(storeFile, rootState);
    }
    else { migrateProjects(rootState); migratePermissionRules(rootState); retireMainChatResults(rootState, new Date(clock()).toISOString()); validateSingleStore(rootState); }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw failure('STORE_CORRUPT', 500);
    freshInstallation = true;
    rootState = {
      version: SINGLE_ACCOUNT_VERSION,
      ownerId: `owner-${randomUUID()}`,
      hostId: `host-${randomUUID()}`,
      devices: {}, sessions: {}, commands: {}, account: null, setupGrant: null,
      authLimits: { failures: 0, lastFailureAt: 0, lockUntil: 0 },
    };
    await durableWrite(storeFile, rootState);
  }
  if (rootState.version === LEGACY_VERSION) {
    const migrated = structuredClone(rootState);
    migrated.version = SINGLE_ACCOUNT_VERSION;
    migrated.account = null;
    migrated.setupGrant = null;
    migrated.authLimits = { failures: 0, lastFailureAt: 0, lockUntil: 0 };
    for (const device of Object.values(migrated.devices)) device.authKind = 'legacy-local';
    validateSingleStore(migrated);
    await durableWrite(storeFile, migrated);
    rootState = migrated;
  }
  if (rootState.version === SINGLE_ACCOUNT_VERSION) {
    const { version: _version, hostId, ownerId, ...account } = rootState;
    const migrated = { version: VERSION, hostId, legacyOwnerId: ownerId,
      unknownAuthLimits: { failures: 0, lastFailureAt: 0, lockUntil: 0 },
      sharedModelProfiles: [], accounts: { [ownerId]: account } };
    validateStore(migrated);
    await durableWrite(storeFile, migrated);
    rootState = migrated;
  }
  if (freshInstallation) {
    rootState.onboarding = { step: 'welcome', completed: false, started: false };
    await durableWrite(storeFile, rootState);
  }
  if (Object.values(rootState.accounts).some(account => !account.chatIdentity)) {
    // No listeners/writers are active yet. The BK-1 profile upgrade snapshot
    // precedes host startup; also retain the exact access-store preimage when
    // the application version is unchanged (development/compatible rollback).
    const before = path.join(root, 'chat-identity-v1.before.json');
    try { await ensurePrivateFile(before); }
    catch (error) { if (error.code !== 'ENOENT') throw error; await durableWrite(before, rootState); }
    const migrated = structuredClone(rootState);
    for (const account of Object.values(migrated.accounts)) reconcileChatIdentity(account, migrated.hostId, new Date(clock()).toISOString());
    validateStore(migrated);
    await durableWrite(storeFile, migrated);
    rootState = migrated;
  }
  if (Object.values(rootState.accounts).some(account => !account.activity)) {
    const migrated = structuredClone(rootState);
    for (const account of Object.values(migrated.accounts)) activityState(account);
    validateStore(migrated);
    await durableWrite(storeFile, migrated);
    rootState = migrated;
  }
  const accountState = (ownerId) => {
    const account = rootState.accounts[ownerId];
    if (!account) throw failure('UNAUTHORIZED', 401);
    return { version: SINGLE_ACCOUNT_VERSION, hostId: rootState.hostId, ownerId, ...account };
  };
  const healthStore = memoryManager?.healthStore ?? createPersonalHealthStore({ root, clock });
  const healthRecords = createHealthRecordsStore({root,clock,timeZone:owner=>usage.settings(owner).timeZone});
  const libraryDesktopToken = randomUUID();
  const library = createLibrary(context, libraryNativeActions);
  const artifactStore = createPersonalArtifactStore(path.join(root, 'artifacts'));
  const executionOwnerId = () => rootState.executionOwnerId ?? rootState.legacyOwnerId;
  const hostOwner = (ownerId) => ownerId === executionOwnerId();
  const registeredAccountCount = () => Object.values(rootState.accounts)
    .filter((entry) => entry.account !== null).length;
  // A callback may have run before the process died. Never replay these commands.
  if (Object.values(rootState.accounts).some((account) =>
    Object.values(account.commands).some((command) => command.state === 'dispatching' ||
      command.toolExecutions?.some(row => row.state === 'running' || ['running', 'stopping'].includes(row.jobState)) ||
      command.toolApprovals?.some(row => ['pending', 'answered'].includes(row.status)) ||
      command.userQuestions?.some(row => ['pending', 'answered'].includes(row.status))) ||
    Object.values(account.modelOperations ?? {}).some((operation) => operation.status === 'applying'))) {
    const recovered = structuredClone(rootState);
    for (const [ownerId, account] of Object.entries(recovered.accounts)) {
      for (const command of Object.values(account.commands)) {
        for (const row of command.userQuestions ?? []) invalidateUserQuestion(row, 'RUNTIME_UNAVAILABLE', new Date(timestamp()).toISOString());
        for (const row of command.toolApprovals ?? []) {
          invalidateToolApproval(row, 'service_recovered', new Date(timestamp()).toISOString());
        }
        for (const row of command.toolExecutions ?? []) {
          if (row.state === 'running') { row.state = 'uncertain'; row.updatedAt = new Date(timestamp()).toISOString(); }
          if (['running', 'stopping'].includes(row.jobState)) {
            row.jobState = 'uncertain'; row.jobObservedAt = row.updatedAt = new Date(timestamp()).toISOString();
          }
        }
        if (command.state === 'dispatching') {
          let observed = false;
          if (command.kind === INTERNAL_ARTIFACT_KIND) {
            try {
              await artifactStore.inspect(ownerId, command.taskId, command.artifactId, command);
              observed = true;
            } catch { /* Missing or unverified file retains an uncertain result. */ }
          }
          command.state = observed ? 'observed' : 'uncertain';
          if (observed) command.verification = { status: 'observed', method: 'sha256_readback',
            observedAt: new Date().toISOString() };
          else command.errorCode = 'RECEIPT_UNKNOWN';
          command.updatedAt = new Date().toISOString();
        }
      }
      for (const binding of Object.values(account.conversationBindings ?? {})) {
        if (binding.status === 'creating' && account.commands[binding.adoptCommandId]?.state === 'uncertain') {
          binding.status = 'uncertain';
          binding.updatedAt = new Date().toISOString();
        }
      }
      for (const operation of Object.values(account.modelOperations ?? {})) {
        if (operation.status === 'applying') {
          operation.status = 'uncertain';
          operation.reasonCode = 'ACCOUNT_MODEL_ROUTE_UNCONFIRMED';
          operation.updatedAt = new Date().toISOString();
        }
      }
    }
    await durableWrite(storeFile, recovered);
    rootState = recovered;
  }
  const syncStores = new Map();
  const attachmentStores = new Map();
  const sharedAttachmentStores = new Map();
  const syncRoot = (ownerId) => ownerId === rootState.legacyOwnerId
    ? path.join(root, 'sync') : path.join(root, 'accounts', ownerId, 'sync');
  for (const ownerId of Object.keys(rootState.accounts)) {
    syncStores.set(ownerId, await createPersonalSyncStore({ root: syncRoot(ownerId), ownerId }));
    attachmentStores.set(ownerId, await createAttachmentStore({ root: path.join(syncRoot(ownerId), 'attachments') }));
    const sharedRoot = path.join(syncRoot(ownerId), 'shared-attachments');
    sharedAttachmentStores.set(ownerId, await createSharedAttachmentStore({ root: sharedRoot }));
    const hasStagedImages = (await readdir(sharedRoot)).some((name) => name.endsWith('.image'));
    if (hasStagedImages) for (const command of Object.values(accountState(ownerId).commands)) {
      if (command.kind === 'session.message' && command.state === 'accepted_by_dsh' &&
          Array.isArray(command.payload.attachments)) {
        await sharedAttachmentStores.get(ownerId).release({ sessionId: command.sessionId,
          requestId: command.requestId, attachments: command.payload.attachments });
      }
    }
  }
  const mobileUi = mobileUiDir === null ? null : createMobileUiPublisher({ root: mobileUiDir, trustedKeys: mobileUiTrustedKeys, hostVersion });
  const nativeDownloads = createNativeDownloadPublisher(root);
  const androidPackageEntry = async () => {
    if (!androidPackagePath) return null;
    const entry = await lstat(androidPackagePath).catch(() => null);
    return entry?.isFile() && !entry.isSymbolicLink() && entry.size >= 1 &&
      entry.size <= 512 * 1024 * 1024 ? entry : null;
  };

  let queue = Promise.resolve();
  let server;
  let origin;
  let closing = false;
  let closePromise;
  let storageFault = false;
  let hashQueue = Promise.resolve();
  let queuedHashes = 0;
  let hostCloudIdentity = null, hostCloudBackup = null;
  const active = new Set();
  const activeByCommand = new Map();
  const scheduled = new Set();
  const stopping = new Map();
  const pendingPreflights = new Map();
  const activeModelOperations = new Map();
  const approvalLivenessChecks = new Map();
  const questionNativeTerminals = new Map();
  const questionDeliveries = new Map();
  // Persisted approvals belong to a previous process, including historical grants.
  const closedToolRuntimeIds = new Set(Object.values(rootState.accounts).flatMap(account =>
    Object.values(account.commands).flatMap(command => [
      ...(command.toolApprovals ?? []).map(row => row.runtimeId),
      ...(command.toolExecutions ?? []).map(row => row.runtimeId),
      ...(command.userQuestions ?? []).map(row => row.runtimeId),
    ])).filter(Boolean));

  function timestamp() {
    const value = clock();
    if (!Number.isSafeInteger(value) || value < 0) throw failure('SERVICE_UNAVAILABLE', 503);
    return value;
  }

  function requireOpen() {
    if (closing) throw failure('SERVICE_CLOSING', 503);
  }

  function callBackend(task, timeoutMs = DISPATCH_TIMEOUT_MS) {
    return withDeadline(() => { requireOpen(); return task(); }, timeoutMs);
  }

  function serial(task) {
    const result = queue.then(() => { requireOpen(); return task(); });
    queue = result.catch(() => {});
    return result;
  }

  async function mutateRoot(change, assertCurrent = () => {}, { recoverableMigration = false } = {}, ownerId) {
    requireOpen();
    assertCurrent();
    if (storageFault) throw failure('STORAGE_UNAVAILABLE', 503);
    const beforeDataAccounts = rootState.accounts;
    // Account transactions own their entire account draft; other accounts stay
    // shared and must not be reconciled or modified before the durable commit.
    const next = ownerId === undefined ? structuredClone(rootState) : {
      ...rootState, accounts: { ...rootState.accounts, [ownerId]: structuredClone(rootState.accounts[ownerId]) },
    };
    const value = await change(next);
    requireOpen();
    assertCurrent();
    for (const [accountOwnerId, account] of Object.entries(next.accounts)) {
      if (ownerId !== undefined && accountOwnerId !== ownerId) continue;
      reconcileChatIdentity(account, next.hostId, new Date(timestamp()).toISOString());
      for (const device of Object.values(account.devices)) if (device.revoked) delete device.push;
      reconcileActivity(account);
      finalizeNotifications(account, timestamp(), usage.settings(accountOwnerId).timeZone);
      for (const [conversationId, binding] of Object.entries(account.conversationBindings ?? {})) {
        const state = account.commands[binding.adoptCommandId]?.state;
        if (state === 'rejected') delete account.conversationBindings[conversationId];
        else if (state === 'uncertain' && binding.status !== 'uncertain') {
          binding.status = 'uncertain'; binding.updatedAt = new Date().toISOString();
        } else if (state === 'accepted_by_dsh' && binding.status !== 'active') {
          binding.status = 'active'; binding.updatedAt = new Date().toISOString();
        }
      }
    }
    if (isDeepStrictEqual(ownerId === undefined ? next : next.accounts[ownerId],
      ownerId === undefined ? rootState : rootState.accounts[ownerId])) return value;
    validateStore(next, rootState, ownerId);
    try { await durableWrite(storeFile, next, () => {
      if (closing) return false;
      assertCurrent();
      return true;
    }); }
    catch (error) {
      if (!recoverableMigration && !['SERVICE_CLOSING', 'TOOL_SOURCE_UNAVAILABLE', 'APPROVAL_NOT_PENDING', 'QUESTION_NOT_PENDING'].includes(error?.code)) storageFault = true;
      throw error;
    }
    const previousRoot = rootState;
    rootState = next;
    publishAccountChange(previousRoot, ownerId === undefined ? undefined : new Set([ownerId]));
    for (const ownerId of Object.keys(rootState.accounts)) {
      const previous = beforeDataAccounts?.[ownerId];
      if (['sessions','commands','projects','personalization','defaultApprovalMode','workSwitchMode','permissionRules','notificationSettings','account'].some(key=>!isDeepStrictEqual(previous?.[key],rootState.accounts[ownerId][key]))) dataControls?.invalidate(ownerId);
    }
    for (const ownerId of Object.keys(rootState.accounts)) nextSuggestions.reconcile(ownerId);
    hostCloudIdentity?.closeInvalidResponses();
    return value;
  }

  async function mutate(ownerId, change, assertCurrent, options) {
    return mutateRoot(async (nextRoot) => {
      const account = nextRoot.accounts[ownerId];
      if (!account) throw failure('UNAUTHORIZED', 401);
      const next = { version: SINGLE_ACCOUNT_VERSION, hostId: nextRoot.hostId, ownerId, ...account };
      const value = await change(next);
      if (next.ownerId !== ownerId || next.hostId !== nextRoot.hostId) throw failure('STORE_CORRUPT', 500);
      const { version: _version, hostId: _hostId, ownerId: _ownerId, ...updated } = next;
      nextRoot.accounts[ownerId] = updated;
      return value;
    }, assertCurrent, options, ownerId);
  }

  const scheduleOperations = createScheduleOperations(context);
  const voiceApi = createVoiceApiStore({
    root,
    secretStore: connectorVault ? {
      save: (ownerId, value) => connectorVault.save(ownerId, 'voice-api', 'apiKey', value),
      get: (ownerId) => connectorVault.get(ownerId, 'voice-api', 'apiKey'),
      remove: (ownerId) => connectorVault.remove(ownerId, 'voice-api', 'apiKey'),
    } : null,
    resolveServiceSecret: async (ownerId, serviceId) => {
      const svc = accountState(ownerId)?.modelServices?.[serviceId];
      if (!svc || svc.status !== 'active') return null;
      const secret = svc.credentialProfileId && accountModelManager?.readSecret
        ? await accountModelManager.readSecret({ ownerId, profileId: svc.credentialProfileId }).catch(() => '')
        : '';
      return { baseUrl: svc.baseUrl, apiKey: secret || '' };
    },
  });
  const healthOperations = createHealthOperations(context);
  const healthInsights = createHealthInsights(context);
  const goalOperations = createGoalOperations(context);
  const activity = createActivity(context);
  const phoneHistory = createPhoneHistory(context, backend);
  backend = phoneHistory.backend;
  const offline = await createOfflineService(context);
  const temporaryChats = createTemporaryChats(context);
  const memoryIngestion = createMemoryIngestion(context);
  const historyImport = createHistoryImport(context);
  dataControls = createDataControls(context);
  for(const ownerId of Object.keys(rootState.accounts)){
    const legacy=accountState(ownerId).dailyDigest?.healthDays;
    if(Object.keys(legacy??{}).length){await healthRecords.migrate(ownerId,legacy);await serial(()=>mutate(ownerId,next=>{next.dailyDigest.healthDays={};}));}
  }
  let computerUsageCheckpoint = null;
  context.checkpointComputerUsage = ownerId => computerUsageCheckpoint?.(ownerId);
  const service = {
    setComputerUsageCheckpoint(checkpoint) { computerUsageCheckpoint = checkpoint; },
    computerUsagePolicy(ownerId) {
      const account = accountState(ownerId), settings = computerNotificationSettings(account);
      return { enabled: !closing && settings.reviewEnabled && settings.computerUsageEnabled && !dataControls.isLocked(ownerId),
        // Whole-account erasure replaces the durable main-chat identity, even
        // when the account itself stays signed in and its counters reset.
        generation: `${account.chatIdentity?.mainChatId ?? ''}:${account.dailyDigest?.generation ?? 0}:${account.computerUsageGeneration ?? 0}`,
        timeZone: usage.settings(ownerId).timeZone };
    },
    async recordComputerUsage(ownerId, generation, buckets) {
      if (closing) return;
      const initial = service.computerUsagePolicy(ownerId);
      if (!initial.enabled || initial.generation !== generation) return;
      let changed = false;
      await serial(() => mutate(ownerId, next => {
        const current = service.computerUsagePolicy(ownerId);
        if (!current.enabled || current.generation !== generation) return;
        const state = dailyDigestState(next);
        state.computerUsageRevision = (state.computerUsageRevision ?? 0) + 1;
        state.computerUsage = { buckets: mergeComputerBuckets(state.computerUsage?.buckets ?? [], buckets) };
        pruneDailyDigests(next, timestamp(), current.timeZone);
        changed = true;
      }));
      if (changed) await healthInsights.usageChanged(ownerId);
    },
    pushActivity: (ownerId, eventId) => sendHostPush(context, ownerId, eventId),
    recordActivity: activity.record,
    recordMemoryUse: activity.memoryDigest.noteUse,
    dataControls,
    captureMemoryTurn: memoryIngestion.capture,
    importPermission: (ownerId, routeId) => historyImport.permit(ownerId, routeId) ? 'run'
      : historyImport.owns(ownerId, routeId) && accountState(ownerId).historyImports.find(j => j.routeId === routeId)?.state === 'paused' ? 'wait' : 'stop',
    memoryTurnPolicy: temporaryChats.policy,
    expireTemporaryChats: temporaryChats.sweep,
    async cleanupMemoryCopies(ownerId, { sourceTexts = [], affectedIds = [], deleteConversationSnippets = false,
      prepareOnly = false, conversationTargets, hostTargets, journalManaged = false }) {
      if (prepareOnly) {
        const account = accountState(ownerId), targets = [];
        for (const sessionId of Object.keys(account.sessions)) {
          if (account.sessions[sessionId]?.phoneHistory) continue;
          const prepared = await callBackend(() => backend.cleanupMemoryCopies({ ownerId, sessionId, sourceTexts,
            deleteConversationSnippets: true, prepareOnly: true }));
          if (!Array.isArray(prepared?.snippetTargets)) throw failure('MEMORY_CLEANUP_PENDING', 503);
          targets.push({ sessionId, snippetTargets: prepared.snippetTargets,
            receiptIds: Object.values(account.commands).filter(row => row.sessionId === sessionId && sourceTexts.some(text => row.payload?.text?.includes(text))).map(row => row.receiptId).filter(Boolean) });
        }
        return { conversationTargets: targets, hostTargets: {
          sessionIds: Object.entries(account.sessions).filter(([, row]) => sourceTexts.some(text => row.title?.includes(text))).map(([id]) => id),
          commandIds: Object.entries(account.commands).filter(([, row]) => sourceTexts.some(text => row.payload?.text?.includes(text))).map(([id]) => id),
        } };
      }
      try {
        await serial(() => mutate(ownerId, next => { next.memoryCleanupPending = true; }));
        // Journal-owned cleanup already runs inside its account serial section.
        // Re-entering source withdrawal here would deadlock that same operation.
        if (!journalManaged) await memoryManager?.discardPendingSources?.(ownerId, { sourceTexts });
        await offline.invalidate(ownerId);
        // Portable backups already exclude this managed migration preimage.
        // Erasure must also remove its local older access-store copy.
        await rm(path.join(root, 'chat-identity-v1.before.json'), { force: true });
        await serial(() => mutate(ownerId, next => {
          for (const chatId of eraseChatCopies(next, { forgotten: true })) chatTimeline.invalidate(ownerId, chatId);
        }));
        const account = accountState(ownerId);
        for (const sessionId of new Set([...Object.keys(account.sessions), ...(conversationTargets ?? []).map(target => target.sessionId)])) {
          // Phone history is authoritative source text, not an executable native
          // session or a derived memory copy. Its explicit deletion uses
          // forgetConversations; ordinary memory erasure retains that original.
          if(account.sessions[sessionId]?.phoneHistory)continue;
          const target = conversationTargets?.find(row => row.sessionId === sessionId);
          const receiptIds = [...new Set([...(target?.receiptIds ?? []), ...Object.values(account.commands).filter(row => row.sessionId === sessionId && sourceTexts.some(text => text && row.payload?.text?.includes(text))).map(row => row.receiptId).filter(Boolean)])];
          // Schedules and goals match only receipts or source text. A goal matches
          // its own objective text, which the prepared scan has already located.
          const texts = sourceTexts.some(Boolean);
          const schedulesErased = backend.schedules && (receiptIds.length || texts) ? await backend.schedules({ sessionId, ownerId, action: 'forget', receiptIds, sourceTexts }) : null;
          const goalErased = backend.goals && (receiptIds.length || texts && (!target || target.snippetTargets.length))
            ? await backend.goals({ sessionId, ownerId, action: 'forget', receiptIds, sourceTexts }) : null;
          const cleaned = await callBackend(() => backend.cleanupMemoryCopies({ sessionId, ownerId, sourceTexts, deleteConversationSnippets,
            ...(conversationTargets ? { snippetTargets: target?.snippetTargets ?? [] } : {}),
            ...(affectedIds.length ? { affectedIds } : {}),
            ...(schedulesErased?.removedNativeIds?.length ? { scheduleIds: schedulesErased.removedNativeIds } : {}),
            ...(goalErased?.clearedGoalIds?.length ? { goalIds: goalErased.clearedGoalIds } : {}) }));
          if (deleteConversationSnippets && conversationTargets && cleaned?.snippetsVerified !== true) throw failure('MEMORY_CLEANUP_PENDING', 503);
          // A conversation the erasure left untouched keeps its summary.
          if (cleaned?.changed === false) continue;
          sessions.invalidate(ownerId,sessionId);
          if (cleaned?.forgottenSeqs?.length) await serial(() => mutate(ownerId, next => {
            const session = next.sessions[sessionId];
            if (session) session.forgottenSeqs = [...new Set([...(session.forgottenSeqs ?? []), ...cleaned.forgottenSeqs])];
          }));
          // The activity watermark may already be past all retained messages.
          // Rebuild this invalidated summary now, outside the list request path.
          if (accountState(ownerId).sessions[sessionId])
            await callBackend(() => backend.readEvents({ ownerId, sessionId, limit: 200 }));
        }
        if (deleteConversationSnippets && hostTargets) await serial(() => mutate(ownerId, next => {
          for (const id of hostTargets.sessionIds ?? []) if (next.sessions[id]) next.sessions[id].title = '[已遗忘的原话]';
          for (const id of hostTargets.commandIds ?? []) if (next.commands[id]?.payload) {
            next.commands[id].payload.text = '[已遗忘的原话]';
            next.commands[id].payloadHash = digest(JSON.stringify(next.commands[id].payload));
          }
        }));
        if (deleteConversationSnippets && sourceTexts.length) await serial(() => mutate(ownerId, next => {
          for (const session of Object.values(next.sessions)) {
            if (typeof session.title === 'string') for (const source of sourceTexts.filter(Boolean))
              session.title = session.title.replaceAll(source, '[已遗忘的原话]');
          }
          for (const command of Object.values(next.commands)) {
            if (typeof command.payload?.text === 'string') {
              let text = command.payload.text;
              for (const source of sourceTexts) text = text.replaceAll(source, '[已遗忘的原话]');
              command.payload.text = text; command.payloadHash = digest(JSON.stringify(command.payload));
            }
          }
        }));
      } finally {
        await serial(() => mutate(ownerId, next => { delete next.memoryCleanupPending; }));
      }
      for (const command of Object.values(accountState(ownerId).commands)) if (command.state === 'pending') schedule(ownerId, command.commandId);
      return { cleaned: true, snippetsVerified: deleteConversationSnippets === true };
    },
    handleScheduleRuntime: scheduleOperations.handleRuntime,
    async restoreSchedules() {
      const sessionIds = Object.values(rootState.accounts).flatMap(account => Object.entries(account.sessions).filter(([, row]) => row.origin === 'personal-remote').map(([id]) => id));
      await backend.restoreSchedules?.(sessionIds);
    },
    currentChatModelProfile(ownerId) {
      return currentChatProfile(accountState(ownerId), id => modelSelectable(ownerId, id));
    },
    backgroundModelProfile: backgroundModels.selected,
    resolveBackgroundModel: backgroundModels.resolve,
    reportBackgroundModel: backgroundModels.report,
    resetBackgroundFailures: backgroundModels.reset,
    async start() {
      if (closing) throw failure('SERVICE_CLOSING', 503);
      if (server) return { origin, hostId: rootState.hostId, ownerId: rootState.legacyOwnerId };
      const candidate = createServer({ maxHeaderSize: 8192, requestTimeout: 0 }, (request, response) => {
        // An in-flight closing response may finish after close()'s first idle
        // sweep. Drain that newly idle connection only after its body is sent.
        response.once('finish', () => { if (closing) candidate.closeIdleConnections(); });
        return handle(request, response);
      });
      candidate.on('upgrade', terminals.upgrade);
      try {
        await new Promise((resolve, reject) => {
          candidate.once('error', reject);
          candidate.listen(port, '127.0.0.1', resolve);
        });
      } catch (error) {
        candidate.close();
        throw error;
      }
      if (closing) {
        candidate.close();
        throw failure('SERVICE_CLOSING', 503);
      }
      server = candidate;
      origin = `http://127.0.0.1:${candidate.address().port}`;
      // Schedule restore depends on the native runtime; a failure must not
      // keep the whole host offline. Retry in the background instead.
      const restoreSchedulesWithRetry = async (attempt = 0) => {
        try { await service.restoreSchedules(); }
        catch (error) {
          console.warn('[personal-access] schedule restore deferred:', error?.code ?? error?.message ?? error);
          if (!closing && attempt < 10) setTimeout(() => void restoreSchedulesWithRetry(attempt + 1), 30_000 * (attempt + 1)).unref?.();
        }
      };
      await restoreSchedulesWithRetry();
      temporaryChats.start();
      await memoryIngestion.start();
      await historyImport.start();
      activity.start();
      for (const ownerId of Object.keys(rootState.accounts)) void sessions.initialize(ownerId);
      hostCloudIdentity?.start();
      offline.start();
      hostRelay?.start(origin);
      for (const [ownerId, account] of Object.entries(rootState.accounts)) {
        for (const operation of Object.values(account.modelOperations ?? {})) {
          if (operation.status === 'pending') scheduleModelOperation(ownerId, operation.requestId);
        }
        for (const command of Object.values(account.commands)) {
          if (command.state === 'pending') schedule(ownerId, command.commandId);
          if (command.kind === 'session.create' && command.state === 'accepted_by_dsh') {
            void continueWorkProposal(ownerId, command.sessionId).catch(() => {});
          }
          if (command.taskControl?.state === 'stop_requested') {
            driveTaskStop(ownerId, command.commandId).catch(() => {});
          }
        }
      }
      return { origin, hostId: rootState.hostId, ownerId: rootState.legacyOwnerId };
    },
    status(ownerId = rootState.legacyOwnerId) {
      const account = accountState(ownerId);
      return {
        state: closing ? 'closing' : storageFault ? 'storage_fault' : server ? 'ready' : 'stopped',
        ...(storageFault ? { errorCode: 'STORAGE_UNAVAILABLE' } : {}),
        origin: server ? origin : null,
        hostId: rootState.hostId,
        relay: service.relayStatus(),
        ownerId,
        deviceCount: Object.values(account.devices).filter((device) => !device.revoked).length,
      };
    },
    relayStatus: () => hostRelay?.status() ?? { state: 'disabled', baseUrl: null },
    rotateRelayCredential: (requestId) => hostRelay?.rotate(requestId),
    reloadRelayCertificate: () => hostRelay?.reloadCertificate(),
    reconnectRelay: () => hostRelay?.reconnect(),
    legacyOwnerId() { return rootState.legacyOwnerId; },
    executionOwnerId,
    canUseModelProfile: accountModels.canUseModelProfile,
    isFormalLocalProfile: accountModels.isFormalLocalProfile,
    privateAccountModelProof: accountModels.privateAccountModelProof,
    ownerForSession: sessions.ownerForSession,
    async beginModelConnectionUsage(ownerId, { baseUrl, modelId, profileId, modelTier }) {
      accountState(ownerId);
      const id = profileId ?? `connection-test-${digest(baseUrl + '\n' + modelId).slice(0, 24)}`;
      const model = { id, model: modelId, sourceKind: modelTierFor({ baseUrl, modelTier }) };
      const requestId = await usage.begin(ownerId, { profileId: id, model, sessionId: null });
      return { ownerId, requestId };
    },
    async beginUsage({ sessionId = null, profileId, ownerId = null }) {
      const binding = sessionId ? sessions.ownerForSession(sessionId) : null;
      const imported = ownerId && historyImport.owns(ownerId, sessionId);
      if (sessionId && !binding && !imported || ownerId && binding && binding.ownerId !== ownerId) throw failure('SESSION_UNAVAILABLE', 404);
      ownerId ??= binding?.ownerId ?? rootState.legacyOwnerId;
      if (!rootState.accounts[ownerId]) throw failure('ACCOUNT_LOGIN_REQUIRED', 401);
      const model = (await backend.listModels({ ownerId })).find(row => row.id === profileId);
      if (!model || !accountModels.canUseModelProfile(ownerId, profileId)) throw failure('MODEL_UNAVAILABLE', 409);
      const requestId = await usage.begin(ownerId, { sessionId, profileId, model, category: imported ? 'import' : 'conversation' });
      return { ownerId, requestId };
    },
    finishUsage: ({ ownerId, requestId, usage: value, source }) => usage.finish(ownerId, requestId, value, source),
    getApprovalPolicy({ sessionId }) {
      const match = sessions.ownerForSession(sessionId);
      if (!match) throw failure('SESSION_UNAVAILABLE', 404);
      const account = accountState(match.ownerId), session = account.sessions[sessionId];
      const project = account.projects?.[session.projectId];
      const mode = chatForSession(account, sessionId)?.approvalMode ?? session.approvalMode ?? account.defaultApprovalMode ?? 'auto';
      // An explicit per-conversation ask must win over earlier automatic grants.
      // Keep deny rules and stored preferences intact for the other modes.
      const rules = value => mode === 'ask' ? Object.fromEntries(Object.entries(value ?? {}).map(([type, decision]) =>
        [type, decision === 'allow' ? 'ask' : decision])) : value ?? {};
      return { conversationWorkspace: sessionWorkspace(path.join(path.dirname(root), 'conversations'), match.ownerId, session.workspaceChatId ?? sessionId),
        deepThinking: (chatForSession(account,sessionId)?.deepThinking ?? session.deepThinking) === true,
        personalization: accountPersonalization(account),

        conversationMode: conversationMode(session), workHostId: session.workHostId ?? account.hostId,
        workSwitchMode: account.workSwitchMode ?? 'ask',
        mode,
        allowedCategories: mode === 'ask' ? [] : session.allowedApprovalCategories ?? [],
        permissionRules: rules(account.permissionRules),
        connectorTools: connectors?.catalog(match.ownerId) ?? [],
        projectPermissionRules: project && !project.revoked ? rules(project.permissionRules) : {},
        ...(project && !project.revoked ? { project: { projectId: project.projectId,
          rootPath: project.rootPath, revision: project.revision, instructions: project.instructions ?? '',
          name: project.name, permission: project.permission ?? 'read-only' } } : {}),
        ...(session.projectNotice ? { projectNotice: session.projectNotice } : {}) };
    },
    hasUnissuedDshCommands: commands.hasUnissuedDshCommands,
    profileDisplayMetadata(profileId) {
      if (typeof profileId !== 'string' || !profileId) return null;
      for (const account of Object.values(rootState.accounts ?? {})) {
        for (const service of Object.values(account.modelServices ?? {})) {
          if (service.status !== 'active') continue;
          const row = service.models?.find(item => item.profileId === profileId || item.profileIds?.includes(profileId));
          if (row) return { ...(row.name ? { name: row.name } : {}), ...(row.deepThinking ? { deepThinking: { ...row.deepThinking } } : {}) };
        }
        for (const model of Object.values(account.accountModels ?? {})) {
          if (model.status !== 'active') continue;
          const rev = Object.values(model.revisions ?? {}).find(item => item.profileId === profileId);
          if (rev) return { ...(model.name ? { name: model.name } : {}), ...(rev.deepThinking ? { deepThinking: { ...rev.deepThinking } } : {}) };
        }
      }
      return null;
    },
    listVisionModelRoutes() {
      const routes = [];
      const seen = new Set();
      for (const account of Object.values(rootState.accounts ?? {})) {
        for (const service of Object.values(account.modelServices ?? {})) {
          if (service.status !== 'active') continue;
          for (const row of service.models ?? []) {
            if (row?.capabilities?.vision !== true || !row.modelId) continue;
            for (const profileId of new Set([row.profileId, ...(row.profileIds ?? [])].filter(Boolean))) {
              const key = `${profileId}|${row.modelId}`;
              if (seen.has(key)) continue;
              seen.add(key);
              routes.push({ profileId, modelId: row.modelId, vision: true });
            }
          }
        }
      }
      return routes;
    },
    getConversationContext: sessions.getConversationContext,
    async setSharedModelProfiles(profileIds) {
      if (!Array.isArray(profileIds) || profileIds.length > 500 ||
          profileIds.some((value) => !validSharedProfile(value)) ||
          new Set(profileIds.map((value) => value.id)).size !== profileIds.length) throw failure('INVALID_REQUEST');
      return serial(() => mutateRoot((next) => {
        next.sharedModelProfiles = structuredClone(profileIds).sort((a, b) => a.id.localeCompare(b.id));
      }));
    },
    issueSetupGrant: authentication.issueSetupGrant,
    enrollDevice: authentication.enrollDevice,
    revokeDevice: authentication.revokeDevice,
    importAccountKey: (ownerId, payload) => hostCloudIdentity?.importAccountKey(ownerId, payload),
    syncCloudRevocations: () => hostCloudIdentity?.syncRevocations(),
    receiveCloudRevocations: (token) => hostCloudIdentity?.applyEvents(token),
    listDevices: authentication.listDevices,
    hasVerifiedPersonalTool() {
      return Object.values(accountState(executionOwnerId()).commands).some((command) => command.kind === 'desktop.open_app' &&
        command.toolSource && command.state === 'observed' && command.verification?.status === 'observed');
    },
    attachSession: sessions.attachSession,
    projectForSession: workspaces.projectForSession,
    browserForSession: workspaces.browserForSession,
    browserScope(ownerId, conversationId, allowDeleting = false) {
      if (!hostOwner(ownerId)) throw failure('BROWSER_UNAVAILABLE', 403);
      return browserConversationScope(accountState(ownerId), conversationId, allowDeleting);
    },
    submitToolProject: workspaces.submitToolProject,
    submitToolBrowser: workspaces.submitToolBrowser,
    /** Trusted current-child snapshots only; information answers never grant execution authority. */
    trackUserQuestion,
    trackToolApproval: approvals.trackToolApproval,
    invalidateToolApprovals: approvals.invalidateToolApprovals,
    trackToolExecution: tasks.trackToolExecution,
    callConnector: input => connectorExecution(context, input),
    submitToolDesktop: commands.submitToolDesktop,
    submitToolArtifact: artifacts.submitToolArtifact,
    registerNativeFile: artifacts.registerNativeFile,
    libraryDesktopToken,
    browse: nativeBrowser.browse,
    async invokePhoneBridge(input) {
      const ownerId = sessions.executionOwnerForSession(input.sessionId);
      const session = accountState(ownerId).sessions[input.sessionId];
      if (session?.origin !== 'personal-remote') throw failure('SESSION_READ_ONLY', 409);
      const response = await phoneBridge.invoke({
        ownerId,
        phoneAction: input.phoneAction,
        args: input.phoneArgs ?? {},
        deviceId: typeof input.deviceId === 'string' && input.deviceId.trim() ? input.deviceId.trim() : null,
        timeoutMs: input.timeoutMs,
        signal: closingController.signal,
      });
      // Save annotated Set-of-Mark phone screenshot to session workspace so read_image can inspect it visually
      const b64 = response?.result?.screenshotBase64;
      if (typeof b64 === 'string' && b64.length > 64 && b64.length <= 3 * 1024 * 1024) {
        try {
          const jpgBuf = Buffer.from(b64, 'base64');
          const dir = path.join(sessionWorkspace(path.join(path.dirname(root), 'conversations'), ownerId, input.sessionId), '.weftmate-phone-screens');
          await mkdir(dir, { recursive: true });
          const imagePath = path.join(dir, `phone-${randomUUID()}.jpg`);
          await writeFile(imagePath, jpgBuf, { flag: 'wx' });
          const { screenshotBase64: _stripped, ...restResult } = response.result;
          return { ...response, result: { ...restResult, imagePath } };
        } catch {
          const { screenshotBase64: _stripped, ...restResult } = response.result;
          return { ...response, result: restResult };
        }
      }
      return response;
    },
    async readConversationForTool(input) {
      const ownerId = sessions.executionOwnerForSession(input.sessionId);
      const caller = accountState(ownerId).sessions[input.sessionId];
      if (caller?.origin !== 'personal-remote') throw failure('SESSION_READ_ONLY', 409);
      const account = accountState(ownerId);
      const rawTarget = typeof input.targetSessionId === 'string' ? input.targetSessionId.trim() : '';
      if (!rawTarget) {
        const conversations = listOwnedConversations(account, {
          query: typeof input.query === 'string' ? input.query : '',
          limit: Number.isSafeInteger(input.limit) ? input.limit : 20,
        });
        return {
          ok: true,
          mode: 'list',
          totalReturned: conversations.length,
          conversations,
        };
      }
      const resolvedId = resolveOwnedSession(account, rawTarget);
      if (!resolvedId) {
        const candidates = listOwnedConversations(account, { query: rawTarget, limit: 8 });
        return {
          ok: false,
          error: 'SESSION_NOT_FOUND',
          message: candidates.length
            ? `未找到完全匹配的对话 ID「${rawTarget}」，以下是同账号下最相近的候选对话，请核对完整 sessionId 后再读。`
            : `未找到当前账号下的对话「${rawTarget}」（可能已被删除或 ID 不完整）。`,
          ...(candidates.length ? { candidates } : {}),
        };
      }
      const limit = Number.isSafeInteger(input.limit) ? Math.max(1, Math.min(200, input.limit)) : 60;
      const offset = Number.isSafeInteger(input.offset) ? Math.max(0, input.offset) : 0;
      const maxChars = Number.isSafeInteger(input.maxChars) ? Math.max(1000, Math.min(60_000, input.maxChars)) : 24_000;
      const tail = typeof input.tail === 'boolean' ? input.tail : (input.offset === undefined);
      const exported = await exportOwnedConversation(
        { accountState, backend, callBackend },
        ownerId,
        resolvedId,
        {
          includeSteps: input.includeSteps === true,
          includeThinking: input.includeThinking === true,
          offset,
          limit,
          tail,
          maxChars,
        },
      );
      return { ok: true, mode: 'read', ...exported };
    },
    searchAccountHistory,
    approvalAnswererState(ownerId, sessionId) {
      const account = accountState(ownerId);
      const session = sessionId ? account.sessions?.[sessionId] : null;
      const mode = session?.approvalMode ?? account.approvalMode ?? 'auto';
      const requiresApproval = mode === 'ask' || mode === 'plan';
      const now = clock();
      const hasAnswerer = Object.values(account.devices ?? {}).some(device =>
        device && !device.revoked && Date.parse(device.expiresAt || '') > now &&
        ['desktop', 'password', 'cloud'].includes(device.authKind));
      return { mode, requiresApproval, hasAnswerer };
    },
    async invokeDesktopBridge(input) {
      const ownerId = sessions.executionOwnerForSession(input.sessionId);
      const acct = accountState(ownerId);
      const session = acct.sessions[input.sessionId];
      if (session?.origin !== 'personal-remote') throw failure('SESSION_READ_ONLY', 409);
      const effectiveMode = session.approvalMode ?? acct.defaultApprovalMode ?? 'auto';
      const allowAll = input.allowAll === true || effectiveMode === 'allow-all';
      const response = await desktopBridge.invoke({
        desktopAction: input.desktopAction,
        args: input.desktopArgs ?? {},
        ownerId,
        sessionId: input.sessionId,
        allowAll,
        timeoutMs: input.timeoutMs,
        signal: closingController.signal,
      });
      // Save embedded observe screenshot into the conversation workspace so read_image can inspect it cleanly
      const b64 = typeof response?.frameB64 === 'string' ? response.frameB64 : '';
      if (b64.length > 64 && b64.length <= 4 * 1024 * 1024) {
        try {
          const jpgBuf = Buffer.from(b64, 'base64');
          const dir = path.join(sessionWorkspace(path.join(path.dirname(root), 'conversations'), ownerId, input.sessionId), '.weftmate-desktop-screens');
          await mkdir(dir, { recursive: true });
          const imagePath = path.join(dir, `desktop-${randomUUID()}.jpg`);
          await writeFile(imagePath, jpgBuf, { flag: 'wx' });
          const { frameB64: _stripped, ...rest } = response;
          return { ...rest, imagePath };
        } catch {
          const { frameB64: _stripped, ...rest } = response;
          return rest;
        }
      }
      return response;
    },
    close() {
      if (closePromise) return closePromise;
      closing = true;
      // Revoke every pending read before awaiting storage or runtime cleanup.
      closingController.abort();
      phoneBridge.close();
      desktopBridge.close();
      for (const wake of [...accountWaiters]) wake();
      chatTimeline.cancelWaits();
      tasks.cancelTaskStopRetries();
      for (const account of Object.values(rootState.accounts)) for (const command of Object.values(account.commands)) {
        for (const row of [...(command.toolApprovals ?? []), ...(command.toolExecutions ?? []), ...(command.userQuestions ?? [])]) {
          if (row.runtimeId) closedToolRuntimeIds.add(row.runtimeId);
        }
      }
      closePromise = (async () => {
        await terminals.close();
        const modelServicesClosed = modelServices.close();
        await connectors?.close();
        await dataControls.close();
        nextSuggestions.close();
        await memoryIngestion.close();
        await historyImport.close();
        await temporaryChats.close();
        await activity.close();
        await healthInsights.close();
        await healthOperations.close();
        await healthRecords.close();
        await chatTimeline.close();
        await offline.close();
        await hostRelay?.close();
        await hostCloudBackup?.close();
        hostCloudIdentity?.close();
        mobileUi?.close();
        const browserClosed = Promise.resolve(browserReader?.close());
        const syncClosed = Promise.all([...syncStores.values()].map((store) => store.close()));
        const approvalsClosed = queue.then(async () => {
          const next = structuredClone(rootState), at = new Date(timestamp()).toISOString();
          let changed = false;
          for (const account of Object.values(next.accounts)) for (const command of Object.values(account.commands)) {
            for (const row of command.toolApprovals ?? []) changed = invalidateToolApproval(row, 'service_closing', at) || changed;
            for (const row of command.userQuestions ?? []) changed = invalidateUserQuestion(row, 'SERVICE_CLOSING', at) || changed;
          }
          if (changed) {
            validateStore(next);
            await durableWrite(storeFile, next);
            const previousRoot = rootState;
            rootState = next;
            publishAccountChange(previousRoot);
          }
        });
        const current = server;
        server = undefined;
        origin = undefined;
        let listeningClosed = Promise.resolve();
        if (current) {
          listeningClosed = new Promise((resolve) => current.close(resolve));
          current.closeIdleConnections();
        }
        let timer;
        try {
          // Store transactions contain no backend await. Successful close waits
          // for the last atomic write before another instance may open this root.
          await Promise.race([
            Promise.all([approvalsClosed, syncClosed, browserClosed, usage.close()]),
            new Promise((_, reject) => { timer = setTimeout(() => reject(failure('CLOSE_TIMEOUT', 503)), CLOSE_TIMEOUT_MS); }),
          ]);
          clearTimeout(timer);
          await Promise.race([
            Promise.allSettled([modelServicesClosed, listeningClosed, ...active, ...stopping.values(),
              ...activeModelOperations.values()]),
            new Promise((resolve) => { timer = setTimeout(resolve, CLOSE_TIMEOUT_MS); }),
          ]);
        } finally {
          clearTimeout(timer);
          current?.closeAllConnections();
        }
      })();
      return closePromise;
    },
  };
  if (cloudIdentity) hostCloudIdentity = await createHostCloudIdentity(context, cloudIdentity);
  if (cloudBackup && backupManager) {
    const {createCloudBackupManager}=await import('../personal-cloud-backup/index.mjs');
    hostCloudBackup=await createCloudBackupManager({...cloudBackup,root:path.dirname(root),identity:hostCloudIdentity,backupManager,clock});
    hostCloudBackup.start(()=>Object.keys(rootState.accounts));
  }
  if (relay) hostRelay = await createHostRelay({ root, identity: hostCloudIdentity, options: relay,
    setPublicOrigin(value) { if (!allowedOrigins.includes(value)) allowedOrigins.push(value); trustedProxy = true; } });
  for (const ownerId of Object.keys(rootState.accounts)) await modelServices.migrate(ownerId);
  if (memoryManager?.consolidator) {
    memoryManager.setIdleChecker?.(ownerId => {
      const account = rootState.accounts[ownerId];
      const hasActiveRun = active.size > 0 || Object.values(account?.commands ?? {}).some(cmd => cmd?.status === 'running');
      let lastActivityMs = 0;
      for (const sess of Object.values(account?.sessions ?? {})) {
        const ms = Date.parse(sess?.updatedAt || sess?.lastMessageAt || '');
        if (Number.isFinite(ms) && ms > lastActivityMs) lastActivityMs = ms;
      }
      return { hasActiveRun, lastActivityMs };
    });
    memoryManager.consolidator.startScheduler(() => Object.keys(rootState.accounts));
  }
  return service;
}
