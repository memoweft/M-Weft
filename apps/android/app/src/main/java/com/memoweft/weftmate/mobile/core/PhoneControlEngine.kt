package com.memoweft.weftmate.mobile.core

import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.PowerManager
import android.util.Base64
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.memoweft.weftmate.mobile.FloatingCapsuleService
import com.memoweft.weftmate.mobile.WeftAccessibilityService
import com.memoweft.weftmate.mobile.WeftInputMethodService
import com.memoweft.weftmate.mobile.WeftKeepAliveService
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.ByteArrayOutputStream
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

enum class ControlTier(val label: String) {
    RootShell("Root Shell + 无障碍"),
    Accessibility("无障碍服务"),
    Unavailable("未就绪"),
}

enum class ControlPhase(val label: String) {
    Idle("待机"),
    Observing("观察屏幕"),
    Thinking("思考下一步"),
    Acting("正在操作"),
    Paused("已暂停 · 人工接管"),
    Confirming("等待敏感操作确认"),
    Done("任务已完成"),
    Stopped("已急停"),
    Error("执行异常"),
}

data class SensitiveConfirmRequest(
    val id: String,
    val category: String,
    val reason: String,
    val actionSummary: String,
    val deferred: CompletableDeferred<Boolean>,
)

/**
 * Shared live state + 3-tier phone automation control engine (Root Shell + Shizuku + Accessibility).
 * Drives the top Floating Status Capsule, Kill Switch, Human Takeover pause/resume,
 * Sensitive Action secondary confirmation, and ColorOS Root Accessibility auto-keepalive.
 */
object PhoneControlEngine {
    private val killed = AtomicBoolean(false)
    @Volatile
    private var pausedFlag = false

    var isSessionActive by mutableStateOf(false)
        private set
    var isPaused by mutableStateOf(false)
        private set
    var phase by mutableStateOf(ControlPhase.Idle)
        private set
    var stepIndex by mutableIntStateOf(0)
        private set
    var maxSteps by mutableIntStateOf(0) // 0 = unlimited steps for long-horizon / overnight tasks
        private set
    var statusText by mutableStateOf("待机中")
        private set
    var subtitleText by mutableStateOf("")
        private set
    var awaitingUserReply by mutableStateOf(false)
        private set
    var voiceListening by mutableStateOf(false)
        private set
    var voicePartialText by mutableStateOf("")
        private set
    var autoCommsAllowed by mutableStateOf(false)
        private set
    var activeTier by mutableStateOf(ControlTier.Unavailable)
        private set
    var pendingConfirm by mutableStateOf<SensitiveConfirmRequest?>(null)
        private set

    private val lastRefMap = ConcurrentHashMap<Int, Triple<Int, Int, String>>()
    @Volatile
    private var lastTappedCoords: Pair<Int, Int>? = null
    @Volatile
    private var lastObservedPackage: String = ""
    @Volatile
    private var lastEnsureA11yAt: Long = 0L
    private val liveSteerQueue = ConcurrentLinkedQueue<String>()
    private val stagedSteersAfterGate = ConcurrentLinkedQueue<String>()
    private val steerInterruptRequested = AtomicBoolean(false)
    private val wakeLockGuard = Any()
    @Volatile
    private var controlWakeLock: PowerManager.WakeLock? = null

    // Shared turn-queue & voice-confirm projections for the Floating Capsule overlay
    @Volatile
    var capsuleQueuedCount: Int = 0
        private set
    @Volatile
    var capsuleQueueHeadPreview: String = ""
        private set
    @Volatile
    var capsuleQueuePaused: Boolean = false
        private set
    @Volatile
    var pendingVoiceConfirm: PendingVoiceConfirm? = null
        private set
    @Volatile
    var onSteerInterrupt: (() -> Unit)? = null
    @Volatile
    var onResolveVoiceConfirm: ((id: String, intent: TurnIntent?) -> Unit)? = null
    @Volatile
    var onPromoteQueuedTurn: (() -> Unit)? = null
    @Volatile
    var onClearQueuedTurns: (() -> Unit)? = null
    @Volatile
    var onResumeQueuedTurns: (() -> Unit)? = null

