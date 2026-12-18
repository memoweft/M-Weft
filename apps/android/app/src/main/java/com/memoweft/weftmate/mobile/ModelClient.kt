package com.memoweft.weftmate.mobile

import android.content.Context
import android.util.Base64
import com.memoweft.weftmate.mobile.core.AppPreferences
import com.memoweft.weftmate.mobile.core.ControlPhase
import com.memoweft.weftmate.mobile.core.PhoneControlEngine
import com.memoweft.weftmate.mobile.core.SensitiveActionGuard
import com.memoweft.weftmate.mobile.core.StreamingPhonePilot
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.UUID
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class ModelCancelled(val partialText: String = "") : Exception()
class ModelNotCompleted(val partialText: String, val code: String) : Exception(code)
class ModelLimitReached : Exception()

/** Only Xiaomi's official API uses this case-insensitive MiMo model naming scheme. */
internal fun officialXiaomiChatEndpoint(settings: ModelSettings): Boolean {
    val url = URL(Endpoints.modelUrl(settings.endpoint))
    return url.protocol == "https" && url.host.equals("api.xiaomimimo.com", ignoreCase = true) &&
        (url.port == -1 || url.port == 443) && url.path == "/v1/chat/completions"
}

/** Catalog filtering is limited to known non-chat MiMo families on the official provider. */
internal fun isChatCatalogModel(settings: ModelSettings, modelId: String): Boolean {
    if (!officialXiaomiChatEndpoint(settings)) return true
    val id = modelId.lowercase(Locale.ROOT)
    return id != "mimo-v2.5-asr" && !Regex("mimo-v2\\.5-tts(?:-[a-z0-9]+)*").matches(id)
}

internal fun requestModelId(settings: ModelSettings): String {
    val mimoId = Regex("mimo-v[0-9]+(?:\\.[0-9]+)*-[a-z0-9]+(?:-[a-z0-9]+)*", RegexOption.IGNORE_CASE)
    return if (officialXiaomiChatEndpoint(settings) && mimoId.matches(settings.modelId))
        settings.modelId.lowercase(Locale.ROOT) else settings.modelId
}

internal fun supportsAttachmentImage(settings: ModelSettings): Boolean {
    return !officialXiaomiChatEndpoint(settings) || requestModelId(settings) == "mimo-v2.6-flash"
}

/** Strict check for auto-injecting screen vision images (avoid sending image_url to text-only models like deepseek-chat). */
internal fun supportsAutoScreenVision(settings: ModelSettings): Boolean {
    if (!supportsAttachmentImage(settings)) return false
    val id = requestModelId(settings).lowercase(Locale.ROOT)
    if (Regex("(?:deepseek-chat|deepseek-reasoner|deepseek-v3|deepseek-r1)").containsMatchIn(id) &&
        !id.contains("vl") && !id.contains("vision")
    ) return false
    return Regex("(?:vl|vision|gpt-4o|gpt-4\\.1|gpt-5|gemini|claude-3|claude-4|qwen3|qwen4|mimo-v2\\.6|multimodal|pixtral|llava|internvl|minicpm-v)").containsMatchIn(id)
}

/**
 * Rolling context compaction for long-horizon / overnight phone automation loops:
 * keeps system prompt + original conversation history [0 until baseCount], inserts a compact progress checkpoint,
 * and preserves the most recent ~keepTail messages starting cleanly at a non-tool boundary so tool_call pairs stay valid.
 */
