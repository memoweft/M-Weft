package com.memoweft.weftmate.mobile.core

import android.content.Context
import android.util.Base64
import com.memoweft.weftmate.mobile.DeviceTools
import com.memoweft.weftmate.mobile.Endpoints
import com.memoweft.weftmate.mobile.JsonHttp
import com.memoweft.weftmate.mobile.ModelCancelled
import com.memoweft.weftmate.mobile.ModelSettings
import com.memoweft.weftmate.mobile.SseTransport
import com.memoweft.weftmate.mobile.isTransientOvernightError
import com.memoweft.weftmate.mobile.requestModelId
import com.memoweft.weftmate.mobile.supportsAutoScreenVision
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * 100% Native Embedded Streaming Phone GUI Engine inside Android M-Weft.
 * - Uses M-Weft's own active phone model via SSE streaming (line-by-line immediate execution, ~300ms TTFT)
 * - Local PhoneActionCache for 0ms / 0-token repeat hits
 * - Reuses PhoneControlEngine (Accessibility [ref] tree + Set-of-Mark vision fallback + Floating Capsule +
 *   Kill Switch + Pause/Takeover + SensitiveActionGuard + WakeLock + 5-min event wait)
 * - Unlimited steps with compact rolling history digest (works for takeout ordering AND overnight monitoring!)
 */
