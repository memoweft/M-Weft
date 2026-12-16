package com.memoweft.weftmate.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import com.memoweft.weftmate.mobile.core.WeftAppState
import com.memoweft.weftmate.mobile.ui.WeftAppRoot
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel

/**
 * Pure-native Jetpack Compose entry point for M-Weft Android.
 * Zero WebView, zero JavaScript bridge.
 */
class NativeActivity : ComponentActivity() {
    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var appState: WeftAppState
    private var pendingAudioAction: (() -> Unit)? = null

    private val pickAttachmentLauncher = registerForActivityResult(
        ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri != null && ::appState.isInitialized) {
            appState.attachUri(uri)
        }
    }

    private val pickVoiceAudioLauncher = registerForActivityResult(
        ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri != null && ::appState.isInitialized) {
            appState.stageVoiceAudioFromUri(uri)
        }
    }

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (::appState.isInitialized && granted) {
            appState.showNotice("系统通知已开启")
        }
    }

    private val recordAudioPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val action = pendingAudioAction
        pendingAudioAction = null
        if (granted) {
            action?.invoke()
        } else if (::appState.isInitialized) {
            appState.showNotice("需要麦克风权限才能使用语音输入与通话")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        val saved = savedAppearance(this)
        SystemBars.prepare(this, saved)
        super.onCreate(savedInstanceState)

        appState = WeftAppState(applicationContext, appScope)
        appState.onRequestNotificationPermission = {
            if (Build.VERSION.SDK_INT >= 33 &&
                ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            ) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
        appState.onRequestRecordAudioPermission = { onGranted ->
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                onGranted()
            } else {
                pendingAudioAction = onGranted
                recordAudioPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            }
        }
        appState.onPickVoiceAudio = {
            pickVoiceAudioLauncher.launch(arrayOf("audio/*"))
        }
        appState.bootstrap()
        appState.handleNotificationIntent(intent)

        setContent {
            WeftAppRoot(
                state = appState,
                onPickAttachment = {
                    pickAttachmentLauncher.launch(arrayOf("image/*", "text/*", "application/json", "application/pdf"))
                },
                onVoiceInput = { appState.startVoiceCall() },
                onShareDiagnostics = { RunDiagnostics.share(this) },
                onApplySystemBars = { dark, modeKey -> SystemBars.apply(this, dark, modeKey) },
            )
        }
    }

    override fun onResume() {
        super.onResume()
        if (::appState.isInitialized) {
            appState.onAppResumed()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (::appState.isInitialized) {
            appState.handleNotificationIntent(intent)
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (::appState.isInitialized) {
            appState.refreshSystemAppearance()
        }
    }

    override fun onDestroy() {
        if (::appState.isInitialized) {
            appState.dispose()
        }
        appScope.cancel()
        super.onDestroy()
    }
}
