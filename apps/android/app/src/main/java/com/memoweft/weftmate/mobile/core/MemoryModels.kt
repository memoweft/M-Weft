package com.memoweft.weftmate.mobile.core

import androidx.compose.runtime.Immutable
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.max
import kotlin.math.min

@Immutable
data class MemoryRevisionItem(
    val version: Int,
    val text: String,
    val updatedAt: String = "",
    val reason: String = "",
)

@Immutable
data class MemorySourceItem(
    val evidenceId: String,
    val summary: String,
    val recordedAt: String = "",
    val sessionId: String = "",
    val currentnessState: String = "",
)

@Immutable
data class MemorySphereItem(
    val id: String,
    val kind: String,
    val layer: String = "profile",
    val title: String = "",
    val text: String = "",
    val displayText: String = "",
    val isSecret: Boolean = false,
    val topic: String = "",
    val domain: String = "个人与生活",
    val tags: List<String> = emptyList(),
    val pinned: Boolean = false,
    val muted: Boolean = false,
    val expired: Boolean = false,
    val status: String = "active",
    val createdAt: String = "",
    val updatedAt: String = "",
    val occurredAt: String = "",
    val recallCount: Int = 0,
    val lastAccessedAt: String = "",
    val stabilityDays: Double = 21.0,
    val strength: Float = 0.75f,
    val recency: Float = 0.5f,
    val confidence: Float = 0.8f,
    val retentionStage: String = "active", // pinned | active | fading | dormant
    val agentNote: String = "",
    val userQuote: String = "",
    val assistantOutcome: String = "",
    val sourceChannel: String = "desktop",
    val sourceSessionId: String = "",
    val sourceConversationIds: List<String> = emptyList(),
    val revisions: List<MemoryRevisionItem> = emptyList(),
    val links: List<String> = emptyList(),
) {
    val key: String get() = "$kind:$id"
    val effectiveTime: String get() = occurredAt.ifBlank { updatedAt }.ifBlank { createdAt }
    val safeDisplayText: String get() = displayText.ifBlank { text }
    val primarySessionId: String get() = sourceSessionId.ifBlank { sourceConversationIds.firstOrNull().orEmpty() }
    val isDormant: Boolean get() = !pinned && (retentionStage == "dormant" || strength < 0.30f || expired || muted)
}

@Immutable
data class MemoryCompanionStats(
    val totalCount: Int = 0,
    val activeCount: Int = 0,
    val fadingCount: Int = 0,
    val dormantCount: Int = 0,
    val pinnedCount: Int = 0,
    val companionDays: Int = 0,
)

@Immutable
data class MemoryPortrait(
    val bullets: List<String> = emptyList(),
    val updatedAt: String = "",
    val manual: Boolean = false,
)

@Immutable
data class MemoryConsolidationConfig(
    val enabled: Boolean = true,
    val windowMode: String = "idle_30m", // idle_30m | night_02_05 | night_23_06
    val autoPolish: Boolean = true,
    val autoMerge: Boolean = true,
    val autoCleanNoise: Boolean = true,
    val archiveOnly: Boolean = true,
)

@Immutable
data class MemoryConsolidationLog(
    val id: String,
    val at: String,
    val summary: String,
    val manual: Boolean = false,
    val polishedCount: Int = 0,
    val mergedCount: Int = 0,
    val cleanedCount: Int = 0,
    val dormantCount: Int = 0,
)

@Immutable
data class MemoryConsolidationState(
    val config: MemoryConsolidationConfig = MemoryConsolidationConfig(),
    val logs: List<MemoryConsolidationLog> = emptyList(),
    val lastRunAt: String = "",
)

@Immutable
data class MemoryDiagnosticItem(
    val capability: String,
    val label: String,
    val state: String,
    val reason: String,
    val recoveryHint: String = "",
    val recoveryAction: String = "",
    val recoveryLabel: String = "",
)

@Immutable
data class MemoryCleanupQueueItem(
    val id: String,
    val kind: String,
    val targetId: String,
    val status: String, // queued | waiting_approval | running | done | failed
    val textPreview: String = "",
    val reason: String = "",
    val errorMessage: String = "",
    val updatedAt: String = "",
)

@Immutable
data class MemoryCleanupQueue(
    val pendingCount: Int = 0,
    val waitingApprovalCount: Int = 0,
    val failedCount: Int = 0,
    val doneCount: Int = 0,
    val items: List<MemoryCleanupQueueItem> = emptyList(),
)

