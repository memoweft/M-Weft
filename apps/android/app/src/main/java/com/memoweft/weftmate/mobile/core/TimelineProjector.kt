package com.memoweft.weftmate.mobile.core

import org.json.JSONArray
import org.json.JSONObject

/**
 * Pure-Kotlin timeline state & projector replacing legacy WebView JS WeftUiCore.nativeTimelineRows.
 * Keeps durable events ordered strictly by orderKey / seq so historical progress disclosures
 * never jump below newer user messages.
 */
class HostTimelineBuffer {
    private val durable = linkedMapOf<String, JSONObject>()
    private var live: List<JSONObject> = emptyList()
    private var liveWatermark = -1L
    private var contentRevision: Long? = null

    fun reset() {
        durable.clear()
        live = emptyList()
        liveWatermark = -1L
        contentRevision = null
    }

    private fun eventKey(event: JSONObject): String {
        val id = event.optString("eventId")
        if (id.isNotBlank()) return id
        val session = event.optJSONObject("sourceRef")?.optString("sessionId")
            ?.ifBlank { event.optString("sessionId") }
            ?: event.optString("sessionId")
        return "$session:${event.optLong("seq", 0L)}"
    }

    private fun eventSession(event: JSONObject): String =
        event.optJSONObject("sourceRef")?.optString("sessionId")
            ?.ifBlank { event.optString("sessionId") }
            ?: event.optString("sessionId")

    fun merge(page: JSONObject, older: Boolean = false) {
        if (page.has("contentRevision") && !page.isNull("contentRevision")) {
            val next = page.optLong("contentRevision", -1L)
            if (next >= 0 && contentRevision != null && contentRevision != next) reset()
            if (next >= 0) contentRevision = next
        }
        val rows = page.optJSONArray("items")
            ?: page.optJSONArray("upserts")
            ?: page.optJSONArray("events")
            ?: JSONArray()
        for (i in 0 until rows.length()) {
            val row = rows.optJSONObject(i) ?: continue
            durable[eventKey(row)] = row
        }
        page.optJSONArray("removals")?.let { removals ->
            for (i in 0 until removals.length()) {
                val id = removals.optString(i)
                if (id.isNotBlank()) durable.remove(id)
            }
        }
        val w = page.optLong("liveRevision", page.optLong("liveSeq", -1L))
        if (!older && page.has("liveEvents") && w >= liveWatermark) {
            liveWatermark = w
            live = page.optJSONArray("liveEvents").toObjects()
        }
    }

    fun sortedRawEvents(): List<JSONObject> {
        val finals = durable.values.filter { it.optString("type") == "assistant.message" }
        val activeLive = live.filter { e ->
            finals.none { f ->
                eventSession(e) == eventSession(f) &&
                    f.optJSONObject("data")?.optLong("streamSeq", -2L) == e.optLong("seq", -1L)
            }
        }
        return (durable.values + activeLive).sortedWith(
            compareBy<JSONObject> {
                it.optString("orderKey").ifBlank { it.optLong("seq", 0L).toString().padStart(20, '0') }
            }.thenBy { it.optLong("seq", 0L) }
        )
    }

    fun project(
        approvals: List<ApprovalItem> = emptyList(),
        questions: List<QuestionItem> = emptyList(),
        sessionRunning: Boolean = false,
    ): List<TimelineRow> = projectHostTimeline(sortedRawEvents(), approvals, questions, sessionRunning)
}

fun JSONArray?.toObjects(): List<JSONObject> {
    if (this == null) return emptyList()
    val result = ArrayList<JSONObject>(length())
    for (i in 0 until length()) {
        optJSONObject(i)?.let(result::add)
    }
    return result
}

