package com.memoweft.weftmate.mobile.ui.sheets

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.draw.clip
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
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
import com.memoweft.weftmate.mobile.core.BUILTIN_MODEL_PRESETS
import com.memoweft.weftmate.mobile.core.ChatTarget
import com.memoweft.weftmate.mobile.core.DiscoveredPhoneModel
import com.memoweft.weftmate.mobile.core.ModelOption
import com.memoweft.weftmate.mobile.core.ParsedPairingInfo
import com.memoweft.weftmate.mobile.core.ThinkingEffort
import com.memoweft.weftmate.mobile.core.WeftAppState
import com.memoweft.weftmate.mobile.core.shortModelLabel
import com.memoweft.weftmate.mobile.ui.components.WeftActionPill
import com.memoweft.weftmate.mobile.ui.components.WeftStatusDot

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ModelPickerBottomSheet(
    state: WeftAppState,
    onDismiss: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var activeSection by remember(state.chatTarget, state.connection.isComputerConnected) {
        mutableStateOf(if (state.isUsingComputer) ChatTarget.Computer else ChatTarget.Phone)
    }

    ModalBottomSheet(
        onDismissRequest = {
            state.modelTestResult = null
            onDismiss()
        },
        sheetState = sheetState,
        containerColor = scheme.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("选择运行端与模型", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                TextButton(onClick = {
                    onDismiss()
                    state.showAddServiceSheet = true
                }) {
                    Text("+ 添加手机模型")
                }
            }

            // Unified 2-segment Computer <-> Phone Switcher right inside the sheet
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
                color = scheme.surfaceVariant.copy(alpha = 0.8f),
                border = BorderStroke(1.dp, scheme.outlineVariant),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(4.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    val compSelected = activeSection == ChatTarget.Computer
                    Surface(
                        modifier = Modifier
                            .weight(1f)
                            .clickable { activeSection = ChatTarget.Computer },
                        shape = RoundedCornerShape(10.dp),
                        color = if (compSelected) scheme.surface else scheme.surfaceVariant.copy(alpha = 0f),
                        shadowElevation = if (compSelected) 1.dp else 0.dp,
                    ) {
                        Row(
                            modifier = Modifier.padding(vertical = 9.dp, horizontal = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.Center,
                        ) {
                            if (state.connection.isComputerConnected) {
                                WeftStatusDot(online = state.connection.isOnline)
                            } else {
                                Icon(
                                    painter = painterResource(R.drawable.wm_pc),
                                    contentDescription = null,
                                    modifier = Modifier.size(14.dp),
                                    tint = if (compSelected) scheme.secondary else scheme.onSurfaceVariant,
                                )
                            }
                            Spacer(Modifier.size(6.dp))
                            Text(
                                text = if (state.connection.isComputerConnected) state.connection.hostName else "电脑端",
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = if (compSelected) FontWeight.SemiBold else FontWeight.Medium,
                                color = if (compSelected) scheme.onSurface else scheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }

                    val phoneSelected = activeSection == ChatTarget.Phone
                    Surface(
                        modifier = Modifier
                            .weight(1f)
                            .clickable { activeSection = ChatTarget.Phone },
                        shape = RoundedCornerShape(10.dp),
                        color = if (phoneSelected) scheme.surface else scheme.surfaceVariant.copy(alpha = 0f),
                        shadowElevation = if (phoneSelected) 1.dp else 0.dp,
                    ) {
                        Row(
                            modifier = Modifier.padding(vertical = 9.dp, horizontal = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.Center,
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.wm_phone),
                                contentDescription = null,
                                modifier = Modifier.size(14.dp),
                                tint = if (phoneSelected) scheme.secondary else scheme.onSurfaceVariant,
                            )
                            Spacer(Modifier.size(6.dp))
                            Text(
                                text = "手机直连",
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = if (phoneSelected) FontWeight.SemiBold else FontWeight.Medium,
                                color = if (phoneSelected) scheme.onSurface else scheme.onSurfaceVariant,
                                maxLines = 1,
                            )
                        }
                    }
                }
            }

            if (activeSection == ChatTarget.Computer) {
                if (state.connection.isComputerConnected && state.hostModels.isNotEmpty()) {
                    // Thinking Mode selector right inside the sheet when supported
                    if (state.canToggleThinking) {
                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp),
                            color = scheme.surfaceVariant.copy(alpha = 0.5f),
                            border = BorderStroke(1.dp, scheme.outlineVariant),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = "深度思考",
                                    style = MaterialTheme.typography.labelLarge,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.weight(1f),
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    ThinkingEffort.entries.forEach { level ->
                                        val chosen = state.thinkingEffort == level
                                        Surface(
                                            modifier = Modifier
                                                .clip(RoundedCornerShape(999.dp))
                                                .clickable { state.setSessionThinkingEffort(level) },
                                            shape = RoundedCornerShape(999.dp),
                                            color = if (chosen) scheme.secondary else scheme.surface,
                                            border = BorderStroke(1.dp, if (chosen) scheme.secondary else scheme.outlineVariant),
                                        ) {
                                            Text(
                                                text = level.shortLabel,
                                                style = MaterialTheme.typography.labelMedium,
                                                fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Medium,
                                                color = if (chosen) scheme.onSecondary else scheme.onSurface,
                                                modifier = Modifier.padding(horizontal = 11.dp, vertical = 5.dp),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    val providers = remember(state.hostModels) {
                        state.hostModels.map { it.providerName }.distinct()
                    }
                    var selectedProvider by remember(providers) {
                        mutableStateOf(
                            state.hostModels.firstOrNull { it.selected }?.providerName
                                ?: providers.firstOrNull().orEmpty(),
                        )
                    }
                    if (providers.size > 1) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            WeftActionPill(
                                label = "全部 (${state.hostModels.size})",
                                selected = selectedProvider.isEmpty(),
                                onClick = { selectedProvider = "" },
                            )
                            providers.forEach { p ->
                                val count = state.hostModels.count { it.providerName == p }
                                WeftActionPill(
                                    label = "$p ($count)",
                                    selected = selectedProvider == p,
                                    onClick = { selectedProvider = p },
                                )
                            }
                        }
                    }

                    val visibleModels = remember(state.hostModels, selectedProvider) {
                        if (selectedProvider.isEmpty()) state.hostModels
                        else state.hostModels.filter { it.providerName == selectedProvider }
                    }
                    Surface(
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                        color = scheme.background,
                        border = BorderStroke(1.dp, scheme.outlineVariant),
                    ) {
                        Column(modifier = Modifier.fillMaxWidth()) {
                            visibleModels.forEachIndexed { idx, option ->
                                if (idx > 0) {
                                    HorizontalDivider(
                                        color = scheme.outlineVariant.copy(alpha = 0.65f),
                                        modifier = Modifier.padding(horizontal = 14.dp),
                                    )
                                }
                                ModelOptionRow(
                                    option = option.copy(selected = state.isUsingComputer && option.selected),
                                    showProvider = selectedProvider.isEmpty() && providers.size > 1,
                                    onSelect = { state.selectModel(option) },
                                )
                            }
                        }
                    }
                } else {
                    val onlineComputer = state.cloudComputers.firstOrNull { it.online }
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = scheme.surfaceVariant.copy(alpha = 0.6f),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Text(
                                text = if (onlineComputer != null) "电脑 ${onlineComputer.name} 在线" else "连接你的 M-Weft 电脑",
                                style = MaterialTheme.typography.titleSmall,
                            )
                            Text(
                                text = "连接电脑后可直接调用电脑端模型、查看项目文件与处理审批；你添加的手机模型也会一直保留，随时可切回。",
                                style = MaterialTheme.typography.bodySmall,
                                color = scheme.onSurfaceVariant,
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                if (onlineComputer != null) {
                                    Button(
                                        onClick = {
                                            onDismiss()
                                            state.connectCloudComputer(onlineComputer)
                                        },
                                        enabled = !state.authBusy,
                                        shape = RoundedCornerShape(10.dp),
                                    ) {
                                        Text(if (state.authBusy) "正在连接…" else "一键连回 ${onlineComputer.name}")
                                    }
                                }
                                OutlinedButton(
                                    onClick = {
                                        onDismiss()
                                        state.showConnectSheet = true
                                    },
                                    shape = RoundedCornerShape(10.dp),
                                ) {
                                    Text(if (onlineComputer != null) "切换其他电脑" else "连接电脑")
                                }
                            }
                        }
                    }
                }
            } else {
                if (state.phoneModels.isEmpty()) {
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = scheme.surfaceVariant.copy(alpha = 0.6f),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text("还没有配置手机直连模型", style = MaterialTheme.typography.titleSmall)
                            Text(
                                "支持 DeepSeek、小米 MiMo、OpenAI、Claude、通义千问等标准 API，密钥加密保存在本机。切换手机直连不会断开电脑。",
                                style = MaterialTheme.typography.bodySmall,
                                color = scheme.onSurfaceVariant,
                            )
                            Button(
                                onClick = {
                                    onDismiss()
                                    state.showAddServiceSheet = true
                                },
                                shape = RoundedCornerShape(10.dp),
                            ) {
                                Text("立即添加手机模型")
                            }
                        }
                    }
                } else {
                    Surface(
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                        color = scheme.background,
                        border = BorderStroke(1.dp, scheme.outlineVariant),
                    ) {
                        Column(modifier = Modifier.fillMaxWidth()) {
                            state.phoneModels.forEachIndexed { idx, option ->
                                if (idx > 0) {
                                    HorizontalDivider(
                                        color = scheme.outlineVariant.copy(alpha = 0.65f),
                                        modifier = Modifier.padding(horizontal = 14.dp),
                                    )
                                }
                                ModelOptionRow(
                                    option = option.copy(selected = !state.isUsingComputer && option.selected),
                                    showProvider = true,
                                    onSelect = { state.selectModel(option) },
                                )
                            }
                        }
                    }
                    OutlinedButton(
                        onClick = { state.testActivePhoneModel() },
                        enabled = !state.modelBusy,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        Text(if (state.modelBusy) "正在测试连通性…" else "测试当前手机模型连通性")
                    }
                    state.modelTestResult?.let { (ok, msg) ->
                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(12.dp),
                            color = if (ok) scheme.secondaryContainer else scheme.errorContainer,
                        ) {
                            Text(
                                text = msg,
                                style = MaterialTheme.typography.bodySmall,
                                color = if (ok) scheme.onSecondaryContainer else scheme.onErrorContainer,
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                            )
                        }
                    }
                }
            }

            Spacer(Modifier.height(20.dp))
        }
    }
}

