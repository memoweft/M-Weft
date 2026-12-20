package com.memoweft.weftmate.mobile.core

import android.os.Build
import androidx.compose.runtime.Immutable
import com.memoweft.weftmate.mobile.ApiFailure
import com.memoweft.weftmate.mobile.ChatAttachment
import com.memoweft.weftmate.mobile.CloudPins
import com.memoweft.weftmate.mobile.Endpoints
import com.memoweft.weftmate.mobile.HostIdentity
import com.memoweft.weftmate.mobile.PersonalApi
import com.memoweft.weftmate.mobile.SecureSettings
import com.memoweft.weftmate.mobile.phoneOnly
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder
import java.util.Base64
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference

data class HostChatBootstrap(
    val hostId: String,
    val hostName: String,
    val replyWait: Boolean,
    val workAndChat: Boolean,
    val modelServices: Boolean,
    val profileRevision: Long = 0L,
)

data class HostChatMeta(
    val running: Boolean,
    val sessionId: String,
    val approvalMode: ApprovalMode,
    val lastOutcome: String = "",
    val selectedModelProfileId: String = "",
    val deepThinking: Boolean = false,
    val thinkingEffort: ThinkingEffort = ThinkingEffort.Off,
)

data class HostThinkingState(
    val supported: Boolean,
    val enabled: Boolean,
    val effort: ThinkingEffort,
)

data class HostChatEventsPage(
    val raw: JSONObject,
    val cursor: String,
    val liveRevision: Long,
    val hasOlder: Boolean,
    val olderCursor: String,
    val running: Boolean,
    val approvalMode: ApprovalMode,
    val sessionId: String,
    val hasDurableDelta: Boolean = true,
)

@Immutable
data class HostDeviceItem(
    val id: String,
    val name: String,
    val current: Boolean,
    val lastSeenAt: String,
)

@Immutable
data class MemoryEntryItem(
    val id: String,
    val kind: String,
    val text: String,
    val updatedAt: String,
)

@Immutable
data class MemoryOverview(
    val state: String,
    val items: List<MemoryEntryItem>,
)

@Immutable
data class UsageSummaryData(
    val month: String,
    val totalCostText: String,
    val inputTokens: Long,
    val outputTokens: Long,
    val notice: String,
    val byModel: List<Pair<String, String>>,
    val bySession: List<Pair<String, String>>,
)

@Immutable
data class SystemComponentRow(
    val name: String,
    val label: String,
    val state: String,
    val description: String,
)

@Immutable
data class SystemStatusData(
    val components: List<SystemComponentRow>,
    val startupText: String,
    val firstTokenText: String,
    val memoryText: String,
    val canRestart: Boolean,
)

@Immutable
data class ArchivedSessionItem(
    val sessionId: String,
    val title: String,
    val updatedAt: String,
)

@Immutable
data class LibraryPreviewResult(
    val kind: String, // "text" | "markdown" | "code" | "image" | "unsupported" | "missing"
    val text: String = "",
    val imageBytes: ByteArray? = null,
)

/**
 * Pure-Kotlin client for the M-Weft Computer Host (/personal/v1).
 * Calls PersonalApi directly without any WebView or JavaScript bridge.
 */