@Immutable
data class MemoryTimelineHit(
    val id: String,
    val kind: String = "episode",
    val text: String,
    val userQuote: String = "",
    val occurredAt: String = "",
    val sessionId: String = "",
    val channel: String = "",
    val sourceType: String = "episode",
)

@Immutable
data class MemorySphereSnapshot(
    val state: String = "ready",
    val worldRevision: Int = 0,
    val items: List<MemorySphereItem> = emptyList(),
    val episodes: List<MemorySphereItem> = emptyList(),
    val stats: MemoryCompanionStats = MemoryCompanionStats(),
    val portrait: MemoryPortrait? = null,
    val consolidation: MemoryConsolidationState? = null,
    val cleanupQueue: MemoryCleanupQueue? = null,
    val diagnostics: List<MemoryDiagnosticItem> = emptyList(),
    val cachedAtMs: Long = 0L,
) {
    val activeIssuesCount: Int
        get() = diagnostics.count { it.state != "ready" && it.state != "ok" } +
            (cleanupQueue?.waitingApprovalCount ?: 0) +
            (cleanupQueue?.failedCount ?: 0)
}

object MemoryJsonParser {
    private val SECRET_REGEX = Regex(
        """(?i)(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{16,}|https?://[^\s/]+/s/[A-Za-z0-9_-]{8,}(?:/[^\s]*)?|[?&](?:token|secret|key|auth|pwd|password)=[^&\s]{4,}|\b(?:vless|vmess|trojan|ss|ssr|hy2|hysteria2)://[^\s]{8,}|(密码|口令|token|apikey|api_key|secret|验证码)\s*[:：=]?\s*\S{4,})""",
    )
    private val SUB_URL_REGEX = Regex("""(?i)(https?://[^\s/]+/s/)([A-Za-z0-9_-]{8,})(/[^\s]*)?""")
    private val QUERY_SECRET_REGEX = Regex("""(?i)([?&](?:token|secret|key|auth|pwd|password)=)([^&\s]{4,})""")
    private val PROXY_URI_REGEX = Regex("""(?i)\b(vless|vmess|trojan|ss|ssr|hy2|hysteria2)://[^\s]{8,}""")

    fun isLikelySecret(text: String): Boolean = SECRET_REGEX.containsMatchIn(text)

    fun maskSecret(text: String): String {
        if (!isLikelySecret(text)) return text
        var out = SUB_URL_REGEX.replace(text) { m ->
            "${m.groupValues[1]}••••••••${m.groupValues[3]}"
        }
        out = QUERY_SECRET_REGEX.replace(out) { m -> "${m.groupValues[1]}••••••••" }
        out = PROXY_URI_REGEX.replace(out) { m -> "${m.groupValues[1]}://••••••••" }
        return SECRET_REGEX.replace(out) { m ->
            val v = m.value
            if (v.contains("••••••••")) v
            else if (v.length <= 8) "••••••"
            else "${v.take(4)}••••${v.takeLast(3)}"
        }
    }

    private val NON_CALL_NAMES = setOf(
        "用户", "自己", "我", "你", "您", "他", "她", "它", "什么", "名字", "昵称", "称呼",
        "语气", "亲切", "礼貌", "温暖", "自然", "随意", "对方", "本人", "先生", "女士",
    )
    private val QUOTED_CALL_NAME_RE = Regex(
        """(?:称呼(?:用户|自己|我|他|她)?(?:为)?|叫(?:我|用户|自己|他|她)|希望被(?:称呼为|称为|叫作?|唤作?)|喜欢被(?:称呼为|称为|叫作?)|偏好称呼(?:为)?|怎么称呼)\s*[「『“"《【'‘]([^「『“”"《》【】'’\n，。；,;、]{1,16})[」』”"》】'’]""",
    )
    private val UNQUOTED_CALL_NAME_RE = Regex(
        """(?:以后|平时|请|希望|要求|改为|改叫|想让(?:我|你|助手|AI)?)?(?:称呼(?:用户|自己|我)(?:为)?|叫(?:我|用户|自己)|叫作|唤作|偏好称呼(?:为)?)\s*[:：]?\s*([^\s「『“”"《》【】'’\n，。；,;、()（）]{1,12})""",
    )

