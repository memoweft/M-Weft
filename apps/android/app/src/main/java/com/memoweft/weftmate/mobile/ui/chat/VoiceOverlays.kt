package com.memoweft.weftmate.mobile.ui.chat

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.scale
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.memoweft.weftmate.mobile.R
import com.memoweft.weftmate.mobile.core.EDGE_VOICE_SPEAKERS
import com.memoweft.weftmate.mobile.core.LOCAL_VOICE_SPEAKERS
import com.memoweft.weftmate.mobile.core.TimelineRow
import com.memoweft.weftmate.mobile.core.VoiceBarZone
import com.memoweft.weftmate.mobile.core.VoiceCallPhase
import com.memoweft.weftmate.mobile.core.AppTab
import com.memoweft.weftmate.mobile.core.VoiceTtsMode
import com.memoweft.weftmate.mobile.core.WeftAppState
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.sin

/**
 * Mode 1: Hold-to-talk animated voice bar overlay.
 * - Release in center: send immediately
 * - Slide up-left: convert speech to editable text in composer
 * - Slide up-right: cancel recording
 */
@Composable
fun VoiceGestureOverlay(
    state: WeftAppState,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    val zone = state.voiceBarZone
    val toTextSelected = zone == VoiceBarZone.ToText
    val cancelSelected = zone == VoiceBarZone.Cancel
    val sendSelected = zone == VoiceBarZone.Send

    val toTextScale by animateFloatAsState(
        targetValue = if (toTextSelected) 1.22f else 1f,
        animationSpec = spring(stiffness = Spring.StiffnessMediumLow),
        label = "to-text-scale",
    )
    val cancelScale by animateFloatAsState(
        targetValue = if (cancelSelected) 1.22f else 1f,
        animationSpec = spring(stiffness = Spring.StiffnessMediumLow),
        label = "cancel-scale",
    )
    val barColor by animateColorAsState(
        targetValue = when (zone) {
            VoiceBarZone.Cancel -> scheme.error
            VoiceBarZone.ToText -> scheme.primary
            VoiceBarZone.Send -> scheme.secondary
        },
        animationSpec = tween(160),
        label = "voice-bar-color",
    )

    AnimatedVisibility(
        visible = state.voiceBarActive,
        enter = fadeIn(tween(140)) + slideInVertically(tween(180)) { it / 6 },
        exit = fadeOut(tween(120)) + slideOutVertically(tween(150)) { it / 6 },
        modifier = modifier.fillMaxSize(),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(
                    Brush.verticalGradient(
                        colors = listOf(
                            Color.Black.copy(alpha = 0.25f),
                            Color.Black.copy(alpha = 0.68f),
                            Color.Black.copy(alpha = 0.88f),
                        ),
                    ),
                )
                .navigationBarsPadding(),
        ) {
            Column(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 18.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                // Live Speech-to-Text Preview Bubble
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(22.dp),
                    color = when (zone) {
                        VoiceBarZone.Cancel -> scheme.errorContainer.copy(alpha = 0.94f)
                        VoiceBarZone.ToText -> scheme.primaryContainer.copy(alpha = 0.95f)
                        VoiceBarZone.Send -> scheme.surface.copy(alpha = 0.96f)
                    },
                    shadowElevation = 10.dp,
                ) {
                    Column(
                        modifier = Modifier.padding(horizontal = 20.dp, vertical = 18.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        if (state.voiceBarBusy) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(18.dp),
                                    strokeWidth = 2.dp,
                                    color = barColor,
                                )
                                Text(
                                    text = "正在完成离线识别…",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = scheme.onSurface,
                                )
                            }
                        } else {
                            Text(
                                text = state.voiceBarTranscript.ifBlank { "请说话，正在实时识别…" },
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = if (state.voiceBarTranscript.isNotBlank()) FontWeight.Medium else FontWeight.Normal,
                                color = when (zone) {
                                    VoiceBarZone.Cancel -> scheme.onErrorContainer
                                    VoiceBarZone.ToText -> scheme.onPrimaryContainer
                                    VoiceBarZone.Send -> if (state.voiceBarTranscript.isNotBlank()) scheme.onSurface else scheme.onSurfaceVariant
                                },
                                textAlign = TextAlign.Center,
                                maxLines = 4,
                                overflow = TextOverflow.Ellipsis,
                            )
                            LiveWaveformBars(
                                amplitude = state.voiceAmplitude,
                                barColor = barColor,
                                barCount = 19,
                                modifier = Modifier
                                    .fillMaxWidth(0.72f)
                                    .height(34.dp),
                            )
                        }
                    }
                }

                Spacer(Modifier.height(26.dp))

                // Directional Gesture Targets: Top-Left (To Text) & Top-Right (Cancel)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Surface(
                            modifier = Modifier
                                .size(64.dp)
                                .scale(toTextScale),
                            shape = CircleShape,
                            color = if (toTextSelected) scheme.primary else Color.White.copy(alpha = 0.16f),
                            border = BorderStroke(
                                1.5.dp,
                                if (toTextSelected) Color.White else Color.White.copy(alpha = 0.28f),
                            ),
                            shadowElevation = if (toTextSelected) 12.dp else 0.dp,
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Text(
                                    text = "文",
                                    fontSize = 22.sp,
                                    fontWeight = FontWeight.Bold,
                                    color = if (toTextSelected) scheme.onPrimary else Color.White,
                                )
                            }
                        }
                        Text(
                            text = if (toTextSelected) "松开转为文字" else "左上滑转文字",
                            style = MaterialTheme.typography.labelMedium,
                            color = if (toTextSelected) Color.White else Color.White.copy(alpha = 0.72f),
                            fontWeight = if (toTextSelected) FontWeight.SemiBold else FontWeight.Normal,
                        )
                    }

                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Surface(
                            modifier = Modifier
                                .size(64.dp)
                                .scale(cancelScale),
                            shape = CircleShape,
                            color = if (cancelSelected) scheme.error else Color.White.copy(alpha = 0.16f),
                            border = BorderStroke(
                                1.5.dp,
                                if (cancelSelected) Color.White else Color.White.copy(alpha = 0.28f),
                            ),
                            shadowElevation = if (cancelSelected) 12.dp else 0.dp,
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Icon(
                                    painter = painterResource(R.drawable.wm_close),
                                    contentDescription = "取消",
                                    modifier = Modifier.size(26.dp),
                                    tint = if (cancelSelected) scheme.onError else Color.White,
                                )
                            }
                        }
                        Text(
                            text = if (cancelSelected) "松开取消发送" else "右上滑取消",
                            style = MaterialTheme.typography.labelMedium,
                            color = if (cancelSelected) Color(0xFFFF8A80) else Color.White.copy(alpha = 0.72f),
                            fontWeight = if (cancelSelected) FontWeight.SemiBold else FontWeight.Normal,
                        )
                    }
                }

                Spacer(Modifier.height(22.dp))

                // Bottom Active Voice Capsule Bar
                Surface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(58.dp),
                    shape = RoundedCornerShape(999.dp),
                    color = barColor,
                    shadowElevation = 8.dp,
                ) {
                    Row(
                        modifier = Modifier.fillMaxSize(),
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.wm_mic),
                            contentDescription = null,
                            modifier = Modifier.size(20.dp),
                            tint = Color.White,
                        )
                        Spacer(Modifier.width(10.dp))
                        Text(
                            text = when {
                                state.voiceBarBusy -> "正在识别…"
                                cancelSelected -> "松开取消"
                                toTextSelected -> "松开转为文字"
                                sendSelected -> "松开直接发送"
                                else -> "松开直接发送"
                            },
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = Color.White,
                        )
                    }
                }
            }
        }
    }
}

