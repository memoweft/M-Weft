package com.memoweft.weftmate.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.systemGestureExclusion
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import kotlinx.coroutines.launch
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.ui.res.painterResource
import com.memoweft.weftmate.mobile.R
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.memoweft.weftmate.mobile.core.AppTab
import com.memoweft.weftmate.mobile.core.WeftAppState
import com.memoweft.weftmate.mobile.ui.chat.ChatDrawerSheet
import com.memoweft.weftmate.mobile.ui.chat.ChatScreen
import com.memoweft.weftmate.mobile.ui.chat.VoiceCallOverlay
import com.memoweft.weftmate.mobile.ui.chat.VoiceGestureOverlay
import com.memoweft.weftmate.mobile.ui.chat.VoiceImportNameDialog
import com.memoweft.weftmate.mobile.ui.chat.VoiceModelDownloadDialog
import com.memoweft.weftmate.mobile.ui.components.AvatarCropperOverlay
import com.memoweft.weftmate.mobile.ui.components.ImageViewerAndAnnotatorOverlay
import com.memoweft.weftmate.mobile.ui.components.WeftNoticeToast
import com.memoweft.weftmate.mobile.ui.memory.MemoryScreen
import com.memoweft.weftmate.mobile.ui.settings.SettingsScreen
import com.memoweft.weftmate.mobile.ui.sheets.AddModelServiceBottomSheet
import com.memoweft.weftmate.mobile.ui.sheets.ConnectComputerBottomSheet
import com.memoweft.weftmate.mobile.ui.sheets.ModelPickerBottomSheet
import com.memoweft.weftmate.mobile.ui.tabs.DevicesScreen
import com.memoweft.weftmate.mobile.ui.tabs.FeedScreen
import com.memoweft.weftmate.mobile.ui.tabs.GoalsScreen
import com.memoweft.weftmate.mobile.ui.tabs.HealthScreen
import com.memoweft.weftmate.mobile.ui.tabs.LibraryScreen
import com.memoweft.weftmate.mobile.ui.theme.WeftTheme

/**
 * Single-focus AI Agent navigation architecture (inspired by modern Agent apps & M-Weft v2):
 * - Full-screen Chat is the home canvas (no bottom 5-tab bar clutter).
 * - Unified slide-out Agent Drawer holds Feed / Goals / Library / Conversation History / Account & Settings.
 * - Secondary pages open full-screen with crisp Back navigation returning to Chat.
 */
