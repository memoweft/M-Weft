package com.memoweft.weftmate.mobile.core

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import com.memoweft.weftmate.mobile.WeftKeepAliveService
import com.memoweft.weftmate.mobile.widget.WeftWidgetUpdater
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.memoweft.weftmate.mobile.ActivityNotificationPolicy
import com.memoweft.weftmate.mobile.ActivityNotifications
import com.memoweft.weftmate.mobile.ApiFailure
import com.memoweft.weftmate.mobile.AttachmentStore
import com.memoweft.weftmate.mobile.BuildConfig
import com.memoweft.weftmate.mobile.ChatAttachment
import com.memoweft.weftmate.mobile.Endpoints
import com.memoweft.weftmate.mobile.FloatingCapsuleService
import com.memoweft.weftmate.mobile.HostIdentity
import com.memoweft.weftmate.mobile.LocalStore
import com.memoweft.weftmate.mobile.ModelCancelled
import com.memoweft.weftmate.mobile.ModelNotCompleted
import com.memoweft.weftmate.mobile.NotificationWorker
import com.memoweft.weftmate.mobile.PersonalApi
import com.memoweft.weftmate.mobile.RunDiagnostics
import com.memoweft.weftmate.mobile.SecureSettings
import com.memoweft.weftmate.mobile.resolvedAppearanceDark
import com.memoweft.weftmate.mobile.systemAppearanceDark
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

