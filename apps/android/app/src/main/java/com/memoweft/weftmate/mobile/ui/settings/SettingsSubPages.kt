package com.memoweft.weftmate.mobile.ui.settings

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.memoweft.weftmate.mobile.R
import com.memoweft.weftmate.mobile.core.ApprovalMode
import com.memoweft.weftmate.mobile.core.EDGE_VOICE_SPEAKERS
import com.memoweft.weftmate.mobile.core.VoiceTtsMode
import com.memoweft.weftmate.mobile.core.WeftAppState
import com.memoweft.weftmate.mobile.core.toObjects
import com.memoweft.weftmate.mobile.ui.components.WeftActionPill
import com.memoweft.weftmate.mobile.ui.components.WeftSectionCard
import com.memoweft.weftmate.mobile.ui.components.WeftStatusDot
import org.json.JSONObject

@Composable
internal fun SettingsSubPageRouter(
    state: WeftAppState,
    onShareDiagnostics: () -> Unit,
    page: String = state.settingsPage,
    modifier: Modifier = Modifier,
) {
    val title = when (page) {
        "profile" -> "个人资料与账号"
        "permissions" -> "权限与后台运行"
        "sensing" -> "手机感知与连接"
        "control" -> "手机自动化与控机"
        "models" -> "模型服务"
        "voice" -> "语音与 API 模型"
        "account" -> "账户与已登录设备"
        "projects" -> "工作区与项目"
        "personalization" -> "个性化与助手"
        "approvals" -> "权限与审批规则"
        "memory" -> "记忆管理"
        "notifications" -> "通知与勿扰"
        "usage" -> "用量统计"
        "archived" -> "已归档对话"
        "appearance" -> "外观与阅读"
        "system" -> "系统状态与诊断"
        else -> "设置"
    }

    val scheme = MaterialTheme.colorScheme
    Column(modifier = modifier.fillMaxSize().background(scheme.surfaceContainerLow)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .statusBarsPadding()
                .padding(horizontal = 8.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = { state.closeSettingsPage() }) {
                Icon(painterResource(R.drawable.wm_back), "返回", modifier = Modifier.size(20.dp))
            }
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.weight(1f).padding(horizontal = 6.dp),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (page !in setOf("appearance", "voice")) {
                IconButton(
                    onClick = { state.loadSettingsPage(page) },
                    enabled = !state.settingsLoading,
                ) {
                    if (state.settingsLoading) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                    } else {
                        Icon(painterResource(R.drawable.wm_refresh), "刷新", modifier = Modifier.size(18.dp))
                    }
                }
            }
        }

        if (state.settingsError.isNotBlank()) {
            Surface(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                shape = RoundedCornerShape(12.dp),
                color = scheme.errorContainer,
            ) {
                Text(
                    text = state.settingsError,
                    style = MaterialTheme.typography.bodySmall,
                    color = scheme.onErrorContainer,
                    modifier = Modifier.padding(12.dp),
                )
            }
        }

        Column(
            modifier = Modifier
                .weight(1f)
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            when (page) {
                "profile" -> ProfileSubPage(state)
                "permissions" -> PermissionsAndBackgroundSubPage(state)
                "sensing" -> SensingCenterSubPage(state)
                "control" -> ControlCenterSubPage(state)
                "models" -> ModelsSettingsSubPage(state)
                "voice" -> VoiceSettingsSubPage(state)
                "account" -> AccountDevicesSubPage(state)
                "projects" -> ProjectsSubPage(state)
                "personalization" -> PersonalizationSubPage(state)
                "approvals" -> ApprovalsSubPage(state)
                "memory" -> MemorySubPage(state)
                "notifications" -> NotificationsSubPage(state)
                "usage" -> UsageSubPage(state)
                "archived" -> ArchivedChatsSubPage(state)
                "appearance" -> AppearanceSubPage(state)
                "system" -> SystemDiagnosticsSubPage(state, onShareDiagnostics)
            }
            Spacer(Modifier.navigationBarsPadding().height(20.dp))
        }
    }
}

