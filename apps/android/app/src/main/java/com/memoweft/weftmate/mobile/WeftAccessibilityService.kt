package com.memoweft.weftmate.mobile

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import com.memoweft.weftmate.mobile.core.RuntimeLog
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import kotlin.coroutines.resume

/**
 * M-Weft Android Accessibility Service (Batch C baseline control tier).
 * Provides structured UI tree inspection, gesture dispatch (tap/long-press/swipe),
 * full Unicode/Chinese text input, global navigation keys, and Android 11+ screenshots.
 */
class WeftAccessibilityService : AccessibilityService() {

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
        isConnected = true
        RuntimeLog.i("Control", "M-Weft 无障碍控机服务已连接")
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        val pkg = event.packageName?.toString().orEmpty()
        if (pkg.isNotBlank() && pkg != packageName) {
            currentPackageName = pkg
        }
        val cls = event.className?.toString().orEmpty()
        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED && cls.isNotBlank()) {
            currentActivityName = cls
        }
    }

    override fun onInterrupt() {
        RuntimeLog.w("Control", "无障碍控机服务被系统中断")
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        isConnected = false
        RuntimeLog.w("Control", "无障碍控机服务已销毁")
        super.onDestroy()
    }

    /**
     * Finds the foreground target app window root even when a soft keyboard (IME) or system overlay
     * temporarily takes `rootInActiveWindow` focus (critical for WeChat / ColorOS typing).
     */
    private fun getTargetAppRoot(): AccessibilityNodeInfo? {
        val candidates = runCatching { windows }.getOrNull().orEmpty()
        var fallbackApp: AccessibilityNodeInfo? = null
        for (win in candidates) {
            if (win.type != AccessibilityWindowInfo.TYPE_APPLICATION) continue
            val root = win.root ?: continue
            val pkg = root.packageName?.toString().orEmpty()
            if (pkg.isBlank() || pkg == packageName) continue
            if (win.isActive || win.isFocused) return root
            if (fallbackApp == null) fallbackApp = root
        }
        val active = rootInActiveWindow
        if (active != null && active.packageName?.toString() != packageName) {
            return active
        }
        return fallbackApp ?: active
    }

    fun dumpUiTree(maxNodes: Int = 130): JSONObject {
        val root = getTargetAppRoot()
        val nodes = JSONArray()
        val dm = resources.displayMetrics
        val pkg = root?.packageName?.toString()?.takeIf { it.isNotBlank() && it != packageName }
            ?: currentPackageName
        if (root != null && root.packageName?.toString() != packageName) {
            collectNodes(root, nodes, maxNodes, depth = 0, screenW = dm.widthPixels.coerceAtLeast(1))
        }
        return JSONObject()
            .put("packageName", pkg)
            .put("activityName", currentActivityName)
            .put("screenWidth", dm.widthPixels)
            .put("screenHeight", dm.heightPixels)
            .put("nodeCount", nodes.length())
            .put("nodes", nodes)
    }

    private fun collectNodes(
        node: AccessibilityNodeInfo,
        out: JSONArray,
        maxNodes: Int,
        depth: Int,
        screenW: Int,
        seenKeys: HashSet<String> = HashSet(),
    ) {
        if (out.length() >= maxNodes || depth > 24) return
        if (node.packageName?.toString() == packageName) return
        val rect = Rect()
        node.getBoundsInScreen(rect)
        val text = node.text?.toString()?.trim().orEmpty()
        val desc = node.contentDescription?.toString()?.trim().orEmpty()
        val clsShort = node.className?.toString()?.substringAfterLast('.').orEmpty()
        val resId = node.viewIdResourceName?.substringAfterLast('/').orEmpty()
        val clickable = node.isClickable
        val editable = node.isEditable
        val scrollable = node.isScrollable
        val w = rect.width()
        val h = rect.height()
        val visible = node.isVisibleToUser && w > 4 && h > 4

        val hasLabel = text.isNotEmpty() || desc.isNotEmpty()
        val isGenericContainer = clsShort.endsWith("Layout") || clsShort.endsWith("ViewGroup") ||
            clsShort.contains("RecyclerView") || clsShort.contains("ListView") ||
            clsShort.contains("ScrollView") || clsShort.contains("ViewPager")
        // Drop unlabeled layout containers that flood WeChat's UI tree and push contacts/search off-list.
        val keepUnlabeledIcon = !hasLabel && clickable && !isGenericContainer && w in 12..240 && h in 12..240
        val meaningful = visible && (hasLabel || editable || keepUnlabeledIcon)
        if (meaningful) {
            val cx = rect.centerX()
            val cy = rect.centerY()
            val dedupKey = "${text.ifBlank { desc }}|${cx / 14}|${cy / 14}|$editable"
            if (seenKeys.add(dedupKey)) {
                val refId = out.length() + 1
                val side = when {
                    cx < (screenW * 0.42f) -> "left"
                    cx > (screenW * 0.58f) -> "right"
                    else -> "center"
                }
                val obj = JSONObject()
                    .put("ref", refId)
                    .put("cx", cx)
                    .put("cy", cy)
                    .put("side", side)
                    .put("bounds", "[${rect.left},${rect.top},${rect.right},${rect.bottom}]")
                if (clsShort.isNotEmpty()) obj.put("class", clsShort)
                if (text.isNotEmpty()) obj.put("text", text.take(120))
                if (desc.isNotEmpty() && desc != text) obj.put("desc", desc.take(100))
                if (resId.isNotEmpty()) obj.put("id", resId.take(48))
                if (clickable) obj.put("clickable", true)
                if (editable) obj.put("editable", true)
                if (scrollable) obj.put("scrollable", true)
                out.put(obj)
            }
        }
        val count = node.childCount
        for (i in 0 until count) {
            if (out.length() >= maxNodes) break
            val child = node.getChild(i) ?: continue
            collectNodes(child, out, maxNodes, depth + 1, screenW, seenKeys)
        }
    }

    /** Find descriptive text near (x, y) to power SensitiveActionGuard verification. */
    fun describeTargetAt(x: Int, y: Int): String {
        val root = getTargetAppRoot() ?: return ""
        val matches = mutableListOf<String>()
        findLabelsNear(root, x, y, matches, depth = 0)
        return matches.distinct().take(4).joinToString(" / ")
    }

    private fun findLabelsNear(node: AccessibilityNodeInfo, x: Int, y: Int, out: MutableList<String>, depth: Int) {
        if (depth > 22 || out.size >= 6) return
        val rect = Rect()
        node.getBoundsInScreen(rect)
        val expanded = Rect(rect.left - 24, rect.top - 24, rect.right + 24, rect.bottom + 24)
        if (expanded.contains(x, y)) {
            val text = node.text?.toString()?.trim().orEmpty()
            val desc = node.contentDescription?.toString()?.trim().orEmpty()
            if (text.isNotEmpty()) out += text.take(40)
            if (desc.isNotEmpty() && desc != text) out += desc.take(40)
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            findLabelsNear(child, x, y, out, depth + 1)
        }
    }

    suspend fun performTap(x: Float, y: Float, durationMs: Long = 60L): Boolean = suspendCancellableCoroutine { cont ->
        val path = Path().apply { moveTo(x, y) }
        val stroke = GestureDescription.StrokeDescription(path, 0L, durationMs.coerceIn(20L, 1500L))
        val gesture = GestureDescription.Builder().addStroke(stroke).build()
        val dispatched = dispatchGesture(
            gesture,
            object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) {
                    if (cont.isActive) cont.resume(true)
                }
                override fun onCancelled(gestureDescription: GestureDescription?) {
                    if (cont.isActive) cont.resume(false)
                }
            },
            null,
        )
        if (!dispatched && cont.isActive) cont.resume(false)
    }

    suspend fun performSwipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long = 320L): Boolean =
        suspendCancellableCoroutine { cont ->
            val path = Path().apply {
                moveTo(x1, y1)
                lineTo(x2, y2)
            }
            val stroke = GestureDescription.StrokeDescription(path, 0L, durationMs.coerceIn(80L, 2000L))
            val gesture = GestureDescription.Builder().addStroke(stroke).build()
            val dispatched = dispatchGesture(
                gesture,
                object : GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) {
                        if (cont.isActive) cont.resume(true)
                    }
                    override fun onCancelled(gestureDescription: GestureDescription?) {
                        if (cont.isActive) cont.resume(false)
                    }
                },
                null,
            )
            if (!dispatched && cont.isActive) cont.resume(false)
        }

    fun setFocusedEditableText(text: String): Boolean {
        val root = getTargetAppRoot() ?: return false
        val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.takeIf { it.isEditable }
        val target = focused
            ?: findFirstEditable(root, 0)
            ?: return false
        if (!target.isFocused) {
            target.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
        }
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        val accepted = target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        if (!accepted) return false
        // Verify the editor actually took the text (WeChat MMEditText can return true without updating)
        if (text.isBlank()) return true
        val refreshed = runCatching { target.refresh() }.getOrDefault(false)
        val actual = target.text?.toString().orEmpty()
        val probe = text.trim().take(6)
        if (refreshed && probe.isNotEmpty() && !actual.contains(probe)) {
            RuntimeLog.w("Control", "无障碍 ACTION_SET_TEXT 返回成功但输入框文本未生效，转入 Root 输入法兜底")
            return false
        }
        return true
    }

    private fun findFirstEditable(node: AccessibilityNodeInfo, depth: Int): AccessibilityNodeInfo? {
        if (depth > 20) return null
        if (node.isEditable && node.isVisibleToUser) return node
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            val found = findFirstEditable(child, depth + 1)
            if (found != null) return found
        }
        return null
    }

    fun performNavKey(key: String): Boolean = when (key.lowercase()) {
        "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
        "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
        "recents", "overview" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
        "notifications" -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
        else -> false
    }

    suspend fun captureScreenshotJpeg(maxEdge: Int = 1080): ByteArray? {
        val dm = resources.displayMetrics
        suspend fun captureBitmap(): Bitmap? {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
            return suspendCancellableCoroutine { cont ->
                takeScreenshot(
                    Display.DEFAULT_DISPLAY,
                    mainExecutor,
                    object : TakeScreenshotCallback {
                        override fun onSuccess(screenshot: ScreenshotResult) {
                            val bmp = runCatching {
                                val hw = Bitmap.wrapHardwareBuffer(screenshot.hardwareBuffer, screenshot.colorSpace)
                                screenshot.hardwareBuffer.close()
                                hw?.copy(Bitmap.Config.ARGB_8888, true).also { hw?.recycle() }
                            }.getOrNull()
                            if (cont.isActive) cont.resume(bmp)
                        }

                        override fun onFailure(errorCode: Int) {
                            if (cont.isActive) cont.resume(null)
                        }
                    },
                )
            }
        }
        val raw = captureBitmap() ?: return null
        val scale = minOf(1f, maxEdge.toFloat() / maxOf(raw.width, raw.height).coerceAtLeast(1))
        val scaled = if (scale < 0.99f) {
            Bitmap.createScaledBitmap(
                raw,
                (raw.width * scale).toInt().coerceAtLeast(1),
                (raw.height * scale).toInt().coerceAtLeast(1),
                true,
            ).also { raw.recycle() }
        } else raw
        return ByteArrayOutputStream().use { bos ->
            scaled.compress(Bitmap.CompressFormat.JPEG, 76, bos)
            scaled.recycle()
            bos.toByteArray()
        }
    }

    companion object {
        @Volatile
        var instance: WeftAccessibilityService? = null
            private set

        @Volatile
        var isConnected: Boolean = false
            private set

        @Volatile
        var currentPackageName: String = ""
            private set

        @Volatile
        var currentActivityName: String = ""
            private set

        /**
         * Set-of-Mark (SoM) overlay: draws compact numbered [ref] badges onto interactive UI elements
         * so multimodal VLMs can accurately see and target custom-drawn apps like Soul and WeChat.
         */
        fun annotateBitmapWithNodes(
            bitmap: Bitmap,
            nodes: JSONArray,
            screenWidth: Int,
            screenHeight: Int,
        ) {
            if (nodes.length() == 0 || screenWidth <= 0 || screenHeight <= 0) return
            val canvas = Canvas(bitmap)
            val sx = bitmap.width.toFloat() / screenWidth.toFloat()
            val sy = bitmap.height.toFloat() / screenHeight.toFloat()
            val boxPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                style = Paint.Style.STROKE
                strokeWidth = 2.2f
                color = Color.argb(170, 31, 111, 235)
            }
            val editBoxPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                style = Paint.Style.STROKE
                strokeWidth = 2.5f
                color = Color.argb(200, 16, 185, 129)
            }
            val badgeBg = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                style = Paint.Style.FILL
                color = Color.argb(220, 20, 23, 31)
            }
            val badgeText = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.WHITE
                textSize = (bitmap.width * 0.024f).coerceIn(18f, 28f)
                typeface = Typeface.DEFAULT_BOLD
            }
            val boundsRegex = Regex("\\[(-?\\d+),(-?\\d+),(-?\\d+),(-?\\d+)]")
            var drawn = 0
            for (i in 0 until nodes.length()) {
                if (drawn >= 55) break
                val item = nodes.optJSONObject(i) ?: continue
                val clickable = item.optBoolean("clickable", false)
                val editable = item.optBoolean("editable", false)
                if (!clickable && !editable) continue
                val ref = item.optInt("ref", 0)
                if (ref <= 0) continue
                val m = boundsRegex.matchEntire(item.optString("bounds")) ?: continue
                val left = m.groupValues[1].toFloat() * sx
                val top = m.groupValues[2].toFloat() * sy
                val right = m.groupValues[3].toFloat() * sx
                val bottom = m.groupValues[4].toFloat() * sy
                if (right - left < 8f || bottom - top < 8f) continue
                canvas.drawRect(left, top, right, bottom, if (editable) editBoxPaint else boxPaint)
                val label = "$ref"
                val tw = badgeText.measureText(label)
                val th = badgeText.textSize
                val bx = left.coerceIn(2f, (bitmap.width - tw - 12f).coerceAtLeast(2f))
                val by = top.coerceIn(2f, (bitmap.height - th - 10f).coerceAtLeast(2f))
                val pill = RectF(bx, by, bx + tw + 10f, by + th + 6f)
                canvas.drawRoundRect(pill, 6f, 6f, badgeBg)
                canvas.drawText(label, bx + 5f, by + th, badgeText)
                drawn++
            }
        }
    }
}
