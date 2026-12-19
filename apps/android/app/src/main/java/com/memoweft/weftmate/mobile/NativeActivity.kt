package com.memoweft.weftmate.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import java.io.File
import java.util.UUID
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import com.memoweft.weftmate.mobile.core.RuntimeLog
import com.memoweft.weftmate.mobile.core.WeftAppState
import com.memoweft.weftmate.mobile.ui.WeftAppRoot
import com.memoweft.weftmate.mobile.widget.WeftWidgetUpdater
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
    private var pendingCameraFile: File? = null
    private var pendingCameraAction: (() -> Unit)? = null
    private var lastBarDark: Boolean = false
    private var lastBarMode: String = "system"

    private val pickAttachmentLauncher = registerForActivityResult(
        ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri != null && ::appState.isInitialized) {
            appState.attachUri(uri)
        }
    }

    private val pickPhotosLauncher = registerForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(4),
    ) { uris ->
        if (uris.isNotEmpty() && ::appState.isInitialized) {
            uris.forEach { appState.attachUri(it) }
        }
    }

    private val takePhotoLauncher = registerForActivityResult(
        ActivityResultContracts.TakePicture(),
    ) { saved ->
        val file = pendingCameraFile
        pendingCameraFile = null
        if (saved && file != null && file.isFile && file.length() > 0L && ::appState.isInitialized) {
            appState.attachUri(Uri.fromFile(file))
        } else {
            file?.delete()
        }
    }

    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val action = pendingCameraAction
        pendingCameraAction = null
        if (::appState.isInitialized) appState.refreshPermissions(probeRoot = false)
        if (granted) action?.invoke()
        else if (::appState.isInitialized) appState.showNotice("需要相机权限才能直接拍照")
    }

    private val pickAvatarLauncher = registerForActivityResult(
        ActivityResultContracts.PickVisualMedia(),
    ) { uri ->
        if (uri != null && ::appState.isInitialized) {
            appState.beginAvatarCrop(uri)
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
        if (::appState.isInitialized) {
            appState.refreshPermissions(probeRoot = false)
            if (granted) appState.showNotice("系统通知已开启")
        }
    }

    private val multiPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { results ->
        if (::appState.isInitialized) {
            appState.refreshPermissions(probeRoot = false)
            val grantedCount = results.values.count { it }
            if (grantedCount > 0) {
                appState.showNotice("已授予 $grantedCount 项权限")
            }
        }
    }

    private val recordAudioPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val action = pendingAudioAction
        pendingAudioAction = null
        if (::appState.isInitialized) {
            appState.refreshPermissions(probeRoot = false)
        }
        if (granted) {
            action?.invoke()
        } else if (::appState.isInitialized) {
            appState.showNotice("需要麦克风权限才能使用语音输入与通话")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        val saved = savedAppearance(this)
        val initialDark = resolvedAppearanceDark(saved, systemAppearanceDark())
        lastBarDark = initialDark
        lastBarMode = saved
        SystemBars.prepare(this, saved)
        super.onCreate(savedInstanceState)
        SystemBars.apply(this, initialDark, saved)
        RuntimeLog.init(applicationContext)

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
        appState.onPickAvatar = {
            pickAvatarLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
        }
        appState.onRequestRuntimePermissions = { perms ->
            multiPermissionLauncher.launch(perms)
        }
        appState.onPickPhotosAction = {
            pickPhotosLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
        }
        appState.onPickDocumentsAction = {
            pickAttachmentLauncher.launch(arrayOf("application/pdf", "text/*", "application/json", "*/*"))
        }
        appState.onTakePhotoAction = {
            val launchCamera = {
                val dir = File(cacheDir, "composer-camera").apply { mkdirs() }
                val file = File(dir, "photo_${System.currentTimeMillis()}.jpg")
                pendingCameraFile = file
                val contentUri = FileProvider.getUriForFile(this, "${packageName}.composer-camera", file)
                takePhotoLauncher.launch(contentUri)
            }
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                launchCamera()
            } else {
                pendingCameraAction = launchCamera
                cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
            }
        }
        appState.onPickAttachmentAction = {
            appState.showAttachSheet = true
        }
        appState.bootstrap()
        dispatchIncomingIntent(intent)

        setContent {
            WeftAppRoot(
                state = appState,
                onPickAttachment = {
                    appState.showAttachSheet = true
                },
                onVoiceInput = { appState.startVoiceCall() },
                onShareDiagnostics = { RunDiagnostics.share(this) },
                onApplySystemBars = { dark, modeKey ->
                    lastBarDark = dark
                    lastBarMode = modeKey
                    SystemBars.apply(this, dark, modeKey)
                },
                onMoveToBackground = { moveTaskToBack(true) },
                onExitApp = { finish() },
            )
        }
    }

    override fun onResume() {
        super.onResume()
        SystemBars.apply(this, lastBarDark, lastBarMode)
        FloatingCapsuleService.setAppInForeground(true)
        if (::appState.isInitialized) {
            appState.onAppResumed()
        }
    }

    override fun onPause() {
        FloatingCapsuleService.setAppInForeground(false)
        if (::appState.isInitialized && appState.persistentFloatingOrbEnabled &&
            com.memoweft.weftmate.mobile.core.PermissionsCenter.hasOverlayPermission(this)
        ) {
            FloatingCapsuleService.show(this, expanded = false)
        }
        super.onPause()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (::appState.isInitialized) {
            dispatchIncomingIntent(intent)
        }
    }

    private fun dispatchIncomingIntent(intent: Intent?) {
        if (intent == null) return
        val widgetAction = intent.getStringExtra(WeftWidgetUpdater.EXTRA_WIDGET_ACTION)
        if (!widgetAction.isNullOrBlank()) {
            appState.handleWidgetAction(widgetAction)
            intent.removeExtra(WeftWidgetUpdater.EXTRA_WIDGET_ACTION)
            return
        }
        when (intent.action) {
            Intent.ACTION_SEND -> {
                val text = intent.getStringExtra(Intent.EXTRA_TEXT)
                val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
                val combined = listOfNotNull(
                    subject?.takeIf { it.isNotBlank() },
                    text?.takeIf { it.isNotBlank() },
                ).joinToString("\n")
                val streamUri = readStreamUri(intent)
                val staged = listOfNotNull(streamUri).mapNotNull { stageSharedUriToCache(it) }
                intent.action = null
                intent.removeExtra(Intent.EXTRA_TEXT)
                intent.removeExtra(Intent.EXTRA_SUBJECT)
                intent.removeExtra(Intent.EXTRA_STREAM)
                appState.handleIncomingShare(
                    sharedText = combined.ifBlank { null },
                    sharedUris = staged,
                )
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val text = intent.getStringExtra(Intent.EXTRA_TEXT)
                val uris = readMultipleStreamUris(intent).distinct().mapNotNull { stageSharedUriToCache(it) }
                intent.action = null
                intent.removeExtra(Intent.EXTRA_TEXT)
                intent.removeExtra(Intent.EXTRA_STREAM)
                appState.handleIncomingShare(sharedText = text, sharedUris = uris)
            }
            else -> appState.handleNotificationIntent(intent)
        }
    }

    @Suppress("DEPRECATION")
    private fun readStreamUri(intent: Intent): Uri? =
        if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        else intent.getParcelableExtra(Intent.EXTRA_STREAM)

    @Suppress("DEPRECATION")
    private fun readMultipleStreamUris(intent: Intent): List<Uri> =
        if (Build.VERSION.SDK_INT >= 33) {
            intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
        } else {
            intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
        }

    /**
     * Immediately copies an incoming ACTION_SEND content:// URI into app cache while
     * the Intent's temporary read grant is alive, preserving filename & extension.
     */
    private fun stageSharedUriToCache(uri: Uri): Uri? = runCatching {
        val dir = File(cacheDir, "shared-incoming").apply { mkdirs() }
        // Prune old staged files (> 30 min)
        val cutoff = System.currentTimeMillis() - 30 * 60_000L
        dir.listFiles()?.forEach { if (it.lastModified() < cutoff) it.delete() }

        var displayName = ""
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) displayName = c.getString(0).orEmpty()
        }
        val mime = contentResolver.getType(uri).orEmpty()
        val extFromMime = when {
            mime.contains("png") -> ".png"
            mime.contains("webp") -> ".webp"
            mime.contains("pdf") -> ".pdf"
            mime.contains("jpeg") || mime.contains("jpg") -> ".jpg"
            else -> ""
        }
        val safeName = displayName
            .replace(Regex("""[^A-Za-z0-9._\-\u4e00-\u9fa5]"""), "_")
            .trim('_')
            .take(64)
            .ifBlank { "shared_${System.currentTimeMillis()}$extFromMime" }
        val finalName = if (safeName.contains('.') || extFromMime.isEmpty()) safeName else safeName + extFromMime
        val target = File(dir, "${UUID.randomUUID().toString().take(8)}_$finalName")
        contentResolver.openInputStream(uri)?.use { input ->
            target.outputStream().use { output -> input.copyTo(output) }
        } ?: return null
        if (target.length() <= 0L) {
            target.delete()
            return null
        }
        Uri.fromFile(target)
    }.onFailure {
        RuntimeLog.e("Share", "暂存分享文件失败", it)
    }.getOrNull()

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
