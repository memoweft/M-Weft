package com.memoweft.weftmate.mobile.core

import java.util.UUID

enum class TurnIntent(val wireValue: String, val label: String) {
    Steer("steer", "插话"),
    Queue("queue", "排队"),
}

enum class QueuedTurnSource {
    ChatComposer,
    FloatingCapsuleVoice,
    FloatingCapsuleText,
}

data class QueuedTurn(
    val id: String = "qt-${UUID.randomUUID()}",
    val text: String,
    val source: QueuedTurnSource,
    val createdAtMs: Long = System.currentTimeMillis(),
)

data class PendingVoiceConfirm(
    val id: String = "vc-${UUID.randomUUID()}",
    val text: String,
    val defaultIntent: TurnIntent,
    val createdAtMs: Long = System.currentTimeMillis(),
    val expiresAtMs: Long = createdAtMs + AndroidTurnCoordinator.VOICE_CONFIRM_WINDOW_MS,
)

enum class SteerConflictOutcome {
    /** Safe to interrupt current thinking/observing/streaming wait and inject immediately. */
    InterruptAndInjectNow,
    /** Mid-gesture atomic action in progress: finish current tap/swipe/type, then inject before next step. */
    InjectAfterCurrentAtomicStep,
    /** Sensitive confirmation dialog is active: NEVER bypass; hold steer until user confirms or rejects. */
    HoldForSensitiveConfirm,
    /** User explicitly paused/took over control: NEVER auto-resume; hold steer until user taps resume. */
    HoldWhilePaused,
}

sealed interface EnqueueTurnResult {
    data class Accepted(val item: QueuedTurn, val queueSize: Int) : EnqueueTurnResult
    data object Duplicate : EnqueueTurnResult
    data class QueueFull(val maxSize: Int) : EnqueueTurnResult
    data object Empty : EnqueueTurnResult
}

/**
 * Unified turn scheduling coordinator for Android M-Weft:
 * - Supports both immediate Steer (插话) and ordered FIFO Queue (排队, max 5)
 * - Shared across Chat Composer and Floating Capsule (Voice + Quick Text)
 * - Handles step-conflict resolution, 3s dedupe, Kill Switch / error queue pause, and 2.5s voice confirm window
 */
