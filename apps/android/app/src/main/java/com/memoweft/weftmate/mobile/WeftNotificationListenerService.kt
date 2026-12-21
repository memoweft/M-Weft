package com.memoweft.weftmate.mobile

import android.app.Notification
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import com.memoweft.weftmate.mobile.core.AppPreferences
import com.memoweft.weftmate.mobile.core.NotificationVault
import com.memoweft.weftmate.mobile.core.RuntimeLog

/**
 * Captures system notifications on-device when enabled by the user in Android Settings.
 * Powers OTP auto-extraction, delivery tracking, and AI notification queries.
 */
class WeftNotificationListenerService : NotificationListenerService() {

    override fun onListenerConnected() {
        super.onListenerConnected()
        NotificationVault.init(applicationContext)
        isConnected = true
        RuntimeLog.i("Notify", "系统通知监听服务已连接")
    }

    override fun onListenerDisconnected() {
        isConnected = false
        RuntimeLog.w("Notify", "系统通知监听服务已断开")
        super.onListenerDisconnected()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return
        val pkg = sbn.packageName ?: return
        if (pkg == packageName) return // Ignore M-Weft's own notifications
        if (!AppPreferences(applicationContext).notificationListenerCaptureEnabled()) return

        val extras = sbn.notification?.extras ?: return
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty()
        val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString().orEmpty()
        val text = bigText.ifBlank { extras.getCharSequence(Notification.EXTRA_TEXT)?.toString().orEmpty() }
        if (title.isBlank() && text.isBlank()) return

        val appName = runCatching {
            val appInfo = packageManager.getApplicationInfo(pkg, 0)
            packageManager.getApplicationLabel(appInfo).toString()
        }.getOrDefault(pkg)

        NotificationVault.init(applicationContext)
        NotificationVault.record(
            context = applicationContext,
            packageName = pkg,
            appName = appName,
            title = title,
            text = text,
            timestampMs = sbn.postTime.takeIf { it > 0L } ?: System.currentTimeMillis(),
        )
    }

    companion object {
        @Volatile
        var isConnected: Boolean = false
            private set
    }
}
