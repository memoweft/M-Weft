package com.memoweft.weftmate.mobile.ui.settings

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.memoweft.weftmate.mobile.BuildConfig
import com.memoweft.weftmate.mobile.R
import com.memoweft.weftmate.mobile.core.AppearanceMode
import com.memoweft.weftmate.mobile.core.LogLevel
import com.memoweft.weftmate.mobile.core.RuntimeLog
import com.memoweft.weftmate.mobile.core.WeftAppState
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import com.memoweft.weftmate.mobile.ui.components.WeftActionPill
import com.memoweft.weftmate.mobile.ui.components.WeftSectionCard
import org.json.JSONObject
import kotlin.math.roundToInt

@Composable
internal fun MemorySubPage(state: WeftAppState) {
    val scheme = MaterialTheme.colorScheme
    var query by remember { mutableStateOf("") }
    var kind by remember { mutableStateOf("all") }
    val mem = state.memoryOverview

    val stateLabel = when (mem?.state) {
        "ready", "connected" -> "运行正常 · 可检索长期记忆"
        "recovering" -> "正在恢复中"
        "degraded" -> "部分功能受限"
        "disabled" -> "电脑端未启用记忆"
        else -> "等待读取记忆状态"
    }

    WeftSectionCard(title = "记忆状态与筛选") {
        Text(stateLabel, style = MaterialTheme.typography.titleSmall)
        OutlinedTextField(
            value = query,
            onValueChange = { query = it },
            placeholder = { Text("输入关键词搜索记忆…") },
            singleLine = true,
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier.fillMaxWidth(),
        )
        Row(modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("all" to "全部", "cognition" to "理解", "entity" to "人物事物", "relationship" to "关系", "event" to "经历").forEach { (k, lbl) ->
                WeftActionPill(label = lbl, selected = kind == k) {
                    kind = k
                    state.searchMemory(kind, query)
                }
            }
        }
        Button(onClick = { state.searchMemory(kind, query) }, shape = RoundedCornerShape(10.dp)) {
            Text("搜索记忆")
        }
    }

    WeftSectionCard(title = "记忆条目（${mem?.items?.size ?: 0}）") {
        val items = mem?.items.orEmpty()
        if (items.isEmpty()) {
            Text("暂无匹配的记忆条目。", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
        } else {
            items.forEachIndexed { idx, item ->
                if (idx > 0) HorizontalDivider(color = scheme.outlineVariant)
                Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(item.text, style = MaterialTheme.typography.bodyMedium)
                    val meta = buildString {
                        append(
                            when (item.kind) {
                                "cognition" -> "理解"
                                "entity" -> "人物事物"
                                "relationship" -> "关系"
                                "event" -> "经历"
                                else -> "记忆"
                            },
                        )
                        if (item.updatedAt.isNotBlank()) append(" · ${item.updatedAt.take(10)}")
                    }
                    Text(meta, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
                }
            }
        }
    }
}

@Composable
internal fun NotificationsSubPage(state: WeftAppState) {
    val s = state.notificationSettings
    val modes = listOf("sound" to "通知+声音", "notify" to "仅通知", "activity" to "仅动态")
    val categories = listOf(
        "approval" to "待审批",
        "question" to "待回答",
        "task" to "任务完成 / 失败",
        "reminder" to "提醒与定时任务",
        "memory" to "记忆状态",
        "system" to "系统通知",
    )

    WeftSectionCard(title = "各类事件提醒方式") {
        categories.forEachIndexed { idx, (key, label) ->
            if (idx > 0) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            val current = s.optString(key, "notify")
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(label, style = MaterialTheme.typography.titleSmall)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    modes.forEach { (mk, ml) ->
                        WeftActionPill(label = ml, selected = current == mk) {
                            state.saveNotificationSettingsPatch(JSONObject().put(key, mk))
                        }
                    }
                }
            }
        }
    }

    WeftSectionCard(title = "声音与勿扰") {
        SettingsSwitchRow(
            title = "通知声音",
            checked = s.optBoolean("soundEnabled", true),
            onCheckedChange = { state.saveNotificationSettingsPatch(JSONObject().put("soundEnabled", it)) },
        )
        SettingsSwitchRow(
            title = "启用勿扰模式",
            subtitle = "${s.optString("dndStart", "23:00")} – ${s.optString("dndEnd", "08:00")}",
            checked = s.optBoolean("dndEnabled", false),
            onCheckedChange = { state.saveNotificationSettingsPatch(JSONObject().put("dndEnabled", it)) },
        )
        SettingsSwitchRow(
            title = "待审批事项穿透勿扰",
            subtitle = "需要你批准的操作仍然立即提醒",
            checked = s.optBoolean("approvalException", true),
            onCheckedChange = { state.saveNotificationSettingsPatch(JSONObject().put("approvalException", it)) },
        )
        OutlinedButton(onClick = { state.triggerHostTestNotification() }, shape = RoundedCornerShape(10.dp)) {
            Text("发送测试通知")
        }
    }
}

