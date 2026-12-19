package com.memoweft.weftmate.mobile.ui.tabs

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Build
import android.provider.Settings
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.memoweft.weftmate.mobile.BuildConfig
import com.memoweft.weftmate.mobile.FloatingCapsuleService
import com.memoweft.weftmate.mobile.R
import com.memoweft.weftmate.mobile.WeftAccessibilityService
import com.memoweft.weftmate.mobile.WeftNotificationListenerService
import com.memoweft.weftmate.mobile.core.AppTab
import com.memoweft.weftmate.mobile.core.HealthEngine
import com.memoweft.weftmate.mobile.core.PhoneBridgeWorker
import com.memoweft.weftmate.mobile.core.WeftAppState
import com.memoweft.weftmate.mobile.ui.components.WeftSectionCard
import com.memoweft.weftmate.mobile.ui.components.WeftStatusDot
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private data class LocalPhoneTelemetry(
    val modelName: String,
    val batteryPct: Int?,
    val charging: Boolean,
    val networkLabel: String,
)

private fun readLocalPhoneTelemetry(context: Context): LocalPhoneTelemetry {
    val model = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifBlank { "Android 手机" }
    val batteryIntent = runCatching {
        context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
    }.getOrNull()
    val level = batteryIntent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
    val scale = batteryIntent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
    val pct = if (level >= 0 && scale > 0) ((level * 100f) / scale).toInt().coerceIn(0, 100) else null
    val status = batteryIntent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
    val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL

    val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    val caps = cm?.getNetworkCapabilities(cm.activeNetwork)
    val net = when {
        caps == null -> "离线"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "Wi-Fi"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "移动网络"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "有线网络"
        else -> "在线"
    }
    return LocalPhoneTelemetry(model, pct, charging, net)
}

