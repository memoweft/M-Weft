package com.memoweft.weftmate.mobile.core

import android.content.Context
import android.net.Uri
import com.memoweft.weftmate.mobile.ApiFailure
import com.memoweft.weftmate.mobile.AttachmentStore
import com.memoweft.weftmate.mobile.ChatAttachment
import com.memoweft.weftmate.mobile.Endpoints
import com.memoweft.weftmate.mobile.JsonHttp
import com.memoweft.weftmate.mobile.LocalConversation
import com.memoweft.weftmate.mobile.LocalStore
import com.memoweft.weftmate.mobile.ModelCancelled
import com.memoweft.weftmate.mobile.ModelClient
import com.memoweft.weftmate.mobile.ModelLimitReached
import com.memoweft.weftmate.mobile.ModelNotCompleted
import com.memoweft.weftmate.mobile.ModelSettings
import com.memoweft.weftmate.mobile.PhoneAccount
import com.memoweft.weftmate.mobile.SecureSettings
import com.memoweft.weftmate.mobile.phoneServiceDisplayName
import com.memoweft.weftmate.mobile.phoneServiceEndpoint
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicReference

data class ProviderPreset(
    val id: String,
    val name: String,
    val baseUrl: String,
    val interfaceType: String = "openai-compatible",
    val defaultModel: String = "",
)

val BUILTIN_MODEL_PRESETS = listOf(
    ProviderPreset("deepseek", "DeepSeek", "https://api.deepseek.com/v1", "openai-compatible", "deepseek-chat"),
    ProviderPreset("mimo", "小米 MiMo", "https://api.xiaomimimo.com/v1", "openai-compatible", "mimo-v2.6-flash"),
    ProviderPreset("openai", "OpenAI", "https://api.openai.com/v1", "openai-compatible", "gpt-4o-mini"),
    ProviderPreset("anthropic", "Claude (Anthropic)", "https://api.anthropic.com/v1", "anthropic", "claude-sonnet-4-5"),
    ProviderPreset("qwen", "通义千问", "https://dashscope.aliyuncs.com/compatible-mode/v1", "openai-compatible", "qwen-plus"),
    ProviderPreset("kimi", "Kimi", "https://api.moonshot.cn/v1", "openai-compatible", "moonshot-v1-8k"),
    ProviderPreset("openrouter", "OpenRouter", "https://openrouter.ai/api/v1", "openai-compatible", "google/gemini-2.5-flash"),
    ProviderPreset("custom", "自定义 OpenAI 兼容服务", "", "openai-compatible", ""),
)

/**
 * Pure-Kotlin phone-direct chat and model service engine.
 * Replaces the legacy parked-WebView WeftPhone engine completely.
 */