@Composable
internal fun UsageSubPage(state: WeftAppState) {
    val scheme = MaterialTheme.colorScheme
    val u = state.usageSummary
    fun shiftMonth(ym: String, delta: Int): String? {
        val parts = ym.split("-")
        val year = parts.getOrNull(0)?.toIntOrNull() ?: return null
        val month = parts.getOrNull(1)?.toIntOrNull() ?: return null
        val total = year * 12 + (month - 1) + delta
        val ny = total / 12
        val nm = (total % 12) + 1
        return String.format("%04d-%02d", ny, nm)
    }
    WeftSectionCard(title = "${u?.month ?: "本月"}用量概览") {
        if (u != null && u.month.matches(Regex("\\d{4}-\\d{2}"))) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = { shiftMonth(u.month, -1)?.let { state.loadUsageForMonth(it) } }) { Text("← 上月") }
                Text(u.month, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                TextButton(onClick = { shiftMonth(u.month, +1)?.let { state.loadUsageForMonth(it) } }) { Text("下月 →") }
            }
        }
        if (u == null) {
            Text("正在读取用量统计…", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
        } else {
            Text("预计费用：${u.totalCostText}", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
            Text("输入 Token：${u.inputTokens} · 输出 Token：${u.outputTokens}", style = MaterialTheme.typography.bodyMedium, color = scheme.onSurfaceVariant)
            if (u.notice.isNotBlank()) {
                Text(u.notice, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
            }
        }
    }

    if (u != null && u.byModel.isNotEmpty()) {
        WeftSectionCard(title = "按模型分布") {
            u.byModel.forEachIndexed { idx, (name, cost) ->
                if (idx > 0) HorizontalDivider(color = scheme.outlineVariant)
                Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(name, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                    Text(cost, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                }
            }
        }
    }

    if (u != null && u.bySession.isNotEmpty()) {
        WeftSectionCard(title = "按对话分布") {
            u.bySession.forEachIndexed { idx, (name, cost) ->
                if (idx > 0) HorizontalDivider(color = scheme.outlineVariant)
                Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(name, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                    Text(cost, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                }
            }
        }
    }
}

@Composable
internal fun ArchivedChatsSubPage(state: WeftAppState) {
    val scheme = MaterialTheme.colorScheme
    WeftSectionCard(title = "已归档对话（${state.archivedSessions.size}）") {
        if (state.archivedSessions.isEmpty()) {
            Text("当前没有已归档对话。", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
        } else {
            state.archivedSessions.forEachIndexed { idx, item ->
                if (idx > 0) HorizontalDivider(color = scheme.outlineVariant)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(item.title, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                        if (item.updatedAt.isNotBlank()) {
                            Text(item.updatedAt.take(10), style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
                        }
                    }
                    TextButton(onClick = { state.restoreArchivedSession(item.sessionId) }) { Text("恢复") }
                    TextButton(onClick = { state.deleteArchivedSession(item.sessionId) }) { Text("删除", color = scheme.error) }
                }
            }
        }
    }
}

@Composable
internal fun AppearanceSubPage(state: WeftAppState) {
    val scheme = MaterialTheme.colorScheme
    WeftSectionCard(title = "主题外观") {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            AppearanceMode.entries.forEach { mode ->
                val icon = when (mode) {
                    AppearanceMode.Light -> R.drawable.wm_sun
                    AppearanceMode.Dark -> R.drawable.wm_moon
                    AppearanceMode.System -> R.drawable.wm_palette
                }
                WeftActionPill(
                    label = mode.label,
                    iconRes = icon,
                    selected = state.appearanceMode == mode,
                    onClick = { state.setAppearance(mode) },
                )
            }
        }
    }

    WeftSectionCard(title = "正文字号") {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("对话正文字号", style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
            Text("${state.fontSize.roundToInt()} sp", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
        }
        Slider(
            value = state.fontSize,
            onValueChange = { state.updateFontSize(it) },
            valueRange = 13f..19f,
            steps = 5,
        )
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(10.dp),
            color = scheme.surfaceVariant.copy(alpha = 0.55f),
            border = BorderStroke(1.dp, scheme.outlineVariant),
        ) {
            Text(
                text = "这是 M-Weft 正文字号预览，确保在手机上阅读长回复舒适清晰。",
                fontSize = state.fontSize.sp,
                lineHeight = (state.fontSize * 1.55f).sp,
                modifier = Modifier.padding(12.dp),
            )
        }
    }
}

@Composable
internal fun SystemDiagnosticsSubPage(
    state: WeftAppState,
    onShareDiagnostics: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    val sys = state.systemStatus

    if (state.connection.isComputerConnected) {
        WeftSectionCard(title = "电脑组件状态（${state.connection.hostName}）") {
            if (sys == null) {
                Text("正在读取电脑系统状态…", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
            } else {
                if (sys.components.isEmpty()) {
                    Text("电脑连接正常。", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
                } else {
                    sys.components.forEachIndexed { idx, c ->
                        if (idx > 0) HorizontalDivider(color = scheme.outlineVariant)
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text("${c.name} · ${c.label}", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                            if (c.description.isNotBlank()) {
                                Text(c.description, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
                            }
                        }
                    }
                }
                HorizontalDivider(color = scheme.outlineVariant)
                Text("启动用时：${sys.startupText}", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
                Text("首字延迟：${sys.firstTokenText}", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
                Text("当前内存：${sys.memoryText}", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)

                if (sys.canRestart) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { state.restartHostComponent("model") }, shape = RoundedCornerShape(10.dp)) { Text("重启模型") }
                        OutlinedButton(onClick = { state.restartHostComponent("memory") }, shape = RoundedCornerShape(10.dp)) { Text("重启记忆") }
                    }
                }
            }
        }
    }

    WeftSectionCard(title = "本机应用与实时运行日志") {
        var selectedFilter by remember { mutableStateOf<LogLevel?>(null) }
        val filteredLogs = RuntimeLog.entries.filter { selectedFilter == null || it.level == selectedFilter }.takeLast(80).reversed()

        Text("M-Weft Android（纯原生架构）", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Medium)
        Text(
            "版本 v${BuildConfig.VERSION_NAME} (#${BuildConfig.VERSION_CODE}) · 诊断状态：${state.diagnosticsSummary} · 实时日志 ${RuntimeLog.entries.size} 条",
            style = MaterialTheme.typography.bodySmall,
            color = scheme.onSurfaceVariant,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            WeftActionPill(label = "全部", selected = selectedFilter == null) { selectedFilter = null }
            WeftActionPill(label = "警告", selected = selectedFilter == LogLevel.WARN) { selectedFilter = LogLevel.WARN }
            WeftActionPill(label = "错误", selected = selectedFilter == LogLevel.ERROR) { selectedFilter = LogLevel.ERROR }
        }
        Surface(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 110.dp, max = 260.dp),
            shape = RoundedCornerShape(12.dp),
            color = Color(0xFF0E1219),
            border = BorderStroke(1.dp, scheme.outlineVariant),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (filteredLogs.isEmpty()) {
                    Text(
                        text = "暂无符合条件的运行日志。",
                        color = Color(0xFF94A3B8),
                        fontSize = 11.5.sp,
                        fontFamily = FontFamily.Monospace,
                    )
                } else {
                    filteredLogs.forEach { entry ->
                        val color = when (entry.level) {
                            LogLevel.ERROR -> Color(0xFFFCA5A5)
                            LogLevel.WARN -> Color(0xFFFDE68A)
                            LogLevel.INFO -> Color(0xFFCBD5E1)
                        }
                        Text(
                            text = "${entry.timeText} [${entry.tag}] ${entry.message}",
                            color = color,
                            fontSize = 11.sp,
                            lineHeight = 15.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(
                onClick = {
                    val text = RuntimeLog.exportText(selectedFilter)
                    if (text.isBlank()) state.showNotice("当前没有可复制的日志")
                    else state.copyToClipboard("M-Weft 运行日志", text)
                },
                shape = RoundedCornerShape(10.dp),
            ) {
                Text("复制日志")
            }
            OutlinedButton(
                onClick = {
                    RuntimeLog.clear()
                    state.showNotice("已清空实时日志")
                },
                shape = RoundedCornerShape(10.dp),
            ) {
                Text("清空")
            }
            OutlinedButton(onClick = onShareDiagnostics, shape = RoundedCornerShape(10.dp)) {
                Text("导出诊断包")
            }
        }
    }
}