    private fun cleanCallName(raw: String): String {
        var name = raw.trim().trim('「', '」', '『', '』', '“', '”', '"', '《', '》', '【', '】', '\'', '‘', '’', '(', ')', '[', ']')
        name = name.replace(Regex("""(?:就好|就行|即可|吧|呀|哦|啊|呢|了)$"""), "").trim()
        if (name.isBlank() || name.length > 16 || name in NON_CALL_NAMES) return ""
        return name
    }

    fun extractCallNameFromText(text: String): String {
        if (text.isBlank()) return ""
        QUOTED_CALL_NAME_RE.find(text)?.groupValues?.getOrNull(1)?.let { m ->
            val cleaned = cleanCallName(m)
            if (cleaned.isNotBlank()) return cleaned
        }
        UNQUOTED_CALL_NAME_RE.find(text)?.groupValues?.getOrNull(1)?.let { m ->
            val cleaned = cleanCallName(m)
            if (cleaned.isNotBlank()) return cleaned
        }
        return ""
    }

    fun extractRememberedCallName(items: List<MemorySphereItem>, portrait: MemoryPortrait?): String {
        var best = ""
        var bestTime = ""
        for (item in items) {
            if (item.muted || item.expired) continue
            val found = extractCallNameFromText(item.text)
            if (found.isBlank()) continue
            val ts = item.effectiveTime
            if (best.isBlank() || ts >= bestTime) {
                best = found
                bestTime = ts
            }
        }
        if (best.isNotBlank()) return best
        for (bullet in portrait?.bullets.orEmpty()) {
            val found = extractCallNameFromText(bullet)
            if (found.isNotBlank()) return found
        }
        return ""
    }

    fun deriveShortTitle(text: String, explicitTitle: String = "", topic: String = ""): String {
        val t1 = explicitTitle.trim()
        if (t1.isNotBlank()) return t1.take(22)
        val t2 = topic.trim()
        if (t2.isNotBlank() && t2 !in setOf("通用", "其他", "未分类", "general", "个人情况", "任务上下文", "对话记录")) return t2.take(22)
        val clean = text
            .replace(Regex("""[\r\n]+"""), " ")
            .replace(Regex("""^「[^」]{1,40}」(?:中提到|说过)[:：]\s*"""), "")
            .replace(Regex("""^说过[:：]\s*"""), "")
            .replace(Regex("""^(?:用户|宝贝|宝宝)(?:本人)?(?:为|是)(?=[^\s，。；])"""), "")
            .replace(Regex("""^(用户|我|喜欢|偏好|希望|要求|记得|需要|正在|准备|计划)[：:\s]*"""), "")
            .trim()
        val firstClause = clean.split(Regex("""[，。；！？,;!?\n]""")).firstOrNull()?.trim().orEmpty().ifBlank { clean }
        return if (firstClause.length > 16) firstClause.take(15) + "…" else firstClause.ifBlank { "记忆" }
    }

    fun inferDomain(domain: String, layer: String, text: String): String {
        val d = domain.trim()
        if (d.isNotBlank()) return d
        val low = text.lowercase()
        return when {
            low.contains("weft") || low.contains("项目") || low.contains("代码") || low.contains("git") || low.contains("开发") || layer == "task" -> "工作与项目"
            low.contains("称呼") || low.contains("语气") || low.contains("风格") || low.contains("大白话") || low.contains("纯白") -> "称呼与风格"
            low.contains("手机") || low.contains("电脑") || low.contains("安卓") || low.contains("root") || low.contains("网络") || low.contains("vpn") || low.contains("服务器") -> "设备与网络"
            low.contains("喜欢") || low.contains("习惯") || low.contains("睡觉") || low.contains("咖啡") || low.contains("外卖") || low.contains("音乐") -> "生活与习惯"
            low.contains("朋友") || low.contains("家人") || low.contains("同事") || low.contains("联系") -> "重要人物"
            layer == "episode" -> "日常记录"
            else -> "个人与生活"
        }
    }