/**
 * Mode 2: Full-screen local/hybrid voice call interface — Weft Silk Ribbons (经纬丝带).
 * Follows the app's global Dark/Light theme seamlessly with quiet borderless flagship controls.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun VoiceCallOverlay(
    state: WeftAppState,
    modifier: Modifier = Modifier,
) {
    val phase = state.voiceCallPhase
    val dark = state.isDark
    var showVoiceSheet by remember { mutableStateOf(false) }
    var showTranscriptSheet by remember { mutableStateOf(false) }

    LaunchedEffect(state.voiceCallActive) {
        if (!state.voiceCallActive) {
            showVoiceSheet = false
            showTranscriptSheet = false
        }
    }

    val smoothAmp by animateFloatAsState(
        targetValue = state.voiceAmplitude.coerceIn(0f, 1f),
        animationSpec = tween(85, easing = FastOutSlowInEasing),
        label = "weft-amp",
    )

    // Refined Dark (星夜经纬) & Light (纸墨经纬) palette — zero wireframe borders
    val bgTop = if (dark) Color(0xFF090E1A) else Color(0xFFFBF9F4)
    val bgMid = if (dark) Color(0xFF060911) else Color(0xFFF5F2EA)
    val bgBottom = if (dark) Color(0xFF04060C) else Color(0xFFEEEAE0)
    val titleColor = if (dark) Color(0xFFF1F5F9) else Color(0xFF161922)
    val subColor = if (dark) Color(0xFF8B98AD) else Color(0xFF6B7280)
    val captionColor = if (dark) Color(0xFFF8FAFC).copy(alpha = 0.90f) else Color(0xFF1F2430)
    val tonalSurface = if (dark) Color.White.copy(alpha = 0.09f) else Color(0xFFE9E5DC)
    val invertedBg = if (dark) Color(0xFFF8FAFC) else Color(0xFF181A20)
    val invertedFg = if (dark) Color(0xFF0B0F19) else Color(0xFFFBF9F4)

    val phaseAccent by animateColorAsState(
        targetValue = when (phase) {
            VoiceCallPhase.Loading -> if (dark) Color(0xFF94A3B8) else Color(0xFF64748B)
            VoiceCallPhase.Listening -> if (dark) Color(0xFF94A3B8) else Color(0xFF64748B)
            VoiceCallPhase.Thinking -> if (dark) Color(0xFFC4B5FD) else Color(0xFF6D28D9)
            VoiceCallPhase.Speaking -> if (dark) Color(0xFF5EEAD4) else Color(0xFF0F766E)
            VoiceCallPhase.Muted -> if (dark) Color(0xFF64748B) else Color(0xFF9CA3AF)
        },
        animationSpec = tween(300),
        label = "vc-phase-accent",
    )

    val hangupColor = if (dark) Color(0xFFE5484D) else Color(0xFFDC3B3E)
    val muteSlashProgress by animateFloatAsState(
        targetValue = if (state.voiceCallMuted) 1f else 0f,
        animationSpec = tween(240, easing = FastOutSlowInEasing),
        label = "vc-mute-slash",
    )
    val muteScale = remember { Animatable(1f) }
    LaunchedEffect(state.voiceCallMuted) {
        if (state.voiceCallActive) {
            muteScale.animateTo(0.88f, tween(90))
            muteScale.animateTo(1.06f, spring(dampingRatio = 0.55f, stiffness = Spring.StiffnessMedium))
            muteScale.animateTo(1f, spring(stiffness = Spring.StiffnessMediumLow))
        }
    }
    val midScale = remember { Animatable(1f) }
    LaunchedEffect(state.voiceInterruptTick) {
        if (state.voiceInterruptTick > 0) {
            midScale.animateTo(0.88f, tween(80))
            midScale.animateTo(1.08f, spring(dampingRatio = 0.52f, stiffness = Spring.StiffnessMedium))
            midScale.animateTo(1f, spring(stiffness = Spring.StiffnessMediumLow))
        }
    }

    AnimatedVisibility(
        visible = state.voiceCallActive,
        enter = fadeIn(tween(300, easing = FastOutSlowInEasing)) +
            scaleIn(initialScale = 0.93f, animationSpec = tween(320, easing = FastOutSlowInEasing)) +
            slideInVertically(tween(320, easing = FastOutSlowInEasing)) { it / 16 },
        exit = fadeOut(tween(240, easing = FastOutSlowInEasing)) +
            scaleOut(targetScale = 0.95f, animationSpec = tween(240, easing = FastOutSlowInEasing)) +
            slideOutVertically(tween(240, easing = FastOutSlowInEasing)) { it / 18 },
        modifier = modifier.fillMaxSize(),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(
                    Brush.verticalGradient(
                        colors = listOf(bgTop, bgMid, bgBottom),
                    ),
                ),
        ) {
            // Full-screen seamless Weft Silk Ribbons layer (zero clipping edges)
            WeftSilkRibbonCanvas(
                phase = phase,
                amplitude = smoothAmp,
                dark = dark,
                interruptTick = state.voiceInterruptTick,
                modifier = Modifier.fillMaxSize(),
            )

            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .navigationBarsPadding(),
            ) {
                // Ultra-clean editorial top bar: quiet model name on left, subtle borderless voice selector on right
                Row(
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .fillMaxWidth()
                        .padding(horizontal = 24.dp, vertical = 18.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = state.selectedModel?.displayName ?: "WeftMate",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.Medium,
                        color = titleColor.copy(alpha = 0.86f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )

                    Spacer(Modifier.width(12.dp))

                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .clickable { showVoiceSheet = true }
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = state.voiceSpeakerShortLabel,
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.Medium,
                            color = subColor,
                            maxLines = 1,
                        )
                        Icon(
                            painter = painterResource(R.drawable.wm_down),
                            contentDescription = "选择音色",
                            modifier = Modifier.size(13.dp),
                            tint = subColor.copy(alpha = 0.75f),
                        )
                    }
                }

                // Center Stage: Invisible tap zone over ribbons + calm status & live captions
                Column(
                    modifier = Modifier
                        .align(Alignment.Center)
                        .fillMaxWidth()
                        .padding(bottom = 26.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(210.dp)
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                            ) {
                                if (phase == VoiceCallPhase.Speaking || phase == VoiceCallPhase.Thinking) {
                                    state.interruptVoiceCall()
                                } else if (phase == VoiceCallPhase.Muted) {
                                    state.toggleVoiceCallMute()
                                }
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        if (phase == VoiceCallPhase.Loading) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(26.dp),
                                color = titleColor.copy(alpha = 0.55f),
                                strokeWidth = 2.dp,
                            )
                        }
                    }

                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 32.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = when (phase) {
                                VoiceCallPhase.Loading -> "正在准备语音…"
                                VoiceCallPhase.Listening -> "聆听中"
                                VoiceCallPhase.Thinking -> "思考中…"
                                VoiceCallPhase.Speaking -> "${state.voiceSpeakerShortLabel}回复中"
                                VoiceCallPhase.Muted -> "已静音"
                            },
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.Normal,
                            letterSpacing = 0.6.sp,
                            color = phaseAccent,
                            textAlign = TextAlign.Center,
                        )

                        val primaryCaption = when {
                            phase == VoiceCallPhase.Speaking && state.voiceCallAiSubtitle.isNotBlank() -> state.voiceCallAiSubtitle
                            phase == VoiceCallPhase.Thinking && state.voiceCallAiSubtitle.isNotBlank() -> state.voiceCallAiSubtitle
                            phase == VoiceCallPhase.Thinking && state.voiceCallUserSubtitle.isNotBlank() -> state.voiceCallUserSubtitle
                            phase == VoiceCallPhase.Muted -> ""
                            state.voiceCallAiSubtitle.isNotBlank() -> state.voiceCallAiSubtitle
                            state.voiceCallUserSubtitle.isNotBlank() -> state.voiceCallUserSubtitle
                            else -> ""
                        }

                        TeleprompterCaptionBox(
                            text = primaryCaption,
                            isSpeaking = phase == VoiceCallPhase.Speaking,
                            speakProgress = state.voiceCallSpeakProgress,
                            textColor = captionColor,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(164.dp),
                        )
                    }
                }

                // Bottom Dock: Three clean borderless flagship circles + swipe-up gesture to reveal full chat messages
                val swipeThresholdPx = with(LocalDensity.current) { 44.dp.toPx() }
                Column(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .pointerInput(Unit) {
                            var dragSum = 0f
                            var opened = false
                            detectVerticalDragGestures(
                                onDragStart = {
                                    dragSum = 0f
                                    opened = false
                                },
                                onVerticalDrag = { _, dragAmount ->
                                    dragSum += dragAmount
                                    if (!opened && dragSum < -swipeThresholdPx) {
                                        opened = true
                                        showTranscriptSheet = true
                                    }
                                },
                            )
                        },
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    // Subtle swipe-up affordance indicator (tap or swipe up to view full messages)
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .clickable { showTranscriptSheet = true }
                            .padding(horizontal = 24.dp, vertical = 8.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            modifier = Modifier
                                .width(34.dp)
                                .height(3.5.dp)
                                .clip(RoundedCornerShape(999.dp))
                                .background(subColor.copy(alpha = 0.28f)),
                        )
                    }

                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 44.dp, end = 44.dp, top = 8.dp, bottom = 30.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                    // Left: Mute / Unmute (borderless tonal circle -> high-contrast inverted when muted)
                    val muteBg by animateColorAsState(
                        targetValue = if (state.voiceCallMuted) invertedBg else tonalSurface,
                        animationSpec = tween(220),
                        label = "vc-mute-bg",
                    )
                    val muteTint by animateColorAsState(
                        targetValue = if (state.voiceCallMuted) invertedFg else titleColor,
                        animationSpec = tween(220),
                        label = "vc-mute-tint",
                    )

                    Surface(
                        modifier = Modifier
                            .size(58.dp)
                            .scale(muteScale.value)
                            .clip(CircleShape)
                            .clickable { state.toggleVoiceCallMute() },
                        shape = CircleShape,
                        color = muteBg,
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                painter = painterResource(R.drawable.wm_mic),
                                contentDescription = if (state.voiceCallMuted) "取消静音" else "静音",
                                modifier = Modifier.size(22.dp),
                                tint = muteTint,
                            )
                            if (muteSlashProgress > 0.01f) {
                                Canvas(modifier = Modifier.size(26.dp)) {
                                    val pad = 4.dp.toPx()
                                    val start = Offset(pad, pad)
                                    val end = Offset(
                                        pad + (size.width - pad * 2f) * muteSlashProgress,
                                        pad + (size.height - pad * 2f) * muteSlashProgress,
                                    )
                                    drawLine(
                                        color = muteTint,
                                        start = start,
                                        end = end,
                                        strokeWidth = 2.2.dp.toPx(),
                                        cap = StrokeCap.Round,
                                    )
                                }
                            }
                        }
                    }

                    // Center: Morphing borderless circle — Transcript (chat) when listening, Stop (interrupt) when AI active
                    val canInterrupt = phase == VoiceCallPhase.Speaking || phase == VoiceCallPhase.Thinking
                    val midBg by animateColorAsState(
                        targetValue = if (canInterrupt) invertedBg else tonalSurface,
                        animationSpec = tween(220),
                        label = "vc-mid-bg",
                    )
                    val midTint by animateColorAsState(
                        targetValue = if (canInterrupt) invertedFg else titleColor,
                        animationSpec = tween(220),
                        label = "vc-mid-tint",
                    )

                    Surface(
                        modifier = Modifier
                            .size(58.dp)
                            .scale(midScale.value)
                            .clip(CircleShape)
                            .clickable {
                                if (canInterrupt) {
                                    state.interruptVoiceCall()
                                } else {
                                    showTranscriptSheet = true
                                }
                            },
                        shape = CircleShape,
                        color = midBg,
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            AnimatedContent(
                                targetState = canInterrupt,
                                transitionSpec = {
                                    (fadeIn(tween(200)) + scaleIn(initialScale = 0.78f, animationSpec = tween(200))) togetherWith
                                        (fadeOut(tween(140)) + scaleOut(targetScale = 0.78f, animationSpec = tween(140)))
                                },
                                label = "vc-mid-icon",
                            ) { interruptible ->
                                Icon(
                                    painter = painterResource(if (interruptible) R.drawable.wm_stop else R.drawable.wm_chat),
                                    contentDescription = if (interruptible) "打断" else "对话记录",
                                    modifier = Modifier.size(if (interruptible) 20.dp else 21.dp),
                                    tint = midTint,
                                )
                            }
                        }
                    }

                    // Right: Hang up (clean borderless crimson circle)
                    Surface(
                        modifier = Modifier
                            .size(58.dp)
                            .clip(CircleShape)
                            .clickable { state.endVoiceCall() },
                        shape = CircleShape,
                        color = hangupColor,
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                painter = painterResource(R.drawable.wm_close),
                                contentDescription = "挂断",
                                modifier = Modifier.size(22.dp),
                                tint = Color.White,
                            )
                        }
                    }
                }
                }
            }
        }

        if (showVoiceSheet) {
            VoiceCallSpeakerSheet(
                state = state,
                dark = dark,
                onDismiss = { showVoiceSheet = false },
            )
        }

        if (showTranscriptSheet) {
            VoiceCallTranscriptSheet(
                state = state,
                dark = dark,
                onDismiss = { showTranscriptSheet = false },
            )
        }
    }
}

/**
 * Full-bleed Weft Silk Ribbons (经纬丝带) Canvas animation.
 * Uses continuous frame clock with smooth spring-like damping so phase switches never jump.
 */
