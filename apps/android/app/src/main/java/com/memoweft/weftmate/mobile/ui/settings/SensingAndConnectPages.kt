package com.memoweft.weftmate.mobile.ui.settings

import android.Manifest
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.memoweft.weftmate.mobile.R
import com.memoweft.weftmate.mobile.WeftNotificationListenerService
import com.memoweft.weftmate.mobile.core.HealthEngine
import com.memoweft.weftmate.mobile.core.LocationEngine
import com.memoweft.weftmate.mobile.core.NotificationVault
import com.memoweft.weftmate.mobile.core.PermissionsCenter
import com.memoweft.weftmate.mobile.core.WeftAppState
import com.memoweft.weftmate.mobile.ui.components.WeftActionPill
import com.memoweft.weftmate.mobile.ui.components.WeftSectionCard
import com.memoweft.weftmate.mobile.ui.components.WeftStatusDot
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
internal fun SensingCenterSubPage(state: WeftAppState) {
    val context = LocalContext.current
    val scheme = MaterialTheme.colorScheme
    val listenerReady = state.permissionStatus.notificationListenerEnabled || WeftNotificationListenerService.isConnected
    var notifyFilter by remember { mutableStateOf("all") }

    // 1) Notification Listener & OTP Assistant
    WeftSectionCard(title = "通知监听与验证码助手") {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("系统通知监听服务", style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                    StatusPillBadge(
                        text = if (listenerReady) "已连接" else "待开启",
                        active = listenerReady,
                    )
                }
                Text(
                    text = if (listenerReady) {
                        "已在本地运行，可自动识别验证码、快递与聊天提醒"
                    } else {
                        "在系统「通知使用权」中勾选 M-Weft 通知监听后生效"
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = scheme.onSurfaceVariant,
                )
            }
            OutlinedButton(
                onClick = { PermissionsCenter.openNotificationListenerSettings(context) },
                shape = RoundedCornerShape(10.dp),
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
            ) {
                Text(if (listenerReady) "系统设置" else "去开启", maxLines = 1, softWrap = false)
            }
        }

        HorizontalDivider(color = scheme.outlineVariant)
        SettingsSwitchRow(
            title = "启用本地通知记录",
            subtitle = "仅保存在本机内存与私有文件（最多 100 条），不自动上传云端",
            checked = state.notificationCaptureEnabled,
            onCheckedChange = { state.updateNotificationCapture(it) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        SettingsSwitchRow(
            title = "自动复制验证码到剪贴板",
            subtitle = "收到短信或 App 验证码时自动提取并写入剪贴板",
            checked = state.autoCopyOtpEnabled,
            onCheckedChange = { state.updateAutoCopyOtp(it) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        SettingsSwitchRow(
            title = "允许手机 AI 查询通知与验证码",
            subtitle = "提问「最新验证码是什么 / 快递到哪了」时可按需检索",
            checked = state.allowAiNotifications,
            onCheckedChange = { state.updateAllowAiNotifications(it) },
        )

        val allItems = NotificationVault.items.toList()
        val latestOtp = allItems.firstOrNull { it.extractedOtp.isNotEmpty() }
        if (latestOtp != null) {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                color = scheme.secondaryContainer,
                border = BorderStroke(1.dp, scheme.secondary.copy(alpha = 0.25f)),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = "最近验证码 · ${latestOtp.extractedOtp}",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = scheme.onSecondaryContainer,
                        )
                        Text(
                            text = "${latestOtp.appName} · ${latestOtp.timeText}",
                            style = MaterialTheme.typography.bodySmall,
                            color = scheme.onSecondaryContainer.copy(alpha = 0.8f),
                        )
                    }
                    Button(
                        onClick = { state.copyToClipboard("M-Weft 验证码", latestOtp.extractedOtp) },
                        shape = RoundedCornerShape(10.dp),
                    ) {
                        Text("复制")
                    }
                }
            }
        }

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            listOf("all" to "全部", "otp" to "验证码", "delivery" to "快递", "chat" to "消息").forEach { (key, label) ->
                WeftActionPill(
                    label = label,
                    selected = notifyFilter == key,
                    onClick = { notifyFilter = key },
                )
            }
            if (allItems.isNotEmpty()) {
                TextButton(onClick = { state.clearCapturedNotifications() }) {
                    Text("清空", color = scheme.error)
                }
            }
        }

        val filtered = allItems.filter { notifyFilter == "all" || it.category == notifyFilter }.take(12)
        if (filtered.isEmpty()) {
            Text(
                text = if (listenerReady) "暂无匹配的通知记录，收到新通知后会自动显示在这里。" else "开启通知使用权后，新收到的验证码、快递和提醒会出现在这里。",
                style = MaterialTheme.typography.bodySmall,
                color = scheme.onSurfaceVariant,
            )
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                filtered.forEach { item ->
                    Surface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable {
                                val toCopy = item.extractedOtp.ifBlank { "${item.title} ${item.text}".trim() }
                                state.copyToClipboard(item.appName, toCopy)
                            },
                        shape = RoundedCornerShape(12.dp),
                        color = scheme.surfaceVariant.copy(alpha = 0.5f),
                        border = BorderStroke(1.dp, scheme.outlineVariant),
                    ) {
                        Column(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    text = item.appName,
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = scheme.primary,
                                )
                                Text(
                                    text = item.timeText,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = scheme.onSurfaceVariant,
                                )
                            }
                            if (item.title.isNotBlank()) {
                                Text(
                                    text = item.title,
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            if (item.text.isNotBlank()) {
                                Text(
                                    text = item.text,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = scheme.onSurfaceVariant,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    // 2) Health Connect + Windows Host Sync
    val healthSupported = HealthEngine.isFrameworkSupported()
    val healthGranted = HealthEngine.hasAnyHealthPermission(context)
    WeftSectionCard(title = "健康数据（Health Connect）") {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("系统健康连接", style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                    StatusPillBadge(
                        text = when {
                            !healthSupported -> "需 Android 14+"
                            healthGranted -> "已授权"
                            else -> "未授权"
                        },
                        active = healthGranted,
                    )
                }
                Text(
                    text = "读取步数、睡眠、心率、血氧与运动，并同步到 Windows 电脑端健康面板。",
                    style = MaterialTheme.typography.bodySmall,
                    color = scheme.onSurfaceVariant,
                )
            }
        }

        HorizontalDivider(color = scheme.outlineVariant)
        SettingsSwitchRow(
            title = "允许手机 AI 读取健康摘要",
            subtitle = "提问「我今天走了多少步 / 昨晚睡得怎么样」时按需读取",
            checked = state.allowAiHealth,
            onCheckedChange = { state.updateAllowAiHealth(it) },
        )

        val today = state.healthDays.firstOrNull()
        if (today != null) {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                color = scheme.surfaceVariant.copy(alpha = 0.55f),
                border = BorderStroke(1.dp, scheme.outlineVariant),
            ) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("今日健康概览（${today.day}）", style = MaterialTheme.typography.labelMedium, color = scheme.onSurfaceVariant)
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        HealthMetricPill("步数", today.steps?.toString() ?: "--", Modifier.weight(1f))
                        HealthMetricPill(
                            "睡眠",
                            today.sleepMinutes?.let { String.format(Locale.US, "%.1fh", it / 60.0) } ?: "--",
                            Modifier.weight(1f),
                        )
                        HealthMetricPill(
                            "静息心率",
                            today.restingHeartRateBpm?.let { "${it.toInt()}" } ?: "--",
                            Modifier.weight(1f),
                        )
                        HealthMetricPill(
                            "血氧",
                            today.spo2Pct?.let { String.format(Locale.US, "%.0f%%", it) } ?: "--",
                            Modifier.weight(1f),
                        )
                    }
                    if (state.lastHealthSyncAtMs > 0L) {
                        val fmt = SimpleDateFormat("MM-dd HH:mm", Locale.US).format(Date(state.lastHealthSyncAtMs))
                        Text("最近同步到电脑：$fmt", style = MaterialTheme.typography.labelSmall, color = scheme.onSurfaceVariant)
                    }
                }
            }
        }

        if (state.healthError.isNotBlank()) {
            Text(state.healthError, style = MaterialTheme.typography.bodySmall, color = scheme.error)
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (!healthGranted && healthSupported) {
                Button(
                    onClick = { state.onRequestRuntimePermissions?.invoke(HealthEngine.HEALTH_PERMISSIONS) },
                    modifier = Modifier.weight(1f).height(42.dp),
                    shape = RoundedCornerShape(10.dp),
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                ) {
                    Text("授权健康读取", maxLines = 1, softWrap = false)
                }
            } else {
                Button(
                    onClick = { state.refreshHealth(syncToHost = true) },
                    enabled = !state.healthBusy,
                    modifier = Modifier.weight(1f).height(42.dp),
                    shape = RoundedCornerShape(10.dp),
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                ) {
                    if (state.healthBusy) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = scheme.onPrimary)
                    } else {
                        Text(
                            if (state.connection.isComputerConnected) "刷新并同步电脑" else "刷新健康数据",
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
            }
            OutlinedButton(
                onClick = { HealthEngine.openHealthConnectSettings(context) },
                modifier = Modifier.weight(1f).height(42.dp),
                shape = RoundedCornerShape(10.dp),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
            ) {
                Text("健康权限设置", maxLines = 1, softWrap = false)
            }
        }
    }

    // 3) On-Demand Location
    val hasLocPerm = LocationEngine.hasPermission(context)
    WeftSectionCard(title = "按需定位（不后台常驻）") {
        SettingsSwitchRow(
            title = "允许手机 AI 按需获取位置",
            subtitle = "仅在询问天气、周边或主动点击测试时定位一次",
            checked = state.allowAiLocation,
            onCheckedChange = { state.updateAllowAiLocation(it) },
        )
        state.currentLocation?.let { loc ->
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                color = scheme.surfaceVariant.copy(alpha = 0.55f),
                border = BorderStroke(1.dp, scheme.outlineVariant),
            ) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(loc.shortSummary(), style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                    Text(
                        text = String.format(
                            Locale.US,
                            "%.5f, %.5f · 精度 ±%dm · %s",
                            loc.latitude,
                            loc.longitude,
                            loc.accuracyMeters.toInt(),
                            loc.provider,
                        ),
                        style = MaterialTheme.typography.labelSmall,
                        color = scheme.onSurfaceVariant,
                    )
                }
            }
        }
        if (state.locationError.isNotBlank()) {
            Text(state.locationError, style = MaterialTheme.typography.bodySmall, color = scheme.error)
        }
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Button(
                onClick = {
                    if (!hasLocPerm) {
                        state.onRequestRuntimePermissions?.invoke(
                            arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
                        )
                    } else {
                        state.refreshLocation()
                    }
                },
                enabled = !state.locationBusy,
                modifier = Modifier.fillMaxWidth().height(42.dp),
                shape = RoundedCornerShape(10.dp),
            ) {
                if (state.locationBusy) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = scheme.onPrimary)
                } else {
                    Text(if (hasLocPerm) "获取当前位置" else "授权位置权限", maxLines = 1, softWrap = false)
                }
            }
        }
    }

    // 4) Nearby Computers (LAN Discovery) & Network Resilience
    WeftSectionCard(title = "附近电脑发现与网络守护") {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                WeftStatusDot(online = state.networkConnected)
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text("当前网络：${state.networkLabel}", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                    Text(
                        text = "切 Wi-Fi / 5G 或进出电梯恢复后自动重连电脑对话流",
                        style = MaterialTheme.typography.bodySmall,
                        color = scheme.onSurfaceVariant,
                    )
                }
            }
            OutlinedButton(
                onClick = { state.scanNearbyComputers() },
                enabled = !state.nearbyScanning,
                shape = RoundedCornerShape(10.dp),
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
            ) {
                if (state.nearbyScanning) {
                    CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
                } else {
                    Text("扫描局域网", maxLines = 1, softWrap = false)
                }
            }
        }

        if (state.nearbyComputers.isEmpty()) {
            Text(
                text = if (state.nearbyScanning) "正在扫描同一 Wi-Fi 下的 M-Weft 电脑…" else "点击「扫描局域网」可自动发现同一 Wi-Fi 下的电脑与云端在线电脑。",
                style = MaterialTheme.typography.bodySmall,
                color = scheme.onSurfaceVariant,
            )
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                state.nearbyComputers.forEach { pc ->
                    val sourceLabel = when (pc.source) {
                        "lan-udp" -> pc.latencyMs?.let { "局域网直连 · ${it}ms" } ?: "局域网直连"
                        "lan-mdns" -> "局域网 mDNS"
                        else -> if (pc.online) "云端在线" else "云端离线"
                    }
                    Surface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { state.connectNearbyComputer(pc) },
                        shape = RoundedCornerShape(12.dp),
                        color = scheme.surfaceVariant.copy(alpha = 0.45f),
                        border = BorderStroke(1.dp, scheme.outlineVariant),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.wm_pc),
                                contentDescription = null,
                                modifier = Modifier.size(18.dp),
                                tint = scheme.onSurfaceVariant,
                            )
                            Column(modifier = Modifier.weight(1f)) {
                                Text(pc.name, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                                Text(
                                    text = buildString {
                                        append(sourceLabel)
                                        if (pc.origin.isNotBlank()) append(" · ${pc.origin}")
                                    },
                                    style = MaterialTheme.typography.bodySmall,
                                    color = scheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Text(
                                text = "连接",
                                style = MaterialTheme.typography.labelMedium,
                                color = scheme.primary,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun StatusPillBadge(text: String, active: Boolean) {
    val scheme = MaterialTheme.colorScheme
    Surface(
        shape = RoundedCornerShape(999.dp),
        color = if (active) scheme.tertiary.copy(alpha = 0.14f) else scheme.surfaceVariant,
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelSmall,
            color = if (active) scheme.tertiary else scheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
        )
    }
}

@Composable
private fun HealthMetricPill(label: String, value: String, modifier: Modifier = Modifier) {
    val scheme = MaterialTheme.colorScheme
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(10.dp),
        color = scheme.surface,
        border = BorderStroke(1.dp, scheme.outlineVariant),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(value, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
            Text(label, style = MaterialTheme.typography.labelSmall, color = scheme.onSurfaceVariant)
        }
    }
}