    fun parseItem(obj: JSONObject): MemorySphereItem {
        val kind = obj.optString("kind").ifBlank { "cognition" }
        val id = obj.optString("id")
        val text = obj.optString("text").ifBlank { obj.optString("summary") }
        val isSecret = obj.optBoolean("secret", false) || obj.optBoolean("isSecret", false) || isLikelySecret(text)
        val rawDisplay = obj.optString("displayText")
        val displayText = when {
            rawDisplay.isNotBlank() -> rawDisplay
            isSecret -> maskSecret(text)
            else -> text
        }
        val layer = obj.optString("layer").ifBlank {
            if (kind == "episode") "episode" else "profile"
        }
        val topic = obj.optString("topic")
        val title = deriveShortTitle(displayText, obj.optString("title"), topic)
        val domain = inferDomain(obj.optString("domain"), layer, text)
        val tags = obj.optJSONArray("tags").toStrings()
        val pinned = obj.optBoolean("pinned", false)
        val lifecycle = obj.optJSONObject("lifecycle")
        val muted = obj.optBoolean("muted", false) ||
            (lifecycle != null && !lifecycle.isNull("mutedAt") && lifecycle.optString("mutedAt").isNotBlank())
        val expired = obj.optBoolean("expired", false) || obj.optString("status") == "expired"
        val strength = obj.optDouble("strength", if (pinned) 1.0 else if (expired || muted) 0.16 else 0.72)
            .toFloat().coerceIn(0.05f, 1f)
        val recency = obj.optDouble("recency", 0.5).toFloat().coerceIn(0f, 1f)
        val confidence = obj.optDouble("confidence", if (kind == "manual") 0.95 else 0.78).toFloat().coerceIn(0.1f, 1f)
        val retentionStage = obj.optString("retentionStage").ifBlank {
            when {
                pinned -> "pinned"
                strength >= 0.65f -> "active"
                strength >= 0.30f -> "fading"
                else -> "dormant"
            }
        }
        val srcObj = obj.optJSONObject("source")
        val sourceChannel = srcObj?.optString("channel").orEmpty().ifBlank { obj.optString("channel").ifBlank { "desktop" } }
        val sourceSessionId = srcObj?.optString("sessionId").orEmpty().ifBlank { obj.optString("sessionId") }
        val sourceConversationIds = obj.optJSONArray("sourceConversationIds").toStrings()
        val revisions = obj.optJSONArray("revisions").toObjects().mapIndexed { idx, r ->
            MemoryRevisionItem(
                version = r.optInt("version", idx + 1),
                text = r.optString("text"),
                updatedAt = r.optString("updatedAt").ifBlank { r.optString("at") },
                reason = r.optString("reason"),
            )
        }
        val links = obj.optJSONArray("links").toStrings()

        return MemorySphereItem(
            id = id,
            kind = kind,
            layer = layer,
            title = title,
            text = text,
            displayText = displayText,
            isSecret = isSecret,
            topic = topic,
            domain = domain,
            tags = tags,
            pinned = pinned,
            muted = muted,
            expired = expired,
            status = obj.optString("status").ifBlank { if (expired) "expired" else "active" },
            createdAt = obj.optString("createdAt"),
            updatedAt = obj.optString("updatedAt"),
            occurredAt = obj.optString("occurredAt"),
            recallCount = obj.optInt("recallCount", 0),
            lastAccessedAt = obj.optString("lastAccessedAt"),
            stabilityDays = obj.optDouble("stabilityDays", 21.0),
            strength = strength,
            recency = recency,
            confidence = confidence,
            retentionStage = retentionStage,
            agentNote = obj.optString("agentNote"),
            userQuote = obj.optString("userQuote"),
            assistantOutcome = obj.optString("assistantOutcome"),
            sourceChannel = sourceChannel,
            sourceSessionId = sourceSessionId,
            sourceConversationIds = sourceConversationIds,
            revisions = revisions,
            links = links,
        )
    }

    fun parsePortrait(obj: JSONObject?): MemoryPortrait? {
        if (obj == null) return null
        val bullets = obj.optJSONArray("bullets").toStrings().filter { it.isNotBlank() }
        val updatedAt = obj.optString("updatedAt").ifBlank { obj.optString("generatedAt") }
        val manual = obj.optBoolean("manual", false)
        return MemoryPortrait(bullets = bullets, updatedAt = updatedAt, manual = manual)
    }