    private fun acquireOrRenewWakeLock(context: Context) {
        synchronized(wakeLockGuard) {
            runCatching {
                val pm = context.applicationContext.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
                val wl = controlWakeLock ?: pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "M-Weft:OvernightControl").apply {
                    setReferenceCounted(false)
                    controlWakeLock = this
                }
                // Renew a 30-minute lease on every step/tick so overnight tasks never Doze-sleep and never leak if killed.
                wl.acquire(30 * 60 * 1000L)
            }
        }
    }

    private fun releaseWakeLock() {
        synchronized(wakeLockGuard) {
            runCatching {
                controlWakeLock?.let { if (it.isHeld) it.release() }
            }
            controlWakeLock = null
        }
    }

    private fun restoreKeepAliveAfterSession(context: Context) {
        releaseWakeLock()
        if (!WeftKeepAliveService.isVoiceActive) {
            val keep = runCatching { AppPreferences(context).keepAliveEnabled() }.getOrDefault(false)
            WeftKeepAliveService.restoreOrStopAfterVoice(context, keep)
        }
    }

    fun hasPendingLiveSteer(): Boolean = liveSteerQueue.isNotEmpty()

    @Volatile
    var lastScreenshotJpeg: ByteArray? = null
        private set

    @Volatile
    var onCapsuleStateChanged: (() -> Unit)? = null
    @Volatile
    var onStopActiveTask: (() -> Unit)? = null
    @Volatile
    var onToggleCapsuleVoice: (() -> Unit)? = null

    fun setSessionAutoComms(allowed: Boolean) {
        autoCommsAllowed = allowed
    }

    fun updateSubtitle(text: String, isQuestion: Boolean = false) {
        val clean = text
            .replace(Regex("(?m)^\\s*#{1,6}\\s+"), "")
            .replace(Regex("[*`]+"), "")
            .replace(Regex("\\s+"), " ")
            .trim()
            .take(220)
        subtitleText = clean
        awaitingUserReply = isQuestion
        onCapsuleStateChanged?.invoke()
    }

    fun dismissAwaitingReply() {
        awaitingUserReply = false
        subtitleText = ""
    }

    /** Displays an AI question or final reply clearly inside the floating capsule (with fade animation). */
    fun showAiReplyOnCapsule(context: Context, replyText: String, finishActiveSession: Boolean = false) {
        val clean = replyText
            .replace(Regex("(?m)^\\s*#{1,6}\\s+"), "")
            .replace(Regex("[*`]+"), "")
            .replace(Regex("\\n+"), " ")
            .replace(Regex("\\s+"), " ")
            .trim()
        if (clean.isEmpty()) return
        val isQuestion = clean.contains('？') || clean.contains('?') ||
            Regex("(告诉我|选哪|哪一个|想吃什么|想要什么|还是|请问|需要我)").containsMatchIn(clean)
        awaitingUserReply = isQuestion
        subtitleText = clean.take(220)
        if (finishActiveSession && isSessionActive) {
            pendingConfirm?.deferred?.complete(false)
            pendingConfirm = null
            pausedFlag = false
            isPaused = false
            autoCommsAllowed = false
            isSessionActive = false
            phase = ControlPhase.Done
            statusText = if (isQuestion) "等待你回答" else "已完成"
            restoreKeepAliveAfterSession(context)
        } else if (!isSessionActive) {
            phase = ControlPhase.Done
            statusText = if (isQuestion) "AI 想问你" else "M-Weft 回复"
        }
        if (PermissionsCenter.hasOverlayPermission(context)) {
            FloatingCapsuleService.show(context, expanded = true)
        }
        onCapsuleStateChanged?.invoke()
    }

    fun updateVoiceOverlayState(listening: Boolean, partialText: String = "") {
        voiceListening = listening
        voicePartialText = partialText.trim().take(80)
        onCapsuleStateChanged?.invoke()
    }

    fun syncTurnQueueState(count: Int, headPreview: String, paused: Boolean) {
        capsuleQueuedCount = count
        capsuleQueueHeadPreview = headPreview.trim().take(48)
        capsuleQueuePaused = paused
        onCapsuleStateChanged?.invoke()
    }

    fun setPendingVoiceConfirm(confirm: PendingVoiceConfirm?) {
        pendingVoiceConfirm = confirm
        onCapsuleStateChanged?.invoke()
    }

    fun requestSteerInterrupt() {
        steerInterruptRequested.set(true)
        onSteerInterrupt?.invoke()
    }

    fun consumeSteerInterrupt(): Boolean = steerInterruptRequested.getAndSet(false)

    fun enqueueLiveSteer(instruction: String) {
        submitLiveSteer(instruction)
    }

    /**
     * Conflict-aware mid-task steer entry:
     * - Never bypasses sensitive confirmation or human-paused state
     * - Finishes atomic gestures safely, or interrupts stale LLM thinking streams immediately
     */
    fun submitLiveSteer(instruction: String): SteerConflictOutcome {
        val clean = instruction.trim()
        if (clean.isEmpty()) return SteerConflictOutcome.InterruptAndInjectNow
        val outcome = AndroidTurnCoordinator.resolveSteerConflict(
            phase = phase,
            hasPendingConfirm = pendingConfirm != null,
            isPaused = isPaused,
        )
        when (outcome) {
            SteerConflictOutcome.HoldForSensitiveConfirm -> {
                stagedSteersAfterGate.add(clean)
                updateSubtitle("请先确认当前敏感操作，确认后自动应用：$clean")
                RuntimeLog.i("Control", "敏感确认中，暂存插话：$clean")
            }
            SteerConflictOutcome.HoldWhilePaused -> {
                stagedSteersAfterGate.add(clean)
                updateSubtitle("已暂存插话，点「继续」后立即执行：$clean")
                RuntimeLog.i("Control", "人工接管暂停中，暂存插话：$clean")
            }
            SteerConflictOutcome.InjectAfterCurrentAtomicStep -> {
                liveSteerQueue.add(clean)
                updateSubtitle("当前步骤完成后立即调整：$clean")
                RuntimeLog.i("Control", "原子手势执行中，排入下一步插话：$clean")
            }
            SteerConflictOutcome.InterruptAndInjectNow -> {
                liveSteerQueue.add(clean)
                requestSteerInterrupt()
                updateSubtitle("已立即插话：$clean")
                RuntimeLog.i("Control", "收到实时插话并打断等待：$clean")
            }
        }
        return outcome
    }

    private fun releaseStagedSteersIfReady() {
        if (pendingConfirm != null || pausedFlag || killed.get()) return
        var moved = false
        while (true) {
            val next = stagedSteersAfterGate.poll() ?: break
            liveSteerQueue.add(next)
            moved = true
        }
        if (moved) {
            requestSteerInterrupt()
        }
    }

    fun drainLiveSteers(): List<String> {
        val items = mutableListOf<String>()
        while (true) {
            val next = liveSteerQueue.poll() ?: break
            items += next
        }
        return items
    }

    fun consumeLastScreenshotJpeg(): ByteArray? {
        val bytes = lastScreenshotJpeg
        lastScreenshotJpeg = null
        return bytes
    }

    fun isKilled(): Boolean = killed.get()

    fun detectBestTier(rootAvailable: Boolean): ControlTier = when {
        rootAvailable -> ControlTier.RootShell
        WeftAccessibilityService.isConnected -> ControlTier.Accessibility
        else -> ControlTier.Unavailable
    }

    /**
     * ColorOS / OEM aggressive kill defense: uses Root `su` to ensure M-Weft's
     * AccessibilityService is listed in secure settings and enabled.
     */
    suspend fun ensureAccessibilityViaRoot(context: Context): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        val pkg = context.packageName
        val component = "$pkg/${WeftAccessibilityService::class.java.name}"
        val cmd = """
            appops set "$pkg" ACCESS_RESTRICTED_SETTINGS allow 2>/dev/null || true
            cmd appops set --uid "$pkg" ACCESS_RESTRICTED_SETTINGS allow 2>/dev/null || true
            CUR=$(settings get secure enabled_accessibility_services 2>/dev/null)
            case "${'$'}CUR" in
              *"$component"*) NEXT="${'$'}CUR" ;;
              ""|"null") NEXT="$component" ;;
              *) NEXT="${'$'}CUR:$component" ;;
            esac
            settings put secure enabled_accessibility_services "${'$'}NEXT"
            settings put secure accessibility_enabled 1
            echo "OK"
        """.trimIndent()
        val (ok, output) = runRootShell(cmd, timeoutSec = 6)
        if (ok && output.contains("OK")) {
            RuntimeLog.i("Control", "已通过 Root 自动拉起并保活无障碍服务")
            true to "已通过 Root 激活无障碍服务"
        } else {
            RuntimeLog.w("Control", "Root 拉起无障碍失败: $output")
            false to output.ifBlank { "Root 命令未返回成功" }
        }
    }

    fun startSession(context: Context, goalSummary: String, rootAvailable: Boolean, allowAutoComms: Boolean? = null) {
        killed.set(false)
        pausedFlag = false
        isPaused = false
        isSessionActive = true
        stepIndex = 0
        phase = ControlPhase.Thinking
        activeTier = detectBestTier(rootAvailable)
        statusText = goalSummary.take(28).ifBlank { "准备接管任务" }
        subtitleText = ""
        pendingConfirm = null
        liveSteerQueue.clear()
        stagedSteersAfterGate.clear()
        steerInterruptRequested.set(false)
        val prefs = AppPreferences(context)
        if (allowAutoComms != null) {
            autoCommsAllowed = allowAutoComms && prefs.autoCommsDelegateEnabled()
        } else if (prefs.autoCommsDelegateEnabled() && SensitiveActionGuard.isAutoChatAuthorized(goalSummary)) {
            autoCommsAllowed = true
        }
        if (PermissionsCenter.hasOverlayPermission(context)) {
            FloatingCapsuleService.show(context, expanded = true)
        }
        acquireOrRenewWakeLock(context)
        if (!WeftKeepAliveService.isVoiceActive) {
            WeftKeepAliveService.start(context, "M-Weft 正在执行长程控机/监控任务 · 随时可点急停")
        }
        onCapsuleStateChanged?.invoke()
        RuntimeLog.i("Control", "启动控机任务 [${activeTier.label}] autoComms=$autoCommsAllowed: $statusText")
    }

    fun updateStep(phase: ControlPhase, text: String, incrementStep: Boolean = false) {
        if (killed.get()) return
        if (incrementStep) stepIndex += 1
        this.phase = phase
        this.statusText = text.take(40)
        onCapsuleStateChanged?.invoke()
    }

    fun finishSession(context: Context, summary: String = "已完成", failed: Boolean = false) {
        if (killed.get()) return
        pendingConfirm?.deferred?.complete(false)
        pendingConfirm = null
        pausedFlag = false
        isPaused = false
        autoCommsAllowed = false
        phase = if (failed) ControlPhase.Error else ControlPhase.Done
        statusText = summary.take(36)
        isSessionActive = false
        restoreKeepAliveAfterSession(context)
        onCapsuleStateChanged?.invoke()
        RuntimeLog.i("Control", "控机任务结束: $summary")
    }

    /** One-tap Kill Switch (一键急停) from the floating capsule or in-app button. */
    fun triggerKillSwitch(context: Context) {
        killed.set(true)
        pausedFlag = false
        isPaused = false
        autoCommsAllowed = false
        liveSteerQueue.clear()
        stagedSteersAfterGate.clear()
        steerInterruptRequested.set(false)
        pendingVoiceConfirm = null
        pendingConfirm?.deferred?.complete(false)
        pendingConfirm = null
        phase = ControlPhase.Stopped
        statusText = "已一键急停"
        subtitleText = "任务已中断"
        isSessionActive = false
        restoreKeepAliveAfterSession(context)
        onCapsuleStateChanged?.invoke()
        onStopActiveTask?.invoke()
        RuntimeLog.w("Control", "用户触发一键急停 (Kill Switch)")
    }

    /** Toggle Pause / Human Takeover (暂停 / 人工接管). */
    fun togglePauseTakeover() {
        if (!isSessionActive || killed.get()) return
        pausedFlag = !pausedFlag
        isPaused = pausedFlag
        phase = if (pausedFlag) ControlPhase.Paused else ControlPhase.Thinking
        statusText = if (pausedFlag) "已暂停 · 请手动操作，点继续交回 AI" else "已恢复 · 继续执行"
        if (!pausedFlag) releaseStagedSteersIfReady()
        onCapsuleStateChanged?.invoke()
        RuntimeLog.i("Control", if (pausedFlag) "用户切换为人工接管(暂停)" else "用户恢复 AI 自动执行")
    }

    fun resolveConfirmation(allow: Boolean, allowCommsForSession: Boolean = false) {
        val req = pendingConfirm ?: return
        pendingConfirm = null
        if (allow && allowCommsForSession && req.category == "对外发送") {
            autoCommsAllowed = true
        }
        phase = if (allow) ControlPhase.Acting else ControlPhase.Stopped
        statusText = if (allow) {
            if (allowCommsForSession) "本轮代聊已托管" else "已确认，继续执行"
        } else "已拒绝敏感操作"
        onCapsuleStateChanged?.invoke()
        if (allow) releaseStagedSteersIfReady() else stagedSteersAfterGate.clear()
        req.deferred.complete(allow)
        RuntimeLog.i("Control", "敏感操作确认结果: allow=$allow autoComms=$allowCommsForSession (${req.category})")
    }

    /** Wait if user paused for human takeover; throws CancellationException if Kill Switch fired. */
    suspend fun awaitReadyOrThrow() {
        while (pausedFlag && !killed.get()) {
            delay(150)
        }
        if (killed.get()) throw ControlKilledException()
    }

    /**
     * Checks SensitiveActionGuard; if confirmation is required and enabled in preferences,
     * pops the confirmation card on the floating capsule and suspends until user taps Allow/Deny.
     */
    suspend fun checkSensitiveAndConfirm(
        context: Context,
        action: String,
        targetLabel: String,
        extraText: String = "",
    ): Boolean {
        val prefs = AppPreferences(context)
        if (!prefs.sensitiveActionConfirmEnabled()) return true
        val fg = WeftAccessibilityService.currentPackageName
        val eval = SensitiveActionGuard.evaluate(
            action = action,
            targetLabel = targetLabel,
            foregroundPackage = fg,
            extraText = extraText,
            allowCommsSend = autoCommsAllowed && prefs.autoCommsDelegateEnabled(),
        )
        if (!eval.requiresConfirmation) return true

        val deferred = CompletableDeferred<Boolean>()
        pendingConfirm = SensitiveConfirmRequest(
            id = "confirm-${System.currentTimeMillis()}",
            category = eval.category,
            reason = eval.reason,
            actionSummary = targetLabel.ifBlank { action },
            deferred = deferred,
        )
        phase = ControlPhase.Confirming
        statusText = "需确认 · ${eval.category}"
        if (PermissionsCenter.hasOverlayPermission(context)) {
            FloatingCapsuleService.show(context)
        }
        onCapsuleStateChanged?.invoke()
        val allowed = deferred.await()
        if (killed.get()) throw ControlKilledException()
        return allowed
    }

    // ---- Executable Primitive Actions (3-Tier Auto-Fallback) ----

    suspend fun observeScreen(
        context: Context,
        includeScreenshot: Boolean = false,
        returnBase64: Boolean = false,
    ): JSONObject = withContext(Dispatchers.IO) {
        awaitReadyOrThrow()
        updateStep(ControlPhase.Observing, "读取当前界面")

        val prefs = AppPreferences(context)
        val nowMs = System.currentTimeMillis()
        if (!WeftAccessibilityService.isConnected &&
            prefs.rootAccessibilityKeepAliveEnabled() &&
            (nowMs - lastEnsureA11yAt) > 45_000L
        ) {
            lastEnsureA11yAt = nowMs
            val (hasRoot, _) = PermissionsCenter.probeRoot()
            if (hasRoot) {
                ensureAccessibilityViaRoot(context)
                delay(280)
            }
        }

        val svc = WeftAccessibilityService.instance
        var tree = svc?.dumpUiTree(130) ?: JSONObject()
            .put("packageName", WeftAccessibilityService.currentPackageName)
            .put("accessibilityConnected", false)
            .put("nodes", JSONArray())

        var nodes = tree.optJSONArray("nodes") ?: JSONArray()
        // Tier 2 Root fallback: if AccessibilityService is disconnected or blocked by ColorOS/Android 17,
        // dump the real foreground UI hierarchy directly via Root `uiautomator dump` so observeScreen NEVER returns 0 nodes!
        if (nodes.length() == 0) {
            val dm = context.resources.displayMetrics
            val rootTree = dumpUiTreeViaRoot(dm.widthPixels.coerceAtLeast(720), dm.heightPixels.coerceAtLeast(1280))
            if (rootTree != null && (rootTree.optJSONArray("nodes")?.length() ?: 0) > 0) {
                tree = rootTree
                nodes = tree.optJSONArray("nodes") ?: JSONArray()
            }
        }
        lastRefMap.clear()
        for (i in 0 until nodes.length()) {
            val item = nodes.optJSONObject(i) ?: continue
            val ref = item.optInt("ref", 0)
            if (ref > 0) {
                val lbl = item.optString("text").ifBlank { item.optString("desc") }.ifBlank { item.optString("id") }
                lastRefMap[ref] = Triple(item.optInt("cx"), item.optInt("cy"), lbl)
            }
        }

        // Auto-capture annotated Set-of-Mark screenshot when explicitly requested OR when UI tree is sparse (e.g. Soul custom canvas)
        val shouldCaptureShot = includeScreenshot || nodes.length() < 8
        lastScreenshotJpeg = null
        if (shouldCaptureShot) {
            FloatingCapsuleService.setTemporarilyHidden(true)
            delay(75)
            val jpegBytes = try {
                captureScreenshotBytes(
                    context = context,
                    annotateNodes = nodes,
                    screenW = tree.optInt("screenWidth", 0),
                    screenH = tree.optInt("screenHeight", 0),
                )
            } finally {
                FloatingCapsuleService.setTemporarilyHidden(false)
            }
            if (jpegBytes != null && jpegBytes.isNotEmpty()) {
                lastScreenshotJpeg = jpegBytes
                tree.put("screenshotCaptured", true)
                tree.put("screenshotAnnotated", true)
                tree.put("screenshotBytes", jpegBytes.size)
                if (returnBase64) {
                    tree.put("screenshotBase64", Base64.encodeToString(jpegBytes, Base64.NO_WRAP))
                }
            }
        }
        lastObservedPackage = tree.optString("packageName").ifBlank { lastObservedPackage }
        tree.put("tier", activeTier.label)
        tree.put("accessibilityConnected", WeftAccessibilityService.isConnected)
        tree
    }

    /** Interruptible sleep for long-horizon / overnight tasks; wakes immediately on Kill Switch or live voice steer. */
    suspend fun interruptibleWait(context: Context, durationMs: Long): Boolean = withContext(Dispatchers.IO) {
        awaitReadyOrThrow()
        acquireOrRenewWakeLock(context)
        val clamped = durationMs.coerceIn(200L, 300_000L)
        if (clamped >= 10_000L) {
            updateStep(ControlPhase.Observing, "监控等待中（${clamped / 1000}s）")
        }
        val deadline = System.currentTimeMillis() + clamped
        var lastRenew = System.currentTimeMillis()
        while (System.currentTimeMillis() < deadline) {
            awaitReadyOrThrow()
            if (liveSteerQueue.isNotEmpty()) return@withContext true
            val now = System.currentTimeMillis()
            if (now - lastRenew > 120_000L) {
                acquireOrRenewWakeLock(context)
                lastRenew = now
            }
            val remain = deadline - now
            delay(minOf(250L, remain.coerceAtLeast(50L)))
        }
        awaitReadyOrThrow()
        false
    }

    /**
     * Event-driven wait up to 5 minutes (300s) for overnight monitoring & chat:
     * wakes immediately on screen text/package change, new system notification, or user live voice steer.
     */
    suspend fun waitForChange(
        context: Context,
        timeoutMs: Long = 10_000L,
        pollIntervalMs: Long = 900L,
        includeScreenshot: Boolean = false,
        returnBase64: Boolean = false,
    ): JSONObject = withContext(Dispatchers.IO) {
        awaitReadyOrThrow()
        acquireOrRenewWakeLock(context)
        val clampedTimeout = timeoutMs.coerceIn(1_000L, 300_000L)
        val statusLabel = if (clampedTimeout >= 30_000L) "持续监控中（最多 ${clampedTimeout / 1000}s）" else "等待新消息或页面变化"
        updateStep(ControlPhase.Observing, statusLabel)

        fun signatureOf(tree: JSONObject): String {
            val sb = StringBuilder(tree.optString("packageName")).append('|')
            val arr = tree.optJSONArray("nodes") ?: return sb.toString()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val t = o.optString("text")
                if (t.isNotEmpty()) sb.append(t).append(';')
            }
            return sb.toString()
        }

        NotificationVault.init(context)
        val initialNotifId = NotificationVault.items.firstOrNull()?.id.orEmpty()
        val initialTree = WeftAccessibilityService.instance?.dumpUiTree(100) ?: JSONObject()
        val initialSig = signatureOf(initialTree)
        val deadline = System.currentTimeMillis() + clampedTimeout
        val effectivePoll = if (clampedTimeout >= 60_000L) 1_200L else pollIntervalMs.coerceIn(300L, 2_000L)
        var changed = false
        var wakeReason = "timeout"
        var capturedNotif: CapturedNotification? = null
        var lastRenew = System.currentTimeMillis()

        while (System.currentTimeMillis() < deadline) {
            delay(effectivePoll)
            awaitReadyOrThrow()
            if (liveSteerQueue.isNotEmpty()) {
                changed = true
                wakeReason = "user_steer"
                break
            }
            val latestNotif = NotificationVault.items.firstOrNull()
            if (latestNotif != null && latestNotif.id != initialNotifId) {
                changed = true
                wakeReason = "notification"
                capturedNotif = latestNotif
                break
            }
            val curTree = WeftAccessibilityService.instance?.dumpUiTree(100)
            if (curTree != null && signatureOf(curTree) != initialSig) {
                changed = true
                wakeReason = "screen_change"
                break
            }
            val now = System.currentTimeMillis()
            if (now - lastRenew > 120_000L) {
                acquireOrRenewWakeLock(context)
                lastRenew = now
            }
        }
        val latest = observeScreen(context, includeScreenshot = includeScreenshot, returnBase64 = returnBase64)
        latest.put("changed", changed)
        latest.put("wakeReason", wakeReason)
        if (capturedNotif != null) {
            latest.put("newNotification", capturedNotif.toJson())
        }
        latest
    }

    private suspend inline fun <T> withTouchPassthrough(needed: Boolean = true, block: () -> T): T {
        if (!needed) return block()
        FloatingCapsuleService.setTouchPassthrough(true)
        delay(22)
        return try {
            block()
        } finally {
            delay(28)
            FloatingCapsuleService.setTouchPassthrough(false)
        }
    }

    suspend fun tap(context: Context, x: Int, y: Int, label: String = "", ref: Int = 0): Pair<Boolean, String> {
        awaitReadyOrThrow()
        val resolved = if (ref > 0) lastRefMap[ref] else null
        val targetX = resolved?.first ?: x
        val targetY = resolved?.second ?: y
        if (targetX < 0 || targetY < 0) {
            return false to (if (ref > 0) "未找到编号 #$ref 对应元素，请先重新 observe_screen" else "点击坐标无效")
        }
        val svc = WeftAccessibilityService.instance
        val screenDesc = svc?.describeTargetAt(targetX, targetY).orEmpty()
        val effectiveLabel = label.ifBlank { resolved?.third.orEmpty() }.ifBlank { screenDesc }.ifBlank { "($targetX, $targetY)" }

        if (!checkSensitiveAndConfirm(context, "tap", effectiveLabel, screenDesc)) {
            return false to "用户拒绝了敏感点击操作（$effectiveLabel）"
        }

        updateStep(ControlPhase.Acting, "点击「${effectiveLabel.take(14)}」", incrementStep = true)
        lastTappedCoords = targetX to targetY
        val nearTopCapsule = targetY < 320
        return withTouchPassthrough(needed = nearTopCapsule) {
            if (svc != null && svc.performTap(targetX.toFloat(), targetY.toFloat())) {
                true to "已点击 $effectiveLabel ($targetX, $targetY)"
            } else {
                val (ok, out) = runRootShell("input tap $targetX $targetY")
                if (ok) true to "已通过 Root 点击 $effectiveLabel ($targetX, $targetY)"
                else false to "点击失败：无障碍未连接且 Root 不可用 ($out)"
            }
        }
    }

    suspend fun longPress(context: Context, x: Int, y: Int, label: String = "", ref: Int = 0): Pair<Boolean, String> {
        awaitReadyOrThrow()
        val resolved = if (ref > 0) lastRefMap[ref] else null
        val targetX = resolved?.first ?: x
        val targetY = resolved?.second ?: y
        if (targetX < 0 || targetY < 0) {
            return false to "长按坐标无效"
        }
        val svc = WeftAccessibilityService.instance
        val screenDesc = svc?.describeTargetAt(targetX, targetY).orEmpty()
        val effectiveLabel = label.ifBlank { resolved?.third.orEmpty() }.ifBlank { screenDesc }.ifBlank { "($targetX, $targetY)" }
        if (!checkSensitiveAndConfirm(context, "long_press", effectiveLabel, screenDesc)) {
            return false to "用户拒绝了敏感长按操作（$effectiveLabel）"
        }
        updateStep(ControlPhase.Acting, "长按「${effectiveLabel.take(14)}」", incrementStep = true)
        val nearTopCapsule = targetY < 320
        return withTouchPassthrough(needed = nearTopCapsule) {
            if (svc != null && svc.performTap(targetX.toFloat(), targetY.toFloat(), durationMs = 650L)) {
                true to "已长按 $effectiveLabel ($targetX, $targetY)"
            } else {
                val (ok, _) = runRootShell("input swipe $targetX $targetY $targetX $targetY 650")
                if (ok) true to "已通过 Root 长按 $effectiveLabel" else false to "长按失败"
            }
        }
    }

    suspend fun swipe(context: Context, x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Int = 320): Pair<Boolean, String> {
        awaitReadyOrThrow()
        updateStep(ControlPhase.Acting, "滑动屏幕", incrementStep = true)
        val svc = WeftAccessibilityService.instance
        val nearTopCapsule = y1 < 320 || y2 < 320
        return withTouchPassthrough(needed = nearTopCapsule) {
            if (svc != null && svc.performSwipe(x1.toFloat(), y1.toFloat(), x2.toFloat(), y2.toFloat(), durationMs.toLong())) {
                true to "已滑动 ($x1,$y1)->($x2,$y2)"
            } else {
                val (ok, _) = runRootShell("input swipe $x1 $y1 $x2 $y2 ${durationMs.coerceIn(80, 2000)}")
                if (ok) true to "已通过 Root 滑动屏幕" else false to "滑动失败"
            }
        }
    }

    private suspend fun typeTextViaRootIme(
        context: Context,
        text: String,
        retryTapX: Int = -1,
        retryTapY: Int = -1,
    ): Pair<Boolean, String> {
        val imeId = ComponentName(context, WeftInputMethodService::class.java).flattenToShortString()
        val (prevOk, prevRaw) = runRootShell("settings get secure default_input_method", timeoutSec = 4)
        val prevIme = if (prevOk) prevRaw.trim() else ""
        val shouldRestore = prevIme.isNotBlank() &&
            prevIme != "null" &&
            !prevIme.contains("WeftInputMethodService")

        val latch = WeftInputMethodService.prepareWaitLatch()
        val (switchOk, switchOut) = runRootShell(
            "ime enable \"$imeId\" >/dev/null 2>&1 || true; ime set \"$imeId\"",
            timeoutSec = 5,
        )
        if (!switchOk) {
            RuntimeLog.w("Control", "切换内置 Root 输入法失败: $switchOut")
            return false to "切换内置输入法失败：$switchOut"
        }

        try {
            var connected = withContext(Dispatchers.IO) {
                WeftInputMethodService.awaitConnection(latch, 550L)
            }
            if (!connected && retryTapX > 0 && retryTapY > 0) {
                // On some OEM ROMs (including ColorOS), switching IME rebinds InputConnection on the next tap.
                val latch2 = WeftInputMethodService.prepareWaitLatch()
                withTouchPassthrough {
                    runRootShell("input tap $retryTapX $retryTapY", timeoutSec = 3)
                }
                connected = withContext(Dispatchers.IO) {
                    WeftInputMethodService.awaitConnection(latch2, 900L)
                }
            }
            if (!connected) {
                RuntimeLog.w("Control", "内置 Root 输入法未拿到焦点 InputConnection（请确保输入框已聚焦）")
                return false to "输入框未获得输入法焦点"
            }
            val committed = withContext(Dispatchers.IO) {
                WeftInputMethodService.commitTextSync(text, 1500L)
            }
            if (committed) {
                delay(140) // Let target app TextWatcher update Send button before restoring user's IME
                RuntimeLog.i("Control", "已通过内置 Root 输入法写入文本「${text.take(24)}」")
                return true to "已通过内置输入法输入「${text.take(30)}」"
            }
            RuntimeLog.w("Control", "WeftIME commitText 返回 false")
            return false to "目标输入框拒绝了输入法提交"
        } finally {
            if (shouldRestore) {
                runRootShell("ime set \"$prevIme\" >/dev/null 2>&1 || true", timeoutSec = 4)
            }
        }
    }

    suspend fun typeText(
        context: Context,
        text: String,
        submit: Boolean = false,
        targetRef: Int = 0,
    ): Pair<Boolean, String> {
        awaitReadyOrThrow()
        if (submit && !checkSensitiveAndConfirm(context, "type_submit", "输入并发送：$text", text)) {
            return false to "用户拒绝了输入并发送操作"
        }
        updateStep(ControlPhase.Acting, "输入「${text.take(14)}」", incrementStep = true)
        val svc = WeftAccessibilityService.instance
        var typed = svc?.setFocusedEditableText(text) == true
        var detail = "已输入文本「${text.take(30)}」"

        if (!typed) {
            val resolved = if (targetRef > 0) lastRefMap[targetRef] else null
            val retryX = resolved?.first ?: lastTappedCoords?.first ?: -1
            val retryY = resolved?.second ?: lastTappedCoords?.second ?: -1

            // Tier 2: Root-switched zero-UI WeftInputMethodService (100% native UTF-8 / Chinese / WeChat MMEditText!)
            val (imeOk, imeMsg) = typeTextViaRootIme(context, text, retryTapX = retryX, retryTapY = retryY)
            if (imeOk) {
                typed = true
                detail = imeMsg
            } else {
                // Tier 3: Pure ASCII fallback via Root `input text` (works even in non-IME canvas boxes)
                val isPureAscii = text.all { it.code in 32..126 }
                if (isPureAscii && text.length <= 120) {
                    val escaped = text.replace("\\", "\\\\").replace("\"", "\\\"").replace("'", "\\'")
                        .replace(" ", "%s").replace("&", "\\&").replace("(", "\\(").replace(")", "\\)")
                        .replace("<", "\\<").replace(">", "\\>").replace("|", "\\|").replace(";", "\\;")
                        .replace("$", "\\$").replace("`", "\\`")
                    val (okAscii, _) = runRootShell("input text \"$escaped\"")
                    if (okAscii) {
                        typed = true
                        detail = "已通过 Root 键盘输入「${text.take(30)}」"
                    } else {
                        detail = imeMsg
                    }
                } else {
                    detail = imeMsg
                }
            }
        }
        if (typed && submit) {
            delay(150)
            runRootShell("input keyevent 66")
        }
        return if (typed) true to detail else false to "文字未能写入输入框（$detail），请先点击输入框获取焦点"
    }

    suspend fun pressKey(context: Context, key: String): Pair<Boolean, String> {
        awaitReadyOrThrow()
        updateStep(ControlPhase.Acting, "按键：$key", incrementStep = true)
        val svc = WeftAccessibilityService.instance
        if (svc != null && svc.performNavKey(key)) {
            return true to "已执行系统按键 $key"
        }
        val keyCode = when (key.lowercase()) {
            "back" -> 4
            "home" -> 3
            "recents", "overview" -> 187
            "enter" -> 66
            else -> return false to "不支持的按键：$key"
        }
        val (ok, _) = runRootShell("input keyevent $keyCode")
        return if (ok) true to "已通过 Root 执行按键 $key" else false to "按键执行失败"
    }

    suspend fun launchApp(context: Context, packageName: String): Pair<Boolean, String> {
        awaitReadyOrThrow()
        if (packageName == WeftAccessibilityService.currentPackageName || packageName == lastObservedPackage) {
            delay(100)
            return true to "应用 $packageName 已在前台"
        }
        updateStep(ControlPhase.Acting, "打开应用", incrementStep = true)
        val intent = context.packageManager.getLaunchIntentForPackage(packageName)
        if (intent != null) {
            val ok = runCatching {
                context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                true
            }.getOrDefault(false)
            if (ok) {
                delay(420)
                return true to "已启动应用 $packageName"
            }
        }
        val (ok, _) = runRootShell("monkey -p $packageName -c android.intent.category.LAUNCHER 1")
        if (ok) delay(420)
        return if (ok) true to "已通过 Root 启动 $packageName" else false to "无法启动应用 $packageName"
    }

    private suspend fun captureScreenshotBytes(
        context: Context,
        annotateNodes: JSONArray? = null,
        screenW: Int = 0,
        screenH: Int = 0,
    ): ByteArray? {
        // Tier 1: Root silent screencap (works on every Android screen with zero prompts)
        val rootPng = runCatching {
            val proc = ProcessBuilder("su", "-c", "screencap -p").start()
            val bytes = proc.inputStream.use { it.readBytes() }
            proc.waitFor(5, TimeUnit.SECONDS)
            if (proc.exitValue() == 0 && bytes.size > 1024) bytes else null
        }.getOrNull()
        if (rootPng != null) {
            return compressScreenshotToJpeg(rootPng, annotateNodes, screenW, screenH)
        }
        // Tier 2: Android 11+ AccessibilityService takeScreenshot
        val a11yJpeg = WeftAccessibilityService.instance?.captureScreenshotJpeg(1080) ?: return null
        if (annotateNodes != null && annotateNodes.length() > 0 && screenW > 0 && screenH > 0) {
            return compressScreenshotToJpeg(a11yJpeg, annotateNodes, screenW, screenH)
        }
        return a11yJpeg
    }

    private fun compressScreenshotToJpeg(
        rawBytes: ByteArray,
        annotateNodes: JSONArray? = null,
        screenW: Int = 0,
        screenH: Int = 0,
    ): ByteArray? = runCatching {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, bounds)
        var sample = 1
        val maxDim = maxOf(bounds.outWidth, bounds.outHeight).coerceAtLeast(1)
        while (maxDim / sample > 1080) sample *= 2
        val decoded = BitmapFactory.decodeByteArray(
            rawBytes,
            0,
            rawBytes.size,
            BitmapFactory.Options().apply {
                inSampleSize = sample
                inMutable = true
            },
        ) ?: return null
        val bmp = if (decoded.isMutable) decoded else decoded.copy(Bitmap.Config.ARGB_8888, true).also { decoded.recycle() }
        if (annotateNodes != null && annotateNodes.length() > 0 && screenW > 0 && screenH > 0) {
            WeftAccessibilityService.annotateBitmapWithNodes(bmp, annotateNodes, screenW, screenH)
        }
        ByteArrayOutputStream().use { bos ->
            bmp.compress(Bitmap.CompressFormat.JPEG, 74, bos)
            bmp.recycle()
            bos.toByteArray()
        }
    }.getOrNull()

    private suspend fun dumpUiTreeViaRoot(screenW: Int, screenH: Int): JSONObject? {
        val (ok, xml) = runRootShell(
            "uiautomator dump --compressed /data/local/tmp/mweft_ui.xml >/dev/null 2>&1 && cat /data/local/tmp/mweft_ui.xml",
            timeoutSec = 7,
        )
        if (!ok || !xml.contains("<node")) return null
        val tree = parseUiAutomatorXmlToTree(xml, screenW = screenW, screenH = screenH, maxNodes = 125)
        if (tree.optString("packageName").isBlank()) {
            val (okFocus, focusOut) = runRootShell("dumpsys window 2>/dev/null | grep -E 'mCurrentFocus|mFocusedApp' | head -n 2", timeoutSec = 3)
            if (okFocus) {
                val m = Regex("([a-zA-Z0-9_]+(?:\\.[a-zA-Z0-9_]+)+)/").find(focusOut)
                if (m != null) tree.put("packageName", m.groupValues[1])
            }
        }
        return tree
    }

    // Persistent interactive `su` session so tap/swipe/ime commands execute in ~25ms instead of ~250ms per su fork.
    private val rootShellLock = Any()
    private var rootProc: Process? = null
    private var rootStdin: BufferedWriter? = null
    private var rootStdout: BufferedReader? = null
    private val rootReaderPool = Executors.newSingleThreadExecutor { r ->
        Thread(r, "mweft-root-shell").apply { isDaemon = true }
    }

    private fun resetPersistentRootShell() {
        runCatching { rootStdin?.close() }
        runCatching { rootStdout?.close() }
        runCatching { rootProc?.destroyForcibly() }
        rootProc = null
        rootStdin = null
        rootStdout = null
    }

    private fun ensurePersistentRootShell(): Boolean {
        val p = rootProc
        if (p != null && p.isAlive && rootStdin != null && rootStdout != null) return true
        resetPersistentRootShell()
        return runCatching {
            val proc = ProcessBuilder("su").redirectErrorStream(true).start()
            rootProc = proc
            rootStdin = BufferedWriter(OutputStreamWriter(proc.outputStream, Charsets.UTF_8))
            rootStdout = BufferedReader(InputStreamReader(proc.inputStream, Charsets.UTF_8))
            true
        }.getOrDefault(false)
    }

    suspend fun runRootShell(command: String, timeoutSec: Long = 8): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        synchronized(rootShellLock) {
            if (ensurePersistentRootShell()) {
                val marker = "__MWEFT_RC_${UUID.randomUUID().toString().replace("-", "").take(12)}__"
                val future = rootReaderPool.submit<Pair<Boolean, String>> {
                    val writer = rootStdin ?: return@submit false to "Root 通道未就绪"
                    val reader = rootStdout ?: return@submit false to "Root 通道未就绪"
                    writer.write(command)
                    writer.newLine()
                    writer.write("echo ${marker}\$?")
                    writer.newLine()
                    writer.flush()
                    val sb = StringBuilder()
                    var exitCode = -1
                    while (true) {
                        val line = reader.readLine() ?: break
                        val idx = line.indexOf(marker)
                        if (idx >= 0) {
                            if (idx > 0) sb.append(line.substring(0, idx)).append('\n')
                            exitCode = line.substring(idx + marker.length).trim().toIntOrNull() ?: 1
                            break
                        }
                        sb.append(line).append('\n')
                    }
                    if (exitCode < 0) false to "Root 会话意外断开"
                    else (exitCode == 0) to sb.toString().trim()
                }
                val res = runCatching { future.get(timeoutSec, TimeUnit.SECONDS) }.getOrNull()
                if (res != null && res.second != "Root 会话意外断开") {
                    return@withContext res
                }
                future.cancel(true)
                resetPersistentRootShell()
            }
            // Fallback one-shot `su -c` if persistent shell failed or timed out
            runCatching {
                val proc = ProcessBuilder("su", "-c", command).redirectErrorStream(true).start()
                val finished = proc.waitFor(timeoutSec, TimeUnit.SECONDS)
                val output = proc.inputStream.bufferedReader().readText().trim()
                if (!finished) {
                    proc.destroyForcibly()
                    false to "命令超时"
                } else {
                    (proc.exitValue() == 0) to output
                }
            }.getOrElse { false to (it.message ?: "无法执行 Root 命令") }
        }
    }
}

