package com.memoweft.weftmate.mobile

import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import com.memoweft.weftmate.mobile.core.AppPreferences
import com.memoweft.weftmate.mobile.core.ControlPhase
import com.memoweft.weftmate.mobile.core.PhoneControlEngine
import com.memoweft.weftmate.mobile.core.RuntimeLog

/**
 * Persistent translucent Floating Orb + Dynamic-Island-style Agent Capsule.
 *
 * - Idle: collapses into a sleek semi-transparent draggable M-Weft orb at the screen edge.
 * - Tap orb: expands the capsule and immediately begins hands-free voice listening.
 * - During automation: shows live step, synced 1-2 line silent text subtitle (no out-of-sync TTS),
 *   always-available 🎤 mic button for live mid-task voice steering ("边说边操作"),
 *   1-tap Pause/Takeover, and red Kill Switch.
 * - Touch passthrough: toggles FLAG_NOT_TOUCHABLE around every AI tap/swipe so the model never
 *   clicks its own floating capsule.
 */
class FloatingCapsuleService : Service() {

    private var windowManager: WindowManager? = null
    private var rootLayout: LinearLayout? = null
    private var layoutParams: WindowManager.LayoutParams? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    private var orbView: FrameLayout? = null
    private var capsuleGroup: LinearLayout? = null
    private var dotView: View? = null
    private var statusTextView: TextView? = null
    private var micBtn: TextView? = null
    private var pauseBtn: TextView? = null
    private var killBtn: TextView? = null
    private var subtitleCard: LinearLayout? = null
    private var subtitleTextView: TextView? = null
    private var confirmCard: LinearLayout? = null
    private var confirmTitleView: TextView? = null
    private var confirmReasonView: TextView? = null
    private var allowCommsBtn: TextView? = null