class StreamingPhonePilot(
    private val context: Context,
    private val http: SseTransport = JsonHttp(),
) {
    private val cache = PhoneActionCache(File(context.applicationContext.filesDir, "phone-pilot-cache.json"))
    private val tools = DeviceTools(context)
    private val activeConn = AtomicReference<HttpURLConnection?>()
    private val cancelled = AtomicBoolean(false)

    fun cancel() {
        cancelled.set(true)
        activeConn.getAndSet(null)?.disconnect()
    }

    private fun checkActive() {
        if (cancelled.get() || PhoneControlEngine.isKilled()) throw ModelCancelled()
    }

    private fun compactScreenText(tree: JSONObject): Triple<String, String, String> {
        val pkg = tree.optString("packageName").ifBlank { "unknown" }
        val nodes = tree.optJSONArray("nodes") ?: JSONArray()
        val lines = mutableListOf<String>()
        val sigParts = mutableListOf(pkg)
        for (i in 0 until nodes.length().coerceAtMost(130)) {
            val n = nodes.optJSONObject(i) ?: continue
            val ref = n.optInt("ref", 0)
            if (ref <= 0) continue
            val text = n.optString("text").trim().ifBlank { n.optString("desc").trim() }
            val cls = n.optString("class").substringAfterLast('.').ifBlank { "View" }
            val side = n.optString("side").takeIf { it.isNotBlank() }?.let { " [$it]" } ?: ""
            val flags = buildString {
                if (n.optBoolean("editable", false)) append(" 编辑框")
                else if (n.optBoolean("clickable", false)) append(" 可点")
            }
            val cx = n.optInt("cx", 0)
            val cy = n.optInt("cy", 0)
            val label = text.replace("\n", " ").replace('"', '\'').take(48)
            lines += "[$ref] $cls:\"$label\"$flags$side ($cx,$cy)"
            if (sigParts.size < 24) sigParts += "$cls:${label.take(18)}"
        }
        val sigBytes = MessageDigest.getInstance("SHA-1").digest(sigParts.joinToString("|").toByteArray(Charsets.UTF_8))
        val pageSig = "${pkg.substringAfterLast('.')}#${sigBytes.take(4).joinToString("") { "%02x".format(it) }}"
        return Triple(pkg, pageSig, if (lines.isEmpty()) "(界面元素为空)" else lines.joinToString("\n"))
    }

    private fun executeDslAction(action: PhoneDslAction, screenW: Int, screenH: Int): Pair<Boolean, String> {
        checkActive()
        return runBlocking {
            when (action.cmd) {
                "click_id" -> {
                    val id = action.args.optInt("id", 0)
                    PhoneControlEngine.tap(context, -1, -1, label = "#$id", ref = id)
                }
                "long_press_id" -> {
                    val id = action.args.optInt("id", 0)
                    PhoneControlEngine.longPress(context, -1, -1, label = "#$id", ref = id)
                }
                "type_id" -> {
                    val id = action.args.optInt("id", 0)
                    val txt = action.args.optString("text")
                    val (tapOk, tapMsg) = PhoneControlEngine.tap(context, -1, -1, label = "输入框#$id", ref = id)
                    if (!tapOk) return@runBlocking false to tapMsg
                    PhoneControlEngine.interruptibleWait(context, 300L)
                    PhoneControlEngine.typeText(context, txt, submit = false, targetRef = id)
                }
                "type" -> {
                    val txt = action.args.optString("text")
                    PhoneControlEngine.typeText(context, txt, submit = false)
                }
                "tap" -> {
                    val px = (action.args.optDouble("x", 0.5) * screenW).toInt().coerceIn(1, screenW - 1)
                    val py = (action.args.optDouble("y", 0.5) * screenH).toInt().coerceIn(1, screenH - 1)
                    PhoneControlEngine.tap(context, px, py, label = "($px,$py)")
                }
                "scroll" -> {
                    val dir = action.args.optString("direction", "down")
                    val steps = action.args.optInt("steps", 3).coerceIn(1, 8)
                    val x = screenW / 2
                    val yStart = if (dir == "down") (screenH * 0.72).toInt() else (screenH * 0.28).toInt()
                    val yEnd = if (dir == "down") (screenH * 0.26).toInt() else (screenH * 0.74).toInt()
                    var lastRes = true to "已滚动"
                    repeat(steps.coerceAtMost(3)) {
                        lastRes = PhoneControlEngine.swipe(context, x, yStart, x, yEnd, 320)
                    }
                    lastRes
                }
                "swipe" -> {
                    val x1 = (action.args.optDouble("x1", 0.5) * screenW).toInt()
                    val y1 = (action.args.optDouble("y1", 0.7) * screenH).toInt()
                    val x2 = (action.args.optDouble("x2", 0.5) * screenW).toInt()
                    val y2 = (action.args.optDouble("y2", 0.3) * screenH).toInt()
                    val ms = action.args.optInt("ms", 320)
                    PhoneControlEngine.swipe(context, x1, y1, x2, y2, ms)
                }
                "key" -> PhoneControlEngine.pressKey(context, action.args.optString("key", "back"))
                "open_app" -> {
                    val target = action.args.optString("target").trim()
                    val resolved = tools.resolveLaunchableApp(appName = target, packageName = target)
                    val pkg = resolved?.first ?: target
                    if (pkg.isBlank()) false to "未找到应用「$target」"
                    else PhoneControlEngine.launchApp(context, pkg)
                }
                "wait" -> {
                    val ms = action.args.optLong("ms", 800L)
                    PhoneControlEngine.interruptibleWait(context, ms)
                    true to "已等待 ${ms}ms"
                }
                "wait_change" -> {
                    val ms = action.args.optLong("timeoutMs", 12_000L)
                    val res = PhoneControlEngine.waitForChange(context, timeoutMs = ms)
                    val reason = res.optString("wakeReason", "timeout")
                    val notif = res.optJSONObject("newNotification")
                    val msg = when (reason) {
                        "notification" -> "收到新通知(${notif?.optString("appName")}: ${notif?.optString("title")} ${notif?.optString("text")})"
                        "user_steer" -> "收到用户实时语音插话"
                        "screen_change" -> "检测到界面变化"
                        else -> "等待 ${ms / 1000}s 暂无变化"
                    }
                    true to msg
                }
                else -> false to "不支持的动作: ${action.cmd}"
            }
        }
    }

    /**
     * Runs a multi-step phone goal via line-by-line streaming DSL with local cache and zero step limit.
     * Returns JSONObject { ok, status, message, steps, cacheHits, elapsedMs, packageName }.
     */
    fun run(
        settings: ModelSettings,
        goal: String,
        allowAutoComms: Boolean? = null,
    ): JSONObject {
        val startedAt = System.currentTimeMillis()
        val prefs = AppPreferences(context)
        if (!prefs.phoneControlEnabled()) {
            return JSONObject().put("ok", false).put("status", "denied").put("message", "手机端「启用手机自动化控机」开关未打开。")
        }

        val (hasRoot, _) = runBlocking { PermissionsCenter.probeRoot() }
        if (!PhoneControlEngine.isSessionActive) {
            PhoneControlEngine.startSession(context, goal.take(28), rootAvailable = hasRoot, allowAutoComms = allowAutoComms)
        } else if (allowAutoComms == true && prefs.autoCommsDelegateEnabled()) {
            PhoneControlEngine.setSessionAutoComms(true)
        }

        val recentHistory = ArrayDeque<String>()
        var lastError: String? = null
        var needVision = false
        var totalSteps = 0
        var cacheHits = 0
        var lastPkg = ""
        var consecutiveTransientErrors = 0
        var lastConsecutiveSig = ""
        var consecutiveActionCount = 0
        val recentPageSigs = ArrayDeque<String>()
        var stagnantRounds = 0
        var disableThinkingRejected = false
        val goalNeedsReasoning = allowAutoComms == true || Regex(
            "(回复|聊天|代聊|匹配|挑|选一件|推荐|比较|对比|分析|决定|看看哪个|怎么回|帮我写)"
        ).containsMatchIn(goal)

        try {
            PhoneControlEngine.onSteerInterrupt = {
                activeConn.get()?.disconnect()
            }
            while (true) {
                checkActive()
                PhoneControlEngine.consumeSteerInterrupt()
                val steers = PhoneControlEngine.drainLiveSteers()
                if (steers.isNotEmpty()) {
                    val s = steers.joinToString("；")
                    if (recentHistory.size >= 14) recentHistory.removeFirst()
                    recentHistory.addLast("【用户实时语音插话】：$s")
                    stagnantRounds = 0 // user gave new direction -> reset stagnation guard
                    PhoneControlEngine.updateStep(ControlPhase.Thinking, "按新指示调整")
                }

                val tree = runBlocking {
                    PhoneControlEngine.observeScreen(
                        context = context,
                        includeScreenshot = needVision,
                        returnBase64 = false,
                    )
                }
                val screenW = tree.optInt("screenWidth", 1080).coerceAtLeast(320)
                val screenH = tree.optInt("screenHeight", 2400).coerceAtLeast(480)
                val (pkg, pageSig, uiText) = compactScreenText(tree)
                lastPkg = pkg

                // Multi-step stagnation / oscillation circuit-breaker (NEVER fires for passive wait_change monitoring!)
                val lastActionWasPassive = recentHistory.lastOrNull()?.let {
                    it.startsWith("wait_change") || it.startsWith("wait ")
                } == true
                if (!lastActionWasPassive && recentPageSigs.isNotEmpty()) {
                    val tail2 = recentPageSigs.takeLast(2)
                    if (pageSig in tail2) {
                        stagnantRounds += 1
                    } else {
                        stagnantRounds = 0
                    }
                } else if (lastActionWasPassive) {
                    stagnantRounds = 0
                }
                if (recentPageSigs.size >= 8) recentPageSigs.removeFirst()
                recentPageSigs.addLast(pageSig)

                if (stagnantRounds >= 7) {
                    val stuckMsg = "我在当前页面试了好几次都没发出去（界面没变化），要我换个做法，还是你先点一下再告诉我继续？"
                    PhoneControlEngine.showAiReplyOnCapsule(context, stuckMsg, finishActiveSession = true)
                    return JSONObject()
                        .put("ok", false)
                        .put("status", "need_human")
                        .put("message", stuckMsg)
                        .put("steps", totalSteps)
                        .put("cacheHits", cacheHits)
                        .put("elapsedMs", System.currentTimeMillis() - startedAt)
                        .put("packageName", lastPkg)
                } else if (stagnantRounds == 4) {
                    lastError = (lastError?.let { "$it；" } ?: "") +
                        "警告：你已连续 $stagnantRounds 轮停留在同一页面未推进，请换截然不同的点击/输入框/vision方式；如果仍无法推进或缺少信息，请立刻输出 ask_human 询问用户！"
                }

                val shotBytes = PhoneControlEngine.consumeLastScreenshotJpeg()
                val attachVision = needVision && shotBytes != null && shotBytes.isNotEmpty() && supportsAutoScreenVision(settings)
                needVision = false

                // 1. Try 0ms / 0-token local cache on clean text states
                if (lastError == null && !attachVision && steers.isEmpty()) {
                    val cached = cache.lookup(pkg, pageSig, goal)
                    if (!cached.isNullOrEmpty()) {
                        var cacheOk = true
                        for (raw in cached) {
                            val act = runCatching { PhonePilotDsl.parseLine(raw) }.getOrNull() ?: continue
                            val (ok, msg) = executeDslAction(act, screenW, screenH)
                            if (!ok) {
                                cache.recordFailure(pkg, pageSig, goal)
                                lastError = msg
                                cacheOk = false
                                break
                            }
                            cacheHits += 1
                            totalSteps += 1
                            if (recentHistory.size >= 14) recentHistory.removeFirst()
                            recentHistory.addLast("[缓存] ${act.rawLine}")
                        }
                        if (cacheOk) continue
                    }
                }

                PhoneControlEngine.updateStep(ControlPhase.Thinking, "流式规划下一步")
                val hadErrorThisRound = lastError != null
                val histBlock = if (recentHistory.isEmpty()) "(无)" else recentHistory.joinToString("\n")
                val errBlock = lastError?.let { "\n最近执行异常：$it" }.orEmpty()
                val visionHint = if (attachVision) "\n提示：本轮已附带带红色 [ref] 编号的截屏，严禁再输出 vision，请直接输出操作指令。" else ""
                val promptText = buildString {
                    append("目标：").append(goal).append('\n')
                    append("当前应用：").append(pkg).append(" | 页面签名：").append(pageSig).append(" | 已执行步数：").append(totalSteps).append('\n')
                    append("最近步骤：\n").append(histBlock).append(errBlock).append(visionHint).append("\n\n")
                    append("当前屏幕元素（带 [id] 编号与 left对方/right自己 气泡标注）：\n").append(uiText).append("\n\n")
                    append("请直接逐行输出操作指令：")
                }
                lastError = null

                val userContent: Any = if (attachVision && shotBytes != null) {
                    val dataUri = "data:image/jpeg;base64," + Base64.encodeToString(shotBytes, Base64.NO_WRAP)
                    JSONArray()
                        .put(JSONObject().put("type", "text").put("text", promptText))
                        .put(JSONObject().put("type", "image_url").put("image_url", JSONObject().put("url", dataUri)))
                } else promptText

                val messages = JSONArray()
                    .put(JSONObject().put("role", "system").put("content", PHONE_PILOT_SYSTEM_PROMPT))
                    .put(JSONObject().put("role", "user").put("content", userContent))

                // Adaptive System 1 / System 2 thinking:
                // - Fast reflex (disable thinking on compatible servers) for clear, routine navigation steps
                // - Full thinking automatically enabled when viewing screenshots, recovering from errors/stagnation,
                //   or performing open-ended social/selection reasoning (e.g. Soul chat, picking items)
                val needsDeepThinking = attachVision || hadErrorThisRound || stagnantRounds >= 2 || goalNeedsReasoning
                val endpointLower = settings.endpoint.lowercase()
                val supportsChatTemplateKwargs = !disableThinkingRejected &&
                    !endpointLower.contains("api.openai.com") &&
                    !endpointLower.contains("api.anthropic.com") &&
                    !endpointLower.contains("api.deepseek.com")

                val payload = JSONObject()
                    .put("model", requestModelId(settings))
                    .put("messages", messages)
                    .put("stream", true)
                    .put("temperature", if (needsDeepThinking) 0.25 else 0.1)
                    .put("max_tokens", if (needsDeepThinking) 512 else 240)
                if (!needsDeepThinking && supportsChatTemplateKwargs) {
                    payload.put("chat_template_kwargs", JSONObject().put("enable_thinking", false))
                }

                val headers = if (settings.apiKey.isBlank()) emptyMap() else mapOf("Authorization" to "Bearer ${settings.apiKey}")
                val requestUrl = Endpoints.modelUrl(settings.endpoint)

                val lineBuffer = PhoneLineStreamBuffer()
                val roundActions = mutableListOf<String>()
                var terminalResult: JSONObject? = null
                var requestedVision = false
                var stopStreamNow = false

                fun handleLine(rawLine: String) {
                    if (stopStreamNow) return
                    val act = try {
                        PhonePilotDsl.parseLine(rawLine)
                    } catch (_: Exception) {
                        return
                    } ?: return

                    when (act.cmd) {
                        "done" -> {
                            if (roundActions.isNotEmpty()) {
                                stopStreamNow = true
                                activeConn.get()?.disconnect()
                                return
                            }
                            val msg = act.args.optString("msg", "任务已完成")
                            PhoneControlEngine.showAiReplyOnCapsule(context, msg, finishActiveSession = true)
                            terminalResult = JSONObject()
                                .put("ok", true)
                                .put("status", "done")
                                .put("message", msg)
                                .put("steps", totalSteps)
                                .put("cacheHits", cacheHits)
                                .put("elapsedMs", System.currentTimeMillis() - startedAt)
                                .put("packageName", lastPkg)
                            stopStreamNow = true
                            activeConn.get()?.disconnect()
                            return
                        }
                        "ask_human" -> {
                            val msg = act.args.optString("msg", "需要你确认或接管")
                            PhoneControlEngine.showAiReplyOnCapsule(context, msg, finishActiveSession = true)
                            terminalResult = JSONObject()
                                .put("ok", false)
                                .put("status", "need_human")
                                .put("message", msg)
                                .put("steps", totalSteps)
                                .put("cacheHits", cacheHits)
                                .put("elapsedMs", System.currentTimeMillis() - startedAt)
                                .put("packageName", lastPkg)
                            stopStreamNow = true
                            activeConn.get()?.disconnect()
                            return
                        }
                        "vision" -> {
                            if (!attachVision) requestedVision = true
                            stopStreamNow = true
                            activeConn.get()?.disconnect()
                            return
                        }
                    }

                    // Active gesture anti-stuck nudge (never blocks wait / wait_change overnight loops!)
                    val isPassive = act.cmd in setOf("wait", "wait_change")
                    if (!isPassive) {
                        val sig = "$pageSig|${act.rawLine}"
                        if (sig == lastConsecutiveSig) consecutiveActionCount += 1
                        else {
                            lastConsecutiveSig = sig
                            consecutiveActionCount = 1
                        }
                        if (consecutiveActionCount > 5) {
                            lastError = "已在同一页面连续执行 ${act.rawLine} 多次无变化，请换滑动/返回/vision或询问用户"
                            stopStreamNow = true
                            activeConn.get()?.disconnect()
                            return
                        }
                    }

                    val (ok, msg) = executeDslAction(act, screenW, screenH)
                    if (!ok) {
                        lastError = msg
                        if (recentHistory.size >= 14) recentHistory.removeFirst()
                        recentHistory.addLast("[失败] ${act.rawLine}: $msg")
                        stopStreamNow = true
                        activeConn.get()?.disconnect()
                        return
                    }
                    totalSteps += 1
                    roundActions += act.rawLine
                    if (recentHistory.size >= 14) recentHistory.removeFirst()
                    recentHistory.addLast("${act.rawLine} -> ${msg.take(36)}")
                }

                try {
                    val fullJson = http.streamRequest(requestUrl, payload, headers, activeConn, 180_000) { dataStr ->
                        if (stopStreamNow) return@streamRequest
                        val trimmed = dataStr.trim()
                        if (trimmed.isEmpty() || trimmed == "[DONE]") return@streamRequest
                        val event = runCatching { JSONObject(trimmed) }.getOrNull() ?: return@streamRequest
                        val choices = event.optJSONArray("choices") ?: return@streamRequest
                        if (choices.length() == 0) return@streamRequest
                        val choice = choices.getJSONObject(0)
                        val delta = choice.optJSONObject("delta")?.optString("content", "")
                            ?: choice.optJSONObject("message")?.optString("content", "")
                            ?: ""
                        if (delta.isNotEmpty()) {
                            for (ln in lineBuffer.feed(delta)) {
                                handleLine(ln)
                                if (stopStreamNow) break
                            }
                        }
                    }
                    if (!stopStreamNow && fullJson != null) {
                        val content = fullJson.optJSONArray("choices")?.optJSONObject(0)
                            ?.optJSONObject("message")?.optString("content", "").orEmpty()
                        if (content.isNotEmpty()) {
                            for (ln in lineBuffer.feed(content)) {
                                handleLine(ln)
                                if (stopStreamNow) break
                            }
                        }
                    }
                    if (!stopStreamNow) {
                        for (ln in lineBuffer.flush()) {
                            handleLine(ln)
                            if (stopStreamNow) break
                        }
                    }
                    consecutiveTransientErrors = 0
                } catch (err: Exception) {
                    if (terminalResult != null || requestedVision || stopStreamNow) {
                        // Intentional early disconnect after executing/finishing
                    } else if (PhoneControlEngine.consumeSteerInterrupt() && !cancelled.get() && !PhoneControlEngine.isKilled()) {
                        // User sent a mid-stream steer instruction: abort stale LLM stream & re-plan immediately!
                        continue
                    } else if (err is ModelCancelled || cancelled.get() || PhoneControlEngine.isKilled()) {
                        throw ModelCancelled()
                    } else if (!disableThinkingRejected && payload.has("chat_template_kwargs") &&
                        (err.message?.contains("400") == true || err.message?.contains("422") == true)
                    ) {
                        disableThinkingRejected = true
                        continue
                    } else if (isTransientOvernightError(err) && consecutiveTransientErrors < 12) {
                        consecutiveTransientErrors += 1
                        val waitSec = minOf(30, 3 * (1 shl minOf(consecutiveTransientErrors - 1, 4)))
                        PhoneControlEngine.updateStep(ControlPhase.Observing, "网络波动，${waitSec}s 后自动重试 ($consecutiveTransientErrors/12)")
                        runBlocking { PhoneControlEngine.interruptibleWait(context, waitSec * 1000L) }
                        continue
                    } else {
                        throw err
                    }
                }

                terminalResult?.let { return it }
                if (requestedVision) {
                    needVision = true
                    continue
                }
                if (roundActions.isNotEmpty() && lastError == null && roundActions.none { it.startsWith("wait_change") }) {
                    cache.recordSuccess(pkg, pageSig, goal, roundActions)
                } else if (roundActions.isEmpty() && lastError == null) {
                    if (!attachVision) {
                        needVision = true
                    } else {
                        val fallbackMsg = "未能识别下一步操作，请告诉我如何继续"
                        PhoneControlEngine.showAiReplyOnCapsule(context, fallbackMsg, finishActiveSession = true)
                        return JSONObject()
                            .put("ok", false)
                            .put("status", "need_human")
                            .put("message", fallbackMsg)
                            .put("steps", totalSteps)
                            .put("elapsedMs", System.currentTimeMillis() - startedAt)
                    }
                }
            }
        } catch (_: ModelCancelled) {
            PhoneControlEngine.finishSession(context, "已停止", failed = true)
            return JSONObject()
                .put("ok", false)
                .put("status", "stopped")
                .put("message", "已停止执行")
                .put("steps", totalSteps)
                .put("elapsedMs", System.currentTimeMillis() - startedAt)
        } catch (err: Exception) {
            PhoneControlEngine.finishSession(context, "执行中断", failed = true)
            return JSONObject()
                .put("ok", false)
                .put("status", "error")
                .put("message", err.message ?: "流式控机异常")
                .put("steps", totalSteps)
                .put("elapsedMs", System.currentTimeMillis() - startedAt)
        } finally {
            PhoneControlEngine.onSteerInterrupt = null
        }
    }

    companion object {
        private val PHONE_PILOT_SYSTEM_PROMPT = """
你是内嵌在手机 M-Weft（织忆）里的极速流式控机引擎（无步数上限、支持整夜监控）。根据当前屏幕精简控件树、历史步骤和用户目标，直接逐行输出下一步或同页连续操作指令。

规则：
1. 每行只能输出一条合法指令，严禁输出思考过程、解释文字、序号或 Markdown 代码块。
2. 同页连续动作可一次连发（如搜索框 `type_id 3 "蜜雪冰城"` 紧跟 `click_id 5` 或 `key ENTER`）；但微信/QQ/Soul 等聊天界面按 `key enter` 只会换行不会发送，必须先 `type_id` 输入文字，等下一轮界面出现绿色「发送」按钮后再 `click_id` 点击「发送」！触发切页/打开应用/等待消息的指令后立即停止，等新界面状态。
3. 优先用编号指令（`click_id` / `long_press_id` / `type_id`，编号来自 `[id]`）；寻找特定目标（联系人、商品、歌曲、设置项等）时，当前屏直接看得到就直接点；当前屏没看到且页面存在搜索入口（搜索框/放大镜图标），优先走搜索直达，不要盲目长距离翻页。列表为空或缺少纯图形图标时输出一行 `vision`（本轮已附带截屏时严禁再输出 `vision`）。
4. 聊天界面控件带 `[left]`（对方消息）与 `[right]`（自己消息）；等待对方回复或整夜值守监控时输出 `wait_change 60000`（最长 300000ms=5分钟，屏幕变化、新系统通知或用户语音插话会立刻唤醒）。
5. 遇到支付、转账、删除确认、验证码，或缺少关键偏好（选哪家店/口味/糖度/地址/不确定发给谁或发什么内容），或同一界面连续 2~3 次操作没有变化时，不要硬试打转，立刻输出一行 `ask_human "简短清晰的问题"`（会直接显示在悬浮胶囊里让用户语音回答）！
6. 严禁在执行动作的同一轮输出 `done`；必须等下一轮看到真实达成后的界面，再单独输出一行 `done "1-2句简洁结果"`。

可用指令：
open_app "<应用名>"
click_id <id>
long_press_id <id>
type_id <id> "<text>"
type "<text>"
tap <0.0~1.0> <0.0~1.0>
scroll <up|down> <steps>
swipe <x1> <y1> <x2> <y2> <ms>
key <back|home|recents|enter>
wait <ms>
wait_change <timeoutMs>
vision
done "<简短结果>"
ask_human "<简短问题或原因>"
""".trimIndent()
    }
}