@Composable
fun DevicesScreen(
    state: WeftAppState,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scheme = MaterialTheme.colorScheme
    val connected = state.connection.isComputerConnected
    val telemetry = remember(state.permissionStatus, state.networkConnected) { readLocalPhoneTelemetry(context) }

    LaunchedEffect(connected) {
        state.refreshDeviceOverview()
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(scheme.surfaceContainerLow),
    ) {
        TabHeaderBar(
            title = "设备",
            onBack = onBack,
            trailing = {
                IconButton(onClick = { state.refreshDeviceOverview() }) {
                    Icon(painterResource(R.drawable.wm_refresh), "刷新设备状态", modifier = Modifier.size(19.dp))
                }
            },
        )

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(
                start = 16.dp,
                top = 16.dp,
                end = 16.dp,
                bottom = 16.dp + WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding(),
            ),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // 1. Connected Windows Computer Card
            item {
                WeftSectionCard(title = "已连接电脑") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Surface(
                            modifier = Modifier.size(44.dp),
                            shape = RoundedCornerShape(14.dp),
                            color = if (connected && state.connection.isOnline) scheme.secondaryContainer else scheme.surfaceVariant,
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Icon(
                                    painter = painterResource(R.drawable.wm_pc),
                                    contentDescription = null,
                                    modifier = Modifier.size(22.dp),
                                    tint = if (connected && state.connection.isOnline) scheme.secondary else scheme.onSurfaceVariant,
                                )
                            }
                        }
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = if (connected) state.connection.hostName else "尚未连接电脑",
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                WeftStatusDot(online = connected && state.connection.isOnline)
                            }
                            Text(
                                text = when {
                                    connected && PhoneBridgeWorker.connectedToHost -> "桥接通道在线 · 电脑可实时协控本机"
                                    connected && state.connection.isOnline -> "电脑在线 · 记忆与会话已同步"
                                    connected -> "电脑当前离线，等待重连"
                                    else -> "连接 Windows M-Weft 后可跨端协同控机与同步长期记忆"
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = scheme.onSurfaceVariant,
                            )
                        }
                    }

                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Button(
                            onClick = { state.showConnectSheet = true },
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            Text(if (connected) "切换电脑" else "连接电脑")
                        }
                        if (connected) {
                            OutlinedButton(
                                onClick = { state.disconnectComputer() },
                                shape = RoundedCornerShape(12.dp),
                            ) {
                                Text("断开连接")
                            }
                        }
                    }
                }
            }

            // 2. Current Android Phone Telemetry & Capabilities Card
            item {
                val rootReady = state.permissionStatus.rootAvailable
                val a11yReady = state.permissionStatus.accessibilityEnabled || WeftAccessibilityService.isConnected
                val overlayReady = Settings.canDrawOverlays(context)
                val notifyReady = state.permissionStatus.notificationListenerEnabled || WeftNotificationListenerService.isConnected

                WeftSectionCard(title = "当前手机") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Surface(
                            modifier = Modifier.size(44.dp),
                            shape = RoundedCornerShape(14.dp),
                            color = scheme.secondaryContainer,
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Icon(
                                    painter = painterResource(R.drawable.wm_phone),
                                    contentDescription = null,
                                    modifier = Modifier.size(22.dp),
                                    tint = scheme.secondary,
                                )
                            }
                        }
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = telemetry.modelName,
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                text = "M-Weft v${BuildConfig.VERSION_NAME} · Android ${Build.VERSION.RELEASE}",
                                style = MaterialTheme.typography.bodySmall,
                                color = scheme.onSurfaceVariant,
                            )
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        DeviceMetricBox(
                            label = "电量",
                            value = telemetry.batteryPct?.let { "$it%${if (telemetry.charging) " 充电" else ""}" } ?: "--",
                            modifier = Modifier.weight(1f),
                        )
                        DeviceMetricBox(
                            label = "网络",
                            value = telemetry.networkLabel,
                            modifier = Modifier.weight(1f),
                        )
                        DeviceMetricBox(
                            label = "悬浮胶囊",
                            value = if (FloatingCapsuleService.isShowing) "运行中" else if (overlayReady) "已就绪" else "待授权",
                            modifier = Modifier.weight(1f),
                        )
                    }

                    HorizontalDivider(color = scheme.outlineVariant)

                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        DeviceCapabilityRow("Root 控机通道", rootReady, if (rootReady) "已授予" else "未启用")
                        DeviceCapabilityRow("无障碍界面读取", a11yReady, if (a11yReady) "已开启" else "未开启")
                        DeviceCapabilityRow("系统通知监听", notifyReady, if (notifyReady) "已连接" else "未开启")
                    }

                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        OutlinedButton(
                            onClick = {
                                state.currentTab = AppTab.Settings
                                state.openSettingsPage("control")
                            },
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            Text("手机控机设置")
                        }
                        OutlinedButton(
                            onClick = {
                                state.currentTab = AppTab.Settings
                                state.openSettingsPage("permissions")
                            },
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            Text("权限与后台")
                        }
                    }
                }
            }

            // 3. Authorized Account Devices
            if (connected && state.hostDevices.isNotEmpty()) {
                item {
                    WeftSectionCard(title = "已登录设备（${state.hostDevices.size}）") {
                        state.hostDevices.forEachIndexed { idx, dev ->
                            if (idx > 0) HorizontalDivider(color = scheme.outlineVariant)
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Text(dev.name, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                                        if (dev.current) {
                                            Surface(
                                                shape = RoundedCornerShape(999.dp),
                                                color = scheme.secondaryContainer,
                                            ) {
                                                Text(
                                                    text = "当前",
                                                    fontSize = 11.sp,
                                                    color = scheme.secondary,
                                                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 1.dp),
                                                )
                                            }
                                        }
                                    }
                                    if (dev.lastSeenAt.isNotBlank()) {
                                        Text(
                                            text = "最近活跃：${dev.lastSeenAt.take(19).replace('T', ' ')}",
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
        }
    }
}

@Composable
private fun DeviceMetricBox(label: String, value: String, modifier: Modifier = Modifier) {
    val scheme = MaterialTheme.colorScheme
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(12.dp),
        color = scheme.surfaceVariant.copy(alpha = 0.65f),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(label, style = MaterialTheme.typography.labelSmall, color = scheme.onSurfaceVariant)
            Text(
                text = value,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun DeviceCapabilityRow(label: String, ok: Boolean, statusText: String) {
    val scheme = MaterialTheme.colorScheme
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, style = MaterialTheme.typography.bodyMedium, color = scheme.onSurface)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Box(
                modifier = Modifier
                    .size(7.dp)
                    .clip(CircleShape)
                    .background(if (ok) scheme.tertiary else scheme.outline),
            )
            Text(
                text = statusText,
                style = MaterialTheme.typography.bodySmall,
                color = if (ok) scheme.tertiary else scheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
fun HealthScreen(
    state: WeftAppState,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scheme = MaterialTheme.colorScheme
    val supported = HealthEngine.isFrameworkSupported()
    val granted = HealthEngine.hasAnyHealthPermission(context)

    LaunchedEffect(granted) {
        if (granted && state.healthDays.isEmpty()) {
            state.refreshHealth(syncToHost = false)
        }
    }

    val today = state.healthDays.firstOrNull()
    val lastSyncText = remember(state.lastHealthSyncAtMs) {
        if (state.lastHealthSyncAtMs <= 0L) "尚未同步到电脑"
        else "上次同步：${SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(Date(state.lastHealthSyncAtMs))}"
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(scheme.surfaceContainerLow),
    ) {
        TabHeaderBar(
            title = "健康",
            onBack = onBack,
            trailing = {
                if (state.healthBusy) {
                    CircularProgressIndicator(modifier = Modifier.padding(end = 12.dp).size(18.dp), strokeWidth = 2.dp)
                } else {
                    IconButton(onClick = { state.refreshHealth(syncToHost = state.connection.isComputerConnected) }) {
                        Icon(painterResource(R.drawable.wm_refresh), "刷新健康数据", modifier = Modifier.size(19.dp))
                    }
                }
            },
        )

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(
                start = 16.dp,
                top = 16.dp,
                end = 16.dp,
                bottom = 16.dp + WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding(),
            ),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // Connection & Sync Banner
            item {
                WeftSectionCard(title = "数据来源与同步") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Text(
                                text = when {
                                    !supported -> "当前系统低于 Android 14"
                                    granted -> "Health Connect 已就绪"
                                    else -> "待授权系统 Health Connect"
                                },
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                text = "$lastSyncText · 支持与 Windows 电脑端健康面板自动对齐",
                                style = MaterialTheme.typography.bodySmall,
                                color = scheme.onSurfaceVariant,
                            )
                        }
                    }

                    if (state.healthError.isNotBlank()) {
                        Text(state.healthError, style = MaterialTheme.typography.bodySmall, color = scheme.error)
                    }

                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        if (!granted) {
                            Button(
                                onClick = { HealthEngine.openHealthConnectSettings(context) },
                                shape = RoundedCornerShape(12.dp),
                            ) {
                                Text("去授权 Health Connect")
                            }
                        } else {
                            Button(
                                onClick = { state.refreshHealth(syncToHost = state.connection.isComputerConnected) },
                                enabled = !state.healthBusy,
                                shape = RoundedCornerShape(12.dp),
                            ) {
                                Text(if (state.connection.isComputerConnected) "读取并同步到电脑" else "刷新今日数据")
                            }
                            OutlinedButton(
                                onClick = { HealthEngine.openHealthConnectSettings(context) },
                                shape = RoundedCornerShape(12.dp),
                            ) {
                                Text("权限管理")
                            }
                        }
                    }
                }
            }

            // Section 1: 睡眠与作息 (matches Windows 3-section Health layout)
            item {
                WeftSectionCard(title = "睡眠与作息") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        HealthStatTile(
                            label = "昨晚睡眠",
                            value = today?.sleepMinutes?.let { String.format(Locale.US, "%.1f 小时", it / 60.0) } ?: "--",
                            hint = if (today?.sleepMinutes != null) "来自系统睡眠记录" else "佩戴手表或记录睡眠后显示",
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            // Section 2: 恢复与心率
            item {
                WeftSectionCard(title = "恢复与心率") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        HealthStatTile(
                            label = "静息心率",
                            value = today?.restingHeartRateBpm?.let { "${it.toInt()} bpm" } ?: "--",
                            hint = "日常恢复参考",
                            modifier = Modifier.weight(1f),
                        )
                        HealthStatTile(
                            label = "血氧饱和度",
                            value = today?.spo2Pct?.let { String.format(Locale.US, "%.1f%%", it) } ?: "--",
                            hint = "夜间/静息平均",
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            // Section 3: 活动与步数
            item {
                WeftSectionCard(title = "活动与步数") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        HealthStatTile(
                            label = "今日步数",
                            value = today?.steps?.toString() ?: "--",
                            hint = "步",
                            modifier = Modifier.weight(1f),
                        )
                        HealthStatTile(
                            label = "运动时长",
                            value = today?.exerciseMinutes?.let { "${it.toInt()} 分" } ?: "--",
                            hint = "有效锻炼",
                            modifier = Modifier.weight(1f),
                        )
                        HealthStatTile(
                            label = "能量消耗",
                            value = today?.activeEnergyKcal?.let { "${it.toInt()}" } ?: "--",
                            hint = "千卡",
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            // 7-Day History List
            val recordedDays = state.healthDays.filter { it.hasAnyData }
            if (recordedDays.isNotEmpty()) {
                item {
                    WeftSectionCard(title = "最近 7 天记录") {
                        recordedDays.forEachIndexed { idx, day ->
                            if (idx > 0) HorizontalDivider(color = scheme.outlineVariant)
                            Text(
                                text = day.toDisplayText(),
                                style = MaterialTheme.typography.bodyMedium,
                                color = scheme.onSurface,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun HealthStatTile(
    label: String,
    value: String,
    hint: String,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(14.dp),
        color = scheme.surfaceVariant.copy(alpha = 0.6f),
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Text(label, style = MaterialTheme.typography.labelSmall, color = scheme.onSurfaceVariant)
            Text(value, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = scheme.onSurface)
            Text(hint, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant.copy(alpha = 0.8f), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}