@Composable
fun WeftAppRoot(
    state: WeftAppState,
    onPickAttachment: () -> Unit,
    onVoiceInput: () -> Unit,
    onShareDiagnostics: () -> Unit,
    onApplySystemBars: (Boolean, String) -> Unit,
    onMoveToBackground: () -> Unit = {},
    onExitApp: () -> Unit = {},
) {
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current
    var lastBackPressAt by remember { mutableLongStateOf(0L) }
    var memoryLookDarkOverride by remember { mutableStateOf<Boolean?>(null) }

    val effectiveSystemBarDark = if (state.currentTab == AppTab.Memory) {
        memoryLookDarkOverride ?: state.isDark
    } else {
        state.isDark
    }

    LaunchedEffect(effectiveSystemBarDark, state.appearanceMode) {
        onApplySystemBars(effectiveSystemBarDark, state.appearanceMode.key)
    }

    // Dismiss IME cleanly whenever a drawer, overlay, sheet, or tab switch happens
    LaunchedEffect(
        state.drawerOpen,
        state.voiceCallActive,
        state.voiceBarActive,
        state.currentTab,
        state.showModelSheet,
        state.showAddServiceSheet,
        state.showConnectSheet,
        state.showAttachSheet,
    ) {
        focusManager.clearFocus(force = true)
        keyboardController?.hide()
    }

    WeftTheme(dark = state.isDark, fontSize = state.fontSize) {
        val scheme = MaterialTheme.colorScheme

        BackHandler(enabled = true) {
            when {
                state.pendingAvatarCropUri != null -> state.cancelAvatarCrop()
                state.viewingImagePath != null -> state.closeImageViewer()
                state.showExitConfirmDialog -> state.showExitConfirmDialog = false
                state.showUpdateDialog -> state.dismissAppUpdateDialog()
                state.showVoiceDownloadDialog -> state.showVoiceDownloadDialog = false
                state.showVoiceImportDialog -> state.showVoiceImportDialog = false
                state.showModelSheet -> state.showModelSheet = false
                state.showAddServiceSheet -> state.showAddServiceSheet = false
                state.showConnectSheet -> state.showConnectSheet = false
                state.showAttachSheet -> state.showAttachSheet = false
                state.voiceCallActive -> state.endVoiceCall()
                state.voiceBarActive -> state.cancelVoiceBar()
                state.drawerOpen -> state.drawerOpen = false
                state.settingsPage.isNotBlank() -> state.closeSettingsPage()
                state.currentTab != AppTab.Chat -> state.currentTab = AppTab.Chat
                state.hasLocalBackgroundWork -> state.showExitConfirmDialog = true
                else -> {
                    val now = System.currentTimeMillis()
                    if (now - lastBackPressAt <= 2_000L) {
                        onExitApp()
                    } else {
                        lastBackPressAt = now
                        state.showNotice("再按一次返回退出 M-Weft")
                    }
                }
            }
        }

        val density = LocalDensity.current
        val animScope = rememberCoroutineScope()
        val drawerWidthPx = with(density) { 312.dp.toPx() }
        val drawerProgress = remember { Animatable(if (state.drawerOpen) 1f else 0f) }
        val backSwipeThresholdPx = with(density) { 56.dp.toPx() }
        val leftExclusionWidthPx = with(density) { 36.dp.toPx() }
        val drawerSpring = remember {
            spring<Float>(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = 460f)
        }

        LaunchedEffect(state.drawerOpen) {
            val target = if (state.drawerOpen) 1f else 0f
            if (kotlin.math.abs(drawerProgress.value - target) > 0.001f) {
                drawerProgress.animateTo(target, drawerSpring)
            }
        }

        val overlaysBlockingGestures = state.voiceCallActive || state.voiceBarActive ||
            state.pendingAvatarCropUri != null || state.viewingImagePath != null

        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(scheme.background)
                .then(
                    if (state.currentTab == AppTab.Chat && !state.drawerOpen && !overlaysBlockingGestures) {
                        Modifier.systemGestureExclusion { coords ->
                            val h = coords.size.height.toFloat()
                            val bandHeight = with(density) { 196.dp.toPx() }.coerceAtMost(h * 0.5f)
                            val top = (h - bandHeight) * 0.55f
                            Rect(0f, top, leftExclusionWidthPx, top + bandHeight)
                        }
                    } else {
                        Modifier
                    },
                )
                .pointerInput(state.currentTab, state.drawerOpen, state.settingsPage, overlaysBlockingGestures) {
                    // Disable root horizontal swipe-back on 3D Memory Star-Sphere so 360° touch rotation never conflicts!
                    if (overlaysBlockingGestures || (state.currentTab == AppTab.Memory && !state.drawerOpen)) return@pointerInput
                    var totalDx = 0f
                    var triggered = false
                    var draggingDrawer = false
                    detectHorizontalDragGestures(
                        onDragStart = {
                            totalDx = 0f
                            triggered = false
                            draggingDrawer = state.drawerOpen || state.currentTab == AppTab.Chat
                        },
                        onDragEnd = {
                            if (draggingDrawer) {
                                val open = if (state.drawerOpen) {
                                    drawerProgress.value > 0.78f
                                } else {
                                    drawerProgress.value > 0.22f
                                }
                                state.drawerOpen = open
                                animScope.launch {
                                    drawerProgress.animateTo(if (open) 1f else 0f, drawerSpring)
                                }
                            }
                            totalDx = 0f
                            triggered = false
                            draggingDrawer = false
                        },
                        onDragCancel = {
                            if (draggingDrawer) {
                                val target = if (state.drawerOpen) 1f else 0f
                                animScope.launch { drawerProgress.animateTo(target, drawerSpring) }
                            }
                            totalDx = 0f
                            triggered = false
                            draggingDrawer = false
                        },
                        onHorizontalDrag = { _, dragAmount ->
                            totalDx += dragAmount
                            if (draggingDrawer) {
                                // Live 1:1 finger-following drawer drag (scrim fades in place, only panel translates)
                                val next = (drawerProgress.value + dragAmount / drawerWidthPx).coerceIn(0f, 1f)
                                animScope.launch { drawerProgress.snapTo(next) }
                            } else if (!triggered && totalDx >= backSwipeThresholdPx) {
                                triggered = true
                                if (state.settingsPage.isNotBlank()) {
                                    state.closeSettingsPage()
                                } else {
                                    state.currentTab = AppTab.Chat
                                }
                            }
                        },
                    )
                },
        ) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .graphicsLayer {
                        // Subtle native parallax shift as the drawer slides over from the left
                        translationX = drawerWidthPx * 0.14f * drawerProgress.value
                    },
            ) {
                AnimatedContent(
                    targetState = state.currentTab,
                    transitionSpec = {
                        val enteringSecondary = targetState != AppTab.Chat && initialState == AppTab.Chat
                        val returningHome = targetState == AppTab.Chat && initialState != AppTab.Chat
                        when {
                            enteringSecondary -> (
                                slideInHorizontally(tween(240, easing = FastOutSlowInEasing)) { it / 4 } +
                                    fadeIn(tween(200))
                                ) togetherWith (
                                slideOutHorizontally(tween(220, easing = FastOutSlowInEasing)) { -it / 10 } +
                                    fadeOut(tween(150))
                                )
                            returningHome -> (
                                slideInHorizontally(tween(240, easing = FastOutSlowInEasing)) { -it / 10 } +
                                    fadeIn(tween(200))
                                ) togetherWith (
                                slideOutHorizontally(tween(220, easing = FastOutSlowInEasing)) { it / 4 } +
                                    fadeOut(tween(160))
                                )
                            else -> fadeIn(tween(180)) togetherWith fadeOut(tween(140))
                        }
                    },
                    modifier = Modifier.fillMaxSize(),
                    label = "page-switch",
                ) { tab ->
                    when (tab) {
                        AppTab.Chat -> ChatScreen(
                            state = state,
                            onPickAttachment = onPickAttachment,
                            onVoiceInput = onVoiceInput,
                        )
                        AppTab.Memory -> MemoryScreen(
                            state = state,
                            onBack = { state.currentTab = AppTab.Chat },
                            onLookDarkChanged = { memoryLookDarkOverride = it },
                        )
                        AppTab.Devices -> DevicesScreen(
                            state = state,
                            onBack = { state.currentTab = AppTab.Chat },
                        )
                        AppTab.Health -> HealthScreen(
                            state = state,
                            onBack = { state.currentTab = AppTab.Chat },
                        )
                        AppTab.Feed -> FeedScreen(
                            state = state,
                            onBack = { state.currentTab = AppTab.Chat },
                        )
                        AppTab.Goals -> GoalsScreen(
                            state = state,
                            onBack = { state.currentTab = AppTab.Chat },
                        )
                        AppTab.Library -> LibraryScreen(
                            state = state,
                            onBack = { state.currentTab = AppTab.Chat },
                        )
                        AppTab.Settings -> SettingsScreen(
                            state = state,
                            onShareDiagnostics = onShareDiagnostics,
                            onBack = { state.currentTab = AppTab.Chat },
                        )
                    }
                }
            }

            // Separated Scrim (pure fade in place, zero sliding!) + Independent Sliding Drawer Panel
            if (drawerProgress.value > 0.002f || state.drawerOpen) {
                val scrimInteraction = remember { MutableInteractionSource() }
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(scheme.scrim.copy(alpha = 0.42f * drawerProgress.value))
                        .clickable(
                            interactionSource = scrimInteraction,
                            indication = null,
                        ) {
                            focusManager.clearFocus(force = true)
                            keyboardController?.hide()
                            state.drawerOpen = false
                        },
                )
                Box(
                    modifier = Modifier
                        .fillMaxHeight()
                        .graphicsLayer {
                            translationX = -drawerWidthPx * (1f - drawerProgress.value)
                        },
                ) {
                    ChatDrawerSheet(state = state, onClose = { state.drawerOpen = false })
                }
            }

            if (state.showModelSheet) {
                ModelPickerBottomSheet(state = state, onDismiss = { state.showModelSheet = false })
            }

            if (state.showAddServiceSheet) {
                AddModelServiceBottomSheet(state = state, onDismiss = { state.showAddServiceSheet = false })
            }

            if (state.showConnectSheet) {
                ConnectComputerBottomSheet(state = state, onDismiss = { state.showConnectSheet = false })
            }

            if (state.showAttachSheet) {
                AttachmentPickerBottomSheet(
                    onDismiss = { state.showAttachSheet = false },
                    onPickPhotos = {
                        state.showAttachSheet = false
                        state.onPickPhotosAction?.invoke()
                    },
                    onTakePhoto = {
                        state.showAttachSheet = false
                        state.onTakePhotoAction?.invoke()
                    },
                    onPickDocuments = {
                        state.showAttachSheet = false
                        state.onPickDocumentsAction?.invoke()
                    },
                )
            }

            VoiceGestureOverlay(state = state)
            VoiceCallOverlay(state = state)

            AnimatedVisibility(
                visible = state.pendingAvatarCropUri != null,
                enter = fadeIn(tween(180)),
                exit = fadeOut(tween(150)),
            ) {
                state.pendingAvatarCropUri?.let { cropUri ->
                    AvatarCropperOverlay(
                        uri = cropUri,
                        onCancel = { state.cancelAvatarCrop() },
                        onConfirm = { bmp -> state.commitCroppedAvatar(bmp) },
                    )
                }
            }

            AnimatedVisibility(
                visible = state.viewingImagePath != null,
                enter = fadeIn(tween(180)),
                exit = fadeOut(tween(150)),
            ) {
                state.viewingImagePath?.let { path ->
                    ImageViewerAndAnnotatorOverlay(
                        imagePath = path,
                        title = state.viewingImageTitle,
                        startInEditMode = state.viewingImageStartEdit,
                        onDismiss = { state.closeImageViewer() },
                        onSendAnnotated = { uri -> state.attachAnnotatedImage(uri) },
                    )
                }
            }

            if (state.showVoiceDownloadDialog) {
                VoiceModelDownloadDialog(
                    state = state,
                    onDismiss = { state.showVoiceDownloadDialog = false },
                )
            }

            if (state.showVoiceImportDialog && state.pendingVoiceImportBytes != null) {
                VoiceImportNameDialog(state = state)
            }

            if (state.showUpdateDialog && state.availableUpdate != null) {
                AppUpdateDialog(state = state)
            }

            if (state.showExitConfirmDialog) {
                AlertDialog(
                    onDismissRequest = { state.showExitConfirmDialog = false },
                    title = {
                        Text(
                            text = "手机端任务正在运行",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                        )
                    },
                    text = {
                        Text(
                            text = "手机本地有正在进行的对话、语音通话、更新下载或后台保活服务。你可以切至后台继续，或停止手机本地任务后退出（电脑上正在运行的任务不会受影响）。",
                            style = MaterialTheme.typography.bodyMedium,
                            color = scheme.onSurfaceVariant,
                        )
                    },
                    confirmButton = {
                        Button(
                            onClick = {
                                state.showExitConfirmDialog = false
                                onMoveToBackground()
                            },
                        ) {
                            Text("后台继续运行")
                        }
                    },
                    dismissButton = {
                        TextButton(
                            onClick = {
                                state.stopAllAndPrepareExit()
                                onExitApp()
                            },
                        ) {
                            Text("停止并退出", color = scheme.error)
                        }
                    },
                )
            }

            state.noticeMessage?.let { message ->
                Box(
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .statusBarsPadding()
                        .padding(top = 12.dp),
                ) {
                    WeftNoticeToast(message = message)
                }
            }
        }
    }
}

