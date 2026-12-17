package com.memoweft.weftmate.mobile

import android.content.Context
import com.memoweft.weftmate.mobile.core.AppPreferences
import com.memoweft.weftmate.mobile.core.ControlPhase
import com.memoweft.weftmate.mobile.core.PhoneControlEngine
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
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

/** Phone-owned model loop. A provider decides language; the tool set alone defines executable power. */
class ModelClient(private val appContext: Context, private val http: JsonTransport = JsonHttp(),
    private val tools: DeviceToolExecutor = DeviceTools(appContext)) {
    private val cancelled = AtomicBoolean(false)
    private val active = AtomicReference<HttpURLConnection?>()

    fun cancel() { cancelled.set(true); active.getAndSet(null)?.disconnect() }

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
        onRequestStart: (String, String) -> Unit = { _, _ -> }): String {
        if (attachments.isNotEmpty() && attachmentStore == null) throw ApiFailure(400, "ATTACHMENT_INVALID")
        if (attachments.any { it.kind == "image" } && !supportsAttachmentImage(settings))
            throw ApiFailure(415, "MODEL_IMAGE_UNSUPPORTED")
        val messages = JSONArray().put(JSONObject().put("role", "system").put("content",
            "你是手机上的 M-Weft（织忆）智能体助手。你可以按需查询定位、健康摘要、系统通知、最新验证码，并可在用户明确要求操控手机时通过 phone_launch_app / phone_observe_screen / phone_tap / phone_swipe / phone_type_text / phone_press_key 逐步完成手机操作。操控手机前先用 phone_observe_screen 读取屏幕元素坐标，每次只执行清晰的一步；涉及支付、删除、发送消息时系统会自动弹窗由用户确认；不要盲目重复无效动作。"))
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
        val seen = mutableMapOf<String, Int>()
        val dispatched = mutableSetOf<String>()
        val definitions = toolDefinitions()
        try {
            repeat(18) {
                checkActive()
                if (PhoneControlEngine.isSessionActive) {
                    if (PhoneControlEngine.isKilled()) throw ModelCancelled()
                    PhoneControlEngine.updateStep(ControlPhase.Thinking, "规划下一步操作")
                }
                val payload = JSONObject().put("model", requestModelId(settings)).put("messages", messages)
                    .put("stream", http is SseTransport).put("tools", definitions).put("tool_choice", "auto")
                if (maxOutputTokens > 0) payload.put("max_tokens", maxOutputTokens)
                if (temperature >= 0f) payload.put("temperature", temperature.toDouble())
                val payloadLimit = if (attachments.any { it.kind == "image" }) 14 * 1024 * 1024 else maxOf(256 * 1024, maxContextBytes + 96 * 1024)
                if (payload.toString().toByteArray(Charsets.UTF_8).size > payloadLimit)
                    throw ApiFailure(413, if (attachments.any { it.kind == "image" })
                        "ATTACHMENT_TOO_LARGE" else "MODEL_CONTEXT_TOO_LARGE")
                val headers = if (settings.apiKey.isBlank()) emptyMap() else mapOf("Authorization" to "Bearer ${settings.apiKey}")
                onPhase("waiting")
                val requestUrl = Endpoints.modelUrl(settings.endpoint)
                onRequestStart(requestUrl, payload.getString("model"))
                val (answer, finishReason) = if (http is SseTransport) {
                    val collector = SseMessageCollector(onProgress, onPhase)
                    try {
                        val full = http.streamRequest(requestUrl, payload, headers,
                            active, 300_000, collector::accept)
                        if (cancelled.get()) throw ModelCancelled(collector.partialText)
                        if (full != null) {
                            val choice = full.getJSONArray("choices").getJSONObject(0)
                            choice.getJSONObject("message") to (if (choice.isNull("finish_reason")) null else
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
                    choice.getJSONObject("message") to (if (choice.isNull("finish_reason")) null else
                        choice.optString("finish_reason").takeIf { it.isNotEmpty() })
                }
                checkActive()
                checkFinish(finishReason, answer)
                val calls = answer.optJSONArray("tool_calls")
                if (calls == null || calls.length() == 0) {
                    val text = (if (answer.isNull("content")) "" else answer.optString("content", "")).trim()
                    if (text.isBlank()) throw ApiFailure(502, "MODEL_EMPTY_REPLY")
                    if (text.length > 16_384) throw ModelNotCompleted(text.take(16_384), "MODEL_OUTPUT_LIMIT")
                    if (PhoneControlEngine.isSessionActive) {
                        PhoneControlEngine.finishSession(appContext, "任务已完成")
                    }
                    onProgress(text)
                    return text
                }
                if (calls.length() > 4) throw ModelLimitReached()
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
                    val count = (seen[signature] ?: 0) + 1
                    seen[signature] = count
                    val repeatCap = if (name.startsWith("phone_")) 5 else 2
                    if (count > repeatCap || (!name.startsWith("phone_") && signature in dispatched)) throw ModelLimitReached()
                    val localCallId = "tool-${UUID.randomUUID()}"
                    val result = try { tools.execute(name, args) }
                        catch (error: ModelCancelled) { throw ModelCancelled(answer.optString("content", "")) }
                    receipt(localCallId, name, result.status, result.summary)
                    if (result.status == "dispatched") dispatched += signature
                    messages.put(JSONObject().put("role", "tool").put("tool_call_id", providerId)
                        .put("content", result.result.toString()))
                }
            }
            if (PhoneControlEngine.isSessionActive) {
                PhoneControlEngine.finishSession(appContext, "已达最大步数上限", failed = true)
            }
            throw ModelLimitReached()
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
            .put(tool("phone_observe_screen", "读取当前手机前台应用包名与界面元素树(含中心坐标cx/cy与文本)，控机前必须调用",
                JSONObject().put("screenshot", JSONObject().put("type", "boolean").put("description", "是否同时截屏，默认false"))))
            .put(tool("phone_launch_app", "通过应用名称（如网易云音乐、微信）或包名启动应用并等待进入前台",
                JSONObject()
                    .put("appName", JSONObject().put("type", "string").put("description", "应用名称，如 网易云音乐、微信"))
                    .put("packageName", JSONObject().put("type", "string").put("description", "可选精确包名"))))
            .put(tool("phone_tap", "点击屏幕指定坐标(cx,cy)，需提供目标控件标签label用于安全检查",
                JSONObject()
                    .put("x", JSONObject().put("type", "integer"))
                    .put("y", JSONObject().put("type", "integer"))
                    .put("label", JSONObject().put("type", "string").put("description", "点击目标的按钮文字或说明")),
                JSONArray().put("x").put("y")))
            .put(tool("phone_long_press", "长按屏幕指定坐标",
                JSONObject()
                    .put("x", JSONObject().put("type", "integer"))
                    .put("y", JSONObject().put("type", "integer"))
                    .put("label", JSONObject().put("type", "string")),
                JSONArray().put("x").put("y")))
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
            .put(tool("phone_wait", "等待界面加载完成（200-6000毫秒）",
                JSONObject().put("ms", JSONObject().put("type", "integer"))))
    }
}