fun projectHostTimeline(
    events: List<JSONObject>,
    approvals: List<ApprovalItem> = emptyList(),
    questions: List<QuestionItem> = emptyList(),
    sessionRunning: Boolean = false,
): List<TimelineRow> {
    val result = mutableListOf<TimelineRow>()
    val pendingSteps = mutableListOf<ToolStep>()
    var groupStartId = ""
    var groupDurationMs = 0L
    var pendingThinkingText = ""
    var pendingThinkingActive = false
    var pendingPhase = ""

    fun flushProgress(forcedEndState: String? = null, isTrailing: Boolean = false) {
        if (pendingSteps.isEmpty()) return
        val allowRunning = forcedEndState == null && isTrailing && sessionRunning
        val normalizedSteps = pendingSteps.map { step ->
            if (step.state == "running" && !allowRunning) {
                val fallbackState = when (forcedEndState) {
                    "failed" -> "failed"
                    "completed" -> "done"
                    else -> "cancelled"
                }
                step.copy(state = fallbackState)
            } else {
                step
            }
        }
        val stillRunning = allowRunning && normalizedSteps.any { it.state == "running" }
        val failedCount = normalizedSteps.count { it.state == "failed" }
        val hasCancelled = forcedEndState == "stopped" || normalizedSteps.any { it.state == "cancelled" }
        val groupState = when {
            stillRunning -> "running"
            forcedEndState == "failed" || (forcedEndState == null && failedCount > 0 && normalizedSteps.lastOrNull()?.state == "failed") -> "failed"
            hasCancelled && forcedEndState != "completed" -> "interrupted"
            else -> "done"
        }
        val summary = when (groupState) {
            "running" -> {
                val activeTitle = normalizedSteps.lastOrNull { it.state == "running" }?.title
                    ?.ifBlank { "处理中" } ?: "处理中"
                if (activeTitle.startsWith("正在")) "$activeTitle…" else "正在$activeTitle…"
            }
            "failed" -> "执行未完成 · ${normalizedSteps.size} 步"
            "interrupted" -> "已中断 · ${normalizedSteps.size} 步"
            else -> {
                val base = if (groupDurationMs >= 1000L) {
                    "用时 ${formatDuration(groupDurationMs)} · ${normalizedSteps.size} 步"
                } else {
                    "已完成 ${normalizedSteps.size} 个步骤"
                }
                if (failedCount > 0) "$base · 含 $failedCount 步重试" else base
            }
        }
        result += TimelineRow.ProgressGroup(
            id = "progress:$groupStartId",
            summary = summary,
            running = stillRunning,
            steps = normalizedSteps,
            state = groupState,
        )
        pendingSteps.clear()
        groupStartId = ""
        groupDurationMs = 0L
    }

    for ((index, event) in events.withIndex()) {
        val type = event.optString("type")
        val data = event.optJSONObject("data") ?: JSONObject()
        val id = event.optString("eventId").ifBlank { "ev-$index-${event.optLong("seq", index.toLong())}" }
        val at = event.optString("at").ifBlank { event.optString("createdAt") }

        when (type) {
            "user.message" -> {
                flushProgress(forcedEndState = "completed")
                pendingThinkingText = ""
                pendingThinkingActive = false
                pendingPhase = ""
                val text = data.optString("text").ifBlank { data.optString("content") }
                val evSession = event.optJSONObject("sourceRef")?.optString("sessionId")
                    ?.ifBlank { event.optString("sessionId") }
                    ?: event.optString("sessionId")
                val attObjs = data.optJSONArray("attachments").toObjects()
                val fileNames = mutableListOf<String>()
                val images = mutableListOf<MessageImageItem>()
                for (att in attObjs) {
                    val name = att.optString("name").ifBlank { "附件" }
                    val mime = att.optString("contentType").ifBlank { att.optString("mimeType") }.lowercase()
                    val isImg = mime.startsWith("image/") ||
                        name.lowercase().let { n -> n.endsWith(".jpg") || n.endsWith(".jpeg") || n.endsWith(".png") || n.endsWith(".webp") || n.endsWith(".gif") }
                    if (isImg) {
                        val attId = att.optString("attachmentId").ifBlank { att.optString("id") }.ifBlank { name }
                        val sha = att.optString("sha256")
                        val durable = att.optString("durableId").ifBlank { if (sha.isNotBlank()) "sha256:$sha" else "" }
                        val localPath = ChatImageCache.findLocalPath(attId, sha, durable)
                        images += MessageImageItem(
                            id = attId,
                            name = name,
                            localPath = localPath,
                            remoteSessionId = evSession,
                            remoteDurableId = durable,
                        )
                    } else {
                        fileNames += name
                    }
                }
                if (text.isNotBlank() || fileNames.isNotEmpty() || images.isNotEmpty()) {
                    result += TimelineRow.UserMessage(
                        id = id,
                        text = text,
                        createdAt = at,
                        attachments = fileNames,
                        images = images,
                        pending = data.optBoolean("queued", false),
                    )
                }
            }

            "turn.started" -> {
                pendingThinkingActive = sessionRunning
                pendingPhase = data.optString("phase").ifBlank { "reasoning" }
            }

            "assistant.reasoning", "reasoning.delta", "thinking.delta" -> {
                val r = data.optString("reasoning")
                    .ifBlank { data.optString("reasoningContent") }
                    .ifBlank { data.optString("thinking") }
                    .ifBlank { data.optString("text") }
                    .ifBlank { data.optString("detail") }
                if (r.isNotBlank()) {
                    pendingThinkingText = if (type.endsWith(".delta") && !r.startsWith(pendingThinkingText)) {
                        (pendingThinkingText + r).takeLast(16_000)
                    } else {
                        r.takeLast(16_000)
                    }
                }
                pendingThinkingActive = sessionRunning
                pendingPhase = "reasoning"
            }

            "assistant.message", "assistant.delta" -> {
                val text = data.optString("text").ifBlank { data.optString("content") }
                val rawReasoning = data.optString("reasoning")
                    .ifBlank { data.optString("reasoningContent") }
                    .ifBlank { data.optString("thinking") }
                    .ifBlank { data.optString("modelThinking") }
                val mergedReasoning = rawReasoning.ifBlank { pendingThinkingText }
                val explicitPhase = data.optString("phase")
                val isDelta = type == "assistant.delta" || data.optBoolean("streaming", false)
                val activeStepId = data.optString("activeToolStepId").trim()
                val activeLiveLine = data.optString("activeToolLiveLine").trim()
                if (isDelta && activeLiveLine.isNotBlank()) {
                    val idx = if (activeStepId.isNotBlank()) {
                        pendingSteps.indexOfFirst { it.id == activeStepId }
                    } else {
                        pendingSteps.indexOfLast { it.state == "running" }
                    }
                    if (idx >= 0 && pendingSteps[idx].state == "running") {
                        pendingSteps[idx] = pendingSteps[idx].copy(detail = "↳ ${activeLiveLine.take(160)}")
                    }
                }
                val hasActiveRunningTool = isDelta && (activeStepId.isNotBlank() || pendingSteps.any { it.state == "running" })
                if (text.isNotBlank() || mergedReasoning.isNotBlank() || (isDelta && !hasActiveRunningTool)) {
                    if (!hasActiveRunningTool) {
                        flushProgress(forcedEndState = "completed")
                    }
                    val resolvedPhase = when {
                        explicitPhase.isNotBlank() -> explicitPhase
                        isDelta && text.isBlank() -> "reasoning"
                        isDelta -> "answering"
                        else -> ""
                    }
                    val prev = result.lastOrNull() as? TimelineRow.AssistantMessage
                    if (isDelta && prev != null && prev.streaming) {
                        result[result.lastIndex] = prev.copy(
                            text = if (text.isNotEmpty()) text else prev.text,
                            reasoning = if (mergedReasoning.isNotEmpty()) mergedReasoning else prev.reasoning,
                            phase = if (resolvedPhase.isNotBlank()) resolvedPhase else prev.phase,
                        )
                    } else {
                        result += TimelineRow.AssistantMessage(
                            id = id,
                            text = text,
                            createdAt = at,
                            streaming = isDelta,
                            phase = resolvedPhase,
                            reasoning = mergedReasoning,
                        )
                    }
                    if (!isDelta) {
                        pendingThinkingText = ""
                        pendingThinkingActive = false
                        pendingPhase = ""
                    }
                }
            }

            "tool.call", "tool.start", "tool.started", "tool.progress", "tool.result", "tool.completed", "tool.failed",
            "step.started", "step.progress", "step.completed", "step.failed",
            "command.start", "command.output", "command.end", "reasoning", "turn.progress" -> {
                val rawToolName = data.optString("toolName").ifBlank { data.optString("name") }
                // Host emits thinking steps with toolName == "__thinking": project them as live/collapsible thinking!
                if (rawToolName == "__thinking" || type == "reasoning") {
                    val thought = data.optString("modelThinking")
                        .ifBlank { data.optString("thinking") }
                        .ifBlank { data.optString("detail") }
                        .ifBlank { data.optString("text") }
                        .ifBlank { data.optString("reasoning") }
                        .ifBlank { data.optString("output") }
                        .trim()
                    if (thought.isNotBlank()) {
                        pendingThinkingText = thought.takeLast(16_000)
                    }
                    val rawState = data.optString("state").ifBlank { data.optString("status") }.lowercase()
                    pendingThinkingActive = sessionRunning && (type.endsWith(".started") || type.endsWith(".progress") || rawState == "running")
                    pendingPhase = "reasoning"
                    continue
                }
                if (groupStartId.isBlank()) groupStartId = id
                val rawSummary = data.optString("summary").trim()
                val isGenericHostSummary = rawSummary.isBlank() ||
                    rawSummary.startsWith("执行工具 ") ||
                    rawSummary.startsWith("调用工具 ")
                val stepTitle = if (!isGenericHostSummary) {
                    rawSummary
                } else {
                    data.optString("title")
                        .ifBlank { data.optString("label") }
                        .ifBlank { formatToolStepTitle(rawToolName, data, type) }
                }
                val stepDetail = data.optString("liveOutputLine").trim().let { if (it.isNotBlank()) "↳ $it" else "" }
                    .ifBlank { data.optString("detail") }
                    .ifBlank { data.optString("command") }
                    .ifBlank { data.optString("output").take(400) }
                val rawState = data.optString("state").ifBlank { data.optString("status") }.lowercase()
                val jobState = data.optString("jobState").lowercase()
                val stopReason = data.optString("stopReason").ifBlank { data.optString("endReasonKind") }.lowercase()
                val stepState = when {
                    rawState in setOf("cancelled", "canceled", "aborted", "stopped", "killed", "terminated", "interrupted") ||
                        jobState in setOf("cancelled", "killed", "stopped") ||
                        stopReason in setOf("aborted", "cancelled", "canceled", "interrupted", "stopped", "terminated") ||
                        data.optBoolean("interrupted", false) -> "cancelled"
                    type.endsWith(".failed") || rawState in setOf("failed", "error", "rejected") || jobState == "failed" -> "failed"
                    type.endsWith(".completed") || type == "tool.result" || type == "command.end" ||
                        rawState in setOf("completed", "done", "succeeded", "success") -> "done"
                    type.endsWith(".start") || type.endsWith(".started") || type == "tool.call" ||
                        type.endsWith(".progress") || rawState in setOf("running", "pending") ||
                        jobState in setOf("running", "stopping") -> "running"
                    else -> "done"
                }
                val dur = data.optLong("durationMs", 0L)
                if (dur > 0) groupDurationMs += dur
                val stepId = data.optString("stepId")
                    .ifBlank { data.optString("toolCallId") }
                    .ifBlank { data.optString("callId") }
                    .ifBlank { id }
                val existingIdx = pendingSteps.indexOfFirst { it.id == stepId }
                val mergedTitle = if (existingIdx >= 0 && stepTitle.isBlank()) pendingSteps[existingIdx].title else stepTitle
                val mergedDetail = if (existingIdx >= 0 && stepDetail.isBlank()) pendingSteps[existingIdx].detail else stepDetail
                val step = ToolStep(id = stepId, title = mergedTitle, detail = mergedDetail, state = stepState)
                if (existingIdx >= 0) pendingSteps[existingIdx] = step else pendingSteps += step
            }

            "turn.ended", "task.ended" -> {
                val reason = data.optString("reason")
                    .ifBlank { data.optJSONObject("reason")?.optString("kind").orEmpty() }
                    .ifBlank { data.optString("status") }
                    .lowercase()
                val detail = data.optString("errorDetail").ifBlank { data.optString("message") }.trim()
                when {
                    reason in setOf("aborted", "cancelled", "canceled", "stopped", "killed") -> {
                        flushProgress(forcedEndState = "stopped")
                        if (result.lastOrNull() !is TimelineRow.StatusNote) {
                            result += TimelineRow.StatusNote(id = id, text = "已停止本轮执行", isError = false)
                        }
                    }
                    reason in setOf("failed", "error", "blocked") -> {
                        flushProgress(forcedEndState = "failed")
                        val msg = detail.ifBlank { "本轮执行未能完成，可以重新发送或重试。" }
                        result += TimelineRow.StatusNote(id = id, text = msg, isError = true)
                    }
                    else -> {
                        flushProgress(forcedEndState = "completed")
                    }
                }
            }

            "turn.failed", "task.failed", "error" -> {
                flushProgress(forcedEndState = "failed")
                val msg = data.optString("message").ifBlank { data.optString("error") }.ifBlank { "本轮执行未完成，请重试。" }
                result += TimelineRow.StatusNote(id = id, text = msg, isError = true)
            }

            "turn.stopped", "task.stopped" -> {
                flushProgress(forcedEndState = "stopped")
                result += TimelineRow.StatusNote(id = id, text = "已停止本轮回复", isError = false)
            }

            else -> {
                // Ignore internal metadata/heartbeat events cleanly
            }
        }
    }

    flushProgress(isTrailing = true)

    // Ensure a live thinking status row is ALWAYS shown when the host is actively thinking/working
    // before final answer tokens arrive (including when returning to an in-progress chat).
    val hasActiveTrailingStream = (result.lastOrNull() as? TimelineRow.AssistantMessage)?.streaming == true
    val hasActiveTrailingProgress = (result.lastOrNull() as? TimelineRow.ProgressGroup)?.running == true
    if (sessionRunning && !hasActiveTrailingStream && (pendingThinkingActive || pendingThinkingText.isNotBlank() || !hasActiveTrailingProgress)) {
        result += TimelineRow.AssistantMessage(
            id = "host-live-thinking",
            text = "",
            streaming = true,
            phase = pendingPhase.ifBlank { "reasoning" },
            reasoning = pendingThinkingText,
        )
    } else if (!sessionRunning && pendingThinkingText.isNotBlank()) {
        val lastAssistantIdx = result.indexOfLast { it is TimelineRow.AssistantMessage }
        if (lastAssistantIdx >= 0) {
            val row = result[lastAssistantIdx] as TimelineRow.AssistantMessage
            if (row.reasoning.isBlank()) {
                result[lastAssistantIdx] = row.copy(reasoning = pendingThinkingText)
            }
        }
    }

    for (approval in approvals) {
        if (approval.status == "pending" || approval.status == "answered") {
            result += TimelineRow.ApprovalCard(id = "approval:${approval.id}", approval = approval)
        }
    }
    for (question in questions) {
        if (question.status == "pending" || question.status == "answered") {
            result += TimelineRow.QuestionCard(id = "question:${question.rpcId}", question = question)
        }
    }
    return result
}

