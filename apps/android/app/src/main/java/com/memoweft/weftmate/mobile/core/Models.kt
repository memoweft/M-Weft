package com.memoweft.weftmate.mobile.core

import androidx.compose.runtime.Immutable

enum class AppTab(val id: String, val label: String) {
    Chat("chat", "对话"),
    Memory("memory", "记忆"),
    Devices("devices", "设备"),
    Health("health", "健康"),
    Feed("feed", "动态"),
    Goals("goals", "目标"),
    Library("library", "资料"),
    Settings("settings", "设置"),
}

enum class ChatTarget(val id: String, val label: String) {
    Computer("computer", "电脑"),
    Phone("phone", "手机直连"),
}

enum class AppearanceMode(val key: String, val label: String) {
    System("system", "跟随系统"),
    Light("light", "浅色"),
    Dark("dark", "深色");

    companion object {
        fun fromKey(key: String?): AppearanceMode = entries.firstOrNull { it.key == key } ?: System
    }
}

enum class ApprovalMode(val key: String, val label: String, val shortLabel: String, val description: String) {
    Auto("auto", "自动判断", "自动", "低风险操作自动执行，高风险操作前询问确认"),
    Ask("ask", "每次询问", "询问", "运行命令或修改文件前都请求你的确认"),
    AcceptEdits("accept-edits", "自动编辑", "自动改文件", "允许直接编辑工作区文件，命令仍会询问"),
    Plan("plan", "计划模式", "计划模式", "只读分析与规划方案，不执行写操作或命令"),
    AllowAll("allow-all", "全部允许", "全部允许", "信任本次对话中的工具与命令执行");

    companion object {
        fun fromKey(key: String?): ApprovalMode = entries.firstOrNull { it.key == key } ?: Auto
    }
}

enum class ThinkingEffort(val key: String, val shortLabel: String, val label: String) {
    Off("off", "关", "关闭"),
    Low("low", "低", "低"),
    Medium("medium", "中", "中"),
    High("high", "高", "高");

    companion object {
        fun fromKey(key: String?): ThinkingEffort = when (key?.lowercase()) {
            "low" -> Low
            "medium" -> Medium
            "high", "xhigh" -> High
            else -> Off
        }
    }
}

fun shortModelLabel(rawName: String, fallback: String = "模型"): String {
    val clean = rawName.trim()
    if (clean.isEmpty()) return fallback
    // Strip verbose leading tags like "主力全能 · " or "会话固定 · 编程主力 · "
    val tail = clean.substringAfterLast("·").trim().ifBlank { clean }
    // Strip trailing quantization / parenthetical notes like "(Strata DFlash2)" or "UD-IQ4_XS"
    val noParen = tail.substringBefore('(').substringBefore('（').trim().ifBlank { tail }
    val compact = noParen
        .replace(Regex("""\s+(UD-)?I?Q\d[_A-Za-z0-9-]*$""", RegexOption.IGNORE_CASE), "")
        .replace(Regex("""\s+Abliterated$""", RegexOption.IGNORE_CASE), "")
        .replace(Regex("""\s+Uncensored$""", RegexOption.IGNORE_CASE), "")
        .trim()
        .ifBlank { noParen }
    return if (compact.length > 18) compact.take(17) + "…" else compact
}

@Immutable
data class ConnectionSummary(
    val isComputerConnected: Boolean = false,
    val isOnline: Boolean = false,
    val hostName: String = "本机使用",
    val hostOrigin: String = "",
    val username: String = "本机使用",
    val ownerKey: String = "local",
    val hostId: String = "unconnected",
    val authSource: String = "phone-local",
)

@Immutable
data class ChatConversation(
    val id: String,
    val title: String,
    val isPhone: Boolean,
    val kind: String = "side",
    val sessionId: String = "",
    val productMode: String = "chat",
    val projectId: String = "",
    val projectName: String = "",
    val updatedAt: String = "",
    val preview: String = "",
    val unread: Boolean = false,
    val selectedModelProfileId: String = "",
)

@Immutable
data class ToolStep(
    val id: String,
    val title: String,
    val detail: String = "",
    val state: String = "done", // running, done, failed, attention
)