class DirectPhoneEngine(
    private val context: Context,
    private val store: LocalStore,
    private val secrets: SecureSettings,
    private val attachments: AttachmentStore,
) {
    private val phoneAccount = PhoneAccount(context, secrets)
    private val activeClient = AtomicReference<ModelClient?>(null)

    fun ensureLocalIdentity() = phoneAccount.bootstrapIdentity()

    fun currentScope(): String {
        val host = secrets.host() ?: phoneAccount.bootstrapIdentity()
        return Endpoints.ownerKey(host.origin, host.ownerId)
    }

    fun listConversations(scope: String): List<ChatConversation> {
        return store.listConversations(scope).map { conv ->
            val msgs = store.messages(conv.id, scope)
            ChatConversation(
                id = conv.id,
                title = conv.title,
                isPhone = true,
                kind = "phone",
                updatedAt = conv.createdAt,
                preview = msgs.lastOrNull()?.text
                    ?.replace(Regex("(?m)^\\s*#{1,6}\\s+"), "")
                    ?.replace(Regex("[*`>_~]+"), "")
                    ?.replace(Regex("\\s+"), " ")
                    ?.trim()
                    ?.take(60)
                    .orEmpty(),
            )
        }
    }

    fun createConversation(scope: String, title: String = "新对话"): LocalConversation =
        store.createConversation(title, scope)

    fun renameConversation(scope: String, conversationId: String, title: String) {
        store.renameConversation(conversationId, scope, title)
    }

    fun deleteConversation(scope: String, conversationId: String) {
        store.deleteConversation(conversationId, scope)
    }

    fun loadTimeline(scope: String, conversationId: String): List<TimelineRow> {
        ChatImageCache.init(context)
        val rows = mutableListOf<TimelineRow>()
        val messages = store.messages(conversationId, scope)
        for (msg in messages) {
            if (msg.role == "user") {
                val cachedImages = ChatImageCache.imagesForMessage(msg.id).toMutableList()
                if (cachedImages.isEmpty()) {
                    // Fallback to legacy SQLite message_thumbnails for images sent in earlier versions
                    val thumbs = runCatching { store.messageThumbnails(conversationId, scope, msg.id) }.getOrNull()
                    if (thumbs != null) {
                        for (i in 0 until thumbs.length()) {
                            val obj = thumbs.optJSONObject(i) ?: continue
                            val attId = obj.optString("attachmentId")
                            val name = obj.optString("name").ifBlank { "图片" }
                            val existingPath = ChatImageCache.findLocalPath(attId)
                            if (existingPath.isNotBlank()) {
                                cachedImages += MessageImageItem(id = attId, name = name, localPath = existingPath)
                            } else {
                                val dataUrl = obj.optString("thumbnailDataUrl")
                                val b64 = dataUrl.substringAfter("base64,", "")
                                if (b64.isNotBlank()) {
                                    val bytes = runCatching { android.util.Base64.decode(b64, android.util.Base64.DEFAULT) }.getOrNull()
                                    if (bytes != null && bytes.isNotEmpty()) {
                                        ChatImageCache.saveLegacyThumbnailBytes(context, msg.id, attId, name, bytes)
                                            ?.let { cachedImages += it }
                                    }
                                }
                            }
                        }
                    }
                }
                rows += TimelineRow.UserMessage(
                    id = msg.id,
                    text = msg.text,
                    images = cachedImages,
                )
            } else {
                rows += TimelineRow.AssistantMessage(id = msg.id, text = msg.text)
            }
        }
        val receipts = store.toolReceipts(conversationId, scope)
        if (receipts.isNotEmpty()) {
            val steps = receipts.mapIndexed { idx, r ->
                ToolStep(
                    id = r.optString("toolCallId").ifBlank { "tool-$idx" },
                    title = r.optString("toolName").ifBlank { "手机动作" },
                    detail = r.optString("summary"),
                    state = if (r.optString("status") == "failed") "failed" else "done",
                )
            }
            // Insert before last assistant message if any, else at end
            val group = TimelineRow.ProgressGroup(
                id = "phone-tools:$conversationId",
                summary = "手机动作 · ${steps.size} 步",
                running = false,
                steps = steps,
            )
            val insertAt = if (rows.lastOrNull() is TimelineRow.AssistantMessage) rows.lastIndex else rows.size
            rows.add(insertAt, group)
        }
        return rows
    }

    fun listServices(scope: String): Pair<List<PhoneServiceSummary>, ModelOption?> {
        val raw = secrets.modelServices(scope)
        val selectedJson = raw.optJSONObject("selected")
        val selectedServiceId = selectedJson?.optString("serviceId").orEmpty()
        val selectedModelId = selectedJson?.optString("modelId").orEmpty()
        val services = raw.optJSONArray("services").toObjects().map { svc ->
            val sid = svc.optString("serviceId")
            val models = svc.optJSONArray("models").toObjects().map { m ->
                val mid = m.optString("modelId")
                PhoneServiceModelItem(
                    modelId = mid,
                    displayName = m.optString("displayName").ifBlank { mid },
                    enabled = m.optBoolean("enabled", true),
                    selected = sid == selectedServiceId && mid == selectedModelId,
                )
            }
            PhoneServiceSummary(
                serviceId = sid,
                name = svc.optString("name").ifBlank { phoneServiceDisplayName(svc.optString("endpoint")) },
                baseUrl = svc.optString("baseUrl"),
                interfaceType = svc.optString("interfaceType", "openai-compatible"),
                catalogStatus = svc.optJSONObject("catalog")?.optString("status") ?: "not_checked",
                models = models,
            )
        }
        val active = secrets.model(scope)?.let { m ->
            ModelOption(
                id = m.modelId,
                displayName = m.displayName.ifBlank { m.modelId },
                providerName = services.firstOrNull { it.serviceId == m.serviceId }?.name ?: phoneServiceDisplayName(m.endpoint),
                source = "phone",
                serviceId = m.serviceId.orEmpty(),
                endpoint = m.endpoint,
                selected = true,
            )
        }
        return services to active
    }

    fun listModelOptions(scope: String): List<ModelOption> {
        val (services, active) = listServices(scope)
        return services.flatMap { svc ->
            svc.models.filter { it.enabled }.map { m ->
                ModelOption(
                    id = m.modelId,
                    displayName = m.displayName,
                    providerName = svc.name,
                    source = "phone",
                    serviceId = svc.serviceId,
                    endpoint = svc.baseUrl,
                    selected = active?.serviceId == svc.serviceId && active.id == m.modelId,
                )
            }
        }
    }

    suspend fun addOrUpdateService(
        scope: String,
        name: String,
        baseUrl: String,
        apiKey: String,
        modelId: String,
        interfaceType: String = "openai-compatible",
        serviceId: String? = null,
    ): String = withContext(Dispatchers.IO) {
        val normalizedEndpoint = phoneServiceEndpoint(baseUrl)
        val params = JSONObject()
            .put("name", name.trim())
            .put("endpoint", normalizedEndpoint)
            .put("apiKey", apiKey.trim())
            .put("interfaceType", interfaceType)
        if (!serviceId.isNullOrBlank()) params.put("serviceId", serviceId)
        val id = secrets.configureModelService(params, scope)
        if (modelId.isNotBlank()) {
            secrets.updateModelService(
                JSONObject().put("serviceId", id).put("modelId", modelId.trim()),
                scope,
            )
            secrets.selectServiceModel(id, modelId.trim(), scope)
        }
        // Try refreshing the catalog in the same flow (best-effort if provider doesn't expose /models)
        runCatching { refreshServiceCatalog(scope, id) }
        id
    }

    suspend fun refreshServiceCatalog(scope: String, serviceId: String) = withContext(Dispatchers.IO) {
        val params = JSONObject().put("serviceId", serviceId)
        runCatching { phoneAccount.models("serviceRefresh", params) }
    }

    fun selectModel(scope: String, serviceId: String, modelId: String) {
        secrets.selectServiceModel(serviceId, modelId, scope)
    }

    fun removeService(scope: String, serviceId: String) {
        secrets.removeModelService(serviceId, scope)
    }

    fun readVoiceApiKey(): String = secrets.appValue("voice_api_key").orEmpty()

    fun saveVoiceApiKey(apiKey: String) {
        secrets.saveAppValue("voice_api_key", apiKey.trim().ifEmpty { null })
    }

    fun readServiceCredentials(scope: String, serviceId: String): Pair<String, String>? = runCatching {
        val profile = secrets.modelServiceProfile(serviceId, scope)
        val baseUrl = VoiceApiClient.normalizeBaseUrl(profile.endpoint)
        if (baseUrl.isBlank()) null else baseUrl to profile.apiKey
    }.getOrNull()

    suspend fun testActiveModel(scope: String): String = withContext(Dispatchers.IO) {
        val model = secrets.model(scope) ?: throw ApiFailure(409, "MODEL_NOT_CONFIGURED")
        val headers = if (model.interfaceType == "anthropic") {
            mapOf("x-api-key" to model.apiKey, "anthropic-version" to "2023-06-01")
        } else {
            mapOf("Authorization" to "Bearer ${model.apiKey}")
        }
        if (model.interfaceType == "anthropic") {
            val payload = JSONObject()
                .put("model", model.modelId)
                .put("max_tokens", 32)
                .put("messages", JSONArray().put(JSONObject().put("role", "user").put("content", "Reply OK")))
            val reply = JsonHttp().request(
                model.endpoint.removeSuffix("/chat/completions") + "/messages",
                "POST",
                payload,
                headers,
                readTimeoutMs = 30_000,
            ).body
            val blocks = reply.optJSONArray("content")
            val text = blocks?.optJSONObject(0)?.optString("text").orEmpty()
            if (text.isBlank()) throw ApiFailure(502, "MODEL_EMPTY_REPLY")
            text.trim()
        } else {
            val payload = JSONObject()
                .put("model", model.modelId)
                .put("stream", false)
                .put("max_tokens", 32)
                .put("messages", JSONArray().put(JSONObject().put("role", "user").put("content", "只回复 OK")))
            val reply = JsonHttp().request(
                Endpoints.modelUrl(model.endpoint),
                "POST",
                payload,
                headers,
                readTimeoutMs = 30_000,
            ).body
            val text = reply.optJSONArray("choices")?.optJSONObject(0)
                ?.optJSONObject("message")?.optString("content").orEmpty()
            if (text.isBlank()) throw ApiFailure(502, "MODEL_EMPTY_REPLY")
            text.trim()
        }
    }

    fun importAttachment(scope: String, conversationId: String, uri: Uri): ChatAttachment {
        val mime = context.contentResolver.getType(uri)?.lowercase().orEmpty()
        val pathLower = uri.lastPathSegment?.lowercase().orEmpty()
        val isImageExt = pathLower.endsWith(".jpg") || pathLower.endsWith(".jpeg") ||
            pathLower.endsWith(".png") || pathLower.endsWith(".webp") ||
            pathLower.endsWith(".gif") || pathLower.endsWith(".heic")
        val kind = if (mime.startsWith("image/") || (mime.isEmpty() && isImageExt)) "image" else "file"
        return attachments.import(uri, scope, conversationId, kind)
    }

    fun listDraftAttachments(scope: String, conversationId: String): List<ChatAttachment> =
        attachments.list(scope, conversationId)

    fun removeDraftAttachment(scope: String, conversationId: String, attachmentId: String) {
        attachments.remove(scope, attachmentId)
    }

    fun stopActiveReply() {
        activeClient.getAndSet(null)?.cancel()
    }

    suspend fun sendMessage(
        scope: String,
        conversationId: String,
        userText: String,
        draftAttachments: List<ChatAttachment>,
        onPhase: (String) -> Unit,
        onDelta: (String) -> Unit,
        onToolStep: (ToolStep) -> Unit,
    ): String = withContext(Dispatchers.IO) {
        val settings: ModelSettings = secrets.model(scope) ?: throw ApiFailure(409, "MODEL_NOT_CONFIGURED")
        val existingMessages = store.messages(conversationId, scope)
        if (existingMessages.isEmpty() && userText.isNotBlank()) {
            val autoTitle = userText.trim().replace('\n', ' ').take(24)
            store.renameConversation(conversationId, scope, autoTitle)
        }
        val imageAttachments = draftAttachments.filter { it.kind == "image" }
        val userMsgId = store.addMessage(
            conversationId = conversationId,
            role = "user",
            text = userText.ifBlank { "[图片]" },
            images = imageAttachments,
        )
        // Archive high-res display copy into persistent ChatImageCache so thumbnails & full-screen viewer stay available
        imageAttachments.forEach { att ->
            ChatImageCache.archiveImageFile(
                context = context,
                sourceFile = att.file,
                attachmentId = att.id,
                name = att.name,
                sha256 = att.sha256,
                messageId = userMsgId,
            )
        }

        val history = store.messages(conversationId, scope)
        val client = ModelClient(context)
        activeClient.set(client)
        try {
            val reply = if (settings.interfaceType == "anthropic") {
                completeAnthropic(settings, history, onPhase, onDelta)
            } else {
                client.complete(
                    settings = settings,
                    history = history,
                    receipt = { callId, name, status, summary ->
                        onToolStep(ToolStep(callId, name, summary, if (status == "failed") "failed" else "done"))
                    },
                    onProgress = onDelta,
                    onPhase = onPhase,
                    attachments = draftAttachments,
                    attachmentStore = attachments,
                )
            }
            store.addMessage(conversationId, "assistant", reply)
            for (att in draftAttachments) {
                runCatching { attachments.remove(scope, att.id) }
            }
            reply
        } catch (cancelled: ModelCancelled) {
            if (cancelled.partialText.isNotBlank()) {
                store.addMessage(conversationId, "assistant", cancelled.partialText.trim())
            }
            throw cancelled
        } catch (incomplete: ModelNotCompleted) {
            if (incomplete.partialText.isNotBlank()) {
                store.addMessage(conversationId, "assistant", incomplete.partialText.trim())
            }
            throw incomplete
        } catch (limit: ModelLimitReached) {
            throw ApiFailure(502, "MODEL_TOOL_LIMIT_REACHED")
        } finally {
            activeClient.compareAndSet(client, null)
        }
    }

    private fun completeAnthropic(
        settings: ModelSettings,
        history: List<com.memoweft.weftmate.mobile.LocalMessage>,
        onPhase: (String) -> Unit,
        onDelta: (String) -> Unit,
    ): String {
        onPhase("waiting")
        val msgs = JSONArray()
        for (m in history.takeLast(24)) {
            msgs.put(JSONObject().put("role", m.role).put("content", m.text))
        }
        val payload = JSONObject()
            .put("model", settings.modelId)
            .put("max_tokens", 4096)
            .put("system", "你是手机上的 M-Weft 助手，回复简洁清晰。")
            .put("messages", msgs)
        val response = JsonHttp().request(
            settings.endpoint.removeSuffix("/chat/completions") + "/messages",
            "POST",
            payload,
            mapOf("x-api-key" to settings.apiKey, "anthropic-version" to "2023-06-01"),
            readTimeoutMs = 180_000,
        ).body
        val blocks = response.optJSONArray("content") ?: throw ApiFailure(502, "MODEL_RESPONSE_INVALID")
        val text = (0 until blocks.length()).mapNotNull { i ->
            blocks.optJSONObject(i)?.takeIf { it.optString("type") == "text" }?.optString("text")
        }.joinToString("").trim()
        if (text.isBlank()) throw ApiFailure(502, "MODEL_EMPTY_REPLY")
        onDelta(text)
        return text
    }
}
