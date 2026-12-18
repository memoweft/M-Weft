package com.memoweft.weftmate.mobile

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ObjectAnimator
import android.animation.PropertyValuesHolder
import android.animation.ValueAnimator
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Outline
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
import android.view.ViewOutlineProvider
import android.view.WindowManager
import android.view.animation.AccelerateDecelerateInterpolator
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import com.memoweft.weftmate.mobile.core.AppPreferences
import com.memoweft.weftmate.mobile.core.ControlPhase
import com.memoweft.weftmate.mobile.core.PhoneControlEngine
import com.memoweft.weftmate.mobile.core.RuntimeLog
import com.memoweft.weftmate.mobile.core.TurnIntent

/**
 * Refined Persistent Floating Launcher Icon + Liquid-Glass Split Dynamic Capsule.
 *
 * Visual & Motion design:
 * - Idle orb: clean pure-white rounded squircle showing the M-Weft icon directly (no dark ring).
 * - Expanded capsule: light translucent frosted glass top bar + two-layer split message card
 *   (upper frosted semi-transparent layer for crisp readability, lower crystal-clear fading layer).
 * - Smooth animations throughout: gentle fade-in/fade-out on show/hide (no abrupt popping),
 *   vertical crossfade on text changes, breathing status light, and touch passthrough during AI gestures.
 */
class FloatingCapsuleService : Service() {

    private var windowManager: WindowManager? = null
    private var rootLayout: LinearLayout? = null
    private var layoutParams: WindowManager.LayoutParams? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    private var orbView: FrameLayout? = null
    private var capsuleGroup: LinearLayout? = null
    private var dotView: View? = null
    private var dotPulseAnimator: ObjectAnimator? = null
    private var statusTextView: TextView? = null
    private var micBtn: TextView? = null
    private var pauseBtn: TextView? = null
    private var killBtn: TextView? = null

    // Two-layer split text/question card (upper semi-transparent frosted, lower fading transparent)
    private var subtitleCard: LinearLayout? = null
    private var subtitleTextView: TextView? = null
    private var subtitleFooterHint: TextView? = null

    private var confirmCard: LinearLayout? = null
    private var confirmTitleView: TextView? = null
    private var confirmReasonView: TextView? = null
    private var allowCommsBtn: TextView? = null

    // 2.5s interactive voice-confirm card (Steer vs Queue vs Undo)
    private var voiceConfirmCard: LinearLayout? = null
    private var voiceConfirmTextView: TextView? = null
    private var voiceConfirmSteerBtn: TextView? = null
    private var voiceConfirmQueueBtn: TextView? = null

    // Compact FIFO queue strip (排队 N/5 + Promote / Resume / Clear)
    private var queueStripCard: LinearLayout? = null
    private var queueStripLabelView: TextView? = null
    private var queueStripPrimaryBtn: TextView? = null

    private var isExpanded = false
    private var currentRenderedExpanded: Boolean? = null
    private var touchPassthrough = false
    private var lastStatusRendered = ""
    private var lastSubtitleRendered = ""
    private var subtitleShowing = false

