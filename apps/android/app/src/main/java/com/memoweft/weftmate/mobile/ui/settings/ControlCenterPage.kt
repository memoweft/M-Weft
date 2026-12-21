package com.memoweft.weftmate.mobile.ui.settings

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.memoweft.weftmate.mobile.WeftAccessibilityService
import com.memoweft.weftmate.mobile.core.AppTab
import com.memoweft.weftmate.mobile.core.ChatTarget
import com.memoweft.weftmate.mobile.core.PermissionsCenter
import com.memoweft.weftmate.mobile.core.PhoneBridgeWorker
import com.memoweft.weftmate.mobile.core.PhoneControlEngine
import com.memoweft.weftmate.mobile.core.WeftAppState
import com.memoweft.weftmate.mobile.ui.components.WeftSectionCard

@Composable
internal fun ControlCenterSubPage(state: WeftAppState) {
    val context = LocalContext.current
    val scheme = MaterialTheme.colorScheme
    val perm = state.permissionStatus
    val a11yLive = WeftAccessibilityService.isConnected || perm.accessibilityEnabled
    val bestTier = PhoneControlEngine.detectBestTier(perm.rootAvailable)

    // Live running control banner with instant Takeover + Kill Switch
    if (PhoneControlEngine.isSessionActive) {
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(16.dp),
            color = scheme.errorContainer.copy(alpha = 0.75f),
            border = BorderStroke(1.dp, scheme.error.copy(alpha = 0.4f)),
        ) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = "控机任务进行中 · ${PhoneControlEngine.phase.label}",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = scheme.onErrorContainer,
                )
                Text(
                    text = "步骤 ${PhoneControlEngine.stepIndex} · ${PhoneControlEngine.statusText}",
                    style = MaterialTheme.typography.bodySmall,
                    color = scheme.onErrorContainer,
                )
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedButton(
                        onClick = { PhoneControlEngine.togglePauseTakeover() },
                        modifier = Modifier.weight(1f).height(40.dp),
                        shape = RoundedCornerShape(10.dp),
                    ) {
                        Text(if (PhoneControlEngine.isPaused) "继续执行" else "暂停接管", maxLines = 1, softWrap = false)
                    }
                    Button(
                        onClick = { PhoneControlEngine.triggerKillSwitch(context) },
                        modifier = Modifier.weight(1f).height(40.dp),
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = scheme.error, contentColor = scheme.onError),
                    ) {
                        Text("一键急停", maxLines = 1, softWrap = false)
                    }
                }
            }
        }
    }

    // 0) Cross-Device Computer <-> Phone Bridge Card
    WeftSectionCard(title = "电脑 ⇄ 手机跨端桥接（无需 ADB / 数据线）") {
        val bridgeLive = PhoneBridgeWorker.connectedToHost
        val hostLabel = PhoneBridgeWorker.connectedHostName.ifBlank { state.connection.hostName }
        ControlTierRow(
            title = if (bridgeLive) "已接入电脑主脑 · $hostLabel" else "等待连接电脑主脑",
            subtitle = if (bridgeLive) {
                "Wi-Fi 与 5G 均可用：直接在 Windows 电脑说「打开手机上的网易云音乐」「查手机验证码」即可跨端执行。"
            } else {
                "连接 Windows 电脑并开启下方开关后，电脑端 AI 即可直接调起本机应用、控屏和读取通知/定位。"
            },
            active = bridgeLive,
            badgeText = if (bridgeLive) "桥接在线" else if (state.remotePhoneBridgeEnabled) "待连电脑" else "已关闭",
        )
        if (PhoneBridgeWorker.lastCommandSummary.isNotBlank()) {
            Text(
                text = "最近电脑指令：${PhoneBridgeWorker.lastCommandSummary}",
                style = MaterialTheme.typography.labelSmall,
                color = scheme.onSurfaceVariant,
            )
        }
        HorizontalDivider(color = scheme.outlineVariant)
        SettingsSwitchRow(
            title = "允许已连电脑操控此手机",
            subtitle = "开启后电脑端指令会在本机执行，并全程受顶部悬浮胶囊、急停键与敏感操作二次确认保护",
            checked = state.remotePhoneBridgeEnabled,
            onCheckedChange = { state.updateRemotePhoneBridgeEnabled(it) },
        )
    }

    // 1) 3-Tier Engine Status
    WeftSectionCard(title = "三层自适应控机引擎（当前：${bestTier.label}）") {
        ControlTierRow(
            title = "Root Shell 权限（最高级）",
            subtitle = if (perm.rootAvailable) "${perm.rootDetail} · 支持静默截屏、系统命令与无障碍自动拉起" else "未检测到 Root（非 Root 机将自动走无障碍层）",
            active = perm.rootAvailable,
            badgeText = if (perm.rootAvailable) "已就绪" else "未启用",
        )
        HorizontalDivider(color = scheme.outlineVariant)
        ControlTierRow(
            title = "M-Weft 无障碍控机服务",
            subtitle = if (a11yLive) "已连接 · 可读取界面元素树、精准点击、滑动与中文输入" else "未开启 · 建议开启以支持精准控件识别与中文输入",
            active = a11yLive,
            badgeText = if (a11yLive) "已连接" else "未开启",
        )
        HorizontalDivider(color = scheme.outlineVariant)
        ControlTierRow(
            title = "顶部悬浮状态胶囊（悬浮窗权限）",
            subtitle = if (perm.overlayGranted) "已授权 · 控机时自动在顶部显示步骤、人工接管与急停按钮" else "未授权 · 开启后控机时可在任意 App 顶部一键急停",
            active = perm.overlayGranted,
            badgeText = if (perm.overlayGranted) "已授权" else "待开启",
        )
        HorizontalDivider(color = scheme.outlineVariant)
        ControlTierRow(
            title = "Shizuku 增强通道",
            subtitle = if (perm.shizukuInstalled) "已检测到 Shizuku 应用，可作为无 Root 时的增强备选" else "未安装（已有 Root 或无障碍时无需安装）",
            active = perm.shizukuInstalled,
            badgeText = if (perm.shizukuInstalled) "已安装" else "可选",
        )

        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (perm.rootAvailable) {
                Button(
                    onClick = { state.enableAccessibilityWithRoot() },
                    enabled = !state.controlActionBusy,
                    modifier = Modifier.weight(1f).height(42.dp),
                    shape = RoundedCornerShape(10.dp),
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                ) {
                    if (state.controlActionBusy) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = scheme.onPrimary)
                    } else {
                        Text("Root 拉起无障碍", maxLines = 1, softWrap = false)
                    }
                }
            } else {
                Button(
                    onClick = { PermissionsCenter.openAccessibilitySettings(context) },
                    modifier = Modifier.weight(1f).height(42.dp),
                    shape = RoundedCornerShape(10.dp),
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                ) {
                    Text("开启无障碍服务", maxLines = 1, softWrap = false)
                }
            }
            OutlinedButton(
                onClick = {
                    if (!perm.overlayGranted) {
                        PermissionsCenter.openOverlaySettings(context)
                    } else {
                        PermissionsCenter.openAccessibilitySettings(context)
                    }
                },
                modifier = Modifier.weight(1f).height(42.dp),
                shape = RoundedCornerShape(10.dp),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
            ) {
                Text(if (!perm.overlayGranted) "开启悬浮窗权限" else "系统无障碍设置", maxLines = 1, softWrap = false)
            }
        }
    }

    // 2) Safety Net & ColorOS Keep-Alive
    WeftSectionCard(title = "悬浮窗交互与安全网") {
        SettingsSwitchRow(
            title = "启用手机自动化控机",
            subtitle = "允许 AI 按你的指令读取屏幕、看图识别并执行点击、滑动与输入",
            checked = state.phoneControlEnabled,
            onCheckedChange = { state.updatePhoneControlEnabled(it) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        SettingsSwitchRow(
            title = "常驻半透明悬浮开关（边说边干）",
            subtitle = "空闲时收起为半透明小圆球贴边常驻，点一下直接语音追问；控机点击自动穿透悬浮窗不误触，文字实时同步不播报语音",
            checked = state.persistentFloatingOrbEnabled,
            onCheckedChange = { state.updatePersistentFloatingOrbEnabled(it) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        SettingsSwitchRow(
            title = "代聊指令自动放行发送（微信 / Soul）",
            subtitle = "当你明确说「帮我自动回复」「去 Soul 匹配聊天」时直接放行发消息；支付、转账、删除等高危操作依然强制弹窗确认",
            checked = state.autoCommsDelegateEnabled,
            onCheckedChange = { state.updateAutoCommsDelegateEnabled(it) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        SettingsSwitchRow(
            title = "敏感操作胶囊二次确认（强烈推荐）",
            subtitle = "涉及支付、转账、发红包、删除/卸载与系统安全修改时强制弹出胶囊确认",
            checked = state.sensitiveActionConfirm,
            onCheckedChange = { state.updateSensitiveActionConfirm(it) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        SettingsSwitchRow(
            title = "无障碍防掉线（Root 自动保活）",
            subtitle = "ColorOS 等系统后台清理无障碍后，执行控机前自动通过 Root 重新拉起",
            checked = state.rootAccessibilityKeepAlive,
            onCheckedChange = { state.updateRootAccessibilityKeepAlive(it) },
        )
    }

    // 3) Live Capsule Demo & Quick Try
    WeftSectionCard(title = "实时体验与安全测试") {
        Text(
            text = "点击下方可立即在顶部拉起动态状态胶囊，亲自测试拖动、暂停接管、一键急停与支付二次确认拦截卡片。",
            style = MaterialTheme.typography.bodySmall,
            color = scheme.onSurfaceVariant,
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Button(
                onClick = { state.runCapsuleSafetyDemo() },
                modifier = Modifier.weight(1f).height(42.dp),
                shape = RoundedCornerShape(10.dp),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
            ) {
                Text("体验顶部状态胶囊", maxLines = 1, softWrap = false)
            }
            OutlinedButton(
                onClick = {
                    state.closeSettingsPage()
                    state.currentTab = AppTab.Chat
                    state.switchChatTarget(ChatTarget.Phone)
                    state.draft = "帮我查看当前屏幕上的应用和界面内容"
                },
                modifier = Modifier.weight(1f).height(42.dp),
                shape = RoundedCornerShape(10.dp),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
            ) {
                Text("去对话试跑控机", maxLines = 1, softWrap = false)
            }
        }
    }
}

@Composable
private fun ControlTierRow(
    title: String,
    subtitle: String,
    active: Boolean,
    badgeText: String,
) {
    val scheme = MaterialTheme.colorScheme
    Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = if (active) scheme.tertiary.copy(alpha = 0.14f) else scheme.surfaceVariant,
            ) {
                Text(
                    text = badgeText,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (active) scheme.tertiary else scheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                )
            }
        }
        Text(subtitle, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
    }
}