@Composable
private fun AppUpdateDialog(state: WeftAppState) {
    val manifest = state.availableUpdate ?: return
    val scheme = MaterialTheme.colorScheme
    val sizeLabel = if (manifest.sizeBytes > 0L) {
        String.format(" · 约 %.1f MB", manifest.sizeBytes / (1024.0 * 1024.0))
    } else {
        ""
    }
    val readyToInstall = state.downloadedUpdateApk?.isFile == true

    AlertDialog(
        onDismissRequest = { state.dismissAppUpdateDialog() },
        title = {
            Text(
                text = "发现新版本 v${manifest.versionName} (#${manifest.versionCode})",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = manifest.notes.ifBlank { "包含最新界面优化与问题修复。" } + sizeLabel,
                    style = MaterialTheme.typography.bodyMedium,
                    color = scheme.onSurfaceVariant,
                )
                if (state.updateDownloadBusy) {
                    LinearProgressIndicator(
                        progress = { state.updateDownloadProgress.coerceIn(0f, 1f) },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(6.dp)
                            .clip(RoundedCornerShape(999.dp)),
                    )
                    Text(
                        text = state.updateDownloadLabel.ifBlank { "准备下载…" },
                        style = MaterialTheme.typography.bodySmall,
                        color = scheme.secondary,
                    )
                }
                if (state.updateError.isNotBlank()) {
                    Text(
                        text = state.updateError,
                        style = MaterialTheme.typography.bodySmall,
                        color = scheme.error,
                    )
                }
            }
        },
        confirmButton = {
            if (state.updateDownloadBusy) {
                OutlinedButton(onClick = { state.cancelAppUpdateDownload() }) {
                    Text("取消下载")
                }
            } else if (readyToInstall) {
                Button(onClick = { state.installDownloadedUpdate() }) {
                    Text("立即安装")
                }
            } else {
                Button(onClick = { state.startAppUpdateDownload() }) {
                    Text(if (state.updateError.isNotBlank()) "重试下载" else "立即更新")
                }
            }
        },
        dismissButton = {
            if (!state.updateDownloadBusy) {
                TextButton(onClick = { state.dismissAppUpdateDialog() }) {
                    Text("稍后再说")
                }
            }
        },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AttachmentPickerBottomSheet(
    onDismiss: () -> Unit,
    onPickPhotos: () -> Unit,
    onTakePhoto: () -> Unit,
    onPickDocuments: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = scheme.surface,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 20.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = "添加内容",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                AttachTile(
                    iconRes = R.drawable.wm_image,
                    label = "相册选图",
                    hint = "原生网格 · 多选",
                    accent = true,
                    modifier = Modifier.weight(1f),
                    onClick = onPickPhotos,
                )
                AttachTile(
                    iconRes = R.drawable.wm_camera,
                    label = "直接拍照",
                    hint = "拍完即发送",
                    accent = false,
                    modifier = Modifier.weight(1f),
                    onClick = onTakePhoto,
                )
                AttachTile(
                    iconRes = R.drawable.wm_file,
                    label = "选取文件",
                    hint = "PDF / 文档",
                    accent = false,
                    modifier = Modifier.weight(1f),
                    onClick = onPickDocuments,
                )
            }
            Spacer(Modifier.height(10.dp))
        }
    }
}

@Composable
private fun AttachTile(
    iconRes: Int,
    label: String,
    hint: String,
    accent: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    Surface(
        modifier = modifier
            .clip(RoundedCornerShape(18.dp))
            .clickable(onClick = onClick),
        shape = RoundedCornerShape(18.dp),
        color = if (accent) scheme.secondaryContainer else scheme.surfaceVariant,
        border = BorderStroke(
            1.dp,
            if (accent) scheme.secondary.copy(alpha = 0.25f) else scheme.outlineVariant,
        ),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                painter = painterResource(iconRes),
                contentDescription = label,
                modifier = Modifier.size(24.dp),
                tint = if (accent) scheme.secondary else scheme.onSurface,
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.SemiBold,
                color = scheme.onSurface,
            )
            Text(
                text = hint,
                style = MaterialTheme.typography.labelSmall,
                color = scheme.onSurfaceVariant,
            )
        }
    }
}
