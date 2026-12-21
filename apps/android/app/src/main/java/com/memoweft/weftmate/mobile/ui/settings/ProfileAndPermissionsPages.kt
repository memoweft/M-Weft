package com.memoweft.weftmate.mobile.ui.settings

import android.Manifest
import android.graphics.Bitmap
import android.os.Build
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.memoweft.weftmate.mobile.R
import com.memoweft.weftmate.mobile.WeftAccessibilityService
import com.memoweft.weftmate.mobile.WeftNotificationListenerService
import com.memoweft.weftmate.mobile.core.HealthEngine
import com.memoweft.weftmate.mobile.core.PermissionsCenter
import com.memoweft.weftmate.mobile.core.WeftAppState
import com.memoweft.weftmate.mobile.ui.components.WeftActionPill
import com.memoweft.weftmate.mobile.ui.components.WeftSectionCard

@Composable
fun WeftAvatarView(
    bitmap: Bitmap?,
    name: String,
    size: Dp = 44.dp,
    modifier: Modifier = Modifier,
) {
    val initial = name.trim().firstOrNull()?.uppercaseChar()?.toString() ?: "M"
    val gradient = remember {
        Brush.linearGradient(
            listOf(Color(0xFF223596), Color(0xFF2563EB), Color(0xFF0EA5E9), Color(0xFF2DD4BF)),
        )
    }
    Box(
        modifier = modifier
            .size(size)
            .clip(CircleShape)
            .background(gradient)
            .border(1.5.dp, Color.White.copy(alpha = 0.25f), CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        if (bitmap != null) {
            Image(
                bitmap = bitmap.asImageBitmap(),
                contentDescription = "用户头像",
                contentScale = ContentScale.Crop,
                modifier = Modifier.matchParentSize(),
            )
        } else {
            Text(
                text = initial,
                color = Color.White,
                fontSize = (size.value * 0.42f).sp,
                fontWeight = FontWeight.Bold,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ProfileSubPage(state: WeftAppState) {
    val scheme = MaterialTheme.colorScheme
    val p = state.userProfile

    var displayName by remember(p.revision, p.displayName) { mutableStateOf(p.effectiveName(state.cloudSession?.email.orEmpty())) }
    var aiCallName by remember(p.revision, p.aiCallName) { mutableStateOf(p.aiCallName) }
    var bio by remember(p.revision, p.bio) { mutableStateOf(p.bio) }
    var gender by remember(p.revision, p.gender) { mutableStateOf(p.gender) }
    var birthday by remember(p.revision, p.birthday) { mutableStateOf(p.birthday) }
    var region by remember(p.revision, p.region) { mutableStateOf(p.region) }
    var occupation by remember(p.revision, p.occupation) { mutableStateOf(p.occupation) }
    var phone by remember(p.revision, p.phone) { mutableStateOf(p.phone) }
    var website by remember(p.revision, p.website) { mutableStateOf(p.website) }
    var timezone by remember(p.revision, p.timezone) { mutableStateOf(p.timezone) }
    var language by remember(p.revision, p.language) { mutableStateOf(p.language) }

    // Hero Avatar + Account Summary
    WeftSectionCard(title = "头像与账号身份") {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Box(
                modifier = Modifier
                    .clip(CircleShape)
                    .clickable(enabled = !state.profileBusy) { state.onPickAvatar?.invoke() },
            ) {
                WeftAvatarView(
                    bitmap = state.avatarBitmap,
                    name = displayName,
                    size = 64.dp,
                )
            }
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = displayName.ifBlank { "M-Weft 用户" },
                    style = MaterialTheme.typography.titleMedium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = state.cloudSession?.email?.takeIf { it.isNotBlank() }
                        ?: "未登录云账号（仅保存在本机）",
                    style = MaterialTheme.typography.bodySmall,
                    color = scheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        onClick = { state.onPickAvatar?.invoke() },
                        enabled = !state.profileBusy,
                        shape = RoundedCornerShape(10.dp),
                    ) {
                        Text("更换头像")
                    }
                    if (p.hasAvatar) {
                        TextButton(
                            onClick = { state.clearAvatar() },
                            enabled = !state.profileBusy,
                        ) {
                            Text("清除")
                        }
                    }
                }
            }
        }
        if (state.profileError.isNotBlank()) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = state.profileError,
                    style = MaterialTheme.typography.bodySmall,
                    color = scheme.error,
                )
                if (state.profileError.contains("重新登录") || state.profileError.contains("失效") || state.profileError.contains("过期")) {
                    OutlinedButton(
                        onClick = {
                            state.signOutCloudAccount()
                            state.showConnectSheet = true
                        },
                        shape = RoundedCornerShape(10.dp),
                    ) {
                        Text("重新登录云账号")
                    }
                }
            }
        }
    }

    WeftSectionCard(title = "基本资料") {
        OutlinedTextField(
            value = displayName,
            onValueChange = { displayName = it },
            label = { Text("昵称 / 姓名") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(12.dp),
        )
        OutlinedTextField(
            value = aiCallName,
            onValueChange = { aiCallName = it },
            label = { Text("AI 称呼你为（可选）") },
            placeholder = { Text("例如：阿云、老板、Alex") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(12.dp),
        )
        OutlinedTextField(
            value = bio,
            onValueChange = { bio = it },
            label = { Text("个性签名 / 简介") },
            placeholder = { Text("介绍一下你自己，便于跨设备展示与个人上下文") },
            minLines = 2,
            maxLines = 4,
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(12.dp),
        )
        Text("性别", style = MaterialTheme.typography.titleSmall)
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            listOf("" to "保密", "male" to "男", "female" to "女", "other" to "其他").forEach { (key, label) ->
                WeftActionPill(label = label, selected = gender == key) { gender = key }
            }
        }
        OutlinedTextField(
            value = birthday,
            onValueChange = { birthday = it },
            label = { Text("生日（YYYY-MM-DD）") },
            placeholder = { Text("例如：1998-05-20") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(12.dp),
        )
    }

    WeftSectionCard(title = "更多信息与偏好") {
        OutlinedTextField(
            value = region,
            onValueChange = { region = it },
            label = { Text("所在地区 / 城市") },
            placeholder = { Text("例如：上海 / 深圳 / 北京") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(12.dp),
        )
        OutlinedTextField(
            value = occupation,
            onValueChange = { occupation = it },
            label = { Text("职业 / 身份") },
            placeholder = { Text("例如：独立开发者 / 产品经理 / 学生") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(12.dp),
        )
        OutlinedTextField(
            value = phone,
            onValueChange = { phone = it },
            label = { Text("手机号 / 联系方式（选填）") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(12.dp),
        )
        OutlinedTextField(
            value = website,
            onValueChange = { website = it },
            label = { Text("个人主页 / 链接（选填）") },
            placeholder = { Text("https://...") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(12.dp),
        )
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            OutlinedTextField(
                value = timezone,
                onValueChange = { timezone = it },
                label = { Text("时区") },
                singleLine = true,
                modifier = Modifier.weight(1f),
                shape = RoundedCornerShape(12.dp),
            )
            OutlinedTextField(
                value = language,
                onValueChange = { language = it },
                label = { Text("语言") },
                singleLine = true,
                modifier = Modifier.weight(1f),
                shape = RoundedCornerShape(12.dp),
            )
        }
        Button(
            onClick = {
                state.saveUserProfile(
                    displayName = displayName,
                    aiCallName = aiCallName,
                    bio = bio,
                    gender = gender,
                    birthday = birthday,
                    region = region,
                    occupation = occupation,
                    phone = phone,
                    website = website,
                    timezone = timezone,
                    language = language,
                )
            },
            enabled = !state.profileBusy,
            modifier = Modifier.fillMaxWidth().height(46.dp),
            shape = RoundedCornerShape(12.dp),
        ) {
            if (state.profileBusy) {
                CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = scheme.onPrimary)
            } else {
                Text(if (state.cloudSession != null) "保存并同步到云端与电脑" else "保存个人资料")
            }
        }
    }

    WeftSectionCard(title = "账号与登录管理") {
        val cloud = state.cloudSession
        if (cloud != null) {
            Text("当前已登录云账号：${cloud.email}", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
            Text(
                "同步版本 rev.${p.revision} · 头像与全部资料在手机、Windows 与云端自动同步。",
                style = MaterialTheme.typography.bodySmall,
                color = scheme.onSurfaceVariant,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedButton(
                    onClick = { state.showConnectSheet = true },
                    shape = RoundedCornerShape(10.dp),
                ) {
                    Text("管理绑定的电脑")
                }
                OutlinedButton(
                    onClick = { state.signOutCloudAccount() },
                    shape = RoundedCornerShape(10.dp),
                ) {
                    Text("退出云账号", color = scheme.error)
                }
            }
        } else {
            Text(
                "登录后，你的个人头像、昵称、资料与已绑定的电脑都会自动跨设备同步。",
                style = MaterialTheme.typography.bodySmall,
                color = scheme.onSurfaceVariant,
            )
            Button(
                onClick = { state.showConnectSheet = true },
                shape = RoundedCornerShape(10.dp),
            ) {
                Text("登录 / 注册 M-Weft 云账号")
            }
        }
    }
}

@Composable
internal fun PermissionsAndBackgroundSubPage(state: WeftAppState) {
    val context = LocalContext.current
    val scheme = MaterialTheme.colorScheme
    val perm = state.permissionStatus

    LaunchedEffect(Unit) {
        state.refreshPermissions(probeRoot = true)
    }

    WeftSectionCard(title = "后台保活与更新自动化") {
        SettingsSwitchRow(
            title = "前台保活服务（防系统杀后台）",
            subtitle = "挂起轻量低干扰通知，保障长任务、连电脑与后台语音不中断",
            checked = state.keepAliveEnabled,
            onCheckedChange = { state.setKeepAlive(it) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        SettingsSwitchRow(
            title = "Root 静默自动更新",
            subtitle = if (perm.rootAvailable) {
                "已检测到 Root，更新包下载校验后直接静默覆盖安装"
            } else {
                "检测到 Root 授权后生效（当前：${perm.rootDetail}）"
            },
            checked = state.rootSilentUpdateEnabled,
            onCheckedChange = { state.setRootSilentUpdate(it) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text("系统级控制环境", style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                Text(
                    "Root：${perm.rootDetail} · Shizuku：${if (perm.shizukuInstalled) "已安装" else "未安装"}",
                    style = MaterialTheme.typography.bodySmall,
                    color = scheme.onSurfaceVariant,
                )
            }
            OutlinedButton(
                onClick = { state.refreshPermissions(probeRoot = true) },
                enabled = !state.permissionProbing,
                shape = RoundedCornerShape(10.dp),
            ) {
                Text(if (state.permissionProbing) "检测中…" else "重新检测")
            }
        }
    }

    WeftSectionCard(title = "核心系统权限（点击一键授权）") {
        PermissionRowItem(
            title = "系统通知",
            subtitle = "接收任务进度、审批提醒与后台保活状态",
            granted = perm.notificationsGranted,
            actionLabel = "去开启",
            onAction = {
                if (Build.VERSION.SDK_INT >= 33) {
                    state.onRequestRuntimePermissions?.invoke(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
                } else {
                    PermissionsCenter.openAppNotificationSettings(context)
                }
            },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        PermissionRowItem(
            title = "忽略电池优化（后台白名单）",
            subtitle = "防止锁屏或切换应用后被系统冻结进程",
            granted = perm.batteryOptimizationIgnored,
            actionLabel = "加白名单",
            onAction = { PermissionsCenter.openBatteryOptimizationSettings(context) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        PermissionRowItem(
            title = "自启动与后台锁定（${perm.deviceManufacturer.ifBlank { "本机" }}）",
            subtitle = "ColorOS / 澎湃 OS 等建议在系统管家里开启「允许自启动」",
            granted = perm.batteryOptimizationIgnored,
            actionLabel = "打开设置",
            showBadge = false,
            onAction = { PermissionsCenter.openOemAutoStartSettings(context) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        PermissionRowItem(
            title = "悬浮窗权限（顶部状态胶囊）",
            subtitle = "用于在控制手机时顶部常驻显示步骤、状态与一键急停",
            granted = perm.overlayGranted,
            actionLabel = "去开启",
            onAction = { PermissionsCenter.openOverlaySettings(context) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        PermissionRowItem(
            title = "麦克风与相机",
            subtitle = "用于语音通话、离线语音输入与拍照识图",
            granted = perm.microphoneGranted && perm.cameraGranted,
            actionLabel = "授权",
            onAction = {
                state.onRequestRuntimePermissions?.invoke(
                    arrayOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.CAMERA),
                )
            },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        PermissionRowItem(
            title = "位置信息（按需定位）",
            subtitle = "仅在你主动询问位置、天气或周边时获取，不后台常驻耗电",
            granted = perm.locationGranted,
            actionLabel = "授权",
            onAction = {
                state.onRequestRuntimePermissions?.invoke(
                    arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
                )
            },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        PermissionRowItem(
            title = "安装未知应用（应用内更新）",
            subtitle = "允许 M-Weft 下载新版后直接拉起安装",
            granted = perm.installUnknownAppsGranted,
            actionLabel = "去开启",
            onAction = { PermissionsCenter.openInstallUnknownAppsSettings(context) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        PermissionRowItem(
            title = "所有文件访问（可选高级权限）",
            subtitle = "允许直接读取本机文件目录（日常选图已切为系统相册，无需此权限）",
            granted = perm.allFilesAccessGranted,
            actionLabel = "去开启",
            onAction = { PermissionsCenter.openAllFilesAccessSettings(context) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        PermissionRowItem(
            title = "无障碍服务（控机与界面识别）",
            subtitle = "读取当前屏幕控件坐标并执行点击、滑动与中文输入（支持 Root 自动保活）",
            granted = perm.accessibilityEnabled || WeftAccessibilityService.isConnected,
            actionLabel = if (perm.rootAvailable) "Root 拉起" else "去开启",
            onAction = {
                if (perm.rootAvailable) {
                    state.enableAccessibilityWithRoot()
                } else {
                    PermissionsCenter.openAccessibilitySettings(context)
                }
            },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        PermissionRowItem(
            title = "通知使用权（验证码与通知监听）",
            subtitle = "读取系统通知栏用于自动提取验证码、快递进度与 AI 通知查询",
            granted = perm.notificationListenerEnabled || WeftNotificationListenerService.isConnected,
            actionLabel = "去开启",
            onAction = { PermissionsCenter.openNotificationListenerSettings(context) },
        )
        HorizontalDivider(color = scheme.outlineVariant)
        PermissionRowItem(
            title = "健康数据（Health Connect）",
            subtitle = "读取步数、睡眠、心率与血氧并同步到电脑端健康面板",
            granted = HealthEngine.hasAnyHealthPermission(context),
            actionLabel = "授权",
            onAction = {
                if (HealthEngine.isFrameworkSupported()) {
                    state.onRequestRuntimePermissions?.invoke(HealthEngine.HEALTH_PERMISSIONS)
                } else {
                    HealthEngine.openHealthConnectSettings(context)
                }
            },
        )
    }
}

@Composable
private fun PermissionRowItem(
    title: String,
    subtitle: String,
    granted: Boolean,
    actionLabel: String,
    showBadge: Boolean = true,
    onAction: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                if (showBadge) {
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = if (granted) scheme.tertiary.copy(alpha = 0.14f) else scheme.surfaceVariant,
                    ) {
                        Text(
                            text = if (granted) "已开启" else "未开启",
                            style = MaterialTheme.typography.labelSmall,
                            color = if (granted) scheme.tertiary else scheme.onSurfaceVariant,
                            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                        )
                    }
                }
            }
            Text(subtitle, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
        }
        if (!granted || !showBadge) {
            OutlinedButton(
                onClick = onAction,
                shape = RoundedCornerShape(10.dp),
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
            ) {
                Text(actionLabel, maxLines = 1, softWrap = false)
            }
        }
    }
}
