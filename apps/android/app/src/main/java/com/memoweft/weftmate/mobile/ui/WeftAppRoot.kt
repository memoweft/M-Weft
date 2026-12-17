package com.memoweft.weftmate.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.systemGestureExclusion
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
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
import com.memoweft.weftmate.mobile.ui.components.WeftNoticeToast
import com.memoweft.weftmate.mobile.ui.settings.SettingsScreen
import com.memoweft.weftmate.mobile.ui.sheets.AddModelServiceBottomSheet
import com.memoweft.weftmate.mobile.ui.sheets.ConnectComputerBottomSheet
import com.memoweft.weftmate.mobile.ui.sheets.ModelPickerBottomSheet
import com.memoweft.weftmate.mobile.ui.tabs.FeedScreen
import com.memoweft.weftmate.mobile.ui.tabs.GoalsScreen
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

    LaunchedEffect(state.isDark, state.appearanceMode) {
        onApplySystemBars(state.isDark, state.appearanceMode.key)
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
    ) {
        focusManager.clearFocus(force = true)
        keyboardController?.hide()
    }

    WeftTheme(dark = state.isDark, fontSize = state.fontSize) {
        val scheme = MaterialTheme.colorScheme

        BackHandler(enabled = true) {
            when {
                state.showExitConfirmDialog -> state.showExitConfirmDialog = false
                state.showUpdateDialog -> state.dismissAppUpdateDialog()
                state.showVoiceDownloadDialog -> state.showVoiceDownloadDialog = false
                state.showVoiceImportDialog -> state.showVoiceImportDialog = false
                state.showModelSheet -> state.showModelSheet = false
                state.showAddServiceSheet -> state.showAddServiceSheet = false
                state.showConnectSheet -> state.showConnectSheet = false
                state.voiceCallActive -> state.endVoiceCall()
                state.voiceBarActive -> state.cancelVoiceBar()
                state.drawerOpen -> state.drawerOpen = false
                state.settingsPage.isNotBlank() -> state.closeSettingsPage()
                state.currentTab != AppTab.Chat -> state.currentTab = AppTab.Chat
                state.hasActiveBackgroundWork -> state.showExitConfirmDialog = true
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
        val openDrawerThresholdPx = with(density) { 48.dp.toPx() }
        val backSwipeThresholdPx = with(density) { 56.dp.toPx() }
        val leftExclusionWidthPx = with(density) { 36.dp.toPx() }

        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(scheme.background)
                .then(
                    if (state.currentTab == AppTab.Chat && !state.drawerOpen && !state.voiceCallActive && !state.voiceBarActive) {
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
                .pointerInput(state.currentTab, state.drawerOpen, state.settingsPage, state.voiceCallActive, state.voiceBarActive) {
                    if (state.voiceCallActive || state.voiceBarActive) return@pointerInput
                    var totalDx = 0f
                    var triggered = false
                    detectHorizontalDragGestures(
                        onDragStart = {
                            totalDx = 0f
                            triggered = false
                        },
                        onDragEnd = {
                            totalDx = 0f
                            triggered = false
                        },
                        onDragCancel = {
                            totalDx = 0f
                            triggered = false
                        },
                        onHorizontalDrag = { _, dragAmount ->
                            totalDx += dragAmount
                            if (triggered) return@detectHorizontalDragGestures
                            if (state.drawerOpen) {
                                if (totalDx <= -openDrawerThresholdPx) {
                                    triggered = true
                                    state.drawerOpen = false
                                }
                            } else if (state.currentTab == AppTab.Chat) {
                                if (totalDx >= openDrawerThresholdPx) {
                                    triggered = true
                                    state.drawerOpen = true
                                }
                            } else if (totalDx >= backSwipeThresholdPx) {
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
                    .statusBarsPadding()
                    .navigationBarsPadding()
                    .imePadding(),
            ) {
                AnimatedContent(
                    targetState = state.currentTab,
                    transitionSpec = {
                        fadeIn(tween(150)) togetherWith fadeOut(tween(120))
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

            AnimatedVisibility(
                visible = state.drawerOpen,
                enter = fadeIn(tween(150)) + slideInHorizontally(tween(180)) { -it / 3 },
                exit = fadeOut(tween(120)) + slideOutHorizontally(tween(150)) { -it / 3 },
            ) {
                ChatDrawerSheet(state = state, onClose = { state.drawerOpen = false })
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

            VoiceGestureOverlay(state = state)
            VoiceCallOverlay(state = state)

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
                            text = "后台任务正在运行",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                        )
                    },
                    text = {
                        Text(
                            text = "M-Weft 当前有进行中的对话、语音或后台保活服务。你可以退至后台继续运行，或停止后退出。",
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
