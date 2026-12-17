package com.memoweft.weftmate.mobile

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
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

    fun dumpUiTree(maxNodes: Int = 85): JSONObject {
        val root = rootInActiveWindow
        val nodes = JSONArray()
        val pkg = root?.packageName?.toString()?.ifBlank { currentPackageName } ?: currentPackageName
        if (root != null) {
            collectNodes(root, nodes, maxNodes, depth = 0)
        }
        val dm = resources.displayMetrics
        return JSONObject()
            .put("packageName", pkg)
            .put("activityName", currentActivityName)
            .put("screenWidth", dm.widthPixels)
            .put("screenHeight", dm.heightPixels)
            .put("nodeCount", nodes.length())
            .put("nodes", nodes)
    }

    private fun collectNodes(node: AccessibilityNodeInfo, out: JSONArray, maxNodes: Int, depth: Int) {
        if (out.length() >= maxNodes || depth > 22) return
        val rect = Rect()
        node.getBoundsInScreen(rect)
        val text = node.text?.toString()?.trim().orEmpty()
        val desc = node.contentDescription?.toString()?.trim().orEmpty()
        val resId = node.viewIdResourceName?.substringAfterLast('/').orEmpty()
        val clickable = node.isClickable
        val editable = node.isEditable
        val scrollable = node.isScrollable
        val visible = node.isVisibleToUser && rect.width() > 2 && rect.height() > 2

        val meaningful = visible && (text.isNotEmpty() || desc.isNotEmpty() || clickable || editable || scrollable)
        if (meaningful) {
            val obj = JSONObject()
                .put("cx", rect.centerX())
                .put("cy", rect.centerY())
                .put("bounds", "[${rect.left},${rect.top},${rect.right},${rect.bottom}]")
            if (text.isNotEmpty()) obj.put("text", text.take(80))
            if (desc.isNotEmpty() && desc != text) obj.put("desc", desc.take(80))
            if (resId.isNotEmpty()) obj.put("id", resId.take(48))
            if (clickable) obj.put("clickable", true)
            if (editable) obj.put("editable", true)
            if (scrollable) obj.put("scrollable", true)
            out.put(obj)
        }
        val count = node.childCount
        for (i in 0 until count) {
            if (out.length() >= maxNodes) break
            val child = node.getChild(i) ?: continue
            collectNodes(child, out, maxNodes, depth + 1)
        }
    }

    /** Find descriptive text near (x, y) to power SensitiveActionGuard verification. */
    fun describeTargetAt(x: Int, y: Int): String {
        val root = rootInActiveWindow ?: return ""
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
        val root = rootInActiveWindow ?: return false
        val target = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
            ?: findFirstEditable(root, 0)
            ?: return false
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        return target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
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
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
        return suspendCancellableCoroutine { cont ->
            takeScreenshot(
                Display.DEFAULT_DISPLAY,
                mainExecutor,
                object : TakeScreenshotCallback {
                    override fun onSuccess(screenshot: ScreenshotResult) {
                        val bytes = runCatching {
                            val hw = Bitmap.wrapHardwareBuffer(screenshot.hardwareBuffer, screenshot.colorSpace)
                            screenshot.hardwareBuffer.close()
                            if (hw == null) return@runCatching null
                            val sw = hw.copy(Bitmap.Config.ARGB_8888, false)
                            hw.recycle()
                            val scale = minOf(1f, maxEdge.toFloat() / maxOf(sw.width, sw.height).coerceAtLeast(1))
                            val outBmp = if (scale < 0.99f) {
                                Bitmap.createScaledBitmap(
                                    sw,
                                    (sw.width * scale).toInt().coerceAtLeast(1),
                                    (sw.height * scale).toInt().coerceAtLeast(1),
                                    true,
                                ).also { sw.recycle() }
                            } else sw
                            ByteArrayOutputStream().use { bos ->
                                outBmp.compress(Bitmap.CompressFormat.JPEG, 78, bos)
                                outBmp.recycle()
                                bos.toByteArray()
                            }
                        }.getOrNull()
                        if (cont.isActive) cont.resume(bytes)
                    }

                    override fun onFailure(errorCode: Int) {
                        if (cont.isActive) cont.resume(null)
                    }
                },
            )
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
    }
}