class AndroidTurnCoordinator(
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()
    private val items = ArrayDeque<QueuedTurn>()
    private var paused = false
    private var pauseReason = ""
    private var lastText = ""
    private var lastSource: QueuedTurnSource? = null
    private var lastAtMs = 0L

    var onChanged: (() -> Unit)? = null

    fun snapshot(): List<QueuedTurn> = synchronized(lock) { items.toList() }

    fun size(): Int = synchronized(lock) { items.size }

    fun isPaused(): Boolean = synchronized(lock) { paused }

    fun pauseReason(): String = synchronized(lock) { pauseReason }

    fun enqueue(rawText: String, source: QueuedTurnSource): EnqueueTurnResult {
        val clean = rawText.trim()
        if (clean.isEmpty()) return EnqueueTurnResult.Empty
        val now = clockMs()
        val result = synchronized(lock) {
            if (clean == lastText && source == lastSource && now - lastAtMs < DEDUPE_WINDOW_MS) {
                return@synchronized EnqueueTurnResult.Duplicate
            }
            if (items.any { it.text == clean && now - it.createdAtMs < DEDUPE_WINDOW_MS }) {
                return@synchronized EnqueueTurnResult.Duplicate
            }
            if (items.size >= MAX_QUEUE_SIZE) {
                return@synchronized EnqueueTurnResult.QueueFull(MAX_QUEUE_SIZE)
            }
            lastText = clean
            lastSource = source
            lastAtMs = now
            val item = QueuedTurn(text = clean, source = source, createdAtMs = now)
            items.addLast(item)
            EnqueueTurnResult.Accepted(item, items.size)
        }
        if (result is EnqueueTurnResult.Accepted) onChanged?.invoke()
        return result
    }

    fun recordRecentDispatch(rawText: String, source: QueuedTurnSource): Boolean {
        val clean = rawText.trim()
        if (clean.isEmpty()) return false
        val now = clockMs()
        return synchronized(lock) {
            if (clean == lastText && source == lastSource && now - lastAtMs < DEDUPE_WINDOW_MS) {
                false
            } else {
                lastText = clean
                lastSource = source
                lastAtMs = now
                true
            }
        }
    }

    fun popNextIfReady(): QueuedTurn? {
        val next = synchronized(lock) {
            if (paused || items.isEmpty()) null else items.removeFirst()
        }
        if (next != null) onChanged?.invoke()
        return next
    }

    fun promoteToSteer(id: String): QueuedTurn? {
        val promoted = synchronized(lock) {
            val idx = items.indexOfFirst { it.id == id }
            if (idx < 0) null
            else {
                val target = items.elementAt(idx)
                items.remove(target)
                target
            }
        }
        if (promoted != null) onChanged?.invoke()
        return promoted
    }

    fun promoteFirstToSteer(): QueuedTurn? {
        val promoted = synchronized(lock) {
            if (items.isEmpty()) null else items.removeFirst()
        }
        if (promoted != null) onChanged?.invoke()
        return promoted
    }

    fun cancel(id: String): QueuedTurn? {
        val removed = synchronized(lock) {
            val target = items.firstOrNull { it.id == id } ?: return@synchronized null
            items.remove(target)
            if (items.isEmpty()) {
                paused = false
                pauseReason = ""
            }
            target
        }
        if (removed != null) onChanged?.invoke()
        return removed
    }

    fun clearAll(): Int {
        val count = synchronized(lock) {
            val n = items.size
            items.clear()
            paused = false
            pauseReason = ""
            n
        }
        if (count > 0) onChanged?.invoke()
        return count
    }

    fun pauseQueue(reason: String) {
        val changed = synchronized(lock) {
            if (items.isEmpty()) {
                paused = false
                pauseReason = ""
                false
            } else {
                paused = true
                pauseReason = reason
                true
            }
        }
        if (changed) onChanged?.invoke()
    }

    fun resumeQueue(): Boolean {
        val changed = synchronized(lock) {
            val wasPaused = paused
            paused = false
            pauseReason = ""
            wasPaused
        }
        if (changed) onChanged?.invoke()
        return changed
    }

    companion object {
        const val MAX_QUEUE_SIZE = 5
        const val DEDUPE_WINDOW_MS = 3_000L
        const val VOICE_CONFIRM_WINDOW_MS = 2_500L

        private val STEER_CUE_REGEX = Regex(
            "(?:不对|不是这个|不是那个|别点|别发|不要|别|改一下|改成|换成|换个|换一家|换一个|停一下|等等|先别|其实|错了|算了|不用了|少糖|三分糖|五分糖|半糖|无糖|去冰|少冰|加冰|热饮|点这个|点上面|点下面|往左|往右|往上|往下|返回|直接|帮我选)",
            RegexOption.IGNORE_CASE,
        )
        private val QUEUE_CUE_REGEX = Regex(
            "(?:顺便|然后|再帮我|待会儿?|等会儿?|接着|另外|还有|完了之后|做完后|弄完后|下一个|稍后|一会儿)",
            RegexOption.IGNORE_CASE,
        )

        /**
         * Smart default intent for voice/capsule utterances while a task is actively running:
         * - Explicit correction/refinement cues -> Steer
         * - Explicit follow-up/sequential cues -> Queue
         * - During active phone GUI control -> Steer by default
         * - During regular chat generation -> Queue by default (non-destructive)
         */
        fun classifyDefaultIntent(text: String, phoneControlActive: Boolean): TurnIntent {
            val clean = text.trim()
            if (clean.isEmpty()) return TurnIntent.Queue
            if (STEER_CUE_REGEX.containsMatchIn(clean)) return TurnIntent.Steer
            if (QUEUE_CUE_REGEX.containsMatchIn(clean)) return TurnIntent.Queue
            return if (phoneControlActive) TurnIntent.Steer else TurnIntent.Queue
        }

        /**
         * Deterministic step-conflict resolution for mid-execution Steer instructions.
         */
        fun resolveSteerConflict(
            phase: ControlPhase,
            hasPendingConfirm: Boolean,
            isPaused: Boolean,
        ): SteerConflictOutcome = when {
            hasPendingConfirm || phase == ControlPhase.Confirming -> SteerConflictOutcome.HoldForSensitiveConfirm
            isPaused || phase == ControlPhase.Paused -> SteerConflictOutcome.HoldWhilePaused
            phase == ControlPhase.Acting -> SteerConflictOutcome.InjectAfterCurrentAtomicStep
            else -> SteerConflictOutcome.InterruptAndInjectNow
        }
    }
}
