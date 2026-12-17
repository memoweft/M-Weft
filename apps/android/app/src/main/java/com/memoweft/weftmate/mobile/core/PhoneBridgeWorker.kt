package com.memoweft.weftmate.mobile.core

import android.content.Context
import android.os.Build
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.memoweft.weftmate.mobile.BuildConfig
import com.memoweft.weftmate.mobile.DeviceTools
import com.memoweft.weftmate.mobile.HostIdentity
import com.memoweft.weftmate.mobile.ModelCancelled
import com.memoweft.weftmate.mobile.PersonalApi
import com.memoweft.weftmate.mobile.SecureSettings
import com.memoweft.weftmate.mobile.WeftAccessibilityService
import com.memoweft.weftmate.mobile.WeftNotificationListenerService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

/**
 * Maintains an authenticated long-poll to the connected Windows M-Weft host so the
 * desktop AI Brain can invoke native phone control & sensing tools over Wi-Fi or 5G
 * with zero USB / zero ADB, while enforcing the phone's Floating Capsule, Kill Switch,
 * Pause/Takeover, and SensitiveActionGuard confirmation on every interactive step.
 */
object PhoneBridgeWorker {
    var connectedToHost by mutableStateOf(false)
        private set
    var connectedHostName by mutableStateOf("")
        private set
    var lastCommandSummary by mutableStateOf("")
        private set
    var lastPollAtMs by mutableLongStateOf(0L)
        private set

    private var workerScope: CoroutineScope? = null
    private var pollJob: Job? = null
    private var idleCapsuleJob: Job? = null
    private var activeHostId: String = ""
    private var cachedRoot: Boolean? = null

    fun start(
        context: Context,
        api: PersonalApi,
        host: HostIdentity,
        hostName: String,
    ) {
        val appCtx = context.applicationContext
        val prefs = AppPreferences(appCtx)
        if (!prefs.remotePhoneBridgeEnabled()) {
            stop()
            return
        }
        if (pollJob?.isActive == true && activeHostId == host.hostId) {
            connectedHostName = hostName
            return
        }
        stop()
        activeHostId = host.hostId
        connectedHostName = hostName
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        workerScope = scope
        RuntimeLog.i("PhoneBridge", "启动电脑⇄手机桥接轮询：$hostName")

        pollJob = scope.launch {
            var backoffMs = 1500L
            while (isActive) {
                if (!AppPreferences(appCtx).remotePhoneBridgeEnabled()) {
                    connectedToHost = false
                    break
                }
                try {
                    val caps = buildCapabilities(appCtx)
                    val deviceName = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifBlank { "Android 手机" }
                    val payload = JSONObject()
                        .put("deviceName", deviceName)
                        .put("platform", "android")
                        .put("appVersion", BuildConfig.VERSION_NAME)
                        .put("waitMs", 18_000)
                        .put("capabilities", caps)

                    val reply = api.business(host, "/personal/v1/phone-bridge/poll", "POST", payload)
                    connectedToHost = true
                    lastPollAtMs = System.currentTimeMillis()
                    backoffMs = 1500L

                    val command = reply.optJSONObject("command")
                    if (command != null) {
                        handleCommand(appCtx, api, host, command, scope)
                    }
                    if (reply.optBoolean("closing", false)) {
                        delay(3000L)
                    }
                } catch (e: Exception) {
                    if (!isActive) break
                    connectedToHost = false
                    val msg = e.message.orEmpty()
                    if (msg.contains("UNAUTHORIZED") || msg.contains("DEVICE_REVOKED") || msg.contains("401")) {
                        RuntimeLog.w("PhoneBridge", "电脑鉴权失效，暂停桥接轮询：$msg")
                        delay(15_000L)
                    } else {
                        delay(backoffMs)
                        backoffMs = (backoffMs * 2).coerceAtMost(10_000L)
                    }
                }
            }
        }
    }

    fun stop() {
        pollJob?.cancel()
        pollJob = null
        idleCapsuleJob?.cancel()
        idleCapsuleJob = null
        workerScope?.cancel()
        workerScope = null
        activeHostId = ""
        connectedToHost = false
    }

    private suspend fun buildCapabilities(context: Context): JSONObject {
        val root = cachedRoot ?: PermissionsCenter.probeRoot().first.also { cachedRoot = it }
        val prefs = AppPreferences(context)
        val a11y = WeftAccessibilityService.isConnected || PermissionsCenter.inspectSync(context).accessibilityEnabled
        val overlay = PermissionsCenter.hasOverlayPermission(context)
        val tier = PhoneControlEngine.detectBestTier(root)
        return JSONObject()
            .put("root", root)
            .put("accessibility", a11y)
            .put("overlay", overlay)
            .put("notifications", prefs.allowAiNotifications() && WeftNotificationListenerService.isConnected)
            .put("location", prefs.allowAiLocation())
            .put("health", prefs.allowAiHealth())
            .put("controlBackend", tier.name)
    }