internal fun compactLoopMessages(
    messages: JSONArray,
    baseCount: Int,
    totalSteps: Int,
    recentDigest: List<String>,
    keepTail: Int = 16,
): JSONArray {
    val safeBase = baseCount.coerceIn(1, messages.length())
    if (messages.length() <= safeBase + keepTail + 4) return messages

    var tailStart = (messages.length() - keepTail).coerceAtLeast(safeBase)
    // Walk forward past any leading tool messages so we never orphan a tool result from its assistant(tool_calls) message.
    while (tailStart < messages.length()) {
        val role = messages.optJSONObject(tailStart)?.optString("role")
        if (role == "tool") {
            tailStart++
        } else {
            break
        }
    }
    if (tailStart <= safeBase + 1) return messages

    val compacted = JSONArray()
    for (i in 0 until safeBase) {
        compacted.put(messages.get(i))
    }
    val digestText = if (recentDigest.isEmpty()) "持续监控与执行中" else recentDigest.takeLast(12).joinToString(" → ")
    val checkpoint = "【长程任务自动记忆压缩 · 已累计执行 $totalSteps 步，旧步骤详情已折叠以保持上下文轻盈。最近关键动作：$digestText。请牢记最初的用户目标，继续执行或持续调用 phone_wait_for_change 监控，直到达成目标或用户急停。】"
    compacted.put(JSONObject().put("role", "user").put("content", checkpoint))
    for (i in tailStart until messages.length()) {
        compacted.put(messages.get(i))
    }
    return compacted
}

internal fun isTransientOvernightError(error: Throwable): Boolean = when (error) {
    is IOException -> true
    is ApiFailure -> error.status in setOf(408, 429, 500, 502, 503, 504) || error.safeCode == "MODEL_EMPTY_REPLY"
    else -> false
}