class HostEngine(
    private val api: PersonalApi,
    private val secrets: SecureSettings,
) {
    private val activePoll = AtomicReference<HttpURLConnection?>(null)

    fun savedHost(): HostIdentity? = secrets.host()?.takeUnless { it.phoneOnly }

    fun cancelPoll() {
        activePoll.getAndSet(null)?.disconnect()
    }

    suspend fun accountState(origin: String): JSONObject = withContext(Dispatchers.IO) {
        api.accountState(Endpoints.hostOrigin(origin))
    }

    suspend fun login(origin: String, username: String, password: String): HostIdentity = withContext(Dispatchers.IO) {
        val cleanOrigin = Endpoints.hostOrigin(origin)
        val deviceName = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifBlank { "Android 手机" }
        val identity = api.login(cleanOrigin, username.trim(), password, deviceName)
        secrets.saveHost(identity)
        identity
    }

    suspend fun register(origin: String, username: String, password: String, displayName: String?): HostIdentity =
        withContext(Dispatchers.IO) {
            val cleanOrigin = Endpoints.hostOrigin(origin)
            val deviceName = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifBlank { "Android 手机" }
            val identity = api.register(cleanOrigin, username.trim(), password, deviceName, displayName?.trim())
            secrets.saveHost(identity)
            identity
        }

    suspend fun logout() = withContext(Dispatchers.IO) {
        cancelPoll()
        val current = savedHost()
        if (current != null) {
            runCatching { api.logout(current) }
        }
        secrets.clearHost()
    }

    fun parsePairingInput(rawInput: String): ParsedPairingInfo {
        var value = rawInput.trim()
        if (value.contains("#pair=")) {
            value = URI(value).fragment?.removePrefix("pair=") ?: throw ApiFailure(400, "PAIRING_INVALID")
        }
        if (value.startsWith("wm1.")) value = value.removePrefix("wm1.")
        if (value.isBlank() || value.length > 16_384) throw ApiFailure(400, "PAIRING_INVALID")
        val decoded = try {
            String(Base64.getUrlDecoder().decode(value), Charsets.UTF_8)
        } catch (_: Exception) {
            throw ApiFailure(400, "PAIRING_INVALID")
        }
        val json = try { JSONObject(decoded) } catch (_: Exception) { throw ApiFailure(400, "PAIRING_INVALID") }
        val origin = json.optString("origin")
        val hostId = json.optString("hostId")
        val issuer = json.optString("issuer")
        val tlsSpki = json.optString("tlsSpki")
        val challenge = json.optString("challenge")
        val expiresAt = json.optLong("expiresAt", 0L)
        if (origin.isBlank() || hostId.isBlank() || challenge.isBlank()) {
            throw ApiFailure(400, "PAIRING_INVALID")
        }
        if (tlsSpki.matches(Regex("[A-Za-z0-9_-]{43}"))) {
            CloudPins.install(Endpoints.hostOrigin(origin), tlsSpki)
        }
        return ParsedPairingInfo(hostId, origin, issuer, tlsSpki, challenge, expiresAt, decoded)
    }

    suspend fun fetchBootstrap(host: HostIdentity): HostChatBootstrap = withContext(Dispatchers.IO) {
        val status = api.status(host)
        val caps = status.optJSONObject("personalCapabilities")
        val profileRev = runCatching {
            api.me(host).optJSONObject("account")?.optLong("profileRevision", 0L) ?: 0L
        }.getOrDefault(0L)
        HostChatBootstrap(
            hostId = status.optString("hostId", host.hostId),
            hostName = status.optString("hostName").ifBlank { "这台电脑" },
            replyWait = caps?.optInt("replyWait") == 1,
            workAndChat = caps?.optInt("workAndChat") == 1,
            modelServices = caps?.optInt("modelServices") == 1,
            profileRevision = profileRev,
        )
    }

    private fun JSONObject.cleanString(key: String): String =
        if (isNull(key)) "" else optString(key).takeUnless { it == "null" }.orEmpty().trim()

    private fun parseChatRow(row: JSONObject): ChatConversation {
        val kind = row.cleanString("kind").ifBlank { "side" }
        val chatId = row.cleanString("chatId").ifBlank { row.cleanString("id") }
        val title = row.cleanString("displayTitle")
            .ifBlank { row.cleanString("title") }
            .ifBlank { if (kind == "main") "小纬" else "新对话" }
        val mode = row.cleanString("productMode")
            .ifBlank { row.cleanString("mode") }
            .ifBlank { if (row.cleanString("projectId").isNotBlank()) "work" else "chat" }
        val projectName = row.cleanString("projectName")
            .ifBlank { row.cleanString("workDirectory").substringAfterLast('/').substringAfterLast('\\') }
        val outcomeLabel = when (row.cleanString("lastOutcome")) {
            "completed" -> "已完成"
            "stopped" -> "已停止"
            "failed" -> "上次执行失败"
            "running" -> "进行中"
            else -> ""
        }
        val preview = row.cleanString("lastMessagePreview")
            .ifBlank { row.cleanString("summary") }
            .ifBlank { if (projectName.isNotBlank()) "项目：$projectName" else "" }
            .ifBlank { if (kind == "main") "主对话" else outcomeLabel }
        return ChatConversation(
            id = chatId,
            title = title,
            isPhone = false,
            kind = kind,
            sessionId = row.cleanString("activeSessionId").ifBlank { row.cleanString("sessionId") },
            productMode = mode,
            projectId = row.cleanString("projectId"),
            projectName = projectName,
            updatedAt = row.cleanString("updatedAt").ifBlank { row.cleanString("lastActivityAt") },
            preview = preview,
            selectedModelProfileId = row.cleanString("selectedModelProfileId")
                .ifBlank { row.cleanString("modelProfileId") },
        )
    }

    suspend fun listChats(host: HostIdentity): List<ChatConversation> = withContext(Dispatchers.IO) {
        val out = mutableListOf<ChatConversation>()
        val seen = linkedSetOf<String>()
        val res = api.business(host, "/personal/v1/chats?limit=100", "GET", null)
        val rows = (res.optJSONArray("items") ?: res.optJSONArray("chats")).toObjects()
        rows.forEach { row ->
            val conv = parseChatRow(row)
            if (conv.id.isNotBlank() && seen.add(conv.id)) out += conv
        }
        out
    }

    suspend fun mainChat(host: HostIdentity): ChatConversation = withContext(Dispatchers.IO) {
        val chat = api.business(host, "/personal/v1/chats/main", "GET", null).getJSONObject("chat")
        parseChatRow(chat).copy(kind = "main")
    }

    private fun resolveHostModelProfileId(host: HostIdentity, modelProfileId: String): String {
        val trimmed = modelProfileId.trim()
        if (trimmed.isNotBlank() && trimmed != "default") return trimmed
        val models = runCatching {
            val res = api.business(host, "/personal/v1/models", "GET", null)
            res.optJSONArray("models").toObjects()
        }.getOrDefault(emptyList())
        return models.firstOrNull { it.optBoolean("selected", false) && it.optBoolean("configured", true) }
            ?.cleanString("id")
            ?.ifBlank { null }
            ?: models.firstOrNull { it.optBoolean("configured", true) }?.cleanString("id").orEmpty()
    }

    private fun awaitSessionCommand(host: HostIdentity, initial: JSONObject): String {
        var cmd = initial.optJSONObject("command") ?: initial
        val cmdId = cmd.cleanString("commandId")
        val deadline = System.currentTimeMillis() + 20_000L
        while (cmd.cleanString("state") in setOf("pending", "dispatching") && System.currentTimeMillis() < deadline) {
            Thread.sleep(250)
            if (cmdId.isNotBlank()) {
                cmd = runCatching {
                    api.business(host, "/personal/v1/commands/$cmdId", "GET", null).optJSONObject("command")
                }.getOrNull() ?: cmd
            } else {
                break
            }
        }
        if (cmd.cleanString("state") == "rejected") {
            throw ApiFailure(409, cmd.cleanString("errorCode").ifBlank { "OPERATION_FAILED" })
        }
        val sid = cmd.cleanString("sessionId")
            .ifBlank { initial.cleanString("sessionId") }
            .ifBlank { initial.optJSONObject("chat")?.cleanString("sessionId").orEmpty() }
            .ifBlank { initial.optJSONObject("session")?.cleanString("sessionId").orEmpty() }
        if (sid.isBlank()) throw ApiFailure(503, "SESSION_CREATE_TIMEOUT")
        return sid
    }

    suspend fun resolveConversationForSession(
        host: HostIdentity,
        sessionId: String,
        fallbackTitle: String = "新对话",
        fallbackProject: HostProject? = null,
    ): ChatConversation = withContext(Dispatchers.IO) {
        val sid = sessionId.trim()
        if (sid.isBlank()) throw ApiFailure(503, "SESSION_CREATE_TIMEOUT")
        var resolvedChatId = ""
        val deadline = System.currentTimeMillis() + 6_000L
        while (resolvedChatId.isBlank() && System.currentTimeMillis() < deadline) {
            resolvedChatId = runCatching {
                val res = api.business(host, "/personal/v1/sessions/$sid/chat", "GET", null)
                res.cleanString("chatId").ifBlank { res.optJSONObject("chat")?.cleanString("chatId").orEmpty() }
            }.getOrDefault("")
            if (resolvedChatId.isBlank()) Thread.sleep(200)
        }
        if (resolvedChatId.isNotBlank()) {
            val chatObj = runCatching {
                api.business(host, "/personal/v1/chats/$resolvedChatId", "GET", null).optJSONObject("chat")
            }.getOrNull()
            if (chatObj != null) {
                val parsed = parseChatRow(chatObj)
                return@withContext if (fallbackProject != null && parsed.projectId.isBlank()) {
                    parsed.copy(
                        productMode = "work",
                        projectId = fallbackProject.id,
                        projectName = parsed.projectName.ifBlank { fallbackProject.name },
                    )
                } else {
                    parsed
                }
            }
        }
        val fromList = runCatching { listChats(host) }.getOrDefault(emptyList())
            .firstOrNull { it.sessionId == sid || (resolvedChatId.isNotBlank() && it.id == resolvedChatId) }
        if (fromList != null) return@withContext fromList
        ChatConversation(
            id = resolvedChatId.ifBlank { sid },
            title = fallbackProject?.name ?: fallbackTitle,
            isPhone = false,
            kind = "side",
            sessionId = sid,
            productMode = if (fallbackProject != null) "work" else "chat",
            projectId = fallbackProject?.id.orEmpty(),
            projectName = fallbackProject?.name.orEmpty(),
        )
    }

    private suspend fun createHostSession(
        host: HostIdentity,
        hostId: String,
        modelProfileId: String,
    ): String = withContext(Dispatchers.IO) {
        val resolvedHostId = hostId.ifBlank { host.hostId }
        val profile = resolveHostModelProfileId(host, modelProfileId)
        if (profile.isBlank()) throw ApiFailure(400, "MODEL_UNAVAILABLE")
        val reqId = "native-create-${UUID.randomUUID()}"
        val payload = JSONObject()
            .put("requestId", reqId)
            .put("kind", "session.create")
            .put("targetDeviceId", resolvedHostId)
            .put("modelProfileId", profile)
            .put("waitForReceipt", true)
        val cmd = api.postCommand(host, payload)
        awaitSessionCommand(host, cmd)
    }

    suspend fun createChat(
        host: HostIdentity,
        hostId: String,
        modelProfileId: String,
        title: String = "新对话",
    ): ChatConversation = withContext(Dispatchers.IO) {
        val sid = createHostSession(host, hostId, modelProfileId)
        resolveConversationForSession(host, sid, fallbackTitle = title)
    }

    suspend fun createProjectWorkChat(
        host: HostIdentity,
        project: HostProject,
        modelProfileId: String,
    ): ChatConversation = withContext(Dispatchers.IO) {
        val profile = resolveHostModelProfileId(host, modelProfileId)
        if (profile.isBlank()) throw ApiFailure(400, "MODEL_UNAVAILABLE")
        val reqId = "native-work-${UUID.randomUUID()}"
        val res = api.createProjectSession(host, project.id, profile, reqId)
        val sid = awaitSessionCommand(host, res)
        resolveConversationForSession(host, sid, fallbackTitle = project.name, fallbackProject = project)
    }

    suspend fun fetchChatMeta(host: HostIdentity, chatId: String): HostChatMeta? = withContext(Dispatchers.IO) {
        val res = runCatching { api.business(host, "/personal/v1/chats/$chatId", "GET", null) }.getOrNull() ?: return@withContext null
        val chat = res.optJSONObject("chat") ?: res
        val sessionId = chat.cleanString("activeSessionId").ifBlank { chat.cleanString("sessionId") }
        val approval = chat.cleanString("approvalMode")
        val deepThinking = chat.optBoolean("deepThinking", false)
        val rawEffort = chat.cleanString("thinkingEffort")
        val effort = if (rawEffort.isNotBlank()) ThinkingEffort.fromKey(rawEffort)
        else if (deepThinking) ThinkingEffort.High else ThinkingEffort.Off
        HostChatMeta(
            running = chat.optBoolean("running", false),
            sessionId = sessionId,
            approvalMode = ApprovalMode.fromKey(approval),
            lastOutcome = chat.cleanString("lastOutcome"),
            selectedModelProfileId = chat.cleanString("selectedModelProfileId")
                .ifBlank { chat.cleanString("modelProfileId") },
            deepThinking = deepThinking,
            thinkingEffort = effort,
        )
    }

    suspend fun loadChatEvents(host: HostIdentity, chatId: String): HostChatEventsPage = withContext(Dispatchers.IO) {
        val res = api.business(host, "/personal/v1/chats/$chatId/events?limit=120", "GET", null)
        parseEventsPage(res)
    }

    suspend fun loadOlderChatEvents(
        host: HostIdentity,
        chatId: String,
        beforeCursor: String,
    ): HostChatEventsPage = withContext(Dispatchers.IO) {
        val encoded = URLEncoder.encode(beforeCursor, "UTF-8")
        val res = api.business(host, "/personal/v1/chats/$chatId/events?before=$encoded&limit=80", "GET", null)
        parseEventsPage(res)
    }

    suspend fun pollChatChanges(
        host: HostIdentity,
        chatId: String,
        cursor: String,
        liveRevision: Long = 0L,
        waitMs: Int = 15_000,
    ): HostChatEventsPage = withContext(Dispatchers.IO) {
        val encoded = URLEncoder.encode(cursor, "UTF-8")
        val path = buildString {
            append("/personal/v1/chats/")
            append(chatId)
            append("/changes?cursor=")
            append(encoded)
            append("&limit=200")
            if (waitMs > 0) {
                append("&waitMs=")
                append(waitMs.coerceIn(1, 30_000))
                append("&liveRevision=")
                append(liveRevision.coerceAtLeast(0L))
            }
        }
        val res = api.business(host, path, "GET", null, active = activePoll)
        parseEventsPage(res)
    }

    private fun parseEventsPage(res: JSONObject): HostChatEventsPage {
        val chat = res.optJSONObject("chat")
        val approval = chat?.optString("approvalMode")
            ?.ifBlank { res.optString("approvalMode") }
            ?: res.optString("approvalMode")
        val liveArr = res.optJSONArray("liveEvents").toObjects()
        val hasLiveStreaming = liveArr.any { ev ->
            ev.optString("type") == "assistant.delta" && ev.optJSONObject("data")?.optBoolean("streaming", true) != false
        }
        val upsertsLen = res.optJSONArray("upserts")?.length() ?: 0
        val itemsLen = res.optJSONArray("items")?.length() ?: 0
        val removalsLen = res.optJSONArray("removals")?.length() ?: 0
        val cursor = res.cleanString("syncCursor")
            .ifBlank { res.cleanString("nextCursor") }
            .ifBlank { res.cleanString("cursor") }
        return HostChatEventsPage(
            raw = res,
            cursor = cursor,
            liveRevision = res.optLong("liveRevision", 0L),
            hasOlder = res.optBoolean("hasOlder", false),
            olderCursor = res.cleanString("olderCursor"),
            running = hasLiveStreaming || res.optBoolean("running", chat?.optBoolean("running", false) == true),
            approvalMode = ApprovalMode.fromKey(approval),
            sessionId = chat?.cleanString("activeSessionId")
                ?.ifBlank { chat.cleanString("sessionId") }
                ?.ifBlank { res.cleanString("sessionId") }
                ?: res.cleanString("sessionId"),
            hasDurableDelta = upsertsLen > 0 || itemsLen > 0 || removalsLen > 0,
        )
    }

    suspend fun loadApprovals(host: HostIdentity, sessionId: String): List<ApprovalItem> = withContext(Dispatchers.IO) {
        if (sessionId.isBlank()) return@withContext emptyList()
        val res = runCatching { api.approvals(host, sessionId) }.getOrNull() ?: return@withContext emptyList()
        res.optJSONArray("approvals").toObjects().map { row -> parseHostApprovalRow(row, sessionId) }
    }

    suspend fun decideApproval(
        host: HostIdentity,
        sessionId: String,
        approvalId: String,
        allow: Boolean,
        scope: String? = null,
        workProjectId: String? = null,
    ): JSONObject = withContext(Dispatchers.IO) {
        val outcome = if (allow) "allowed-once" else "rejected"
        val reqId = "native-appr-${UUID.randomUUID()}"
        api.decideApproval(
            host = host,
            sessionId = sessionId,
            approvalId = approvalId,
            requestId = reqId,
            outcome = outcome,
            scope = if (allow) scope else null,
            workProjectId = if (allow) workProjectId?.takeIf { it.isNotBlank() } else null,
        )
    }

    suspend fun loadQuestions(host: HostIdentity, sessionId: String): List<QuestionItem> = withContext(Dispatchers.IO) {
        if (sessionId.isBlank()) return@withContext emptyList()
        val res = runCatching { api.questions(host, sessionId) }.getOrNull() ?: return@withContext emptyList()
        res.optJSONArray("questions").toObjects().map { row ->
            val opts = row.optJSONArray("options").toObjects().map { o ->
                QuestionOption(
                    id = o.optString("id").ifBlank { o.optString("value").ifBlank { o.optString("label") } },
                    label = o.optString("label").ifBlank { o.optString("text") },
                    description = o.optString("description"),
                )
            }
            QuestionItem(
                rpcId = row.optString("questionRpcId").ifBlank { row.optString("id") },
                sessionId = sessionId,
                prompt = row.optString("prompt").ifBlank { row.optString("question") },
                options = opts,
                allowFreeText = row.optBoolean("allowFreeText", true),
                status = row.optString("status", "pending"),
                answerSummary = row.optString("answerSummary"),
            )
        }
    }

    suspend fun answerQuestion(host: HostIdentity, sessionId: String, rpcId: String, text: String) =
        withContext(Dispatchers.IO) {
            val reqId = "native-q-${UUID.randomUUID()}"
            api.answerQuestion(host, sessionId, rpcId, reqId, JSONObject().put("text", text))
        }

    suspend fun sendMessage(
        host: HostIdentity,
        hostId: String,
        chat: ChatConversation?,
        text: String,
        modelProfileId: String,
        attachments: List<ChatAttachment> = emptyList(),
        intent: String = "queue",
    ): Pair<ChatConversation, JSONObject> = withContext(Dispatchers.IO) {
        val resolvedHostId = hostId.ifBlank { host.hostId }
        // Legacy 'main' chat is read-only under workAndChat; automatically start a fresh writable chat.
        var resolvedChat = if (chat == null || chat.kind == "main" || chat.sessionId.isBlank()) {
            createChat(host, resolvedHostId, modelProfileId, text.take(24).ifBlank { "新对话" })
        } else {
            chat
        }
        val sid = resolvedChat.sessionId
        val reqId = "native-${UUID.randomUUID()}"
        val uploaded = JSONArray()
        for (att in attachments) {
            val meta = api.uploadSharedImage(host, sid, reqId, att, logical = false)
            uploaded.put(meta)
        }
        val resolvedIntent = if (intent == "steer") "steer" else "queue"
        val payload = JSONObject()
            .put("requestId", reqId)
            .put("kind", "session.message")
            .put("targetDeviceId", resolvedHostId)
            .put("sessionId", sid)
            .put("text", text)
            .put("intent", resolvedIntent)
        if (uploaded.length() > 0) {
            payload.put("attachments", uploaded)
        }
        val res = api.postCommand(host, payload)
        resolvedChat to res
    }

    suspend fun renameRemoteSession(host: HostIdentity, sessionId: String, title: String) = withContext(Dispatchers.IO) {
        if (sessionId.isBlank() || title.isBlank()) return@withContext
        api.business(
            host,
            "/personal/v1/sessions/$sessionId/metadata",
            "PATCH",
            JSONObject().put("title", title.trim().take(256)),
        )
    }

    suspend fun archiveRemoteSession(host: HostIdentity, sessionId: String) = withContext(Dispatchers.IO) {
        if (sessionId.isBlank()) return@withContext
        api.sessionLifecycle(host, sessionId, "archive", forgetMemories = false)
    }

    suspend fun stopSession(host: HostIdentity, hostId: String, sessionId: String) = withContext(Dispatchers.IO) {
        if (sessionId.isBlank()) return@withContext
        val resolvedHostId = hostId.ifBlank { host.hostId }
        val payload = JSONObject()
            .put("kind", "session.cancel")
            .put("targetDeviceId", resolvedHostId)
            .put("sessionId", sessionId)
            .put("requestId", "stop-${UUID.randomUUID()}")
        api.postCommand(host, payload)
    }

    suspend fun setApprovalMode(host: HostIdentity, chat: ChatConversation, mode: ApprovalMode): ApprovalMode =
        withContext(Dispatchers.IO) {
            val saved = if (chat.sessionId.isNotBlank()) {
                api.business(
                    host,
                    "/personal/v1/sessions/${chat.sessionId}/approval-mode",
                    "PATCH",
                    JSONObject().put("mode", mode.key),
                ).optString("mode", mode.key)
            } else {
                api.business(
                    host,
                    "/personal/v1/chats/${chat.id}",
                    "PATCH",
                    JSONObject().put("approvalMode", mode.key),
                ).optJSONObject("chat")?.optString("approvalMode", mode.key) ?: mode.key
            }
            ApprovalMode.fromKey(saved)
        }

    /**
     * Reads /personal/v1/model-services first so human-readable model names and provider groupings
     * are preserved instead of raw private-model-* profile IDs.
     */
    suspend fun listHostModels(host: HostIdentity): List<ModelOption> = withContext(Dispatchers.IO) {
        val svcRes = runCatching {
            api.business(host, "/personal/v1/model-services", "GET", null)
        }.getOrNull()

        if (svcRes != null) {
            val currentProfile = svcRes.optJSONObject("modelSettings")?.optString("currentChatModelProfileId").orEmpty()
                .ifBlank { svcRes.optJSONObject("modelSettings")?.optString("defaultModelProfileId").orEmpty() }
            val result = mutableListOf<ModelOption>()
            val seenProfileIds = mutableSetOf<String>()

            val services = svcRes.optJSONArray("services").toObjects()
            for (svc in services) {
                val serviceId = svc.optString("serviceId")
                val serviceName = svc.optString("name").ifBlank { "电脑模型服务" }
                val selectedModelId = svc.optString("selectedModelId")
                val models = svc.optJSONArray("models").toObjects()
                for (m in models) {
                    if (!m.optBoolean("enabled", true)) continue
                    val modelId = m.optString("modelId")
                    val profileId = m.optString("profileId").ifBlank { modelId }
                    val displayName = m.optString("name")
                        .ifBlank { m.optString("displayName") }
                        .ifBlank { modelId }
                    val isSelected = (currentProfile.isNotBlank() && profileId == currentProfile) ||
                        (currentProfile.isBlank() && modelId == selectedModelId)
                    val caps = m.optJSONObject("capabilities")
                    val deep = m.optJSONObject("deepThinking")
                    seenProfileIds += profileId
                    result += ModelOption(
                        id = profileId,
                        displayName = displayName,
                        providerName = serviceName,
                        source = "host",
                        serviceId = serviceId,
                        endpoint = modelId,
                        selected = isSelected,
                        supportsVision = caps?.optBoolean("vision", false) == true,
                        supportsThinking = deep?.optBoolean("supported", false) == true,
                    )
                }
            }

            // Include any standalone configured profiles from visible models[] not already in services[]
            for (m in svcRes.optJSONArray("models").toObjects()) {
                val pid = m.optString("id").ifBlank { m.optString("profileId") }
                if (pid.isBlank() || pid in seenProfileIds || !m.optBoolean("configured", true)) continue
                val modelName = m.optString("model").ifBlank { m.optString("modelId") }
                val label = m.optString("name")
                    .ifBlank { m.optString("displayName") }
                    .ifBlank { modelName }
                    .ifBlank { pid }
                if (label.startsWith("private-model-") && modelName.isBlank()) continue
                val caps = m.optJSONObject("capabilities")
                val deep = m.optJSONObject("deepThinking")
                result += ModelOption(
                    id = pid,
                    displayName = if (label.startsWith("private-model-") && modelName.isNotBlank()) modelName else label,
                    providerName = m.optString("providerName").ifBlank { "电脑模型" },
                    source = "host",
                    endpoint = modelName,
                    selected = pid == currentProfile || m.optBoolean("selected", false),
                    supportsVision = caps?.optBoolean("vision", false) == true,
                    supportsThinking = deep?.optBoolean("supported", false) == true,
                )
            }
            if (result.isNotEmpty()) return@withContext result
        }

        // Fallback to /personal/v1/models
        val res = runCatching { api.hostModels(host) }.getOrNull() ?: return@withContext emptyList()
        val selectedId = res.optString("selectedProfileId")
        res.optJSONArray("models").toObjects().mapNotNull { m ->
            val pid = m.optString("id").ifBlank { m.optString("profileId") }
            if (pid.isBlank()) return@mapNotNull null
            val modelName = m.optString("model").ifBlank { m.optString("modelId") }
            val name = m.optString("name").ifBlank { m.optString("displayName") }.ifBlank { modelName }.ifBlank { pid }
            val caps = m.optJSONObject("capabilities")
            val deep = m.optJSONObject("deepThinking")
            ModelOption(
                id = pid,
                displayName = if (name.startsWith("private-model-") && modelName.isNotBlank()) modelName else name,
                providerName = m.optString("providerName").ifBlank { "电脑模型" },
                source = "host",
                endpoint = modelName,
                selected = pid == selectedId || m.optBoolean("selected", false),
                supportsVision = caps?.optBoolean("vision", false) == true,
                supportsThinking = deep?.optBoolean("supported", false) == true,
            )
        }
    }

    suspend fun fetchSessionThinking(host: HostIdentity, sessionId: String): HostThinkingState? = withContext(Dispatchers.IO) {
        if (sessionId.isBlank()) return@withContext null
        val res = runCatching {
            api.business(host, "/personal/v1/sessions/$sessionId/thinking", "GET", null)
        }.getOrNull() ?: return@withContext null
        HostThinkingState(
            supported = res.optBoolean("supported", false),
            enabled = res.optBoolean("enabled", false),
            effort = ThinkingEffort.fromKey(res.cleanString("effort")),
        )
    }

    suspend fun setSessionThinking(host: HostIdentity, sessionId: String, effort: ThinkingEffort): HostThinkingState =
        withContext(Dispatchers.IO) {
            val body = JSONObject()
                .put("effort", effort.key)
                .put("enabled", effort != ThinkingEffort.Off)
            val res = api.business(host, "/personal/v1/sessions/$sessionId/thinking", "PATCH", body)
            HostThinkingState(
                supported = res.optBoolean("supported", effort != ThinkingEffort.Off),
                enabled = res.optBoolean("enabled", effort != ThinkingEffort.Off),
                effort = ThinkingEffort.fromKey(res.cleanString("effort").ifBlank { effort.key }),
            )
        }

    suspend fun selectHostModel(
        host: HostIdentity,
        option: ModelOption,
        sessionId: String? = null,
    ) = withContext(Dispatchers.IO) {
        val sid = sessionId?.trim()?.takeIf { it.isNotBlank() }
        if (option.serviceId.startsWith("model-service-") && option.endpoint.isNotBlank()) {
            val body = JSONObject().put("modelId", option.endpoint)
            if (sid != null) {
                body.put("sessionId", sid)
            }
            api.business(
                host,
                "/personal/v1/model-services/${option.serviceId}/select",
                "POST",
                body,
            )
        } else {
            api.business(
                host,
                "/personal/v1/settings/models",
                "PATCH",
                JSONObject().put("defaultModelProfileId", option.id),
            )
        }
    }

    suspend fun listProjects(host: HostIdentity): List<HostProject> = withContext(Dispatchers.IO) {
        val res = runCatching { api.projects(host) }.getOrNull() ?: return@withContext emptyList()
        res.optJSONArray("projects").toObjects().map { p ->
            HostProject(
                id = p.cleanString("projectId").ifBlank { p.cleanString("id") },
                name = p.cleanString("name").ifBlank { p.cleanString("displayName").ifBlank { "项目" } },
                rootPath = p.cleanString("rootPath").ifBlank { p.cleanString("path") },
                revoked = p.optBoolean("revoked", false),
            )
        }.filter { it.id.isNotBlank() && !it.revoked }
    }

    // ---- Host Settings APIs ----

    suspend fun loadPersonalization(host: HostIdentity): JSONObject = withContext(Dispatchers.IO) {
        api.business(host, "/personal/v1/settings/personalization", "GET", null)
            .optJSONObject("settings") ?: JSONObject()
    }

    suspend fun savePersonalization(host: HostIdentity, patch: JSONObject): JSONObject = withContext(Dispatchers.IO) {
        api.business(host, "/personal/v1/settings/personalization", "PATCH", patch)
            .optJSONObject("settings") ?: JSONObject()
    }

    suspend fun loadApprovalSettings(host: HostIdentity): JSONObject = withContext(Dispatchers.IO) {
        api.business(host, "/personal/v1/settings/approvals", "GET", null)
    }

    suspend fun saveApprovalSettings(host: HostIdentity, patch: JSONObject): JSONObject = withContext(Dispatchers.IO) {
        api.business(host, "/personal/v1/settings/approvals", "PATCH", patch)
    }

    suspend fun loadNotificationSettings(host: HostIdentity): JSONObject = withContext(Dispatchers.IO) {
        api.business(host, "/personal/v1/settings/notifications", "GET", null)
            .optJSONObject("settings") ?: JSONObject()
    }

    suspend fun saveNotificationSettings(host: HostIdentity, patch: JSONObject): JSONObject = withContext(Dispatchers.IO) {
        api.business(host, "/personal/v1/settings/notifications", "PATCH", patch)
            .optJSONObject("settings") ?: JSONObject()
    }

    suspend fun sendTestNotification(host: HostIdentity) = withContext(Dispatchers.IO) {
        api.business(host, "/personal/v1/settings/notifications/test", "POST", JSONObject())
    }

    suspend fun loadMemory(host: HostIdentity, kind: String = "all", query: String = ""): MemoryOverview =
        withContext(Dispatchers.IO) {
            val status = runCatching {
                api.business(host, "/personal/v1/memory/status", "GET", null)
            }.getOrNull()
            val state = status?.optString("state")?.ifBlank { "unknown" } ?: "unavailable"
            val params = buildList {
                if (kind != "all") add("kind=$kind")
                if (query.isNotBlank()) add("query=${URLEncoder.encode(query.trim(), "UTF-8")}")
                add("limit=50")
            }.joinToString("&")
            val itemsRes = runCatching {
                api.business(host, "/personal/v1/memory/items?$params", "GET", null)
            }.getOrNull()
            val items = itemsRes?.optJSONArray("items").toObjects().map { row ->
                MemoryEntryItem(
                    id = row.optString("id"),
                    kind = row.optString("kind", "cognition"),
                    text = row.optString("text").ifBlank { row.optString("summary") },
                    updatedAt = row.optString("updatedAt").ifBlank { row.optString("createdAt") },
                )
            }
            MemoryOverview(state = state, items = items)
        }

    private fun encodeMemoryId(id: String): String = id.replace(":", "%3A")

    suspend fun loadMemorySphere(host: HostIdentity, limit: Int = 2500): Pair<MemorySphereSnapshot, String> =
        withContext(Dispatchers.IO) {
            val statusObj = runCatching {
                api.business(host, "/personal/v1/memory/status", "GET", null)
            }.getOrNull()
            val sphereObj = runCatching {
                api.business(host, "/personal/v1/memory/sphere?limit=${limit.coerceIn(20, 2500)}&includeEpisodes=true", "GET", null)
            }.getOrElse {
                // Graceful fallback for older desktop hosts without /sphere
                val legacy = api.business(host, "/personal/v1/memory/items?kind=all&limit=50", "GET", null)
                val portraitRes = runCatching { api.business(host, "/personal/v1/memory/portrait", "GET", null) }.getOrNull()
                val queueRes = runCatching { api.business(host, "/personal/v1/memory/cleanup-queue", "GET", null) }.getOrNull()
                JSONObject()
                    .put("items", legacy.optJSONArray("items") ?: JSONArray())
                    .put("worldRevision", legacy.optInt("worldRevision", 0))
                    .apply {
                        portraitRes?.optJSONObject("portrait")?.let { put("portrait", it) }
                        if (queueRes != null) put("cleanupQueue", queueRes)
                    }
            }
            val nowMs = System.currentTimeMillis()
            val snapshot = MemoryJsonParser.parseSphereResponse(sphereObj, statusObj, nowMs)
            val cacheJson = MemoryJsonParser.buildCachePayload(sphereObj, statusObj)
            snapshot to cacheJson
        }

    suspend fun addManualMemory(
        host: HostIdentity,
        text: String,
        layer: String = "profile",
        pinned: Boolean = false,
        topic: String = "",
    ): MemorySphereItem = withContext(Dispatchers.IO) {
        val body = JSONObject()
            .put("text", text.trim())
            .put("layer", if (layer == "task") "task" else "profile")
            .put("pinned", pinned)
        if (topic.isNotBlank()) body.put("topic", topic.trim().take(60))
        val res = api.business(host, "/personal/v1/memory/manual", "POST", body)
        MemoryJsonParser.parseItem(res.optJSONObject("item") ?: res)
    }

    suspend fun patchMemoryItem(
        host: HostIdentity,
        kind: String,
        id: String,
        text: String? = null,
        pinned: Boolean? = null,
        muted: Boolean? = null,
    ): MemorySphereItem? = withContext(Dispatchers.IO) {
        val body = JSONObject()
        if (text != null) body.put("text", text.trim())
        if (pinned != null) body.put("pinned", pinned)
        if (muted != null) body.put("muted", muted)
        val res = api.business(host, "/personal/v1/memory/items/$kind/${encodeMemoryId(id)}", "PATCH", body)
        res.optJSONObject("item")?.let { MemoryJsonParser.parseItem(it) }
    }

    suspend fun activateMemoryItem(host: HostIdentity, kind: String, id: String) = withContext(Dispatchers.IO) {
        api.business(host, "/personal/v1/memory/items/$kind/${encodeMemoryId(id)}/activate", "POST", JSONObject())
    }

    suspend fun deleteMemoryItem(host: HostIdentity, kind: String, id: String) = withContext(Dispatchers.IO) {
        when (kind) {
            "manual" -> api.business(host, "/personal/v1/memory/manual/${encodeMemoryId(id)}", "DELETE", null)
            "episode" -> api.business(host, "/personal/v1/memory/items/episode/${encodeMemoryId(id)}", "DELETE", null)
            else -> {
                val item = JSONObject().put("kind", kind).put("id", id)
                val body = JSONObject()
                    .put("items", JSONArray().put(item))
                    .put("deleteConversationSnippets", false)
                api.business(host, "/personal/v1/memory/batch-delete", "POST", body)
            }
        }
    }

    suspend fun loadMemorySources(host: HostIdentity, kind: String, id: String): List<MemorySourceItem> =
        withContext(Dispatchers.IO) {
            if (kind == "manual" || kind == "episode") return@withContext emptyList()
            val res = api.business(host, "/personal/v1/memory/items/$kind/${encodeMemoryId(id)}/sources", "GET", null)
            MemoryJsonParser.parseSources(res)
        }

    suspend fun restoreMemoryRevision(host: HostIdentity, id: String, version: Int) = withContext(Dispatchers.IO) {
        api.business(
            host,
            "/personal/v1/memory/items/manual/${encodeMemoryId(id)}/restore-revision",
            "POST",
            JSONObject().put("version", version),
        )
    }

    suspend fun refreshMemoryPortrait(host: HostIdentity): MemoryPortrait? = withContext(Dispatchers.IO) {
        val res = api.business(host, "/personal/v1/memory/portrait", "POST", JSONObject().put("action", "refresh"))
        MemoryJsonParser.parsePortrait(res.optJSONObject("portrait"))
    }

    suspend fun saveMemoryPortrait(host: HostIdentity, bullets: List<String>): MemoryPortrait? =
        withContext(Dispatchers.IO) {
            val arr = JSONArray()
            bullets.map { it.trim() }.filter { it.isNotBlank() }.forEach { arr.put(it) }
            val body = JSONObject().put("action", "save").put("bullets", arr)
            val res = api.business(host, "/personal/v1/memory/portrait", "POST", body)
            MemoryJsonParser.parsePortrait(res.optJSONObject("portrait"))
        }

    suspend fun searchMemoryHistory(host: HostIdentity, query: String, limit: Int = 18): List<MemoryTimelineHit> =
        withContext(Dispatchers.IO) {
            val q = URLEncoder.encode(query.trim().take(120), "UTF-8")
            val path = if (q.isNotBlank()) "/personal/v1/memory/history?query=$q&limit=$limit" else "/personal/v1/memory/history?limit=$limit"
            val res = api.business(host, path, "GET", null)
            MemoryJsonParser.parseTimelineHits(res)
        }

    suspend fun updateMemoryConsolidation(host: HostIdentity, patch: JSONObject): MemoryConsolidationState? =
        withContext(Dispatchers.IO) {
            val res = api.business(host, "/personal/v1/memory/consolidation", "PATCH", patch)
            MemoryJsonParser.parseConsolidation(res.optJSONObject("consolidation"))
        }

    suspend fun runMemoryConsolidation(host: HostIdentity): MemoryConsolidationState? = withContext(Dispatchers.IO) {
        val res = api.business(host, "/personal/v1/memory/consolidation/run", "POST", JSONObject())
        MemoryJsonParser.parseConsolidation(res.optJSONObject("consolidation") ?: res)
    }

    suspend fun cleanupQueueAction(host: HostIdentity, action: String, ids: List<String>? = null) =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("action", action)
            if (!ids.isNullOrEmpty()) {
                val arr = JSONArray()
                ids.forEach { arr.put(it) }
                body.put("ids", arr)
            }
            api.business(host, "/personal/v1/memory/cleanup-queue", "POST", body)
        }

    suspend fun recoverMemoryDiagnostic(host: HostIdentity, action: String) = withContext(Dispatchers.IO) {
        api.business(host, "/personal/v1/memory/diagnostics/recover", "POST", JSONObject().put("action", action))
    }

    suspend fun loadUsage(
        host: HostIdentity,
        modelNames: Map<String, String> = emptyMap(),
        sessionNames: Map<String, String> = emptyMap(),
        month: String? = null,
    ): UsageSummaryData = withContext(Dispatchers.IO) {
        val monthParam = if (!month.isNullOrBlank()) "&month=${URLEncoder.encode(month, "UTF-8")}" else ""
        val res = api.business(host, "/personal/v1/usage?timeZone=Asia%2FShanghai$monthParam", "GET", null)
        val sum = res.optJSONObject("summary") ?: res
        val total = sum.optJSONObject("total") ?: res.optJSONObject("total") ?: JSONObject()
        fun fmtCost(v: Double) = "¥${String.format("%.4f", v)}"
        fun fmtRow(cost: Double, requests: Int): String =
            if (cost > 0.0) "${fmtCost(cost)} · ${requests}次" else "${requests}次"
        val modelsArr = sum.optJSONArray("models") ?: res.optJSONArray("models")
        val byModel = modelsArr.toObjects().map { m ->
            val pid = m.cleanString("profileId")
            val label = m.cleanString("name")
                .ifBlank { modelNames[pid].orEmpty() }
                .ifBlank { if (pid.startsWith("private-model-")) "电脑模型" else pid }
                .ifBlank { "模型" }
            label to fmtRow(m.optDouble("cost", 0.0), m.optInt("requests", 0))
        }
        val sessionsArr = sum.optJSONArray("sessions") ?: res.optJSONArray("sessions")
        val bySession = sessionsArr.toObjects().take(15).map { s ->
            val sid = s.cleanString("sessionId")
            val label = s.cleanString("name")
                .ifBlank { sessionNames[sid].orEmpty() }
                .ifBlank { "对话" }
            label to fmtRow(s.optDouble("cost", 0.0), s.optInt("requests", 0))
        }
        val budget = sum.optJSONObject("budget") ?: res.optJSONObject("budget")
        val budgetNotice = when (budget?.cleanString("state")) {
            "blocked" -> "本月预算已达上限，云端模型已暂停。"
            "warning" -> "本月用量已超过预算的 80%。"
            else -> res.cleanString("notice")
        }
        val reqCount = total.optInt("requests", 0)
        val extraNotice = if (budgetNotice.isNotBlank()) budgetNotice
        else if (reqCount > 0) "本月累计请求 $reqCount 次（本地模型不计费）" else ""
        UsageSummaryData(
            month = sum.cleanString("month").ifBlank { "本月" },
            totalCostText = fmtCost(total.optDouble("cost", 0.0)),
            inputTokens = total.optLong("inputTokens", 0L),
            outputTokens = total.optLong("outputTokens", 0L),
            notice = extraNotice,
            byModel = byModel,
            bySession = bySession,
        )
    }

    suspend fun loadSystemStatus(host: HostIdentity): SystemStatusData = withContext(Dispatchers.IO) {
        val res = api.business(host, "/personal/v1/system", "GET", null)
        val comps = mutableListOf<SystemComponentRow>()
        val compNames = mapOf(
            "host" to "电脑服务",
            "model" to "模型运行",
            "memory" to "记忆引擎",
            "relay" to "远程通道",
            "runtime" to "执行引擎",
        )
        res.optJSONArray("components").toObjects().forEach { c ->
            val id = c.cleanString("id")
            comps += SystemComponentRow(
                name = c.cleanString("name").ifBlank { compNames[id] ?: id },
                label = c.cleanString("label").ifBlank { c.cleanString("status").ifBlank { c.cleanString("state") } },
                state = c.cleanString("state").ifBlank { "ok" },
                description = c.cleanString("description"),
            )
        }
        if (comps.isEmpty()) {
            res.optJSONObject("components")?.let { obj ->
                for (k in obj.keys()) {
                    val c = obj.optJSONObject(k) ?: continue
                    comps += SystemComponentRow(
                        name = c.cleanString("name").ifBlank { compNames[k] ?: k },
                        label = c.cleanString("label").ifBlank { c.cleanString("state") },
                        state = c.cleanString("state").ifBlank { "ok" },
                        description = c.cleanString("description"),
                    )
                }
            }
        }
        val metrics = res.optJSONObject("performance") ?: res.optJSONObject("metrics")
        fun metricText(key: String): String {
            val m = metrics?.optJSONObject(key) ?: return "尚未记录"
            val display = m.cleanString("display").ifBlank { m.cleanString("label") }
            if (display.isNotBlank()) return display
            if (m.isNull("value")) return m.cleanString("reference").ifBlank { "尚未记录" }
            val value = m.optDouble("value", Double.NaN)
            if (value.isNaN()) return "尚未记录"
            val unit = m.cleanString("unit")
            val ref = m.cleanString("reference")
            val formatted = when (unit) {
                "bytes" -> {
                    val mb = value / (1024.0 * 1024.0)
                    if (mb >= 1024.0) String.format("%.2f GB", mb / 1024.0) else "${mb.toLong()} MB"
                }
                "ms" -> if (value >= 1000.0) String.format("%.1f 秒", value / 1000.0) else "${value.toLong()} ms"
                else -> "${value.toLong()} $unit".trim()
            }
            return if (ref.isNotBlank() && ref != "尚未记录") "$formatted（$ref）" else formatted
        }
        SystemStatusData(
            components = comps,
            startupText = metricText("startup"),
            firstTokenText = metricText("firstToken"),
            memoryText = metricText("memory"),
            canRestart = res.optBoolean("canRestart", false),
        )
    }

    suspend fun restartSystemComponent(host: HostIdentity, component: String) = withContext(Dispatchers.IO) {
        api.business(host, "/personal/v1/system/$component/restart", "POST", JSONObject())
    }

    suspend fun listDevices(host: HostIdentity): List<HostDeviceItem> = withContext(Dispatchers.IO) {
        val res = api.devices(host)
        res.optJSONArray("devices").toObjects().filter { !it.optBoolean("revoked", false) }.map { d ->
            HostDeviceItem(
                id = d.optString("id"),
                name = d.optString("name").ifBlank { "已登录设备" },
                current = d.optBoolean("current", false),
                lastSeenAt = d.optString("lastSeenAt").ifBlank { d.optString("createdAt") },
            )
        }
    }

    suspend fun revokeDevice(host: HostIdentity, deviceId: String) = withContext(Dispatchers.IO) {
        api.revokeDevice(host, deviceId)
    }

    suspend fun listArchivedSessions(host: HostIdentity): List<ArchivedSessionItem> = withContext(Dispatchers.IO) {
        val res = api.remoteSessions(host)
        res.optJSONArray("sessions").toObjects()
            .filter { it.optBoolean("archived", false) }
            .map { s ->
                ArchivedSessionItem(
                    sessionId = s.optString("sessionId").ifBlank { s.optString("id") },
                    title = s.optString("title").ifBlank { "未命名对话" },
                    updatedAt = s.optString("updatedAt"),
                )
            }
    }

    suspend fun unarchiveSession(host: HostIdentity, sessionId: String) = withContext(Dispatchers.IO) {
        api.sessionLifecycle(host, sessionId, "unarchive", forgetMemories = false)
    }

    suspend fun deleteRemoteSession(host: HostIdentity, sessionId: String) = withContext(Dispatchers.IO) {
        api.sessionLifecycle(host, sessionId, "delete", forgetMemories = false)
    }

    // ---- Secondary Modules ----

    suspend fun listActivity(host: HostIdentity): List<FeedItem> = withContext(Dispatchers.IO) {
        val res = api.business(host, "/personal/v1/activity?limit=50", "GET", null)
        res.optJSONArray("items").toObjects().map { row ->
            val source = row.optJSONObject("source")
            FeedItem(
                id = row.optString("id"),
                type = row.optString("type"),
                title = row.optString("title").ifBlank { "新动态" },
                summary = row.optString("summary"),
                at = row.optString("at"),
                read = row.optBoolean("read", false),
                chatId = source?.optString("chatId").orEmpty(),
                sessionId = source?.optString("sessionId").orEmpty(),
            )
        }
    }

    suspend fun markActivityRead(host: HostIdentity, itemId: String? = null) = withContext(Dispatchers.IO) {
        val path = if (itemId.isNullOrBlank()) "/personal/v1/activity/read" else "/personal/v1/activity/$itemId/read"
        api.business(host, path, "POST", JSONObject())
    }

    suspend fun listGoalsAndSchedules(host: HostIdentity): Pair<List<GoalItem>, List<ScheduleItem>> =
        withContext(Dispatchers.IO) {
            val goalsRes = runCatching { api.business(host, "/personal/v1/goals", "GET", null) }.getOrNull()
            val goalsArr = goalsRes?.optJSONArray("items") ?: goalsRes?.optJSONArray("goals")
            val goals = goalsArr.toObjects().map { g ->
                val src = g.optJSONObject("source")
                GoalItem(
                    id = g.cleanString("id").ifBlank { g.cleanString("goalId") },
                    title = g.cleanString("title").ifBlank { g.cleanString("objective").lineSequence().firstOrNull().orEmpty() }.ifBlank { "目标" },
                    summary = g.cleanString("progress").ifBlank { g.cleanString("summary") }.ifBlank { g.cleanString("description") },
                    status = g.cleanString("status").ifBlank { "active" },
                    updatedAt = g.cleanString("updatedAt").ifBlank { g.cleanString("conversationTitle") },
                    sessionId = src?.cleanString("sessionId").orEmpty().ifBlank { g.cleanString("sessionId") },
                    revision = g.optInt("revision", 1).coerceAtLeast(1),
                )
            }
            val schedRes = runCatching { api.business(host, "/personal/v1/schedules", "GET", null) }.getOrNull()
            val schedArr = schedRes?.optJSONArray("items") ?: schedRes?.optJSONArray("schedules")
            val schedules = schedArr.toObjects().map { s ->
                ScheduleItem(
                    id = s.cleanString("id").ifBlank { s.cleanString("scheduleId") },
                    groupId = s.cleanString("sessionId").ifBlank { s.cleanString("groupId").ifBlank { "default" } },
                    title = s.cleanString("text").ifBlank { s.cleanString("title") }.ifBlank { s.cleanString("name").ifBlank { "定时任务" } },
                    cadence = s.cleanString("cadence").ifBlank { s.cleanString("cron") }.ifBlank { s.cleanString("kind") },
                    paused = s.optBoolean("paused", s.cleanString("status") == "paused"),
                    nextRunAt = s.cleanString("nextRunAt").ifBlank { s.cleanString("nextFireAt") },
                )
            }
            goals to schedules
        }

    suspend fun createGoal(
        host: HostIdentity,
        hostId: String,
        sessionId: String,
        modelProfileId: String,
        title: String,
        description: String,
    ) = withContext(Dispatchers.IO) {
        val sid = sessionId.ifBlank { createHostSession(host, hostId, modelProfileId) }
        val body = JSONObject()
            .put("requestId", "native-goal-${UUID.randomUUID()}")
            .put("sessionId", sid)
            .put("title", title.trim().replace('\n', ' ').take(160))
        if (description.isNotBlank()) body.put("description", description.trim())
        api.business(host, "/personal/v1/goals", "POST", body)
    }

    suspend fun completeGoal(host: HostIdentity, goal: GoalItem) = withContext(Dispatchers.IO) {
        val sid = goal.sessionId.ifBlank { goal.id }
        val body = JSONObject()
            .put("requestId", "native-goal-done-${UUID.randomUUID()}")
            .put("ref", JSONObject().put("id", goal.id).put("revision", goal.revision.coerceAtLeast(1)))
        api.business(host, "/personal/v1/goals/$sid/complete", "POST", body)
    }

    suspend fun toggleSchedule(host: HostIdentity, item: ScheduleItem) = withContext(Dispatchers.IO) {
        val action = if (item.paused) "resume" else "pause"
        api.business(host, "/personal/v1/schedules/${item.groupId}/${item.id}/$action", "POST", JSONObject())
    }

    suspend fun listLibrary(host: HostIdentity, query: String = ""): List<LibraryItem> = withContext(Dispatchers.IO) {
        val q = if (query.isBlank()) "" else "?search=${URLEncoder.encode(query.trim(), "UTF-8")}"
        val res = api.business(host, "/personal/v1/library$q", "GET", null)
        val rows = res.optJSONArray("items") ?: res.optJSONArray("files") ?: JSONArray()
        rows.toObjects().map { f ->
            val type = f.optString("type").ifBlank { f.optString("kind", "file") }
            val typeLabel = when (type) {
                "document" -> "文档"
                "spreadsheet" -> "表格"
                "image" -> "图片"
                "code" -> "代码"
                else -> "文件"
            }
            val projectName = f.optString("projectName").takeIf { it.isNotBlank() && it != "null" }
            val size = f.optLong("size", f.optLong("sizeBytes", 0L))
            val sizeLabel = when {
                size >= 1024 * 1024 -> String.format("%.1f MB", size / (1024.0 * 1024.0))
                size >= 1024 -> "${size / 1024} KB"
                size > 0 -> "$size B"
                else -> ""
            }
            val meta = listOfNotNull(typeLabel, projectName, sizeLabel.takeIf { it.isNotBlank() }).joinToString(" · ")
            LibraryItem(
                id = f.optString("id").ifBlank { f.optString("artifactId") },
                title = f.optString("fileName").ifBlank { f.optString("title") }.ifBlank { f.optString("name").ifBlank { "文件" } },
                kind = type,
                mimeType = meta.ifBlank { f.optString("mimeType", "文件") },
                updatedAt = f.optString("modifiedAt").ifBlank { f.optString("updatedAt") }.ifBlank { f.optString("createdAt") },
                sizeBytes = size,
                summary = f.optString("summary"),
            )
        }
    }

    suspend fun previewLibraryItem(host: HostIdentity, itemId: String): LibraryPreviewResult = withContext(Dispatchers.IO) {
        val res = api.business(host, "/personal/v1/library/$itemId/preview", "GET", null)
        val kind = res.cleanString("kind").ifBlank { "text" }
        when (kind) {
            "image" -> {
                val b64 = res.cleanString("data")
                val bytes = runCatching { Base64.getDecoder().decode(b64) }.getOrNull()
                if (bytes != null && bytes.isNotEmpty()) LibraryPreviewResult("image", imageBytes = bytes)
                else LibraryPreviewResult("unsupported", "图片数据无法解码。")
            }
            "missing" -> LibraryPreviewResult("missing", "电脑上的原文件已被移动或删除。")
            "unsupported" -> {
                val reason = if (res.cleanString("reason") == "too_large") "文件体积过大，暂不支持在手机端直接预览。"
                else "该文件类型暂不支持在手机端直接预览。"
                LibraryPreviewResult("unsupported", reason)
            }
            "pdf" -> LibraryPreviewResult("unsupported", "PDF 文件请在电脑端打开查看。")
            else -> {
                val txt = res.cleanString("text").ifBlank { res.cleanString("content") }
                    .ifBlank { "该文件暂不支持直接预览。" }
                LibraryPreviewResult(kind, txt)
            }
        }
    }

    // ---- Health Sync (Android Health Connect -> Windows Host) ----

    suspend fun syncHealthRecords(host: HostIdentity, days: List<DailyHealthSummary>): Int = withContext(Dispatchers.IO) {
        val valid = days.filter { it.hasAnyData }
        if (valid.isEmpty()) return@withContext 0
        val arr = JSONArray()
        valid.forEach { arr.put(it.toHostBatchItem()) }
        api.business(
            host,
            "/personal/v1/health/records/batch",
            "PUT",
            JSONObject().put("items", arr),
        )
        valid.size
    }

    suspend fun fetchHealthOverview(host: HostIdentity): JSONObject? = withContext(Dispatchers.IO) {
        runCatching { api.business(host, "/personal/v1/health/overview", "GET", null) }.getOrNull()
    }
}