@Composable
private fun ModelOptionRow(
    option: ModelOption,
    showProvider: Boolean = false,
    onSelect: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    val rolePrefix = option.displayName.substringBefore('·', "").trim()
        .takeIf { it.isNotBlank() && option.displayName.contains('·') }
    val primaryTitle = if (rolePrefix != null) {
        option.displayName.substringAfter('·').trim().ifBlank { option.displayName }
    } else {
        option.displayName
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onSelect)
            .padding(horizontal = 14.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = primaryTitle,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = if (option.selected) FontWeight.SemiBold else FontWeight.Medium,
                color = if (option.selected) scheme.secondary else scheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val sub = buildList {
                if (rolePrefix != null) add(rolePrefix)
                if (showProvider && option.providerName.isNotBlank()) add(option.providerName)
                val slug = option.endpoint.ifBlank { option.id }
                if (rolePrefix == null && slug.isNotBlank() && !slug.startsWith("private-model-") && slug != primaryTitle) {
                    add(slug)
                }
            }.joinToString(" · ")
            if (sub.isNotBlank()) {
                Text(
                    text = sub,
                    style = MaterialTheme.typography.labelSmall,
                    color = scheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Row(
            horizontalArrangement = Arrangement.spacedBy(5.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (option.supportsVision) {
                Surface(
                    shape = RoundedCornerShape(6.dp),
                    color = scheme.surfaceVariant,
                ) {
                    Text(
                        text = "识图",
                        style = MaterialTheme.typography.labelSmall,
                        color = scheme.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
            }
            if (option.supportsThinking) {
                Surface(
                    shape = RoundedCornerShape(6.dp),
                    color = scheme.secondaryContainer,
                ) {
                    Text(
                        text = "思考",
                        style = MaterialTheme.typography.labelSmall,
                        color = scheme.secondary,
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
            }
            if (option.selected) {
                Icon(
                    painter = painterResource(R.drawable.wm_check),
                    contentDescription = "已选中",
                    modifier = Modifier.size(17.dp),
                    tint = scheme.secondary,
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AddModelServiceBottomSheet(
    state: WeftAppState,
    onDismiss: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var selectedPreset by remember { mutableStateOf(BUILTIN_MODEL_PRESETS.first()) }
    var name by remember { mutableStateOf(selectedPreset.name) }
    var baseUrl by remember { mutableStateOf(selectedPreset.baseUrl) }
    var apiKey by remember { mutableStateOf("") }
    var discoveredModels by remember { mutableStateOf<List<DiscoveredPhoneModel>>(emptyList()) }
    var selectedModelIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var modelSearchQuery by remember { mutableStateOf("") }
    var showManualModelInput by remember { mutableStateOf(false) }
    var manualModelId by remember { mutableStateOf("") }
    var contextTokensChoice by remember { mutableStateOf(0) } // 0 = auto / detected
    var errorText by remember { mutableStateOf("") }
    var infoText by remember { mutableStateOf("") }

    ModalBottomSheet(
        onDismissRequest = {
            state.modelTestResult = null
            onDismiss()
        },
        sheetState = sheetState,
        containerColor = scheme.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("添加手机模型服务", style = MaterialTheme.typography.titleMedium)
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                BUILTIN_MODEL_PRESETS.forEach { preset ->
                    WeftActionPill(
                        label = preset.name,
                        selected = selectedPreset.id == preset.id,
                        onClick = {
                            selectedPreset = preset
                            name = if (preset.id == "custom") "" else preset.name
                            baseUrl = preset.baseUrl
                            discoveredModels = emptyList()
                            selectedModelIds = emptySet()
                            manualModelId = ""
                            errorText = ""
                            infoText = ""
                        },
                    )
                }
            }

            OutlinedTextField(
                value = baseUrl,
                onValueChange = {
                    baseUrl = it
                    errorText = ""
                },
                label = { Text("接口地址 (Base URL)") },
                placeholder = { Text("https://api.deepseek.com/v1 或自建服务地址") },
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = apiKey,
                onValueChange = {
                    apiKey = it
                    errorText = ""
                },
                label = { Text(if (selectedPreset.id == "custom") "API Key（自建服务可留空）" else "API Key（本地硬件加密保存）") },
                visualTransformation = PasswordVisualTransformation(),
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = name,
                onValueChange = { name = it },
                label = { Text("服务名称（可选）") },
                placeholder = { Text(selectedPreset.name) },
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            )

            // 1-tap Fetch Models (just like Windows desktop!)
            OutlinedButton(
                onClick = {
                    if (baseUrl.isBlank()) {
                        errorText = "请先填写接口地址"
                        return@OutlinedButton
                    }
                    errorText = ""
                    infoText = ""
                    state.discoverPhoneServiceModels(
                        baseUrl = baseUrl,
                        apiKey = apiKey,
                        interfaceType = selectedPreset.interfaceType,
                        onResult = { catalog ->
                            if (catalog.resolvedBaseUrl.isNotBlank()) {
                                baseUrl = catalog.resolvedBaseUrl
                            }
                            val list = catalog.models
                            discoveredModels = list
                            modelSearchQuery = ""
                            val preferred = list.filter { m ->
                                (selectedPreset.defaultModel.isNotBlank() && m.id.equals(selectedPreset.defaultModel, ignoreCase = true))
                            }.ifEmpty { list.filter { it.kind == "chat" }.take(5).ifEmpty { list.take(5) } }
                            selectedModelIds = preferred.map { it.id }.toSet()
                            val detectedCtx = preferred.firstOrNull { it.contextWindow > 0 }?.contextWindow ?: 0
                            if (detectedCtx > 0 && contextTokensChoice == 0) {
                                contextTokensChoice = detectedCtx
                            }
                            infoText = "已获取到 ${list.size} 个模型（全量展示，含多模态/思考/语音等），请勾选要启用的模型"
                        },
                        onError = { err ->
                            errorText = err
                            showManualModelInput = true
                        },
                    )
                },
                enabled = !state.modelBusy,
                modifier = Modifier.fillMaxWidth().height(44.dp),
                shape = RoundedCornerShape(12.dp),
            ) {
                if (state.modelBusy && discoveredModels.isEmpty()) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                    Spacer(Modifier.size(8.dp))
                    Text("正在获取模型列表…")
                } else {
                    Text(if (discoveredModels.isEmpty()) "获取模型列表（无需手填 ID）" else "重新获取模型列表")
                }
            }

            if (infoText.isNotBlank()) {
                Text(infoText, style = MaterialTheme.typography.bodySmall, color = scheme.secondary)
            }

            // Discovered Models Multi-Select List
            if (discoveredModels.isNotEmpty()) {
                if (discoveredModels.size > 6) {
                    OutlinedTextField(
                        value = modelSearchQuery,
                        onValueChange = { modelSearchQuery = it },
                        placeholder = { Text("搜索模型名称或 ID（如 qwen4、deepseek）") },
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                val filteredDiscovered = remember(discoveredModels, modelSearchQuery) {
                    val q = modelSearchQuery.trim().lowercase()
                    if (q.isEmpty()) discoveredModels
                    else discoveredModels.filter { it.id.lowercase().contains(q) || it.displayName.lowercase().contains(q) }
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        "已选 ${selectedModelIds.size} / ${discoveredModels.size} 个模型",
                        style = MaterialTheme.typography.labelLarge,
                        color = scheme.onSurfaceVariant,
                    )
                    TextButton(
                        onClick = {
                            selectedModelIds = if (selectedModelIds.size == discoveredModels.size) {
                                discoveredModels.take(1).map { it.id }.toSet()
                            } else {
                                discoveredModels.map { it.id }.toSet()
                            }
                        },
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                    ) {
                        Text(if (selectedModelIds.size == discoveredModels.size) "仅选首个" else "全选")
                    }
                }
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                    color = scheme.background,
                    border = BorderStroke(1.dp, scheme.outlineVariant),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 260.dp)
                            .verticalScroll(rememberScrollState()),
                    ) {
                        filteredDiscovered.forEachIndexed { idx, m ->
                            val checked = m.id in selectedModelIds
                            if (idx > 0) {
                                HorizontalDivider(
                                    color = scheme.outlineVariant.copy(alpha = 0.6f),
                                    modifier = Modifier.padding(horizontal = 12.dp),
                                )
                            }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        selectedModelIds = if (checked) {
                                            selectedModelIds - m.id
                                        } else {
                                            selectedModelIds + m.id
                                        }
                                    }
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text(
                                        text = m.displayName,
                                        style = MaterialTheme.typography.bodyMedium,
                                        fontWeight = if (checked) FontWeight.SemiBold else FontWeight.Normal,
                                        color = if (checked) scheme.secondary else scheme.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (m.displayName != m.id) {
                                        Text(
                                            text = m.id,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = scheme.onSurfaceVariant,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                                    val kindTag = when (m.kind) {
                                        "asr" -> "语音识别"
                                        "tts" -> "语音合成"
                                        "image" -> "生图"
                                        "embedding" -> "向量"
                                        else -> ""
                                    }
                                    if (kindTag.isNotEmpty()) {
                                        Surface(shape = RoundedCornerShape(6.dp), color = scheme.surfaceVariant) {
                                            Text(
                                                kindTag,
                                                style = MaterialTheme.typography.labelSmall,
                                                color = scheme.onSurfaceVariant,
                                                modifier = Modifier.padding(horizontal = 5.dp, vertical = 2.dp),
                                            )
                                        }
                                    }
                                    if (m.contextWindow > 0) {
                                        val ctxLabel = if (m.contextWindow >= 1024) "${m.contextWindow / 1024}K" else "${m.contextWindow}"
                                        Surface(shape = RoundedCornerShape(6.dp), color = scheme.surfaceVariant) {
                                            Text(
                                                ctxLabel,
                                                style = MaterialTheme.typography.labelSmall,
                                                color = scheme.onSurfaceVariant,
                                                modifier = Modifier.padding(horizontal = 5.dp, vertical = 2.dp),
                                            )
                                        }
                                    }
                                    if (m.supportsVision) {
                                        Surface(shape = RoundedCornerShape(6.dp), color = scheme.surfaceVariant) {
                                            Text(
                                                "识图",
                                                style = MaterialTheme.typography.labelSmall,
                                                color = scheme.onSurfaceVariant,
                                                modifier = Modifier.padding(horizontal = 5.dp, vertical = 2.dp),
                                            )
                                        }
                                    }
                                    if (m.supportsThinking) {
                                        Surface(shape = RoundedCornerShape(6.dp), color = scheme.secondaryContainer) {
                                            Text(
                                                "思考",
                                                style = MaterialTheme.typography.labelSmall,
                                                color = scheme.secondary,
                                                modifier = Modifier.padding(horizontal = 5.dp, vertical = 2.dp),
                                            )
                                        }
                                    }
                                    if (checked) {
                                        Icon(
                                            painter = painterResource(R.drawable.wm_check),
                                            contentDescription = "已选",
                                            modifier = Modifier.size(16.dp),
                                            tint = scheme.secondary,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Context window & conversation budget quick config
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
                color = scheme.surfaceVariant.copy(alpha = 0.45f),
                border = BorderStroke(1.dp, scheme.outlineVariant),
            ) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("上下文窗口上限", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        val presets = listOf(0 to "自动", 32_768 to "32K", 65_536 to "64K", 131_072 to "128K", 262_144 to "256K")
                        presets.forEach { (tokens, label) ->
                            WeftActionPill(
                                label = label,
                                selected = contextTokensChoice == tokens,
                                onClick = { contextTokensChoice = tokens },
                            )
                        }
                    }
                    Text(
                        "决定手机直连对话时保留的历史上下文长度；更细的保留条数、输出长度和温度可在「设置 → 模型服务」随时调整。",
                        style = MaterialTheme.typography.labelSmall,
                        color = scheme.onSurfaceVariant,
                    )
                }
            }

            // Optional manual fallback only when provider does not expose /models
            TextButton(
                onClick = { showManualModelInput = !showManualModelInput },
                contentPadding = PaddingValues(horizontal = 4.dp, vertical = 0.dp),
            ) {
                Text(
                    if (showManualModelInput) "收起手动填写模型 ID" else "接口不支持自动拉取？手动填写模型 ID",
                    style = MaterialTheme.typography.labelMedium,
                    color = scheme.onSurfaceVariant,
                )
            }
            if (showManualModelInput) {
                OutlinedTextField(
                    value = manualModelId,
                    onValueChange = { manualModelId = it },
                    label = { Text("手动模型 ID（可选兜底）") },
                    placeholder = { Text(selectedPreset.defaultModel.ifBlank { "例如 deepseek-chat" }) },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            if (errorText.isNotBlank()) {
                Text(errorText, style = MaterialTheme.typography.bodySmall, color = scheme.error)
            }

            Button(
                onClick = {
                    if (baseUrl.isBlank()) {
                        errorText = "请填写接口地址"
                        return@Button
                    }
                    if (selectedPreset.id != "custom" && apiKey.isBlank()) {
                        errorText = "请填写 API Key（自定义本地服务可留空）"
                        return@Button
                    }
                    val chosenModels = discoveredModels.filter { it.id in selectedModelIds }
                    val fallbackManual = manualModelId.trim()
                    if (discoveredModels.isNotEmpty() && chosenModels.isEmpty() && fallbackManual.isBlank()) {
                        errorText = "请至少勾选一个模型"
                        return@Button
                    }
                    errorText = ""
                    state.savePhoneService(
                        name = name.ifBlank { selectedPreset.name },
                        baseUrl = baseUrl,
                        apiKey = apiKey,
                        modelId = fallbackManual,
                        interfaceType = selectedPreset.interfaceType,
                        selectedModels = chosenModels,
                        contextTokens = contextTokensChoice,
                        onSuccess = onDismiss,
                        onError = { errorText = it },
                    )
                },
                enabled = !state.modelBusy,
                modifier = Modifier.fillMaxWidth().height(48.dp),
                shape = RoundedCornerShape(12.dp),
            ) {
                if (state.modelBusy) {
                    CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = scheme.onPrimary)
                } else {
                    Text(
                        when {
                            selectedModelIds.isNotEmpty() -> "保存并启用（${selectedModelIds.size} 个模型）"
                            manualModelId.isNotBlank() -> "保存并启用"
                            else -> "自动获取模型并保存"
                        }
                    )
                }
            }
            Spacer(Modifier.height(20.dp))
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConnectComputerBottomSheet(
    state: WeftAppState,
    onDismiss: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var loginWithPassword by remember { mutableStateOf(false) }
    var showLocalAdvanced by remember { mutableStateOf(false) }
    var email by remember { mutableStateOf(state.cloudSession?.email.orEmpty()) }
    var password by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }

    // Local direct fallback fields (hidden by default)
    var isLocalRegister by remember { mutableStateOf(false) }
    var hostUrl by remember { mutableStateOf(state.lastHostOrigin.ifBlank { "http://127.0.0.1:4177" }) }
    var localUser by remember { mutableStateOf("") }
    var localPass by remember { mutableStateOf("") }

    ModalBottomSheet(
        onDismissRequest = {
            state.modelTestResult = null
            onDismiss()
        },
        sheetState = sheetState,
        containerColor = scheme.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("连接你的电脑", style = MaterialTheme.typography.titleMedium)

            val session = state.cloudSession
            if (session != null) {
                // Already signed into M-Weft Cloud -> show one-tap computer picker!
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = scheme.surfaceVariant.copy(alpha = 0.6f),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier.padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(painterResource(R.drawable.wm_user), null, modifier = Modifier.size(20.dp), tint = scheme.onSurfaceVariant)
                        Column(modifier = Modifier.weight(1f)) {
                            Text(session.email.ifBlank { "M-Weft 账号" }, style = MaterialTheme.typography.titleSmall)
                            Text("免扫码 · 已登录云账号", style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
                        }
                        TextButton(onClick = { state.refreshCloudComputers() }, enabled = !state.authBusy) {
                            Text("刷新")
                        }
                    }
                }

                Text("选择要连接的电脑", style = MaterialTheme.typography.labelMedium, color = scheme.onSurfaceVariant)
                if (state.cloudComputers.isEmpty()) {
                    Text(
                        text = "暂未发现绑定电脑。请在 Windows 电脑端 M-Weft 中登录同一个邮箱账号，然后点上方「刷新」。",
                        style = MaterialTheme.typography.bodySmall,
                        color = scheme.onSurfaceVariant,
                    )
                } else {
                    state.cloudComputers.forEach { pc ->
                        val isConnected = state.connection.isComputerConnected && state.connection.hostId == pc.hostId
                        Surface(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(enabled = !state.authBusy) { state.connectCloudComputer(pc) },
                            shape = RoundedCornerShape(12.dp),
                            color = if (isConnected) scheme.primaryContainer else scheme.background,
                            border = BorderStroke(1.dp, if (isConnected) scheme.primary.copy(alpha = 0.45f) else scheme.outlineVariant),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Icon(painterResource(R.drawable.wm_pc), null, modifier = Modifier.size(20.dp), tint = scheme.onSurfaceVariant)
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(pc.name, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                                    Text(
                                        text = if (pc.online) "在线 · 点击直接连接" else "当前离线",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = if (pc.online) scheme.tertiary else scheme.onSurfaceVariant,
                                    )
                                }
                                if (isConnected) {
                                    Icon(painterResource(R.drawable.wm_check), "已连接", modifier = Modifier.size(18.dp), tint = scheme.primary)
                                }
                            }
                        }
                    }
                }

                if (state.authError.isNotBlank()) {
                    Text(state.authError, style = MaterialTheme.typography.bodySmall, color = scheme.error)
                }

                // Nearby LAN Computer quick scan
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("附近局域网电脑", style = MaterialTheme.typography.labelMedium, color = scheme.onSurfaceVariant)
                    TextButton(
                        onClick = { state.scanNearbyComputers() },
                        enabled = !state.nearbyScanning,
                    ) {
                        Text(if (state.nearbyScanning) "扫描中…" else "扫描局域网")
                    }
                }
                val lanOnly = state.nearbyComputers.filter { it.source != "cloud" }
                if (lanOnly.isNotEmpty()) {
                    lanOnly.forEach { pc ->
                        Surface(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(enabled = !state.authBusy) {
                                    if (pc.origin.isNotBlank()) {
                                        hostUrl = pc.origin
                                        showLocalAdvanced = true
                                    }
                                    state.connectNearbyComputer(pc)
                                },
                            shape = RoundedCornerShape(12.dp),
                            color = scheme.background,
                            border = BorderStroke(1.dp, scheme.outlineVariant),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Icon(painterResource(R.drawable.wm_pc), null, modifier = Modifier.size(18.dp), tint = scheme.primary)
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(pc.name, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                                    Text(
                                        text = pc.latencyMs?.let { "局域网 · ${it}ms · ${pc.origin}" } ?: "局域网 · ${pc.origin}",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = scheme.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                    }
                }

                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    if (state.connection.isComputerConnected) {
                        TextButton(onClick = {
                            state.disconnectComputer()
                            onDismiss()
                        }) { Text("切回本机使用") }
                    }
                    TextButton(onClick = { state.signOutCloudAccount() }) {
                        Text("退出云账号", color = scheme.error)
                    }
                }
            } else {
                // Not signed in -> simple Email + 6-digit code (default) or Password login
                Text(
                    text = "登录与电脑端相同的 M-Weft 邮箱账号，即可自动发现并连接电脑，无需扫码或填写地址。",
                    style = MaterialTheme.typography.bodySmall,
                    color = scheme.onSurfaceVariant,
                )

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    WeftActionPill("邮箱验证码登录", iconRes = R.drawable.wm_mail, selected = !loginWithPassword) {
                        loginWithPassword = false
                        state.resetCloudLoginStep()
                    }
                    WeftActionPill("密码登录", iconRes = R.drawable.wm_key, selected = loginWithPassword) {
                        loginWithPassword = true
                        state.resetCloudLoginStep()
                    }
                }

                OutlinedTextField(
                    value = email,
                    onValueChange = { email = it },
                    label = { Text("M-Weft 账号邮箱") },
                    placeholder = { Text("name@example.com") },
                    singleLine = true,
                    enabled = !state.cloudCodeSent,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )

                if (loginWithPassword && !state.cloudCodeSent) {
                    OutlinedTextField(
                        value = password,
                        onValueChange = { password = it },
                        label = { Text("密码") },
                        visualTransformation = PasswordVisualTransformation(),
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }

                if (state.cloudCodeSent) {
                    OutlinedTextField(
                        value = code,
                        onValueChange = { code = it.filter(Char::isDigit).take(6) },
                        label = { Text(if (state.cloudNeedsDeviceConfirm) "新设备 6 位邮箱确认码" else "6 位邮箱验证码") },
                        placeholder = { Text("输入收到的 6 位数字") },
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }

                if (state.authError.isNotBlank()) {
                    Text(state.authError, style = MaterialTheme.typography.bodySmall, color = scheme.error)
                }

                if (!state.cloudCodeSent) {
                    Button(
                        onClick = {
                            if (loginWithPassword) {
                                state.loginCloudPassword(email, password)
                            } else {
                                state.requestCloudEmailCode(email)
                            }
                        },
                        enabled = !state.authBusy && email.contains('@') && (!loginWithPassword || password.isNotEmpty()),
                        modifier = Modifier.fillMaxWidth().height(48.dp),
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        if (state.authBusy) {
                            CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = scheme.onPrimary)
                        } else {
                            Text(if (loginWithPassword) "登录并连接电脑" else "发送 6 位验证码")
                        }
                    }
                } else {
                    Button(
                        onClick = { state.verifyCloudEmailCode(code) },
                        enabled = !state.authBusy && code.length == 6,
                        modifier = Modifier.fillMaxWidth().height(48.dp),
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        if (state.authBusy) {
                            CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = scheme.onPrimary)
                        } else {
                            Text("验证并自动连接电脑")
                        }
                    }
                    TextButton(onClick = {
                        code = ""
                        state.resetCloudLoginStep()
                    }) {
                        Text("修改邮箱或重新发送")
                    }
                }
            }

            HorizontalDivider(color = scheme.outlineVariant)

            // Quiet collapsible advanced local-URL section (only for local/offline developers)
            TextButton(onClick = { showLocalAdvanced = !showLocalAdvanced }) {
                Text(if (showLocalAdvanced) "收起：高级（局域网 / 本机直连）" else "高级：局域网 / 本机地址直连")
            }

            if (showLocalAdvanced) {
                OutlinedTextField(
                    value = hostUrl,
                    onValueChange = { hostUrl = it },
                    label = { Text("电脑服务地址") },
                    placeholder = { Text("https://... 或 http://127.0.0.1:4177") },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = localUser,
                    onValueChange = { localUser = it },
                    label = { Text("本机用户名") },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = localPass,
                    onValueChange = { localPass = it },
                    label = { Text("本机密码") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(
                        onClick = {
                            if (isLocalRegister) state.connectComputerRegister(hostUrl, localUser, localPass, "")
                            else state.connectComputerLogin(hostUrl, localUser, localPass)
                        },
                        enabled = !state.authBusy && hostUrl.isNotBlank() && localUser.isNotBlank() && localPass.isNotBlank(),
                        shape = RoundedCornerShape(10.dp),
                    ) {
                        Text(if (isLocalRegister) "创建并直连" else "直连登录")
                    }
                    TextButton(onClick = { isLocalRegister = !isLocalRegister }) {
                        Text(if (isLocalRegister) "改用已有账号" else "注册本机账号")
                    }
                }
            }

            Spacer(Modifier.height(20.dp))
        }
    }
}