private fun formatToolStepTitle(name: String, data: JSONObject, type: String): String {
    val label = toolDisplayName(name, type)
    val args = data.optJSONObject("arguments") ?: return label
    val hint = when (name) {
        "run_command", "pwsh", "powershell", "shell", "bash", "exec_command" -> args.optString("command").ifBlank { args.optString("cmd") }
        "read_file", "write_file", "edit_file", "read_image", "list_files" -> args.optString("path").ifBlank { args.optString("file_path") }
        "glob_files", "search_files" -> args.optString("query").ifBlank { args.optString("pattern") }.ifBlank { args.optString("glob") }
        "web_search" -> args.optJSONArray("queries")?.optString(0).orEmpty().ifBlank { args.optString("query") }
        "web_fetch", "browser" -> args.optString("url").ifBlank { args.optString("action") }
        "load_skill" -> args.optString("name")
        "open_app" -> args.optString("app")
        "desktop_focus_window" -> args.optString("titleHint")
        "desktop_observe" -> args.optString("app")
        "memory_search" -> args.optString("query")
        else -> ""
    }.replace(Regex("\\s+"), " ").trim().take(48)
    return if (hint.isNotBlank()) "$label · $hint" else label
}

private fun toolDisplayName(name: String, type: String): String = when {
    name == "run_command" || name.contains("bash", true) || name.contains("shell", true) || name.contains("pwsh", true) || type.startsWith("command.") -> "运行命令"
    name == "pty_terminal" -> "交互终端"
    name == "read_image" -> "查看图片"
    name == "list_files" -> "查看文件列表"
    name == "glob_files" -> "查找文件"
    name == "search_files" -> "搜索文件内容"
    name == "todo_write" -> "更新任务清单"
    name == "load_skill" -> "加载技能"
    name == "mcp_list_servers" -> "查看扩展服务"
    name == "mcp_call" || name.startsWith("mcp__") -> "调用扩展工具"
    name == "browser" -> "控制浏览器"
    name == "phone" || name == "phone_pilot_run" -> "协同操控手机"
    name == "health_query" -> "查询健康数据"
    name == "run_subagent" -> "执行子任务"
    name == "read_conversation" -> "读取历史对话"
    name == "desktop_capture" -> "截取桌面画面"
    name == "desktop_observe" -> "识别桌面控件"
    name == "desktop_click" -> "点击桌面控件"
    name == "desktop_type" -> "输入桌面文本"
    name == "desktop_hotkey" -> "发送快捷键"
    name == "desktop_scroll" -> "滚动桌面页面"
    name == "desktop_focus_window" -> "切换应用窗口"
    name == "desktop_list_windows" -> "查看窗口列表"
    name == "request_user_takeover" -> "移交用户接管"
    name == "memory_search" || name == "memory_search_history" -> "检索记忆"
    name == "memory_remember" -> "记录记忆"
    name == "memory_forget" || name == "memory_batch_cleanup" -> "清理记忆"
    name.contains("read", true) || name.contains("view", true) -> "读取文件"
    name.contains("write", true) || name.contains("edit", true) -> "修改文件"
    name.contains("search", true) || name.contains("grep", true) || name.contains("find", true) -> "搜索内容"
    name.contains("web", true) || name.contains("fetch", true) -> "访问网页"
    name == "__thinking" || type == "reasoning" -> "深度思考"
    name == "__progress" -> "进展说明"
    name == "open_app" -> "打开应用"
    name == "open_settings" -> "打开系统设置"
    name == "list_launchable_apps" -> "读取应用列表"
    name.isNotBlank() -> name
    type == "reasoning" -> "思考中"
    else -> "执行步骤"
}

fun formatDuration(ms: Long): String {
    val totalSec = (ms / 1000L).coerceAtLeast(1L)
    val mins = totalSec / 60L
    val secs = totalSec % 60L
    return if (mins > 0) "${mins} 分 ${secs} 秒" else "${secs} 秒"
}