    private var isExpanded = false
    private var touchPassthrough = false
    private var orbSavedX = 16
    private var orbSavedY = 360
    private var capsuleSavedX = 0
    private var capsuleSavedY = 42
    private var autoCollapseRunnable: Runnable? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        orbSavedX = dp(12)
        orbSavedY = (resources.displayMetrics.heightPixels * 0.36f).toInt()
        capsuleSavedY = dp(42)
        PhoneControlEngine.onCapsuleStateChanged = {
            mainHandler.post { refreshUi() }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_HIDE) {
            removeOverlay()
            stopSelf()
            return START_NOT_STICKY
        }
        if (!Settings.canDrawOverlays(this)) {
            RuntimeLog.w("Capsule", "未授予悬浮窗权限，跳过悬浮开关显示")
            stopSelf()
            return START_NOT_STICKY
        }
        val expandReq = intent?.getBooleanExtra(EXTRA_EXPANDED, false) == true
        if (expandReq) isExpanded = true
        ensureOverlayAttached()
        refreshUi()
        return START_STICKY
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        PhoneControlEngine.onCapsuleStateChanged = null
        autoCollapseRunnable?.let { mainHandler.removeCallbacks(it) }
        removeOverlay()
        super.onDestroy()
    }

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun pillDrawable(fillColor: Int, strokeColor: Int = Color.TRANSPARENT, radiusDp: Int = 999): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(radiusDp).toFloat()
            setColor(fillColor)
            if (strokeColor != Color.TRANSPARENT) {
                setStroke(dp(1), strokeColor)
            }
        }

    private fun ensureOverlayAttached() {
        if (rootLayout != null) return

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
        }

        // ---- Mode A: Semi-transparent Floating Orb (when idle) ----
        val orb = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(dp(44), dp(44))
            background = pillDrawable(Color.parseColor("#B814171F"), Color.parseColor("#4DFFFFFF"), radiusDp = 999)
            elevation = dp(8).toFloat()
            alpha = 0.76f
            setPadding(dp(7), dp(7), dp(7), dp(7))
        }
        val orbIcon = ImageView(this).apply {
            setImageResource(R.mipmap.ic_launcher)
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            scaleType = ImageView.ScaleType.FIT_CENTER
        }
        orb.addView(orbIcon)
        orbView = orb

        // ---- Mode B: Expanded Top Dynamic Capsule ----
        val capGroup = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            visibility = View.GONE
        }

        val pill = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = pillDrawable(Color.parseColor("#EE14171F"), Color.parseColor("#38FFFFFF"), radiusDp = 999)
            elevation = dp(10).toFloat()
            setPadding(dp(10), dp(6), dp(7), dp(6))
        }

        val dot = View(this).apply {
            background = pillDrawable(Color.parseColor("#3B82F6"))
            layoutParams = LinearLayout.LayoutParams(dp(8), dp(8)).apply {
                marginEnd = dp(7)
            }
        }
        dotView = dot

        val statusTv = TextView(this).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            maxWidth = dp(148)
            text = "M-Weft 待命"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginEnd = dp(7)
            }
        }
        statusTextView = statusTv

        // Always-available 🎤 Voice button for 1-tap voice command & live mid-task steering
        val micTv = TextView(this).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            background = pillDrawable(Color.parseColor("#33FFFFFF"), radiusDp = 999)
            setPadding(dp(9), dp(4), dp(9), dp(4))
            text = "语音"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginEnd = dp(5)
            }
            setOnClickListener {
                PhoneControlEngine.onToggleCapsuleVoice?.invoke()
            }
        }
        micBtn = micTv

        val pauseTv = TextView(this).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            background = pillDrawable(Color.parseColor("#33FFFFFF"), radiusDp = 999)
            setPadding(dp(9), dp(4), dp(9), dp(4))
            text = "接管"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginEnd = dp(5)
            }
            setOnClickListener {
                if (PhoneControlEngine.isSessionActive) {
                    PhoneControlEngine.togglePauseTakeover()
                }
            }
        }
        pauseBtn = pauseTv

        val killTv = TextView(this).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            background = pillDrawable(Color.parseColor("#E53935"), radiusDp = 999)
            setPadding(dp(9), dp(4), dp(9), dp(4))
            text = "急停"
            setOnClickListener {
                if (PhoneControlEngine.isSessionActive || PhoneControlEngine.pendingConfirm != null) {
                    PhoneControlEngine.triggerKillSwitch(applicationContext)
                } else {
                    if (PhoneControlEngine.voiceListening) {
                        PhoneControlEngine.onToggleCapsuleVoice?.invoke()
                    }
                    collapseToOrb()
                }
            }
        }
        killBtn = killTv

        pill.addView(dot)
        pill.addView(statusTv)
        pill.addView(micTv)
        pill.addView(pauseTv)
        pill.addView(killTv)

        // Synced silent text subtitle bar (replaces out-of-sync TTS playback during phone control)
        val subCard = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            background = pillDrawable(Color.parseColor("#DC14171F"), Color.parseColor("#26FFFFFF"), radiusDp = 14)
            elevation = dp(8).toFloat()
            setPadding(dp(12), dp(7), dp(12), dp(7))
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(dp(304), LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(6)
            }
        }
        val subTv = TextView(this).apply {
            setTextColor(Color.parseColor("#F3F4F6"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
            text = ""
        }
        subCard.addView(subTv)
        subtitleCard = subCard
        subtitleTextView = subTv

        // Expanded Sensitive Action Confirmation card (hidden by default)
        val confirm = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = pillDrawable(Color.parseColor("#F5181C26"), Color.parseColor("#66FF9500"), radiusDp = 16)
            elevation = dp(12).toFloat()
            setPadding(dp(14), dp(12), dp(14), dp(12))
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(dp(308), LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(8)
            }
        }
        val cTitle = TextView(this).apply {
            setTextColor(Color.parseColor("#FFCC00"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            typeface = Typeface.DEFAULT_BOLD
            text = "敏感操作二次确认"
        }
        confirmTitleView = cTitle

        val cReason = TextView(this).apply {
            setTextColor(Color.parseColor("#E5E7EB"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            setPadding(0, dp(4), 0, dp(10))
            text = ""
        }
        confirmReasonView = cReason

        val btnRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.END
        }
        val denyTv = TextView(this).apply {
            setTextColor(Color.parseColor("#FF6B6B"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            background = pillDrawable(Color.parseColor("#26EF4444"), Color.parseColor("#66EF4444"), radiusDp = 999)
            setPadding(dp(11), dp(6), dp(11), dp(6))
            text = "拒绝"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginEnd = dp(6)
            }
            setOnClickListener {
                PhoneControlEngine.resolveConfirmation(false)
            }
        }
        val allowCommsTv = TextView(this).apply {
            setTextColor(Color.parseColor("#93C5FD"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            background = pillDrawable(Color.parseColor("#263B82F6"), Color.parseColor("#663B82F6"), radiusDp = 999)
            setPadding(dp(11), dp(6), dp(11), dp(6))
            text = "本轮代聊免确认"
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginEnd = dp(6)
            }
            setOnClickListener {
                PhoneControlEngine.resolveConfirmation(allow = true, allowCommsForSession = true)
            }
        }
        allowCommsBtn = allowCommsTv

        val allowTv = TextView(this).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            background = pillDrawable(Color.parseColor("#1F6FEB"), radiusDp = 999)
            setPadding(dp(12), dp(6), dp(12), dp(6))
            text = "允许一次"
            setOnClickListener {
                PhoneControlEngine.resolveConfirmation(allow = true)
            }
        }
        btnRow.addView(denyTv)
        btnRow.addView(allowCommsTv)
        btnRow.addView(allowTv)
        confirm.addView(cTitle)
        confirm.addView(cReason)
        confirm.addView(btnRow)
        confirmCard = confirm

        capGroup.addView(pill)
        capGroup.addView(subCard)
        capGroup.addView(confirm)
        capsuleGroup = capGroup

        container.addView(orb)
        container.addView(capGroup)

        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = orbSavedX
            y = orbSavedY
        }

        // Draggable + 1-tap expand & voice on the semi-transparent floating orb
        var orbInitX = 0
        var orbInitY = 0
        var orbDownX = 0f
        var orbDownY = 0f
        var orbMoved = false
        orb.setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    orbInitX = params.x
                    orbInitY = params.y
                    orbDownX = ev.rawX
                    orbDownY = ev.rawY
                    orbMoved = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (ev.rawX - orbDownX).toInt()
                    val dy = (ev.rawY - orbDownY).toInt()
                    if (kotlin.math.abs(dx) > dp(5) || kotlin.math.abs(dy) > dp(5)) {
                        orbMoved = true
                        val screenW = resources.displayMetrics.widthPixels
                        val screenH = resources.displayMetrics.heightPixels
                        params.x = (orbInitX + dx).coerceIn(dp(4), screenW - dp(48))
                        params.y = (orbInitY + dy).coerceIn(dp(32), screenH - dp(120))
                        orbSavedX = params.x
                        orbSavedY = params.y
                        runCatching { windowManager?.updateViewLayout(container, params) }
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (orbMoved) {
                        // Snap orb cleanly to nearest left/right screen edge
                        val screenW = resources.displayMetrics.widthPixels
                        params.x = if (params.x + dp(22) < screenW / 2) dp(8) else screenW - dp(52)
                        orbSavedX = params.x
                        runCatching { windowManager?.updateViewLayout(container, params) }
                    } else {
                        // 1-tap: expand capsule and immediately start hands-free voice listening
                        isExpanded = true
                        refreshUi()
                        if (!PhoneControlEngine.voiceListening) {
                            PhoneControlEngine.onToggleCapsuleVoice?.invoke()
                        }
                    }
                    true
                }
                else -> false
            }
        }

        // Smooth drag on expanded capsule pill
        var capInitX = 0
        var capInitY = 0
        var capDownX = 0f
        var capDownY = 0f
        pill.setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    capInitX = params.x
                    capInitY = params.y
                    capDownX = ev.rawX
                    capDownY = ev.rawY
                    false
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (ev.rawX - capDownX).toInt()
                    val dy = (ev.rawY - capDownY).toInt()
                    if (kotlin.math.abs(dx) > dp(5) || kotlin.math.abs(dy) > dp(5)) {
                        params.x = capInitX + dx
                        params.y = (capInitY + dy).coerceIn(dp(16), resources.displayMetrics.heightPixels - dp(120))
                        capsuleSavedX = params.x
                        capsuleSavedY = params.y
                        runCatching { windowManager?.updateViewLayout(container, params) }
                        true
                    } else false
                }
                else -> false
            }
        }

        runCatching {
            windowManager?.addView(container, params)
            rootLayout = container
            layoutParams = params
            RuntimeLog.i("Capsule", "常驻悬浮开关/状态胶囊已挂载")
        }.onFailure {
            RuntimeLog.e("Capsule", "显示悬浮窗失败", it)
        }
    }

    private fun collapseToOrb() {
        autoCollapseRunnable?.let { mainHandler.removeCallbacks(it) }
        if (!AppPreferences(applicationContext).persistentFloatingOrbEnabled()) {
            hide(applicationContext)
            return
        }
        isExpanded = false
        refreshUi()
    }

    private fun applyLayoutMode(expanded: Boolean) {
        val root = rootLayout ?: return
        val params = layoutParams ?: return
        if (expanded) {
            orbView?.visibility = View.GONE
            capsuleGroup?.visibility = View.VISIBLE
            params.gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            params.x = capsuleSavedX
            params.y = capsuleSavedY
        } else {
            capsuleGroup?.visibility = View.GONE
            orbView?.visibility = View.VISIBLE
            params.gravity = Gravity.TOP or Gravity.START
            params.x = orbSavedX
            params.y = orbSavedY
        }
        runCatching { windowManager?.updateViewLayout(root, params) }
    }

    private fun refreshUi() {
        val phase = PhoneControlEngine.phase
        val step = PhoneControlEngine.stepIndex
        val text = PhoneControlEngine.statusText
        val confirm = PhoneControlEngine.pendingConfirm
        val listening = PhoneControlEngine.voiceListening
        val partial = PhoneControlEngine.voicePartialText
        val subtitle = PhoneControlEngine.subtitleText
        val active = PhoneControlEngine.isSessionActive

        // Auto-expand whenever active, listening, or awaiting confirmation
        if (active || listening || confirm != null) {
            isExpanded = true
        }
        applyLayoutMode(isExpanded)

        if (!isExpanded) return

        val dotColor = when {
            listening -> Color.parseColor("#38BDF8")
            phase == ControlPhase.Acting || phase == ControlPhase.Done -> Color.parseColor("#34C759")
            phase == ControlPhase.Observing || phase == ControlPhase.Thinking -> Color.parseColor("#3B82F6")
            phase == ControlPhase.Paused -> Color.parseColor("#F59E0B")
            phase == ControlPhase.Confirming -> Color.parseColor("#FF9500")
            phase == ControlPhase.Stopped || phase == ControlPhase.Error -> Color.parseColor("#EF4444")
            else -> Color.parseColor("#9CA3AF")
        }
        dotView?.background = pillDrawable(dotColor)

        val label = when {
            active -> {
                val prefix = if (step > 0) "步骤 $step · " else ""
                "$prefix$text"
            }
            listening -> "听着呢 · 直接说指令"
            else -> text.ifBlank { "M-Weft 待命" }
        }
        statusTextView?.text = label

        micBtn?.text = if (listening) "聆听中" else "语音"
        micBtn?.background = pillDrawable(
            if (listening) Color.parseColor("#1F6FEB") else Color.parseColor("#33FFFFFF"),
            radiusDp = 999,
        )

        if (active) {
            pauseBtn?.visibility = View.VISIBLE
            pauseBtn?.text = if (PhoneControlEngine.isPaused) "继续" else "接管"
            pauseBtn?.background = pillDrawable(
                if (PhoneControlEngine.isPaused) Color.parseColor("#F59E0B") else Color.parseColor("#33FFFFFF"),
                radiusDp = 999,
            )
            killBtn?.text = "急停"
            killBtn?.background = pillDrawable(Color.parseColor("#E53935"), radiusDp = 999)
        } else {
            pauseBtn?.visibility = View.GONE
            killBtn?.text = "收起"
            killBtn?.background = pillDrawable(Color.parseColor("#33FFFFFF"), radiusDp = 999)
        }

        // Synced live text subtitle bar (voice transcript takes priority while speaking)
        val subLine = when {
            listening && partial.isNotBlank() -> "你：$partial"
            subtitle.isNotBlank() -> subtitle
            else -> ""
        }
        if (subLine.isNotBlank()) {
            subtitleCard?.visibility = View.VISIBLE
            subtitleTextView?.text = subLine
        } else {
            subtitleCard?.visibility = View.GONE
        }

        if (confirm != null) {
            confirmCard?.visibility = View.VISIBLE
            confirmTitleView?.text = "敏感操作确认 · ${confirm.category}"
            confirmReasonView?.text = confirm.reason
            allowCommsBtn?.visibility = if (confirm.category == "对外发送") View.VISIBLE else View.GONE
        } else {
            confirmCard?.visibility = View.GONE
        }

        // Auto-collapse cleanly back to the semi-transparent floating orb after idle period
        autoCollapseRunnable?.let { mainHandler.removeCallbacks(it) }
        if (!active && !listening && confirm == null && phase in setOf(ControlPhase.Done, ControlPhase.Stopped, ControlPhase.Error)) {
            val r = Runnable { collapseToOrb() }
            autoCollapseRunnable = r
            mainHandler.postDelayed(r, 10_000L)
        }
    }

    private fun setHiddenInternal(hidden: Boolean) {
        mainHandler.post {
            rootLayout?.visibility = if (hidden) View.INVISIBLE else View.VISIBLE
        }
    }

    private fun setTouchPassthroughInternal(enabled: Boolean) {
        mainHandler.post {
            if (touchPassthrough == enabled) return@post
            touchPassthrough = enabled
            val root = rootLayout ?: return@post
            val params = layoutParams ?: return@post
            params.flags = if (enabled) {
                params.flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
            } else {
                params.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE.inv()
            }
            root.alpha = if (enabled) 0.35f else 1f
            runCatching { windowManager?.updateViewLayout(root, params) }
        }
    }

    private fun removeOverlay() {
        rootLayout?.let { v ->
            runCatching { windowManager?.removeView(v) }
        }
        rootLayout = null
        layoutParams = null
        orbView = null
        capsuleGroup = null
    }

    companion object {
        const val ACTION_SHOW = "com.memoweft.weftmate.action.SHOW_CAPSULE"
        const val ACTION_HIDE = "com.memoweft.weftmate.action.HIDE_CAPSULE"
        const val EXTRA_EXPANDED = "expanded"

        @Volatile
        private var instance: FloatingCapsuleService? = null

        val isShowing: Boolean get() = instance?.rootLayout != null

        fun show(context: Context, expanded: Boolean = false) {
            if (!Settings.canDrawOverlays(context)) return
            val intent = Intent(context, FloatingCapsuleService::class.java).apply {
                action = ACTION_SHOW
                putExtra(EXTRA_EXPANDED, expanded)
            }
            runCatching { context.startService(intent) }
        }

        fun hide(context: Context) {
            val intent = Intent(context, FloatingCapsuleService::class.java).apply { action = ACTION_HIDE }
            runCatching { context.startService(intent) }
        }

        fun setTemporarilyHidden(hidden: Boolean) {
            instance?.setHiddenInternal(hidden)
        }

        fun setTouchPassthrough(enabled: Boolean) {
            instance?.setTouchPassthroughInternal(enabled)
        }
    }
}