    fun parseConsolidation(obj: JSONObject?): MemoryConsolidationState? {
        if (obj == null) return null
        val cfgObj = obj.optJSONObject("config") ?: obj
        val config = MemoryConsolidationConfig(
            enabled = cfgObj.optBoolean("enabled", true),
            windowMode = cfgObj.optString("windowMode", "idle_30m").ifBlank { "idle_30m" },
            autoPolish = cfgObj.optBoolean("autoPolish", true),
            autoMerge = cfgObj.optBoolean("autoMerge", true),
            autoCleanNoise = cfgObj.optBoolean("autoCleanNoise", true),
            archiveOnly = cfgObj.optBoolean("archiveOnly", true),
        )
        val logs = obj.optJSONArray("logs").toObjects().mapIndexed { idx, row ->
            MemoryConsolidationLog(
                id = row.optString("id").ifBlank { "log-$idx" },
                at = row.optString("at").ifBlank { row.optString("ranAt") },
                summary = row.optString("summary"),
                manual = row.optBoolean("manual", false),
                polishedCount = row.optInt("polishedCount", 0),
                mergedCount = row.optInt("mergedCount", 0),
                cleanedCount = row.optInt("cleanedCount", 0),
                dormantCount = row.optInt("dormantCount", 0),
            )
        }
        val lastRunAt = obj.optString("lastRunAt").ifBlank { logs.firstOrNull()?.at.orEmpty() }
        return MemoryConsolidationState(config = config, logs = logs, lastRunAt = lastRunAt)
    }

    fun parseCleanupQueue(obj: JSONObject?): MemoryCleanupQueue? {
        if (obj == null) return null
        val summary = obj.optJSONObject("summary") ?: obj
        val rawItems = obj.optJSONArray("items").toObjects().map { row ->
            val targetKind = row.optString("kind").ifBlank { "cognition" }
            val targetId = row.optString("targetId").ifBlank { row.optString("itemId").ifBlank { row.optString("id") } }
            val rawPreview = row.optString("textPreview").trim()
            val cleanPreview = if (rawPreview.isNotBlank()) maskSecret(rawPreview) else "记忆条目（已标记清理）"
            MemoryCleanupQueueItem(
                id = row.optString("id").ifBlank { "$targetKind:$targetId" },
                kind = targetKind,
                targetId = targetId,
                status = row.optString("status", "queued"),
                textPreview = cleanPreview,
                reason = row.optString("reason"),
                errorMessage = row.optString("errorMessage").ifBlank { row.optString("error") },
                updatedAt = row.optString("updatedAt").ifBlank { row.optString("createdAt") },
            )
        }
        return MemoryCleanupQueue(
            pendingCount = summary.optInt("pending", rawItems.count { it.status == "queued" || it.status == "running" }),
            waitingApprovalCount = summary.optInt("waitingApproval", rawItems.count { it.status == "waiting_approval" }),
            failedCount = summary.optInt("failed", rawItems.count { it.status == "failed" }),
            doneCount = summary.optInt("done", rawItems.count { it.status == "done" }),
            items = rawItems,
        )
    }

    fun parseDiagnostics(statusObj: JSONObject?): List<MemoryDiagnosticItem> {
        if (statusObj == null) return emptyList()
        val diagObj = statusObj.optJSONObject("diagnostics") ?: statusObj
        val arr = diagObj.optJSONArray("capabilities") ?: diagObj.optJSONArray("items") ?: return emptyList()
        return arr.toObjects().mapNotNull { row ->
            val cap = row.optString("capability").ifBlank { row.optString("id") }
            val label = row.optString("label").ifBlank { row.optString("title") }.ifBlank { cap }
            if (label.isBlank()) return@mapNotNull null
            MemoryDiagnosticItem(
                capability = cap,
                label = label,
                state = row.optString("state", "degraded"),
                reason = row.optString("reason").ifBlank { row.optString("detail") },
                recoveryHint = row.optString("recoveryHint").ifBlank { row.optString("howToRecover") },
                recoveryAction = row.optString("recoveryAction").ifBlank { row.optJSONObject("recovery")?.optString("action").orEmpty() },
                recoveryLabel = row.optString("recoveryLabel").ifBlank { row.optJSONObject("recovery")?.optString("label").orEmpty() },
            )
        }
    }