class ControlKilledException : Exception("CONTROL_KILLED")

private val BOUNDS_REGEX = Regex("""\[(\d+),(\d+)\]\[(\d+),(\d+)\]""")
private val NODE_TAG_REGEX = Regex("""<node\s+([^>]+?)/?>""")
private val XML_ATTR_REGEX = Regex("""([a-zA-Z0-9_-]+)="([^"]*)"""")

private fun unescapeXmlAttr(raw: String): String {
    if (!raw.contains('&')) return raw
    return raw
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/**
 * Pure, crash-proof parser converting Android `uiautomator dump` XML into the exact same [ref]-numbered JSON UI tree
 * produced by WeftAccessibilityService (including chat bubble left/right detection, editable flags, and WeChat noise filtering).
 */
internal fun parseUiAutomatorXmlToTree(
    xml: String,
    screenW: Int = 1080,
    screenH: Int = 2400,
    maxNodes: Int = 130,
): JSONObject {
    val nodes = JSONArray()
    val seenKeys = HashSet<String>(128)
    var detectedPkg = ""
    var refCounter = 0

    for (tagMatch in NODE_TAG_REGEX.findAll(xml)) {
        if (nodes.length() >= maxNodes) break
        val attrStr = tagMatch.groupValues[1]
        val attrs = HashMap<String, String>(16)
        for (am in XML_ATTR_REGEX.findAll(attrStr)) {
            attrs[am.groupValues[1]] = unescapeXmlAttr(am.groupValues[2])
        }
        val pkg = attrs["package"].orEmpty().trim()
        if (detectedPkg.isEmpty() && pkg.isNotEmpty() && pkg != "com.android.systemui") {
            detectedPkg = pkg
        }
        val text = attrs["text"].orEmpty().trim()
        val desc = attrs["content-desc"].orEmpty().trim()
        val cls = attrs["class"].orEmpty().trim()
        val clsShort = cls.substringAfterLast('.')
        val resId = attrs["resource-id"].orEmpty().trim().substringAfterLast('/')
        val clickable = attrs["clickable"] == "true"
        val enabled = attrs["enabled"] != "false"
        val editable = cls.contains("EditText", ignoreCase = true) || cls.contains("AutoComplete", ignoreCase = true)
        val boundsRaw = attrs["bounds"].orEmpty()
        val match = BOUNDS_REGEX.matchEntire(boundsRaw)
        if (!enabled || match == null) continue

        val l = match.groupValues[1].toIntOrNull() ?: 0
        val t = match.groupValues[2].toIntOrNull() ?: 0
        val r = match.groupValues[3].toIntOrNull() ?: 0
        val b = match.groupValues[4].toIntOrNull() ?: 0
        val w = r - l
        val h = b - t
        if (w < 8 || h < 8 || r <= 0 || b <= 0 || l >= screenW || t >= screenH) continue

        val hasLabel = text.isNotEmpty() || desc.isNotEmpty()
        val isGenericContainer = clsShort.endsWith("Layout") || clsShort.endsWith("ViewGroup") ||
            clsShort.contains("RecyclerView") || clsShort.contains("ListView") ||
            clsShort.contains("ScrollView") || clsShort.contains("ViewPager")
        // Filter out unlabeled layout containers so WeChat's real contacts, Search icon, and tabs are never truncated.
        val keepUnlabeledIcon = !hasLabel && clickable && !isGenericContainer && w in 12..240 && h in 12..240
        if (!hasLabel && !editable && !keepUnlabeledIcon) continue

        val cx = (l + r) / 2
        val cy = (t + b) / 2
        val dedupKey = "${text.ifBlank { desc }}|${cx / 14}|${cy / 14}|$editable"
        if (!seenKeys.add(dedupKey)) continue

        refCounter += 1
        val item = JSONObject()
            .put("ref", refCounter)
            .put("text", text.take(80))
            .put("desc", desc.take(80))
            .put("class", clsShort)
            .put("id", resId.take(40))
            .put("clickable", clickable)
            .put("editable", editable)
            .put("cx", cx)
            .put("cy", cy)
            .put("bounds", JSONArray().put(l).put(t).put(r).put(b))
        // Classify chat bubble side (left = other person, right = user's own bubble)
        if (text.isNotEmpty() && w < (screenW * 0.78f) && cy in (screenH * 0.12).toInt()..(screenH * 0.86).toInt()) {
            if (l < screenW * 0.25f && r < screenW * 0.85f) item.put("side", "left")
            else if (r > screenW * 0.75f && l > screenW * 0.15f) item.put("side", "right")
        }
        nodes.put(item)
    }
    return JSONObject()
        .put("packageName", detectedPkg)
        .put("screenWidth", screenW)
        .put("screenHeight", screenH)
        .put("nodeCount", nodes.length())
        .put("source", "root_uiautomator")
        .put("nodes", nodes)
}