@Stable
class WeftAppState(
    private val context: Context,
    private val scope: CoroutineScope,
) {
    private val secrets = SecureSettings(context)
    private val store = LocalStore(context)
    private val api = PersonalApi()
    private val attachmentsStore = AttachmentStore(context)
    private val prefs = AppPreferences(context)
    private val phoneEngine = DirectPhoneEngine(context, store, secrets, attachmentsStore)
    private val hostEngine = HostEngine(api, secrets)
    private val cloudAuthEngine = CloudAuthEngine(secrets, api)
    private val hostTimeline = HostTimelineBuffer()
    private val localVoiceEngine = LocalVoiceEngine(context, scope)
    private val appUpdateEngine = AppUpdateEngine(context)

    // Navigation & Theme
    var currentTab by mutableStateOf(AppTab.Chat)
    var settingsPage by mutableStateOf("") // "" = Home, or "models", "account", "projects", "personalization", "approvals", "memory", "notifications", "usage", "archived", "appearance", "system"
    var appearanceMode by mutableStateOf(AppearanceMode.System)
        private set
    var isDark by mutableStateOf(false)
        private set
    var fontSize by mutableFloatStateOf(prefs.fontSize())
        private set
    var drawerOpen by mutableStateOf(false)
    var showConnectSheet by mutableStateOf(false)
    var showModelSheet by mutableStateOf(false)
    var showAddServiceSheet by mutableStateOf(false)
    var showAttachSheet by mutableStateOf(false)
    var showExitConfirmDialog by mutableStateOf(false)
    var pendingAvatarCropUri by mutableStateOf<Uri?>(null)
        private set
    var viewingImagePath by mutableStateOf<String?>(null)
        private set
    var viewingImageTitle by mutableStateOf("")
        private set
    var viewingImageStartEdit by mutableStateOf(false)
        private set
    private var viewingDraftAttachmentId: String? = null
    var noticeMessage by mutableStateOf<String?>(null)
        private set

    // User Profile (3-tier synced: local cache <-> Cloud API <-> Windows host)
    var userProfile by mutableStateOf(prefs.userProfile())
        private set
    var avatarBitmap by mutableStateOf<Bitmap?>(UserProfile.decodeAvatarBitmap(prefs.userProfile().avatarBase64))
        private set
    var profileBusy by mutableStateOf(false)
        private set
    var profileError by mutableStateOf("")
        private set

    // Permissions, Background Keep-Alive & Root Silent Update
    var permissionStatus by mutableStateOf(PermissionsCenter.inspectSync(context))
        private set
    var permissionProbing by mutableStateOf(false)
        private set
    var keepAliveEnabled by mutableStateOf(prefs.keepAliveEnabled())
        private set
    var rootSilentUpdateEnabled by mutableStateOf(prefs.rootSilentUpdateEnabled())
        private set

    // Exit confirmation ONLY guards phone-local tasks (NEVER interrupts Windows computer tasks)
    val hasLocalBackgroundWork: Boolean
        get() = (isRunning && (activeConversation?.isPhone == true || !isUsingComputer)) ||
            voiceCallActive || voiceBarActive || updateDownloadBusy || keepAliveEnabled

    // Network Resilience & Weak-Network Auto-Reconnect
    var networkConnected by mutableStateOf(true)
        private set
    var networkLabel by mutableStateOf("在线")
        private set
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    // Batch B: Sensing Center (Notifications, Location, Health Connect, Nearby LAN Computers)
    var notificationCaptureEnabled by mutableStateOf(prefs.notificationListenerCaptureEnabled())
        private set
    var autoCopyOtpEnabled by mutableStateOf(prefs.autoCopyOtpEnabled())
        private set
    var allowAiNotifications by mutableStateOf(prefs.allowAiNotifications())
        private set
    var allowAiLocation by mutableStateOf(prefs.allowAiLocation())
        private set
    var allowAiHealth by mutableStateOf(prefs.allowAiHealth())
        private set

    var currentLocation by mutableStateOf<LocationSnapshot?>(null)
        private set
    var locationBusy by mutableStateOf(false)
        private set
    var locationError by mutableStateOf("")
        private set

    var healthDays by mutableStateOf<List<DailyHealthSummary>>(emptyList())
        private set
    var healthBusy by mutableStateOf(false)
        private set
    var healthError by mutableStateOf("")
        private set
    var lastHealthSyncAtMs by mutableStateOf(prefs.lastHealthSyncAtMs())
        private set

    var nearbyComputers by mutableStateOf<List<NearbyComputer>>(emptyList())
        private set
    var nearbyScanning by mutableStateOf(false)
        private set

    // Batch C: Phone Automation Control & Floating Capsule + Cross-Device Bridge
    var phoneControlEnabled by mutableStateOf(prefs.phoneControlEnabled())
        private set
    var rootAccessibilityKeepAlive by mutableStateOf(prefs.rootAccessibilityKeepAliveEnabled())
        private set
    var sensitiveActionConfirm by mutableStateOf(prefs.sensitiveActionConfirmEnabled())
        private set
    var remotePhoneBridgeEnabled by mutableStateOf(prefs.remotePhoneBridgeEnabled())
        private set
    var persistentFloatingOrbEnabled by mutableStateOf(prefs.persistentFloatingOrbEnabled())
        private set
    var autoCommsDelegateEnabled by mutableStateOf(prefs.autoCommsDelegateEnabled())
        private set
    var capsuleVoiceListening by mutableStateOf(false)
        private set
    private var lastCapsuleUtterance: String = ""
    private var lastCapsuleUtteranceAtMs: Long = 0L
    private var lastCapsuleTriggeredAtMs: Long = 0L
    private var lastShownCapsuleReplyId: String = ""
    var controlActionBusy by mutableStateOf(false)
        private set

    // Phone-direct context & generation parameters
    var phoneContextTokens by mutableStateOf(prefs.phoneContextTokens())
        private set
    var phoneMaxContextMessages by mutableStateOf(prefs.phoneMaxContextMessages())
        private set
    var phoneMaxOutputTokens by mutableStateOf(prefs.phoneMaxOutputTokens())
        private set
    var phoneTemperature by mutableFloatStateOf(prefs.phoneTemperature())
        private set

    // Local Voice Bar (Hold-to-Talk) & Full-Screen Voice Call
    var voiceBarActive by mutableStateOf(false)
        private set
    var voiceBarZone by mutableStateOf(VoiceBarZone.Send)
        private set
    var voiceBarTranscript by mutableStateOf("")
        private set
    var voiceBarBusy by mutableStateOf(false)
        private set
    var voiceAmplitude by mutableFloatStateOf(0f)
        private set

    var voiceCallActive by mutableStateOf(false)
        private set
    var voiceCallPhase by mutableStateOf(VoiceCallPhase.Loading)
        private set
    var voiceCallMuted by mutableStateOf(false)
        private set
    var voiceInterruptTick by mutableIntStateOf(0)
        private set
    var voiceCallUserSubtitle by mutableStateOf("")
        private set
    var voiceCallAiSubtitle by mutableStateOf("")
        private set
    var voiceCallSpeakProgress by mutableFloatStateOf(0f)
        private set
    var voiceSpeakerId by mutableStateOf(LOCAL_VOICE_SPEAKERS.first().id)
        private set
    var voiceTtsMode by mutableStateOf(VoiceTtsMode.fromKey(prefs.voiceTtsMode()))
        private set
    val voicePreferOnlineTts: Boolean
        get() = voiceTtsMode != VoiceTtsMode.Offline
    var edgeVoiceShortName by mutableStateOf(prefs.edgeVoiceId())
        private set
    var voiceApiBaseUrl by mutableStateOf(prefs.voiceApiBaseUrl())
        private set
    var voiceApiKey by mutableStateOf(phoneEngine.readVoiceApiKey())
        private set
    var voiceSttApiEnabled by mutableStateOf(prefs.voiceSttApiEnabled())
        private set
    var voiceSttApiModel by mutableStateOf(prefs.voiceSttApiModel())
        private set
    var voiceTtsApiEnabled by mutableStateOf(prefs.voiceTtsApiEnabled())
        private set
    var voiceTtsApiModel by mutableStateOf(prefs.voiceTtsApiModel())
        private set
    var voiceTtsApiVoice by mutableStateOf(prefs.voiceTtsApiVoice())
        private set
    var voiceApiBusy by mutableStateOf(false)
        private set
    var voiceApiStatusText by mutableStateOf("")
        private set
    var voiceApiDiscoveredModels by mutableStateOf<List<String>>(emptyList())
        private set
    var voiceApiSttCandidates by mutableStateOf<List<String>>(emptyList())
        private set
    var voiceApiTtsCandidates by mutableStateOf<List<String>>(emptyList())
        private set
    var voiceApiDiscoveredVoices by mutableStateOf<List<ClonedVoiceItem>>(emptyList())
        private set
    val isVoiceSttApiConfigured: Boolean
        get() = voiceSttApiEnabled && voiceApiBaseUrl.isNotBlank() && voiceSttApiModel.isNotBlank()
    val isVoiceTtsApiConfigured: Boolean
        get() = voiceTtsApiEnabled && voiceApiBaseUrl.isNotBlank() && (voiceTtsApiModel.isNotBlank() || voiceTtsApiVoice.isNotBlank())
    var voiceCloneUrl by mutableStateOf(prefs.voiceCloneUrl(BuildConfig.DEFAULT_VOICE_CLONE_URL))
        private set
    var voiceCloneToken by mutableStateOf(prefs.voiceCloneToken(BuildConfig.DEFAULT_VOICE_CLONE_TOKEN))
        private set
    var clonedVoices by mutableStateOf<List<ClonedVoiceItem>>(emptyList())
        private set
    var selectedClonedVoiceId by mutableStateOf(prefs.clonedVoiceId())
        private set
    var voiceCloneBusy by mutableStateOf(false)
        private set
    var voiceCloneStatusText by mutableStateOf("")
        private set
    var voiceSampleRecording by mutableStateOf(false)
        private set
    var voiceSampleElapsedSec by mutableFloatStateOf(0f)
        private set
    var pendingVoiceImportFileName by mutableStateOf("")
        private set
    var pendingVoiceImportBytes by mutableStateOf<ByteArray?>(null)
        private set
    var showVoiceImportDialog by mutableStateOf(false)
    val voiceSpeakerLabel: String
        get() = when (voiceTtsMode) {
            VoiceTtsMode.Api -> if (isVoiceTtsApiConfigured) {
                "API · ${voiceTtsApiVoice.ifBlank { voiceTtsApiModel }}"
            } else {
                EDGE_VOICE_SPEAKERS.firstOrNull { it.id == edgeVoiceShortName || it.shortName == edgeVoiceShortName }?.label
                    ?: EDGE_VOICE_SPEAKERS.first().label
            }
            VoiceTtsMode.Cloned -> clonedVoices.firstOrNull { it.id == selectedClonedVoiceId }?.name
                ?: EDGE_VOICE_SPEAKERS.firstOrNull { it.id == edgeVoiceShortName }?.label
                ?: EDGE_VOICE_SPEAKERS.first().label
            VoiceTtsMode.Online -> EDGE_VOICE_SPEAKERS.firstOrNull { it.id == edgeVoiceShortName || it.shortName == edgeVoiceShortName }?.label
                ?: EDGE_VOICE_SPEAKERS.first().label
            VoiceTtsMode.Offline -> LOCAL_VOICE_SPEAKERS.firstOrNull { it.id == voiceSpeakerId }?.label ?: "温暖女声"
        }
    val voiceSpeakerShortLabel: String
        get() = voiceSpeakerLabel.substringBefore(" · ").trim().ifBlank { voiceSpeakerLabel }

    var voicePackInstalled by mutableStateOf(false)
        private set
    var voicePackSizeText by mutableStateOf("")
        private set
    var showVoiceDownloadDialog by mutableStateOf(false)
    var voiceDownloadBusy by mutableStateOf(false)
        private set
    var voiceDownloadProgress by mutableFloatStateOf(0f)
        private set
    var voiceDownloadLabel by mutableStateOf("")
        private set
    var voiceDownloadError by mutableStateOf("")
        private set
    private var voiceDownloadJob: Job? = null
    private var pendingVoiceModeAfterDownload: String? = null

    // In-App Self-Update (served from official M-Weft HTTPS update channel)
    var availableUpdate by mutableStateOf<AppUpdateManifest?>(null)
        private set
    var showUpdateDialog by mutableStateOf(false)
    var updateCheckBusy by mutableStateOf(false)
        private set
    var updateDownloadBusy by mutableStateOf(false)
        private set
    var updateDownloadProgress by mutableFloatStateOf(0f)
        private set
    var updateDownloadLabel by mutableStateOf("")
        private set
    var updateError by mutableStateOf("")
        private set
    var downloadedUpdateApk by mutableStateOf<java.io.File?>(null)
        private set
    private var updateDownloadJob: Job? = null
    private var updateDownloadCancelled = false
    private var dismissedUpdateKey = ""
    private var lastUpdateCheckAtMs = 0L

    // Host Settings Sub-page States
    var settingsLoading by mutableStateOf(false)
        private set
    var settingsError by mutableStateOf("")
        private set
    var personalizationSettings by mutableStateOf(org.json.JSONObject())
        private set
    var approvalSettings by mutableStateOf(org.json.JSONObject())
        private set
    var notificationSettings by mutableStateOf(org.json.JSONObject())
        private set
    var memoryOverview by mutableStateOf<MemoryOverview?>(null)
        private set
    var memorySphere by mutableStateOf<MemorySphereSnapshot?>(null)
        private set
    var memorySphereLoading by mutableStateOf(false)
        private set
    var memorySphereError by mutableStateOf("")
        private set
    var memoryTimelineHits by mutableStateOf<List<MemoryTimelineHit>>(emptyList())
        private set
    var memoryTimelineLoading by mutableStateOf(false)
        private set
    var memoryConsolidatingNow by mutableStateOf(false)
        private set
    val memorySourcesByKey = mutableStateMapOf<String, List<MemorySourceItem>>()
    var usageSummary by mutableStateOf<UsageSummaryData?>(null)
        private set
    var systemStatus by mutableStateOf<SystemStatusData?>(null)
        private set
    var hostDevices by mutableStateOf<List<HostDeviceItem>>(emptyList())
        private set
    var archivedSessions by mutableStateOf<List<ArchivedSessionItem>>(emptyList())
        private set

    // Connection & Account
    var connection by mutableStateOf(ConnectionSummary())
        private set
    var cloudSession by mutableStateOf<CloudSessionInfo?>(null)
        private set
    var cloudComputers by mutableStateOf<List<CloudComputer>>(emptyList())
        private set
    var cloudCodeSent by mutableStateOf(false)
        private set
    var cloudNeedsDeviceConfirm by mutableStateOf(false)
        private set
    var authBusy by mutableStateOf(false)
        private set
    var authError by mutableStateOf("")
        private set
    var lastHostOrigin by mutableStateOf(prefs.lastHostOrigin())

    // Conversations & Active Chat
    var conversations by mutableStateOf<List<ChatConversation>>(emptyList())
        private set
    var activeConversation by mutableStateOf<ChatConversation?>(null)
        private set
    var timeline by mutableStateOf<List<TimelineRow>>(emptyList())
        private set
    var draft by mutableStateOf("")
    var draftAttachments by mutableStateOf<List<DraftAttachment>>(emptyList())
        private set
    private var rawDraftAttachments: List<ChatAttachment> = emptyList()
    var isRunning by mutableStateOf(false)
        private set
    var isLoadingChat by mutableStateOf(false)
        private set
    var chatError by mutableStateOf("")
        private set
    var approvalMode by mutableStateOf(ApprovalMode.Auto)
        private set
    var thinkingEffort by mutableStateOf(ThinkingEffort.Off)
        private set
    var thinkingSupported by mutableStateOf(false)
        private set
    val canToggleThinking: Boolean
        get() = isUsingComputer && (thinkingSupported || selectedModel?.supportsThinking == true)
    var projects by mutableStateOf<List<HostProject>>(emptyList())
        private set
    var selectedProject by mutableStateOf<HostProject?>(null)

    // Models
    var phoneServices by mutableStateOf<List<PhoneServiceSummary>>(emptyList())
        private set
    var phoneModels by mutableStateOf<List<ModelOption>>(emptyList())
        private set
    var hostModels by mutableStateOf<List<ModelOption>>(emptyList())
        private set
    var selectedModel by mutableStateOf<ModelOption?>(null)
        private set
    var chatTarget by mutableStateOf(ChatTarget.Computer)
        private set
    val isUsingComputer: Boolean
        get() = chatTarget == ChatTarget.Computer && connection.isComputerConnected
    var modelBusy by mutableStateOf(false)
        private set
    var modelTestResult by mutableStateOf<Pair<Boolean, String>?>(null)

    // Secondary tabs
    var feedItems by mutableStateOf<List<FeedItem>>(emptyList())
        private set
    var feedLoading by mutableStateOf(false)
        private set
    var goals by mutableStateOf<List<GoalItem>>(emptyList())
        private set
    var schedules by mutableStateOf<List<ScheduleItem>>(emptyList())
        private set
    var goalsLoading by mutableStateOf(false)
        private set
    var libraryItems by mutableStateOf<List<LibraryItem>>(emptyList())
        private set
    var libraryLoading by mutableStateOf(false)
        private set
    var previewTitle by mutableStateOf<String?>(null)
    var previewContent by mutableStateOf<String?>(null)
    var previewImageBytes by mutableStateOf<ByteArray?>(null)
    var hasOlderMessages by mutableStateOf(false)
        private set
    var loadingOlder by mutableStateOf(false)
        private set

    // Unified Steer & Queue coordinator state (Chat Composer + Floating Capsule)
    val turnCoordinator = AndroidTurnCoordinator()
    var queuedTurns by mutableStateOf<List<QueuedTurn>>(emptyList())
        private set
    var turnQueuePaused by mutableStateOf(false)
        private set
    var turnQueuePauseReason by mutableStateOf("")
        private set
    var pendingVoiceConfirm by mutableStateOf<PendingVoiceConfirm?>(null)
        private set
    private var voiceConfirmJob: Job? = null
    private var phoneSteerRestartText: String? = null
    private val phoneMessageReasonings = mutableMapOf<String, String>()

    val unreadFeedCount: Int get() = feedItems.count { !it.read }
    val diagnosticsSummary: String get() = RunDiagnostics.status().optString("state", "ok")

    private var activeHost: HostIdentity? = null
    private var phoneOwnerKey: String = ""
    private var hostPollJob: Job? = null
    private val hostPollWake = Channel<Unit>(Channel.CONFLATED)
    private var notificationPollJob: Job? = null
    private var sendJob: Job? = null
    private var pendingNotificationIntent: Intent? = null
    private var bootstrapFinished = false
    private var pendingSharedText: String? = null
    private var pendingSharedUris: List<Uri> = emptyList()
    private var lastSharedSignature: String = ""
    private var lastSharedAtMs: Long = 0L
    private var voiceReplyWatchJob: Job? = null
    var onRequestNotificationPermission: (() -> Unit)? = null
    var onRequestRecordAudioPermission: ((() -> Unit) -> Unit)? = null
    var onPickVoiceAudio: (() -> Unit)? = null
    var onPickAvatar: (() -> Unit)? = null
    var onRequestRuntimePermissions: ((Array<String>) -> Unit)? = null
    var onPickAttachmentAction: (() -> Unit)? = null
    var onPickPhotosAction: (() -> Unit)? = null
    var onTakePhotoAction: (() -> Unit)? = null
    var onPickDocumentsAction: (() -> Unit)? = null
    private var hostCursor = ""
    private var hostOlderCursor = ""
    private var hostLiveRevision = 0L
    private var pendingOptimisticRow: TimelineRow.UserMessage? = null
    private var optimisticPreSendUserCount = 0
    private var awaitingHostReply = false
    private var activeReplyWait = false
    private var noticeJob: Job? = null

    // In-memory caches to keep chat switches, tab switches, and settings instant (0ms)
    private val timelineCache = LinkedHashMap<String, List<TimelineRow>>(16, 0.75f, true)
    private var cachedApprovals: List<ApprovalItem> = emptyList()
    private var cachedQuestions: List<QuestionItem> = emptyList()
    private var lastFeedLoadedAt = 0L
    private var lastGoalsLoadedAt = 0L
    private var lastLibraryLoadedAt = 0L
    private val settingsLastLoadedAt = mutableMapOf<String, Long>()

    private fun cacheTimeline(chatId: String?, rows: List<TimelineRow>) {
        if (chatId.isNullOrBlank()) return
        timelineCache[chatId] = rows
        while (timelineCache.size > 24) {
            val oldest = timelineCache.keys.firstOrNull() ?: break
            timelineCache.remove(oldest)
        }
    }

    private fun publishTimeline(chatId: String?, rows: List<TimelineRow>) {
        if (timeline != rows) {
            timeline = rows
        }
        cacheTimeline(chatId, rows)
    }

    private fun resolvedPhoneScope(): String {
        if (phoneOwnerKey.isBlank()) {
            val local = phoneEngine.ensureLocalIdentity()
            phoneOwnerKey = Endpoints.ownerKey(local.origin, local.ownerId)
        }
        return phoneOwnerKey
    }

    fun bootstrap() {
        RuntimeLog.init(context)
        NotificationVault.init(context)
        ChatImageCache.init(context)
        PhoneControlEngine.onStopActiveTask = {
            turnCoordinator.pauseQueue("任务已急停，排队指令已暂停")
            clearPendingVoiceConfirm()
            phoneEngine.stopActiveReply()
            isRunning = false
        }
        PhoneControlEngine.onToggleCapsuleVoice = {
            toggleCapsuleVoiceListening()
        }
        turnCoordinator.onChanged = {
            scope.launch { syncTurnCoordinatorState() }
        }
        PhoneControlEngine.onResolveVoiceConfirm = { id, chosenIntent ->
            scope.launch { resolveVoiceConfirm(id, chosenIntent) }
        }
        PhoneControlEngine.onPromoteQueuedTurn = {
            scope.launch {
                val first = queuedTurns.firstOrNull()
                if (first != null) promoteQueuedTurn(first.id)
            }
        }
        PhoneControlEngine.onClearQueuedTurns = {
            scope.launch { clearQueuedTurns() }
        }
        PhoneControlEngine.onResumeQueuedTurns = {
            scope.launch { resumeQueuedTurns() }
        }
        RuntimeLog.i("App", "启动 M-Weft v${BuildConfig.VERSION_NAME} (#${BuildConfig.VERSION_CODE})")
        registerNetworkMonitor()
        if (keepAliveEnabled) {
            WeftKeepAliveService.start(context)
        }
        if (persistentFloatingOrbEnabled && PermissionsCenter.hasOverlayPermission(context)) {
            FloatingCapsuleService.show(context, expanded = false)
        }
        scope.launch {
            refreshVoicePackStatus()
            launch { checkAppUpdate(silent = true) }
            launch { refreshPermissions(probeRoot = false) }
            if (voiceCloneUrl.isNotBlank()) {
                launch { refreshClonedVoices(silent = true) }
            }
            val phoneScope = withContext(Dispatchers.IO) { resolvedPhoneScope() }
            cloudSession = cloudAuthEngine.savedCloudSession()
            if (cloudSession != null) {
                launch { refreshCloudComputers(silent = true) }
                launch { loadUserProfile(silent = true) }
            }
            val savedHost = hostEngine.savedHost()
            if (savedHost != null) {
                activeHost = savedHost
                chatTarget = ChatTarget.Computer
                val ownerKey = Endpoints.ownerKey(savedHost.origin, savedHost.ownerId)
                applyAppearanceForScope(ownerKey)
                connection = ConnectionSummary(
                    isComputerConnected = true,
                    isOnline = false,
                    hostName = "正在连接电脑…",
                    hostOrigin = savedHost.origin,
                    username = savedHost.username,
                    ownerKey = ownerKey,
                    hostId = savedHost.hostId,
                    authSource = savedHost.authSource,
                )
                refreshPhoneModels(phoneScope)
                loadMemorySphereCache(ownerKey)
                refreshHostSession(savedHost)
            } else {
                enterPhoneLocalMode()
            }
            bootstrapFinished = true
            flushPendingShareIfAny()
            syncWidgets()
        }
    }

    private suspend fun enterPhoneLocalMode() {
        hostPollJob?.cancel()
        notificationPollJob?.cancel()
        notificationPollJob = null
        NotificationWorker.cancel(context)
        PhoneBridgeWorker.stop()
        hostEngine.cancelPoll()
        activeHost = null
        chatTarget = ChatTarget.Phone
        val local = phoneEngine.ensureLocalIdentity()
        val ownerKey = Endpoints.ownerKey(local.origin, local.ownerId)
        phoneOwnerKey = ownerKey
        applyAppearanceForScope(ownerKey)
        connection = ConnectionSummary(
            isComputerConnected = false,
            isOnline = true,
            hostName = "手机直连",
            hostOrigin = "",
            username = "本机使用",
            ownerKey = ownerKey,
            hostId = local.hostId,
            authSource = local.authSource,
        )
        hostModels = emptyList()
        projects = emptyList()
        selectedProject = null
        feedItems = emptyList()
        goals = emptyList()
        schedules = emptyList()
        libraryItems = emptyList()
        refreshPhoneModels(ownerKey)
        refreshPhoneConversations(ownerKey)
    }

    fun switchChatTarget(target: ChatTarget) {
        chatError = ""
        modelTestResult = null
        if (target == ChatTarget.Phone) {
            if (chatTarget == ChatTarget.Phone && activeConversation?.isPhone != false) return
            hostPollJob?.cancel()
            hostEngine.cancelPoll()
            isRunning = false
            isLoadingChat = false
            chatTarget = ChatTarget.Phone
            selectedModel = phoneModels.firstOrNull { it.selected } ?: phoneModels.firstOrNull()
            if (activeConversation?.isPhone == false) {
                activeConversation = null
                timeline = emptyList()
            }
            scope.launch { refreshDraftAttachments() }
            return
        }

        // Switching to Computer target
        if (connection.isComputerConnected && activeHost != null) {
            if (!connection.isOnline) {
                retryComputerConnection()
                return
            }
            if (chatTarget == ChatTarget.Computer && activeConversation?.isPhone != true) return
            phoneEngine.stopActiveReply()
            isRunning = false
            isLoadingChat = false
            chatTarget = ChatTarget.Computer
            selectedModel = hostModels.firstOrNull { it.selected } ?: hostModels.firstOrNull()
            if (activeConversation?.isPhone == true) {
                activeConversation = null
                timeline = emptyList()
            }
            scope.launch { refreshDraftAttachments() }
            return
        }

        // Not connected yet: 1-tap auto-reconnect if exactly one online cloud computer is ready
        val onlineComputers = cloudComputers.filter { it.online }
        if (cloudSession != null && onlineComputers.size == 1) {
            connectCloudComputer(onlineComputers.first())
        } else {
            if (cloudSession != null) refreshCloudComputers(silent = false)
            showConnectSheet = true
        }
    }

    private fun applyAppearanceForScope(ownerKey: String) {
        val mode = prefs.appearance(ownerKey)
        appearanceMode = mode
        isDark = resolvedAppearanceDark(mode.key, systemAppearanceDark())
    }

    fun setAppearance(mode: AppearanceMode) {
        appearanceMode = mode
        prefs.setAppearance(connection.ownerKey, mode)
        isDark = resolvedAppearanceDark(mode.key, systemAppearanceDark())
    }

    fun refreshSystemAppearance() {
        isDark = resolvedAppearanceDark(appearanceMode.key, systemAppearanceDark())
    }

    fun updateFontSize(size: Float) {
        fontSize = size.coerceIn(13f, 19f)
        prefs.setFontSize(fontSize)
    }

    fun showNotice(message: String) {
        noticeJob?.cancel()
        noticeMessage = message
        noticeJob = scope.launch {
            delay(2600)
            noticeMessage = null
        }
    }

    fun copyToClipboard(label: String, text: String) {
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
        cm.setPrimaryClip(ClipData.newPlainText(label, text))
        showNotice("已复制到剪贴板")
    }

    // ---- Phone Local Mode ----

    private suspend fun refreshPhoneModels(ownerKey: String = resolvedPhoneScope()) {
        val (services, active) = withContext(Dispatchers.IO) { phoneEngine.listServices(ownerKey) }
        val options = withContext(Dispatchers.IO) { phoneEngine.listModelOptions(ownerKey) }
        phoneServices = services
        phoneModels = options
        if (!isUsingComputer || activeConversation?.isPhone == true || selectedModel == null) {
            selectedModel = active ?: options.firstOrNull()
        }
    }

    private suspend fun refreshPhoneConversations(ownerKey: String) {
        val list = withContext(Dispatchers.IO) { phoneEngine.listConversations(ownerKey) }
        conversations = list
        val lastId = prefs.lastChatId(ownerKey)
        val pick = list.firstOrNull { it.id == activeConversation?.id }
            ?: list.firstOrNull { it.id == lastId }
            ?: list.firstOrNull()
        if (pick != null) {
            openConversation(pick)
        } else {
            activeConversation = null
            timeline = emptyList()
        }
    }

    // ---- Computer Host Mode ----

    fun retryComputerConnection() {
        val host = activeHost ?: return
        if (isLoadingChat) return
        scope.launch {
            refreshHostSession(host)
        }
    }

    fun onAppResumed() {
        permissionStatus = PermissionsCenter.inspectSync(
            context,
            previousRoot = permissionStatus.rootAvailable,
            previousRootDetail = permissionStatus.rootDetail,
        )
        if (chatTarget == ChatTarget.Computer && activeHost != null && !connection.isOnline && !isLoadingChat) {
            retryComputerConnection()
        }
        val now = System.currentTimeMillis()
        if (!updateDownloadBusy && !updateCheckBusy && now - lastUpdateCheckAtMs >= 10 * 60_000L) {
            checkAppUpdate(silent = true)
        }
    }

    private suspend fun refreshHostSession(host: HostIdentity, allowCloudRefresh: Boolean = true) {
        isLoadingChat = true
        chatError = ""
        try {
            val boot = hostEngine.fetchBootstrap(host)
            activeReplyWait = boot.replyWait
            connection = connection.copy(
                isComputerConnected = true,
                isOnline = true,
                hostName = boot.hostName,
                hostId = boot.hostId,
            )
            // Fetch models, projects, remote chats, and phone chats in parallel to slash startup latency
            val phoneScope = resolvedPhoneScope()
            val (modelsRes, projectsRes, remoteChats, phoneChats) = coroutineScope {
                val m = async { runCatching { hostEngine.listHostModels(host) }.getOrDefault(emptyList()) }
                val p = async { runCatching { hostEngine.listProjects(host) }.getOrDefault(emptyList()) }
                val c = async { hostEngine.listChats(host) }
                val ph = async(Dispatchers.IO) { phoneEngine.listConversations(phoneScope) }
                listOf(m.await(), p.await(), c.await(), ph.await())
            }
            @Suppress("UNCHECKED_CAST")
            hostModels = modelsRes as List<ModelOption>
            if (hostModels.isNotEmpty()) {
                selectedModel = hostModels.firstOrNull { it.selected } ?: hostModels.first()
            }
            @Suppress("UNCHECKED_CAST")
            projects = projectsRes as List<HostProject>
            @Suppress("UNCHECKED_CAST")
            val remoteList = remoteChats as List<ChatConversation>
            @Suppress("UNCHECKED_CAST")
            val phoneList = phoneChats as List<ChatConversation>
            conversations = remoteList + phoneList
            val lastId = prefs.lastChatId(connection.ownerKey)
            val target = remoteList.firstOrNull { it.id == activeConversation?.id }
                ?: remoteList.firstOrNull { it.id == lastId }
                ?: remoteList.firstOrNull()
            if (target != null) {
                openConversation(target)
            } else {
                activeConversation = null
                timeline = emptyList()
            }
            refreshSecondaryTabs()
            scope.launch { refreshMemorySphere(silent = true) }
            startNotificationSync(host)
            if (remotePhoneBridgeEnabled) {
                PhoneBridgeWorker.start(context, api, host, connection.hostName)
            }
            pendingNotificationIntent?.let { pending ->
                pendingNotificationIntent = null
                handleNotificationIntent(pending)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiFailure) {
            if (e.status in setOf(401, 403) && allowCloudRefresh && host.authSource == "cloud" && cloudSession != null) {
                // Silently re-mint a fresh cloud relay session when the computer restarted or cookie expired
                val refreshed = runCatching { cloudAuthEngine.connectToComputer(host.hostId) }.getOrNull()
                if (refreshed != null) {
                    activeHost = refreshed
                    connection = connection.copy(
                        hostOrigin = refreshed.origin,
                        ownerKey = Endpoints.ownerKey(refreshed.origin, refreshed.ownerId),
                        hostId = refreshed.hostId,
                    )
                    refreshHostSession(refreshed, allowCloudRefresh = false)
                    return
                }
            }
            if (e.status in setOf(401, 403)) {
                chatError = "电脑登录已失效，请重新连接或切换到本机使用。"
                connection = connection.copy(isOnline = false)
            } else {
                chatError = friendlyError(e)
                connection = connection.copy(isOnline = false)
            }
        } catch (e: Exception) {
            chatError = "暂时连不上电脑（${connection.hostOrigin}），可检查网络或切换到手机模型。"
            connection = connection.copy(isOnline = false)
        } finally {
            isLoadingChat = false
        }
    }

    fun openConversation(conv: ChatConversation) {
        hostPollJob?.cancel()
        hostEngine.cancelPoll()
        sendJob?.cancel()
        phoneEngine.stopActiveReply()
        isRunning = false
        chatError = ""
        activeConversation = conv
        prefs.setLastChatId(connection.ownerKey, conv.id)
        drawerOpen = false

        if (conv.isPhone) {
            chatTarget = ChatTarget.Phone
            selectedModel = phoneModels.firstOrNull { it.selected } ?: phoneModels.firstOrNull()
            scope.launch {
                val phoneScope = withContext(Dispatchers.IO) { resolvedPhoneScope() }
                timeline = withContext(Dispatchers.IO) { phoneEngine.loadTimeline(phoneScope, conv.id) }
                refreshDraftAttachments()
                flushPendingShareIfAny()
            }
        } else {
            val host = activeHost ?: return
            chatTarget = ChatTarget.Computer
            syncSelectedHostModelForProfile(conv.selectedModelProfileId)
            approvalMode = prefs.approvalMode(connection.ownerKey, conv.id)
            hostTimeline.reset()
            hostCursor = ""
            hostOlderCursor = ""
            hasOlderMessages = false
            loadingOlder = false
            hostLiveRevision = 0L
            pendingOptimisticRow = null
            optimisticPreSendUserCount = 0
            awaitingHostReply = false
            thinkingEffort = ThinkingEffort.Off
            thinkingSupported = selectedModel?.supportsThinking == true
            cachedApprovals = emptyList()
            cachedQuestions = emptyList()
            // Show cached messages instantly (0ms) while syncing latest delta in background
            timeline = timelineCache[conv.id].orEmpty()
            scope.launch {
                refreshDraftAttachments()
                flushPendingShareIfAny()
            }
            startHostConversation(host, conv)
        }
    }

    fun loadOlderMessages() {
        val host = activeHost ?: return
        val conv = activeConversation ?: return
        if (conv.isPhone || !hasOlderMessages || hostOlderCursor.isBlank() || loadingOlder) return
        scope.launch {
            loadingOlder = true
            try {
                val page = hostEngine.loadOlderChatEvents(host, conv.id, hostOlderCursor)
                hasOlderMessages = page.hasOlder
                hostOlderCursor = page.olderCursor
                val projected = withContext(Dispatchers.Default) {
                    hostTimeline.merge(page.raw, older = true)
                    hostTimeline.project(cachedApprovals, cachedQuestions, sessionRunning = isRunning)
                }
                publishTimeline(conv.id, mergeOptimistic(projected))
            } catch (e: Exception) {
                showNotice("加载更早消息失败：${friendlyError(e)}")
            } finally {
                loadingOlder = false
            }
        }
    }

    private fun mergeOptimistic(projected: List<TimelineRow>): List<TimelineRow> {
        val pending = pendingOptimisticRow
        val base = if (pending != null) {
            val userRows = projected.filterIsInstance<TimelineRow.UserMessage>()
            val seen = userRows.lastOrNull()
            val textMatched = seen != null && seen.text.trim() == pending.text.trim()
            val imageMatched = seen != null && pending.images.isNotEmpty() && seen.images.isNotEmpty() &&
                (seen.text.isBlank() || pending.text.trim() in setOf("[图片]", "[附件]"))
            val countAdvanced = userRows.size > optimisticPreSendUserCount
            if (countAdvanced || textMatched || imageMatched) {
                pendingOptimisticRow = null
                projected
            } else {
                projected + pending
            }
        } else {
            projected
        }
        val last = base.lastOrNull()
        val replyAppeared = last is TimelineRow.AssistantMessage ||
            last is TimelineRow.StatusNote ||
            last is TimelineRow.ApprovalCard ||
            last is TimelineRow.QuestionCard
        if (replyAppeared && pendingOptimisticRow == null) {
            awaitingHostReply = false
        }
        return if (awaitingHostReply && !replyAppeared) {
            base + TimelineRow.AssistantMessage(
                id = "optimistic-wait-reply",
                text = "",
                streaming = true,
                phase = if (thinkingEffort != ThinkingEffort.Off) "reasoning" else "waiting",
            )
        } else {
            base
        }
    }

    private fun startHostConversation(host: HostIdentity, conv: ChatConversation) {
        hostPollJob = scope.launch {
            isLoadingChat = timeline.isEmpty()
            var lastKnownHostRunning = false
            try {
                val (page, meta) = coroutineScope {
                    val p = async { hostEngine.loadChatEvents(host, conv.id) }
                    val m = async { hostEngine.fetchChatMeta(host, conv.id) }
                    p.await() to m.await()
                }
                hostCursor = page.cursor
                hostOlderCursor = page.olderCursor
                hasOlderMessages = page.hasOlder
                hostLiveRevision = page.liveRevision
                lastKnownHostRunning = (meta?.running == true) || page.running
                isRunning = lastKnownHostRunning || awaitingHostReply || pendingOptimisticRow != null
                approvalMode = meta?.approvalMode ?: page.approvalMode
                if (meta != null) {
                    thinkingEffort = meta.thinkingEffort
                }
                val resolvedSession = meta?.sessionId?.ifBlank { null }
                    ?: page.sessionId.ifBlank { conv.sessionId }
                val resolvedModelProfile = meta?.selectedModelProfileId?.ifBlank { null }
                    ?: conv.selectedModelProfileId
                if (resolvedSession != conv.sessionId || resolvedModelProfile != conv.selectedModelProfileId) {
                    val updatedConv = conv.copy(
                        sessionId = resolvedSession,
                        selectedModelProfileId = resolvedModelProfile,
                    )
                    activeConversation = updatedConv
                    conversations = conversations.map { if (it.id == conv.id) updatedConv else it }
                }
                if (resolvedModelProfile.isNotBlank()) {
                    syncSelectedHostModelForProfile(resolvedModelProfile)
                }
                if (resolvedSession.isNotBlank()) {
                    scope.launch {
                        hostEngine.fetchSessionThinking(host, resolvedSession)?.let { ts ->
                            thinkingSupported = ts.supported
                            thinkingEffort = ts.effort
                        }
                    }
                } else {
                    thinkingSupported = selectedModel?.supportsThinking == true
                }
                // Project events off the main thread and render immediately without waiting for approvals/questions
                val initialProjected = withContext(Dispatchers.Default) {
                    hostTimeline.merge(page.raw)
                    hostTimeline.project(emptyList(), emptyList(), sessionRunning = lastKnownHostRunning)
                }
                publishTimeline(conv.id, mergeOptimistic(initialProjected))
                connection = connection.copy(isOnline = true)
                isLoadingChat = false

                // Load approvals & questions in parallel only if session exists
                if (resolvedSession.isNotBlank()) {
                    val (approvals, questions) = coroutineScope {
                        val a = async { hostEngine.loadApprovals(host, resolvedSession) }
                        val q = async { hostEngine.loadQuestions(host, resolvedSession) }
                        a.await() to q.await()
                    }
                    cachedApprovals = approvals
                    cachedQuestions = questions
                    if (approvals.isNotEmpty() || questions.isNotEmpty()) {
                        val withCards = withContext(Dispatchers.Default) {
                            hostTimeline.project(approvals, questions, sessionRunning = lastKnownHostRunning)
                        }
                        publishTimeline(conv.id, mergeOptimistic(withCards))
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!isActive || activeConversation?.id != conv.id) return@launch
                chatError = friendlyError(e)
                if (e !is IllegalArgumentException) {
                    connection = connection.copy(isOnline = false)
                }
                return@launch
            } finally {
                isLoadingChat = false
            }

            // Live change polling loop: instant wake-on-send, publish deltas BEFORE secondary meta/approval fetches
            while (isActive && activeConversation?.id == conv.id) {
                try {
                    val waitMs = if (activeReplyWait) 15_000 else 0
                    if (waitMs == 0) {
                        val activeBusy = isRunning || awaitingHostReply || pendingOptimisticRow != null
                        val sleepMs = when {
                            activeBusy && voiceCallActive -> 200L
                            activeBusy -> 450L
                            else -> 2500L
                        }
                        // Wake immediately if sendToHost submits a new message while idle
                        withTimeoutOrNull(sleepMs) { hostPollWake.receive() }
                    }
                    val prevLiveRev = hostLiveRevision
                    val next = if (hostCursor.isNotBlank()) {
                        hostEngine.pollChatChanges(host, conv.id, hostCursor, hostLiveRevision, waitMs)
                    } else {
                        hostEngine.loadChatEvents(host, conv.id)
                    }
                    if (next.cursor.isNotBlank()) hostCursor = next.cursor
                    val liveChanged = next.liveRevision != prevLiveRev
                    if (next.liveRevision >= hostLiveRevision) hostLiveRevision = next.liveRevision

                    // 1) Publish timeline delta IMMEDIATELY so chat & voice TTS get text with 0 extra roundtrips
                    if (next.hasDurableDelta || liveChanged) {
                        val immediateRunning = next.running || lastKnownHostRunning
                        val projected = withContext(Dispatchers.Default) {
                            hostTimeline.merge(next.raw)
                            hostTimeline.project(cachedApprovals, cachedQuestions, sessionRunning = immediateRunning)
                        }
                        publishTimeline(conv.id, mergeOptimistic(projected))
                    }

                    // 2) Only fetch secondary metadata/approvals when durable changes landed or idle-checking completion
                    val shouldCheckMeta = next.hasDurableDelta || (!liveChanged && (lastKnownHostRunning || awaitingHostReply))
                    val sid = next.sessionId.ifBlank { activeConversation?.sessionId.orEmpty() }
                    val meta = if (shouldCheckMeta) hostEngine.fetchChatMeta(host, conv.id) else null
                    val hostRunningNow = if (liveChanged && next.running) {
                        true
                    } else {
                        (meta?.running ?: lastKnownHostRunning) || next.running
                    }
                    val runningChanged = hostRunningNow != lastKnownHostRunning
                    val hostJustFinished = lastKnownHostRunning && !hostRunningNow
                    lastKnownHostRunning = hostRunningNow

                    if (sid.isNotBlank() && (next.hasDurableDelta || runningChanged || cachedApprovals.isNotEmpty() || cachedQuestions.isNotEmpty())) {
                        val (approvals, questions) = coroutineScope {
                            val a = async { hostEngine.loadApprovals(host, sid) }
                            val q = async { hostEngine.loadQuestions(host, sid) }
                            a.await() to q.await()
                        }
                        if (approvals != cachedApprovals || questions != cachedQuestions || runningChanged) {
                            cachedApprovals = approvals
                            cachedQuestions = questions
                            val updated = withContext(Dispatchers.Default) {
                                hostTimeline.project(cachedApprovals, cachedQuestions, sessionRunning = hostRunningNow)
                            }
                            publishTimeline(conv.id, mergeOptimistic(updated))
                        }
                    } else if (runningChanged) {
                        val updated = withContext(Dispatchers.Default) {
                            hostTimeline.project(cachedApprovals, cachedQuestions, sessionRunning = hostRunningNow)
                        }
                        publishTimeline(conv.id, mergeOptimistic(updated))
                    }
                    isRunning = hostRunningNow || awaitingHostReply || pendingOptimisticRow != null
                    if (hostJustFinished && !isRunning) {
                        val lastNote = timeline.lastOrNull() as? TimelineRow.StatusNote
                        if (lastNote != null && (lastNote.isError || lastNote.text.contains("已停止"))) {
                            turnCoordinator.pauseQueue("上一轮未正常结束，排队指令已暂停")
                        } else {
                            drainNextQueuedTurnIfIdle()
                        }
                    }
                    if (meta != null) {
                        approvalMode = meta.approvalMode
                    } else if (next.approvalMode != ApprovalMode.Auto || approvalMode == ApprovalMode.Auto) {
                        approvalMode = next.approvalMode
                    }
                    if (!connection.isOnline) connection = connection.copy(isOnline = true)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: ApiFailure) {
                    if (!isActive || activeConversation?.id != conv.id) return@launch
                    if (e.message == "CURSOR_RESET_REQUIRED" || e.status == 409) {
                        hostTimeline.reset()
                        hostCursor = ""
                        hostLiveRevision = 0L
                        delay(300)
                    } else {
                        connection = connection.copy(isOnline = false)
                        delay(3000)
                    }
                } catch (_: Exception) {
                    if (!isActive || activeConversation?.id != conv.id) return@launch
                    connection = connection.copy(isOnline = false)
                    delay(3500)
                }
            }
        }
    }

    fun createNewChat(forcePhone: Boolean = !isUsingComputer) {
        drawerOpen = false
        chatError = ""
        hostPollJob?.cancel()
        hostEngine.cancelPoll()
        phoneEngine.stopActiveReply()
        hostTimeline.reset()
        hostCursor = ""
        hostLiveRevision = 0L
        pendingOptimisticRow = null
        awaitingHostReply = false
        cachedApprovals = emptyList()
        cachedQuestions = emptyList()
        isRunning = false
        isLoadingChat = false
        activeConversation = null
        timeline = emptyList()
        if (forcePhone || activeHost == null || !connection.isComputerConnected) {
            chatTarget = ChatTarget.Phone
            selectedModel = phoneModels.firstOrNull { it.selected } ?: phoneModels.firstOrNull()
        } else {
            chatTarget = ChatTarget.Computer
            selectedModel = hostModels.firstOrNull { it.selected } ?: hostModels.firstOrNull()
        }
        scope.launch { refreshDraftAttachments() }
    }

    fun deleteConversation(conv: ChatConversation) {
        scope.launch {
            if (!conv.isPhone) {
                val host = activeHost ?: return@launch
                if (conv.sessionId.isBlank()) {
                    showNotice("该对话暂不支持删除")
                    return@launch
                }
                try {
                    hostEngine.deleteRemoteSession(host, conv.sessionId)
                    timelineCache.remove(conv.id)
                    conversations = conversations.filterNot { it.id == conv.id }
                    if (activeConversation?.id == conv.id) {
                        activeConversation = null
                        timeline = emptyList()
                        conversations.firstOrNull()?.let { openConversation(it) }
                    }
                    showNotice("已删除电脑对话")
                } catch (e: Exception) {
                    showNotice("删除失败：${friendlyError(e)}")
                }
                return@launch
            }
            val phoneScope = withContext(Dispatchers.IO) { resolvedPhoneScope() }
            withContext(Dispatchers.IO) { phoneEngine.deleteConversation(phoneScope, conv.id) }
            conversations = conversations.filterNot { it.id == conv.id }
            if (activeConversation?.id == conv.id) {
                activeConversation = null
                timeline = emptyList()
                conversations.firstOrNull()?.let { openConversation(it) }
            }
            showNotice("已删除对话")
        }
    }

    fun archiveConversation(conv: ChatConversation) {
        if (conv.isPhone || conv.sessionId.isBlank()) return
        val host = activeHost ?: return
        scope.launch {
            try {
                hostEngine.archiveRemoteSession(host, conv.sessionId)
                timelineCache.remove(conv.id)
                conversations = conversations.filterNot { it.id == conv.id }
                if (activeConversation?.id == conv.id) {
                    activeConversation = null
                    timeline = emptyList()
                    conversations.firstOrNull()?.let { openConversation(it) }
                }
                showNotice("已归档对话")
            } catch (e: Exception) {
                showNotice("归档失败：${friendlyError(e)}")
            }
        }
    }

    fun renameConversation(conv: ChatConversation, newTitle: String) {
        val trimmed = newTitle.trim()
        if (trimmed.isBlank()) return
        scope.launch {
            if (!conv.isPhone) {
                val host = activeHost ?: return@launch
                if (conv.sessionId.isBlank()) return@launch
                try {
                    hostEngine.renameRemoteSession(host, conv.sessionId, trimmed)
                    conversations = conversations.map { if (it.id == conv.id) it.copy(title = trimmed) else it }
                    if (activeConversation?.id == conv.id) {
                        activeConversation = activeConversation?.copy(title = trimmed)
                    }
                    showNotice("已重命名对话")
                } catch (e: Exception) {
                    showNotice("重命名失败：${friendlyError(e)}")
                }
                return@launch
            }
            val phoneScope = withContext(Dispatchers.IO) { resolvedPhoneScope() }
            withContext(Dispatchers.IO) { phoneEngine.renameConversation(phoneScope, conv.id, trimmed) }
            conversations = conversations.map { if (it.id == conv.id) it.copy(title = trimmed) else it }
            if (activeConversation?.id == conv.id) {
                activeConversation = activeConversation?.copy(title = trimmed)
            }
        }
    }

    // ---- Sending / Steer & Queue / Stopping / Approvals / Questions ----

    private fun syncTurnCoordinatorState() {
        val snap = turnCoordinator.snapshot()
        queuedTurns = snap
        turnQueuePaused = turnCoordinator.isPaused()
        turnQueuePauseReason = turnCoordinator.pauseReason()
        PhoneControlEngine.syncTurnQueueState(
            count = snap.size,
            headPreview = snap.firstOrNull()?.text.orEmpty(),
            paused = turnQueuePaused,
        )
    }

    private fun clearPendingVoiceConfirm() {
        voiceConfirmJob?.cancel()
        voiceConfirmJob = null
        pendingVoiceConfirm = null
        PhoneControlEngine.setPendingVoiceConfirm(null)
    }

    fun resolveVoiceConfirm(id: String, chosenIntent: TurnIntent?) {
        val current = pendingVoiceConfirm ?: return
        if (current.id != id) return
        clearPendingVoiceConfirm()
        if (chosenIntent == null) {
            PhoneControlEngine.updateSubtitle("已撤销刚才的语音指令")
            showNotice("已撤销语音指令")
            return
        }
        submitTextWithIntent(
            rawText = current.text,
            intent = chosenIntent,
            source = QueuedTurnSource.FloatingCapsuleVoice,
            fromCapsule = true,
        )
    }

    fun sendDraft(requestedIntent: TurnIntent? = null) {
        val text = draft.trim()
        val hasAtt = rawDraftAttachments.isNotEmpty()
        if (text.isBlank() && !hasAtt) return
        chatError = ""

        if (isRunning) {
            val intent = requestedIntent ?: TurnIntent.Queue
            if (intent == TurnIntent.Queue && !hasAtt) {
                when (val res = turnCoordinator.enqueue(text, QueuedTurnSource.ChatComposer)) {
                    is EnqueueTurnResult.Accepted -> {
                        draft = ""
                        syncTurnCoordinatorState()
                        showNotice("已加入队列 (${res.queueSize}/${AndroidTurnCoordinator.MAX_QUEUE_SIZE})")
                    }
                    is EnqueueTurnResult.QueueFull -> {
                        showNotice("队列已满（最多 ${res.maxSize} 条），请先取消或改为立即插话")
                    }
                    EnqueueTurnResult.Duplicate -> {
                        draft = ""
                        showNotice("相同指令已在队列中")
                    }
                    EnqueueTurnResult.Empty -> Unit
                }
                return
            }
            // Immediate Steer while running!
            dispatchRunningSteer(text = text, fromDraft = true, fromCapsule = false)
            return
        }

        val current = activeConversation
        val routeToPhone = current?.isPhone == true || !isUsingComputer || selectedModel?.source == "phone"
        if (!routeToPhone && activeHost != null && connection.isComputerConnected) {
            sendToHost(activeHost!!, current, text, intent = "queue")
            return
        }

        if (phoneModels.isEmpty() && selectedModel?.source != "phone") {
            showModelSheet = true
            showNotice("请先添加一个手机直连模型，或切换到电脑模式")
            return
        }
        sendToPhone(current?.takeIf { it.isPhone }, text)
    }

    fun submitTextWithIntent(
        rawText: String,
        intent: TurnIntent,
        source: QueuedTurnSource,
        fromCapsule: Boolean = false,
    ) {
        val text = rawText.trim()
        if (text.isEmpty()) return
        if (!isRunning && !PhoneControlEngine.isSessionActive) {
            val current = activeConversation
            val routeToPhone = current?.isPhone == true || !isUsingComputer || selectedModel?.source == "phone"
            if (!routeToPhone && activeHost != null && connection.isComputerConnected) {
                sendToHost(activeHost!!, current, text, intent = "queue", useDraftAttachments = false)
                if (fromCapsule) watchReplyForCapsule()
                return
            }
            if (phoneModels.isEmpty() && selectedModel?.source != "phone") {
                showNotice("请先添加一个手机直连模型，或切换到电脑模式")
                return
            }
            sendToPhone(current?.takeIf { it.isPhone }, text, useDraftAttachments = false)
            if (fromCapsule) watchReplyForCapsule()
            return
        }

        if (intent == TurnIntent.Queue) {
            when (val res = turnCoordinator.enqueue(text, source)) {
                is EnqueueTurnResult.Accepted -> {
                    syncTurnCoordinatorState()
                    val msg = "已排入队列 (${res.queueSize}/${AndroidTurnCoordinator.MAX_QUEUE_SIZE})：$text"
                    if (fromCapsule) PhoneControlEngine.updateSubtitle(msg)
                    showNotice("已加入队列 (${res.queueSize}/${AndroidTurnCoordinator.MAX_QUEUE_SIZE})")
                }
                is EnqueueTurnResult.QueueFull -> {
                    val msg = "队列已满（最多 ${res.maxSize} 条）"
                    if (fromCapsule) PhoneControlEngine.updateSubtitle(msg)
                    showNotice(msg)
                }
                EnqueueTurnResult.Duplicate -> {
                    if (fromCapsule) PhoneControlEngine.updateSubtitle("相同指令已在队列中")
                }
                EnqueueTurnResult.Empty -> Unit
            }
            return
        }

        dispatchRunningSteer(text = text, fromDraft = false, fromCapsule = fromCapsule)
    }

    private fun dispatchRunningSteer(text: String, fromDraft: Boolean, fromCapsule: Boolean) {
        val clean = text.trim()
        val attachmentsCopy = if (fromDraft) rawDraftAttachments.toList() else emptyList()
        if (clean.isEmpty() && attachmentsCopy.isEmpty()) return
        if (fromDraft) {
            draft = ""
            rawDraftAttachments = emptyList()
            draftAttachments = emptyList()
        }

        val current = activeConversation
        val routeToPhone = current?.isPhone == true || !isUsingComputer || selectedModel?.source == "phone"

        if (routeToPhone) {
            if (PhoneControlEngine.isSessionActive) {
                val outcome = PhoneControlEngine.submitLiveSteer(clean)
                val notice = when (outcome) {
                    SteerConflictOutcome.HoldForSensitiveConfirm -> "请先处理当前敏感确认，确认后自动应用插话"
                    SteerConflictOutcome.HoldWhilePaused -> "已暂存插话，点「继续」后立即按新指令执行"
                    SteerConflictOutcome.InjectAfterCurrentAtomicStep -> "当前步骤完成后立即按新指令调整"
                    SteerConflictOutcome.InterruptAndInjectNow -> "已插话并立即调整执行"
                }
                showNotice(notice)
                return
            }
            // Phone-direct regular chat streaming: cleanly interrupt current generation and re-run with steer!
            phoneSteerRestartText = clean
            phoneEngine.stopActiveReply()
            showNotice("已插话，正在按新指示重新生成…")
            if (fromCapsule) PhoneControlEngine.updateSubtitle("已插话，重新规划：$clean")
            return
        }

        // Computer Brain mode: send with native intent="steer" so host immediately steers active turn!
        val host = activeHost
        if (host == null || !connection.isComputerConnected) {
            showNotice("电脑暂未在线，已将指令加入队列")
            turnCoordinator.enqueue(clean, if (fromCapsule) QueuedTurnSource.FloatingCapsuleVoice else QueuedTurnSource.ChatComposer)
            syncTurnCoordinatorState()
            return
        }
        sendToHost(
            host = host,
            conv = current,
            text = clean,
            intent = "steer",
            useDraftAttachments = false,
            explicitAttachments = attachmentsCopy,
        )
        showNotice("已发送插话指令到电脑")
        if (fromCapsule) {
            PhoneControlEngine.updateSubtitle("已立即插话：$clean")
            watchReplyForCapsule()
        }
    }

    fun promoteQueuedTurn(id: String) {
        val promoted = turnCoordinator.promoteToSteer(id) ?: return
        syncTurnCoordinatorState()
        if (isRunning || PhoneControlEngine.isSessionActive) {
            dispatchRunningSteer(promoted.text, fromDraft = false, fromCapsule = false)
        } else {
            submitTextWithIntent(promoted.text, TurnIntent.Steer, promoted.source, fromCapsule = false)
        }
    }

    fun cancelQueuedTurn(id: String) {
        val removed = turnCoordinator.cancel(id) ?: return
        syncTurnCoordinatorState()
        if (draft.isBlank()) draft = removed.text
        showNotice("已取消排队指令")
    }

    fun clearQueuedTurns() {
        val n = turnCoordinator.clearAll()
        syncTurnCoordinatorState()
        if (n > 0) showNotice("已清空 $n 条排队指令")
    }

    fun resumeQueuedTurns() {
        turnCoordinator.resumeQueue()
        syncTurnCoordinatorState()
        if (!isRunning && !PhoneControlEngine.isSessionActive) {
            drainNextQueuedTurnIfIdle()
        } else {
            showNotice("已恢复队列，本轮结束后自动继续")
        }
    }

    private fun drainNextQueuedTurnIfIdle() {
        if (isRunning || PhoneControlEngine.isSessionActive || turnCoordinator.isPaused()) return
        val next = turnCoordinator.popNextIfReady() ?: return
        syncTurnCoordinatorState()
        RuntimeLog.i("TurnQueue", "自动出队执行下一条指令：${next.text.take(40)}")
        submitTextWithIntent(
            rawText = next.text,
            intent = TurnIntent.Queue,
            source = next.source,
            fromCapsule = next.source != QueuedTurnSource.ChatComposer,
        )
    }

    private fun sendToHost(
        host: HostIdentity,
        conv: ChatConversation?,
        text: String,
        intent: String = "queue",
        useDraftAttachments: Boolean = true,
        explicitAttachments: List<ChatAttachment> = emptyList(),
    ) {
        val attachmentsCopy = if (useDraftAttachments) rawDraftAttachments.toList() else explicitAttachments
        val draftBucketId = conv?.id ?: "__host_draft__"
        if (useDraftAttachments) {
            draft = ""
            rawDraftAttachments = emptyList()
            draftAttachments = emptyList()
        }
        isRunning = true
        chatError = ""
        val optimisticImages = attachmentsCopy.filter { it.kind == "image" }.map {
            MessageImageItem(
                id = it.id,
                name = it.name,
                localPath = it.file.absolutePath,
                remoteDurableId = if (it.sha256.isNotBlank()) "sha256:${it.sha256}" else "",
            )
        }
        val optimisticRow = TimelineRow.UserMessage(
            id = "optimistic-${System.currentTimeMillis()}",
            text = text.ifBlank { if (optimisticImages.isNotEmpty()) "[图片]" else "[附件]" },
            attachments = attachmentsCopy.filter { it.kind != "image" }.map { it.name },
            images = optimisticImages,
            pending = true,
        )
        pendingOptimisticRow = optimisticRow
        optimisticPreSendUserCount = if (conv == null || conv.kind == "main") {
            0
        } else {
            hostTimeline.project().count { it is TimelineRow.UserMessage }
        }
        awaitingHostReply = true
        timeline = mergeOptimistic(if (conv == null || conv.kind == "main") emptyList() else hostTimeline.project(cachedApprovals, cachedQuestions, sessionRunning = true))
        val hostId = connection.hostId.ifBlank { host.hostId }
        val modelId = selectedModel?.takeIf { it.source == "host" }?.id.orEmpty()
        sendJob = scope.launch {
            try {
                // Archive sent images before uploading & cleaning up draft copies so chat thumbnails stay crisp immediately
                if (attachmentsCopy.any { it.kind == "image" }) {
                    withContext(Dispatchers.IO) {
                        attachmentsCopy.filter { it.kind == "image" }.forEach { att ->
                            ChatImageCache.archiveImageFile(context, att.file, att.id, att.name, att.sha256)
                        }
                    }
                }
                val (resolvedConv, _) = hostEngine.sendMessage(host, hostId, conv, text, modelId, attachmentsCopy, intent = intent)
                // Clean up local draft attachments after successful host upload
                if (attachmentsCopy.isNotEmpty()) {
                    withContext(Dispatchers.IO) {
                        attachmentsCopy.forEach { att ->
                            runCatching { phoneEngine.removeDraftAttachment(connection.ownerKey, draftBucketId, att.id) }
                        }
                    }
                }
                val switchedChat = conv == null || resolvedConv.id != conv.id
                if (switchedChat) {
                    hostPollJob?.cancel()
                    hostEngine.cancelPoll()
                    hostTimeline.reset()
                    hostCursor = ""
                    hostOlderCursor = ""
                    hasOlderMessages = false
                    hostLiveRevision = 0L
                    activeConversation = resolvedConv
                    conversations = listOf(resolvedConv) + conversations.filterNot { it.id == resolvedConv.id }
                    prefs.setLastChatId(connection.ownerKey, resolvedConv.id)
                    startHostConversation(host, resolvedConv)
                } else {
                    if (resolvedConv.sessionId != conv.sessionId) {
                        activeConversation = resolvedConv
                        conversations = conversations.map { if (it.id == resolvedConv.id) resolvedConv else it }
                    }
                    // Wake the live polling loop immediately instead of blocking on a full 120-event reload
                    hostPollWake.trySend(Unit)
                    if (hostCursor.isBlank()) {
                        val page = hostEngine.loadChatEvents(host, resolvedConv.id)
                        if (page.cursor.isNotBlank()) hostCursor = page.cursor
                        if (page.liveRevision >= hostLiveRevision) hostLiveRevision = page.liveRevision
                        val projected = withContext(Dispatchers.Default) {
                            hostTimeline.merge(page.raw)
                            hostTimeline.project(cachedApprovals, cachedQuestions)
                        }
                        publishTimeline(resolvedConv.id, mergeOptimistic(projected))
                        isRunning = page.running || awaitingHostReply || pendingOptimisticRow != null
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                pendingOptimisticRow = null
                awaitingHostReply = false
                val fallback = withContext(Dispatchers.Default) { hostTimeline.project(cachedApprovals, cachedQuestions) }
                publishTimeline(conv?.id, fallback)
                draft = text
                rawDraftAttachments = attachmentsCopy
                draftAttachments = attachmentsCopy.map { DraftAttachment(it.id, it.name, it.kind, it.sizeBytes) }
                isRunning = false
                val msg = friendlyError(e)
                chatError = msg
                showNotice(msg)
            }
        }
    }

    private fun sendToPhone(
        existing: ChatConversation?,
        text: String,
        useDraftAttachments: Boolean = true,
    ) {
        val attachmentsCopy = if (useDraftAttachments) rawDraftAttachments.toList() else emptyList()
        if (useDraftAttachments) {
            draft = ""
            rawDraftAttachments = emptyList()
            draftAttachments = emptyList()
        }
        isRunning = true

        sendJob = scope.launch {
            val phoneScope = withContext(Dispatchers.IO) { resolvedPhoneScope() }
            val conv = existing ?: run {
                val created = withContext(Dispatchers.IO) {
                    phoneEngine.createConversation(phoneScope, text.take(24).ifBlank { "新对话" })
                }
                ChatConversation(created.id, created.title, isPhone = true, kind = "phone", updatedAt = created.createdAt)
                    .also { c ->
                        activeConversation = c
                        conversations = listOf(c) + conversations
                        prefs.setLastChatId(phoneScope, c.id)
                    }
            }

            fun decoratePhoneTimeline(rows: List<TimelineRow>): List<TimelineRow> = rows.map { row ->
                if (row is TimelineRow.AssistantMessage && row.reasoning.isBlank()) {
                    val saved = phoneMessageReasonings[row.id]
                    if (!saved.isNullOrBlank()) row.copy(reasoning = saved) else row
                } else row
            }

            val baseRows = decoratePhoneTimeline(withContext(Dispatchers.IO) { phoneEngine.loadTimeline(phoneScope, conv.id) })
            val liveImages = attachmentsCopy.filter { it.kind == "image" }.map {
                MessageImageItem(id = it.id, name = it.name, localPath = it.file.absolutePath)
            }
            val userRow = TimelineRow.UserMessage(
                id = "local-u-${System.currentTimeMillis()}",
                text = text.ifBlank { "[图片]" },
                attachments = attachmentsCopy.filter { it.kind != "image" }.map { it.name },
                images = liveImages,
            )
            val streamingId = "local-a-${System.currentTimeMillis()}"
            val liveSteps = mutableListOf<ToolStep>()
            var latestPhase = if (thinkingEffort != ThinkingEffort.Off) "reasoning" else "waiting"
            var latestText = ""
            var latestReasoning = ""

            fun publishStreaming() {
                val extra = mutableListOf<TimelineRow>(userRow)
                if (liveSteps.isNotEmpty()) {
                    extra += TimelineRow.ProgressGroup(
                        id = "live-tools-$streamingId",
                        summary = "手机动作 · ${liveSteps.size} 步",
                        running = false,
                        steps = liveSteps.toList(),
                    )
                }
                extra += TimelineRow.AssistantMessage(
                    id = streamingId,
                    text = latestText,
                    streaming = true,
                    phase = latestPhase,
                    reasoning = latestReasoning,
                )
                timeline = baseRows + extra
            }

            publishStreaming()

            var completedNormally = false
            try {
                phoneEngine.sendMessage(
                    scope = phoneScope,
                    conversationId = conv.id,
                    userText = text,
                    draftAttachments = attachmentsCopy,
                    onPhase = { phase ->
                        scope.launch {
                            latestPhase = phase
                            publishStreaming()
                        }
                    },
                    onDelta = { partial ->
                        scope.launch {
                            latestText = partial
                            latestPhase = "answering"
                            publishStreaming()
                        }
                    },
                    onToolStep = { step ->
                        scope.launch {
                            liveSteps += step
                            publishStreaming()
                        }
                    },
                    onReasoning = { thought ->
                        scope.launch {
                            latestReasoning = thought
                            if (latestText.isBlank()) latestPhase = "reasoning"
                            publishStreaming()
                        }
                    },
                    thinkingEffort = thinkingEffort,
                )
                val loaded = withContext(Dispatchers.IO) { phoneEngine.loadTimeline(phoneScope, conv.id) }
                if (latestReasoning.isNotBlank()) {
                    val lastAssistant = loaded.lastOrNull { it is TimelineRow.AssistantMessage }
                    if (lastAssistant != null) {
                        phoneMessageReasonings[lastAssistant.id] = latestReasoning
                    }
                }
                timeline = decoratePhoneTimeline(loaded)
                conversations = withContext(Dispatchers.IO) { phoneEngine.listConversations(phoneScope) }
                    .let { phoneList ->
                        val remoteList = conversations.filterNot { it.isPhone }
                        remoteList + phoneList
                    }
                activeConversation = conversations.firstOrNull { it.id == conv.id } ?: conv
                completedNormally = true
            } catch (_: ModelCancelled) {
                val steerNext = phoneSteerRestartText
                phoneSteerRestartText = null
                if (!steerNext.isNullOrBlank()) {
                    timeline = decoratePhoneTimeline(withContext(Dispatchers.IO) { phoneEngine.loadTimeline(phoneScope, conv.id) })
                    isRunning = false
                    sendToPhone(conv, steerNext, useDraftAttachments = false)
                    return@launch
                }
                turnCoordinator.pauseQueue("已停止当前回复，排队指令已暂停")
                timeline = decoratePhoneTimeline(withContext(Dispatchers.IO) { phoneEngine.loadTimeline(phoneScope, conv.id) }) +
                    TimelineRow.StatusNote("stopped-${System.currentTimeMillis()}", "已停止生成")
            } catch (e: ModelNotCompleted) {
                turnCoordinator.pauseQueue("生成未完成，排队指令已暂停")
                timeline = decoratePhoneTimeline(withContext(Dispatchers.IO) { phoneEngine.loadTimeline(phoneScope, conv.id) }) +
                    TimelineRow.StatusNote("inc-${System.currentTimeMillis()}", friendlyError(e), isError = true)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val errMsg = friendlyError(e)
                chatError = errMsg
                if (latestText.isBlank()) {
                    draft = text
                }
                turnCoordinator.pauseQueue("执行出错，排队指令已暂停")
                timeline = decoratePhoneTimeline(withContext(Dispatchers.IO) { phoneEngine.loadTimeline(phoneScope, conv.id) }) +
                    TimelineRow.StatusNote("err-${System.currentTimeMillis()}", errMsg, isError = true)
            } finally {
                isRunning = false
                syncTurnCoordinatorState()
                if (completedNormally) {
                    drainNextQueuedTurnIfIdle()
                }
            }
        }
    }

    fun stopReply() {
        val conv = activeConversation ?: return
        turnCoordinator.pauseQueue("已停止当前回复，排队指令已暂停")
        clearPendingVoiceConfirm()
        syncTurnCoordinatorState()
        if (conv.isPhone) {
            phoneSteerRestartText = null
            phoneEngine.stopActiveReply()
            isRunning = false
        } else {
            val host = activeHost ?: return
            val hostId = connection.hostId.ifBlank { host.hostId }
            showNotice("正在停止当前任务…")
            scope.launch {
                val res = runCatching { hostEngine.stopSession(host, hostId, conv.sessionId) }
                pendingOptimisticRow = null
                awaitingHostReply = false
                isRunning = false
                val projected = withContext(Dispatchers.Default) {
                    hostTimeline.project(cachedApprovals, cachedQuestions, sessionRunning = false)
                }
                publishTimeline(conv.id, projected)
                if (res.isSuccess) {
                    showNotice("已发送停止指令")
                } else {
                    showNotice("停止失败：${friendlyError(res.exceptionOrNull()!!)}")
                }
            }
        }
    }

    fun regenerateLastReply() {
        val conv = activeConversation ?: return
        if (!conv.isPhone || isRunning) return
        val lastUser = timeline.lastOrNull { it is TimelineRow.UserMessage } as? TimelineRow.UserMessage ?: return
        sendToPhone(conv, lastUser.text)
    }

    fun setHostApprovalMode(mode: ApprovalMode) {
        val conv = activeConversation
        approvalMode = mode
        if (conv != null) prefs.setApprovalMode(connection.ownerKey, conv.id, mode)
        val host = activeHost ?: return
        if (conv == null || conv.isPhone) return
        scope.launch {
            try {
                approvalMode = hostEngine.setApprovalMode(host, conv, mode)
                showNotice("已切换为：${approvalMode.label}")
            } catch (e: Exception) {
                showNotice("审批模式切换失败：${friendlyError(e)}")
            }
        }
    }

    fun togglePlanMode() {
        val next = if (approvalMode == ApprovalMode.Plan) ApprovalMode.Auto else ApprovalMode.Plan
        setHostApprovalMode(next)
    }

    fun setSessionThinkingEffort(effort: ThinkingEffort) {
        thinkingEffort = effort
        val host = activeHost
        val sid = activeConversation?.takeIf { !it.isPhone }?.sessionId.orEmpty()
        if (host == null || sid.isBlank()) {
            showNotice(if (effort == ThinkingEffort.Off) "已关闭深度思考" else "已设为深度思考：${effort.label}")
            return
        }
        scope.launch {
            try {
                val res = hostEngine.setSessionThinking(host, sid, effort)
                thinkingSupported = res.supported
                thinkingEffort = res.effort
                showNotice(if (res.effort == ThinkingEffort.Off) "已关闭深度思考" else "思考模式：${res.effort.label}")
            } catch (e: Exception) {
                showNotice("思考模式切换失败：${friendlyError(e)}")
            }
        }
    }

    fun decideApproval(
        item: ApprovalItem,
        allow: Boolean,
        scopeValue: String? = null,
        workProjectId: String? = null,
    ) {
        val host = activeHost ?: return
        scope.launch {
            try {
                val effectiveProjectId = if (item.isWorkSwitch && allow) {
                    workProjectId?.takeIf { it.isNotBlank() }
                        ?: activeConversation?.projectId?.takeIf { it.isNotBlank() }
                        ?: projects.firstOrNull { !it.revoked }?.id
                } else {
                    null
                }
                if (item.isWorkSwitch && allow && effectiveProjectId.isNullOrBlank()) {
                    showNotice("请先在电脑端添加一个项目目录，再切换到工作模式。")
                    return@launch
                }
                val effectiveScope = if (item.isWorkSwitch) {
                    if (allow) "once" else null
                } else {
                    scopeValue
                }
                val receipt = hostEngine.decideApproval(
                    host = host,
                    sessionId = item.sessionId,
                    approvalId = item.id,
                    allow = allow,
                    scope = effectiveScope,
                    workProjectId = effectiveProjectId,
                )
                val workSessionId = receipt.optJSONObject("approval")
                    ?.optString("workSessionId")
                    ?.takeUnless { it == "null" }
                    ?.trim()
                    .orEmpty()
                if (item.isWorkSwitch && allow && workSessionId.isNotBlank()) {
                    val chosenProject = projects.firstOrNull { it.id == effectiveProjectId }
                    showNotice("已切换到工作模式，正在打开工作对话…")
                    openWorkSessionById(workSessionId, fallbackProject = chosenProject)
                    return@launch
                }
                showNotice(if (allow) "已批准操作" else "已拒绝操作")
                val conv = activeConversation
                if (conv != null && !conv.isPhone && item.sessionId.isNotBlank()) {
                    val refreshed = runCatching { hostEngine.loadApprovals(host, item.sessionId) }.getOrNull()
                    if (refreshed != null) {
                        cachedApprovals = refreshed
                        val projected = withContext(Dispatchers.Default) {
                            hostTimeline.project(cachedApprovals, cachedQuestions, sessionRunning = isRunning)
                        }
                        publishTimeline(conv.id, mergeOptimistic(projected))
                    }
                }
            } catch (e: Exception) {
                showNotice("操作确认失败：${friendlyError(e)}")
            }
        }
    }

    fun openWorkSessionById(sessionId: String, fallbackProject: HostProject? = null) {
        val host = activeHost ?: return
        val sid = sessionId.trim()
        if (sid.isBlank()) return
        scope.launch {
            try {
                val conv = hostEngine.resolveConversationForSession(
                    host = host,
                    sessionId = sid,
                    fallbackTitle = fallbackProject?.name ?: "工作对话",
                    fallbackProject = fallbackProject,
                )
                conversations = listOf(conv) + conversations.filterNot { it.id == conv.id || it.sessionId == sid }
                openConversation(conv)
            } catch (e: Exception) {
                showNotice("打开工作对话失败：${friendlyError(e)}")
            }
        }
    }

    fun answerQuestion(item: QuestionItem, answer: String) {
        val host = activeHost ?: return
        if (answer.isBlank()) return
        scope.launch {
            try {
                hostEngine.answerQuestion(host, item.sessionId, item.rpcId, answer.trim())
                showNotice("已提交回答")
            } catch (e: Exception) {
                showNotice("提交失败：${friendlyError(e)}")
            }
        }
    }

    // ---- Attachments & Voice ----

    fun attachUri(uri: Uri) {
        scope.launch {
            val phoneScope = withContext(Dispatchers.IO) { resolvedPhoneScope() }
            val useHostBucket = isUsingComputer && activeConversation?.isPhone != true
            val bucketScope = if (useHostBucket) connection.ownerKey else phoneScope
            val bucketId = activeConversation?.id ?: if (useHostBucket) {
                "__host_draft__"
            } else {
                val created = withContext(Dispatchers.IO) { phoneEngine.createConversation(phoneScope, "新对话") }
                ChatConversation(created.id, created.title, isPhone = true, kind = "phone", updatedAt = created.createdAt)
                    .also { c ->
                        activeConversation = c
                        conversations = listOf(c) + conversations
                    }.id
            }
            try {
                withContext(Dispatchers.IO) { phoneEngine.importAttachment(bucketScope, bucketId, uri) }
                refreshDraftAttachments()
            } catch (e: Exception) {
                showNotice("添加附件失败：${friendlyError(e)}")
            }
        }
    }

    fun removeAttachment(attachmentId: String) {
        val useHostBucket = isUsingComputer && activeConversation?.isPhone != true
        val bucketId = activeConversation?.id ?: if (useHostBucket) "__host_draft__" else return
        scope.launch {
            val bucketScope = if (useHostBucket) connection.ownerKey else withContext(Dispatchers.IO) { resolvedPhoneScope() }
            withContext(Dispatchers.IO) { phoneEngine.removeDraftAttachment(bucketScope, bucketId, attachmentId) }
            refreshDraftAttachments()
        }
    }

    private suspend fun refreshDraftAttachments() {
        val useHostBucket = isUsingComputer && activeConversation?.isPhone != true
        val bucketId = activeConversation?.id ?: if (useHostBucket) "__host_draft__" else {
            rawDraftAttachments = emptyList()
            draftAttachments = emptyList()
            return
        }
        val bucketScope = if (useHostBucket) connection.ownerKey else withContext(Dispatchers.IO) { resolvedPhoneScope() }
        val list = withContext(Dispatchers.IO) { phoneEngine.listDraftAttachments(bucketScope, bucketId) }
        rawDraftAttachments = list
        draftAttachments = list.map { DraftAttachment(it.id, it.name, it.kind, it.sizeBytes, it.file.absolutePath) }
    }

    fun appendVoiceTranscript(text: String) {
        val clean = text.trim()
        if (clean.isEmpty()) return
        draft = if (draft.isBlank()) clean else "$draft $clean"
    }

    fun refreshVoicePackStatus() {
        scope.launch {
            val (ready, bytes) = withContext(Dispatchers.IO) {
                localVoiceEngine.isVoicePackReady() to localVoiceEngine.installedPackBytes()
            }
            voicePackInstalled = ready
            voicePackSizeText = if (bytes > 0L) {
                String.format("%.0f MB", bytes / (1024f * 1024f))
            } else if (ready) {
                "已内置"
            } else {
                ""
            }
        }
    }

    fun startVoicePackDownload() {
        if (voiceDownloadBusy) return
        if (!localVoiceEngine.isEngineAvailable()) {
            voiceDownloadError = "当前安装包未包含 sherpa-onnx 离线语音引擎。"
            return
        }
        voiceDownloadBusy = true
        voiceDownloadError = ""
        voiceDownloadProgress = 0f
        voiceDownloadLabel = "正在连接下载服务器…"
        voiceDownloadJob = scope.launch {
            try {
                localVoiceEngine.downloadVoicePack { frac, label ->
                    voiceDownloadProgress = frac
                    voiceDownloadLabel = label
                }
                voiceDownloadBusy = false
                refreshVoicePackStatus()
                voicePackInstalled = true
                showVoiceDownloadDialog = false
                showNotice("离线语音模型已下载并就绪")
                val pending = pendingVoiceModeAfterDownload
                pendingVoiceModeAfterDownload = null
                if (pending == "call") {
                    startVoiceCall()
                }
            } catch (e: CancellationException) {
                voiceDownloadBusy = false
                voiceDownloadLabel = ""
                voiceDownloadProgress = 0f
                showNotice("已取消下载")
            } catch (e: Exception) {
                voiceDownloadBusy = false
                voiceDownloadError = "下载失败：${friendlyError(e)}"
            }
        }
    }

    fun cancelVoicePackDownload() {
        localVoiceEngine.cancelDownload()
        voiceDownloadJob?.cancel()
        voiceDownloadJob = null
        voiceDownloadBusy = false
        voiceDownloadProgress = 0f
        voiceDownloadLabel = ""
    }

    fun deleteLocalVoicePack() {
        if (voiceDownloadBusy) return
        scope.launch {
            withContext(Dispatchers.IO) { localVoiceEngine.deleteDownloadedModels() }
            refreshVoicePackStatus()
            showNotice("已清理本地语音模型缓存")
        }
    }

    private fun buildRemoteTranscriberOrNull(): (suspend (ByteArray) -> String?)? {
        if (!isVoiceSttApiConfigured) return null
        val url = voiceApiBaseUrl
        val key = voiceApiKey
        val model = voiceSttApiModel
        return { wav ->
            VoiceApiClient.transcribeWav(url, key, model, wav, "auto").getOrNull()
        }
    }

    fun startVoiceBar() {
        val useApiStt = isVoiceSttApiConfigured
        if (!useApiStt && !voicePackInstalled && !localVoiceEngine.isVoicePackReady()) {
            pendingVoiceModeAfterDownload = "bar"
            voiceDownloadError = ""
            showVoiceDownloadDialog = true
            return
        }
        val launch = {
            if (!voiceCallActive) {
                voiceBarActive = true
                voiceBarBusy = false
                voiceBarZone = VoiceBarZone.Send
                voiceBarTranscript = ""
                voiceAmplitude = 0f
                localVoiceEngine.startVoiceBarRecording(
                    requireLocalAsr = !useApiStt,
                    onAmplitude = { amp -> if (voiceBarActive) voiceAmplitude = amp },
                    onPartialText = { txt -> if (voiceBarActive) voiceBarTranscript = txt },
                    onError = { msg ->
                        voiceBarActive = false
                        voiceAmplitude = 0f
                        showNotice(msg)
                    },
                )
            }
        }
        val requester = onRequestRecordAudioPermission
        if (requester != null) {
            requester(launch)
        } else {
            launch()
        }
    }

    fun updateVoiceBarZone(zone: VoiceBarZone) {
        if (voiceBarActive && voiceBarZone != zone) {
            voiceBarZone = zone
        }
    }

    fun finishVoiceBar() {
        if (!voiceBarActive) return
        val zone = voiceBarZone
        if (zone == VoiceBarZone.Cancel) {
            localVoiceEngine.cancelVoiceBarRecording()
            voiceBarActive = false
            voiceBarBusy = false
            voiceBarTranscript = ""
            voiceAmplitude = 0f
            showNotice("已取消语音")
            return
        }
        voiceBarBusy = true
        val remoteTranscriber = buildRemoteTranscriberOrNull()
        scope.launch {
            val finalText = runCatching { localVoiceEngine.finishVoiceBarRecording(remoteTranscriber) }
                .getOrDefault("")
                .ifBlank { voiceBarTranscript.trim() }
            voiceBarActive = false
            voiceBarBusy = false
            voiceBarTranscript = ""
            voiceAmplitude = 0f
            if (finalText.isBlank()) {
                showNotice("没有识别到语音内容")
                return@launch
            }
            if (zone == VoiceBarZone.ToText) {
                appendVoiceTranscript(finalText)
                showNotice("已转为文字，可继续编辑")
            } else {
                draft = finalText
                sendDraft()
            }
        }
    }

    fun cancelVoiceBar() {
        if (!voiceBarActive) return
        localVoiceEngine.cancelVoiceBarRecording()
        voiceBarActive = false
        voiceBarBusy = false
        voiceBarTranscript = ""
        voiceAmplitude = 0f
    }

    fun startVoiceCall() {
        val useApiStt = isVoiceSttApiConfigured
        if (!useApiStt && !voicePackInstalled && !localVoiceEngine.isVoicePackReady()) {
            pendingVoiceModeAfterDownload = "call"
            voiceDownloadError = ""
            showVoiceDownloadDialog = true
            return
        }
        val launch = {
            if (!voiceCallActive) {
                drawerOpen = false
                voiceCallActive = true
                voiceCallMuted = false
                voiceCallPhase = VoiceCallPhase.Loading
                voiceCallUserSubtitle = ""
                voiceCallAiSubtitle = ""
                voiceAmplitude = 0f
                WeftKeepAliveService.startForVoice(context)
                scope.launch {
                    val ready = if (useApiStt) {
                        if (localVoiceEngine.isBundledAvailable()) localVoiceEngine.ensureAsrReady()
                        true
                    } else {
                        coroutineScope {
                            val a = async { localVoiceEngine.ensureAsrReady() }
                            val v = async { localVoiceEngine.ensureVadReady() }
                            a.await() && v.await()
                        }
                    }
                    if (!voiceCallActive) return@launch
                    if (!ready) {
                        voiceCallActive = false
                        showNotice("离线语音模型未加载，请下载离线语音包或开启语音识别 API。")
                        return@launch
                    }
                    voiceCallPhase = VoiceCallPhase.Listening
                    localVoiceEngine.startVoiceCallListening(
                        shouldListen = {
                            voiceCallActive && !voiceCallMuted && voiceCallPhase == VoiceCallPhase.Listening
                        },
                        remoteTranscriber = buildRemoteTranscriberOrNull(),
                        onAmplitude = { amp ->
                            if (voiceCallActive && voiceCallPhase == VoiceCallPhase.Listening) {
                                voiceAmplitude = amp
                            }
                        },
                        onLivePartial = { partial ->
                            if (voiceCallActive && voiceCallPhase == VoiceCallPhase.Listening) {
                                voiceCallUserSubtitle = partial
                            }
                        },
                        onUtteranceFinal = { text ->
                            if (voiceCallActive && voiceCallPhase == VoiceCallPhase.Listening) {
                                submitVoiceCallUtterance(text)
                            }
                        },
                        onError = { msg ->
                            endVoiceCall()
                            showNotice(msg)
                        },
                    )
                }
            }
        }
        val requester = onRequestRecordAudioPermission
        if (requester != null) {
            requester(launch)
        } else {
            launch()
        }
    }

    private fun submitVoiceCallUtterance(text: String) {
        val clean = text.trim()
        if (clean.isBlank() || !voiceCallActive) return
        voiceCallUserSubtitle = clean
        voiceCallAiSubtitle = ""
        voiceCallSpeakProgress = 0f
        voiceCallPhase = VoiceCallPhase.Thinking
        voiceAmplitude = 0f
        localVoiceEngine.stopSpeaking()

        val prevAssistantId = timeline.lastOrNull { it is TimelineRow.AssistantMessage }?.id
        val prevAssistantLen = (timeline.lastOrNull { it is TimelineRow.AssistantMessage } as? TimelineRow.AssistantMessage)
            ?.text?.length ?: 0

        draft = clean
        sendDraft()

        voiceReplyWatchJob?.cancel()
        val gen = localVoiceEngine.nextSpeakGeneration()
        voiceReplyWatchJob = scope.launch {
            val prefetchQueue = Channel<Pair<String, Deferred<PreparedSpeechClip?>>>(capacity = 4)
            var emittedAny = false
            var playedAnyAudio = false
            try {
                coroutineScope {
                    // Consumer: plays prefetched audio clips back-to-back with ~0ms gap and tracks real scroll progress
                    val playerJob = launch {
                        var spokenCharsSoFar = 0
                        for ((chunkText, deferredClip) in prefetchQueue) {
                            if (!voiceCallActive || gen != localVoiceEngine.currentSpeakGeneration()) break
                            if (PhoneControlEngine.isSessionActive) {
                                // Silent visual mode while controlling phone: never speak over music/WeChat/Soul
                                localVoiceEngine.stopSpeaking()
                                PhoneControlEngine.updateSubtitle(stripMarkdownForSpeech(chunkText))
                                continue
                            }
                            val clip = deferredClip.await() ?: continue
                            if (!voiceCallActive || gen != localVoiceEngine.currentSpeakGeneration()) break
                            voiceCallPhase = VoiceCallPhase.Speaking
                            val cleanChunk = stripMarkdownForSpeech(chunkText)
                            if (voiceCallAiSubtitle.isBlank()) {
                                voiceCallAiSubtitle = cleanChunk
                            }
                            val chunkLen = cleanChunk.length.coerceAtLeast(1)
                            val chunkStart = spokenCharsSoFar
                            val ok = localVoiceEngine.playPreparedSpeechClip(
                                clip = clip,
                                generation = gen,
                                onAmplitude = { amp ->
                                    if (voiceCallActive && voiceCallPhase == VoiceCallPhase.Speaking) {
                                        voiceAmplitude = amp
                                    }
                                },
                                onProgress = { clipFrac ->
                                    if (voiceCallActive && gen == localVoiceEngine.currentSpeakGeneration()) {
                                        val totalLen = voiceCallAiSubtitle.length.coerceAtLeast(chunkStart + chunkLen)
                                        val currentPos = chunkStart + chunkLen * clipFrac
                                        voiceCallSpeakProgress = (currentPos / totalLen.toFloat()).coerceIn(0f, 1f)
                                    }
                                },
                            )
                            if (ok) playedAnyAudio = true
                            spokenCharsSoFar += chunkLen
                            if (!ok) break
                        }
                    }

                    // Producer: continuously tracks streamed reply and prefetches next TTS clips concurrently
                    try {
                        var consumedChars = 0
                        var pendingBuffer = ""
                        var activeRowId: String? = null
                        var sawReplyStart = false
                        val startedAt = System.currentTimeMillis()

                        while (isActive && voiceCallActive && gen == localVoiceEngine.currentSpeakGeneration()) {
                            val lastAssistant = timeline.lastOrNull { it is TimelineRow.AssistantMessage } as? TimelineRow.AssistantMessage
                            val replyStreaming = isRunning || (lastAssistant?.streaming == true)
                            if (lastAssistant != null && lastAssistant.id != "optimistic-wait-reply") {
                                val isNewReply = lastAssistant.id != prevAssistantId || lastAssistant.text.length > prevAssistantLen
                                if (isNewReply) {
                                    if (activeRowId != lastAssistant.id) {
                                        activeRowId = lastAssistant.id
                                        consumedChars = if (lastAssistant.id == prevAssistantId) prevAssistantLen else 0
                                        pendingBuffer = ""
                                    }
                                    sawReplyStart = true
                                    val fullText = lastAssistant.text
                                    if (fullText.length > consumedChars) {
                                        val delta = fullText.substring(consumedChars)
                                        consumedChars = fullText.length
                                        pendingBuffer += delta
                                        val displayClean = stripMarkdownForSpeech(fullText)
                                        if (displayClean.isNotBlank()) {
                                            voiceCallAiSubtitle = displayClean
                                        }
                                    }
                                    val durableFinal = !lastAssistant.streaming && fullText.isNotBlank()
                                    val (chunks, rest) = extractCohesiveSpeechChunks(
                                        buffer = pendingBuffer,
                                        flush = !replyStreaming || durableFinal,
                                        isFirstChunk = !emittedAny,
                                    )
                                    pendingBuffer = rest
                                    for (chunk in chunks) {
                                        if (!voiceCallActive || gen != localVoiceEngine.currentSpeakGeneration()) break
                                        emittedAny = true
                                        val activeMode = when {
                                            voiceTtsMode == VoiceTtsMode.Api && isVoiceTtsApiConfigured -> VoiceTtsMode.Api
                                            voiceTtsMode == VoiceTtsMode.Cloned -> VoiceTtsMode.Cloned
                                            isVoiceTtsApiConfigured && voiceTtsMode != VoiceTtsMode.Online && voiceTtsMode != VoiceTtsMode.Offline -> VoiceTtsMode.Api
                                            else -> voiceTtsMode
                                        }
                                        val preferOnline = voicePreferOnlineTts
                                        val edgeVoice = edgeVoiceShortName
                                        val apiUrl = voiceApiBaseUrl
                                        val apiKey = voiceApiKey
                                        val apiTtsModel = voiceTtsApiModel
                                        val apiTtsVoice = voiceTtsApiVoice
                                        val cloneUrl = voiceCloneUrl
                                        val cloneToken = voiceCloneToken
                                        val cloneId = selectedClonedVoiceId
                                        val offlineId = voiceSpeakerId
                                        val deferred = async(Dispatchers.IO) {
                                            localVoiceEngine.prepareSpeechClip(
                                                text = chunk,
                                                ttsMode = activeMode,
                                                preferOnline = preferOnline,
                                                edgeVoiceShortName = edgeVoice,
                                                voiceApiUrl = apiUrl,
                                                voiceApiKey = apiKey,
                                                voiceTtsModel = apiTtsModel,
                                                voiceTtsVoice = apiTtsVoice,
                                                voiceCloneUrl = cloneUrl,
                                                voiceCloneToken = cloneToken,
                                                clonedVoiceId = cloneId,
                                                offlineSpeakerId = offlineId,
                                                generation = gen,
                                            )
                                        }
                                        prefetchQueue.send(chunk to deferred)
                                    }
                                }
                            }
                            val finalAssistant = timeline.lastOrNull { it is TimelineRow.AssistantMessage } as? TimelineRow.AssistantMessage
                            val replyComplete = !replyStreaming || (sawReplyStart && finalAssistant != null && !finalAssistant.streaming && finalAssistant.text.isNotBlank())
                            val settled = replyComplete && (sawReplyStart || System.currentTimeMillis() - startedAt > 2_000L)
                            if (settled && pendingBuffer.isBlank()) {
                                break
                            }
                            delay(60L)
                        }
                    } finally {
                        prefetchQueue.close()
                    }
                    playerJob.join()
                }
                if (emittedAny && !playedAnyAudio && voiceCallActive && gen == localVoiceEngine.currentSpeakGeneration()) {
                    showNotice("语音播报暂不可用，请检查网络或切换音色")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (t: Throwable) {
                showNotice("语音播报遇到问题：${friendlyError(t)}")
            } finally {
                prefetchQueue.cancel()
                if (voiceCallActive && gen == localVoiceEngine.currentSpeakGeneration()) {
                    voiceAmplitude = 0f
                    voiceCallPhase = if (voiceCallMuted) VoiceCallPhase.Muted else VoiceCallPhase.Listening
                }
            }
        }
    }

    fun interruptVoiceCall() {
        if (!voiceCallActive) return
        voiceInterruptTick++
        voiceReplyWatchJob?.cancel()
        voiceReplyWatchJob = null
        localVoiceEngine.stopSpeaking()
        if (isRunning) stopReply()
        voiceAmplitude = 0f
        voiceCallMuted = false
        voiceCallPhase = VoiceCallPhase.Listening
    }

    fun toggleVoiceCallMute() {
        if (!voiceCallActive) return
        voiceCallMuted = !voiceCallMuted
        if (voiceCallMuted) {
            voiceAmplitude = 0f
            if (voiceCallPhase == VoiceCallPhase.Listening) {
                voiceCallPhase = VoiceCallPhase.Muted
            }
        } else {
            if (voiceCallPhase == VoiceCallPhase.Muted) {
                voiceCallPhase = VoiceCallPhase.Listening
            }
        }
    }

    fun selectVoiceTtsMode(mode: VoiceTtsMode) {
        if (voiceTtsMode == mode) return
        voiceTtsMode = mode
        prefs.setVoiceTtsMode(mode.key)
        if (mode == VoiceTtsMode.Cloned) {
            refreshClonedVoices(silent = false)
        }
    }

    fun updateVoicePreferOnlineTts(preferOnline: Boolean) {
        selectVoiceTtsMode(if (preferOnline) VoiceTtsMode.Online else VoiceTtsMode.Offline)
        showNotice(
            if (preferOnline) "已切回在线自然女声（断网自动兜底离线）" else "已切为纯离线本地人声",
        )
    }

    fun selectEdgeVoice(voiceKey: String) {
        val option = EDGE_VOICE_SPEAKERS.firstOrNull { it.id == voiceKey || it.shortName == voiceKey } ?: return
        voiceTtsMode = VoiceTtsMode.Online
        prefs.setVoiceTtsMode(VoiceTtsMode.Online.key)
        edgeVoiceShortName = option.id
        prefs.setEdgeVoiceId(option.id)
        showNotice("语音音色：${option.label}")
    }

    fun reusePhoneServiceForVoiceApi(serviceId: String) {
        val creds = phoneEngine.readServiceCredentials(resolvedPhoneScope(), serviceId)
        if (creds == null) {
            showNotice("未读取到该服务的配置")
            return
        }
        val (url, key) = creds
        voiceApiBaseUrl = url
        voiceApiKey = key
        prefs.setVoiceApiBaseUrl(url)
        phoneEngine.saveVoiceApiKey(key)
        discoverVoiceApiModels(url, key)
    }

    fun saveVoiceApiConfig(
        baseUrl: String,
        apiKey: String,
        sttEnabled: Boolean,
        sttModel: String,
        ttsEnabled: Boolean,
        ttsModel: String,
        ttsVoice: String,
    ) {
        val normalized = if (baseUrl.trim().isEmpty()) "" else VoiceApiClient.normalizeBaseUrl(baseUrl)
        if (baseUrl.trim().isNotEmpty() && normalized.isEmpty()) {
            voiceApiStatusText = "地址格式无效，请输入 http(s)://... 服务地址"
            showNotice(voiceApiStatusText)
            return
        }
        voiceApiBaseUrl = normalized
        voiceSttApiEnabled = sttEnabled
        voiceSttApiModel = sttModel.trim()
        voiceTtsApiEnabled = ttsEnabled
        voiceTtsApiModel = ttsModel.trim()
        voiceTtsApiVoice = ttsVoice.trim()
        if (apiKey.isNotBlank()) {
            voiceApiKey = apiKey.trim()
            phoneEngine.saveVoiceApiKey(voiceApiKey)
        }
        prefs.setVoiceApiBaseUrl(voiceApiBaseUrl)
        prefs.setVoiceSttApiEnabled(voiceSttApiEnabled)
        prefs.setVoiceSttApiModel(voiceSttApiModel)
        prefs.setVoiceTtsApiEnabled(voiceTtsApiEnabled)
        prefs.setVoiceTtsApiModel(voiceTtsApiModel)
        prefs.setVoiceTtsApiVoice(voiceTtsApiVoice)
        if (isVoiceTtsApiConfigured) {
            selectVoiceTtsMode(VoiceTtsMode.Api)
        } else if (voiceTtsMode == VoiceTtsMode.Api) {
            selectVoiceTtsMode(VoiceTtsMode.Online)
        }
        voiceApiStatusText = if (isVoiceSttApiConfigured || isVoiceTtsApiConfigured) "语音 API 配置已保存并生效" else "语音 API 配置已保存"
        showNotice(voiceApiStatusText)
    }

    fun discoverVoiceApiModels(customUrl: String = voiceApiBaseUrl, customKey: String = voiceApiKey) {
        if (voiceApiBusy) return
        val targetUrl = customUrl.trim()
        val targetKey = customKey.ifBlank { voiceApiKey }
        voiceApiBusy = true
        voiceApiStatusText = "正在拉取模型列表…"
        scope.launch {
            try {
                val res = withContext(Dispatchers.IO) { VoiceApiClient.discover(targetUrl, targetKey) }
                if (res.ok) {
                    if (res.baseUrl.isNotBlank()) {
                        voiceApiBaseUrl = res.baseUrl
                        prefs.setVoiceApiBaseUrl(res.baseUrl)
                    }
                    voiceApiDiscoveredModels = res.allModels
                    voiceApiSttCandidates = res.sttModels
                    voiceApiTtsCandidates = res.ttsModels
                    voiceApiDiscoveredVoices = res.voices
                    if (voiceSttApiModel.isBlank() && res.sttModels.isNotEmpty()) {
                        voiceSttApiModel = res.sttModels.first()
                        prefs.setVoiceSttApiModel(voiceSttApiModel)
                    }
                    if (voiceTtsApiModel.isBlank() && res.ttsModels.isNotEmpty()) {
                        voiceTtsApiModel = res.ttsModels.first()
                        prefs.setVoiceTtsApiModel(voiceTtsApiModel)
                    }
                    if (voiceTtsApiVoice.isBlank() && res.voices.isNotEmpty()) {
                        voiceTtsApiVoice = res.voices.first().id
                        prefs.setVoiceTtsApiVoice(voiceTtsApiVoice)
                    }
                    voiceApiStatusText = "已获取 ${res.allModels.size} 个模型" +
                        if (res.voices.isNotEmpty()) " · ${res.voices.size} 个音色" else ""
                } else {
                    voiceApiStatusText = res.error.ifBlank { "拉取模型失败" }
                }
            } finally {
                voiceApiBusy = false
            }
        }
    }

    fun previewVoiceApiTts() {
        if (!isVoiceTtsApiConfigured) {
            showNotice("请先配置合成模型并开启“启用 API 语音合成”")
            return
        }
        val gen = localVoiceEngine.nextSpeakGeneration()
        val url = voiceApiBaseUrl
        val key = voiceApiKey
        val model = voiceTtsApiModel
        val voice = voiceTtsApiVoice
        scope.launch {
            val clip = localVoiceEngine.prepareSpeechClip(
                text = "你好呀，这是自定义语音 API 模型的试听效果，听起来还温柔自然吗？",
                ttsMode = VoiceTtsMode.Api,
                voiceApiUrl = url,
                voiceApiKey = key,
                voiceTtsModel = model,
                voiceTtsVoice = voice,
                generation = gen,
            )
            if (clip == null) {
                showNotice("API 合成试听失败，请检查地址、模型与音色 ID")
                return@launch
            }
            localVoiceEngine.playPreparedSpeechClip(clip, generation = gen)
        }
    }

    fun previewEdgeVoice(voiceId: String) {
        val option = EDGE_VOICE_SPEAKERS.firstOrNull { it.id == voiceId || it.shortName == voiceId } ?: return
        val gen = localVoiceEngine.nextSpeakGeneration()
        scope.launch {
            val clip = localVoiceEngine.prepareSpeechClip(
                text = "你好呀，我是${option.label.substringBefore(" · ")}，今天有什么想和我聊聊的吗？",
                ttsMode = VoiceTtsMode.Online,
                edgeVoiceShortName = option.id,
                generation = gen,
            )
            if (clip != null) {
                localVoiceEngine.playPreparedSpeechClip(clip, generation = gen)
            } else {
                showNotice("在线试听暂不可用，请检查网络")
            }
        }
    }

    fun selectClonedVoice(voiceId: String) {
        val item = clonedVoices.firstOrNull { it.id == voiceId } ?: return
        selectedClonedVoiceId = item.id
        prefs.setClonedVoiceId(item.id)
        voiceTtsMode = VoiceTtsMode.Cloned
        prefs.setVoiceTtsMode(VoiceTtsMode.Cloned.key)
        showNotice("已切换克隆音色：${item.name}")
    }

    fun selectLocalVoiceSpeaker(id: Int) {
        val option = LOCAL_VOICE_SPEAKERS.firstOrNull { it.id == id } ?: return
        voiceTtsMode = VoiceTtsMode.Offline
        prefs.setVoiceTtsMode(VoiceTtsMode.Offline.key)
        voiceSpeakerId = option.id
        showNotice("离线音色：${option.label}")
    }

    fun saveVoiceCloneServer(url: String, token: String) {
        voiceCloneUrl = url.trim()
        voiceCloneToken = token.trim()
        prefs.setVoiceCloneUrl(voiceCloneUrl)
        prefs.setVoiceCloneToken(voiceCloneToken)
        refreshClonedVoices(silent = false)
    }

    fun refreshClonedVoices(silent: Boolean = true) {
        val url = voiceCloneUrl.trim()
        val token = voiceCloneToken.trim()
        if (url.isEmpty()) {
            voiceCloneStatusText = "未配置电脑克隆服务地址"
            return
        }
        scope.launch {
            voiceCloneBusy = true
            try {
                val res = withContext(Dispatchers.IO) { VoiceCloneClient.fetchVoices(url, token) }
                if (res.ok) {
                    clonedVoices = res.voices
                    if (selectedClonedVoiceId.isBlank() && res.voices.isNotEmpty()) {
                        selectedClonedVoiceId = res.voices.first().id
                        prefs.setClonedVoiceId(selectedClonedVoiceId)
                    } else if (selectedClonedVoiceId.isNotBlank() && res.voices.none { it.id == selectedClonedVoiceId }) {
                        selectedClonedVoiceId = res.voices.firstOrNull()?.id.orEmpty()
                        prefs.setClonedVoiceId(selectedClonedVoiceId)
                    }
                    voiceCloneStatusText = when {
                        res.error.isNotBlank() -> res.error
                        res.modelLoaded -> "电脑 IndexTTS-2.5 已就绪（空闲显存 ${res.freeVramMb} MB）"
                        res.freeVramMb >= 3800 -> "电脑已连接（空闲显存 ${res.freeVramMb} MB · 首次发声自动加载）"
                        else -> "电脑已连接，但显卡仅剩 ${res.freeVramMb} MB 显存，请先释放 4GB 显存"
                    }
                } else {
                    voiceCloneStatusText = "暂未连上电脑克隆服务（断连时自动退回晓伊）"
                    if (!silent && res.error.isNotBlank()) {
                        showNotice("克隆服务暂不可用：${res.error}")
                    }
                }
            } finally {
                voiceCloneBusy = false
            }
        }
    }

    fun pickVoiceAudioToImport() {
        onPickVoiceAudio?.invoke()
    }

    fun stageVoiceAudioFromUri(uri: Uri) {
        scope.launch {
            voiceCloneBusy = true
            try {
                val loaded = withContext(Dispatchers.IO) {
                    val cr = context.contentResolver
                    var displayName = "sample.wav"
                    cr.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                        if (c.moveToFirst()) {
                            displayName = c.getString(0)?.takeIf { it.isNotBlank() } ?: displayName
                        }
                    }
                    val bytes = cr.openInputStream(uri)?.use { it.readBytes() }
                        ?: throw IllegalStateException("无法读取音频文件")
                    if (bytes.size > 24 * 1024 * 1024) {
                        throw IllegalStateException("音频文件不能超过 24 MB")
                    }
                    displayName to bytes
                }
                pendingVoiceImportFileName = loaded.first
                pendingVoiceImportBytes = loaded.second
                showVoiceImportDialog = true
            } catch (e: Exception) {
                showNotice("读取音频失败：${friendlyError(e)}")
            } finally {
                voiceCloneBusy = false
            }
        }
    }

    fun startVoiceSampleCapture() {
        val launchRecord = {
            voiceSampleElapsedSec = 0f
            voiceSampleRecording = true
            localVoiceEngine.startSampleRecording(
                onAmplitude = { voiceAmplitude = it },
                onElapsedSec = { voiceSampleElapsedSec = it },
                onError = { msg ->
                    voiceSampleRecording = false
                    showNotice(msg)
                },
            )
        }
        val requester = onRequestRecordAudioPermission
        if (requester != null) requester(launchRecord) else launchRecord()
    }

    fun stopVoiceSampleCapture() {
        if (!voiceSampleRecording) return
        voiceSampleRecording = false
        voiceAmplitude = 0f
        val wav = localVoiceEngine.stopSampleRecordingToWav()
        if (wav == null || wav.size <= 44) {
            showNotice("录音太短，请至少录 2–8 秒清晰人声")
            return
        }
        pendingVoiceImportFileName = "record-${System.currentTimeMillis()}.wav"
        pendingVoiceImportBytes = wav
        showVoiceImportDialog = true
    }

    fun cancelVoiceSampleCapture() {
        voiceSampleRecording = false
        voiceSampleElapsedSec = 0f
        localVoiceEngine.cancelSampleRecording()
    }

    fun confirmImportPendingVoice(voiceName: String) {
        val cleanName = voiceName.trim()
        val bytes = pendingVoiceImportBytes
        if (cleanName.isBlank() || bytes == null) {
            showNotice("请输入音色名称")
            return
        }
        val url = voiceCloneUrl.trim()
        val token = voiceCloneToken.trim()
        if (url.isEmpty()) {
            showNotice("请先配置电脑克隆服务地址")
            return
        }
        showVoiceImportDialog = false
        scope.launch {
            voiceCloneBusy = true
            try {
                val (item, err) = withContext(Dispatchers.IO) {
                    VoiceCloneClient.importVoice(url, token, cleanName, pendingVoiceImportFileName, bytes)
                }
                if (item != null) {
                    pendingVoiceImportBytes = null
                    pendingVoiceImportFileName = ""
                    clonedVoices = listOf(item) + clonedVoices.filterNot { it.id == item.id }
                    selectedClonedVoiceId = item.id
                    prefs.setClonedVoiceId(item.id)
                    voiceTtsMode = VoiceTtsMode.Cloned
                    prefs.setVoiceTtsMode(VoiceTtsMode.Cloned.key)
                    showNotice("音色「${item.name}」导入成功，已自动启用")
                } else {
                    showNotice("导入失败：$err")
                }
            } finally {
                voiceCloneBusy = false
            }
        }
    }

    fun dismissVoiceImportDialog() {
        showVoiceImportDialog = false
        pendingVoiceImportBytes = null
        pendingVoiceImportFileName = ""
    }

    fun deleteClonedVoice(voiceId: String) {
        val url = voiceCloneUrl.trim()
        val token = voiceCloneToken.trim()
        scope.launch {
            val ok = withContext(Dispatchers.IO) { VoiceCloneClient.deleteVoice(url, token, voiceId) }
            if (ok) {
                clonedVoices = clonedVoices.filterNot { it.id == voiceId }
                if (selectedClonedVoiceId == voiceId) {
                    selectedClonedVoiceId = clonedVoices.firstOrNull()?.id.orEmpty()
                    prefs.setClonedVoiceId(selectedClonedVoiceId)
                }
                showNotice("已删除音色")
            } else {
                showNotice("删除失败，请检查克隆服务连接")
            }
        }
    }

    fun toggleVoiceOnlineTts() {
        updateVoicePreferOnlineTts(!voicePreferOnlineTts)
    }

    fun cycleVoiceSpeaker() {
        if (voicePreferOnlineTts) {
            val idx = EDGE_VOICE_SPEAKERS.indexOfFirst { it.id == edgeVoiceShortName || it.shortName == edgeVoiceShortName }
            val next = EDGE_VOICE_SPEAKERS[(idx + 1).coerceAtLeast(0) % EDGE_VOICE_SPEAKERS.size]
            edgeVoiceShortName = next.id
            prefs.setEdgeVoiceId(next.id)
            voiceTtsMode = VoiceTtsMode.Online
            prefs.setVoiceTtsMode(VoiceTtsMode.Online.key)
            showNotice("语音音色：${next.label}")
        } else {
            val idx = LOCAL_VOICE_SPEAKERS.indexOfFirst { it.id == voiceSpeakerId }
            val next = LOCAL_VOICE_SPEAKERS[(idx + 1).coerceAtLeast(0) % LOCAL_VOICE_SPEAKERS.size]
            voiceSpeakerId = next.id
            showNotice("离线音色：${next.label}")
        }
    }

    fun endVoiceCall() {
        voiceReplyWatchJob?.cancel()
        voiceReplyWatchJob = null
        localVoiceEngine.stopVoiceCallListening()
        localVoiceEngine.stopSpeaking()
        voiceCallActive = false
        voiceCallMuted = false
        voiceAmplitude = 0f
        WeftKeepAliveService.restoreOrStopAfterVoice(context, keepAliveEnabled)
    }

    // ---- In-App Self-Update ----

    fun checkAppUpdate(silent: Boolean = false) {
        if (updateCheckBusy) return
        val feedUrl = BuildConfig.UPDATE_FEED_URL.trim()
        if (feedUrl.isEmpty()) {
            if (!silent) showNotice("当前构建未配置更新源")
            return
        }
        scope.launch {
            lastUpdateCheckAtMs = System.currentTimeMillis()
            updateCheckBusy = true
            if (!silent) updateError = ""
            try {
                val manifest = appUpdateEngine.fetchLatestManifest(feedUrl)
                if (manifest != null && isRemoteUpdateNewer(BuildConfig.VERSION_CODE, BuildConfig.BUILD_ID, manifest)) {
                    val key = "${manifest.versionCode}:${manifest.buildId}"
                    val prevKey = availableUpdate?.let { "${it.versionCode}:${it.buildId}" }
                    if (prevKey != key) {
                        downloadedUpdateApk = null
                    }
                    availableUpdate = manifest
                    if (!silent || dismissedUpdateKey != key) {
                        showUpdateDialog = true
                    }
                } else {
                    availableUpdate = null
                    if (!silent) {
                        showNotice("当前已是最新版本（v${BuildConfig.VERSION_NAME} #${BuildConfig.VERSION_CODE}）")
                    }
                }
            } catch (e: Exception) {
                if (!silent) {
                    showNotice("检查更新失败：${friendlyError(e)}")
                }
            } finally {
                updateCheckBusy = false
            }
        }
    }

    fun startAppUpdateDownload() {
        val manifest = availableUpdate ?: return
        if (updateDownloadBusy) return
        val existing = downloadedUpdateApk
        if (existing != null && existing.isFile) {
            installDownloadedUpdate()
            return
        }
        updateDownloadCancelled = false
        updateDownloadBusy = true
        updateDownloadProgress = 0f
        updateDownloadLabel = "正在连接更新服务器…"
        updateError = ""
        updateDownloadJob?.cancel()
        updateDownloadJob = scope.launch {
            try {
                val apkFile = appUpdateEngine.downloadUpdateApk(
                    manifest = manifest,
                    isCancelled = { updateDownloadCancelled },
                    onProgress = { progress, label ->
                        scope.launch(Dispatchers.Main) {
                            updateDownloadProgress = progress
                            updateDownloadLabel = label
                        }
                    },
                )
                downloadedUpdateApk = apkFile
                updateDownloadBusy = false
                installDownloadedUpdate()
            } catch (e: CancellationException) {
                updateDownloadBusy = false
                updateDownloadLabel = ""
            } catch (e: Exception) {
                updateDownloadBusy = false
                if (updateDownloadCancelled) {
                    updateDownloadLabel = ""
                } else {
                    updateError = e.message?.ifBlank { "下载更新失败，请重试" } ?: "下载更新失败，请重试"
                }
            }
        }
    }

    fun installDownloadedUpdate() {
        val apk = downloadedUpdateApk ?: return
        if (rootSilentUpdateEnabled && permissionStatus.rootAvailable) {
            scope.launch {
                updateDownloadLabel = "正在通过 Root 静默覆盖安装…"
                val (ok, msg) = PermissionsCenter.installApkSilentlyWithRoot(apk)
                if (ok) {
                    showNotice("Root 静默更新成功，即将生效")
                } else {
                    showNotice("Root 静默安装失败（$msg），已切回系统安装器")
                    val launched = runCatching { appUpdateEngine.launchApkInstaller(apk) }.getOrDefault(false)
                    if (!launched) showNotice("请先允许 M-Weft「安装未知应用」，返回后再点「立即安装」")
                }
            }
            return
        }
        val launched = runCatching { appUpdateEngine.launchApkInstaller(apk) }.getOrDefault(false)
        if (!launched) {
            showNotice("请先允许 M-Weft「安装未知应用」，返回后再点「立即安装」")
        }
    }

    fun cancelAppUpdateDownload() {
        updateDownloadCancelled = true
        updateDownloadJob?.cancel()
        updateDownloadJob = null
        updateDownloadBusy = false
        updateDownloadLabel = ""
    }

    fun dismissAppUpdateDialog() {
        if (updateDownloadBusy) return
        availableUpdate?.let { dismissedUpdateKey = "${it.versionCode}:${it.buildId}" }
        showUpdateDialog = false
    }

    // ---- Model Management ----

    fun selectModel(option: ModelOption) {
        // Optimistic 0ms UI switch + sheet close; also smoothly align execution target without disconnecting computer
        showModelSheet = false
        modelTestResult = null
        selectedModel = option.copy(selected = true)
        if (option.source == "host") {
            chatTarget = ChatTarget.Computer
            hostModels = hostModels.map { it.copy(selected = it.id == option.id) }
            thinkingSupported = option.supportsThinking
            if (!option.supportsThinking) thinkingEffort = ThinkingEffort.Off
            if (activeConversation?.isPhone == true) {
                phoneEngine.stopActiveReply()
                activeConversation = null
                timeline = emptyList()
            }
        } else {
            chatTarget = ChatTarget.Phone
            thinkingSupported = false
            thinkingEffort = ThinkingEffort.Off
            phoneModels = phoneModels.map { it.copy(selected = it.serviceId == option.serviceId && it.id == option.id) }
            if (activeConversation?.isPhone == false) {
                hostPollJob?.cancel()
                hostEngine.cancelPoll()
                activeConversation = null
                timeline = emptyList()
            }
        }
        val targetSessionId = if (option.source == "host") {
            activeConversation?.takeIf { !it.isPhone }?.sessionId?.takeIf { it.isNotBlank() }
        } else {
            null
        }
        if (option.source == "host") {
            activeConversation?.takeIf { !it.isPhone }?.let { conv ->
                val updated = conv.copy(selectedModelProfileId = option.id)
                activeConversation = updated
                conversations = conversations.map { if (it.id == conv.id) updated else it }
            }
        }
        val modeTag = if (option.source == "phone") "手机直连 · " else ""
        showNotice("已切换到 $modeTag${option.displayName}")

        scope.launch {
            if (option.source == "phone") {
                val phoneScope = withContext(Dispatchers.IO) { resolvedPhoneScope() }
                withContext(Dispatchers.IO) { phoneEngine.selectModel(phoneScope, option.serviceId, option.id) }
                refreshPhoneModels(phoneScope)
            } else {
                val host = activeHost ?: return@launch
                runCatching { hostEngine.selectHostModel(host, option, sessionId = targetSessionId) }
                    .onFailure { showNotice("电脑端模型切换未同步：${friendlyError(it)}") }
            }
        }
    }

    fun startProjectWorkChat(project: HostProject) {
        val host = activeHost ?: return
        scope.launch {
            drawerOpen = false
            settingsPage = ""
            currentTab = AppTab.Chat
            isLoadingChat = true
            try {
                val modelId = selectedModel?.takeIf { it.source == "host" }?.id.orEmpty()
                val created = hostEngine.createProjectWorkChat(host, project, modelId)
                conversations = listOf(created) + conversations
                openConversation(created)
                showNotice("已打开项目工作：${project.name}")
            } catch (e: Exception) {
                showNotice("新建项目对话失败：${friendlyError(e)}")
            } finally {
                isLoadingChat = false
            }
        }
    }

    // ---- Host Settings Sub-page Actions ----

    fun openSettingsPage(page: String) {
        if (page == "memory") {
            closeSettingsPage()
            currentTab = AppTab.Memory
            refreshMemorySphere(silent = memorySphere != null)
            return
        }
        settingsPage = page
        settingsError = ""
        val lastAt = settingsLastLoadedAt[page] ?: 0L
        if (System.currentTimeMillis() - lastAt > 15_000L) {
            loadSettingsPage(page)
        }
    }

    fun closeSettingsPage() {
        settingsPage = ""
        settingsError = ""
    }

    fun loadSettingsPage(page: String) {
        if (page == "profile") {
            loadUserProfile(silent = false)
            return
        }
        if (page == "permissions") {
            refreshPermissions(probeRoot = true)
            return
        }
        if (page == "control") {
            refreshPermissions(probeRoot = true)
            return
        }
        if (page == "sensing") {
            refreshPermissions(probeRoot = false)
            if (HealthEngine.hasAnyHealthPermission(context) && healthDays.isEmpty()) {
                refreshHealth(syncToHost = false)
            }
            if (nearbyComputers.isEmpty() && !nearbyScanning) {
                scanNearbyComputers()
            }
            return
        }
        val host = activeHost
        if (page in setOf("appearance", "voice")) return
        if (page == "models" && host == null) return
        if (host == null) return
        scope.launch {
            settingsLoading = true
            settingsError = ""
            try {
                when (page) {
                    "models" -> {
                        coroutineScope {
                            val m = async { hostEngine.listHostModels(host) }
                            val p = async { refreshPhoneModels(resolvedPhoneScope()) }
                            hostModels = m.await()
                            p.await()
                        }
                    }
                    "account" -> {
                        coroutineScope {
                            val d = async { hostEngine.listDevices(host) }
                            val c = async {
                                if (cloudSession != null) runCatching { cloudAuthEngine.listComputers() }.getOrDefault(cloudComputers)
                                else cloudComputers
                            }
                            hostDevices = d.await()
                            cloudComputers = c.await()
                        }
                    }
                    "projects" -> projects = hostEngine.listProjects(host)
                    "personalization" -> personalizationSettings = hostEngine.loadPersonalization(host)
                    "approvals" -> approvalSettings = hostEngine.loadApprovalSettings(host)
                    "notifications" -> notificationSettings = hostEngine.loadNotificationSettings(host)
                    "memory" -> memoryOverview = hostEngine.loadMemory(host)
                    "usage" -> {
                        val modelNames = hostModels.associate { it.id to it.displayName }
                        val sessionNames = conversations.filter { it.sessionId.isNotBlank() }.associate { it.sessionId to it.title }
                        usageSummary = hostEngine.loadUsage(host, modelNames, sessionNames)
                    }
                    "archived" -> archivedSessions = hostEngine.listArchivedSessions(host)
                    "system" -> systemStatus = hostEngine.loadSystemStatus(host)
                }
                settingsLastLoadedAt[page] = System.currentTimeMillis()
            } catch (e: Exception) {
                settingsError = friendlyError(e)
            } finally {
                settingsLoading = false
            }
        }
    }

    fun savePersonalizationPatch(patch: org.json.JSONObject) {
        val host = activeHost ?: return
        scope.launch {
            settingsLoading = true
            try {
                personalizationSettings = hostEngine.savePersonalization(host, patch)
                showNotice("个性化设置已同步到电脑")
            } catch (e: Exception) {
                showNotice("保存失败：${friendlyError(e)}")
            } finally {
                settingsLoading = false
            }
        }
    }

    fun saveApprovalSettingsPatch(patch: org.json.JSONObject) {
        val host = activeHost ?: return
        scope.launch {
            settingsLoading = true
            try {
                approvalSettings = hostEngine.saveApprovalSettings(host, patch)
                showNotice("权限规则已保存")
            } catch (e: Exception) {
                showNotice("保存失败：${friendlyError(e)}")
            } finally {
                settingsLoading = false
            }
        }
    }

    fun saveNotificationSettingsPatch(patch: org.json.JSONObject) {
        val host = activeHost ?: return
        scope.launch {
            settingsLoading = true
            try {
                notificationSettings = hostEngine.saveNotificationSettings(host, patch)
                showNotice("通知设置已保存")
            } catch (e: Exception) {
                showNotice("保存失败：${friendlyError(e)}")
            } finally {
                settingsLoading = false
            }
        }
    }

    fun loadUsageForMonth(month: String?) {
        val host = activeHost ?: return
        scope.launch {
            settingsLoading = true
            settingsError = ""
            try {
                val modelNames = hostModels.associate { it.id to it.displayName }
                val sessionNames = conversations.filter { it.sessionId.isNotBlank() }.associate { it.sessionId to it.title }
                usageSummary = hostEngine.loadUsage(host, modelNames, sessionNames, month)
            } catch (e: Exception) {
                settingsError = friendlyError(e)
            } finally {
                settingsLoading = false
            }
        }
    }

    fun triggerHostTestNotification() {
        val host = activeHost ?: return
        scope.launch {
            try {
                hostEngine.sendTestNotification(host)
                showNotice("已发送测试通知，请查看动态")
                refreshFeed(host)
            } catch (e: Exception) {
                showNotice("发送失败：${friendlyError(e)}")
            }
        }
    }

    fun searchMemory(kind: String, query: String) {
        val host = activeHost ?: return
        scope.launch {
            settingsLoading = true
            try {
                memoryOverview = hostEngine.loadMemory(host, kind, query)
            } catch (e: Exception) {
                settingsError = friendlyError(e)
            } finally {
                settingsLoading = false
            }
        }
    }

    private fun memoryCacheFile(ownerKey: String): java.io.File {
        val safe = ownerKey.replace(Regex("[^A-Za-z0-9._-]"), "_").take(64).ifBlank { "default" }
        return java.io.File(context.filesDir, "memory_sphere_cache_$safe.json")
    }

    private fun loadMemorySphereCache(ownerKey: String) {
        scope.launch(Dispatchers.IO) {
            val file = memoryCacheFile(ownerKey)
            if (!file.exists()) return@launch
            val parsed = runCatching { MemoryJsonParser.parseCachePayload(file.readText()) }.getOrNull()
            if (parsed != null) {
                withContext(Dispatchers.Main) {
                    if (memorySphere == null) {
                        memorySphere = parsed
                    }
                }
            }
        }
    }

    private fun saveMemorySphereCache(ownerKey: String, payload: String) {
        scope.launch(Dispatchers.IO) {
            runCatching {
                val file = memoryCacheFile(ownerKey)
                val tmp = java.io.File(file.parentFile, "${file.name}.tmp")
                tmp.writeText(payload)
                if (!tmp.renameTo(file)) {
                    file.writeText(payload)
                    tmp.delete()
                }
            }
        }
    }

    fun refreshMemorySphere(silent: Boolean = false) {
        val host = activeHost
        if (host == null) {
            if (!silent && memorySphere == null) {
                memorySphereError = ""
            }
            return
        }
        val ownerKey = Endpoints.ownerKey(host.origin, host.ownerId)
        scope.launch {
            if (!silent || memorySphere == null) memorySphereLoading = true
            memorySphereError = ""
            try {
                val (snap, rawJson) = hostEngine.loadMemorySphere(host, limit = 400)
                memorySphere = snap
                saveMemorySphereCache(ownerKey, rawJson)
            } catch (e: Exception) {
                if (!silent || memorySphere == null) {
                    memorySphereError = friendlyError(e)
                }
            } finally {
                memorySphereLoading = false
            }
        }
    }

    fun addManualMemoryItem(text: String, layer: String = "profile", pinned: Boolean = false) {
        val host = activeHost ?: run {
            showNotice("连接电脑后可添加长期记忆")
            return
        }
        val clean = text.trim()
        if (clean.isBlank()) return
        scope.launch {
            try {
                hostEngine.addManualMemory(host, clean, layer = layer, pinned = pinned)
                showNotice("已记住")
                refreshMemorySphere(silent = true)
            } catch (e: Exception) {
                showNotice("添加失败：${friendlyError(e)}")
            }
        }
    }

    fun updateMemoryItem(
        item: MemorySphereItem,
        text: String? = null,
        pinned: Boolean? = null,
        muted: Boolean? = null,
    ) {
        val host = activeHost ?: run {
            showNotice("连接电脑后可修改记忆")
            return
        }
        scope.launch {
            try {
                hostEngine.patchMemoryItem(host, item.kind, item.id, text = text, pinned = pinned, muted = muted)
                when {
                    text != null -> showNotice("已更新记忆")
                    pinned == true -> showNotice("已置顶保留")
                    pinned == false -> showNotice("已取消置顶")
                }
                refreshMemorySphere(silent = true)
            } catch (e: Exception) {
                showNotice("更新失败：${friendlyError(e)}")
            }
        }
    }

    fun activateMemoryItem(item: MemorySphereItem) {
        val host = activeHost ?: run {
            showNotice("连接电脑后可重新激活记忆")
            return
        }
        scope.launch {
            try {
                hostEngine.activateMemoryItem(host, item.kind, item.id)
                showNotice("已重新激活这条记忆")
                refreshMemorySphere(silent = true)
            } catch (e: Exception) {
                showNotice("激活失败：${friendlyError(e)}")
            }
        }
    }

    fun deleteMemoryItem(item: MemorySphereItem, onDeleted: () -> Unit = {}) {
        val host = activeHost ?: run {
            showNotice("连接电脑后可忘掉记忆")
            return
        }
        scope.launch {
            try {
                hostEngine.deleteMemoryItem(host, item.kind, item.id)
                showNotice("已忘掉这条记忆")
                onDeleted()
                refreshMemorySphere(silent = true)
            } catch (e: Exception) {
                showNotice("删除失败：${friendlyError(e)}")
            }
        }
    }

    fun loadMemoryItemSources(item: MemorySphereItem) {
        val host = activeHost ?: return
        if (item.kind == "manual" || item.kind == "episode") return
        if (memorySourcesByKey.containsKey(item.key)) return
        scope.launch {
            val loaded = runCatching { hostEngine.loadMemorySources(host, item.kind, item.id) }.getOrDefault(emptyList())
            memorySourcesByKey[item.key] = loaded
        }
    }

    fun restoreMemoryItemRevision(item: MemorySphereItem, version: Int) {
        val host = activeHost ?: return
        if (item.kind != "manual") return
        scope.launch {
            try {
                hostEngine.restoreMemoryRevision(host, item.id, version)
                showNotice("已恢复到第 $version 版")
                refreshMemorySphere(silent = true)
            } catch (e: Exception) {
                showNotice("恢复失败：${friendlyError(e)}")
            }
        }
    }

    fun refreshMemoryPortrait() {
        val host = activeHost ?: return
        scope.launch {
            try {
                val p = hostEngine.refreshMemoryPortrait(host)
                if (p != null) {
                    memorySphere = memorySphere?.copy(portrait = p)
                }
                showNotice("画像已刷新")
            } catch (e: Exception) {
                showNotice("刷新画像失败：${friendlyError(e)}")
            }
        }
    }

    fun saveMemoryPortrait(bullets: List<String>) {
        val host = activeHost ?: return
        scope.launch {
            try {
                val p = hostEngine.saveMemoryPortrait(host, bullets)
                if (p != null) {
                    memorySphere = memorySphere?.copy(portrait = p)
                }
                showNotice("画像已保存")
            } catch (e: Exception) {
                showNotice("保存画像失败：${friendlyError(e)}")
            }
        }
    }

    fun searchMemoryHistory(query: String) {
        val host = activeHost ?: return
        scope.launch {
            memoryTimelineLoading = true
            try {
                memoryTimelineHits = hostEngine.searchMemoryHistory(host, query, limit = 18)
            } catch (e: Exception) {
                showNotice("检索时间线失败：${friendlyError(e)}")
            } finally {
                memoryTimelineLoading = false
            }
        }
    }

    fun updateMemoryConsolidation(patch: org.json.JSONObject) {
        val host = activeHost ?: return
        scope.launch {
            try {
                val updated = hostEngine.updateMemoryConsolidation(host, patch)
                if (updated != null) {
                    memorySphere = memorySphere?.copy(consolidation = updated)
                }
            } catch (e: Exception) {
                showNotice("保存整理设置失败：${friendlyError(e)}")
            }
        }
    }

    fun runMemoryConsolidationNow() {
        val host = activeHost ?: return
        if (memoryConsolidatingNow) return
        scope.launch {
            memoryConsolidatingNow = true
            try {
                val updated = hostEngine.runMemoryConsolidation(host)
                if (updated != null) {
                    memorySphere = memorySphere?.copy(consolidation = updated)
                }
                showNotice("整理已完成")
                refreshMemorySphere(silent = true)
            } catch (e: Exception) {
                showNotice("整理失败：${friendlyError(e)}")
            } finally {
                memoryConsolidatingNow = false
            }
        }
    }

    fun performMemoryCleanupAction(action: String, ids: List<String>? = null) {
        val host = activeHost ?: return
        scope.launch {
            try {
                hostEngine.cleanupQueueAction(host, action, ids)
                showNotice(
                    when (action) {
                        "approve" -> "已放行清理队列"
                        "retry" -> "已重新尝试失败项"
                        "clear_completed" -> "已清空已完成记录"
                        else -> "队列已更新"
                    },
                )
                refreshMemorySphere(silent = true)
            } catch (e: Exception) {
                showNotice("操作失败：${friendlyError(e)}")
            }
        }
    }

    fun recoverMemoryDiagnostic(action: String) {
        val host = activeHost ?: return
        scope.launch {
            try {
                hostEngine.recoverMemoryDiagnostic(host, action)
                showNotice("已触发恢复处理")
                refreshMemorySphere(silent = true)
            } catch (e: Exception) {
                showNotice("恢复失败：${friendlyError(e)}")
            }
        }
    }

    fun openMemorySourceConversation(sessionId: String) {
        val sid = sessionId.trim()
        if (sid.isBlank()) return
        currentTab = AppTab.Chat
        val existing = conversations.firstOrNull { it.sessionId == sid || it.id == sid }
        if (existing != null) {
            openConversation(existing)
        } else {
            openWorkSessionById(sid)
        }
    }

    fun refreshDeviceOverview() {
        refreshPermissions(probeRoot = true)
        val host = activeHost ?: return
        scope.launch {
            runCatching { hostDevices = hostEngine.listDevices(host) }
            if (cloudSession != null) {
                runCatching { cloudComputers = cloudAuthEngine.listComputers() }
            }
        }
    }

    fun revokeHostDevice(deviceId: String) {
        val host = activeHost ?: return
        scope.launch {
            try {
                hostEngine.revokeDevice(host, deviceId)
                hostDevices = hostEngine.listDevices(host)
                showNotice("已下线该设备")
            } catch (e: Exception) {
                showNotice("操作失败：${friendlyError(e)}")
            }
        }
    }

    fun restoreArchivedSession(sessionId: String) {
        val host = activeHost ?: return
        scope.launch {
            try {
                hostEngine.unarchiveSession(host, sessionId)
                archivedSessions = hostEngine.listArchivedSessions(host)
                conversations = hostEngine.listChats(host) + conversations.filter { it.isPhone }
                showNotice("已恢复对话")
            } catch (e: Exception) {
                showNotice("恢复失败：${friendlyError(e)}")
            }
        }
    }

    fun deleteArchivedSession(sessionId: String) {
        val host = activeHost ?: return
        scope.launch {
            try {
                hostEngine.deleteRemoteSession(host, sessionId)
                archivedSessions = hostEngine.listArchivedSessions(host)
                showNotice("已删除归档对话")
            } catch (e: Exception) {
                showNotice("删除失败：${friendlyError(e)}")
            }
        }
    }

    fun restartHostComponent(component: String) {
        val host = activeHost ?: return
        scope.launch {
            settingsLoading = true
            try {
                hostEngine.restartSystemComponent(host, component)
                systemStatus = hostEngine.loadSystemStatus(host)
                showNotice("已重启组件")
            } catch (e: Exception) {
                showNotice("重启失败：${friendlyError(e)}")
            } finally {
                settingsLoading = false
            }
        }
    }

    fun discoverPhoneServiceModels(
        baseUrl: String,
        apiKey: String,
        interfaceType: String,
        onResult: (DiscoveredCatalogResult) -> Unit,
        onError: (String) -> Unit,
    ) {
        scope.launch {
            modelBusy = true
            try {
                val catalog = phoneEngine.discoverServiceModels(baseUrl, apiKey, interfaceType)
                if (catalog.models.isEmpty()) {
                    onError("接口连接成功（${catalog.resolvedBaseUrl}/models），但服务端返回的模型列表为空，可展开下方手动填写模型 ID。")
                } else {
                    onResult(catalog)
                }
            } catch (e: Exception) {
                val msg = if (e is IllegalArgumentException || e is java.net.MalformedURLException) {
                    "接口地址格式有误，请填完整的 https://... 或局域网 http://192.168.x.x:端口/v1"
                } else {
                    "获取模型列表失败：${friendlyError(e)}"
                }
                onError(msg)
            } finally {
                modelBusy = false
            }
        }
    }

    fun refreshPhoneServiceModels(serviceId: String) {
        scope.launch {
            modelBusy = true
            try {
                val phoneScope = withContext(Dispatchers.IO) { resolvedPhoneScope() }
                val count = phoneEngine.refreshServiceCatalog(phoneScope, serviceId)
                refreshPhoneModels(phoneScope)
                showNotice(if (count > 0) "已刷新并同步 $count 个模型" else "未发现新模型")
            } catch (e: Exception) {
                showNotice("刷新模型失败：${friendlyError(e)}")
            } finally {
                modelBusy = false
            }
        }
    }

    fun savePhoneService(
        name: String,
        baseUrl: String,
        apiKey: String,
        modelId: String,
        interfaceType: String,
        selectedModels: List<DiscoveredPhoneModel> = emptyList(),
        contextTokens: Int = 0,
        onSuccess: () -> Unit,
        onError: (String) -> Unit,
    ) {
        scope.launch {
            modelBusy = true
            try {
                val phoneScope = withContext(Dispatchers.IO) { resolvedPhoneScope() }
                phoneEngine.addOrUpdateService(
                    scope = phoneScope,
                    name = name,
                    baseUrl = baseUrl,
                    apiKey = apiKey,
                    modelId = modelId,
                    interfaceType = interfaceType,
                    selectedModels = selectedModels,
                    contextTokens = contextTokens,
                )
                refreshPhoneModels(phoneScope)
                showAddServiceSheet = false
                showNotice("手机模型服务已保存")
                onSuccess()
            } catch (e: Exception) {
                val msg = if (e is IllegalArgumentException || e is java.net.MalformedURLException) {
                    "输入格式有误，请检查服务地址（支持 https:// 或局域网 http://192.168.x.x/.../v1）。"
                } else {
                    friendlyError(e)
                }
                onError(msg)
            } finally {
                modelBusy = false
            }
        }
    }

    fun updatePhoneContextTokens(tokens: Int) {
        phoneContextTokens = tokens.coerceIn(8_192, 512_000)
        prefs.setPhoneContextTokens(phoneContextTokens)
    }

    fun updatePhoneMaxContextMessages(count: Int) {
        phoneMaxContextMessages = count.coerceIn(0, 500)
        prefs.setPhoneMaxContextMessages(phoneMaxContextMessages)
    }

    fun updatePhoneMaxOutputTokens(tokens: Int) {
        phoneMaxOutputTokens = tokens.coerceIn(0, 65_536)
        prefs.setPhoneMaxOutputTokens(phoneMaxOutputTokens)
    }

    fun updatePhoneTemperature(temp: Float) {
        phoneTemperature = if (temp < 0f) -1f else temp.coerceIn(0f, 2f)
        prefs.setPhoneTemperature(phoneTemperature)
    }

    fun removePhoneService(serviceId: String) {
        scope.launch {
            val phoneScope = withContext(Dispatchers.IO) { resolvedPhoneScope() }
            withContext(Dispatchers.IO) { phoneEngine.removeService(phoneScope, serviceId) }
            refreshPhoneModels(phoneScope)
            showNotice("已移除模型服务")
        }
    }

    fun testActivePhoneModel() {
        scope.launch {
            modelBusy = true
            modelTestResult = null
            try {
                val phoneScope = withContext(Dispatchers.IO) { resolvedPhoneScope() }
                val reply = phoneEngine.testActiveModel(phoneScope)
                val msg = "连通性测试成功：$reply"
                modelTestResult = true to msg
                showNotice(msg)
            } catch (e: Exception) {
                val msg = "测试失败：${friendlyError(e)}"
                modelTestResult = false to msg
                showNotice(msg)
            } finally {
                modelBusy = false
            }
        }
    }

    // ---- M-Weft Cloud Login & One-Tap Computer Connect (Zero QR / Zero URL) ----

    fun requestCloudEmailCode(email: String) {
        scope.launch {
            authBusy = true
            authError = ""
            try {
                cloudAuthEngine.requestEmailLoginCode(email)
                cloudCodeSent = true
                cloudNeedsDeviceConfirm = false
                showNotice("6 位验证码已发送到邮箱，请查收")
            } catch (e: Exception) {
                authError = friendlyError(e)
            } finally {
                authBusy = false
            }
        }
    }

    fun verifyCloudEmailCode(code: String) {
        scope.launch {
            authBusy = true
            authError = ""
            try {
                val session = if (cloudNeedsDeviceConfirm) {
                    cloudAuthEngine.confirmNewDeviceCode(code)
                } else {
                    cloudAuthEngine.confirmEmailLoginCode(code)
                }
                cloudSession = session
                cloudCodeSent = false
                cloudNeedsDeviceConfirm = false
                onCloudSignedInAutoConnect()
            } catch (e: Exception) {
                authError = friendlyError(e)
            } finally {
                authBusy = false
            }
        }
    }

    fun loginCloudPassword(email: String, password: String) {
        scope.launch {
            authBusy = true
            authError = ""
            try {
                when (val outcome = cloudAuthEngine.loginWithPassword(email, password)) {
                    is CloudPasswordLoginOutcome.ConfirmationRequired -> {
                        cloudNeedsDeviceConfirm = true
                        cloudCodeSent = true
                        showNotice("首次在这台设备登录，请输入邮箱收到的 6 位确认码")
                    }
                    is CloudPasswordLoginOutcome.Authenticated -> {
                        cloudSession = outcome.session
                        cloudCodeSent = false
                        cloudNeedsDeviceConfirm = false
                        onCloudSignedInAutoConnect()
                    }
                }
            } catch (e: Exception) {
                authError = friendlyError(e)
            } finally {
                authBusy = false
            }
        }
    }

    fun resetCloudLoginStep() {
        cloudCodeSent = false
        cloudNeedsDeviceConfirm = false
        authError = ""
    }

    private suspend fun onCloudSignedInAutoConnect() {
        val list = runCatching { cloudAuthEngine.listComputers() }.getOrDefault(emptyList())
        cloudComputers = list
        val online = list.filter { it.online }
        if (online.size == 1) {
            connectCloudComputerInternal(online.first())
        } else if (online.isEmpty()) {
            showNotice("账号已登录，但暂无在线电脑（请确认电脑端 M-Weft 已打开）")
        } else {
            showNotice("账号已登录，请点选要连接的电脑")
        }
    }

    fun refreshCloudComputers(silent: Boolean = false) {
        if (cloudSession == null) return
        scope.launch {
            if (!silent) authBusy = true
            try {
                cloudComputers = cloudAuthEngine.listComputers()
            } catch (e: Exception) {
                if (!silent) authError = friendlyError(e)
            } finally {
                if (!silent) authBusy = false
            }
        }
    }

    fun connectCloudComputer(computer: CloudComputer) {
        scope.launch {
            authBusy = true
            authError = ""
            try {
                connectCloudComputerInternal(computer)
            } catch (e: Exception) {
                authError = friendlyError(e)
            } finally {
                authBusy = false
            }
        }
    }

    private suspend fun connectCloudComputerInternal(computer: CloudComputer) {
        val identity = cloudAuthEngine.connectToComputer(computer.hostId)
        activeHost = identity
        chatTarget = ChatTarget.Computer
        val ownerKey = Endpoints.ownerKey(identity.origin, identity.ownerId)
        connection = ConnectionSummary(
            isComputerConnected = true,
            isOnline = true,
            hostName = computer.name,
            hostOrigin = identity.origin,
            username = cloudSession?.email?.ifBlank { identity.username } ?: identity.username,
            ownerKey = ownerKey,
            hostId = identity.hostId,
            authSource = "cloud",
        )
        showConnectSheet = false
        refreshPhoneModels(resolvedPhoneScope())
        refreshHostSession(identity)
        launchProfileSyncAfterConnect()
        syncWidgets()
        showNotice("已连接到 ${computer.name}")
    }

    private fun launchProfileSyncAfterConnect() {
        if (cloudSession != null) {
            scope.launch { loadUserProfile(silent = true) }
        }
    }

    // ---- Full User Profile (Cloud + Windows Host + Local 3-tier Sync) ----

    fun loadUserProfile(silent: Boolean = false) {
        scope.launch {
            if (!silent) {
                profileBusy = true
                profileError = ""
            }
            try {
                if (cloudSession != null) {
                    val cloudProfile = cloudAuthEngine.fetchCloudProfile()
                    applyLocalProfile(cloudProfile)
                    RuntimeLog.i("Profile", "已从云端同步资料 rev=${cloudProfile.revision}")
                }
            } catch (e: Exception) {
                RuntimeLog.w("Profile", "拉取云端资料失败: ${e.message}")
                if (!silent) profileError = friendlyError(e)
            } finally {
                if (!silent) profileBusy = false
            }
        }
    }

    private fun applyLocalProfile(profile: UserProfile) {
        userProfile = profile
        avatarBitmap = UserProfile.decodeAvatarBitmap(profile.avatarBase64)
        prefs.setUserProfile(profile)
        syncWidgets()
    }

    fun saveUserProfile(
        displayName: String,
        aiCallName: String,
        bio: String,
        gender: String,
        birthday: String,
        region: String,
        occupation: String,
        phone: String,
        website: String,
        timezone: String,
        language: String,
    ) {
        val trimmedName = displayName.trim()
        if (trimmedName.isEmpty()) {
            profileError = "昵称不能为空"
            return
        }
        if (birthday.isNotBlank() && !Regex("""^\d{4}-\d{2}-\d{2}$""").matches(birthday.trim())) {
            profileError = "生日格式请填写 YYYY-MM-DD（例如 1998-05-20）"
            return
        }
        scope.launch {
            profileBusy = true
            profileError = ""
            try {
                val patch = org.json.JSONObject()
                    .put("displayName", trimmedName)
                    .put("aiCallName", aiCallName.trim())
                    .put("bio", bio.trim())
                    .put("gender", gender.trim())
                    .put("birthday", birthday.trim())
                    .put("region", region.trim())
                    .put("occupation", occupation.trim())
                    .put("phone", phone.trim())
                    .put("website", website.trim())
                    .put("timezone", timezone.trim())
                    .put("language", language.trim())

                var saved = userProfile.copy(
                    displayName = trimmedName,
                    aiCallName = aiCallName.trim(),
                    bio = bio.trim(),
                    gender = gender.trim(),
                    birthday = birthday.trim(),
                    region = region.trim(),
                    occupation = occupation.trim(),
                    phone = phone.trim(),
                    website = website.trim(),
                    timezone = timezone.trim(),
                    language = language.trim(),
                )
                var cloudSynced = false
                var cloudExpired = false
                if (cloudSession != null) {
                    try {
                        saved = cloudAuthEngine.updateCloudProfile(patch)
                        cloudSynced = true
                    } catch (e: ApiFailure) {
                        if (e.safeCode == "CLOUD_TOKEN_INVALID" || e.status == 401) {
                            cloudExpired = true
                            RuntimeLog.w("Profile", "云账号令牌已过期，资料先保存在本机")
                        } else {
                            throw e
                        }
                    }
                }
                applyLocalProfile(saved)

                val host = activeHost
                if (host != null) {
                    runCatching {
                        val boot = withContext(Dispatchers.IO) { hostEngine.fetchBootstrap(host) }
                        withContext(Dispatchers.IO) {
                            api.updateProfile(
                                host = host,
                                expectedRevision = boot.profileRevision,
                                displayName = saved.displayName,
                                avatar = if (saved.hasAvatar) org.json.JSONObject()
                                    .put("mimeType", saved.avatarMimeType)
                                    .put("dataBase64", saved.avatarBase64) else null,
                                includeAvatar = saved.hasAvatar,
                            )
                        }
                    }.onFailure { RuntimeLog.w("Profile", "同步资料到电脑宿主失败: ${it.message}") }
                }

                RuntimeLog.i("Profile", "资料已保存 (cloud=$cloudSynced, rev=${saved.revision})")
                if (cloudExpired) {
                    profileError = "资料已保存到本机，但云账号登录态已过期，请点击下方重新登录以同步多端。"
                    showNotice("已保存到本机（云账号需重新登录）")
                } else {
                    showNotice(if (cloudSynced) "个人资料已保存并同步至云端" else "个人资料已保存到本机（登录云账号后自动多端同步）")
                }
            } catch (e: Exception) {
                RuntimeLog.e("Profile", "保存个人资料失败", e)
                profileError = friendlyError(e)
            } finally {
                profileBusy = false
            }
        }
    }

    fun beginAvatarCrop(uri: Uri) {
        pendingAvatarCropUri = uri
    }

    fun cancelAvatarCrop() {
        pendingAvatarCropUri = null
    }

    fun commitCroppedAvatar(croppedBitmap: Bitmap) {
        pendingAvatarCropUri = null
        scope.launch {
            profileBusy = true
            profileError = ""
            try {
                val (mime, base64) = UserProfile.encodeAvatarFromBitmap(croppedBitmap)
                applyAvatarEncoded(mime, base64)
            } catch (e: Exception) {
                RuntimeLog.e("Profile", "更新头像失败", e)
                profileError = friendlyError(e)
            } finally {
                profileBusy = false
            }
        }
    }

    fun updateAvatarFromUri(uri: Uri) {
        scope.launch {
            profileBusy = true
            profileError = ""
            try {
                val (mime, base64) = UserProfile.encodeAvatarFromUri(context, uri)
                applyAvatarEncoded(mime, base64)
            } catch (e: Exception) {
                RuntimeLog.e("Profile", "更新头像失败", e)
                profileError = friendlyError(e)
            } finally {
                profileBusy = false
            }
        }
    }

    private suspend fun applyAvatarEncoded(mime: String, base64: String) {
        val avatarJson = org.json.JSONObject().put("mimeType", mime).put("dataBase64", base64)
        var saved = userProfile.copy(avatarMimeType = mime, avatarBase64 = base64)
        // Always apply locally first so avatar changes immediately even if cloud session expired
        applyLocalProfile(saved)
        var cloudExpired = false
        if (cloudSession != null) {
            try {
                saved = cloudAuthEngine.updateCloudProfile(org.json.JSONObject().put("avatar", avatarJson))
                applyLocalProfile(saved)
            } catch (e: ApiFailure) {
                if (e.safeCode == "CLOUD_TOKEN_INVALID" || e.status == 401) {
                    cloudExpired = true
                    RuntimeLog.w("Profile", "上传头像时云账号令牌过期，已保存在本机")
                } else {
                    throw e
                }
            }
        }
        val host = activeHost
        if (host != null) {
            runCatching {
                val boot = withContext(Dispatchers.IO) { hostEngine.fetchBootstrap(host) }
                withContext(Dispatchers.IO) {
                    api.updateProfile(host, boot.profileRevision, null, avatarJson, includeAvatar = true)
                }
            }
        }
        RuntimeLog.i("Profile", "头像已更新 (${base64.length * 3 / 4 / 1024} KB, cloudExpired=$cloudExpired)")
        if (cloudExpired) {
            profileError = "头像已更换并保存在本机，但云账号登录态已过期，请点击下方「重新登录」同步到云端。"
            showNotice("头像已更新（云端需重新登录以同步）")
        } else {
            showNotice("头像已更新并同步")
        }
    }

    // ---- Full-Screen Image Viewer, Markup Annotator & Remote Host Image Resolver ----

    fun openImageViewer(
        localPath: String,
        title: String = "",
        startEdit: Boolean = false,
        draftAttachmentId: String? = null,
    ) {
        if (localPath.isBlank()) return
        viewingImagePath = localPath
        viewingImageTitle = title
        viewingImageStartEdit = startEdit
        viewingDraftAttachmentId = draftAttachmentId
    }

    fun closeImageViewer() {
        viewingImagePath = null
        viewingImageTitle = ""
        viewingImageStartEdit = false
        viewingDraftAttachmentId = null
    }

    fun attachAnnotatedImage(uri: Uri) {
        val replaceDraftId = viewingDraftAttachmentId
        closeImageViewer()
        currentTab = AppTab.Chat
        drawerOpen = false
        scope.launch {
            if (!replaceDraftId.isNullOrBlank()) {
                val useHostBucket = isUsingComputer && activeConversation?.isPhone != true
                val bucketId = activeConversation?.id ?: if (useHostBucket) "__host_draft__" else ""
                if (bucketId.isNotBlank()) {
                    val bucketScope = if (useHostBucket) connection.ownerKey else withContext(Dispatchers.IO) { resolvedPhoneScope() }
                    withContext(Dispatchers.IO) {
                        runCatching { phoneEngine.removeDraftAttachment(bucketScope, bucketId, replaceDraftId) }
                    }
                }
            }
            attachUri(uri)
            showNotice("已将标记后的图片加入输入框")
        }
    }

    fun resolveHostMessageImage(item: MessageImageItem, onResolved: (String) -> Unit) {
        if (item.localPath.isNotBlank() && java.io.File(item.localPath).isFile) {
            onResolved(item.localPath)
            return
        }
        val cached = ChatImageCache.findLocalPath(item.id, item.remoteDurableId)
        if (cached.isNotBlank()) {
            onResolved(cached)
            return
        }
        val host = activeHost ?: return
        val sid = item.remoteSessionId.ifBlank { activeConversation?.sessionId.orEmpty() }
        val durable = item.remoteDurableId
        if (sid.isBlank() || durable.isBlank()) return
        scope.launch {
            val savedPath = withContext(Dispatchers.IO) {
                runCatching {
                    val (_, bytes) = api.downloadSharedImage(host, sid, durable)
                    ChatImageCache.saveRemoteBytes(context, durable, bytes)
                }.getOrNull()
            }
            if (!savedPath.isNullOrBlank()) {
                onResolved(savedPath)
            }
        }
    }

    fun clearAvatar() {
        scope.launch {
            profileBusy = true
            profileError = ""
            try {
                var saved = userProfile.copy(avatarMimeType = "", avatarBase64 = "")
                if (cloudSession != null) {
                    saved = cloudAuthEngine.updateCloudProfile(org.json.JSONObject().put("avatar", org.json.JSONObject.NULL))
                }
                applyLocalProfile(saved)
                val host = activeHost
                if (host != null) {
                    runCatching {
                        val boot = withContext(Dispatchers.IO) { hostEngine.fetchBootstrap(host) }
                        withContext(Dispatchers.IO) {
                            api.updateProfile(host, boot.profileRevision, null, null, includeAvatar = true)
                        }
                    }
                }
                showNotice("已清除头像")
            } catch (e: Exception) {
                profileError = friendlyError(e)
            } finally {
                profileBusy = false
            }
        }
    }

    // ---- Permissions Center, Keep-Alive & Root Silent Update ----

    fun refreshPermissions(probeRoot: Boolean = false) {
        scope.launch {
            if (probeRoot) permissionProbing = true
            try {
                permissionStatus = if (probeRoot) {
                    PermissionsCenter.inspectWithPrivileges(context)
                } else {
                    PermissionsCenter.inspectSync(
                        context,
                        previousRoot = permissionStatus.rootAvailable,
                        previousRootDetail = permissionStatus.rootDetail,
                    )
                }
            } finally {
                permissionProbing = false
            }
        }
    }

    fun setKeepAlive(enabled: Boolean) {
        keepAliveEnabled = enabled
        prefs.setKeepAliveEnabled(enabled)
        if (enabled) {
            val status = if (connection.isComputerConnected) {
                "已连接 ${connection.hostName} · 后台保活运行中"
            } else {
                "M-Weft 后台运行中 · 随时响应任务"
            }
            WeftKeepAliveService.start(context, status)
            showNotice("已开启后台保活服务")
        } else {
            WeftKeepAliveService.stop(context)
            showNotice("已关闭后台保活服务")
        }
    }

    fun setRootSilentUpdate(enabled: Boolean) {
        rootSilentUpdateEnabled = enabled
        prefs.setRootSilentUpdateEnabled(enabled)
        showNotice(if (enabled) "已开启 Root 静默自动更新" else "已切回系统安装器更新")
    }

    // ---- System Share Intent & Home-Screen Widgets ----

    fun handleIncomingShare(sharedText: String?, sharedUris: List<Uri>) {
        val cleanText = sharedText?.trim().orEmpty()
        val dedupedUris = sharedUris.distinct().take(6)
        if (cleanText.isEmpty() && dedupedUris.isEmpty()) return

        val sig = "$cleanText|${dedupedUris.joinToString(",")}"
        val now = System.currentTimeMillis()
        if (sig == lastSharedSignature && now - lastSharedAtMs < 2_500L) {
            RuntimeLog.i("Share", "忽略重复的分享 Intent")
            return
        }
        lastSharedSignature = sig
        lastSharedAtMs = now

        currentTab = AppTab.Chat
        drawerOpen = false

        if (!bootstrapFinished || isLoadingChat) {
            pendingSharedText = listOfNotNull(pendingSharedText, cleanText.ifBlank { null }).joinToString("\n\n").ifBlank { null }
            pendingSharedUris = (pendingSharedUris + dedupedUris).distinct().take(6)
            RuntimeLog.i("Share", "对话加载中，暂存分享内容待加载完成后挂载 (${pendingSharedUris.size} 附件)")
            return
        }
        applyShareNow(cleanText, dedupedUris)
    }

    private fun flushPendingShareIfAny() {
        val text = pendingSharedText.orEmpty()
        val uris = pendingSharedUris
        pendingSharedText = null
        pendingSharedUris = emptyList()
        if (text.isNotEmpty() || uris.isNotEmpty()) {
            applyShareNow(text, uris)
        }
    }

    private fun applyShareNow(cleanText: String, uris: List<Uri>) {
        if (cleanText.isNotEmpty()) {
            draft = if (draft.isBlank()) cleanText else "${draft.trimEnd()}\n\n$cleanText"
        }
        for (uri in uris) {
            attachUri(uri)
        }
        val summary = when {
            cleanText.isNotEmpty() && uris.isNotEmpty() -> "已接收分享的文字与 ${uris.size} 个附件"
            cleanText.isNotEmpty() -> "已接收分享内容，可直接发送给 M-Weft"
            uris.isNotEmpty() -> "已接收 ${uris.size} 个分享文件"
            else -> ""
        }
        if (summary.isNotEmpty()) {
            RuntimeLog.i("Share", summary)
            showNotice(summary)
        }
    }

    fun handleWidgetAction(action: String) {
        RuntimeLog.i("Widget", "触发桌面卡片动作: $action")
        currentTab = AppTab.Chat
        drawerOpen = false
        when (action) {
            WeftWidgetUpdater.ACTION_NEW_CHAT -> createNewChat()
            WeftWidgetUpdater.ACTION_START_VOICE -> startVoiceCall()
            WeftWidgetUpdater.ACTION_PICK_ATTACH -> (onPickPhotosAction ?: onPickAttachmentAction)?.invoke()
            else -> Unit
        }
    }

    fun syncWidgets() {
        val displayName = userProfile.effectiveName(cloudSession?.email.orEmpty())
        val hostSummary = when {
            connection.isComputerConnected && connection.isOnline -> "${connection.hostName} · 在线"
            connection.isComputerConnected -> "${connection.hostName} · 重连中"
            else -> "手机直连模式"
        }
        val recent = conversations.firstOrNull()
        WeftWidgetUpdater.saveAndRefresh(
            context = context,
            displayName = displayName,
            hostSummary = hostSummary,
            recentTitle = recent?.title?.ifBlank { "最近对话" } ?: "开始一段新对话",
            recentPreview = recent?.preview?.ifBlank { "点击打开 M-Weft 继续对话或随时发问。" }
                ?: "点击打开 M-Weft 随时提问、语音或操控任务。",
        )
    }

    fun stopAllAndPrepareExit() {
        // NEVER cancel tasks running on the Windows computer when exiting the phone app!
        phoneEngine.stopActiveReply()
        if (activeConversation?.isPhone == true || !isUsingComputer) {
            isRunning = false
        }
        if (voiceCallActive) endVoiceCall()
        if (voiceBarActive) cancelVoiceBar()
        if (updateDownloadBusy) cancelAppUpdateDownload()
        if (keepAliveEnabled) {
            keepAliveEnabled = false
            prefs.setKeepAliveEnabled(false)
            WeftKeepAliveService.stop(context)
        }
        showExitConfirmDialog = false
    }

    // ---- Weak-Network Auto-Reconnect ----

    private fun registerNetworkMonitor() {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val activeCaps = runCatching { cm.getNetworkCapabilities(cm.activeNetwork) }.getOrNull()
        updateNetworkStateFromCaps(activeCaps)
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val wasOffline = !networkConnected
                val caps = runCatching { cm.getNetworkCapabilities(network) }.getOrNull()
                scope.launch {
                    updateNetworkStateFromCaps(caps)
                    if (wasOffline) {
                        RuntimeLog.i("Network", "网络已恢复 ($networkLabel)，自动触发重连")
                    }
                    if (chatTarget == ChatTarget.Computer && activeHost != null) {
                        if (!connection.isOnline && !isLoadingChat) {
                            retryComputerConnection()
                        } else {
                            hostPollWake.trySend(Unit)
                        }
                    }
                }
            }

            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                scope.launch {
                    val prev = networkLabel
                    updateNetworkStateFromCaps(networkCapabilities)
                    if (prev != networkLabel && prev != "在线") {
                        RuntimeLog.i("Network", "网络切换: $prev -> $networkLabel")
                        if (chatTarget == ChatTarget.Computer && activeHost != null) {
                            hostPollWake.trySend(Unit)
                        }
                    }
                }
            }

            override fun onLost(network: Network) {
                scope.launch {
                    val currentCaps = runCatching { cm.getNetworkCapabilities(cm.activeNetwork) }.getOrNull()
                    if (currentCaps == null || !currentCaps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
                        networkConnected = false
                        networkLabel = "已断网"
                        RuntimeLog.w("Network", "网络连接断开，等待恢复后自动重连")
                    } else {
                        updateNetworkStateFromCaps(currentCaps)
                    }
                }
            }
        }
        networkCallback = cb
        runCatching { cm.registerDefaultNetworkCallback(cb) }
    }

    private fun updateNetworkStateFromCaps(caps: NetworkCapabilities?) {
        if (caps == null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
            networkConnected = false
            networkLabel = "已断网"
            return
        }
        networkConnected = true
        networkLabel = when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "Wi-Fi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "移动网络"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "以太网"
            else -> "在线"
        }
    }

    // ---- Batch B: Sensing Center Actions (Notifications, Location, Health, Nearby LAN) ----

    fun updateNotificationCapture(enabled: Boolean) {
        notificationCaptureEnabled = enabled
        prefs.setNotificationListenerCaptureEnabled(enabled)
        showNotice(if (enabled) "已开启本地通知监听记录" else "已暂停本地通知监听记录")
    }

    fun updateAutoCopyOtp(enabled: Boolean) {
        autoCopyOtpEnabled = enabled
        prefs.setAutoCopyOtpEnabled(enabled)
        showNotice(if (enabled) "收到验证码将自动复制到剪贴板" else "已关闭验证码自动复制")
    }

    fun updateAllowAiNotifications(enabled: Boolean) {
        allowAiNotifications = enabled
        prefs.setAllowAiNotifications(enabled)
    }

    fun updateAllowAiLocation(enabled: Boolean) {
        allowAiLocation = enabled
        prefs.setAllowAiLocation(enabled)
    }

    fun updateAllowAiHealth(enabled: Boolean) {
        allowAiHealth = enabled
        prefs.setAllowAiHealth(enabled)
    }

    // ---- Batch C: Phone Automation Control Actions ----

    fun updatePhoneControlEnabled(enabled: Boolean) {
        phoneControlEnabled = enabled
        prefs.setPhoneControlEnabled(enabled)
        showNotice(if (enabled) "已允许手机自动化控机" else "已关闭手机自动化控机")
    }

    fun updateRootAccessibilityKeepAlive(enabled: Boolean) {
        rootAccessibilityKeepAlive = enabled
        prefs.setRootAccessibilityKeepAliveEnabled(enabled)
        showNotice(if (enabled) "已开启 Root 无障碍自动保活" else "已关闭 Root 无障碍自动保活")
    }

    fun updateSensitiveActionConfirm(enabled: Boolean) {
        sensitiveActionConfirm = enabled
        prefs.setSensitiveActionConfirmEnabled(enabled)
        showNotice(if (enabled) "已开启敏感操作二次确认保护" else "已关闭敏感操作二次确认")
    }

    fun updateRemotePhoneBridgeEnabled(enabled: Boolean) {
        remotePhoneBridgeEnabled = enabled
        prefs.setRemotePhoneBridgeEnabled(enabled)
        val host = activeHost
        if (enabled && host != null) {
            PhoneBridgeWorker.start(context, api, host, connection.hostName)
            showNotice("已允许电脑通过 M-Weft 桥接操控此手机")
        } else {
            PhoneBridgeWorker.stop()
            showNotice("已关闭电脑远程控机桥接")
        }
    }

    fun updatePersistentFloatingOrbEnabled(enabled: Boolean) {
        persistentFloatingOrbEnabled = enabled
        prefs.setPersistentFloatingOrbEnabled(enabled)
        if (enabled) {
            if (PermissionsCenter.hasOverlayPermission(context)) {
                FloatingCapsuleService.show(context, expanded = false)
                showNotice("已开启常驻半透明悬浮开关")
            } else {
                showNotice("请先开启「悬浮窗权限」")
                PermissionsCenter.openOverlaySettings(context)
            }
        } else {
            if (capsuleVoiceListening) stopCapsuleVoiceListening()
            if (!PhoneControlEngine.isSessionActive) {
                FloatingCapsuleService.hide(context)
            }
            showNotice("已关闭常驻悬浮开关")
        }
    }

    fun updateAutoCommsDelegateEnabled(enabled: Boolean) {
        autoCommsDelegateEnabled = enabled
        prefs.setAutoCommsDelegateEnabled(enabled)
        showNotice(if (enabled) "明确代聊指令将自动放行发送（支付/删除仍强拦截）" else "已切回每条消息均需二次确认")
    }

    /**
     * 1-tap toggle for hands-free voice listening right from the Floating Orb / Capsule.
     * Supports "边说边操作": stays listening even while the agent is controlling apps,
     * with TTS muted so speech never clashes with screen actions or music/WeChat audio.
     */
    fun toggleCapsuleVoiceListening() {
        if (capsuleVoiceListening) {
            stopCapsuleVoiceListening()
            return
        }
        val useApiStt = isVoiceSttApiConfigured
        if (!useApiStt && !voicePackInstalled && !localVoiceEngine.isVoicePackReady()) {
            PhoneControlEngine.updateSubtitle("请先在 M-Weft 语音设置中下载离线语音包或配置 STT API")
            showNotice("请先下载离线语音包或配置语音识别 API")
            return
        }
        if (voiceCallActive) endVoiceCall()
        localVoiceEngine.stopSpeaking()
        capsuleVoiceListening = true
        PhoneControlEngine.updateVoiceOverlayState(true, "正在准备麦克风…")
        WeftKeepAliveService.startForVoice(context)

        scope.launch {
            val ready = if (useApiStt) {
                if (localVoiceEngine.isBundledAvailable()) localVoiceEngine.ensureAsrReady()
                true
            } else {
                coroutineScope {
                    val a = async { localVoiceEngine.ensureAsrReady() }
                    val v = async { localVoiceEngine.ensureVadReady() }
                    a.await() && v.await()
                }
            }
            if (!capsuleVoiceListening) return@launch
            if (!ready) {
                stopCapsuleVoiceListening()
                PhoneControlEngine.updateSubtitle("语音引擎未就绪，请检查麦克风权限或离线语音包")
                return@launch
            }
            PhoneControlEngine.updateVoiceOverlayState(true, "")
            localVoiceEngine.startVoiceCallListening(
                shouldListen = { capsuleVoiceListening },
                remoteTranscriber = buildRemoteTranscriberOrNull(),
                onAmplitude = { amp -> if (capsuleVoiceListening) voiceAmplitude = amp },
                onLivePartial = { partial ->
                    if (capsuleVoiceListening) {
                        PhoneControlEngine.updateVoiceOverlayState(true, partial)
                    }
                },
                onUtteranceFinal = { text ->
                    if (capsuleVoiceListening) {
                        submitCapsuleVoiceUtterance(text)
                    }
                },
                onError = { msg ->
                    stopCapsuleVoiceListening()
                    PhoneControlEngine.updateSubtitle("语音监听暂停：$msg")
                },
            )
        }
    }

    fun stopCapsuleVoiceListening() {
        if (!capsuleVoiceListening) return
        capsuleVoiceListening = false
        voiceAmplitude = 0f
        localVoiceEngine.stopVoiceCallListening()
        PhoneControlEngine.updateVoiceOverlayState(false, "")
        if (!keepAliveEnabled && !voiceCallActive) {
            WeftKeepAliveService.stop(context)
        }
    }

    private fun submitCapsuleVoiceUtterance(rawText: String) {
        val clean = rawText.trim()
        if (clean.isEmpty()) return
        val now = System.currentTimeMillis()
        // Prevent duplicate VAD fires from sending the same sentence twice
        if (clean == lastCapsuleUtterance && now - lastCapsuleUtteranceAtMs < AndroidTurnCoordinator.DEDUPE_WINDOW_MS) {
            return
        }
        lastCapsuleUtterance = clean
        lastCapsuleUtteranceAtMs = now
        lastCapsuleTriggeredAtMs = now
        RuntimeLog.i("CapsuleVoice", "收到悬浮胶囊语音指令：$clean")
        PhoneControlEngine.updateVoiceOverlayState(capsuleVoiceListening, "")
        PhoneControlEngine.updateSubtitle("你：$clean")
        localVoiceEngine.stopSpeaking()

        if (autoCommsDelegateEnabled && SensitiveActionGuard.isAutoChatAuthorized(clean)) {
            PhoneControlEngine.setSessionAutoComms(true)
        }

        // Clean user text with ZERO internal prompt wrapper so conversation history & memory stay pure!
        if (!isRunning && !PhoneControlEngine.isSessionActive) {
            submitTextWithIntent(
                rawText = clean,
                intent = TurnIntent.Steer,
                source = QueuedTurnSource.FloatingCapsuleVoice,
                fromCapsule = true,
            )
            return
        }

        // Active task running: open 2.5s interactive voice confirm bar (smart default Steer vs Queue, 1-tap switch/undo)
        val defaultIntent = AndroidTurnCoordinator.classifyDefaultIntent(
            text = clean,
            phoneControlActive = PhoneControlEngine.isSessionActive,
        )
        clearPendingVoiceConfirm()
        val confirm = PendingVoiceConfirm(
            text = clean,
            defaultIntent = defaultIntent,
            createdAtMs = now,
        )
        pendingVoiceConfirm = confirm
        PhoneControlEngine.setPendingVoiceConfirm(confirm)
        voiceConfirmJob = scope.launch {
            delay(AndroidTurnCoordinator.VOICE_CONFIRM_WINDOW_MS)
            if (pendingVoiceConfirm?.id == confirm.id) {
                resolveVoiceConfirm(confirm.id, confirm.defaultIntent)
            }
        }
    }

    /** Mirrors the AI's final reply or follow-up question onto the floating capsule when interacting via capsule. */
    private fun watchReplyForCapsule() {
        val prevLastId = timeline.lastOrNull { it is TimelineRow.AssistantMessage }?.id.orEmpty()
        val prevLastLen = (timeline.lastOrNull { it is TimelineRow.AssistantMessage } as? TimelineRow.AssistantMessage)?.text?.length ?: 0
        scope.launch {
            val deadline = System.currentTimeMillis() + 120_000L
            while (isActive && System.currentTimeMillis() < deadline) {
                delay(450L)
                val last = timeline.lastOrNull { it is TimelineRow.AssistantMessage } as? TimelineRow.AssistantMessage
                if (last != null && last.id != "optimistic-wait-reply") {
                    val isNew = last.id != prevLastId || last.text.length > prevLastLen
                    if (isNew && last.text.isNotBlank()) {
                        if (!last.streaming && !isRunning) {
                            val replyKey = "${last.id}:${last.text.length}"
                            if (replyKey != lastShownCapsuleReplyId) {
                                lastShownCapsuleReplyId = replyKey
                                PhoneControlEngine.showAiReplyOnCapsule(context, last.text, finishActiveSession = PhoneControlEngine.isSessionActive)
                            }
                            break
                        } else if (!PhoneControlEngine.isSessionActive) {
                            PhoneControlEngine.updateSubtitle(last.text.takeLast(140))
                        }
                    }
                }
                if (!isRunning && System.currentTimeMillis() - lastCapsuleTriggeredAtMs > 5_000L) {
                    break
                }
            }
        }
    }

    fun enableAccessibilityWithRoot() {
        if (controlActionBusy) return
        scope.launch {
            controlActionBusy = true
            try {
                val (ok, msg) = PhoneControlEngine.ensureAccessibilityViaRoot(context)
                delay(400)
                refreshPermissions(probeRoot = true)
                showNotice(msg)
            } finally {
                controlActionBusy = false
            }
        }
    }

    /**
     * Launches a safe interactive live preview of the top Floating Status Capsule
     * including Pause/Takeover, Kill Switch, and a simulated Sensitive Action confirmation card.
     */
    fun runCapsuleSafetyDemo() {
        if (!PermissionsCenter.hasOverlayPermission(context)) {
            showNotice("请先开启「悬浮窗权限」，再体验顶部状态胶囊")
            PermissionsCenter.openOverlaySettings(context)
            return
        }
        scope.launch {
            FloatingCapsuleService.show(context, expanded = true, allowInApp = true)
            PhoneControlEngine.startSession(
                context = context,
                goalSummary = "控机安全演示 · 读取当前屏幕",
                rootAvailable = permissionStatus.rootAvailable,
            )
            try {
                delay(1_200)
                PhoneControlEngine.awaitReadyOrThrow()
                PhoneControlEngine.updateStep(ControlPhase.Acting, "定位目标按钮（可点接管或急停）", incrementStep = true)
                delay(1_500)
                PhoneControlEngine.awaitReadyOrThrow()
                val allowed = PhoneControlEngine.checkSensitiveAndConfirm(
                    context = context,
                    action = "tap",
                    targetLabel = "立即支付 ¥0.01（演示）",
                    extraText = "模拟支付二次确认拦截测试",
                )
                if (allowed) {
                    PhoneControlEngine.finishSession(context, "演示完成（已放行测试）")
                    showNotice("胶囊二次确认演示通过")
                } else {
                    PhoneControlEngine.finishSession(context, "已安全拦截（演示）", failed = true)
                    showNotice("已安全拦截敏感操作")
                }
            } catch (_: ControlKilledException) {
                showNotice("已通过顶部胶囊一键急停")
            }
        }
    }

    fun clearCapturedNotifications() {
        NotificationVault.clear()
        showNotice("已清空本地通知记录")
    }

    fun refreshLocation() {
        if (locationBusy) return
        scope.launch {
            locationBusy = true
            locationError = ""
            try {
                val snap = LocationEngine.fetchCurrentLocation(context)
                currentLocation = snap
                showNotice("已更新位置：${snap.shortSummary()}")
            } catch (e: Exception) {
                locationError = e.message ?: "获取定位失败"
                showNotice(locationError)
            } finally {
                locationBusy = false
            }
        }
    }

    fun refreshHealth(syncToHost: Boolean = true) {
        if (healthBusy) return
        scope.launch {
            healthBusy = true
            healthError = ""
            try {
                if (!HealthEngine.isFrameworkSupported()) {
                    healthError = "需要 Android 14+ 系统内置 Health Connect 支持"
                    return@launch
                }
                if (!HealthEngine.hasAnyHealthPermission(context)) {
                    healthError = "尚未授予 Health Connect 读取权限"
                    return@launch
                }
                val days = HealthEngine.readRecentDays(context, 7)
                healthDays = days
                val host = activeHost
                if (syncToHost && host != null && connection.isOnline) {
                    val synced = runCatching { hostEngine.syncHealthRecords(host, days) }.getOrElse { err ->
                        RuntimeLog.w("Health", "同步健康数据到电脑失败: ${err.message}")
                        -1
                    }
                    if (synced >= 0) {
                        val now = System.currentTimeMillis()
                        lastHealthSyncAtMs = now
                        prefs.setLastHealthSyncAtMs(now)
                        showNotice(if (synced > 0) "已读取并同步 $synced 天健康记录到电脑" else "已刷新健康数据（暂无可同步记录）")
                    } else {
                        showNotice("本地健康数据已刷新（同步电脑失败，稍后可重试）")
                    }
                } else if (syncToHost) {
                    showNotice("已刷新最近 7 天健康数据")
                }
            } catch (e: Exception) {
                healthError = e.message ?: "读取健康数据失败"
            } finally {
                healthBusy = false
            }
        }
    }

    fun scanNearbyComputers() {
        if (nearbyScanning) return
        scope.launch {
            nearbyScanning = true
            try {
                val lan = NearbyDeviceScanner.scanLanComputers(context)
                val cloudOnline = if (cloudSession != null) {
                    runCatching { cloudAuthEngine.listComputers() }.getOrDefault(cloudComputers)
                        .also { cloudComputers = it }
                        .map { c ->
                            NearbyComputer(
                                id = "cloud:${c.hostId}",
                                name = c.name,
                                origin = "",
                                source = "cloud",
                                online = c.online,
                                hostId = c.hostId,
                            )
                        }
                } else {
                    emptyList()
                }
                // Merge LAN discoveries first (lowest latency), then Cloud computers not already matched by hostId
                val lanHostIds = lan.mapNotNull { it.hostId.takeIf(String::isNotBlank) }.toSet()
                nearbyComputers = lan + cloudOnline.filter { it.hostId !in lanHostIds }
            } finally {
                nearbyScanning = false
            }
        }
    }

    fun connectNearbyComputer(comp: NearbyComputer) {
        if (comp.hostId.isNotBlank() && cloudSession != null) {
            val matched = cloudComputers.firstOrNull { it.hostId == comp.hostId }
            if (matched != null) {
                connectCloudComputer(matched)
                return
            }
        }
        if (comp.origin.isNotBlank()) {
            lastHostOrigin = comp.origin
            prefs.setLastHostOrigin(comp.origin)
            showConnectSheet = true
            showNotice("已填入局域网电脑 ${comp.name} (${comp.origin})")
        } else {
            showConnectSheet = true
        }
    }

    fun signOutCloudAccount() {
        scope.launch {
            cloudAuthEngine.signOutCloud()
            cloudSession = null
            cloudComputers = emptyList()
            cloudCodeSent = false
            cloudNeedsDeviceConfirm = false
            hostEngine.logout()
            enterPhoneLocalMode()
            showNotice("已退出 M-Weft 账号")
        }
    }

    // ---- Computer Auth & Pairing ----

    fun connectComputerLogin(origin: String, username: String, password: String) {
        scope.launch {
            authBusy = true
            authError = ""
            try {
                prefs.setLastHostOrigin(origin)
                lastHostOrigin = origin.trim()
                val identity = hostEngine.login(origin, username, password)
                activeHost = identity
                chatTarget = ChatTarget.Computer
                val ownerKey = Endpoints.ownerKey(identity.origin, identity.ownerId)
                connection = ConnectionSummary(
                    isComputerConnected = true,
                    isOnline = true,
                    hostName = "这台电脑",
                    hostOrigin = identity.origin,
                    username = identity.username,
                    ownerKey = ownerKey,
                    hostId = identity.hostId,
                    authSource = identity.authSource,
                )
                showConnectSheet = false
                refreshPhoneModels(resolvedPhoneScope())
                refreshHostSession(identity)
                showNotice("已连接到电脑")
            } catch (e: Exception) {
                authError = if (e is IllegalArgumentException || e is java.net.MalformedURLException) {
                    "电脑地址格式有误，请以 https:// 开头（调试时支持 http://127.0.0.1）。"
                } else {
                    friendlyError(e)
                }
            } finally {
                authBusy = false
            }
        }
    }

    fun connectComputerRegister(origin: String, username: String, password: String, displayName: String) {
        scope.launch {
            authBusy = true
            authError = ""
            try {
                prefs.setLastHostOrigin(origin)
                lastHostOrigin = origin.trim()
                val identity = hostEngine.register(origin, username, password, displayName)
                activeHost = identity
                chatTarget = ChatTarget.Computer
                val ownerKey = Endpoints.ownerKey(identity.origin, identity.ownerId)
                connection = ConnectionSummary(
                    isComputerConnected = true,
                    isOnline = true,
                    hostName = "这台电脑",
                    hostOrigin = identity.origin,
                    username = identity.username,
                    ownerKey = ownerKey,
                    hostId = identity.hostId,
                    authSource = identity.authSource,
                )
                showConnectSheet = false
                refreshPhoneModels(resolvedPhoneScope())
                refreshHostSession(identity)
                showNotice("注册并连接成功")
            } catch (e: Exception) {
                authError = if (e is IllegalArgumentException || e is java.net.MalformedURLException) {
                    "电脑地址格式有误，请以 https:// 开头（调试时支持 http://127.0.0.1）。"
                } else {
                    friendlyError(e)
                }
            } finally {
                authBusy = false
            }
        }
    }

    fun parsePairingCode(input: String): ParsedPairingInfo? {
        return try {
            authError = ""
            val parsed = hostEngine.parsePairingInput(input)
            lastHostOrigin = parsed.origin
            prefs.setLastHostOrigin(parsed.origin)
            parsed
        } catch (e: Exception) {
            authError = "配对码格式无效，请确认已复制完整配对链接或 wm1. 文本"
            null
        }
    }

    fun disconnectComputer() {
        scope.launch {
            hostEngine.logout()
            enterPhoneLocalMode()
            showNotice("已断开电脑连接，切换为本机使用")
        }
    }

    // ---- Secondary Tabs (Feed / Goals / Library) ----

    fun refreshSecondaryTabs() {
        val host = activeHost ?: return
        scope.launch { refreshFeed(host) }
        scope.launch { refreshGoals(host) }
        scope.launch { refreshLibrary(host) }
        scope.launch {
            runCatching { hostEngine.loadPersonalization(host) }.getOrNull()?.let {
                personalizationSettings = it
            }
        }
    }

    fun refreshFeed(host: HostIdentity? = activeHost, force: Boolean = true) {
        if (host == null) return
        if (!force && feedItems.isNotEmpty() && System.currentTimeMillis() - lastFeedLoadedAt < 15_000L) return
        scope.launch {
            feedLoading = feedItems.isEmpty()
            try {
                feedItems = hostEngine.listActivity(host)
                lastFeedLoadedAt = System.currentTimeMillis()
            } catch (_: Exception) {
                // Keep existing state
            } finally {
                feedLoading = false
            }
        }
    }

    fun markFeedItemRead(item: FeedItem) {
        val host = activeHost ?: return
        scope.launch {
            runCatching { hostEngine.markActivityRead(host, item.id) }
            feedItems = feedItems.map { if (it.id == item.id) it.copy(read = true) else it }
            if (item.chatId.isNotBlank()) {
                conversations.firstOrNull { it.id == item.chatId }?.let {
                    openConversation(it)
                    currentTab = AppTab.Chat
                }
            }
        }
    }

    fun markAllFeedRead() {
        val host = activeHost ?: return
        scope.launch {
            runCatching { hostEngine.markActivityRead(host, null) }
            feedItems = feedItems.map { it.copy(read = true) }
        }
    }

    fun refreshGoals(host: HostIdentity? = activeHost, force: Boolean = true) {
        if (host == null) return
        if (!force && (goals.isNotEmpty() || schedules.isNotEmpty()) && System.currentTimeMillis() - lastGoalsLoadedAt < 15_000L) return
        scope.launch {
            goalsLoading = goals.isEmpty() && schedules.isEmpty()
            try {
                val (g, s) = hostEngine.listGoalsAndSchedules(host)
                goals = g
                schedules = s
                lastGoalsLoadedAt = System.currentTimeMillis()
            } catch (_: Exception) {
            } finally {
                goalsLoading = false
            }
        }
    }

    fun addGoal(title: String, summary: String) {
        val host = activeHost ?: return
        if (title.isBlank()) return
        scope.launch {
            try {
                val hostId = connection.hostId.ifBlank { host.hostId }
                val sid = activeConversation?.takeIf { !it.isPhone }?.sessionId
                    ?.ifBlank { conversations.firstOrNull { !it.isPhone && it.sessionId.isNotBlank() }?.sessionId.orEmpty() }
                    .orEmpty()
                val modelId = selectedModel?.takeIf { it.source == "host" }?.id.orEmpty()
                hostEngine.createGoal(host, hostId, sid, modelId, title, summary)
                refreshGoals(host, force = true)
                showNotice("已创建目标")
            } catch (e: Exception) {
                showNotice("创建目标失败：${friendlyError(e)}")
            }
        }
    }

    fun completeGoal(goal: GoalItem) {
        val host = activeHost ?: return
        scope.launch {
            try {
                hostEngine.completeGoal(host, goal)
                refreshGoals(host, force = true)
                showNotice("目标已标记完成")
            } catch (e: Exception) {
                showNotice("操作失败：${friendlyError(e)}")
            }
        }
    }

    fun toggleSchedule(item: ScheduleItem) {
        val host = activeHost ?: return
        scope.launch {
            runCatching { hostEngine.toggleSchedule(host, item) }
            refreshGoals(host)
        }
    }

    fun refreshLibrary(host: HostIdentity? = activeHost, query: String = "", force: Boolean = true) {
        if (host == null) return
        if (!force && query.isBlank() && libraryItems.isNotEmpty() && System.currentTimeMillis() - lastLibraryLoadedAt < 15_000L) return
        scope.launch {
            libraryLoading = libraryItems.isEmpty()
            try {
                libraryItems = hostEngine.listLibrary(host, query)
                if (query.isBlank()) lastLibraryLoadedAt = System.currentTimeMillis()
            } catch (_: Exception) {
            } finally {
                libraryLoading = false
            }
        }
    }

    fun openLibraryPreview(item: LibraryItem) {
        val host = activeHost ?: return
        scope.launch {
            previewTitle = item.title
            previewImageBytes = null
            previewContent = "正在读取…"
            try {
                val res = hostEngine.previewLibraryItem(host, item.id)
                if (res.kind == "image" && res.imageBytes != null) {
                    previewImageBytes = res.imageBytes
                    previewContent = ""
                } else {
                    previewImageBytes = null
                    previewContent = res.text
                }
            } catch (e: Exception) {
                previewImageBytes = null
                previewContent = "无法读取预览：${friendlyError(e)}"
            }
        }
    }

    fun closeLibraryPreview() {
        previewTitle = null
        previewContent = null
        previewImageBytes = null
    }

    private fun syncSelectedHostModelForProfile(profileId: String) {
        if (hostModels.isEmpty()) return
        val matched = profileId.takeIf { it.isNotBlank() }?.let { pid ->
            hostModels.firstOrNull { it.id == pid }
        }
        val target = matched ?: hostModels.firstOrNull { it.selected } ?: hostModels.first()
        selectedModel = target.copy(selected = true)
        hostModels = hostModels.map { it.copy(selected = it.id == target.id) }
    }

    private fun startNotificationSync(host: HostIdentity) {
        notificationPollJob?.cancel()
        runCatching { NotificationWorker.schedule(context) }
        val notifier = ActivityNotifications(context)
        val stateJson = runCatching { notifier.state() }.getOrNull()
        if (stateJson != null && stateJson.optBoolean("needsPermission", false) && !stateJson.optBoolean("permissionAsked", false)) {
            notifier.markPermissionAsked()
            onRequestNotificationPermission?.invoke()
        }
        notificationPollJob = scope.launch {
            while (isActive) {
                val needsPermission = withContext(Dispatchers.IO) {
                    runCatching {
                        notifier.poll(host, api) {
                            activeHost?.let { ActivityNotificationPolicy.current(host, it) } == true
                        }
                    }.getOrDefault(false)
                }
                if (needsPermission && !notifier.state().optBoolean("permissionAsked", false)) {
                    notifier.markPermissionAsked()
                    onRequestNotificationPermission?.invoke()
                }
                delay(6_000L)
            }
        }
    }

    fun handleNotificationIntent(intent: Intent?) {
        if (intent == null) return
        val activityId = intent.getStringExtra("activityId")?.takeIf { it.isNotBlank() } ?: return
        val host = activeHost
        if (host == null) {
            pendingNotificationIntent = intent
            return
        }
        val notifier = ActivityNotifications(context)
        if (!notifier.validIntent(host, intent)) return
        val outcome = intent.getStringExtra("notificationOutcome")?.takeIf { it.isNotBlank() }
        scope.launch {
            if (outcome in setOf("allowed-once", "rejected")) {
                try {
                    withContext(Dispatchers.IO) {
                        notifier.respond(host, activityId, outcome!!) {
                            activeHost?.let { ActivityNotificationPolicy.current(host, it) } == true
                        }
                    }
                    showNotice(if (outcome == "allowed-once") "已通过通知批准操作" else "已通过通知拒绝操作")
                } catch (e: Exception) {
                    showNotice("通知操作失败：${friendlyError(e)}")
                }
                return@launch
            }
            val row = withContext(Dispatchers.IO) {
                runCatching {
                    notifier.find(host, activityId, api) {
                        activeHost?.let { ActivityNotificationPolicy.current(host, it) } == true
                    }
                }.getOrNull()
            }
            val source = row?.optJSONObject("source")
            val chatId = source?.optString("chatId")?.takeUnless { it == "null" }?.trim().orEmpty()
            val sessionId = source?.optString("sessionId")?.takeUnless { it == "null" }?.trim().orEmpty()
            val targetConv = conversations.firstOrNull {
                (chatId.isNotBlank() && it.id == chatId) || (sessionId.isNotBlank() && it.sessionId == sessionId)
            }
            if (targetConv != null) {
                currentTab = AppTab.Chat
                openConversation(targetConv)
            } else if (sessionId.isNotBlank()) {
                currentTab = AppTab.Chat
                openWorkSessionById(sessionId)
            } else {
                currentTab = AppTab.Feed
                refreshFeed(force = true)
            }
        }
    }

    fun dispose() {
        networkCallback?.let { cb ->
            runCatching {
                val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                cm?.unregisterNetworkCallback(cb)
            }
        }
        networkCallback = null
        hostPollJob?.cancel()
        notificationPollJob?.cancel()
        voiceReplyWatchJob?.cancel()
        sendJob?.cancel()
        stopCapsuleVoiceListening()
        PhoneBridgeWorker.stop()
        hostEngine.cancelPoll()
        phoneEngine.stopActiveReply()
        localVoiceEngine.dispose()
    }
}

fun friendlyError(error: Throwable): String {
    if (error is ApiFailure) {
        return when (error.safeCode) {
            "MODEL_NOT_CONFIGURED" -> "还没有配置可用模型，请先添加 API 服务或连接电脑。"
            "MODEL_UNAVAILABLE" -> "当前选中的电脑模型不可用，请切换其他模型后再试。"
            "PROJECT_NOT_SELECTED" -> "请先选择一个电脑项目目录后再继续。"
            "SESSION_CREATE_TIMEOUT" -> "电脑创建工作对话超时，请确认电脑端在线后重试。"
            "APPROVAL_NOT_PENDING" -> "这条确认请求已失效或已处理。"
            "INVALID_REQUEST" -> "请求参数不被电脑端接受，请刷新后重试。"
            "MODEL_UPSTREAM_ERROR" -> {
                val hint = error.detail.takeIf { it.isNotBlank() }?.let { "：$it" }.orEmpty()
                when (error.status) {
                    503 -> "模型服务暂时不可用（HTTP 503，可能模型未加载或上游过载）$hint"
                    404 -> "模型名称或接口路径不存在（HTTP 404），请点击「获取模型列表」重新选择$hint"
                    401, 403 -> "API Key 无效或无权限（HTTP ${error.status}）$hint"
                    else -> "模型服务返回错误（HTTP ${error.status}）$hint"
                }
            }
            "MODEL_CATALOG_EMPTY" -> "该服务未返回可用对话模型，请展开「手动填写模型 ID」添加。"
            "MODEL_CATALOG_UNAVAILABLE" -> "无法从该接口获取模型列表，请检查地址或展开手动填写模型 ID。"
            "MODEL_EMPTY_REPLY" -> "模型没有返回内容，请重试。"
            "MODEL_TOOL_LIMIT_REACHED" -> "单次工具并发调用过多，如需接着做请说「继续」。"
            "MODEL_IMAGE_UNSUPPORTED" -> "当前模型不支持图片附件，请更换支持视觉的模型。"
            "MODEL_CONTEXT_TOO_LARGE" -> "上下文内容过长，可在「设置 → 模型服务」调大上下文窗口或新建对话。"
            "UNAUTHORIZED", "LOGIN_REQUIRED" -> "登录凭据无效或已过期，请重新登录。"
            "CLOUD_TOKEN_INVALID" -> "云账号登录态已失效，请在「连接电脑」或个人资料页重新登录。"
            "INVALID_CREDENTIALS" -> "用户名或密码不正确。"
            "HOST_PIN_MISMATCH" -> "电脑证书指纹与已保存记录不一致，已阻止连接。"
            "NETWORK", "NETWORK_UNAVAILABLE" -> "网络连接不可用，请检查地址与网络状态。"
            "TIMEOUT" -> "请求超时，请检查电脑是否在线后重试。"
            "PAIRING_INVALID" -> "配对码无效或已损坏。"
            "INVALID_EMAIL" -> "请输入有效的邮箱地址。"
            "INVALID_LOGIN_CODE", "CODE_INVALID" -> "6 位验证码不对或已过期，请重试。"
            "CHALLENGE_INVALID" -> "验证码已失效，请重新获取。"
            "RATE_LIMITED", "LOGIN_RATE_LIMITED" -> "操作太频繁，请稍等 1 分钟后再试。"
            "COMPUTER_OFFLINE" -> "这台电脑当前不在线，请确认电脑端 M-Weft 已启动。"
            "RELAY_UNAVAILABLE" -> "远程通道暂不可用，请确认电脑端已开启远程连接。"
            "OPAQUE_REQUIRED" -> "该账号已开启安全密码模式，请改用「邮箱验证码登录」。"
            "HTTP_401" -> "API Key 无效或无权限（HTTP 401）${error.detail.takeIf { it.isNotBlank() }?.let { "：$it" }.orEmpty()}"
            "HTTP_402" -> "模型账户余额不足（HTTP 402），请先充值或更换服务。"
            "HTTP_404" -> "模型接口地址或模型 ID 不存在（HTTP 404）${error.detail.takeIf { it.isNotBlank() }?.let { "：$it" }.orEmpty()}"
            "HTTP_429" -> "请求过于频繁或触发限流（HTTP 429），请稍后再试。"
            "HTTP_503" -> "服务端暂时不可用（HTTP 503）${error.detail.takeIf { it.isNotBlank() }?.let { "：$it" }.orEmpty()}"
            else -> "操作未完成（${error.safeCode}）${error.detail.takeIf { it.isNotBlank() }?.let { "：$it" }.orEmpty()}"
        }
    }
    if (error is IllegalArgumentException) {
        return "请求参数有误，请刷新对话或重试。"
    }
    val raw = error.message?.trim().orEmpty()
    val lower = raw.lowercase()
    return when {
        error is java.io.EOFException || lower.contains("unexpected end of stream") || lower.contains("broken pipe") ->
            "网络短暂波动导致连接中断，请重试。"
        lower.contains("connection closed") || lower.contains("connection reset") || lower.contains("handshake") ->
            "连接在握手时被中断，请检查当前网络或代理后重试。"
        lower.contains("unable to resolve host") || lower.contains("unknownhost") ->
            "无法解析服务域名，请检查网络连接或服务地址。"
        lower.contains("timed out") || lower.contains("timeout") ->
            "连接超时，请检查网络或代理状态后重试。"
        raw.isNotBlank() -> raw.take(120)
        else -> "请求失败，请稍后重试。"
    }
}