/** Phone-owned model loop. A provider decides language; the tool set alone defines executable power. */
class ModelClient(private val appContext: Context, private val http: JsonTransport = JsonHttp(),
    private val tools: DeviceToolExecutor = DeviceTools(appContext)) {
    private val cancelled = AtomicBoolean(false)
    private val active = AtomicReference<HttpURLConnection?>()
    private val activePilot = AtomicReference<StreamingPhonePilot?>()

    fun cancel() {
        cancelled.set(true)
        active.getAndSet(null)?.disconnect()
        activePilot.getAndSet(null)?.cancel()
    }

    private fun checkActive() { if (cancelled.get()) throw ModelCancelled() }

    private fun checkFinish(reason: String?, message: JSONObject) {
        val partial = if (message.isNull("content")) "" else message.optString("content", "")
        when (reason) {
            null, "", "stop" -> return // Some older compatible providers omit finish_reason.
            "tool_calls" -> if ((message.optJSONArray("tool_calls")?.length() ?: 0) > 0) return
                else throw ModelNotCompleted(partial, "MODEL_FINISH_UNKNOWN")
            "length" -> throw ModelNotCompleted(partial, "MODEL_OUTPUT_LIMIT")
            "content_filter" -> throw ModelNotCompleted(partial, "MODEL_CONTENT_FILTERED")
            else -> throw ModelNotCompleted(partial, "MODEL_FINISH_UNKNOWN")
        }
    }

    fun complete(settings: ModelSettings, history: List<LocalMessage>,
        receipt: (String, String, String, String) -> Unit,
        contextOmitted: (Int) -> Unit = {},
        onProgress: (String) -> Unit = {}, onPhase: (String) -> Unit = {},
        attachments: List<ChatAttachment> = emptyList(), attachmentStore: AttachmentStore? = null,
        onRequestStart: (String, String) -> Unit = { _, _ -> },
        onReasoning: (String) -> Unit = {},
        thinkingEffort: String = ""): String {
        if (attachments.isNotEmpty() && attachmentStore == null) throw ApiFailure(400, "ATTACHMENT_INVALID")
        if (attachments.any { it.kind == "image" } && !supportsAttachmentImage(settings))
            throw ApiFailure(415, "MODEL_IMAGE_UNSUPPORTED")
        var messages = JSONArray().put(JSONObject().put("role", "system").put("content",
            "你是手机上的 M-Weft（织忆）自主控机与长程监控智能体（内置极速流式控机引擎、无步数上限、自动压缩长程记忆、支持整夜值守）。你可以按需查询定位、健康摘要、系统通知、最新验证码，并可在用户要求操控手机（如打开美团点外卖、网易云放歌、微信自动回复消息、去 Soul 匹配聊天、整夜监控某应用/消息）时直接操控手机。规范：1) 遇到完整的多步手机操作目标（如点外卖、打开某软件并搜索播放、微信代聊、Soul 匹配聊天、整夜值守），优先一步调用 `phone_pilot_run(goal, autoComms)` 交给内置极速流式控机引擎连续跑完（速度比逐轮工具调用快 5~10 倍且支持本地路径缓存）；2) 仅做单步查看或精细微调时用 phone_launch_app / phone_observe_screen / phone_tap / phone_swipe / phone_type_text / phone_press_key / phone_wait_for_change；3) 微信/Soul 自动回复或匹配聊天且用户明确授权时，传 autoComms=true；支付/转账/删除永远受二次确认保护；被用户急停时立即停止；4) 最终回复或向用户提问时简洁自然（1-2 句），方便直接显示在顶部悬浮胶囊里。"))
        val prefs = AppPreferences(appContext)
        val serviceCtx = settings.serviceId?.let { prefs.phoneServiceContextTokens(it) } ?: 0
        val contextTokens = (if (serviceCtx > 0) serviceCtx else prefs.phoneContextTokens()).coerceIn(8_192, 512_000)
        // ~2.8 bytes per token budget for mixed CJK/English text, capped safely within mobile memory
        val maxContextBytes = (contextTokens.toLong() * 3L).coerceIn(48_000L, 1_536_000L).toInt()
        val maxMessages = prefs.phoneMaxContextMessages().let { if (it <= 0) 200 else it }
        val maxOutputTokens = prefs.phoneMaxOutputTokens()
        val temperature = prefs.phoneTemperature()

        val selected = mutableListOf<LocalMessage>()
        var contextBytes = 0
        for (message in history.asReversed()) {
            val size = message.text.toByteArray(Charsets.UTF_8).size + 100
            if (selected.isEmpty() && size > maxContextBytes) throw ApiFailure(413, "MODEL_CONTEXT_TOO_LARGE")
            if (selected.size >= maxMessages || contextBytes + size > maxContextBytes) break
            selected += message
            contextBytes += size
        }
        contextOmitted(history.size - selected.size)
        for (message in selected.asReversed()) {
            val content: Any = if (message.id == history.lastOrNull()?.id && attachments.isNotEmpty()) {
                val parts = attachments.filter { it.kind == "file" }.map {
                    "文件：${it.name}\n${attachmentStore!!.text(it)}"
                }
                val textContent = (listOf(message.text) + parts).joinToString("\n\n")
                if (attachments.none { it.kind == "image" }) textContent else {
                    val blocks = JSONArray().put(JSONObject().put("type", "text").put("text", textContent))
                    for (attachment in attachments.filter { it.kind == "image" })
                        blocks.put(JSONObject().put("type", "image_url")
                            .put("image_url", JSONObject().put("url", attachmentStore!!.dataUri(attachment))))
                    blocks
                }
            } else message.text
            messages.put(JSONObject().put("role", message.role).put("content", content))
        }
        val latestUserText = history.lastOrNull { it.role == "user" }?.text.orEmpty()
        if (prefs.autoCommsDelegateEnabled() && SensitiveActionGuard.isAutoChatAuthorized(latestUserText)) {
            PhoneControlEngine.setSessionAutoComms(true)
        }
        val baseMessageCount = messages.length()
        val seen = mutableMapOf<String, Int>()
        val dispatched = mutableSetOf<String>()
        var lastConsecutiveSig = ""
        var consecutiveCount = 0
        var totalToolSteps = 0
        var consecutiveTransientErrors = 0
        val recentActionDigest = ArrayDeque<String>()
        val timeFmt = SimpleDateFormat("HH:mm:ss", Locale.US)
        val activeGestureTools = setOf("phone_tap", "phone_long_press", "phone_swipe", "phone_type_text", "phone_press_key")
        val repeatableMonitorTools = setOf("read_recent_notifications", "get_latest_verification_code", "get_current_location", "get_health_summary")
        val definitions = toolDefinitions()
        var injectedVisionScreens = 0
        var thinkingParamRejected = false
        val normalizedEffort = thinkingEffort.trim().lowercase(Locale.ROOT)
        val endpointLower = settings.endpoint.lowercase(Locale.ROOT)
        fun applyThinkingParams(target: JSONObject) {
            if (thinkingParamRejected || normalizedEffort.isEmpty()) return
            val isOpenAiOrRouter = endpointLower.contains("api.openai.com") || endpointLower.contains("openrouter.ai")
            val isDeepSeek = endpointLower.contains("api.deepseek.com")
            when (normalizedEffort) {
                "low", "medium", "high" -> {
                    if (isOpenAiOrRouter) {
                        target.put("reasoning_effort", normalizedEffort)
                    } else if (!isDeepSeek) {
                        target.put("chat_template_kwargs", JSONObject().put("enable_thinking", true))
                    }
                }
                "off" -> {
                    if (!isOpenAiOrRouter && !isDeepSeek) {
                        target.put("chat_template_kwargs", JSONObject().put("enable_thinking", false))
                    }
                }
            }
        }
        try {
            while (true) {
                checkActive()
                if (PhoneControlEngine.isSessionActive) {
                    if (PhoneControlEngine.isKilled()) throw ModelCancelled()
                    val steers = PhoneControlEngine.drainLiveSteers()
                    if (steers.isNotEmpty()) {
                        val combinedSteer = steers.joinToString("；")
                        messages.put(JSONObject().put("role", "user").put("content", "【用户实时语音插话指示，请立刻按此调整】：$combinedSteer"))
                        PhoneControlEngine.updateStep(ControlPhase.Thinking, "按新指示调整")
                    } else {
                        PhoneControlEngine.updateStep(ControlPhase.Thinking, "规划下一步操作")
                    }
                }
                // Automatic rolling compaction so overnight / 500+ step runs stay flat in memory & tokens
                if (messages.length() > baseMessageCount + 36) {
                    messages = compactLoopMessages(
                        messages = messages,
                        baseCount = baseMessageCount,
                        totalSteps = totalToolSteps,
                        recentDigest = recentActionDigest.toList(),
                        keepTail = 16,
                    )
                }
                var payload = JSONObject().put("model", requestModelId(settings)).put("messages", messages)
                    .put("stream", http is SseTransport).put("tools", definitions).put("tool_choice", "auto")
                if (maxOutputTokens > 0) payload.put("max_tokens", maxOutputTokens)
                if (temperature >= 0f) payload.put("temperature", temperature.toDouble())
                applyThinkingParams(payload)
                val hasImageBlock = attachments.any { it.kind == "image" } || injectedVisionScreens > 0
                val payloadLimit = if (hasImageBlock) 14 * 1024 * 1024 else maxOf(1_024 * 1024, maxContextBytes + 512 * 1024)
                val softBudget = (maxContextBytes * 65L / 100L).toInt().coerceAtLeast(36_000)
                if (totalToolSteps > 0 && payload.toString().toByteArray(Charsets.UTF_8).size > softBudget) {
                    messages = compactLoopMessages(
                        messages = messages,
                        baseCount = baseMessageCount,
                        totalSteps = totalToolSteps,
                        recentDigest = recentActionDigest.toList(),
                        keepTail = 10,
                    )
                    payload = JSONObject().put("model", requestModelId(settings)).put("messages", messages)
                        .put("stream", http is SseTransport).put("tools", definitions).put("tool_choice", "auto")
                    if (maxOutputTokens > 0) payload.put("max_tokens", maxOutputTokens)
                    if (temperature >= 0f) payload.put("temperature", temperature.toDouble())
                    applyThinkingParams(payload)
                }
                if (payload.toString().toByteArray(Charsets.UTF_8).size > payloadLimit)
                    throw ApiFailure(413, if (attachments.any { it.kind == "image" })
                        "ATTACHMENT_TOO_LARGE" else "MODEL_CONTEXT_TOO_LARGE")
                val headers = if (settings.apiKey.isBlank()) emptyMap() else mapOf("Authorization" to "Bearer ${settings.apiKey}")
                onPhase("waiting")
                val requestUrl = Endpoints.modelUrl(settings.endpoint)
                onRequestStart(requestUrl, payload.getString("model"))
                val responsePair = try {
                    if (http is SseTransport) {
                        val collector = SseMessageCollector(onProgress, onPhase, onReasoning)
                        try {
                            val full = http.streamRequest(requestUrl, payload, headers,
                                active, 300_000, collector::accept)
                            if (cancelled.get()) throw ModelCancelled(collector.partialText)
                            if (full != null) {
                                val choice = full.getJSONArray("choices").getJSONObject(0)
                                val msg = choice.getJSONObject("message")
                                val nonStreamReasoning = msg.optString("reasoning_content").ifBlank { msg.optString("reasoning") }
                                if (nonStreamReasoning.isNotBlank()) onReasoning(nonStreamReasoning)
                                msg to (if (choice.isNull("finish_reason")) null else
                                    choice.optString("finish_reason").takeIf { it.isNotEmpty() })
                            } else collector.message() to collector.finishReason
                        } catch (error: Exception) {
                            if (cancelled.get() || error is ModelCancelled) throw ModelCancelled(collector.partialText)
                            throw error
                        }
                    } else {
                        val reply = try { http.request(requestUrl, "POST", payload, headers, active, 300_000).body }
                            catch (error: Exception) { checkActive(); throw error }
                        val choice = reply.getJSONArray("choices").getJSONObject(0)
                        val msg = choice.getJSONObject("message")
                        val nonStreamReasoning = msg.optString("reasoning_content").ifBlank { msg.optString("reasoning") }
                        if (nonStreamReasoning.isNotBlank()) onReasoning(nonStreamReasoning)
                        msg to (if (choice.isNull("finish_reason")) null else
                            choice.optString("finish_reason").takeIf { it.isNotEmpty() })
                    }
                } catch (err: Exception) {
                    if (err is ModelCancelled || cancelled.get() || PhoneControlEngine.isKilled()) throw err
                    if (!thinkingParamRejected && (payload.has("chat_template_kwargs") || payload.has("reasoning_effort")) &&
                        err is ApiFailure && err.status in setOf(400, 422)
                    ) {
                        thinkingParamRejected = true
                        continue
                    }
                    val canRetryOvernight = (PhoneControlEngine.isSessionActive || totalToolSteps > 0) &&
                        isTransientOvernightError(err) && consecutiveTransientErrors < 12
                    if (!canRetryOvernight) throw err
                    consecutiveTransientErrors += 1
                    val waitSec = minOf(30, 3 * (1 shl minOf(consecutiveTransientErrors - 1, 4)))
                    if (PhoneControlEngine.isSessionActive) {
                        PhoneControlEngine.updateStep(ControlPhase.Observing, "网络波动，${waitSec}s 后自动重试 ($consecutiveTransientErrors/12)")
                    }
                    val sleepDeadline = System.currentTimeMillis() + waitSec * 1000L
                    while (System.currentTimeMillis() < sleepDeadline) {
                        checkActive()
                        if (PhoneControlEngine.isKilled()) throw ModelCancelled()
                        Thread.sleep(200)
                    }
                    continue
                }
                consecutiveTransientErrors = 0
                val (answer, finishReason) = responsePair
                checkActive()
                checkFinish(finishReason, answer)
                val calls = answer.optJSONArray("tool_calls")
                if (calls == null || calls.length() == 0) {
                    val text = (if (answer.isNull("content")) "" else answer.optString("content", "")).trim()
                    if (text.isBlank()) {
                        if ((PhoneControlEngine.isSessionActive || totalToolSteps > 0) && consecutiveTransientErrors < 6) {
                            consecutiveTransientErrors += 1
                            Thread.sleep(2000)
                            continue
                        }
                        throw ApiFailure(502, "MODEL_EMPTY_REPLY")
                    }
                    if (text.length > 16_384) throw ModelNotCompleted(text.take(16_384), "MODEL_OUTPUT_LIMIT")
                    if (PhoneControlEngine.isSessionActive) {
                        PhoneControlEngine.showAiReplyOnCapsule(appContext, text, finishActiveSession = true)
                    } else if (FloatingCapsuleService.isShowing) {
                        PhoneControlEngine.showAiReplyOnCapsule(appContext, text, finishActiveSession = false)
                    }
                    onProgress(text)
                    return text
                }
                if (calls.length() > 12) throw ModelLimitReached()
                messages.put(answer)
                for (index in 0 until calls.length()) {
                    checkActive()
                    val call = calls.getJSONObject(index)
                    val providerId = call.optString("id")
                    if (providerId.isBlank() || providerId.length > 128) throw ApiFailure(502, "MODEL_TOOL_CALL_INVALID")
                    val function = call.getJSONObject("function")
                    val name = function.getString("name")
                    val args = try { JSONObject(function.optString("arguments", "{}")) }
                        catch (_: Exception) { throw ApiFailure(502, "MODEL_TOOL_CALL_INVALID") }
                    val signature = "$name|${args}"
                    if (signature == lastConsecutiveSig) {
                        consecutiveCount += 1
                    } else {
                        lastConsecutiveSig = signature
                        consecutiveCount = 1
                    }
                    val isPhoneTool = name.startsWith("phone_")
                    val isMonitorTool = name in repeatableMonitorTools
                    val localCallId = "tool-${UUID.randomUUID()}"
                    val result = if (name == "phone_pilot_run") {
                        val pilotGoal = args.optString("goal").trim().ifBlank { latestUserText }
                        val allowComms = if (args.has("autoComms")) args.optBoolean("autoComms", false) else null
                        val pilot = StreamingPhonePilot(appContext, if (http is SseTransport) http else JsonHttp())
                        activePilot.set(pilot)
                        try {
                            val resJson = pilot.run(settings, pilotGoal, allowAutoComms = allowComms)
                            val ok = resJson.optBoolean("ok", false)
                            val summary = resJson.optString("message", if (ok) "已完成" else "未完成")
                            ToolResult(if (ok) "observed" else "failed", summary, resJson)
                        } finally {
                            activePilot.compareAndSet(pilot, null)
                        }
                    } else if (name in activeGestureTools && consecutiveCount > 6) {
                        // Only nudge active gestures stuck in an identical loop; passive waits/monitors run freely overnight.
                        ToolResult(
                            "observed",
                            "连续多次相同操作无变化，提示模型换策略",
                            JSONObject()
                                .put("ok", false)
                                .put("stuckHint", "你已连续 $consecutiveCount 次执行完全相同的 $name，界面可能没有变化。请尝试滑动、返回、重新 observe_screen，或简短询问用户。"),
                        )
                    } else if (!isPhoneTool && !isMonitorTool) {
                        val count = (seen[signature] ?: 0) + 1
                        seen[signature] = count
                        if (count > 8 || signature in dispatched) {
                            ToolResult(
                                "observed",
                                "重复调用已忽略",
                                JSONObject().put("ok", false).put("note", "该操作已执行过，无需重复调用。"),
                            )
                        } else {
                            try { tools.execute(name, args) }
                            catch (error: ModelCancelled) { throw ModelCancelled(answer.optString("content", "")) }
                        }
                    } else {
                        try { tools.execute(name, args) }
                        catch (error: ModelCancelled) { throw ModelCancelled(answer.optString("content", "")) }
                    }
                    totalToolSteps += 1
                    if (recentActionDigest.size >= 24) recentActionDigest.removeFirst()
                    recentActionDigest.addLast("[${timeFmt.format(Date())}] $name:${result.summary.take(28)}")
                    receipt(localCallId, name, result.status, result.summary)
                    if (result.status == "dispatched" && !isPhoneTool && !isMonitorTool) dispatched += signature
                    messages.put(JSONObject().put("role", "tool").put("tool_call_id", providerId)
                        .put("content", result.result.toString()))
                    // Prune older observe_screen JSON blobs so multi-step sessions never blow context budget
                    if (name in setOf("phone_observe_screen", "phone_wait_for_change")) {
                        var obsSeen = 0
                        for (mIdx in (messages.length() - 1) downTo 1) {
                            val mObj = messages.optJSONObject(mIdx) ?: continue
                            if (mObj.optString("role") == "tool") {
                                val c = mObj.optString("content")
                                if (c.contains("\"nodes\":[") && c.length > 2400) {
                                    obsSeen++
                                    if (obsSeen > 2) {
                                        mObj.put("content", "{\"ok\":true,\"note\":\"[历史屏幕节点树已折叠以节省上下文]\"}")
                                    }
                                }
                            }
                        }
                    }
                    // Attach Set-of-Mark annotated screenshot ONLY for vision-capable models, keeping only the latest 1 image
                    if (name in setOf("phone_observe_screen", "phone_wait_for_change")) {
                        val shotBytes = PhoneControlEngine.consumeLastScreenshotJpeg()
                        if (shotBytes != null && shotBytes.isNotEmpty() && supportsAutoScreenVision(settings)) {
                            // Strip previous injected screenshot blocks so payload stays tiny
                            for (mIdx in 1 until messages.length()) {
                                val mObj = messages.optJSONObject(mIdx) ?: continue
                                if (mObj.optString("role") == "user" && mObj.optJSONArray("content") != null) {
                                    val arr = mObj.optJSONArray("content")
                                    if (arr != null && arr.toString().contains("编号标注的截图")) {
                                        mObj.put("content", "[上一帧屏幕截图已省略]")
                                    }
                                }
                            }
                            injectedVisionScreens += 1
                            val dataUri = "data:image/jpeg;base64," + Base64.encodeToString(shotBytes, Base64.NO_WRAP)
                            val blocks = JSONArray()
                                .put(JSONObject().put("type", "text").put("text", "这是当前手机屏幕带 [ref] 编号标注的截图，请结合上面的控件树决定下一步（点击优先传 ref 或精确坐标）。"))
                                .put(JSONObject().put("type", "image_url").put("image_url", JSONObject().put("url", dataUri)))
                            messages.put(JSONObject().put("role", "user").put("content", blocks))
                        }
                    }
                }
            }
        } catch (cancelledErr: ModelCancelled) {
            if (PhoneControlEngine.isSessionActive) {
                PhoneControlEngine.finishSession(appContext, "已停止", failed = true)
            }
            throw cancelledErr
        } catch (err: Exception) {
            if (PhoneControlEngine.isSessionActive) {
                PhoneControlEngine.finishSession(appContext, "执行中断", failed = true)
            }
            throw err
        }
    }

    private fun toolDefinitions(): JSONArray {
        fun tool(name: String, description: String, properties: JSONObject = JSONObject(), required: JSONArray = JSONArray()) =
            JSONObject().put("type", "function").put("function", JSONObject().put("name", name)
                .put("description", description).put("parameters", JSONObject().put("type", "object")
                    .put("properties", properties).put("required", required).put("additionalProperties", false)))
        return JSONArray()
            .put(tool("list_launchable_apps", "列出这台手机当前可启动的应用，只在需要选择应用时使用"))
            .put(tool("open_app", "请求Android打开指定已安装应用",
                JSONObject().put("packageName", JSONObject().put("type", "string")), JSONArray().put("packageName")))
            .put(tool("open_settings", "请求Android打开系统设置"))
            .put(tool("get_current_location", "按需获取用户手机当前位置与反地理编码地址"))
            .put(tool("get_health_summary", "读取手机 Health Connect 最近的步数、睡眠、心率、血氧和运动摘要",
                JSONObject().put("days", JSONObject().put("type", "integer").put("description", "最近天数，1到14，默认3"))))
            .put(tool("read_recent_notifications", "检索手机本地捕获的系统通知（如快递进度、微信/钉钉消息、系统提醒）",
                JSONObject()
                    .put("query", JSONObject().put("type", "string").put("description", "可选关键词"))
                    .put("category", JSONObject().put("type", "string").put("description", "可选分类：otp/delivery/chat/general"))
                    .put("limit", JSONObject().put("type", "integer").put("description", "返回条数，默认15"))))
            .put(tool("get_latest_verification_code", "获取最近15分钟内收到的短信或App验证码"))
            .put(tool("phone_pilot_run", "调用手机内置极速流式控机引擎（逐行流式连发 + 路径缓存 + 无步数上限 + 5分钟事件等待），一次性高速完成多步手机操作或整夜监控（推荐用于点外卖、放歌、微信自动回复、Soul 匹配聊天等）",
                JSONObject()
                    .put("goal", JSONObject().put("type", "string").put("description", "清晰具体的手机操作目标，包含应用名、搜索词、糖度/冰度、回复风格或监控条件"))
                    .put("autoComms", JSONObject().put("type", "boolean").put("description", "仅当用户明确要求自动代聊/自动回复微信或Soul时设为 true")),
                JSONArray().put("goal")))
            .put(tool("phone_observe_screen", "读取当前手机前台应用包名与带 ref 编号、side(left对方/right自己) 的界面元素树；遇到 Soul 等自定义图标界面请传 screenshot=true 获取带编号截屏",
                JSONObject().put("screenshot", JSONObject().put("type", "boolean").put("description", "是否附带编号截屏用于视觉识别，自定义界面建议 true"))))
            .put(tool("phone_launch_app", "通过应用名称（如美团、网易云音乐、微信、Soul）或包名启动应用并等待进入前台",
                JSONObject()
                    .put("appName", JSONObject().put("type", "string").put("description", "应用名称，如 微信、Soul、美团、网易云音乐"))
                    .put("packageName", JSONObject().put("type", "string").put("description", "可选精确包名"))))
            .put(tool("phone_tap", "点击屏幕元素：优先传 observe_screen 返回的 ref 编号，或直接传 (x, y) 像素坐标；提供 label 说明目标文字",
                JSONObject()
                    .put("ref", JSONObject().put("type", "integer").put("description", "优先传 observe_screen 中的元素编号 ref"))
                    .put("x", JSONObject().put("type", "integer"))
                    .put("y", JSONObject().put("type", "integer"))
                    .put("label", JSONObject().put("type", "string").put("description", "点击目标的按钮文字或说明"))))
            .put(tool("phone_long_press", "长按屏幕元素（支持 ref 或 x/y）",
                JSONObject()
                    .put("ref", JSONObject().put("type", "integer"))
                    .put("x", JSONObject().put("type", "integer"))
                    .put("y", JSONObject().put("type", "integer"))
                    .put("label", JSONObject().put("type", "string"))))
            .put(tool("phone_swipe", "在屏幕上滑动（用于翻页、滚动列表或下拉刷新）",
                JSONObject()
                    .put("x1", JSONObject().put("type", "integer"))
                    .put("y1", JSONObject().put("type", "integer"))
                    .put("x2", JSONObject().put("type", "integer"))
                    .put("y2", JSONObject().put("type", "integer"))
                    .put("durationMs", JSONObject().put("type", "integer")),
                JSONArray().put("x1").put("y1").put("x2").put("y2")))
            .put(tool("phone_type_text", "向当前获得焦点的输入框输入文字（支持中文），可选submit回车",
                JSONObject()
                    .put("text", JSONObject().put("type", "string"))
                    .put("submit", JSONObject().put("type", "boolean")),
                JSONArray().put("text")))
            .put(tool("phone_press_key", "按下系统导航键：back / home / recents / enter",
                JSONObject().put("key", JSONObject().put("type", "string")), JSONArray().put("key")))
            .put(tool("phone_wait", "等待一段时间（200 毫秒到 300000 毫秒 / 5 分钟，支持随时被急停或语音插话打断）",
                JSONObject().put("ms", JSONObject().put("type", "integer"))))
            .put(tool("phone_wait_for_change", "事件驱动持续监控（最长 300000 毫秒 / 5 分钟）：一旦屏幕变化、收到新系统通知或用户语音插话会立刻唤醒并返回最新界面与通知，适合聊天等回复与整夜值守监控",
                JSONObject()
                    .put("timeoutMs", JSONObject().put("type", "integer").put("description", "最长等待毫秒数（1000-300000），短等回复用 10000-30000，整夜监控用 120000-300000"))
                    .put("screenshot", JSONObject().put("type", "boolean"))))
    }
}
