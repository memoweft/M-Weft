package com.memoweft.weftmate.mobile.ui.settings

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.memoweft.weftmate.mobile.BuildConfig
import com.memoweft.weftmate.mobile.R
import com.memoweft.weftmate.mobile.core.WeftAppState
import com.memoweft.weftmate.mobile.ui.components.WeftStatusDot
import com.memoweft.weftmate.mobile.ui.tabs.TabHeaderBar

@Composable
fun SettingsScreen(
    state: WeftAppState,
    onShareDiagnostics: () -> Unit,
    onBack: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    // Keep Settings home scroll position intact when returning from any sub-page
    val homeScrollState = rememberScrollState()

    if (state.settingsPage.isNotBlank()) {
        SettingsSubPageRouter(
            state = state,
            onShareDiagnostics = onShareDiagnostics,
            modifier = modifier,
        )
        return
    }

    val scheme = MaterialTheme.colorScheme
    val connected = state.connection.isComputerConnected

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(scheme.background),
    ) {
        TabHeaderBar(title = "设置", onBack = onBack)

        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(homeScrollState)
                .padding(horizontal = 16.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            // Top Account & Connected Computer Hero Card
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                color = scheme.surface,
                border = BorderStroke(1.dp, scheme.outlineVariant),
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Icon(
                            painter = painterResource(if (connected) R.drawable.wm_pc else R.drawable.wm_phone),
                            contentDescription = null,
                            modifier = Modifier.size(24.dp),
                            tint = scheme.onSurface,
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(state.connection.hostName, style = MaterialTheme.typography.titleMedium)
                                WeftStatusDot(online = state.connection.isOnline)
                            }
                            Text(
                                text = when {
                                    connected -> {
                                        val accountLabel = state.cloudSession?.email?.takeIf { it.isNotBlank() }
                                            ?: state.connection.username.takeIf { it.isNotBlank() && it != "local-owner" }
                                            ?: "云端直连"
                                        "$accountLabel · 已连接电脑"
                                    }
                                    state.cloudSession != null -> "已登录 ${state.cloudSession!!.email}，点击选择在线电脑"
                                    else -> "登录 WeftMate 账号，免扫码自动连接电脑"
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = scheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Button(
                            onClick = { state.showConnectSheet = true },
                            shape = RoundedCornerShape(10.dp),
                        ) {
                            Text(
                                when {
                                    connected -> "切换电脑"
                                    state.cloudSession != null -> "选择电脑"
                                    else -> "登录并连接电脑"
                                },
                            )
                        }
                        if (connected) {
                            OutlinedButton(
                                onClick = { state.disconnectComputer() },
                                shape = RoundedCornerShape(10.dp),
                            ) {
                                Text("断开连接")
                            }
                        }
                    }
                }
            }

            // Group 1: Models, Account & Workspace
            SettingsGroupContainer(title = "账户与模型") {
                SettingsNavRow(
                    iconRes = R.drawable.wm_model,
                    title = "模型服务",
                    subtitle = state.selectedModel?.displayName?.let { "当前：$it" }
                        ?: if (state.phoneServices.isNotEmpty()) "${state.phoneServices.size} 个手机服务" else "配置电脑与手机模型",
                    onClick = { state.openSettingsPage("models") },
                )
                HorizontalDivider(color = scheme.outlineVariant, modifier = Modifier.padding(start = 52.dp))
                SettingsNavRow(
                    iconRes = R.drawable.wm_mic,
                    title = "语音与 API 模型",
                    subtitle = when {
                        state.isVoiceSttApiConfigured && state.isVoiceTtsApiConfigured ->
                            "识别 ${state.voiceSttApiModel} · 合成 ${state.voiceTtsApiModel.ifBlank { state.voiceTtsApiVoice }}"
                        state.isVoiceSttApiConfigured -> "API 识别：${state.voiceSttApiModel}"
                        state.isVoiceTtsApiConfigured -> "API 合成：${state.voiceTtsApiModel.ifBlank { state.voiceTtsApiVoice }}"
                        else -> "当前音色：${state.voiceSpeakerLabel}"
                    },
                    onClick = { state.openSettingsPage("voice") },
                )
                if (connected) {
                    HorizontalDivider(color = scheme.outlineVariant, modifier = Modifier.padding(start = 52.dp))
                    SettingsNavRow(
                        iconRes = R.drawable.wm_user,
                        title = "账户与已登录设备",
                        subtitle = state.cloudSession?.email?.ifBlank { state.connection.username } ?: state.connection.username,
                        onClick = { state.openSettingsPage("account") },
                    )
                    HorizontalDivider(color = scheme.outlineVariant, modifier = Modifier.padding(start = 52.dp))
                    SettingsNavRow(
                        iconRes = R.drawable.wm_folder,
                        title = "工作区与项目",
                        subtitle = if (state.projects.isNotEmpty()) "${state.projects.size} 个电脑项目" else "查看已授权的工作目录",
                        onClick = { state.openSettingsPage("projects") },
                    )
                }
            }

            // Group 2: Assistant, Memory, Permissions & Notifications (synced with computer)
            if (connected) {
                SettingsGroupContainer(title = "助理、记忆与权限") {
                    SettingsNavRow(
                        iconRes = R.drawable.wm_edit,
                        title = "个性化与助手",
                        subtitle = "称呼、回复语气、联网搜索、深入思考",
                        onClick = { state.openSettingsPage("personalization") },
                    )
                    HorizontalDivider(color = scheme.outlineVariant, modifier = Modifier.padding(start = 52.dp))
                    SettingsNavRow(
                        iconRes = R.drawable.wm_shield,
                        title = "权限与审批规则",
                        subtitle = "默认审批模式、工具与命令放行规则",
                        onClick = { state.openSettingsPage("approvals") },
                    )
                    HorizontalDivider(color = scheme.outlineVariant, modifier = Modifier.padding(start = 52.dp))
                    SettingsNavRow(
                        iconRes = R.drawable.wm_memory,
                        title = "记忆管理",
                        subtitle = "查看与搜索电脑记住的长期事实与偏好",
                        onClick = { state.openSettingsPage("memory") },
                    )
                    HorizontalDivider(color = scheme.outlineVariant, modifier = Modifier.padding(start = 52.dp))
                    SettingsNavRow(
                        iconRes = R.drawable.wm_bell,
                        title = "通知与勿扰",
                        subtitle = "审批提醒、声音、勿扰时段与测试通知",
                        onClick = { state.openSettingsPage("notifications") },
                    )
                }

                SettingsGroupContainer(title = "记录与数据") {
                    SettingsNavRow(
                        iconRes = R.drawable.wm_chart,
                        title = "用量统计",
                        subtitle = "查看本月费用、token 与各模型消耗",
                        onClick = { state.openSettingsPage("usage") },
                    )
                    HorizontalDivider(color = scheme.outlineVariant, modifier = Modifier.padding(start = 52.dp))
                    SettingsNavRow(
                        iconRes = R.drawable.wm_archive,
                        title = "已归档对话",
                        subtitle = "恢复或清理已归档的历史对话",
                        onClick = { state.openSettingsPage("archived") },
                    )
                }
            }

            // Group 3: Local Appearance & System
            SettingsGroupContainer(title = "通用") {
                SettingsNavRow(
                    iconRes = R.drawable.wm_mic,
                    title = "本地离线语音模型",
                    subtitle = when {
                        state.voiceDownloadBusy -> state.voiceDownloadLabel.ifBlank { "正在下载…" }
                        state.voicePackInstalled -> "已就绪（${state.voicePackSizeText.ifBlank { "离线可用" }}）· SenseVoice + Kokoro"
                        else -> "未下载 · 点此在应用内下载（约 292 MB）"
                    },
                    onClick = { state.showVoiceDownloadDialog = true },
                )
                HorizontalDivider(color = scheme.outlineVariant, modifier = Modifier.padding(start = 52.dp))
                SettingsNavRow(
                    iconRes = R.drawable.wm_sync,
                    title = "检查应用更新",
                    subtitle = when {
                        state.updateDownloadBusy -> state.updateDownloadLabel.ifBlank { "正在下载更新…" }
                        state.updateCheckBusy -> "正在检查更新…"
                        state.availableUpdate != null -> "发现新版本 v${state.availableUpdate!!.versionName} (#${state.availableUpdate!!.versionCode}) · 点此一键更新"
                        else -> "当前 v${BuildConfig.VERSION_NAME} (#${BuildConfig.VERSION_CODE}) · 点此检查"
                    },
                    onClick = {
                        if (state.availableUpdate != null) {
                            state.showUpdateDialog = true
                        } else {
                            state.checkAppUpdate(silent = false)
                        }
                    },
                )
                HorizontalDivider(color = scheme.outlineVariant, modifier = Modifier.padding(start = 52.dp))
                SettingsNavRow(
                    iconRes = R.drawable.wm_palette,
                    title = "外观与阅读",
                    subtitle = "${state.appearanceMode.label} · ${state.fontSize.toInt()} sp",
                    onClick = { state.openSettingsPage("appearance") },
                )
                HorizontalDivider(color = scheme.outlineVariant, modifier = Modifier.padding(start = 52.dp))
                SettingsNavRow(
                    iconRes = R.drawable.wm_info,
                    title = "系统状态与诊断",
                    subtitle = "v${BuildConfig.VERSION_NAME} · 纯原生架构",
                    onClick = { state.openSettingsPage("system") },
                )
            }

            Spacer(Modifier.height(14.dp))
        }
    }
}

@Composable
internal fun SettingsGroupContainer(
    title: String,
    content: @Composable () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    Column(modifier = Modifier.fillMaxWidth()) {
        if (title.isNotBlank()) {
            Text(
                text = title,
                style = MaterialTheme.typography.labelMedium,
                color = scheme.onSurfaceVariant,
                modifier = Modifier.padding(start = 6.dp, bottom = 8.dp),
            )
        }
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(16.dp),
            color = scheme.surface,
            border = BorderStroke(1.dp, scheme.outlineVariant),
        ) {
            Column(modifier = Modifier.fillMaxWidth()) {
                content()
            }
        }
    }
}

@Composable
private fun SettingsNavRow(
    iconRes: Int,
    title: String,
    subtitle: String,
    onClick: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Icon(
            painter = painterResource(iconRes),
            contentDescription = null,
            modifier = Modifier.size(20.dp),
            tint = scheme.onSurfaceVariant,
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
            if (subtitle.isNotBlank()) {
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.bodySmall,
                    color = scheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Icon(
            painter = painterResource(R.drawable.wm_right),
            contentDescription = null,
            modifier = Modifier.size(16.dp),
            tint = scheme.onSurfaceVariant.copy(alpha = 0.7f),
        )
    }
}