    private var orbSavedX = 12
    private var orbSavedY = 360
    private var capsuleSavedX = 0
    private var capsuleSavedY = 44
    private var autoCollapseRunnable: Runnable? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        orbSavedX = dp(10)
        orbSavedY = (resources.displayMetrics.heightPixels * 0.36f).toInt()
        capsuleSavedY = dp(44)
        PhoneControlEngine.onCapsuleStateChanged = {
            mainHandler.post { refreshUi() }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_HIDE) {
            fadeOutAndRemoveOverlay()
            return START_NOT_STICKY
        }
        if (!Settings.canDrawOverlays(this)) {
            RuntimeLog.w("Capsule", "未授予悬浮窗权限，跳过悬浮开关显示")
            stopSelf()
            return START_NOT_STICKY
        }
        val expandReq = intent?.getBooleanExtra(EXTRA_EXPANDED, false) == true
        val allowInAppReq = intent?.getBooleanExtra(EXTRA_ALLOW_IN_APP, false) == true
        if (expandReq) isExpanded = true
        if (allowInAppReq) allowInAppOverride = true
        ensureOverlayAttached()
        applyVisibilityForForeground()
        refreshUi()
        return START_STICKY
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        PhoneControlEngine.onCapsuleStateChanged = null
        autoCollapseRunnable?.let { mainHandler.removeCallbacks(it) }
        stopDotPulse()
        removeOverlayImmediately()
        super.onDestroy()
    }

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun dpF(v: Float): Float =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, resources.displayMetrics)

    private fun solidRounded(fillColor: Int, strokeColor: Int = Color.TRANSPARENT, radiusDp: Float = 999f): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dpF(radiusDp)
            setColor(fillColor)
            if (strokeColor != Color.TRANSPARENT) {
                setStroke(dp(1), strokeColor)
            }
        }

    private fun gradientRounded(
        colors: IntArray,
        strokeColor: Int = Color.TRANSPARENT,
        radiusDp: Float = 20f,
    ): GradientDrawable = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, colors).apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = dpF(radiusDp)
        if (strokeColor != Color.TRANSPARENT) {
            setStroke(dp(1), strokeColor)
        }
    }

    private fun halfLayerDrawable(
        topColors: IntArray,
        topLeft: Float,
        topRight: Float,
        bottomRight: Float,
        bottomLeft: Float,
    ): GradientDrawable = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, topColors).apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadii = floatArrayOf(
            dpF(topLeft), dpF(topLeft),
            dpF(topRight), dpF(topRight),
            dpF(bottomRight), dpF(bottomRight),
            dpF(bottomLeft), dpF(bottomLeft),
        )
    }

    private fun ensureOverlayAttached() {
        if (rootLayout != null) return

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            clipChildren = false
            clipToPadding = false
        }

        // ---- Mode A: Pure White Clean Floating Icon (NO dark ring) ----
        val orbSize = dp(42)
        val orbRadius = dpF(13f)
        val orb = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(orbSize, orbSize)
            background = solidRounded(
                fillColor = Color.parseColor("#FAFFFFFF"),
                strokeColor = Color.parseColor("#18000000"),
                radiusDp = 13f,
            )
            elevation = dpF(6f)
            clipToOutline = true
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(view: View, outline: Outline) {
                    outline.setRoundRect(0, 0, view.width, view.height, orbRadius)
                }
            }
        }
        val orbIcon = ImageView(this).apply {
            setImageResource(R.drawable.widget_brand_mark)
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            val pad = dp(5)
            setPadding(pad, pad, pad, pad)
            scaleType = ImageView.ScaleType.FIT_CENTER
        }
        orb.addView(orbIcon)
        orbView = orb

        // ---- Mode B: Liquid-Glass Top Dynamic Capsule ----
        val capGroup = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            visibility = View.GONE
            alpha = 0f
            clipChildren = false
            clipToPadding = false
        }

        // Top control bar: crisp high-contrast frosted glass pill (never vanishes into WeChat's grey header)
        val maxPillWidth = minOf(resources.displayMetrics.widthPixels - dp(20), dp(352))
        val pill = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = gradientRounded(
                colors = intArrayOf(
                    Color.parseColor("#FAFFFFFF"),
                    Color.parseColor("#F2F3F6FA"),
                ),
                strokeColor = Color.parseColor("#26000000"),
                radiusDp = 999f,
            )
            elevation = dpF(10f)
            setPadding(dp(11), dp(6), dp(7), dp(6))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
        }

        val dot = View(this).apply {
            background = solidRounded(Color.parseColor("#2563EB"))
            layoutParams = LinearLayout.LayoutParams(dp(8), dp(8)).apply {
                marginEnd = dp(7)
            }
        }
        dotView = dot

        val statusTv = TextView(this).apply {
            setTextColor(Color.parseColor("#111827"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            isSingleLine = true
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            maxWidth = (maxPillWidth - dp(205)).coerceAtLeast(dp(92))
            text = "M-Weft 待命"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginEnd = dp(7)
            }
        }
        statusTextView = statusTv

        val btnHeight = dp(28)
        val micTv = TextView(this).apply {
            setTextColor(Color.parseColor("#1F2937"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            isSingleLine = true
            maxLines = 1
            gravity = Gravity.CENTER
            minWidth = dp(44)
            background = solidRounded(Color.parseColor("#14000000"), radiusDp = 999f)
            setPadding(dp(10), 0, dp(10), 0)
            text = "语音"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                btnHeight,
            ).apply {
                marginEnd = dp(5)
            }
            setOnClickListener {
                PhoneControlEngine.onToggleCapsuleVoice?.invoke()
            }
        }
        micBtn = micTv

        val pauseTv = TextView(this).apply {
            setTextColor(Color.parseColor("#1F2937"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            isSingleLine = true
            maxLines = 1
            gravity = Gravity.CENTER
            minWidth = dp(44)
            background = solidRounded(Color.parseColor("#14000000"), radiusDp = 999f)
            setPadding(dp(9), 0, dp(9), 0)
            text = "接管"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                btnHeight,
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
            typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            isSingleLine = true
            maxLines = 1
            gravity = Gravity.CENTER
            minWidth = dp(46)
            background = solidRounded(Color.parseColor("#EF4444"), radiusDp = 999f)
            setPadding(dp(10), 0, dp(10), 0)
            text = "急停"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                btnHeight,
            )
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

        // ---- Two-Layer Split Text & AI Question Card ----
        // Upper layer: translucent frosted white glass for crisp AI questions & status text
        // Lower layer: airy near-transparent glass fade for lightweight floating depth
        val subCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = solidRounded(
                fillColor = Color.TRANSPARENT,
                strokeColor = Color.parseColor("#75FFFFFF"),
                radiusDp = 18f,
            )
            elevation = dpF(6f)
            visibility = View.GONE
            alpha = 0f
            layoutParams = LinearLayout.LayoutParams(dp(316), LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(7)
            }
        }
        val upperLayer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = halfLayerDrawable(
                topColors = intArrayOf(
                    Color.parseColor("#E6FFFFFF"),
                    Color.parseColor("#C2F8FAFC"),
                ),
                topLeft = 18f, topRight = 18f, bottomRight = 0f, bottomLeft = 0f,
            )
            setPadding(dp(14), dp(10), dp(14), dp(8))
        }
        val subTv = TextView(this).apply {
            setTextColor(Color.parseColor("#111827"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            setLineSpacing(dpF(2.5f), 1.0f)
            maxLines = 4
            ellipsize = TextUtils.TruncateAt.END
            text = ""
        }
        upperLayer.addView(subTv)

        val lowerTransparentLayer = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL or Gravity.END
            background = halfLayerDrawable(
                topColors = intArrayOf(
                    Color.parseColor("#52FFFFFF"),
                    Color.parseColor("#0DFFFFFF"),
                ),
                topLeft = 0f, topRight = 0f, bottomRight = 18f, bottomLeft = 18f,
            )
            setPadding(dp(14), dp(4), dp(14), dp(6))
        }
        val footerHint = TextView(this).apply {
            setTextColor(Color.parseColor("#4B5563"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            text = "M-Weft · 轻触语音继续"
        }
        lowerTransparentLayer.addView(footerHint)
        subCard.addView(upperLayer)
        subCard.addView(lowerTransparentLayer)
        subtitleCard = subCard
        subtitleTextView = subTv
        subtitleFooterHint = footerHint

        // ---- Sensitive Action Confirmation Card (matching light frosted glass) ----
        val confirm = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = gradientRounded(
                colors = intArrayOf(
                    Color.parseColor("#F5FFFFFF"),
                    Color.parseColor("#E6FFFBEB"),
                ),
                strokeColor = Color.parseColor("#99F59E0B"),
                radiusDp = 18f,
            )
            elevation = dpF(12f)
            setPadding(dp(14), dp(12), dp(14), dp(12))
            visibility = View.GONE
            alpha = 0f
            layoutParams = LinearLayout.LayoutParams(dp(316), LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(8)
            }
        }
        val cTitle = TextView(this).apply {
            setTextColor(Color.parseColor("#B45309"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            typeface = Typeface.DEFAULT_BOLD
            text = "敏感操作二次确认"
        }
        confirmTitleView = cTitle

        val cReason = TextView(this).apply {
            setTextColor(Color.parseColor("#1F2937"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            setPadding(0, dp(5), 0, dp(10))
            text = ""
        }
        confirmReasonView = cReason

        val btnRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.END
        }
        val denyTv = TextView(this).apply {
            setTextColor(Color.parseColor("#DC2626"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            background = solidRounded(Color.parseColor("#1AEF4444"), Color.parseColor("#4DEF4444"), radiusDp = 999f)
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
            setTextColor(Color.parseColor("#1D4ED8"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            background = solidRounded(Color.parseColor("#1A2563EB"), Color.parseColor("#4D2563EB"), radiusDp = 999f)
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
            background = solidRounded(Color.parseColor("#2563EB"), radiusDp = 999f)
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

        // ---- 2.5s Voice Confirmation Card (Steer vs Queue vs Undo) ----
        val vcCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = gradientRounded(
                colors = intArrayOf(
                    Color.parseColor("#FAFFFFFF"),
                    Color.parseColor("#F0EFF6FF"),
                ),
                strokeColor = Color.parseColor("#662563EB"),
                radiusDp = 16f,
            )
            elevation = dpF(10f)
            setPadding(dp(12), dp(9), dp(12), dp(9))
            visibility = View.GONE
            alpha = 0f
            layoutParams = LinearLayout.LayoutParams(dp(316), LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(6)
            }
        }
        val vcText = TextView(this).apply {
            setTextColor(Color.parseColor("#111827"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
            setPadding(0, 0, 0, dp(7))
            text = ""
        }
        voiceConfirmTextView = vcText
        val vcBtnRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.END
        }
        val vcUndoBtn = TextView(this).apply {
            setTextColor(Color.parseColor("#4B5563"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            background = solidRounded(Color.parseColor("#14000000"), radiusDp = 999f)
            setPadding(dp(10), dp(5), dp(10), dp(5))
            text = "撤销"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { marginEnd = dp(6) }
            setOnClickListener {
                PhoneControlEngine.pendingVoiceConfirm?.let { vc ->
                    PhoneControlEngine.onResolveVoiceConfirm?.invoke(vc.id, null)
                }
            }
        }
        val vcQueueBtn = TextView(this).apply {
            setTextColor(Color.parseColor("#1D4ED8"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            background = solidRounded(Color.parseColor("#1A2563EB"), Color.parseColor("#4D2563EB"), radiusDp = 999f)
            setPadding(dp(10), dp(5), dp(10), dp(5))
            text = "进队列"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { marginEnd = dp(6) }
            setOnClickListener {
                PhoneControlEngine.pendingVoiceConfirm?.let { vc ->
                    PhoneControlEngine.onResolveVoiceConfirm?.invoke(vc.id, TurnIntent.Queue)
                }
            }
        }
        voiceConfirmQueueBtn = vcQueueBtn
        val vcSteerBtn = TextView(this).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            background = solidRounded(Color.parseColor("#2563EB"), radiusDp = 999f)
            setPadding(dp(11), dp(5), dp(11), dp(5))
            text = "马上插话"
            setOnClickListener {
                PhoneControlEngine.pendingVoiceConfirm?.let { vc ->
                    PhoneControlEngine.onResolveVoiceConfirm?.invoke(vc.id, TurnIntent.Steer)
                }
            }
        }
        voiceConfirmSteerBtn = vcSteerBtn
        vcBtnRow.addView(vcUndoBtn)
        vcBtnRow.addView(vcQueueBtn)
        vcBtnRow.addView(vcSteerBtn)
        vcCard.addView(vcText)
        vcCard.addView(vcBtnRow)
        voiceConfirmCard = vcCard

        // ---- Compact Queue Strip Card (排队 N/5) ----
        val qCard = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = gradientRounded(
                colors = intArrayOf(
                    Color.parseColor("#F5FFFFFF"),
                    Color.parseColor("#EAF8FAFC"),
                ),
                strokeColor = Color.parseColor("#24000000"),
                radiusDp = 999f,
            )
            elevation = dpF(6f)
            setPadding(dp(12), dp(5), dp(7), dp(5))
            visibility = View.GONE
            alpha = 0f
            layoutParams = LinearLayout.LayoutParams(dp(316), LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(6)
            }
        }
        val qLabel = TextView(this).apply {
            setTextColor(Color.parseColor("#1F2937"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            isSingleLine = true
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(6)
            }
        }
        queueStripLabelView = qLabel
        val qPrimaryBtn = TextView(this).apply {
            setTextColor(Color.parseColor("#1D4ED8"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            typeface = Typeface.DEFAULT_BOLD
            background = solidRounded(Color.parseColor("#1A2563EB"), radiusDp = 999f)
            setPadding(dp(9), dp(4), dp(9), dp(4))
            text = "插话"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { marginEnd = dp(5) }
            setOnClickListener {
                if (PhoneControlEngine.capsuleQueuePaused) {
                    PhoneControlEngine.onResumeQueuedTurns?.invoke()
                } else {
                    PhoneControlEngine.onPromoteQueuedTurn?.invoke()
                }
            }
        }
        queueStripPrimaryBtn = qPrimaryBtn
        val qClearBtn = TextView(this).apply {
            setTextColor(Color.parseColor("#6B7280"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            typeface = Typeface.DEFAULT_BOLD
            background = solidRounded(Color.parseColor("#12000000"), radiusDp = 999f)
            setPadding(dp(8), dp(4), dp(8), dp(4))
            text = "清空"
            setOnClickListener {
                PhoneControlEngine.onClearQueuedTurns?.invoke()
            }
        }
        qCard.addView(qLabel)
        qCard.addView(qPrimaryBtn)
        qCard.addView(qClearBtn)
        queueStripCard = qCard

        capGroup.addView(pill)
        capGroup.addView(vcCard)
        capGroup.addView(qCard)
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

        // Draggable + 1-tap expand & voice on pure-white M-Weft icon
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
                    orb.animate().scaleX(0.92f).scaleY(0.92f).setDuration(90L).start()
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (ev.rawX - orbDownX).toInt()
                    val dy = (ev.rawY - orbDownY).toInt()
                    if (kotlin.math.abs(dx) > dp(5) || kotlin.math.abs(dy) > dp(5)) {
                        orbMoved = true
                        val screenW = resources.displayMetrics.widthPixels
                        val screenH = resources.displayMetrics.heightPixels
                        params.x = (orbInitX + dx).coerceIn(dp(4), screenW - dp(46))
                        params.y = (orbInitY + dy).coerceIn(dp(32), screenH - dp(120))
                        orbSavedX = params.x
                        orbSavedY = params.y
                        runCatching { windowManager?.updateViewLayout(container, params) }
                    }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    orb.animate().scaleX(1f).scaleY(1f).setDuration(120L).start()
                    if (ev.actionMasked == MotionEvent.ACTION_UP) {
                        if (orbMoved) {
                            val screenW = resources.displayMetrics.widthPixels
                            params.x = if (params.x + dp(21) < screenW / 2) dp(8) else screenW - dp(50)
                            orbSavedX = params.x
                            runCatching { windowManager?.updateViewLayout(container, params) }
                        } else {
                            isExpanded = true
                            refreshUi()
                            if (!PhoneControlEngine.voiceListening) {
                                PhoneControlEngine.onToggleCapsuleVoice?.invoke()
                            }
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
            if (appInForeground && !allowInAppOverride) {
                container.alpha = 0f
                container.visibility = View.GONE
            } else {
                container.alpha = 0f
                container.animate().alpha(1f).setDuration(240L).setInterpolator(DecelerateInterpolator()).start()
            }
            RuntimeLog.i("Capsule", "纯净悬浮开关与双层通透胶囊已挂载")
        }.onFailure {
            RuntimeLog.e("Capsule", "显示悬浮窗失败", it)
        }
    }

    // ---- Smooth Fade & Text Crossfade Helpers ----

    private fun animateTextChange(view: TextView?, newText: String, previous: String): String {
        if (view == null || newText == previous) return previous
        view.animate().cancel()
        view.text = newText
        // Gentle non-blanking fade-in (0.55 -> 1.0) so rapid status updates never get stuck invisible at alpha=0
        view.alpha = if (previous.isEmpty()) 0.15f else 0.58f
        view.translationY = dpF(3f)
        view.animate()
            .alpha(1f)
            .translationY(0f)
            .setDuration(155L)
            .setInterpolator(DecelerateInterpolator(1.5f))
            .setListener(null)
            .start()
        return newText
    }

    private fun fadeInView(view: View?, slideFromY: Float = -dpF(8f), durationMs: Long = 260L) {
        if (view == null) return
        view.animate().cancel()
        if (view.visibility != View.VISIBLE) {
            view.alpha = 0f
            view.translationY = slideFromY
            view.scaleX = 0.95f
            view.scaleY = 0.95f
            view.visibility = View.VISIBLE
        }
        view.animate()
            .alpha(1f)
            .translationY(0f)
            .scaleX(1f)
            .scaleY(1f)
            .setDuration(durationMs)
            .setInterpolator(DecelerateInterpolator(1.6f))
            .setListener(null)
            .start()
    }

    private fun fadeOutView(view: View?, slideToY: Float = -dpF(6f), durationMs: Long = 230L, onEnd: (() -> Unit)? = null) {
        if (view == null) {
            onEnd?.invoke()
            return
        }
        if (view.visibility != View.VISIBLE) {
            onEnd?.invoke()
            return
        }
        view.animate().cancel()
        view.animate()
            .alpha(0f)
            .translationY(slideToY)
            .scaleX(0.96f)
            .scaleY(0.96f)
            .setDuration(durationMs)
            .setInterpolator(AccelerateDecelerateInterpolator())
            .setListener(object : AnimatorListenerAdapter() {
                override fun onAnimationEnd(animation: Animator) {
                    view.visibility = View.GONE
                    view.translationY = 0f
                    view.scaleX = 1f
                    view.scaleY = 1f
                    onEnd?.invoke()
                }
            })
            .start()
    }

    private fun startDotPulse() {
        val dot = dotView ?: return
        if (dotPulseAnimator?.isRunning == true) return
        dotPulseAnimator = ObjectAnimator.ofPropertyValuesHolder(
            dot,
            PropertyValuesHolder.ofFloat(View.ALPHA, 1f, 0.35f),
            PropertyValuesHolder.ofFloat(View.SCALE_X, 1f, 1.28f),
            PropertyValuesHolder.ofFloat(View.SCALE_Y, 1f, 1.28f),
        ).apply {
            duration = 850L
            repeatMode = ValueAnimator.REVERSE
            repeatCount = ValueAnimator.INFINITE
            interpolator = AccelerateDecelerateInterpolator()
            start()
        }
    }

    private fun stopDotPulse() {
        dotPulseAnimator?.cancel()
        dotPulseAnimator = null
        dotView?.apply {
            alpha = 1f
            scaleX = 1f
            scaleY = 1f
        }
    }

    private fun collapseToOrb() {
        autoCollapseRunnable?.let { mainHandler.removeCallbacks(it) }
        allowInAppOverride = false
        PhoneControlEngine.dismissAwaitingReply()
        if (!AppPreferences(applicationContext).persistentFloatingOrbEnabled()) {
            fadeOutAndRemoveOverlay()
            return
        }
        isExpanded = false
        applyVisibilityForForeground()
        refreshUi()
    }

    private fun applyVisibilityForForeground() {
        val root = rootLayout ?: return
        val shouldHide = appInForeground && !allowInAppOverride
        if (shouldHide) {
            if (root.visibility == View.VISIBLE) {
                root.animate().cancel()
                root.animate()
                    .alpha(0f)
                    .setDuration(180L)
                    .setListener(object : AnimatorListenerAdapter() {
                        override fun onAnimationEnd(animation: Animator) {
                            if (appInForeground && !allowInAppOverride) {
                                root.visibility = View.GONE
                            }
                        }
                    })
                    .start()
            }
        } else {
            if (root.visibility != View.VISIBLE) {
                root.animate().cancel()
                root.alpha = 0f
                root.visibility = View.VISIBLE
                root.animate()
                    .alpha(1f)
                    .setDuration(220L)
                    .setInterpolator(DecelerateInterpolator())
                    .setListener(null)
                    .start()
            }
        }
    }

    private fun applyLayoutMode(expanded: Boolean) {
        val root = rootLayout ?: return
        val params = layoutParams ?: return
        if (currentRenderedExpanded == expanded) return
        currentRenderedExpanded = expanded

        if (expanded) {
            orbView?.let { orb ->
                orb.animate().cancel()
                orb.visibility = View.GONE
            }
            params.gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            params.x = capsuleSavedX
            params.y = capsuleSavedY
            runCatching { windowManager?.updateViewLayout(root, params) }
            fadeInView(capsuleGroup, slideFromY = -dpF(10f), durationMs = 260L)
        } else {
            stopDotPulse()
            fadeOutView(capsuleGroup, slideToY = -dpF(8f), durationMs = 210L) {
                if (isExpanded) return@fadeOutView
                params.gravity = Gravity.TOP or Gravity.START
                params.x = orbSavedX
                params.y = orbSavedY
                runCatching { windowManager?.updateViewLayout(root, params) }
                fadeInView(orbView, slideFromY = dpF(4f), durationMs = 240L)
            }
        }
    }

    private fun refreshUi() {
        val phase = PhoneControlEngine.phase
        val step = PhoneControlEngine.stepIndex
        val text = PhoneControlEngine.statusText
        val confirm = PhoneControlEngine.pendingConfirm
        val listening = PhoneControlEngine.voiceListening
        val partial = PhoneControlEngine.voicePartialText
        val subtitle = PhoneControlEngine.subtitleText
        val awaitingReply = PhoneControlEngine.awaitingUserReply
        val active = PhoneControlEngine.isSessionActive
        val voiceConfirm = PhoneControlEngine.pendingVoiceConfirm
        val queuedCount = PhoneControlEngine.capsuleQueuedCount
        val queueHead = PhoneControlEngine.capsuleQueueHeadPreview
        val queuePaused = PhoneControlEngine.capsuleQueuePaused

        if (active || listening || confirm != null || awaitingReply || voiceConfirm != null || queuedCount > 0) {
            isExpanded = true
        }
        applyLayoutMode(isExpanded)

        if (!isExpanded) return

        val dotColor = when {
            listening -> Color.parseColor("#2563EB")
            phase == ControlPhase.Acting || phase == ControlPhase.Done -> Color.parseColor("#16A34A")
            phase == ControlPhase.Observing || phase == ControlPhase.Thinking -> Color.parseColor("#2563EB")
            awaitingReply || phase == ControlPhase.Paused -> Color.parseColor("#D97706")
            phase == ControlPhase.Confirming -> Color.parseColor("#EA580C")
            phase == ControlPhase.Stopped || phase == ControlPhase.Error -> Color.parseColor("#DC2626")
            else -> Color.parseColor("#6B7280")
        }
        dotView?.background = solidRounded(dotColor)
        if (listening || active) startDotPulse() else stopDotPulse()

        val label = when {
            active -> {
                val prefix = if (step > 0) "步骤 $step · " else ""
                "$prefix$text"
            }
            listening -> "听着呢 · 请说话"
            awaitingReply -> "AI 想问你"
            else -> text.ifBlank { "M-Weft 待命" }
        }
        lastStatusRendered = animateTextChange(statusTextView, label, lastStatusRendered)

        micBtn?.text = if (listening) "聆听中" else if (awaitingReply) "语音回答" else "语音"
        micBtn?.setTextColor(if (listening || awaitingReply) Color.WHITE else Color.parseColor("#1F2937"))
        micBtn?.background = solidRounded(
            if (listening || awaitingReply) Color.parseColor("#2563EB") else Color.parseColor("#14000000"),
            radiusDp = 999f,
        )

        if (active) {
            pauseBtn?.visibility = View.VISIBLE
            pauseBtn?.text = if (PhoneControlEngine.isPaused) "继续" else "接管"
            pauseBtn?.setTextColor(if (PhoneControlEngine.isPaused) Color.WHITE else Color.parseColor("#1F2937"))
            pauseBtn?.background = solidRounded(
                if (PhoneControlEngine.isPaused) Color.parseColor("#D97706") else Color.parseColor("#14000000"),
                radiusDp = 999f,
            )
            killBtn?.text = "急停"
            killBtn?.setTextColor(Color.WHITE)
            killBtn?.background = solidRounded(Color.parseColor("#EF4444"), radiusDp = 999f)
        } else {
            pauseBtn?.visibility = View.GONE
            killBtn?.text = "收起"
            killBtn?.setTextColor(Color.parseColor("#374151"))
            killBtn?.background = solidRounded(Color.parseColor("#14000000"), radiusDp = 999f)
        }

        // Smooth fade-in / crossfade / fade-out for two-layer split text/question card
        val subLine = when {
            listening && partial.isNotBlank() -> "你：$partial"
            subtitle.isNotBlank() -> subtitle
            else -> ""
        }
        if (subLine.isNotBlank()) {
            subtitleFooterHint?.text = when {
                listening -> "正在识别 · 说完自动发送"
                awaitingReply -> "点「语音回答」直接说答案"
                active -> "M-Weft 正在执行 · 随时可插话"
                else -> "M-Weft · 点「语音」继续"
            }
            if (!subtitleShowing) {
                subtitleShowing = true
                lastSubtitleRendered = subLine
                subtitleTextView?.text = subLine
                subtitleTextView?.alpha = 1f
                fadeInView(subtitleCard, slideFromY = -dpF(6f), durationMs = 260L)
            } else {
                lastSubtitleRendered = animateTextChange(subtitleTextView, subLine, lastSubtitleRendered)
            }
        } else if (subtitleShowing) {
            subtitleShowing = false
            lastSubtitleRendered = ""
            fadeOutView(subtitleCard, slideToY = -dpF(5f), durationMs = 230L)
        }

        if (confirm != null) {
            confirmTitleView?.text = "敏感操作确认 · ${confirm.category}"
            confirmReasonView?.text = confirm.reason
            allowCommsBtn?.visibility = if (confirm.category == "对外发送") View.VISIBLE else View.GONE
            if (confirmCard?.visibility != View.VISIBLE) {
                fadeInView(confirmCard, slideFromY = -dpF(6f), durationMs = 240L)
            }
        } else if (confirmCard?.visibility == View.VISIBLE) {
            fadeOutView(confirmCard, slideToY = -dpF(5f), durationMs = 200L)
        }

        if (voiceConfirm != null) {
            val defaultTag = if (voiceConfirm.defaultIntent == TurnIntent.Steer) "默认：马上插话" else "默认：排入队列"
            voiceConfirmTextView?.text = "「${voiceConfirm.text.take(42)}」 · $defaultTag"
            voiceConfirmSteerBtn?.text = if (voiceConfirm.defaultIntent == TurnIntent.Steer) "马上插话 ✓" else "改为插话"
            voiceConfirmQueueBtn?.text = if (voiceConfirm.defaultIntent == TurnIntent.Queue) "进队列 ✓" else "改为排队"
            if (voiceConfirmCard?.visibility != View.VISIBLE) {
                fadeInView(voiceConfirmCard, slideFromY = -dpF(5f), durationMs = 210L)
            }
        } else if (voiceConfirmCard?.visibility == View.VISIBLE) {
            fadeOutView(voiceConfirmCard, slideToY = -dpF(4f), durationMs = 180L)
        }

        if (queuedCount > 0) {
            val prefix = if (queuePaused) "队列已暂停 ($queuedCount/5)" else "排队 $queuedCount/5"
            queueStripLabelView?.text = if (queueHead.isNotBlank()) "$prefix · $queueHead" else prefix
            queueStripPrimaryBtn?.text = if (queuePaused) "继续" else "插话"
            if (queueStripCard?.visibility != View.VISIBLE) {
                fadeInView(queueStripCard, slideFromY = -dpF(5f), durationMs = 200L)
            }
        } else if (queueStripCard?.visibility == View.VISIBLE) {
            fadeOutView(queueStripCard, slideToY = -dpF(4f), durationMs = 180L)
        }

        // Gentle auto-collapse back to pure-white floating icon after idle (longer when AI asked a question!)
        autoCollapseRunnable?.let { mainHandler.removeCallbacks(it) }
        if (!active && !listening && confirm == null && voiceConfirm == null && queuedCount == 0 &&
            phase in setOf(ControlPhase.Done, ControlPhase.Stopped, ControlPhase.Error)
        ) {
            val stayMs = if (awaitingReply) 30_000L else 10_000L
            val r = Runnable { collapseToOrb() }
            autoCollapseRunnable = r
            mainHandler.postDelayed(r, stayMs)
        }
    }

    private fun setHiddenInternal(hidden: Boolean) {
        mainHandler.post {
            val root = rootLayout ?: return@post
            if (hidden) {
                root.visibility = View.INVISIBLE
            } else if (!appInForeground || allowInAppOverride) {
                root.alpha = 1f
                root.visibility = View.VISIBLE
            }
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
            // Keep alpha rock-solid at 1.0f during automated taps so the capsule never flickers or ghosts!
            if (root.alpha < 0.99f && (!appInForeground || allowInAppOverride)) {
                root.animate().cancel()
                root.alpha = 1f
            }
            runCatching { windowManager?.updateViewLayout(root, params) }
        }
    }

    private fun fadeOutAndRemoveOverlay() {
        val root = rootLayout
        if (root == null) {
            stopSelf()
            return
        }
        root.animate().cancel()
        root.animate()
            .alpha(0f)
            .setDuration(200L)
            .setListener(object : AnimatorListenerAdapter() {
                override fun onAnimationEnd(animation: Animator) {
                    removeOverlayImmediately()
                    stopSelf()
                }
            })
            .start()
    }

    private fun removeOverlayImmediately() {
        rootLayout?.let { v ->
            runCatching { windowManager?.removeView(v) }
        }
        rootLayout = null
        layoutParams = null
        orbView = null
        capsuleGroup = null
        voiceConfirmCard = null
        queueStripCard = null
        currentRenderedExpanded = null
        subtitleShowing = false
        lastStatusRendered = ""
        lastSubtitleRendered = ""
    }

    companion object {
        const val ACTION_SHOW = "com.memoweft.weftmate.action.SHOW_CAPSULE"
        const val ACTION_HIDE = "com.memoweft.weftmate.action.HIDE_CAPSULE"
        const val EXTRA_EXPANDED = "expanded"
        const val EXTRA_ALLOW_IN_APP = "allow_in_app"

        @Volatile
        private var instance: FloatingCapsuleService? = null

        @Volatile
        private var appInForeground: Boolean = true

        @Volatile
        private var allowInAppOverride: Boolean = false

        val isShowing: Boolean get() = instance?.rootLayout != null

        fun setAppInForeground(inForeground: Boolean) {
            appInForeground = inForeground
            if (!inForeground) allowInAppOverride = false
            instance?.let { svc ->
                svc.mainHandler.post { svc.applyVisibilityForForeground() }
            }
        }

        fun clearInAppOverride() {
            allowInAppOverride = false
            instance?.let { svc ->
                svc.mainHandler.post { svc.applyVisibilityForForeground() }
            }
        }

        fun show(context: Context, expanded: Boolean = false, allowInApp: Boolean = false) {
            if (!Settings.canDrawOverlays(context)) return
            val intent = Intent(context, FloatingCapsuleService::class.java).apply {
                action = ACTION_SHOW
                putExtra(EXTRA_EXPANDED, expanded)
                putExtra(EXTRA_ALLOW_IN_APP, allowInApp)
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