internal fun parseHostApprovalRow(row: JSONObject, fallbackSessionId: String): ApprovalItem {
    fun str(key: String): String =
        if (row.isNull(key)) "" else row.optString(key).takeUnless { it == "null" }.orEmpty().trim()

    val toolName = str("toolName")
    val intent = str("intent")
    val rawReason = str("reason")
    val isWorkSwitch = intent == "work-switch" || rawReason.startsWith("[weftmate:work-switch]")
    val cleanReason = rawReason.removePrefix("[weftmate:work-switch]").trim()
    val rawTitle = str("title")
    val title = when {
        isWorkSwitch -> rawTitle.ifBlank { "切换到电脑工作模式" }
        rawTitle.isNotBlank() -> rawTitle
        toolName.isNotBlank() -> toolName
        else -> "需要确认操作"
    }
    val detail = str("summary")
        .ifBlank { str("description") }
        .ifBlank { cleanReason }
    val riskArr = row.optJSONArray("riskCategories")
    val hasRiskCategories = riskArr != null && riskArr.length() > 0
    val canConversationCategory = !isWorkSwitch && hasRiskCategories && !toolName.startsWith("mcp__c_")

    return ApprovalItem(
        id = str("approvalId").ifBlank { str("id") },
        sessionId = str("sessionId").ifBlank { fallbackSessionId },
        title = title,
        detail = detail,
        command = str("command").ifBlank { str("path") },
        category = str("category"),
        status = str("status").ifBlank { "pending" },
        outcome = str("outcome").ifBlank { str("decisionOutcome") },
        toolName = toolName,
        intent = intent,
        reason = rawReason,
        workProjectId = str("workProjectId"),
        workSessionId = str("workSessionId"),
        canConversationCategory = canConversationCategory,
        canAlwaysAllow = !isWorkSwitch && row.optBoolean("canAlwaysAllow", false),
    )
}