    fun parseSphereResponse(
        sphereObj: JSONObject,
        statusObj: JSONObject? = null,
        cachedAtMs: Long = System.currentTimeMillis(),
    ): MemorySphereSnapshot {
        val items = sphereObj.optJSONArray("items").toObjects().map { parseItem(it) }
        val episodes = sphereObj.optJSONArray("episodes").toObjects().map { parseItem(it) }
        val statsObj = sphereObj.optJSONObject("stats")
        val stats = if (statsObj != null) {
            MemoryCompanionStats(
                totalCount = statsObj.optInt("totalCount", items.size),
                activeCount = statsObj.optInt("activeCount", items.count { it.retentionStage == "active" || it.pinned }),
                fadingCount = statsObj.optInt("fadingCount", items.count { it.retentionStage == "fading" }),
                dormantCount = statsObj.optInt("dormantCount", items.count { it.isDormant }),
                pinnedCount = statsObj.optInt("pinnedCount", items.count { it.pinned }),
                companionDays = max(0, statsObj.optInt("companionDays", 0)),
            )
        } else {
            MemoryCompanionStats(
                totalCount = items.size,
                activeCount = items.count { !it.isDormant },
                fadingCount = items.count { it.retentionStage == "fading" },
                dormantCount = items.count { it.isDormant },
                pinnedCount = items.count { it.pinned },
                companionDays = if (items.isNotEmpty()) 1 else 0,
            )
        }
        val state = statusObj?.optString("state")?.ifBlank { "ready" }
            ?: sphereObj.optString("state").ifBlank { "ready" }
        val diagnostics = parseDiagnostics(statusObj ?: sphereObj)
        return MemorySphereSnapshot(
            state = state,
            worldRevision = sphereObj.optInt("worldRevision", 0),
            items = items,
            episodes = episodes,
            stats = stats,
            portrait = parsePortrait(sphereObj.optJSONObject("portrait")),
            consolidation = parseConsolidation(sphereObj.optJSONObject("consolidation")),
            cleanupQueue = parseCleanupQueue(sphereObj.optJSONObject("cleanupQueue")),
            diagnostics = diagnostics,
            cachedAtMs = cachedAtMs,
        )
    }

    fun parseTimelineHits(res: JSONObject): List<MemoryTimelineHit> {
        val out = mutableListOf<MemoryTimelineHit>()
        val hitsArr = res.optJSONArray("hits") ?: res.optJSONArray("items") ?: JSONArray()
        hitsArr.toObjects().forEachIndexed { idx, row ->
            val text = row.optString("text").ifBlank { row.optString("summary") }.ifBlank { row.optString("excerpt") }
            if (text.isBlank()) return@forEachIndexed
            out += MemoryTimelineHit(
                id = row.optString("id").ifBlank { "hit-$idx" },
                kind = row.optString("kind", "episode"),
                text = text,
                userQuote = row.optString("userQuote").ifBlank { row.optString("quote") },
                occurredAt = row.optString("occurredAt").ifBlank { row.optString("at") }.ifBlank { row.optString("updatedAt") },
                sessionId = row.optString("sessionId").ifBlank { row.optJSONObject("source")?.optString("sessionId").orEmpty() },
                channel = row.optString("channel").ifBlank { row.optJSONObject("source")?.optString("channel").orEmpty() },
                sourceType = row.optString("sourceType").ifBlank { row.optString("source", "episode") },
            )
        }
        return out
    }

    fun parseSources(res: JSONObject): List<MemorySourceItem> {
        val arr = res.optJSONArray("sources") ?: return emptyList()
        return arr.toObjects().mapIndexed { idx, s ->
            MemorySourceItem(
                evidenceId = s.optString("evidenceId").ifBlank { "src-$idx" },
                summary = s.optString("summary").ifBlank { s.optString("excerpt") },
                recordedAt = s.optString("recordedAt"),
                sessionId = s.optString("sessionId").ifBlank { s.optString("parentSessionId") },
                currentnessState = s.optString("currentnessState"),
            )
        }
    }

    fun buildCachePayload(sphereObj: JSONObject, statusObj: JSONObject?): String {
        val wrapper = JSONObject()
            .put("cachedAtMs", System.currentTimeMillis())
            .put("sphere", sphereObj)
        if (statusObj != null) wrapper.put("status", statusObj)
        return wrapper.toString()
    }

    fun parseCachePayload(raw: String): MemorySphereSnapshot? = runCatching {
        val obj = JSONObject(raw)
        val sphere = obj.optJSONObject("sphere") ?: return null
        val status = obj.optJSONObject("status")
        val cachedAtMs = obj.optLong("cachedAtMs", 0L)
        parseSphereResponse(sphere, status, cachedAtMs)
    }.getOrNull()
}

private fun JSONArray?.toStrings(): List<String> {
    if (this == null) return emptyList()
    val list = ArrayList<String>(length())
    for (i in 0 until length()) {
        val s = optString(i)
        if (s.isNotBlank()) list += s
    }
    return list
}