@Composable
private fun WeftSilkRibbonCanvas(
    phase: VoiceCallPhase,
    amplitude: Float,
    dark: Boolean,
    interruptTick: Int,
    modifier: Modifier = Modifier,
) {
    var timeSec by remember { mutableFloatStateOf(0f) }
    var phaseAccum by remember { mutableFloatStateOf(0f) }
    var animSpeed by remember { mutableFloatStateOf(1.5f) }
    var animAmp by remember { mutableFloatStateOf(1.0f) }
    var animBraid by remember { mutableFloatStateOf(0f) }
    var animDim by remember { mutableFloatStateOf(1.0f) }

    // Entrance horizontal bloom-in animation (0 -> 1 over 520ms)
    val enterReveal = remember { Animatable(0f) }
    LaunchedEffect(Unit) {
        enterReveal.animateTo(1f, tween(520, easing = FastOutSlowInEasing))
    }

    // Interrupt tactile shockwave pulse (1 -> 0 over 480ms)
    val interruptFlash = remember { Animatable(0f) }
    LaunchedEffect(interruptTick) {
        if (interruptTick > 0) {
            interruptFlash.snapTo(1f)
            interruptFlash.animateTo(0f, tween(480, easing = FastOutSlowInEasing))
        }
    }

    val targetSpeed by rememberUpdatedState(
        when (phase) {
            VoiceCallPhase.Loading -> 1.1f
            VoiceCallPhase.Listening -> 1.65f
            VoiceCallPhase.Thinking -> 3.05f
            VoiceCallPhase.Speaking -> 2.45f
            VoiceCallPhase.Muted -> 0.35f
        },
    )
    val targetAmp by rememberUpdatedState(
        when (phase) {
            VoiceCallPhase.Loading -> 0.45f
            VoiceCallPhase.Listening -> 0.85f + amplitude * 1.15f
            VoiceCallPhase.Thinking -> 0.36f
            VoiceCallPhase.Speaking -> 1.10f + amplitude * 0.95f
            VoiceCallPhase.Muted -> 0.08f
        },
    )
    val targetBraid by rememberUpdatedState(
        when (phase) {
            VoiceCallPhase.Thinking -> 0.90f
            VoiceCallPhase.Muted -> 0.70f
            else -> 0f
        },
    )
    val targetDim by rememberUpdatedState(
        when (phase) {
            VoiceCallPhase.Muted -> 0.38f
            VoiceCallPhase.Loading -> 0.65f
            else -> 1.0f
        },
    )

    LaunchedEffect(Unit) {
        var lastNanos = 0L
        while (true) {
            withFrameNanos { now ->
                val dt = if (lastNanos == 0L) 0.016f else ((now - lastNanos) / 1_000_000_000f).coerceIn(0.001f, 0.05f)
                lastNanos = now
                val k = (dt * 6.5f).coerceIn(0.04f, 0.25f)
                animSpeed += (targetSpeed - animSpeed) * k
                animAmp += (targetAmp - animAmp) * k
                animBraid += (targetBraid - animBraid) * k
                animDim += (targetDim - animDim) * k
                timeSec += dt
                phaseAccum += dt * animSpeed
            }
        }
    }

    val targetPalette = remember(phase, dark) {
        if (dark) {
            when (phase) {
                VoiceCallPhase.Thinking -> listOf(
                    Color(0xFFA78BFA),
                    Color(0xFF818CF8),
                    Color(0xFF38BDF8),
                    Color(0xFFC4B5FD),
                    Color(0xFF6366F1),
                )
                VoiceCallPhase.Speaking -> listOf(
                    Color(0xFF2DD4BF),
                    Color(0xFF38BDF8),
                    Color(0xFFA78BFA),
                    Color(0xFF5EEAD4),
                    Color(0xFF60A5FA),
                )
                VoiceCallPhase.Muted, VoiceCallPhase.Loading -> listOf(
                    Color(0xFF64748B),
                    Color(0xFF475569),
                    Color(0xFF94A3B8),
                    Color(0xFF475569),
                    Color(0xFF64748B),
                )
                VoiceCallPhase.Listening -> listOf(
                    Color(0xFF38BDF8),
                    Color(0xFF60A5FA),
                    Color(0xFF818CF8),
                    Color(0xFF22D3EE),
                    Color(0xFF93C5FD),
                )
            }
        } else {
            when (phase) {
                VoiceCallPhase.Thinking -> listOf(
                    Color(0xFF6D28D9),
                    Color(0xFF4F46E5),
                    Color(0xFF2563EB),
                    Color(0xFF7C3AED),
                    Color(0xFF4338CA),
                )
                VoiceCallPhase.Speaking -> listOf(
                    Color(0xFF0F766E),
                    Color(0xFF0284C7),
                    Color(0xFF4F46E5),
                    Color(0xFF0D9488),
                    Color(0xFF2563EB),
                )
                VoiceCallPhase.Muted, VoiceCallPhase.Loading -> listOf(
                    Color(0xFF94A3B8),
                    Color(0xFF64748B),
                    Color(0xFF94A3B8),
                    Color(0xFF64748B),
                    Color(0xFF94A3B8),
                )
                VoiceCallPhase.Listening -> listOf(
                    Color(0xFF2563EB),
                    Color(0xFF0284C7),
                    Color(0xFF4F46E5),
                    Color(0xFF0D9488),
                    Color(0xFF3B82F6),
                )
            }
        }
    }

    // Smooth animated crossfade for all 5 ribbon strands when switching Day/Night or call phases
    val c0 by animateColorAsState(targetPalette[0], tween(340), label = "weft-c0")
    val c1 by animateColorAsState(targetPalette[1], tween(340), label = "weft-c1")
    val c2 by animateColorAsState(targetPalette[2], tween(340), label = "weft-c2")
    val c3 by animateColorAsState(targetPalette[3], tween(340), label = "weft-c3")
    val c4 by animateColorAsState(targetPalette[4], tween(340), label = "weft-c4")
    val palette = listOf(c0, c1, c2, c3, c4)

    val glowColor by animateColorAsState(
        targetValue = if (dark) {
            when (phase) {
                VoiceCallPhase.Thinking -> Color(0xFFA78BFA).copy(alpha = 0.22f)
                VoiceCallPhase.Speaking -> Color(0xFF2DD4BF).copy(alpha = 0.22f)
                VoiceCallPhase.Muted -> Color(0xFF64748B).copy(alpha = 0.08f)
                else -> Color(0xFF38BDF8).copy(alpha = 0.20f)
            }
        } else {
            when (phase) {
                VoiceCallPhase.Thinking -> Color(0xFF6D28D9).copy(alpha = 0.11f)
                VoiceCallPhase.Speaking -> Color(0xFF0F766E).copy(alpha = 0.11f)
                VoiceCallPhase.Muted -> Color(0xFF64748B).copy(alpha = 0.05f)
                else -> Color(0xFF2563EB).copy(alpha = 0.10f)
            }
        },
        animationSpec = tween(340),
        label = "weft-glow",
    )

    val strandPaths = remember { List(5) { Path() } }

    Canvas(modifier = modifier) {
        val w = size.width
        val h = size.height
        if (w <= 0f || h <= 0f) return@Canvas
        val midY = h * 0.47f
        val reveal = enterReveal.value.coerceIn(0.05f, 1f)
        val flash = interruptFlash.value

        // Full-screen seamless atmospheric aura behind the ribbons (smooth 3-stop radial fade, zero box edges)
        val auraAlpha = (glowColor.alpha * reveal).coerceIn(0f, 1f)
        val auraRadius = w * 0.68f * (0.82f + 0.18f * reveal)
        drawCircle(
            brush = Brush.radialGradient(
                0.0f to glowColor.copy(alpha = auraAlpha),
                0.42f to glowColor.copy(alpha = auraAlpha * 0.42f),
                0.78f to glowColor.copy(alpha = auraAlpha * 0.08f),
                1.0f to Color.Transparent,
                center = Offset(w * 0.5f, midY),
                radius = auraRadius,
            ),
            radius = auraRadius,
            center = Offset(w * 0.5f, midY),
        )

        val voicePulse = if (phase == VoiceCallPhase.Muted) {
            0.25f
        } else {
            0.66f + 0.34f * sin(timeSec * (if (phase == VoiceCallPhase.Speaking) 5.2f else 2.3f)) *
                cos(timeSec * 1.4f)
        }

        val strands = 5
        val steps = 68
        val dpUnit = density
        val spanW = w * reveal
        val startX = (w - spanW) * 0.5f

        for (s in 0 until strands) {
            val path = strandPaths[s]
            path.reset()
            val ratio = s / (strands - 1f)
            val strandNorm = (s - 2) / 2f
            val strandPhase = phaseAccum * (0.85f + s * 0.14f) + s * 1.15f
            val flashRecoil = 1f + flash * 0.65f * sin(flash * PI).toFloat()
            val baseAmp = (15f + (s % 3) * 8f) * dpUnit * animAmp * voicePulse * reveal * flashRecoil
            val freq = (0.0145f + s * 0.0026f) / dpUnit
            val verticalSpread = strandNorm * 10f * dpUnit * (1f - animBraid * 0.85f) * reveal

            for (i in 0..steps) {
                val nx = i / steps.toFloat()
                val x = startX + nx * spanW
                val edgeEnv = sin(nx * PI).toFloat().coerceAtLeast(0f).pow(1.45f)
                val y = midY +
                    verticalSpread * edgeEnv +
                    sin(x * freq + strandPhase) * baseAmp * edgeEnv +
                    cos(x * freq * 1.9f - strandPhase * 0.7f) * (baseAmp * 0.38f) * edgeEnv
                if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
            }

            val centerHighlight = if (dark) Color.White else palette[s]
            val lineBrush = Brush.horizontalGradient(
                0.0f to Color.Transparent,
                0.20f to palette[s],
                0.50f to centerHighlight,
                0.80f to palette[(s + 2) % palette.size],
                1.0f to Color.Transparent,
            )

            val isHero = s == 2
            val coreAlpha = (when {
                phase == VoiceCallPhase.Muted -> 0.38f
                isHero -> if (dark) 0.96f else 0.92f
                else -> (0.50f + ratio * 0.25f) * animDim
            } * reveal).coerceIn(0f, 1f)

            // Soft silk bloom pass for hero strand and active neighboring strands
            if (phase != VoiceCallPhase.Muted && (isHero || s == 1 || s == 3)) {
                drawPath(
                    path = path,
                    brush = lineBrush,
                    alpha = (if (isHero) (if (dark) 0.22f else 0.15f) else (if (dark) 0.10f else 0.07f)) * reveal,
                    style = Stroke(
                        width = (if (isHero) 8.dp else 5.dp).toPx(),
                        cap = StrokeCap.Round,
                        join = StrokeJoin.Round,
                    ),
                )
            }

            // Crisp silk filament stroke
            drawPath(
                path = path,
                brush = lineBrush,
                alpha = coreAlpha,
                style = Stroke(
                    width = (if (isHero) 2.5.dp else 1.5.dp).toPx(),
                    cap = StrokeCap.Round,
                    join = StrokeJoin.Round,
                ),
            )
        }

        // Interrupt horizontal shockwave dispersion ripple
        if (flash > 0.01f) {
            val progress = 1f - flash
            val shockRadius = w * (0.08f + progress * 0.44f)
            val shockColor = if (dark) Color.White else palette[2]
            drawCircle(
                color = shockColor.copy(alpha = (flash * (if (dark) 0.42f else 0.28f)).coerceIn(0f, 1f)),
                radius = shockRadius,
                center = Offset(w * 0.5f, midY),
                style = Stroke(width = (2.5f * flash + 0.8f).dp.toPx()),
            )
        }

        // Travelling weave shimmer bead during Thinking phase
        if (phase == VoiceCallPhase.Thinking) {
            val cycle = (timeSec * 0.55f) % 1.24f - 0.12f
            val bx = cycle * w
            val nx = cycle.coerceIn(0f, 1f)
            val edgeEnv = sin(nx * PI).toFloat().coerceAtLeast(0f).pow(1.45f)
            val heroFreq = (0.0145f + 2 * 0.0026f) / dpUnit
            val heroPhase = phaseAccum * (0.85f + 2 * 0.14f) + 2 * 1.15f
            val heroAmp = (15f + 2 * 8f) * dpUnit * animAmp * voicePulse
            val by = midY +
                sin(bx * heroFreq + heroPhase) * heroAmp * edgeEnv +
                cos(bx * heroFreq * 1.9f - heroPhase * 0.7f) * (heroAmp * 0.38f) * edgeEnv

            val beadR = 20.dp.toPx()
            drawCircle(
                brush = Brush.radialGradient(
                    colors = if (dark) {
                        listOf(
                            Color.White.copy(alpha = 0.95f * edgeEnv),
                            Color(0xFFC4B5FD).copy(alpha = 0.55f * edgeEnv),
                            Color.Transparent,
                        )
                    } else {
                        listOf(
                            Color(0xFF6D28D9).copy(alpha = 0.85f * edgeEnv),
                            Color(0xFF4F46E5).copy(alpha = 0.32f * edgeEnv),
                            Color.Transparent,
                        )
                    },
                    center = Offset(bx, by),
                    radius = beadR,
                ),
                radius = beadR,
                center = Offset(bx, by),
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun VoiceCallSpeakerSheet(
    state: WeftAppState,
    dark: Boolean,
    onDismiss: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val sheetBg = if (dark) Color(0xFF0E131F) else Color(0xFFFAF8F3)
    val trackBg = if (dark) Color.White.copy(alpha = 0.06f) else Color(0xFFECE8DF)
    val activeCard = if (dark) Color.White.copy(alpha = 0.12f) else Color.White
    val textMain = if (dark) Color(0xFFF8FAFC) else Color(0xFF161922)
    val textSub = if (dark) Color(0xFF8B98AD) else Color(0xFF6B7280)
    val accent = if (dark) Color(0xFF7DD3FC) else Color(0xFF2563EB)
    var activeTab by remember {
        mutableStateOf(
            when {
                state.voiceTtsMode == VoiceTtsMode.Api && state.isVoiceTtsApiConfigured -> VoiceTtsMode.Api
                state.voiceTtsMode == VoiceTtsMode.Cloned -> VoiceTtsMode.Cloned
                else -> VoiceTtsMode.Online
            },
        )
    }
    var showServerDialog by remember { mutableStateOf(false) }

    LaunchedEffect(activeTab) {
        if (activeTab == VoiceTtsMode.Cloned && state.voiceCloneUrl.isNotBlank()) {
            state.refreshClonedVoices(silent = true)
        }
    }

    ModalBottomSheet(
        onDismissRequest = {
            if (state.voiceSampleRecording) state.cancelVoiceSampleCapture()
            onDismiss()
        },
        sheetState = sheetState,
        containerColor = sheetBg,
        contentColor = textMain,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 22.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "选择音色",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = textMain,
                )

                // Clean borderless segmented switch: API 模型 (when configured) / 我的音色 / 在线
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = trackBg,
                ) {
                    Row(modifier = Modifier.padding(3.dp)) {
                        val tabs = buildList {
                            if (state.isVoiceTtsApiConfigured) add(VoiceTtsMode.Api to "API")
                            add(VoiceTtsMode.Cloned to "我的音色")
                            add(VoiceTtsMode.Online to "在线")
                        }
                        tabs.forEach { (tab, label) ->
                            val selected = activeTab == tab
                            Surface(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .clickable {
                                        activeTab = tab
                                        if (tab != VoiceTtsMode.Cloned || state.clonedVoices.isNotEmpty()) {
                                            state.selectVoiceTtsMode(tab)
                                        }
                                    },
                                shape = RoundedCornerShape(999.dp),
                                color = if (selected) activeCard else Color.Transparent,
                            ) {
                                Text(
                                    text = label,
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
                                    color = if (selected) textMain else textSub,
                                    modifier = Modifier.padding(horizontal = 11.dp, vertical = 5.dp),
                                )
                            }
                        }
                    }
                }
            }

            // Borderless tonal voice list
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                when (activeTab) {
                    VoiceTtsMode.Api -> {
                        Surface(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(16.dp))
                                .clickable {
                                    state.selectVoiceTtsMode(VoiceTtsMode.Api)
                                    onDismiss()
                                },
                            shape = RoundedCornerShape(16.dp),
                            color = if (state.voiceTtsMode == VoiceTtsMode.Api) activeCard else trackBg,
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text(
                                        text = "API · ${state.voiceTtsApiVoice.ifBlank { state.voiceTtsApiModel }}",
                                        style = MaterialTheme.typography.bodyLarge,
                                        fontWeight = FontWeight.SemiBold,
                                        color = textMain,
                                    )
                                    Text(
                                        text = "模型：${state.voiceTtsApiModel.ifBlank { "tts-1" }}",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = textSub,
                                    )
                                }
                                if (state.voiceTtsMode == VoiceTtsMode.Api) {
                                    Icon(painterResource(R.drawable.wm_check), contentDescription = "已选中", modifier = Modifier.size(18.dp), tint = accent)
                                }
                            }
                        }
                        if (state.voiceApiDiscoveredVoices.isNotEmpty()) {
                            state.voiceApiDiscoveredVoices.forEach { v ->
                                val selected = state.voiceTtsMode == VoiceTtsMode.Api && state.voiceTtsApiVoice == v.id
                                Surface(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(16.dp))
                                        .clickable {
                                            state.saveVoiceApiConfig(
                                                state.voiceApiBaseUrl,
                                                "",
                                                state.voiceSttApiEnabled,
                                                state.voiceSttApiModel,
                                                true,
                                                state.voiceTtsApiModel,
                                                v.id,
                                            )
                                            onDismiss()
                                        },
                                    shape = RoundedCornerShape(16.dp),
                                    color = if (selected) activeCard else Color.Transparent,
                                ) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Text(v.name, style = MaterialTheme.typography.bodyLarge, color = textMain)
                                        if (selected) Icon(painterResource(R.drawable.wm_check), contentDescription = "已选中", modifier = Modifier.size(18.dp), tint = accent)
                                    }
                                }
                            }
                        }
                    }
                    VoiceTtsMode.Cloned -> {
                        // Status line + server settings trigger
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = state.voiceCloneStatusText.ifBlank {
                                    if (state.voiceCloneUrl.isBlank()) "未配置电脑克隆服务" else "连接中…"
                                },
                                style = MaterialTheme.typography.labelSmall,
                                color = textSub,
                                maxLines = 2,
                                modifier = Modifier.weight(1f),
                            )
                            Spacer(Modifier.width(8.dp))
                            Text(
                                text = "服务设置",
                                style = MaterialTheme.typography.labelMedium,
                                color = accent,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable { showServerDialog = true }
                                    .padding(horizontal = 6.dp, vertical = 4.dp),
                            )
                        }

                        // Import actions: pick audio file OR record 5s sample live
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Surface(
                                modifier = Modifier
                                    .weight(1f)
                                    .clip(RoundedCornerShape(14.dp))
                                    .clickable(enabled = !state.voiceCloneBusy && !state.voiceSampleRecording) {
                                        state.pickVoiceAudioToImport()
                                    },
                                shape = RoundedCornerShape(14.dp),
                                color = trackBg,
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.Center,
                                ) {
                                    Icon(
                                        painter = painterResource(R.drawable.wm_plus),
                                        contentDescription = null,
                                        modifier = Modifier.size(16.dp),
                                        tint = textMain,
                                    )
                                    Spacer(Modifier.width(6.dp))
                                    Text(
                                        text = "导入音频",
                                        style = MaterialTheme.typography.labelLarge,
                                        fontWeight = FontWeight.Medium,
                                        color = textMain,
                                    )
                                }
                            }

                            val recording = state.voiceSampleRecording
                            Surface(
                                modifier = Modifier
                                    .weight(1f)
                                    .clip(RoundedCornerShape(14.dp))
                                    .clickable(enabled = !state.voiceCloneBusy) {
                                        if (recording) state.stopVoiceSampleCapture() else state.startVoiceSampleCapture()
                                    },
                                shape = RoundedCornerShape(14.dp),
                                color = if (recording) Color(0xFFE5484D) else trackBg,
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.Center,
                                ) {
                                    Icon(
                                        painter = painterResource(if (recording) R.drawable.wm_stop else R.drawable.wm_mic),
                                        contentDescription = null,
                                        modifier = Modifier.size(16.dp),
                                        tint = if (recording) Color.White else textMain,
                                    )
                                    Spacer(Modifier.width(6.dp))
                                    Text(
                                        text = if (recording) String.format("完成 %.1fs", state.voiceSampleElapsedSec) else "现场录 5 秒",
                                        style = MaterialTheme.typography.labelLarge,
                                        fontWeight = FontWeight.Medium,
                                        color = if (recording) Color.White else textMain,
                                    )
                                }
                            }
                        }

                        if (state.voiceCloneBusy) {
                            LinearProgressIndicator(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(3.dp)
                                    .clip(RoundedCornerShape(999.dp)),
                                color = accent,
                            )
                        }

                        if (state.clonedVoices.isEmpty()) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 18.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = "还没有导入音色，选一段 4–12 秒清晰女声音频即可免费克隆",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = textSub,
                                    textAlign = TextAlign.Center,
                                )
                            }
                        } else {
                            state.clonedVoices.forEach { item ->
                                val selected = state.voiceTtsMode == VoiceTtsMode.Cloned && state.selectedClonedVoiceId == item.id
                                Surface(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(16.dp))
                                        .clickable {
                                            state.selectClonedVoice(item.id)
                                            onDismiss()
                                        },
                                    shape = RoundedCornerShape(16.dp),
                                    color = if (selected) activeCard else Color.Transparent,
                                ) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(start = 16.dp, end = 8.dp, top = 12.dp, bottom = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Column(
                                            modifier = Modifier.weight(1f),
                                            verticalArrangement = Arrangement.spacedBy(2.dp),
                                        ) {
                                            Text(
                                                text = item.name,
                                                style = MaterialTheme.typography.bodyLarge,
                                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                                color = textMain,
                                            )
                                            Text(
                                                text = "电脑 IndexTTS-2.5 · 参考音频 ${item.durationSec}s",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = textSub,
                                            )
                                        }
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            if (selected) {
                                                Icon(
                                                    painter = painterResource(R.drawable.wm_check),
                                                    contentDescription = "已选中",
                                                    modifier = Modifier.size(18.dp),
                                                    tint = accent,
                                                )
                                                Spacer(Modifier.width(8.dp))
                                            }
                                            Box(
                                                modifier = Modifier
                                                    .size(32.dp)
                                                    .clip(CircleShape)
                                                    .clickable { state.deleteClonedVoice(item.id) },
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                Icon(
                                                    painter = painterResource(R.drawable.wm_trash),
                                                    contentDescription = "删除音色",
                                                    modifier = Modifier.size(15.dp),
                                                    tint = textSub.copy(alpha = 0.72f),
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    VoiceTtsMode.Online, VoiceTtsMode.Offline -> {
                        EDGE_VOICE_SPEAKERS.forEach { option ->
                            val selected = state.voiceTtsMode == VoiceTtsMode.Online &&
                                (state.edgeVoiceShortName == option.id || state.edgeVoiceShortName == option.shortName)
                            Surface(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(16.dp))
                                    .clickable {
                                        state.selectEdgeVoice(option.id)
                                        onDismiss()
                                    },
                                shape = RoundedCornerShape(16.dp),
                                color = if (selected) activeCard else Color.Transparent,
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 16.dp, vertical = 13.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(
                                            text = option.label,
                                            style = MaterialTheme.typography.bodyLarge,
                                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                            color = textMain,
                                        )
                                        if (option.description.isNotBlank()) {
                                            Text(
                                                text = option.description,
                                                style = MaterialTheme.typography.bodySmall,
                                                color = textSub,
                                            )
                                        }
                                    }
                                    if (selected) {
                                        Icon(
                                            painter = painterResource(R.drawable.wm_check),
                                            contentDescription = "已选中",
                                            modifier = Modifier.size(18.dp),
                                            tint = accent,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
            ) {
                Text(
                    text = "语音 API 模型设置…",
                    style = MaterialTheme.typography.labelMedium,
                    color = accent,
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable {
                            onDismiss()
                            state.endVoiceCall()
                            state.currentTab = AppTab.Settings
                            state.openSettingsPage("voice")
                        }
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                )
            }

            Spacer(Modifier.height(10.dp))
        }
    }

    if (showServerDialog) {
        var urlInput by remember { mutableStateOf(state.voiceCloneUrl) }
        var tokenInput by remember { mutableStateOf(state.voiceCloneToken) }
        AlertDialog(
            onDismissRequest = { showServerDialog = false },
            title = { Text("电脑语音克隆服务", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = urlInput,
                        onValueChange = { urlInput = it },
                        label = { Text("服务地址") },
                        placeholder = { Text("https://.../voice-clone") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = tokenInput,
                        onValueChange = { tokenInput = it },
                        label = { Text("访问口令（可选）") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                Button(onClick = {
                    state.saveVoiceCloneServer(urlInput, tokenInput)
                    showServerDialog = false
                }) { Text("保存并刷新") }
            },
            dismissButton = {
                TextButton(onClick = { showServerDialog = false }) { Text("取消") }
            },
        )
    }
}

@Composable
fun VoiceImportNameDialog(state: WeftAppState) {
    val defaultName = remember(state.pendingVoiceImportFileName) {
        state.pendingVoiceImportFileName
            .substringBeforeLast('.')
            .takeIf { it.isNotBlank() && !it.startsWith("record-") }
            ?.take(16)
            ?: "我的女声"
    }
    var nameInput by remember(state.pendingVoiceImportFileName) { mutableStateOf(defaultName) }

    AlertDialog(
        onDismissRequest = { state.dismissVoiceImportDialog() },
        title = {
            Text(
                text = "给导入的音色起个名字",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = "已选音频：${state.pendingVoiceImportFileName}（将上传至你电脑的 IndexTTS-2.5 引擎）",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                OutlinedTextField(
                    value = nameInput,
                    onValueChange = { nameInput = it.take(24) },
                    label = { Text("音色名称") },
                    placeholder = { Text("例如：温柔学姐") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        },
        confirmButton = {
            Button(
                enabled = nameInput.isNotBlank(),
                onClick = { state.confirmImportPendingVoice(nameInput) },
            ) {
                Text("确认导入")
            }
        },
        dismissButton = {
            TextButton(onClick = { state.dismissVoiceImportDialog() }) {
                Text("取消")
            }
        },
    )
}

/**
 * Smooth bottom-up teleprompter / lyric-scroll caption view:
 * - Zero truncation (`...`): renders the full reply cleanly in a scrollable reading window
 * - Glides smoothly upward from bottom to top synced with live audio playback progress
 * - Automatically yields whenever the user scrolls manually with their finger
 * - Uses true offscreen alpha masking (BlendMode.DstIn) ONLY when content overflows,
 *   so short captions float cleanly over any gradient/glow with zero patch edges
 */
@Composable
private fun TeleprompterCaptionBox(
    text: String,
    isSpeaking: Boolean,
    speakProgress: Float,
    textColor: Color,
    modifier: Modifier = Modifier,
) {
    val scrollState = rememberScrollState()
    var lastUserInteractAt by remember { mutableLongStateOf(0L) }

    LaunchedEffect(scrollState.isScrollInProgress) {
        if (scrollState.isScrollInProgress) {
            lastUserInteractAt = System.currentTimeMillis()
        }
    }

    // Reset to top whenever a brand-new reply begins
    LaunchedEffect(text.take(18)) {
        if (text.isNotBlank() && scrollState.value > 0 && speakProgress < 0.08f) {
            scrollState.scrollTo(0)
        }
    }

    // Auto-scroll smoothly upward synced to speaking progress (or bottom as streaming text arrives)
    LaunchedEffect(speakProgress, text.length, isSpeaking, scrollState.maxValue) {
        if (text.isBlank() || scrollState.maxValue <= 0) return@LaunchedEffect
        val userRecentlyTouched = scrollState.isScrollInProgress ||
            (System.currentTimeMillis() - lastUserInteractAt < 3_500L)
        if (userRecentlyTouched) return@LaunchedEffect

        val targetY = if (isSpeaking) {
            // Keep spoken line comfortably centered in the viewport as progress moves 0 -> 1
            val lead = ((speakProgress - 0.14f) / 0.80f).coerceIn(0f, 1f)
            (scrollState.maxValue * lead).toInt()
        } else {
            scrollState.maxValue
        }
        if (kotlin.math.abs(targetY - scrollState.value) > 4) {
            scrollState.animateScrollTo(
                value = targetY,
                animationSpec = tween(durationMillis = if (isSpeaking) 260 else 320, easing = FastOutSlowInEasing),
            )
        }
    }

    AnimatedVisibility(
        visible = text.isNotBlank(),
        enter = fadeIn(tween(260)) + slideInVertically(tween(320, easing = FastOutSlowInEasing)) { it / 3 },
        exit = fadeOut(tween(180)),
        modifier = modifier,
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen)
                .drawWithContent {
                    drawContent()
                    if (scrollState.maxValue > 0 && size.height > 0f) {
                        val fadeTop = scrollState.value > 2
                        val fadeBottom = scrollState.value < scrollState.maxValue - 2
                        if (fadeTop || fadeBottom) {
                            val topStop = (26.dp.toPx() / size.height).coerceIn(0.06f, 0.25f)
                            val bottomStop = (1f - 30.dp.toPx() / size.height).coerceIn(0.75f, 0.94f)
                            drawRect(
                                brush = Brush.verticalGradient(
                                    0f to if (fadeTop) Color.Transparent else Color.Black,
                                    topStop to Color.Black,
                                    bottomStop to Color.Black,
                                    1f to if (fadeBottom) Color.Transparent else Color.Black,
                                ),
                                blendMode = BlendMode.DstIn,
                            )
                        }
                    }
                },
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(scrollState)
                    .padding(top = 12.dp, bottom = 28.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text(
                    text = text,
                    style = MaterialTheme.typography.bodyLarge,
                    color = textColor,
                    textAlign = TextAlign.Center,
                    lineHeight = 26.sp,
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun VoiceCallTranscriptSheet(
    state: WeftAppState,
    dark: Boolean,
    onDismiss: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val sheetBg = if (dark) Color(0xFF0E131F) else Color(0xFFFAF8F3)
    val textMain = if (dark) Color(0xFFF8FAFC) else Color(0xFF161922)
    val textSub = if (dark) Color(0xFF8B98AD) else Color(0xFF6B7280)
    val userBubbleBg = if (dark) Color(0xFF1E3A5F) else Color(0xFFE3ECFA)
    val aiBubbleBg = if (dark) Color.White.copy(alpha = 0.06f) else Color.White

    val messages = remember(state.timeline) {
        state.timeline.mapNotNull { row ->
            when (row) {
                is TimelineRow.UserMessage -> if (row.text.isNotBlank()) Triple(row.id, true, row.text) else null
                is TimelineRow.AssistantMessage -> if (row.text.isNotBlank()) Triple(row.id, false, row.text) else null
                else -> null
            }
        }.takeLast(30)
    }
    val listState = rememberLazyListState()
    LaunchedEffect(messages.size, messages.lastOrNull()?.third?.length) {
        if (messages.isNotEmpty()) {
            listState.animateScrollToItem(messages.lastIndex)
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = sheetBg,
        contentColor = textMain,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.66f)
                .navigationBarsPadding()
                .padding(horizontal = 20.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "当前对话记录",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = textMain,
                )
                Text(
                    text = "通话仍在继续",
                    style = MaterialTheme.typography.labelSmall,
                    color = textSub,
                )
            }

            if (messages.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = "还没有对话内容，直接开口说即可",
                        style = MaterialTheme.typography.bodyMedium,
                        color = textSub,
                    )
                }
            } else {
                LazyColumn(
                    state = listState,
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f),
                    contentPadding = PaddingValues(bottom = 20.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(messages, key = { it.first }) { (_, isUser, text) ->
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalAlignment = if (isUser) Alignment.End else Alignment.Start,
                        ) {
                            Surface(
                                shape = RoundedCornerShape(16.dp),
                                color = if (isUser) userBubbleBg else aiBubbleBg,
                            ) {
                                Text(
                                    text = text,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = textMain,
                                    lineHeight = 22.sp,
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun VoiceModelDownloadDialog(
    state: WeftAppState,
    onDismiss: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    AlertDialog(
        onDismissRequest = { if (!state.voiceDownloadBusy) onDismiss() },
        title = {
            Text(
                text = if (state.voicePackInstalled) "本地离线语音模型" else "下载本地离线语音模型",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    text = if (state.voicePackInstalled) {
                        "已安装 SenseVoice（识别 + 情绪）+ Silero VAD + Kokoro 中文神经人声（占用 ${state.voicePackSizeText.ifBlank { "约 400 MB" }}），断网离线可用。"
                    } else {
                        "包含 SenseVoice 语音识别、Silero 停顿检测与 Kokoro 中文自然人声（下载包约 292 MB），装完后长按语音条和全屏语音通话全部离线秒开，不依赖 Google 服务。"
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = scheme.onSurfaceVariant,
                )
                if (state.voiceDownloadBusy) {
                    LinearProgressIndicator(
                        progress = { state.voiceDownloadProgress.coerceIn(0f, 1f) },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(6.dp)
                            .clip(RoundedCornerShape(999.dp)),
                    )
                    Text(
                        text = state.voiceDownloadLabel.ifBlank { "准备下载…" },
                        style = MaterialTheme.typography.bodySmall,
                        color = scheme.secondary,
                    )
                }
                if (state.voiceDownloadError.isNotBlank()) {
                    Text(
                        text = state.voiceDownloadError,
                        style = MaterialTheme.typography.bodySmall,
                        color = scheme.error,
                    )
                }
            }
        },
        confirmButton = {
            if (state.voiceDownloadBusy) {
                OutlinedButton(onClick = { state.cancelVoicePackDownload() }) {
                    Text("取消下载")
                }
            } else if (state.voicePackInstalled) {
                OutlinedButton(onClick = {
                    state.deleteLocalVoicePack()
                    onDismiss()
                }) {
                    Text("清理模型缓存", color = scheme.error)
                }
            } else {
                Button(onClick = { state.startVoicePackDownload() }) {
                    Text(if (state.voiceDownloadError.isNotBlank()) "重试下载" else "立即下载")
                }
            }
        },
        dismissButton = {
            if (!state.voiceDownloadBusy) {
                TextButton(onClick = onDismiss) { Text("关闭") }
            }
        },
    )
}

@Composable
private fun LiveWaveformBars(
    amplitude: Float,
    barColor: Color,
    barCount: Int,
    modifier: Modifier = Modifier,
) {
    val infinite = rememberInfiniteTransition(label = "wave-bars")
    val phase by infinite.animateFloat(
        initialValue = 0f,
        targetValue = (2 * PI).toFloat(),
        animationSpec = infiniteRepeatable(
            animation = tween(900, easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "wave-phase",
    )
    val smoothAmp by animateFloatAsState(
        targetValue = amplitude.coerceIn(0.05f, 1f),
        animationSpec = tween(75),
        label = "wave-amp",
    )

    Canvas(modifier = modifier) {
        val gap = 4.dp.toPx()
        val barWidth = ((size.width - gap * (barCount - 1)) / barCount).coerceAtLeast(3.dp.toPx())
        val totalW = barCount * barWidth + (barCount - 1) * gap
        val startX = (size.width - totalW) / 2f
        val mid = (barCount - 1) / 2f

        for (i in 0 until barCount) {
            val dist = kotlin.math.abs(i - mid) / mid.coerceAtLeast(1f)
            val envelope = 1f - dist * 0.55f
            val wave = ((sin(phase + i * 0.55f) + 1f) / 2f)
            val ratio = (0.18f + (0.28f + 0.72f * wave) * smoothAmp * envelope).coerceIn(0.14f, 1f)
            val barH = size.height * ratio
            val x = startX + i * (barWidth + gap)
            val y = (size.height - barH) / 2f
            drawRoundRect(
                color = barColor.copy(alpha = 0.65f + 0.35f * envelope),
                topLeft = Offset(x, y),
                size = Size(barWidth, barH),
                cornerRadius = CornerRadius(barWidth / 2f, barWidth / 2f),
            )
        }
    }
}