    private suspend fun handleCommand(
        context: Context,
        api: PersonalApi,
        host: HostIdentity,
        command: JSONObject,
        scope: CoroutineScope,
    ) {
        val callId = command.optString("callId").trim()
        val action = command.optString("action").trim()
        val args = command.optJSONObject("args") ?: JSONObject()
        if (callId.isBlank() || action.isBlank()) return

        RuntimeLog.i("PhoneBridge", "收到电脑指令：$action ($callId)")
        idleCapsuleJob?.cancel()
        idleCapsuleJob = null

        val tools = DeviceTools(context)
        val prefs = AppPreferences(context)
        var ok = false
        var summary = ""
        var resultObj: JSONObject? = null
        var errorText: String? = null
        val isInteractive = action in setOf("run", "launch_app", "observe_screen", "tap", "long_press", "swipe", "type_text", "press_key", "wait", "wait_for_change")

        try {
            if (isInteractive && !prefs.phoneControlEnabled()) {
                ok = false
                summary = "手机端关闭了自动化控机开关"
                errorText = "手机端「启用手机自动化控机」已关闭，请在手机 M-Weft 的自动化设置中打开。"
                resultObj = JSONObject().put("ok", false).put("reason", "control_disabled")
            } else {
                val explicitAutoComms = args.optBoolean("autoComms", false)
                if (isInteractive && !PhoneControlEngine.isSessionActive) {
                    val root = cachedRoot ?: PermissionsCenter.probeRoot().first.also { cachedRoot = it }
                    val label = when (action) {
                        "launch_app" -> "打开 ${args.optString("appName").ifBlank { args.optString("packageName") }}"
                        "tap" -> args.optString("label").ifBlank { "点击屏幕" }
                        "type_text" -> "输入文字"
                        "observe_screen" -> "查看屏幕"
                        "wait_for_change" -> "等待新消息"
                        else -> "操控手机"
                    }
                    PhoneControlEngine.startSession(
                        context = context,
                        goalSummary = label,
                        rootAvailable = root,
                        allowAutoComms = if (explicitAutoComms) true else null,
                    )
                } else if (explicitAutoComms && prefs.autoCommsDelegateEnabled()) {
                    PhoneControlEngine.setSessionAutoComms(true)
                }

                when (action) {
                    "run" -> {
                        val goal = args.optString("goal").trim()
                        if (goal.isBlank()) {
                            ok = false
                            summary = "缺少控机目标 goal"
                            errorText = summary
                            resultObj = JSONObject().put("ok", false).put("error", summary)
                        } else {
                            val sec = SecureSettings(context)
                            val phoneModel = sec.model(host.ownerId) ?: sec.model("local-phone")
                            if (phoneModel == null) {
                                ok = false
                                summary = "手机端未配置本机直连模型，无法直接运行内置流式引擎，请改用 launch_app/observe_screen/tap 分步操作"
                                errorText = summary
                                resultObj = JSONObject().put("ok", false).put("code", "PHONE_MODEL_NOT_CONFIGURED").put("message", summary)
                            } else {
                                val resJson = StreamingPhonePilot(context).run(
                                    settings = phoneModel,
                                    goal = goal,
                                    allowAutoComms = if (args.has("autoComms")) explicitAutoComms else null,
                                )
                                ok = resJson.optBoolean("ok", false)
                                summary = resJson.optString("message", if (ok) "已完成" else "未完成")
                                resultObj = resJson
                                if (!ok) errorText = summary
                            }
                        }
                    }
                    "list_apps" -> {
                        val query = args.optString("query").ifBlank { args.optString("appName") }
                        val limit = args.optInt("limit", 120).coerceIn(1, 350)
                        val apps = tools.launchableApps(queryFilter = query, limit = limit)
                        ok = true
                        summary = "已读取 ${apps.length()} 个手机应用"
                        resultObj = JSONObject().put("ok", true).put("count", apps.length()).put("apps", apps)
                    }
                    "launch_app" -> {
                        val res = tools.execute("phone_launch_app", args)
                        ok = res.status != "failed" && res.status != "denied" && res.result.optBoolean("ok", true)
                        summary = res.summary
                        resultObj = res.result
                        if (!ok) errorText = res.summary
                    }
                    "observe_screen" -> {
                        val wantShot = args.optBoolean("includeScreenshot", false) || args.optBoolean("screenshot", false)
                        val mapped = JSONObject()
                            .put("screenshot", wantShot)
                            .put("returnBase64", true)
                        val res = tools.execute("phone_observe_screen", mapped)
                        ok = res.status != "failed" && res.status != "denied"
                        summary = res.summary
                        resultObj = res.result
                        if (!ok) errorText = res.summary
                    }
                    "wait_for_change" -> {
                        val mapped = JSONObject()
                            .put("timeoutMs", args.optLong("timeoutMs", 8000L))
                            .put("screenshot", args.optBoolean("includeScreenshot", false) || args.optBoolean("screenshot", false))
                            .put("returnBase64", true)
                        val res = tools.execute("phone_wait_for_change", mapped)
                        ok = res.status != "failed" && res.status != "denied"
                        summary = res.summary
                        resultObj = res.result
                        if (!ok) errorText = res.summary
                    }
                    "tap" -> {
                        val res = tools.execute("phone_tap", args)
                        ok = res.status != "failed" && res.status != "denied" && res.result.optBoolean("ok", false)
                        summary = res.summary
                        resultObj = res.result
                        if (!ok) errorText = res.summary
                    }
                    "long_press" -> {
                        val res = tools.execute("phone_long_press", args)
                        ok = res.status != "failed" && res.status != "denied" && res.result.optBoolean("ok", false)
                        summary = res.summary
                        resultObj = res.result
                        if (!ok) errorText = res.summary
                    }
                    "swipe" -> {
                        val res = tools.execute("phone_swipe", args)
                        ok = res.status != "failed" && res.status != "denied" && res.result.optBoolean("ok", false)
                        summary = res.summary
                        resultObj = res.result
                        if (!ok) errorText = res.summary
                    }
                    "type_text" -> {
                        val res = tools.execute("phone_type_text", args)
                        ok = res.status != "failed" && res.status != "denied" && res.result.optBoolean("ok", false)
                        summary = res.summary
                        resultObj = res.result
                        if (!ok) errorText = res.summary
                    }
                    "press_key" -> {
                        val res = tools.execute("phone_press_key", args)
                        ok = res.status != "failed" && res.status != "denied" && res.result.optBoolean("ok", false)
                        summary = res.summary
                        resultObj = res.result
                        if (!ok) errorText = res.summary
                    }
                    "wait" -> {
                        val res = tools.execute("phone_wait", args)
                        ok = res.status != "failed" && res.status != "denied"
                        summary = res.summary
                        resultObj = res.result
                    }
                    "get_location" -> {
                        val res = tools.execute("get_current_location", JSONObject())
                        ok = res.status == "observed"
                        summary = res.summary
                        resultObj = res.result
                        if (!ok) errorText = res.summary
                    }
                    "read_notifications" -> {
                        val res = tools.execute("read_recent_notifications", args)
                        ok = res.status == "observed"
                        summary = res.summary
                        resultObj = res.result
                        if (!ok) errorText = res.summary
                    }
                    "get_verification_code" -> {
                        val res = tools.execute("get_latest_verification_code", JSONObject())
                        ok = res.status == "observed"
                        summary = res.summary
                        resultObj = res.result
                        if (!ok) errorText = res.summary
                    }
                    "get_health_summary" -> {
                        val res = tools.execute("get_health_summary", args)
                        ok = res.status == "observed"
                        summary = res.summary
                        resultObj = res.result
                        if (!ok) errorText = res.summary
                    }
                    else -> {
                        ok = false
                        summary = "不支持的手机指令：$action"
                        errorText = summary
                    }
                }
            }
        } catch (_: ModelCancelled) {
            ok = false
            summary = "用户已在手机端急停中断操作"
            errorText = "用户在手机顶部悬浮胶囊触发了「急停」，请立即停止后续手机操作，不要重试。"
            resultObj = JSONObject().put("ok", false).put("killedByUser", true)
            PhoneControlEngine.finishSession(context, "已急停", failed = true)
        } catch (e: Exception) {
            ok = false
            summary = e.message ?: "手机执行失败"
            errorText = summary
            resultObj = JSONObject().put("ok", false).put("error", summary)
        }

        lastCommandSummary = "$action · $summary"
        RuntimeLog.i("PhoneBridge", "回传电脑指令结果：$action ok=$ok ($summary)")

        // Update capsule subtitle and finish session cleanly (capsule stays expandable / folds to translucent orb)
        if (isInteractive && PhoneControlEngine.isSessionActive) {
            PhoneControlEngine.updateSubtitle(summary)
            val autoCloseMs = if (action == "launch_app") 4000L else 18_000L
            idleCapsuleJob = scope.launch {
                delay(autoCloseMs)
                if (PhoneControlEngine.isSessionActive) {
                    PhoneControlEngine.finishSession(context, summary.take(22).ifBlank { "已完成" })
                }
            }
        }

        withContext(Dispatchers.IO) {
            runCatching {
                val body = JSONObject()
                    .put("callId", callId)
                    .put("ok", ok)
                    .put("summary", summary)
                if (resultObj != null) body.put("result", resultObj)
                if (!errorText.isNullOrBlank()) body.put("error", errorText)
                api.business(host, "/personal/v1/phone-bridge/result", "POST", body)
            }.onFailure { err ->
                RuntimeLog.e("PhoneBridge", "回传指令结果失败", err)
            }
        }
    }
}
