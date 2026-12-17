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
import android.widget.LinearLayout
import android.widget.TextView
import com.memoweft.weftmate.mobile.core.ControlPhase
import com.memoweft.weftmate.mobile.core.PhoneControlEngine
import com.memoweft.weftmate.mobile.core.RuntimeLog

/**
 * Top Dynamic-Island-style floating status capsule displayed during phone automation.
 * Shows live step & status light, 1-tap Pause / Human Takeover, 1-tap Kill Switch (急停),
 * and expands automatically for Sensitive Action secondary confirmation.
 */
class FloatingCapsuleService : Service() {

    private var windowManager: WindowManager? = null
    private var rootLayout: LinearLayout? = null
    private var layoutParams: WindowManager.LayoutParams? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    private var dotView: View? = null
    private var statusTextView: TextView? = null
    private var pauseBtn: TextView? = null
    private var killBtn: TextView? = null
    private var confirmCard: LinearLayout? = null
    private var confirmTitleView: TextView? = null
    private var confirmReasonView: TextView? = null
    private var autoHideRunnable: Runnable? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager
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
            RuntimeLog.w("Capsule", "未授予悬浮窗权限，跳过顶部状态胶囊显示")
            stopSelf()
            return START_NOT_STICKY
        }
        ensureOverlayAttached()
        refreshUi()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        PhoneControlEngine.onCapsuleStateChanged = null
        autoHideRunnable?.let { mainHandler.removeCallbacks(it) }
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

        // Top compact status pill
        val pill = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = pillDrawable(Color.parseColor("#EE14171F"), Color.parseColor("#33FFFFFF"), radiusDp = 999)
            elevation = dp(10).toFloat()
            setPadding(dp(12), dp(7), dp(8), dp(7))
        }

        val dot = View(this).apply {
            background = pillDrawable(Color.parseColor("#3B82F6"))
            layoutParams = LinearLayout.LayoutParams(dp(9), dp(9)).apply {
                marginEnd = dp(8)
            }
        }
        dotView = dot

        val statusTv = TextView(this).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            typeface = Typeface.DEFAULT_BOLD
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            maxWidth = dp(170)
            text = "M-Weft 控机中"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginEnd = dp(8)
            }
        }
        statusTextView = statusTv

        val pauseTv = TextView(this).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            background = pillDrawable(Color.parseColor("#33FFFFFF"), radiusDp = 999)
            setPadding(dp(10), dp(4), dp(10), dp(4))
            text = "接管"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginEnd = dp(6)
            }
            setOnClickListener {
                if (PhoneControlEngine.isSessionActive) {
                    PhoneControlEngine.togglePauseTakeover()
                } else {
                    hide(applicationContext)
                }
            }
        }
        pauseBtn = pauseTv

        val killTv = TextView(this).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            background = pillDrawable(Color.parseColor("#E53935"), radiusDp = 999)
            setPadding(dp(10), dp(4), dp(10), dp(4))
            text = "急停"
            setOnClickListener {
                if (PhoneControlEngine.isSessionActive || PhoneControlEngine.pendingConfirm != null) {
                    PhoneControlEngine.triggerKillSwitch(applicationContext)
                } else {
                    hide(applicationContext)
                }
            }
        }
        killBtn = killTv

        pill.addView(dot)
        pill.addView(statusTv)
        pill.addView(pauseTv)
        pill.addView(killTv)

        // Expanded Sensitive Action Confirmation card (hidden by default)
        val confirm = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = pillDrawable(Color.parseColor("#F5181C26"), Color.parseColor("#66FF9500"), radiusDp = 16)
            elevation = dp(12).toFloat()
            setPadding(dp(14), dp(12), dp(14), dp(12))
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(dp(296), LinearLayout.LayoutParams.WRAP_CONTENT).apply {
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
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            typeface = Typeface.DEFAULT_BOLD
            background = pillDrawable(Color.parseColor("#26EF4444"), Color.parseColor("#66EF4444"), radiusDp = 999)
            setPadding(dp(14), dp(6), dp(14), dp(6))
            text = "拒绝并停止"
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginEnd = dp(8)
            }
            setOnClickListener {
                PhoneControlEngine.resolveConfirmation(false)
            }
        }
        val allowTv = TextView(this).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            typeface = Typeface.DEFAULT_BOLD
            background = pillDrawable(Color.parseColor("#1F6FEB"), radiusDp = 999)
            setPadding(dp(14), dp(6), dp(14), dp(6))
            text = "允许这一次"
            setOnClickListener {
                PhoneControlEngine.resolveConfirmation(true)
            }
        }
        btnRow.addView(denyTv)
        btnRow.addView(allowTv)
        confirm.addView(cTitle)
        confirm.addView(cReason)
        confirm.addView(btnRow)
        confirmCard = confirm

        container.addView(pill)
        container.addView(confirm)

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
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            x = 0
            y = dp(42)
        }

        // Smooth drag so the capsule never obstructs any target button on screen
        var initX = 0
        var initY = 0
        var downRawX = 0f
        var downRawY = 0f
        pill.setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    initX = params.x
                    initY = params.y
                    downRawX = ev.rawX
                    downRawY = ev.rawY
                    false
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (ev.rawX - downRawX).toInt()
                    val dy = (ev.rawY - downRawY).toInt()
                    if (kotlin.math.abs(dx) > dp(4) || kotlin.math.abs(dy) > dp(4)) {
                        params.x = initX + dx
                        params.y = (initY + dy).coerceIn(dp(16), resources.displayMetrics.heightPixels - dp(120))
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
            RuntimeLog.i("Capsule", "顶部状态胶囊已显示")
        }.onFailure {
            RuntimeLog.e("Capsule", "显示顶部状态胶囊失败", it)
        }
    }

    private fun refreshUi() {
        val phase = PhoneControlEngine.phase
        val step = PhoneControlEngine.stepIndex
        val text = PhoneControlEngine.statusText
        val confirm = PhoneControlEngine.pendingConfirm

        val dotColor = when (phase) {
            ControlPhase.Acting -> Color.parseColor("#34C759")
            ControlPhase.Observing, ControlPhase.Thinking -> Color.parseColor("#3B82F6")
            ControlPhase.Paused -> Color.parseColor("#F59E0B")
            ControlPhase.Confirming -> Color.parseColor("#FF9500")
            ControlPhase.Stopped, ControlPhase.Error -> Color.parseColor("#EF4444")
            ControlPhase.Done -> Color.parseColor("#34C759")
            ControlPhase.Idle -> Color.parseColor("#9CA3AF")
        }
        dotView?.background = pillDrawable(dotColor)

        val prefix = if (step > 0 && PhoneControlEngine.isSessionActive) "步骤 $step · " else ""
        statusTextView?.text = "$prefix$text"

        if (PhoneControlEngine.isSessionActive) {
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
            killBtn?.text = "关闭"
            killBtn?.background = pillDrawable(Color.parseColor("#33FFFFFF"), radiusDp = 999)
        }

        if (confirm != null) {
            confirmCard?.visibility = View.VISIBLE
            confirmTitleView?.text = "敏感操作确认 · ${confirm.category}"
            confirmReasonView?.text = confirm.reason
        } else {
            confirmCard?.visibility = View.GONE
        }

        autoHideRunnable?.let { mainHandler.removeCallbacks(it) }
        if (!PhoneControlEngine.isSessionActive && confirm == null && phase in setOf(ControlPhase.Done, ControlPhase.Stopped)) {
            val r = Runnable { hide(applicationContext) }
            autoHideRunnable = r
            mainHandler.postDelayed(r, 4_000L)
        }
    }

    private fun setHiddenInternal(hidden: Boolean) {
        mainHandler.post {
            rootLayout?.visibility = if (hidden) View.INVISIBLE else View.VISIBLE
        }
    }

    private fun removeOverlay() {
        rootLayout?.let { v ->
            runCatching { windowManager?.removeView(v) }
        }
        rootLayout = null
        layoutParams = null
    }

    companion object {
        const val ACTION_SHOW = "com.memoweft.weftmate.action.SHOW_CAPSULE"
        const val ACTION_HIDE = "com.memoweft.weftmate.action.HIDE_CAPSULE"

        @Volatile
        private var instance: FloatingCapsuleService? = null

        val isShowing: Boolean get() = instance?.rootLayout != null

        fun show(context: Context) {
            if (!Settings.canDrawOverlays(context)) return
            val intent = Intent(context, FloatingCapsuleService::class.java).apply { action = ACTION_SHOW }
            runCatching { context.startService(intent) }
        }

        fun hide(context: Context) {
            val intent = Intent(context, FloatingCapsuleService::class.java).apply { action = ACTION_HIDE }
            runCatching { context.startService(intent) }
        }

        fun setTemporarilyHidden(hidden: Boolean) {
            instance?.setHiddenInternal(hidden)
        }
    }
}