@Immutable
data class ApprovalItem(
    val id: String,
    val sessionId: String,
    val title: String,
    val detail: String,
    val command: String = "",
    val category: String = "",
    val status: String = "pending", // pending, answered, resolved, unavailable
    val outcome: String = "",
    val toolName: String = "",
    val intent: String = "",
    val reason: String = "",
    val workProjectId: String = "",
    val workSessionId: String = "",
    val canConversationCategory: Boolean = false,
    val canAlwaysAllow: Boolean = false,
) {
    val isWorkSwitch: Boolean
        get() = intent == "work-switch" || reason.startsWith("[weftmate:work-switch]")
}

@Immutable
data class QuestionOption(
    val id: String,
    val label: String,
    val description: String = "",
)

@Immutable
data class QuestionItem(
    val rpcId: String,
    val sessionId: String,
    val prompt: String,
    val options: List<QuestionOption> = emptyList(),
    val allowFreeText: Boolean = true,
    val status: String = "pending",
    val answerSummary: String = "",
)

@Immutable
sealed interface TimelineRow {
    val id: String

    @Immutable
    data class UserMessage(
        override val id: String,
        val text: String,
        val createdAt: String = "",
        val attachments: List<String> = emptyList(),
        val images: List<MessageImageItem> = emptyList(),
        val pending: Boolean = false,
    ) : TimelineRow

    @Immutable
    data class AssistantMessage(
        override val id: String,
        val text: String,
        val createdAt: String = "",
        val streaming: Boolean = false,
        val phase: String = "",
        val reasoning: String = "",
        val error: String = "",
    ) : TimelineRow

    @Immutable
    data class ProgressGroup(
        override val id: String,
        val summary: String,
        val running: Boolean,
        val steps: List<ToolStep>,
        val state: String = if (running) "running" else "done", // running, done, interrupted, failed
    ) : TimelineRow

    @Immutable
    data class ApprovalCard(
        override val id: String,
        val approval: ApprovalItem,
    ) : TimelineRow

    @Immutable
    data class QuestionCard(
        override val id: String,
        val question: QuestionItem,
    ) : TimelineRow

    @Immutable
    data class StatusNote(
        override val id: String,
        val text: String,
        val isError: Boolean = false,
    ) : TimelineRow
}

@Immutable
data class ModelOption(
    val id: String,
    val displayName: String,
    val providerName: String,
    val source: String, // "phone" | "host"
    val serviceId: String = "",
    val endpoint: String = "",
    val selected: Boolean = false,
    val supportsVision: Boolean = false,
    val supportsThinking: Boolean = false,
)

@Immutable
data class PhoneServiceModelItem(
    val modelId: String,
    val displayName: String,
    val enabled: Boolean,
    val selected: Boolean,
)

@Immutable
data class PhoneServiceSummary(
    val serviceId: String,
    val name: String,
    val baseUrl: String,
    val interfaceType: String,
    val catalogStatus: String,
    val models: List<PhoneServiceModelItem>,
)

@Immutable
data class HostProject(
    val id: String,
    val name: String,
    val rootPath: String = "",
    val revoked: Boolean = false,
)

@Immutable
data class FeedItem(
    val id: String,
    val type: String,
    val title: String,
    val summary: String,
    val at: String,
    val read: Boolean,
    val chatId: String = "",
    val sessionId: String = "",
)

@Immutable
data class GoalItem(
    val id: String,
    val title: String,
    val summary: String,
    val status: String,
    val updatedAt: String = "",
    val sessionId: String = "",
    val revision: Int = 1,
)

@Immutable
data class ScheduleItem(
    val id: String,
    val groupId: String,
    val title: String,
    val cadence: String,
    val paused: Boolean,
    val nextRunAt: String = "",
)

@Immutable
data class LibraryItem(
    val id: String,
    val title: String,
    val kind: String,
    val mimeType: String,
    val updatedAt: String,
    val sizeBytes: Long = 0,
    val summary: String = "",
)

@Immutable
data class MessageImageItem(
    val id: String,
    val name: String,
    val localPath: String = "",
    val remoteSessionId: String = "",
    val remoteDurableId: String = "",
)

@Immutable
data class DraftAttachment(
    val id: String,
    val name: String,
    val kind: String, // "image" | "file"
    val sizeBytes: Long,
    val filePath: String = "",
)

@Immutable
data class ParsedPairingInfo(
    val hostId: String,
    val origin: String,
    val issuer: String,
    val tlsSpki: String,
    val challenge: String,
    val expiresAt: Long,
    val rawPayload: String,
)