@Composable
private fun ModelsSettingsSubPage(state: WeftAppState) {
    val scheme = MaterialTheme.colorScheme
    if (state.connection.isComputerConnected) {
        WeftSectionCard(title = "电脑端模型（${state.connection.hostName}）") {
            if (state.hostModels.isEmpty()) {
                Text("正在读取或电脑端尚未配置模型服务。", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
            } else {
                val grouped = state.hostModels.groupBy { it.providerName }
                grouped.forEach { (provider, items) ->
                    Text(provider, style = MaterialTheme.typography.labelLarge, color = scheme.onSurfaceVariant)
                    items.forEach { option ->
                        val active = option.selected || state.selectedModel?.id == option.id
                        Surface(
                            modifier = Modifier.fillMaxWidth().clickable { state.selectModel(option) },
                            shape = RoundedCornerShape(12.dp),
                            color = if (active) scheme.primaryContainer else scheme.background,
                            border = BorderStroke(1.dp, if (active) scheme.primary.copy(alpha = 0.4f) else scheme.outlineVariant),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(option.displayName, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                                    if (option.endpoint.isNotBlank() && option.endpoint != option.displayName) {
                                        Text(option.endpoint, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
                                    }
                                }
                                if (active) {
                                    Icon(painterResource(R.drawable.wm_check), "当前默认", modifier = Modifier.size(18.dp), tint = scheme.primary)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    WeftSectionCard(title = "手机直连模型服务（不连电脑也能用）") {
        if (state.phoneServices.isEmpty()) {
            Text(
                "尚未添加手机本地 API 服务。添加后无需电脑在线即可在手机上直接对话，API Key 使用硬件密钥加密保存。",
                style = MaterialTheme.typography.bodySmall,
                color = scheme.onSurfaceVariant,
            )
        } else {
            state.phoneServices.forEachIndexed { idx, svc ->
                if (idx > 0) HorizontalDivider(color = scheme.outlineVariant)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(svc.name, style = MaterialTheme.typography.titleSmall)
                        Text(
                            "${svc.baseUrl} · ${svc.models.size} 个模型",
                            style = MaterialTheme.typography.bodySmall,
                            color = scheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    IconButton(
                        onClick = { state.refreshPhoneServiceModels(svc.serviceId) },
                        enabled = !state.modelBusy,
                    ) {
                        Icon(painterResource(R.drawable.wm_refresh), "刷新模型列表", modifier = Modifier.size(18.dp))
                    }
                    IconButton(onClick = { state.removePhoneService(svc.serviceId) }) {
                        Icon(painterResource(R.drawable.wm_trash), "删除服务", modifier = Modifier.size(18.dp), tint = scheme.error)
                    }
                }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Button(onClick = { state.showAddServiceSheet = true }, shape = RoundedCornerShape(10.dp)) {
                Text("添加模型服务")
            }
            if (state.phoneModels.isNotEmpty()) {
                OutlinedButton(
                    onClick = { state.testActivePhoneModel() },
                    enabled = !state.modelBusy,
                    shape = RoundedCornerShape(10.dp),
                ) {
                    Text(if (state.modelBusy) "测试中…" else "测试连通性")
                }
            }
        }
    }

    WeftSectionCard(title = "手机直连 · 上下文与生成参数") {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("上下文窗口预算", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.Medium)
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                listOf(16_384 to "16K", 32_768 to "32K", 65_536 to "64K", 131_072 to "128K", 262_144 to "256K").forEach { (tokens, label) ->
                    WeftActionPill(
                        label = label,
                        selected = state.phoneContextTokens == tokens,
                        onClick = { state.updatePhoneContextTokens(tokens) },
                    )
                }
            }
        }
        HorizontalDivider(color = scheme.outlineVariant)
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("历史消息保留条数", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.Medium)
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                listOf(24 to "24 条", 48 to "48 条", 100 to "100 条", 0 to "不限").forEach { (count, label) ->
                    WeftActionPill(
                        label = label,
                        selected = state.phoneMaxContextMessages == count,
                        onClick = { state.updatePhoneMaxContextMessages(count) },
                    )
                }
            }
        }
        HorizontalDivider(color = scheme.outlineVariant)
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("单次最大输出 (max_tokens)", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.Medium)
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                listOf(0 to "模型默认", 4096 to "4K", 8192 to "8K", 16384 to "16K").forEach { (tokens, label) ->
                    WeftActionPill(
                        label = label,
                        selected = state.phoneMaxOutputTokens == tokens,
                        onClick = { state.updatePhoneMaxOutputTokens(tokens) },
                    )
                }
            }
        }
        HorizontalDivider(color = scheme.outlineVariant)
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("采样温度 (Temperature)", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.Medium)
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                listOf(-1f to "模型默认", 0.2f to "精准 0.2", 0.7f to "平衡 0.7", 1.0f to "发散 1.0").forEach { (temp, label) ->
                    WeftActionPill(
                        label = label,
                        selected = kotlin.math.abs(state.phoneTemperature - temp) < 0.05f,
                        onClick = { state.updatePhoneTemperature(temp) },
                    )
                }
            }
        }
    }
}

@Composable
private fun AccountDevicesSubPage(state: WeftAppState) {
    val scheme = MaterialTheme.colorScheme
    WeftSectionCard(title = "当前账号") {
        Text(
            text = state.cloudSession?.email?.ifBlank { state.connection.username } ?: state.connection.username,
            style = MaterialTheme.typography.titleMedium,
        )
        Text(
            text = "已连接电脑：${state.connection.hostName}",
            style = MaterialTheme.typography.bodySmall,
            color = scheme.onSurfaceVariant,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Button(onClick = { state.showConnectSheet = true }, shape = RoundedCornerShape(10.dp)) {
                Text("切换电脑")
            }
            if (state.cloudSession != null) {
                OutlinedButton(onClick = { state.signOutCloudAccount() }, shape = RoundedCornerShape(10.dp)) {
                    Text("退出云账号", color = scheme.error)
                }
            }
        }
    }

    if (state.cloudComputers.isNotEmpty()) {
        WeftSectionCard(title = "名下电脑") {
            state.cloudComputers.forEachIndexed { idx, pc ->
                if (idx > 0) HorizontalDivider(color = scheme.outlineVariant)
                Row(
                    modifier = Modifier.fillMaxWidth().clickable { state.connectCloudComputer(pc) }.padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(painterResource(R.drawable.wm_pc), null, modifier = Modifier.size(18.dp), tint = scheme.onSurfaceVariant)
                    Column(modifier = Modifier.weight(1f)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(pc.name, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                            WeftStatusDot(online = pc.online)
                        }
                        Text(if (pc.online) "在线" else "离线", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
                    }
                    if (state.connection.hostId == pc.hostId) {
                        Icon(painterResource(R.drawable.wm_check), null, modifier = Modifier.size(18.dp), tint = scheme.primary)
                    }
                }
            }
        }
    }

    WeftSectionCard(title = "电脑端已授权设备") {
        if (state.hostDevices.isEmpty()) {
            Text("暂无其他设备记录。", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
        } else {
            state.hostDevices.forEachIndexed { idx, dev ->
                if (idx > 0) HorizontalDivider(color = scheme.outlineVariant)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = if (dev.current) "${dev.name}（本机）" else dev.name,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.Medium,
                        )
                        if (dev.lastSeenAt.isNotBlank()) {
                            Text(
                                "最近活跃：${dev.lastSeenAt.take(19).replace('T', ' ')}",
                                style = MaterialTheme.typography.bodySmall,
                                color = scheme.onSurfaceVariant,
                            )
                        }
                    }
                    if (!dev.current) {
                        TextButton(onClick = { state.revokeHostDevice(dev.id) }) {
                            Text("下线", color = scheme.error)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ProjectsSubPage(state: WeftAppState) {
    val scheme = MaterialTheme.colorScheme
    WeftSectionCard(title = "已授权项目目录") {
        if (state.projects.isEmpty()) {
            Text("电脑端还没有添加项目文件夹。在桌面端选择项目后，这里会同步展示。", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
        } else {
            state.projects.forEachIndexed { idx, proj ->
                if (idx > 0) HorizontalDivider(color = scheme.outlineVariant)
                Row(
                    modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(painterResource(R.drawable.wm_folder), null, modifier = Modifier.size(20.dp), tint = scheme.onSurfaceVariant)
                    Column(modifier = Modifier.weight(1f)) {
                        Text(proj.name, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                        if (proj.rootPath.isNotBlank()) {
                            Text(proj.rootPath, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                    OutlinedButton(onClick = { state.startProjectWorkChat(proj) }, shape = RoundedCornerShape(10.dp)) {
                        Text("开始工作")
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PersonalizationSubPage(state: WeftAppState) {
    val s = state.personalizationSettings
    val serverName = s.optString("preferredName")
    val serverBio = s.optString("bio")
    val serverFixed = s.optString("fixedInstructions")
    var preferredName by remember(serverName) { mutableStateOf(serverName) }
    var bio by remember(serverBio) { mutableStateOf(serverBio) }
    var fixedInstructions by remember(serverFixed) { mutableStateOf(serverFixed) }
    val tone = s.optString("tone", "natural")
    val verbosity = s.optString("verbosity", "medium")
    val thinkingDisplay = s.optString("thinkingDisplay", "collapsed")
    val messageMode = s.optString("messageMode", "queue")

    WeftSectionCard(title = "关于你与固定说明") {
        OutlinedTextField(
            value = preferredName,
            onValueChange = { preferredName = it },
            label = { Text("怎么称呼你") },
            singleLine = true,
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = bio,
            onValueChange = { bio = it },
            label = { Text("你的简介") },
            minLines = 2,
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = fixedInstructions,
            onValueChange = { fixedInstructions = it },
            label = { Text("固定说明（每次回复都会参考）") },
            minLines = 2,
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier.fillMaxWidth(),
        )
        Button(
            onClick = {
                state.savePersonalizationPatch(
                    JSONObject()
                        .put("preferredName", preferredName.trim())
                        .put("bio", bio.trim())
                        .put("fixedInstructions", fixedInstructions.trim()),
                )
            },
            shape = RoundedCornerShape(10.dp),
        ) { Text("保存文字设置") }
    }

    WeftSectionCard(title = "回复风格与语气") {
        Text("回复语气", style = MaterialTheme.typography.titleSmall)
        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            listOf("natural" to "自然亲切", "concise" to "简洁直接", "detailed" to "详细耐心", "formal" to "正式严谨", "casual" to "轻松随和").forEach { (k, label) ->
                WeftActionPill(label = label, selected = tone == k) {
                    state.savePersonalizationPatch(JSONObject().put("tone", k))
                }
            }
        }
        Text("回答详细程度", style = MaterialTheme.typography.titleSmall)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("short" to "简短", "medium" to "适中", "thorough" to "详尽").forEach { (k, label) ->
                WeftActionPill(label = label, selected = verbosity == k) {
                    state.savePersonalizationPatch(JSONObject().put("verbosity", k))
                }
            }
        }
    }

    WeftSectionCard(title = "助手能力与行为") {
        SettingsSwitchRow(
            title = "网页搜索",
            subtitle = "允许助手搜索和读取网页",
            checked = s.optBoolean("webSearch", true),
            onCheckedChange = { state.savePersonalizationPatch(JSONObject().put("webSearch", it)) },
        )
        SettingsSwitchRow(
            title = "成文前核对事实",
            subtitle = "用已读取原文核对关键结论和数字",
            checked = s.optBoolean("researchSelfCheck", false),
            onCheckedChange = { state.savePersonalizationPatch(JSONObject().put("researchSelfCheck", it)) },
        )
        SettingsSwitchRow(
            title = "新对话默认深入思考",
            subtitle = "仅对支持深度思考的模型生效",
            checked = s.optBoolean("defaultDeepThinking", false),
            onCheckedChange = { state.savePersonalizationPatch(JSONObject().put("defaultDeepThinking", it)) },
        )
        SettingsSwitchRow(
            title = "下一步建议",
            subtitle = "回复结束后给出快捷追问短句",
            checked = s.optBoolean("nextSuggestionsEnabled", true),
            onCheckedChange = { state.savePersonalizationPatch(JSONObject().put("nextSuggestionsEnabled", it)) },
        )
        Text("思考过程显示", style = MaterialTheme.typography.titleSmall)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("collapsed" to "默认折叠", "expanded" to "默认展开", "hidden" to "不显示").forEach { (k, label) ->
                WeftActionPill(label = label, selected = thinkingDisplay == k) {
                    state.savePersonalizationPatch(JSONObject().put("thinkingDisplay", k))
                }
            }
        }
        Text("回复进行中发送的消息", style = MaterialTheme.typography.titleSmall)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("queue" to "排队等待", "steer" to "实时引导").forEach { (k, label) ->
                WeftActionPill(label = label, selected = messageMode == k) {
                    state.savePersonalizationPatch(JSONObject().put("messageMode", k))
                }
            }
        }
    }
}

@Composable
private fun ApprovalsSubPage(state: WeftAppState) {
    val scheme = MaterialTheme.colorScheme
    val s = state.approvalSettings
    val defaultMode = ApprovalMode.fromKey(s.optString("mode", "auto"))
    val rules = s.optJSONObject("rules") ?: JSONObject()
    val types = s.optJSONArray("types").toObjects()

    WeftSectionCard(title = "默认审批模式") {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            ApprovalMode.entries.forEach { mode ->
                val selected = defaultMode == mode
                Surface(
                    modifier = Modifier.fillMaxWidth().clickable {
                        state.saveApprovalSettingsPatch(JSONObject().put("mode", mode.key))
                    },
                    shape = RoundedCornerShape(12.dp),
                    color = if (selected) scheme.primaryContainer else scheme.background,
                    border = BorderStroke(1.dp, if (selected) scheme.primary.copy(alpha = 0.4f) else scheme.outlineVariant),
                ) {
                    Row(
                        modifier = Modifier.padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(mode.label, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                            Text(mode.description, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
                        }
                        if (selected) {
                            Icon(painterResource(R.drawable.wm_check), null, modifier = Modifier.size(18.dp), tint = scheme.primary)
                        }
                    }
                }
            }
        }
    }

    WeftSectionCard(title = "安全核对") {
        SettingsSwitchRow(
            title = "动手前多看一眼",
            subtitle = "高风险写操作前进行二次核对",
            checked = s.optBoolean("secondOpinionEnabled", true),
            onCheckedChange = { state.saveApprovalSettingsPatch(JSONObject().put("secondOpinionEnabled", it)) },
        )
    }

    if (types.isNotEmpty()) {
        WeftSectionCard(title = "分类操作权限") {
            types.forEachIndexed { idx, t ->
                if (idx > 0) HorizontalDivider(color = scheme.outlineVariant)
                val id = t.optString("id")
                val label = t.optString("label").ifBlank { id }
                val desc = t.optString("description")
                val restricted = t.optBoolean("restricted", false)
                val current = rules.optString(id).ifBlank { t.optString("default", "ask") }
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(label, style = MaterialTheme.typography.titleSmall)
                    if (desc.isNotBlank()) {
                        Text(desc, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        val choices = if (restricted) {
                            listOf("ask" to "询问", "deny" to "禁止")
                        } else {
                            listOf("allow" to "允许", "ask" to "询问", "deny" to "禁止")
                        }
                        choices.forEach { (k, lbl) ->
                            WeftActionPill(label = lbl, selected = current == k) {
                                state.saveApprovalSettingsPatch(JSONObject().put("rules", JSONObject().put(id, k)))
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun SettingsSwitchRow(
    title: String,
    subtitle: String = "",
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
            if (subtitle.isNotBlank()) {
                Text(subtitle, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
            }
        }
        Switch(checked = checked, onCheckedChange = onCheckedChange)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun VoiceSettingsSubPage(state: WeftAppState) {
    val scheme = MaterialTheme.colorScheme
    var baseUrlInput by remember(state.voiceApiBaseUrl) { mutableStateOf(state.voiceApiBaseUrl) }
    var apiKeyInput by remember { mutableStateOf("") }
    var sttEnabled by remember(state.voiceSttApiEnabled) { mutableStateOf(state.voiceSttApiEnabled) }
    var sttModelInput by remember(state.voiceSttApiModel) { mutableStateOf(state.voiceSttApiModel) }
    var ttsEnabled by remember(state.voiceTtsApiEnabled) { mutableStateOf(state.voiceTtsApiEnabled) }
    var ttsModelInput by remember(state.voiceTtsApiModel) { mutableStateOf(state.voiceTtsApiModel) }
    var ttsVoiceInput by remember(state.voiceTtsApiVoice) { mutableStateOf(state.voiceTtsApiVoice) }

    WeftSectionCard(title = "语音 API 服务（OpenAI 兼容）") {
        Text(
            "配置标准 /v1/audio/transcriptions 与 /v1/audio/speech 网关；支持一键复用手机已添加的 API 服务，不连电脑也可直接语音对话。",
            style = MaterialTheme.typography.bodySmall,
            color = scheme.onSurfaceVariant,
        )
        if (state.phoneServices.isNotEmpty()) {
            Text("一键复用已有服务", style = MaterialTheme.typography.labelLarge, color = scheme.onSurfaceVariant)
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                state.phoneServices.forEach { svc ->
                    WeftActionPill(
                        label = svc.name,
                        selected = baseUrlInput.isNotBlank() && svc.baseUrl.contains(baseUrlInput.removeSuffix("/v1"), ignoreCase = true),
                    ) {
                        state.reusePhoneServiceForVoiceApi(svc.serviceId)
                    }
                }
            }
        }
        OutlinedTextField(
            value = baseUrlInput,
            onValueChange = { baseUrlInput = it },
            label = { Text("API 服务地址") },
            placeholder = { Text("https://example.com/v1") },
            singleLine = true,
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = apiKeyInput,
            onValueChange = { apiKeyInput = it },
            label = { Text("API Key（本地硬件加密）") },
            placeholder = { Text(if (state.voiceApiKey.isNotBlank()) "已保存密钥，留空保持不变" else "填写密钥") },
            visualTransformation = PasswordVisualTransformation(),
            singleLine = true,
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier.fillMaxWidth(),
        )
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            OutlinedButton(
                onClick = { state.discoverVoiceApiModels(baseUrlInput, apiKeyInput) },
                enabled = !state.voiceApiBusy,
                shape = RoundedCornerShape(10.dp),
            ) {
                Text(if (state.voiceApiBusy) "获取中…" else "获取模型列表")
            }
            Button(
                onClick = {
                    state.saveVoiceApiConfig(
                        baseUrl = baseUrlInput,
                        apiKey = apiKeyInput,
                        sttEnabled = sttEnabled,
                        sttModel = sttModelInput,
                        ttsEnabled = ttsEnabled,
                        ttsModel = ttsModelInput,
                        ttsVoice = ttsVoiceInput,
                    )
                    apiKeyInput = ""
                },
                shape = RoundedCornerShape(10.dp),
            ) {
                Text("保存配置")
            }
        }
        if (state.voiceApiStatusText.isNotBlank()) {
            Text(state.voiceApiStatusText, style = MaterialTheme.typography.bodySmall, color = scheme.primary)
        }
    }

    WeftSectionCard(title = "语音识别（STT 说话转文字）") {
        SettingsSwitchRow(
            title = "启用 API 语音识别",
            subtitle = "开启后按住说话与语音通话直接发送音频到 API，无需下载 292 MB 离线模型包",
            checked = sttEnabled,
            onCheckedChange = {
                sttEnabled = it
                state.saveVoiceApiConfig(baseUrlInput, apiKeyInput, it, sttModelInput, ttsEnabled, ttsModelInput, ttsVoiceInput)
            },
        )
        val sttOptions = (state.voiceApiSttCandidates + state.voiceApiDiscoveredModels).distinct().take(12)
        if (sttOptions.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                sttOptions.forEach { m ->
                    WeftActionPill(label = m, selected = sttModelInput == m) {
                        sttModelInput = m
                    }
                }
            }
        }
        OutlinedTextField(
            value = sttModelInput,
            onValueChange = { sttModelInput = it },
            label = { Text("识别模型 ID") },
            placeholder = { Text("sensevoice-small / whisper-large-v3") },
            singleLine = true,
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier.fillMaxWidth(),
        )
    }

    WeftSectionCard(title = "语音合成（TTS 朗读与通话播报）") {
        SettingsSwitchRow(
            title = "启用 API 语音合成",
            subtitle = "开启后优先用 API 模型合成富感情语音，失败时自动退回内置女声",
            checked = ttsEnabled,
            onCheckedChange = {
                ttsEnabled = it
                state.saveVoiceApiConfig(baseUrlInput, apiKeyInput, sttEnabled, sttModelInput, it, ttsModelInput, ttsVoiceInput)
            },
        )
        val ttsOptions = (state.voiceApiTtsCandidates + state.voiceApiDiscoveredModels).distinct().take(12)
        if (ttsOptions.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                ttsOptions.forEach { m ->
                    WeftActionPill(label = m, selected = ttsModelInput == m) {
                        ttsModelInput = m
                    }
                }
            }
        }
        OutlinedTextField(
            value = ttsModelInput,
            onValueChange = { ttsModelInput = it },
            label = { Text("合成模型 ID") },
            placeholder = { Text("tts-1 / cosyvoice2 / indextts-2.5") },
            singleLine = true,
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier.fillMaxWidth(),
        )
        val voiceChips = (state.voiceApiDiscoveredVoices.map { it.id } + listOf("alloy", "nova", "shimmer", "cherry", "serena")).distinct().take(12)
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            voiceChips.forEach { v ->
                WeftActionPill(label = v, selected = ttsVoiceInput == v) {
                    ttsVoiceInput = v
                }
            }
        }
        OutlinedTextField(
            value = ttsVoiceInput,
            onValueChange = { ttsVoiceInput = it },
            label = { Text("音色 / Speaker ID") },
            placeholder = { Text("alloy / cherry / 自定义音色 ID") },
            singleLine = true,
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier.fillMaxWidth(),
        )
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Button(
                onClick = {
                    state.saveVoiceApiConfig(baseUrlInput, apiKeyInput, sttEnabled, sttModelInput, ttsEnabled, ttsModelInput, ttsVoiceInput)
                    apiKeyInput = ""
                },
                shape = RoundedCornerShape(10.dp),
            ) { Text("保存合成配置") }
            OutlinedButton(
                onClick = {
                    state.saveVoiceApiConfig(baseUrlInput, apiKeyInput, sttEnabled, sttModelInput, ttsEnabled, ttsModelInput, ttsVoiceInput)
                    apiKeyInput = ""
                    state.previewVoiceApiTts()
                },
                shape = RoundedCornerShape(10.dp),
            ) { Text("试听 API 声音") }
        }
    }

    WeftSectionCard(title = "内置高表现力女声音色") {
        EDGE_VOICE_SPEAKERS.forEachIndexed { idx, speaker ->
            if (idx > 0) HorizontalDivider(color = scheme.outlineVariant)
            val selected = state.voiceTtsMode == VoiceTtsMode.Online &&
                (state.edgeVoiceShortName == speaker.id || state.edgeVoiceShortName == speaker.shortName)
            Row(
                modifier = Modifier.fillMaxWidth().clickable { state.selectEdgeVoice(speaker.id) }.padding(vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        speaker.label,
                        style = MaterialTheme.typography.bodyLarge,
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                    )
                    if (speaker.description.isNotBlank()) {
                        Text(speaker.description, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
                    }
                }
                TextButton(onClick = { state.previewEdgeVoice(speaker.id) }) { Text("试听") }
                if (selected) {
                    Icon(painterResource(R.drawable.wm_check), contentDescription = "已选中", modifier = Modifier.size(18.dp), tint = scheme.primary)
                }
            }
        }
    }

    WeftSectionCard(title = "本地离线语音包（可选兜底）") {
        Text(
            text = when {
                state.voiceDownloadBusy -> state.voiceDownloadLabel.ifBlank { "正在下载…" }
                state.voicePackInstalled -> "已就绪（${state.voicePackSizeText.ifBlank { "离线可用" }}）· SenseVoice + Silero VAD"
                else -> "未下载。若已开启上方 API 语音识别则无需下载。"
            },
            style = MaterialTheme.typography.bodySmall,
            color = scheme.onSurfaceVariant,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            OutlinedButton(onClick = { state.showVoiceDownloadDialog = true }, shape = RoundedCornerShape(10.dp)) {
                Text(if (state.voicePackInstalled) "管理离线模型" else "下载离线语音包")
            }
        }
    }
}
