package com.memoweft.weftmate.mobile

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.provider.Settings
import com.memoweft.weftmate.mobile.core.AppPreferences
import com.memoweft.weftmate.mobile.core.ControlKilledException
import com.memoweft.weftmate.mobile.core.HealthEngine
import com.memoweft.weftmate.mobile.core.LocationEngine
import com.memoweft.weftmate.mobile.core.NotificationVault
import com.memoweft.weftmate.mobile.core.PermissionsCenter
import com.memoweft.weftmate.mobile.core.PhoneControlEngine
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject

data class ToolResult(val status: String, val summary: String, val result: JSONObject)
interface DeviceToolExecutor { fun execute(name: String, arguments: JSONObject): ToolResult }

/** Android Intents only. No ADB, shell, accessibility automation or arbitrary paths. */
class DeviceTools(private val context: Context) : DeviceToolExecutor {
    fun launchableApps(): JSONArray {
        val query = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val items = context.packageManager.queryIntentActivities(query, PackageManager.MATCH_ALL)
            .mapNotNull { info ->
                val packageName = info.activityInfo?.packageName ?: return@mapNotNull null
                val label = info.loadLabel(context.packageManager)?.toString()?.take(80) ?: packageName
                packageName to label
            }.distinctBy { it.first }.sortedBy { it.second }.take(100)
        val result = JSONArray()
        for ((id, name) in items) result.put(JSONObject().put("packageName", id).put("name", name))
        return result
    }

