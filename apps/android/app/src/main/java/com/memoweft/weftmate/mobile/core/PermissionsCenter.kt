package com.memoweft.weftmate.mobile.core

import android.Manifest
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

data class PermissionStatusSnapshot(
    val notificationsGranted: Boolean = false,
    val microphoneGranted: Boolean = false,
    val cameraGranted: Boolean = false,
    val locationGranted: Boolean = false,
    val overlayGranted: Boolean = false,
    val batteryOptimizationIgnored: Boolean = false,
    val installUnknownAppsGranted: Boolean = false,
    val allFilesAccessGranted: Boolean = false,
    val accessibilityEnabled: Boolean = false,
    val notificationListenerEnabled: Boolean = false,
    val shizukuInstalled: Boolean = false,
    val rootAvailable: Boolean = false,
    val rootDetail: String = "未检测",
    val deviceManufacturer: String = Build.MANUFACTURER.orEmpty(),
)

object PermissionsCenter {

    fun inspectSync(context: Context, previousRoot: Boolean = false, previousRootDetail: String = "未检测"): PermissionStatusSnapshot {
        val pm = context.packageManager
        val pkg = context.packageName
        val notifications = if (Build.VERSION.SDK_INT >= 33) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
        val mic = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        val cam = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        val loc = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val overlay = Settings.canDrawOverlays(context)
        val power = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val batteryIgnored = power?.isIgnoringBatteryOptimizations(pkg) == true
        val installUnknown = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            pm.canRequestPackageInstalls()
        } else {
            true
        }
        val allFiles = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            true
        }
        val enabledA11y = Settings.Secure.getString(context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES).orEmpty()
        val a11yEnabled = enabledA11y.contains(pkg, ignoreCase = true)
        val enabledListeners = Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners").orEmpty()
        val listenerEnabled = enabledListeners.contains(pkg, ignoreCase = true)
        val shizukuInstalled = runCatching {
            pm.getPackageInfo("moe.shizuku.privileged.api", 0)
            true
        }.getOrDefault(false)

        return PermissionStatusSnapshot(
            notificationsGranted = notifications,
            microphoneGranted = mic,
            cameraGranted = cam,
            locationGranted = loc,
            overlayGranted = overlay,
            batteryOptimizationIgnored = batteryIgnored,
            installUnknownAppsGranted = installUnknown,
            allFilesAccessGranted = allFiles,
            accessibilityEnabled = a11yEnabled,
            notificationListenerEnabled = listenerEnabled,
            shizukuInstalled = shizukuInstalled,
            rootAvailable = previousRoot,
            rootDetail = previousRootDetail,
        )
    }

    fun hasOverlayPermission(context: Context): Boolean = Settings.canDrawOverlays(context)

    @Volatile
    private var cachedRootOkAt: Long = 0L

    suspend fun probeRoot(forceRefresh: Boolean = false): Pair<Boolean, String> {
        if (!forceRefresh && cachedRootOkAt > 0L && (System.currentTimeMillis() - cachedRootOkAt) < 60_000L) {
            return true to "已授予 Root (uid=0)"
        }
        return probeRootAccess()
    }

    suspend fun inspectWithPrivileges(context: Context): PermissionStatusSnapshot = withContext(Dispatchers.IO) {
        val base = inspectSync(context)
        val (hasRoot, detail) = probeRootAccess()
        base.copy(rootAvailable = hasRoot, rootDetail = detail)
    }

    suspend fun probeRootAccess(): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        val suPaths = listOf("/system/bin/su", "/system/xbin/su", "/sbin/su", "/su/bin/su", "/data/adb/ksu/bin/su", "/data/adb/ap/bin/su")
        val binaryFound = suPaths.any { runCatching { File(it).exists() }.getOrDefault(false) }
        val result = runCatching {
            val proc = ProcessBuilder("su", "-c", "id").redirectErrorStream(true).start()
            val out = proc.inputStream.bufferedReader().readText().trim()
            val code = proc.waitFor()
            if (code == 0 && out.contains("uid=0")) {
                cachedRootOkAt = System.currentTimeMillis()
                true to "已授予 Root (uid=0)"
            } else if (binaryFound) {
                false to "检测到 su，但未授权给 M-Weft"
            } else {
                false to "未检测到 Root"
            }
        }.getOrElse {
            if (binaryFound) false to "检测到 su，等待 Root 管理器授权" else false to "未检测到 Root"
        }
        RuntimeLog.i("Privileges", "Root 探测结果: ${result.second}")
        result
    }

    /**
     * Silent overwrite APK installation via Root (su -c pm install -r).
     * Falls back cleanly if Root is unavailable or denied.
     */
    suspend fun installApkSilentlyWithRoot(apkFile: File): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        if (!apkFile.isFile) return@withContext false to "安装包不存在"
        runCatching {
            val path = apkFile.absolutePath.replace("'", "'\\''")
            val cmd = "cp '$path' /data/local/tmp/mweft_update.apk && pm install -r /data/local/tmp/mweft_update.apk; rc=\$?; rm -f /data/local/tmp/mweft_update.apk; exit \$rc"
            val proc = ProcessBuilder("su", "-c", cmd).redirectErrorStream(true).start()
            val out = proc.inputStream.bufferedReader().readText().trim()
            val code = proc.waitFor()
            if (code == 0 && out.contains("Success", ignoreCase = true)) {
                RuntimeLog.i("Updater", "Root 静默安装成功")
                true to "Root 静默更新成功"
            } else {
                RuntimeLog.w("Updater", "Root 静默安装失败(rc=$code): ${out.take(180)}")
                false to (out.ifBlank { "Root 安装返回 $code" })
            }
        }.getOrElse { e ->
            RuntimeLog.e("Updater", "Root 静默安装异常", e)
            false to (e.message ?: "Root 执行失败")
        }
    }

    fun openOverlaySettings(context: Context) {
        val intent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:${context.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { context.startActivity(intent) }
    }

    fun openBatteryOptimizationSettings(context: Context) {
        val direct = Intent(
            Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
            Uri.parse("package:${context.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (runCatching { context.startActivity(direct); true }.getOrDefault(false)) return
        val fallback = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { context.startActivity(fallback) }
    }

    fun openAccessibilitySettings(context: Context) {
        runCatching {
            context.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }

    fun openNotificationListenerSettings(context: Context) {
        runCatching {
            context.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }

    fun openInstallUnknownAppsSettings(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            runCatching { context.startActivity(intent) }
        }
    }

    fun openAllFilesAccessSettings(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val direct = Intent(
                Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (runCatching { context.startActivity(direct); true }.getOrDefault(false)) return
            runCatching {
                context.startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
        }
    }

    fun openAppNotificationSettings(context: Context) {
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (!runCatching { context.startActivity(intent); true }.getOrDefault(false)) {
            openAppDetails(context)
        }
    }

    fun openAppDetails(context: Context) {
        val intent = Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.parse("package:${context.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { context.startActivity(intent) }
    }

    /**
     * Best-effort shortcut into OEM auto-start / background lock management (ColorOS, HyperOS, OriginOS, etc.).
     */
    fun openOemAutoStartSettings(context: Context) {
        val candidates = listOf(
            ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.oplus.safecenter", "com.oplus.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity"),
            ComponentName("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity"),
            ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
            ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager"),
            ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
            ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
        )
        for (cn in candidates) {
            val intent = Intent().setComponent(cn).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (runCatching { context.startActivity(intent); true }.getOrDefault(false)) return
        }
        openAppDetails(context)
    }
}
