package com.memoweft.weftmate.mobile

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.memoweft.weftmate.mobile.core.RuntimeLog

/**
 * Lightweight foreground keep-alive service so M-Weft stays connected to the
 * Windows host, finishes long AI turns, and prepares for voice/control tasks
 * reliably in the background on aggressive OEM ROMs (ColorOS / HyperOS / etc.).
 */
class WeftKeepAliveService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            RuntimeLog.i("KeepAlive", "用户停止后台保活服务")
            isRunning = false
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }

        val voiceMode = intent?.getBooleanExtra(EXTRA_VOICE_MODE, false) == true
        val statusText = intent?.getStringExtra(EXTRA_STATUS)?.takeIf { it.isNotBlank() }
            ?: if (voiceMode) "M-Weft 语音通话进行中 · 保持麦克风与网络稳定"
            else "M-Weft 后台运行中 · 保持与电脑和任务连接"
        ensureChannel()
        val openIntent = Intent(this, NativeActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val openPending = PendingIntent.getActivity(
            this,
            1001,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopIntent = Intent(this, WeftKeepAliveService::class.java).apply { action = ACTION_STOP }
        val stopPending = PendingIntent.getService(
            this,
            1002,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_weftmate)
            .setContentTitle("M-Weft（织忆）")
            .setContentText(statusText)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(openPending)
            .addAction(0, "停止后台", stopPending)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val hasMic = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
            val serviceType = if (voiceMode && hasMic && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            }
            startForeground(NOTIFICATION_ID, notification, serviceType)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        isRunning = true
        isVoiceActive = voiceMode
        RuntimeLog.i("KeepAlive", "后台保活服务已启动(voice=$voiceMode): $statusText")
        return START_STICKY
    }

    override fun onDestroy() {
        isRunning = false
        isVoiceActive = false
        super.onDestroy()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                val ch = NotificationChannel(
                    CHANNEL_ID,
                    "M-Weft 后台运行状态",
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = "保持 M-Weft 后台连接与长任务稳定运行"
                    setShowBadge(false)
                }
                nm.createNotificationChannel(ch)
            }
        }
    }

    companion object {
        const val CHANNEL_ID = "mweft_keep_alive"
        const val NOTIFICATION_ID = 41001
        const val ACTION_STOP = "com.memoweft.weftmate.action.STOP_KEEP_ALIVE"
        const val EXTRA_STATUS = "status"
        const val EXTRA_VOICE_MODE = "voice_mode"

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        var isVoiceActive: Boolean = false
            private set

        fun start(context: Context, status: String = "M-Weft 后台运行中 · 保持与电脑和任务连接") {
            val intent = Intent(context, WeftKeepAliveService::class.java)
                .putExtra(EXTRA_STATUS, status)
                .putExtra(EXTRA_VOICE_MODE, false)
            startInternal(context, intent)
        }

        fun startForVoice(context: Context, status: String = "M-Weft 语音通话进行中 · 保持麦克风与网络稳定") {
            val intent = Intent(context, WeftKeepAliveService::class.java)
                .putExtra(EXTRA_STATUS, status)
                .putExtra(EXTRA_VOICE_MODE, true)
            startInternal(context, intent)
        }

        fun restoreOrStopAfterVoice(context: Context, keepAliveEnabled: Boolean) {
            isVoiceActive = false
            if (keepAliveEnabled) {
                start(context)
            } else {
                stop(context)
            }
        }

        private fun startInternal(context: Context, intent: Intent) {
            runCatching {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            }.onFailure {
                RuntimeLog.e("KeepAlive", "启动后台保活服务失败", it)
            }
        }

        fun stop(context: Context) {
            isRunning = false
            isVoiceActive = false
            runCatching {
                context.stopService(Intent(context, WeftKeepAliveService::class.java))
            }
        }
    }
}