    override fun execute(name: String, arguments: JSONObject): ToolResult = when (name) {
        "list_launchable_apps" -> {
            if (arguments.length() != 0) ToolResult("failed", "应用列表参数无效", JSONObject().put("ok", false))
            else {
                val apps = launchableApps()
                ToolResult("observed", "已读取 ${apps.length()} 个可启动应用", JSONObject().put("apps", apps))
            }
        }
        "open_app" -> {
            val id = arguments.optString("packageName")
            val apps = launchableApps()
            if (arguments.length() != 1 || !id.matches(Regex("[A-Za-z0-9_.]{3,180}")) ||
                (0 until apps.length()).none { apps.getJSONObject(it).getString("packageName") == id }) {
                ToolResult("failed", "该应用不可启动", JSONObject().put("ok", false))
            } else {
                val intent = context.packageManager.getLaunchIntentForPackage(id)
                if (intent == null) ToolResult("failed", "该应用不可启动", JSONObject().put("ok", false))
                else try {
                    context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    ToolResult("dispatched", "已向系统请求打开应用；尚未核对前台结果", JSONObject().put("dispatched", true))
                } catch (_: Exception) {
                    ToolResult("failed", "系统拒绝启动该应用", JSONObject().put("ok", false))
                }
            }
        }
        "open_settings" -> if (arguments.length() != 0) ToolResult("failed", "设置动作参数无效", JSONObject().put("ok", false)) else try {
            context.startActivity(Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            ToolResult("dispatched", "已向系统请求打开设置；尚未核对页面结果", JSONObject().put("dispatched", true))
        } catch (_: Exception) {
            ToolResult("failed", "系统拒绝打开设置", JSONObject().put("ok", false))
        }
        "get_current_location" -> {
            val prefs = AppPreferences(context)
            if (!prefs.allowAiLocation()) {
                ToolResult("denied", "用户关闭了 AI 按需定位开关", JSONObject().put("ok", false).put("reason", "disabled_by_user"))
            } else {
                runCatching { runBlocking { LocationEngine.fetchCurrentLocation(context) } }.fold(
                    onSuccess = { snap ->
                        ToolResult("observed", "已获取当前定位：${snap.shortSummary()}", snap.toJson().put("ok", true))
                    },
                    onFailure = { err ->
                        ToolResult("failed", err.message ?: "定位失败", JSONObject().put("ok", false).put("error", err.message ?: "location_failed"))
                    },
                )
            }
        }
        "get_health_summary" -> {
            val prefs = AppPreferences(context)
            if (!prefs.allowAiHealth()) {
                ToolResult("denied", "用户关闭了 AI 健康数据访问开关", JSONObject().put("ok", false).put("reason", "disabled_by_user"))
            } else if (!HealthEngine.hasAnyHealthPermission(context)) {
                ToolResult("failed", "未授予 Health Connect 健康权限", JSONObject().put("ok", false).put("reason", "permission_required"))
            } else {
                val days = arguments.optInt("days", 3).coerceIn(1, 14)
                runCatching { runBlocking { HealthEngine.readRecentDays(context, days) } }.fold(
                    onSuccess = { list ->
                        val arr = JSONArray()
                        list.forEach { arr.put(it.toHostBatchItem().put("summaryText", it.toDisplayText())) }
                        val todayText = list.firstOrNull()?.toDisplayText() ?: "暂无健康记录"
                        ToolResult("observed", "已读取最近 $days 天健康摘要（$todayText）", JSONObject().put("ok", true).put("days", arr))
                    },
                    onFailure = { err ->
                        ToolResult("failed", err.message ?: "健康数据读取失败", JSONObject().put("ok", false).put("error", err.message ?: "health_failed"))
                    },
                )
            }
        }
        "read_recent_notifications" -> {
            val prefs = AppPreferences(context)
            if (!prefs.allowAiNotifications()) {
                ToolResult("denied", "用户关闭了 AI 通知读取开关", JSONObject().put("ok", false).put("reason", "disabled_by_user"))
            } else {
                NotificationVault.init(context)
                val query = arguments.optString("query", "")
                val category = arguments.optString("category", "")
                val limit = arguments.optInt("limit", 15).coerceIn(1, 30)
                val matched = NotificationVault.query(query = query, category = category, limit = limit)
                val arr = JSONArray()
                matched.forEach { arr.put(it.toJson()) }
                ToolResult(
                    "observed",
                    "已读取 ${matched.size} 条本地通知记录",
                    JSONObject()
                        .put("ok", true)
                        .put("listenerConnected", WeftNotificationListenerService.isConnected)
                        .put("notifications", arr),
                )
            }
        }
        "get_latest_verification_code" -> {
            val prefs = AppPreferences(context)
            if (!prefs.allowAiNotifications()) {
                ToolResult("denied", "用户关闭了 AI 通知读取开关", JSONObject().put("ok", false).put("reason", "disabled_by_user"))
            } else {
                NotificationVault.init(context)
                val otp = NotificationVault.latestOtp()
                if (otp == null) {
                    ToolResult(
                        "observed",
                        "最近 15 分钟内未收到验证码通知",
                        JSONObject().put("ok", true).put("found", false),
                    )
                } else {
                    ToolResult(
                        "observed",
                        "找到验证码 ${otp.extractedOtp}（来自 ${otp.appName}）",
                        JSONObject()
                            .put("ok", true)
                            .put("found", true)
                            .put("code", otp.extractedOtp)
                            .put("appName", otp.appName)
                            .put("title", otp.title)
                            .put("text", otp.text)
                            .put("timeText", otp.timeText),
                    )
                }
            }
        }
        "phone_observe_screen" -> runPhoneControlTool("读取屏幕") {
            val withShot = arguments.optBoolean("screenshot", false)
            val tree = PhoneControlEngine.observeScreen(context, includeScreenshot = withShot)
            val nodeCount = tree.optInt("nodeCount", 0)
            val pkg = tree.optString("packageName").ifBlank { "未知界面" }
            ToolResult("observed", "已读取 $pkg（$nodeCount 个界面元素）", tree.put("ok", true))
        }
        "phone_tap" -> runPhoneControlTool("点击屏幕") {
            val x = arguments.optInt("x", -1)
            val y = arguments.optInt("y", -1)
            val label = arguments.optString("label", "")
            if (x < 0 || y < 0) return@runPhoneControlTool ToolResult("failed", "点击坐标无效", JSONObject().put("ok", false))
            val (ok, msg) = PhoneControlEngine.tap(context, x, y, label)
            ToolResult(if (ok) "dispatched" else "failed", msg, JSONObject().put("ok", ok).put("message", msg))
        }
        "phone_long_press" -> runPhoneControlTool("长按屏幕") {
            val x = arguments.optInt("x", -1)
            val y = arguments.optInt("y", -1)
            val label = arguments.optString("label", "")
            if (x < 0 || y < 0) return@runPhoneControlTool ToolResult("failed", "长按坐标无效", JSONObject().put("ok", false))
            val (ok, msg) = PhoneControlEngine.longPress(context, x, y, label)
            ToolResult(if (ok) "dispatched" else "failed", msg, JSONObject().put("ok", ok).put("message", msg))
        }
        "phone_swipe" -> runPhoneControlTool("滑动屏幕") {
            val x1 = arguments.optInt("x1", -1)
            val y1 = arguments.optInt("y1", -1)
            val x2 = arguments.optInt("x2", -1)
            val y2 = arguments.optInt("y2", -1)
            val dur = arguments.optInt("durationMs", 320)
            if (x1 < 0 || y1 < 0 || x2 < 0 || y2 < 0) {
                return@runPhoneControlTool ToolResult("failed", "滑动坐标无效", JSONObject().put("ok", false))
            }
            val (ok, msg) = PhoneControlEngine.swipe(context, x1, y1, x2, y2, dur)
            ToolResult(if (ok) "dispatched" else "failed", msg, JSONObject().put("ok", ok).put("message", msg))
        }
        "phone_type_text" -> runPhoneControlTool("输入文字") {
            val text = arguments.optString("text", "")
            val submit = arguments.optBoolean("submit", false)
            if (text.isEmpty()) return@runPhoneControlTool ToolResult("failed", "输入文本不能为空", JSONObject().put("ok", false))
            val (ok, msg) = PhoneControlEngine.typeText(context, text, submit)
            ToolResult(if (ok) "dispatched" else "failed", msg, JSONObject().put("ok", ok).put("message", msg))
        }
        "phone_press_key" -> runPhoneControlTool("系统按键") {
            val key = arguments.optString("key", "")
            val (ok, msg) = PhoneControlEngine.pressKey(context, key)
            ToolResult(if (ok) "dispatched" else "failed", msg, JSONObject().put("ok", ok).put("message", msg))
        }
        "phone_launch_app" -> runPhoneControlTool("打开应用") {
            val pkg = arguments.optString("packageName", "")
            if (pkg.isBlank()) return@runPhoneControlTool ToolResult("failed", "包名不能为空", JSONObject().put("ok", false))
            val (ok, msg) = PhoneControlEngine.launchApp(context, pkg)
            ToolResult(if (ok) "dispatched" else "failed", msg, JSONObject().put("ok", ok).put("message", msg))
        }
        "phone_wait" -> runPhoneControlTool("等待页面") {
            val ms = arguments.optLong("ms", 1000L).coerceIn(200L, 6000L)
            PhoneControlEngine.awaitReadyOrThrow()
            delay(ms)
            PhoneControlEngine.awaitReadyOrThrow()
            ToolResult("observed", "已等待 ${ms}ms", JSONObject().put("ok", true))
        }
        else -> ToolResult("failed", "不支持该手机动作", JSONObject().put("ok", false))
    }

    private fun runPhoneControlTool(goalHint: String, block: suspend () -> ToolResult): ToolResult {
        val prefs = AppPreferences(context)
        if (!prefs.phoneControlEnabled()) {
            return ToolResult("denied", "用户未开启手机自动化控机开关", JSONObject().put("ok", false).put("reason", "control_disabled"))
        }
        return try {
            runBlocking {
                if (!PhoneControlEngine.isSessionActive) {
                    val (hasRoot, _) = PermissionsCenter.probeRoot()
                    PhoneControlEngine.startSession(context, goalHint, rootAvailable = hasRoot)
                }
                block()
            }
        } catch (_: ControlKilledException) {
            throw ModelCancelled()
        } catch (e: Exception) {
            ToolResult("failed", e.message ?: "控机动作失败", JSONObject().put("ok", false).put("error", e.message ?: "control_error"))
        }
    }
}
