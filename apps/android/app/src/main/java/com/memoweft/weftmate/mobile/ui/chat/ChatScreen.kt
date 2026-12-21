package com.memoweft.weftmate.mobile.ui.chat

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.TextButton
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.memoweft.weftmate.mobile.R
import com.memoweft.weftmate.mobile.core.AppTab
import com.memoweft.weftmate.mobile.core.AndroidTurnCoordinator
import com.memoweft.weftmate.mobile.core.ApprovalItem
import com.memoweft.weftmate.mobile.core.ApprovalMode
import com.memoweft.weftmate.mobile.core.ChatTarget
import com.memoweft.weftmate.mobile.core.HostProject
import com.memoweft.weftmate.mobile.core.MessageImageItem
import com.memoweft.weftmate.mobile.core.QuestionItem
import com.memoweft.weftmate.mobile.core.ThinkingEffort
import com.memoweft.weftmate.mobile.core.TimelineRow
import com.memoweft.weftmate.mobile.core.TurnIntent
import com.memoweft.weftmate.mobile.core.VoiceBarZone
import com.memoweft.weftmate.mobile.core.WeftAppState
import com.memoweft.weftmate.mobile.core.shortModelLabel
import com.memoweft.weftmate.mobile.ui.components.WeftActionPill
import com.memoweft.weftmate.mobile.ui.components.WeftMarkdown
import com.memoweft.weftmate.mobile.ui.components.WeftStatusDot
import kotlinx.coroutines.delay

@Composable
fun ChatScreen(
    state: WeftAppState,
    onPickAttachment: () -> Unit,
    onVoiceInput: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    val density = LocalDensity.current
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current
    val listState = rememberLazyListState()
    val expandedProgress = remember { mutableStateMapOf<String, Boolean>() }

    val timeline = state.timeline
    val lastRow = timeline.lastOrNull()
    val lastUserRowId = timeline.lastOrNull { it is TimelineRow.UserMessage }?.id
    val lastTextLen = when (lastRow) {
        is TimelineRow.AssistantMessage -> lastRow.text.length + lastRow.reasoning.length
        is TimelineRow.UserMessage -> lastRow.text.length
        else -> 0
    }
    val bottomAnchorIndex = (if (state.hasOlderMessages) 1 else 0) + timeline.size
    var lastScrolledUserId by remember(state.activeConversation?.id) { mutableStateOf<String?>(null) }
    val imeBottomPx = WindowInsets.ime.getBottom(density)
    val viewportHeightPx = listState.layoutInfo.viewportSize.height
    var prevImeBottomPx by remember { mutableIntStateOf(0) }
    var prevViewportHeightPx by remember { mutableIntStateOf(0) }

    fun isNearBottom(): Boolean {
        val info = listState.layoutInfo
        if (info.totalItemsCount <= 3) return true
        val lastVisible = info.visibleItemsInfo.lastOrNull()?.index ?: 0
        return lastVisible >= info.totalItemsCount - 3
    }

    // Always jump to the true bottom when switching chats or sending a new user message (never leave user stranded above!)
    LaunchedEffect(state.activeConversation?.id, lastUserRowId) {
        if (timeline.isNotEmpty() && lastUserRowId != null && lastUserRowId != lastScrolledUserId) {
            lastScrolledUserId = lastUserRowId
            listState.scrollToItem(bottomAnchorIndex, 10_000)
        }
    }
    // Initial jump to bottom when opening a conversation
    LaunchedEffect(state.activeConversation?.id, state.isLoadingChat) {
        if (!state.isLoadingChat && timeline.isNotEmpty()) {
            listState.scrollToItem(bottomAnchorIndex, 10_000)
        }
    }
    // Fix IME keyboard overlapping bottom messages: track keyboard opening & viewport height shrinking frame-by-frame
    LaunchedEffect(imeBottomPx, viewportHeightPx) {
        val keyboardOpening = imeBottomPx > prevImeBottomPx
        val viewportShrinking = prevViewportHeightPx > 0 && viewportHeightPx in 1 until prevViewportHeightPx
        prevImeBottomPx = imeBottomPx
        prevViewportHeightPx = viewportHeightPx
        if (timeline.isNotEmpty() && (keyboardOpening || viewportShrinking) && isNearBottom()) {
            listState.scrollToItem(bottomAnchorIndex, 10_000)
        }
    }
    // Smooth auto-follow while streaming or receiving new messages if user hasn't scrolled up
    LaunchedEffect(timeline.size, lastRow?.id, lastTextLen, state.queuedTurns.size) {
        if (timeline.isNotEmpty()) {
            val isNewUserMessage = lastRow is TimelineRow.UserMessage
            if (isNewUserMessage || isNearBottom()) {
                if (isNewUserMessage || (lastRow as? TimelineRow.AssistantMessage)?.streaming == true) {
                    listState.scrollToItem(bottomAnchorIndex, 10_000)
                } else {
                    listState.animateScrollToItem(bottomAnchorIndex)
                }
            }
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(scheme.background)
            .windowInsetsPadding(WindowInsets.statusBars)
            .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime)),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .pointerInput(Unit) {
                    awaitEachGesture {
                        awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                        focusManager.clearFocus(force = true)
                        keyboardController?.hide()
                    }
                },
        ) {
            Column(modifier = Modifier.fillMaxWidth()) {
                ChatTopBar(state)
                HorizontalDivider(color = scheme.outlineVariant.copy(alpha = 0.55f), thickness = 0.5.dp)
            }
        }

        if (state.chatError.isNotBlank()) {
            Surface(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                shape = RoundedCornerShape(12.dp),
                color = scheme.errorContainer,
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.wm_warning),
                        contentDescription = null,
                        modifier = Modifier.size(16.dp),
                        tint = scheme.onErrorContainer,
                    )
                    Text(
                        text = state.chatError,
                        style = MaterialTheme.typography.bodySmall,
                        color = scheme.onErrorContainer,
                        modifier = Modifier.weight(1f),
                    )
                    if (state.connection.isComputerConnected && !state.connection.isOnline) {
                        TextButton(
                            onClick = { state.retryComputerConnection() },
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 2.dp),
                        ) {
                            Text(
                                text = "重试",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = scheme.onErrorContainer,
                            )
                        }
                    }
                }
            }
        }

        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .pointerInput(Unit) {
                    detectTapGestures(
                        onTap = {
                            focusManager.clearFocus(force = true)
                            keyboardController?.hide()
                        },
                    )
                },
        ) {
            when {
                state.isLoadingChat && state.timeline.isEmpty() -> {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            CircularProgressIndicator(modifier = Modifier.size(28.dp), strokeWidth = 2.dp)
                            Text("正在加载对话…", style = MaterialTheme.typography.bodyMedium, color = scheme.onSurfaceVariant)
                        }
                    }
                }

                state.timeline.isEmpty() -> {
                    ChatWelcomeState(state)
                }

                else -> {
                    LazyColumn(
                        state = listState,
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        if (state.hasOlderMessages) {
                            item(key = "__load_older__") {
                                Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                                    OutlinedButton(
                                        onClick = { state.loadOlderMessages() },
                                        enabled = !state.loadingOlder,
                                        shape = RoundedCornerShape(999.dp),
                                    ) {
                                        Text(if (state.loadingOlder) "正在加载更早消息…" else "加载更早消息")
                                    }
                                }
                            }
                        }
                        items(state.timeline, key = { it.id }) { row ->
                            when (row) {
                                is TimelineRow.UserMessage -> UserBubbleRow(
                                    row = row,
                                    onResolveImage = { item, cb -> state.resolveHostMessageImage(item, cb) },
                                    onImageClick = { path, name -> state.openImageViewer(path, name) },
                                )
                                is TimelineRow.AssistantMessage -> AssistantMessageRow(
                                    row = row,
                                    isLast = row.id == state.timeline.lastOrNull()?.id,
                                    canRegenerate = state.activeConversation?.isPhone == true && !state.isRunning,
                                    onCopy = { state.copyToClipboard("M-Weft 回复", it) },
                                    onRegenerate = { state.regenerateLastReply() },
                                )
                                is TimelineRow.ProgressGroup -> ProgressGroupCard(
                                    row = row,
                                    expanded = expandedProgress[row.id] == true || row.running,
                                    onToggle = { expandedProgress[row.id] = !(expandedProgress[row.id] == true) },
                                    onStop = if (row.running) { { state.stopReply() } } else null,
                                )
                                is TimelineRow.ApprovalCard -> ApprovalActionCard(
                                    item = row.approval,
                                    projects = state.projects,
                                    activeProjectId = state.activeConversation?.projectId.orEmpty(),
                                    onDecide = { allow, scope, workProjectId ->
                                        state.decideApproval(row.approval, allow, scope, workProjectId)
                                    },
                                    onOpenWorkSession = { sid -> state.openWorkSessionById(sid) },
                                )
                                is TimelineRow.QuestionCard -> QuestionActionCard(
                                    item = row.question,
                                    onSubmit = { answer -> state.answerQuestion(row.question, answer) },
                                )
                                is TimelineRow.StatusNote -> StatusNoteRow(row)
                            }
                        }
                        item(key = "__bottom_anchor__") {
                            Spacer(Modifier.height(14.dp))
                        }
                    }
                }
            }
        }

        ChatComposerBar(
            state = state,
            onPickAttachment = onPickAttachment,
            onVoiceInput = onVoiceInput,
        )
    }
}

@Composable
private fun ChatTopBar(state: WeftAppState) {
    val scheme = MaterialTheme.colorScheme
    val usingComputer = state.isUsingComputer
    val activeProjectName = state.activeConversation?.projectName?.takeIf { it.isNotBlank() }
    val convTitle = state.activeConversation?.title?.takeIf { it.isNotBlank() }
    val headerTitle = when {
        convTitle != null && convTitle != "新对话" -> convTitle
        activeProjectName != null -> activeProjectName
        else -> "M-Weft"
    }
    val subtitleLabel = when {
        usingComputer && state.connection.isOnline -> {
            if (activeProjectName != null && activeProjectName != headerTitle) {
                "${state.connection.hostName} · $activeProjectName"
            } else {
                "${state.connection.hostName} · 在线"
            }
        }
        usingComputer -> "${state.connection.hostName} · 离线"
        state.connection.isComputerConnected -> "手机直连 · ${state.connection.hostName} 在线"
        else -> "手机直连"
    }
    var projectMenuOpen by remember { mutableStateOf(false) }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 54.dp)
            .padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconButton(onClick = { state.drawerOpen = true }) {
            Icon(
                painter = painterResource(R.drawable.wm_menu),
                contentDescription = "打开侧栏导航",
                modifier = Modifier.size(22.dp),
                tint = scheme.onSurface,
            )
        }

        Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.Center) {
            Column(
                modifier = Modifier
                    .clip(RoundedCornerShape(14.dp))
                    .clickable {
                        if (usingComputer && state.projects.isNotEmpty()) {
                            projectMenuOpen = true
                        } else {
                            state.drawerOpen = true
                        }
                    }
                    .padding(horizontal = 12.dp, vertical = 4.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = headerTitle,
                        style = MaterialTheme.typography.titleMedium,
                        color = scheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    Icon(
                        painter = painterResource(R.drawable.wm_down),
                        contentDescription = "切换对话或项目",
                        modifier = Modifier.size(14.dp),
                        tint = scheme.onSurfaceVariant,
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    if (usingComputer) {
                        WeftStatusDot(online = state.connection.isOnline)
                    } else {
                        Icon(
                            painter = painterResource(R.drawable.wm_phone),
                            contentDescription = null,
                            modifier = Modifier.size(11.dp),
                            tint = scheme.secondary,
                        )
                    }
                    Text(
                        text = subtitleLabel,
                        style = MaterialTheme.typography.bodySmall,
                        color = scheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            DropdownMenu(
                expanded = projectMenuOpen,
                onDismissRequest = { projectMenuOpen = false },
                containerColor = scheme.surface,
                tonalElevation = 0.dp,
                shadowElevation = 6.dp,
                shape = RoundedCornerShape(14.dp),
            ) {
                DropdownMenuItem(
                    text = { Text("全部对话列表", fontWeight = FontWeight.Medium) },
                    leadingIcon = {
                        Icon(painterResource(R.drawable.wm_menu), null, modifier = Modifier.size(16.dp), tint = scheme.onSurfaceVariant)
                    },
                    onClick = {
                        projectMenuOpen = false
                        state.drawerOpen = true
                    },
                )
                DropdownMenuItem(
                    text = { Text("新建普通对话", fontWeight = FontWeight.Medium) },
                    leadingIcon = {
                        Icon(painterResource(R.drawable.wm_plus), null, modifier = Modifier.size(16.dp), tint = scheme.secondary)
                    },
                    onClick = {
                        projectMenuOpen = false
                        state.createNewChat()
                    },
                )
                if (state.projects.isNotEmpty()) {
                    HorizontalDivider(color = scheme.outlineVariant)
                    state.projects.forEach { proj ->
                        val isCurrentProj = state.activeConversation?.projectId == proj.id
                        DropdownMenuItem(
                            text = {
                                Text(
                                    text = proj.name,
                                    fontWeight = if (isCurrentProj) FontWeight.SemiBold else FontWeight.Medium,
                                    color = if (isCurrentProj) scheme.secondary else scheme.onSurface,
                                )
                            },
                            leadingIcon = {
                                Icon(
                                    painterResource(R.drawable.wm_folder),
                                    null,
                                    modifier = Modifier.size(16.dp),
                                    tint = scheme.secondary,
                                )
                            },
                            onClick = {
                                projectMenuOpen = false
                                state.startProjectWorkChat(proj)
                            },
                        )
                    }
                }
            }
        }

        Row(verticalAlignment = Alignment.CenterVertically) {
            Box {
                IconButton(
                    onClick = {
                        state.currentTab = AppTab.Feed
                        state.refreshFeed(force = false)
                    },
                ) {
                    Icon(
                        painter = painterResource(R.drawable.wm_bell),
                        contentDescription = "动态与通知",
                        modifier = Modifier.size(20.dp),
                        tint = scheme.onSurface,
                    )
                }
                if (state.unreadFeedCount > 0) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.TopEnd)
                            .padding(top = 10.dp, end = 10.dp)
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(scheme.secondary),
                    )
                }
            }
            IconButton(onClick = { state.createNewChat() }) {
                Icon(
                    painter = painterResource(R.drawable.wm_plus),
                    contentDescription = "新建对话",
                    modifier = Modifier.size(22.dp),
                    tint = scheme.onSurface,
                )
            }
        }
    }
}

@Composable
private fun ChatWelcomeState(state: WeftAppState) {
    val scheme = MaterialTheme.colorScheme
    val usingComputer = state.isUsingComputer
    val preferredName = state.userProfile.aiCallName.trim()
        .ifBlank { state.userProfile.displayName.trim() }
        .ifBlank { state.personalizationSettings.optString("preferredName").trim() }
    val greeting = if (preferredName.isNotBlank()) "你好，$preferredName" else "你好，有什么可以帮你？"
    val computerPrompts = listOf(
        Triple(R.drawable.wm_goal, "梳理今日待办", "帮我梳理今天的待办优先级"),
        Triple(R.drawable.wm_edit, "整理笔记要点", "把下面这段笔记整理成要点清单"),
        Triple(R.drawable.wm_folder, "检查电脑项目", "帮我看看当前工作区有哪些最新进展"),
        Triple(R.drawable.wm_clock, "30 分钟专注计划", "给我一个 30 分钟专注工作计划"),
    )
    val phonePrompts = listOf(
        Triple(R.drawable.wm_goal, "梳理今日待办", "帮我梳理今天的待办优先级"),
        Triple(R.drawable.wm_edit, "整理与润色文字", "把下面这段内容整理成清晰要点并润色"),
        Triple(R.drawable.wm_model, "快速灵感头脑风暴", "围绕我接下来的想法，给我 5 个可执行的切入点"),
        Triple(R.drawable.wm_clock, "30 分钟专注计划", "给我一个 30 分钟专注工作计划"),
    )
    val onlineCloudComputer = state.cloudComputers.firstOrNull { it.online }
    val computerTabLabel = when {
        state.connection.isComputerConnected -> state.connection.hostName
        onlineCloudComputer != null -> "连回 ${onlineCloudComputer.name}"
        else -> "连接电脑"
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 20.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Surface(
            modifier = Modifier.size(60.dp),
            shape = RoundedCornerShape(18.dp),
            color = scheme.surface,
            border = BorderStroke(1.dp, scheme.outlineVariant),
            shadowElevation = 3.dp,
        ) {
            Box(contentAlignment = Alignment.Center) {
                Image(
                    painter = painterResource(R.drawable.widget_brand_mark),
                    contentDescription = "M-Weft",
                    modifier = Modifier.size(46.dp),
                )
            }
        }
        Spacer(Modifier.height(16.dp))
        Text(
            text = greeting,
            style = MaterialTheme.typography.headlineSmall,
            color = scheme.onSurface,
        )
        Spacer(Modifier.height(12.dp))

        // Unified, non-destructive Computer <-> Phone Segmented Switcher
        TargetModeSegmentedSwitch(
            usingComputer = usingComputer,
            computerLabel = computerTabLabel,
            computerOnline = state.connection.isComputerConnected && state.connection.isOnline,
            computerConnecting = state.authBusy,
            onSelectComputer = { state.switchChatTarget(ChatTarget.Computer) },
            onSelectPhone = { state.switchChatTarget(ChatTarget.Phone) },
        )

        Spacer(Modifier.height(8.dp))
        AnimatedContent(
            targetState = usingComputer,
            transitionSpec = { fadeIn(tween(180)) togetherWith fadeOut(tween(120)) },
            label = "welcome-hint",
        ) { isComp ->
            Text(
                text = if (isComp) {
                    "可直接操作电脑工作区、文件与审批"
                } else if (state.phoneModels.isNotEmpty()) {
                    val activePhoneName = state.phoneModels.firstOrNull { it.selected }?.displayName
                        ?: state.phoneModels.first().displayName
                    "手机直连 $activePhoneName · 随时可切回电脑"
                } else {
                    "无需电脑在线，用自己的 API 密钥直接在手机上对话"
                },
                style = MaterialTheme.typography.bodySmall,
                color = scheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        AnimatedContent(
            targetState = Pair(usingComputer, state.phoneModels.isEmpty()),
            transitionSpec = { fadeIn(tween(180)) togetherWith fadeOut(tween(120)) },
            label = "welcome-body",
        ) { (isComp, noPhoneModels) ->
            if (!isComp && noPhoneModels) {
                Column(
                    modifier = Modifier.fillMaxWidth().padding(top = 22.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Surface(
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(16.dp),
                        color = scheme.surface,
                        border = BorderStroke(1.dp, scheme.outlineVariant),
                    ) {
                        Column(
                            modifier = Modifier.padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text("添加手机直连模型", style = MaterialTheme.typography.titleSmall)
                            Text(
                                "支持 DeepSeek、小米 MiMo、OpenAI、Claude、通义千问等标准 API。电脑连接会保留在后台，随时一键切回。",
                                style = MaterialTheme.typography.bodySmall,
                                color = scheme.onSurfaceVariant,
                            )
                            Button(
                                onClick = { state.showAddServiceSheet = true },
                                shape = RoundedCornerShape(12.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = scheme.secondary,
                                    contentColor = scheme.onSecondary,
                                ),
                            ) {
                                Text("添加手机模型服务")
                            }
                        }
                    }
                }
            } else {
                val cards = if (isComp) computerPrompts else phonePrompts
                Column(
                    modifier = Modifier.fillMaxWidth().padding(top = 24.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    cards.chunked(2).forEach { pair ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(IntrinsicSize.Max),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            pair.forEach { (iconRes, title, prompt) ->
                                Surface(
                                    modifier = Modifier
                                        .weight(1f)
                                        .fillMaxHeight()
                                        .clickable { state.draft = prompt },
                                    shape = RoundedCornerShape(16.dp),
                                    color = scheme.surface,
                                    border = BorderStroke(1.dp, scheme.outlineVariant),
                                ) {
                                    Column(
                                        modifier = Modifier.padding(14.dp),
                                        verticalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Icon(
                                            painter = painterResource(iconRes),
                                            contentDescription = null,
                                            modifier = Modifier.size(18.dp),
                                            tint = scheme.secondary,
                                        )
                                        Text(
                                            text = title,
                                            style = MaterialTheme.typography.titleSmall,
                                            color = scheme.onSurface,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Text(
                                            text = prompt,
                                            style = MaterialTheme.typography.bodySmall,
                                            color = scheme.onSurfaceVariant,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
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
private fun TargetModeSegmentedSwitch(
    usingComputer: Boolean,
    computerLabel: String,
    computerOnline: Boolean,
    computerConnecting: Boolean,
    onSelectComputer: () -> Unit,
    onSelectPhone: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    val compBg by animateColorAsState(
        targetValue = if (usingComputer) scheme.surface else scheme.surfaceVariant.copy(alpha = 0f),
        animationSpec = tween(180),
        label = "comp-bg",
    )
    val phoneBg by animateColorAsState(
        targetValue = if (!usingComputer) scheme.surface else scheme.surfaceVariant.copy(alpha = 0f),
        animationSpec = tween(180),
        label = "phone-bg",
    )
    Surface(
        shape = RoundedCornerShape(999.dp),
        color = scheme.surfaceVariant.copy(alpha = 0.85f),
        border = BorderStroke(1.dp, scheme.outlineVariant),
    ) {
        Row(
            modifier = Modifier.padding(3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Surface(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .clickable(enabled = !computerConnecting, onClick = onSelectComputer),
                shape = RoundedCornerShape(999.dp),
                color = compBg,
                shadowElevation = if (usingComputer) 1.dp else 0.dp,
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (computerConnecting) {
                        CircularProgressIndicator(modifier = Modifier.size(12.dp), strokeWidth = 1.6.dp)
                    } else if (computerOnline) {
                        WeftStatusDot(online = true)
                    } else {
                        Icon(
                            painter = painterResource(R.drawable.wm_pc),
                            contentDescription = null,
                            modifier = Modifier.size(13.dp),
                            tint = if (usingComputer) scheme.secondary else scheme.onSurfaceVariant,
                        )
                    }
                    Text(
                        text = computerLabel,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = if (usingComputer) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (usingComputer) scheme.onSurface else scheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.widthIn(max = 155.dp),
                    )
                }
            }

            Surface(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .clickable(onClick = onSelectPhone),
                shape = RoundedCornerShape(999.dp),
                color = phoneBg,
                shadowElevation = if (!usingComputer) 1.dp else 0.dp,
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.wm_phone),
                        contentDescription = null,
                        modifier = Modifier.size(13.dp),
                        tint = if (!usingComputer) scheme.secondary else scheme.onSurfaceVariant,
                    )
                    Text(
                        text = "手机直连",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = if (!usingComputer) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (!usingComputer) scheme.onSurface else scheme.onSurfaceVariant,
                        maxLines = 1,
                    )
                }
            }
        }
    }
}

@Composable
private fun UserBubbleRow(
    row: TimelineRow.UserMessage,
    onResolveImage: (MessageImageItem, (String) -> Unit) -> Unit = { _, _ -> },
    onImageClick: (String, String) -> Unit = { _, _ -> },
) {
    val scheme = MaterialTheme.colorScheme
    val hasImages = row.images.isNotEmpty()
    val displayText = if (hasImages && row.text.trim() in setOf("[图片]", "[附件]")) "" else row.text

    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        // Render image thumbnail cards right above / attached to the user's message (just like desktop)
        if (hasImages) {
            val single = row.images.size == 1
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.horizontalScroll(rememberScrollState()),
            ) {
                row.images.forEach { img ->
                    ChatMessageThumbnailCard(
                        item = img,
                        large = single,
                        onResolveImage = onResolveImage,
                        onClick = { resolvedPath -> onImageClick(resolvedPath, img.name) },
                    )
                }
            }
        }

        if (displayText.isNotBlank() || row.attachments.isNotEmpty()) {
            Surface(
                modifier = Modifier.widthIn(max = 310.dp),
                shape = RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp, bottomStart = 18.dp, bottomEnd = 6.dp),
                color = scheme.primaryContainer,
            ) {
                Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                    if (row.attachments.isNotEmpty()) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            modifier = Modifier.padding(bottom = if (displayText.isNotBlank()) 6.dp else 0.dp),
                        ) {
                            row.attachments.forEach { name ->
                                Surface(
                                    shape = RoundedCornerShape(8.dp),
                                    color = scheme.surface.copy(alpha = 0.7f),
                                ) {
                                    Text(
                                        text = name,
                                        style = MaterialTheme.typography.labelMedium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                                    )
                                }
                            }
                        }
                    }
                    if (displayText.isNotBlank()) {
                        SelectionContainer {
                            Text(
                                text = displayText,
                                style = MaterialTheme.typography.bodyLarge,
                                color = scheme.onPrimaryContainer,
                            )
                        }
                    }
                }
            }
        }
        if (row.pending) {
            Text(
                text = "正在发送…",
                style = MaterialTheme.typography.bodySmall,
                color = scheme.onSurfaceVariant,
                modifier = Modifier.padding(top = 1.dp, end = 4.dp),
            )
        }
    }
}

@Composable
private fun ChatMessageThumbnailCard(
    item: MessageImageItem,
    large: Boolean,
    onResolveImage: (MessageImageItem, (String) -> Unit) -> Unit,
    onClick: (String) -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    var resolvedPath by remember(item.id, item.localPath) { mutableStateOf(item.localPath) }
    LaunchedEffect(item.id, item.localPath, item.remoteDurableId) {
        if (resolvedPath.isBlank() || !java.io.File(resolvedPath).isFile) {
            onResolveImage(item) { path -> resolvedPath = path }
        }
    }
    val thumbBitmap = remember(resolvedPath) {
        if (resolvedPath.isNotBlank() && java.io.File(resolvedPath).isFile) {
            runCatching {
                val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeFile(resolvedPath, opts)
                val maxDim = maxOf(opts.outWidth, opts.outHeight).coerceAtLeast(1)
                var sample = 1
                while (maxDim / sample > 512) sample *= 2
                BitmapFactory.decodeFile(
                    resolvedPath,
                    BitmapFactory.Options().apply { inSampleSize = sample },
                )
            }.getOrNull()
        } else null
    }

    val cardW = if (large) 204.dp else 132.dp
    val cardH = if (large) 168.dp else 132.dp
    Surface(
        modifier = Modifier
            .size(width = cardW, height = cardH)
            .clip(RoundedCornerShape(16.dp))
            .clickable(enabled = resolvedPath.isNotBlank()) { onClick(resolvedPath) },
        shape = RoundedCornerShape(16.dp),
        color = scheme.surfaceVariant,
        border = BorderStroke(1.dp, scheme.outlineVariant),
    ) {
        Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            if (thumbBitmap != null) {
                Image(
                    bitmap = thumbBitmap.asImageBitmap(),
                    contentDescription = item.name,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize(),
                )
                // Subtle bottom-right badge hinting tap to view/markup
                Surface(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(6.dp),
                    shape = RoundedCornerShape(999.dp),
                    color = Color.Black.copy(alpha = 0.52f),
                ) {
                    Text(
                        text = "查看/标记",
                        style = MaterialTheme.typography.labelSmall,
                        color = Color.White,
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                    )
                }
            } else {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.wm_image),
                        contentDescription = null,
                        modifier = Modifier.size(22.dp),
                        tint = scheme.onSurfaceVariant,
                    )
                    Text(
                        text = item.name.take(14),
                        style = MaterialTheme.typography.labelSmall,
                        color = scheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

@Composable
private fun AssistantMessageRow(
    row: TimelineRow.AssistantMessage,
    isLast: Boolean,
    canRegenerate: Boolean,
    onCopy: (String) -> Unit,
    onRegenerate: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    var showReasoning by remember(row.id) { mutableStateOf(false) }
    var elapsedSec by remember(row.id) { mutableIntStateOf(0) }
    var frozenThinkSec by remember(row.id) { mutableIntStateOf(0) }
    val isActivelyThinking = row.streaming && row.text.isBlank()

    LaunchedEffect(row.id, isActivelyThinking) {
        if (isActivelyThinking) {
            while (true) {
                delay(1_000L)
                elapsedSec += 1
                frozenThinkSec = elapsedSec
            }
        } else if (elapsedSec > 0 && frozenThinkSec == 0) {
            frozenThinkSec = elapsedSec
        }
    }

    val pulseTransition = rememberInfiniteTransition(label = "think-pulse")
    val pulseAlpha by pulseTransition.animateFloat(
        initialValue = 1f,
        targetValue = 0.3f,
        animationSpec = infiniteRepeatable(
            animation = tween(720),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "think-dot-alpha",
    )

    val phaseBaseLabel = when (row.phase) {
        "reasoning" -> "正在思考"
        "memory" -> "正在读取记忆"
        "loading" -> "正在加载模型"
        "retrying" -> "响应较慢，正在重试"
        "tool" -> "正在执行步骤"
        "answering" -> "正在生成回复"
        else -> "正在思考"
    }
    val liveStatusLabel = if (elapsedSec > 0) "$phaseBaseLabel · ${elapsedSec}s" else "$phaseBaseLabel…"

    Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (row.reasoning.isNotBlank()) {
            val headerLabel = if (isActivelyThinking) {
                if (elapsedSec > 0) "正在思考 · ${elapsedSec}s" else "正在思考…"
            } else {
                if (frozenThinkSec > 0) "已思考 ${frozenThinkSec}s · 点击查看过程" else "思考过程"
            }
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = scheme.surfaceVariant.copy(alpha = if (isActivelyThinking) 0.72f else 0.55f),
                border = if (isActivelyThinking) BorderStroke(1.dp, scheme.secondary.copy(alpha = 0.28f)) else null,
                modifier = Modifier.fillMaxWidth().clickable { showReasoning = !showReasoning },
            ) {
                Column(modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                        if (isActivelyThinking) {
                            Box(
                                modifier = Modifier
                                    .size(7.dp)
                                    .alpha(pulseAlpha)
                                    .clip(CircleShape)
                                    .background(scheme.secondary),
                            )
                        }
                        Text(
                            text = headerLabel,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = if (isActivelyThinking) FontWeight.SemiBold else FontWeight.Medium,
                            color = if (isActivelyThinking) scheme.secondary else scheme.onSurfaceVariant,
                            modifier = Modifier.weight(1f),
                        )
                        Icon(
                            painter = painterResource(if (showReasoning) R.drawable.wm_down else R.drawable.wm_right),
                            contentDescription = null,
                            modifier = Modifier.size(14.dp),
                            tint = scheme.onSurfaceVariant,
                        )
                    }
                    if (isActivelyThinking && !showReasoning) {
                        val liveTail = row.reasoning.trim().lineSequence().lastOrNull { it.isNotBlank() }.orEmpty().takeLast(96)
                        if (liveTail.isNotBlank()) {
                            Text(
                                text = liveTail,
                                style = MaterialTheme.typography.bodySmall,
                                color = scheme.onSurfaceVariant.copy(alpha = 0.85f),
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.padding(top = 5.dp),
                            )
                        }
                    }
                    AnimatedVisibility(visible = showReasoning) {
                        Text(
                            text = row.reasoning,
                            style = MaterialTheme.typography.bodySmall,
                            color = scheme.onSurfaceVariant,
                            modifier = Modifier.padding(top = 6.dp),
                        )
                    }
                }
            }
        }

        if (row.text.isNotBlank()) {
            if (row.streaming) {
                WeftMarkdown(text = row.text, onCopyCode = onCopy)
            } else {
                SelectionContainer {
                    WeftMarkdown(text = row.text, onCopyCode = onCopy)
                }
            }
        } else if (row.streaming && row.reasoning.isBlank()) {
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = scheme.surfaceVariant.copy(alpha = 0.65f),
                border = BorderStroke(1.dp, scheme.outlineVariant.copy(alpha = 0.7f)),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(7.dp)
                            .alpha(pulseAlpha)
                            .clip(CircleShape)
                            .background(scheme.secondary),
                    )
                    Text(
                        text = liveStatusLabel,
                        style = MaterialTheme.typography.labelMedium,
                        color = scheme.onSurfaceVariant,
                    )
                }
            }
        }

        if (!row.streaming && row.text.isNotBlank()) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = { onCopy(row.text) }, modifier = Modifier.size(30.dp)) {
                    Icon(
                        painter = painterResource(R.drawable.wm_copy),
                        contentDescription = "复制回复",
                        modifier = Modifier.size(15.dp),
                        tint = scheme.onSurfaceVariant,
                    )
                }
                if (isLast && canRegenerate) {
                    IconButton(onClick = onRegenerate, modifier = Modifier.size(30.dp)) {
                        Icon(
                            painter = painterResource(R.drawable.wm_refresh),
                            contentDescription = "重新生成",
                            modifier = Modifier.size(15.dp),
                            tint = scheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ProgressGroupCard(
    row: TimelineRow.ProgressGroup,
    expanded: Boolean,
    onToggle: () -> Unit,
    onStop: (() -> Unit)? = null,
) {
    val scheme = MaterialTheme.colorScheme
    val isFailed = row.state == "failed"
    val isInterrupted = row.state == "interrupted"
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        color = scheme.surface,
        border = BorderStroke(
            1.dp,
            when {
                isFailed -> scheme.error.copy(alpha = 0.45f)
                row.running -> scheme.secondary.copy(alpha = 0.4f)
                else -> scheme.outlineVariant
            },
        ),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(onClick = onToggle)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                when {
                    row.running -> {
                        CircularProgressIndicator(
                            modifier = Modifier.size(14.dp),
                            strokeWidth = 1.8.dp,
                            color = scheme.secondary,
                        )
                    }
                    isFailed || isInterrupted -> {
                        Icon(
                            painter = painterResource(R.drawable.wm_warning),
                            contentDescription = null,
                            modifier = Modifier.size(15.dp),
                            tint = if (isFailed) scheme.error else scheme.onSurfaceVariant,
                        )
                    }
                    else -> {
                        Icon(
                            painter = painterResource(R.drawable.wm_check),
                            contentDescription = null,
                            modifier = Modifier.size(15.dp),
                            tint = scheme.secondary,
                        )
                    }
                }
                Text(
                    text = row.summary,
                    style = MaterialTheme.typography.labelLarge,
                    color = when {
                        isFailed -> scheme.error
                        row.running -> scheme.onSurface
                        else -> scheme.onSurfaceVariant
                    },
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (row.running && onStop != null) {
                    Surface(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .clickable(onClick = onStop),
                        shape = RoundedCornerShape(999.dp),
                        color = scheme.errorContainer,
                    ) {
                        Text(
                            text = "停止",
                            style = MaterialTheme.typography.labelSmall,
                            color = scheme.onErrorContainer,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp),
                        )
                    }
                }
                Icon(
                    painter = painterResource(if (expanded) R.drawable.wm_down else R.drawable.wm_right),
                    contentDescription = null,
                    modifier = Modifier.size(14.dp),
                    tint = scheme.onSurfaceVariant,
                )
            }
            val liveOutputTail = if (row.running && !expanded) {
                row.steps.lastOrNull { it.state == "running" }?.detail?.takeIf { it.startsWith("↳ ") }
            } else null
            if (liveOutputTail != null) {
                Text(
                    text = liveOutputTail,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 11.sp,
                    color = scheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 14.dp, end = 12.dp, bottom = 9.dp),
                )
            }
            AnimatedVisibility(visible = expanded) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 12.dp, end = 12.dp, bottom = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    row.steps.forEach { step ->
                        val (badgeText, badgeColor) = when (step.state) {
                            "running" -> "运行中" to scheme.secondary
                            "failed" -> "失败" to scheme.error
                            "cancelled" -> "已中断" to scheme.onSurfaceVariant
                            else -> "已完成" to scheme.onSurfaceVariant
                        }
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .background(scheme.surfaceVariant.copy(alpha = 0.55f))
                                .padding(horizontal = 10.dp, vertical = 7.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = step.title,
                                    style = MaterialTheme.typography.labelMedium,
                                    color = if (step.state == "failed") scheme.error else scheme.onSurface,
                                    modifier = Modifier.weight(1f),
                                )
                                Text(
                                    text = badgeText,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = badgeColor,
                                )
                            }
                            if (step.detail.isNotBlank()) {
                                Text(
                                    text = step.detail,
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                    color = scheme.onSurfaceVariant,
                                    maxLines = 4,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.padding(top = 3.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ApprovalActionCard(
    item: ApprovalItem,
    projects: List<HostProject>,
    activeProjectId: String,
    onDecide: (Boolean, String?, String?) -> Unit,
    onOpenWorkSession: (String) -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    val availableProjects = remember(projects) { projects.filter { !it.revoked && it.id.isNotBlank() } }
    var selectedProjectId by remember(item.id, availableProjects, activeProjectId) {
        mutableStateOf(
            item.workProjectId.takeIf { id -> availableProjects.any { it.id == id } }
                ?: activeProjectId.takeIf { id -> availableProjects.any { it.id == id } }
                ?: availableProjects.firstOrNull()?.id.orEmpty(),
        )
    }

    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        color = scheme.surface,
        border = BorderStroke(1.dp, scheme.secondary.copy(alpha = 0.4f)),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(
                    painter = painterResource(if (item.isWorkSwitch) R.drawable.wm_folder else R.drawable.wm_shield),
                    contentDescription = null,
                    modifier = Modifier.size(18.dp),
                    tint = scheme.secondary,
                )
                Text(item.title, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
            }
            if (item.detail.isNotBlank()) {
                Text(item.detail, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
            }
            if (item.command.isNotBlank()) {
                Text(
                    text = item.command,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(8.dp))
                        .background(scheme.surfaceVariant)
                        .padding(10.dp),
                )
            }
            if (item.status == "pending") {
                if (item.isWorkSwitch) {
                    if (availableProjects.isNotEmpty()) {
                        Text(
                            text = "选择电脑工作目录：",
                            style = MaterialTheme.typography.labelMedium,
                            color = scheme.onSurfaceVariant,
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            availableProjects.forEach { proj ->
                                val selected = proj.id == selectedProjectId
                                WeftActionPill(
                                    label = proj.name,
                                    iconRes = R.drawable.wm_folder,
                                    selected = selected,
                                    onClick = { selectedProjectId = proj.id },
                                )
                            }
                        }
                    } else {
                        Text(
                            text = "电脑端还没有添加项目目录，请先在电脑端添加后再切换。",
                            style = MaterialTheme.typography.bodySmall,
                            color = scheme.error,
                        )
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            onClick = { onDecide(true, "once", selectedProjectId) },
                            enabled = selectedProjectId.isNotBlank(),
                            shape = RoundedCornerShape(10.dp),
                        ) {
                            Text("切换并继续")
                        }
                        OutlinedButton(
                            onClick = { onDecide(false, null, null) },
                            shape = RoundedCornerShape(10.dp),
                        ) {
                            Text("留在对话")
                        }
                    }
                } else {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Button(onClick = { onDecide(true, "once", null) }, shape = RoundedCornerShape(10.dp)) {
                            Text("允许一次")
                        }
                        if (item.canConversationCategory) {
                            OutlinedButton(
                                onClick = { onDecide(true, "conversation-category", null) },
                                shape = RoundedCornerShape(10.dp),
                            ) {
                                Text("本对话同类放行")
                            }
                        }
                        OutlinedButton(
                            onClick = { onDecide(false, null, null) },
                            shape = RoundedCornerShape(10.dp),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = scheme.error),
                        ) {
                            Text("拒绝")
                        }
                    }
                }
            } else {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        text = when {
                            item.outcome == "rejected" -> if (item.isWorkSwitch) "已留在对话" else "已拒绝"
                            item.status == "unavailable" -> "该确认已失效"
                            item.isWorkSwitch -> "已切换到工作模式"
                            else -> "已处理，等待电脑确认"
                        },
                        style = MaterialTheme.typography.labelMedium,
                        color = scheme.onSurfaceVariant,
                    )
                    if (item.isWorkSwitch && item.outcome != "rejected" && item.workSessionId.isNotBlank()) {
                        OutlinedButton(
                            onClick = { onOpenWorkSession(item.workSessionId) },
                            shape = RoundedCornerShape(10.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                        ) {
                            Text("打开工作对话", style = MaterialTheme.typography.labelMedium)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun QuestionActionCard(
    item: QuestionItem,
    onSubmit: (String) -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    var customAnswer by remember(item.rpcId) { mutableStateOf("") }

    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        color = scheme.surface,
        border = BorderStroke(1.dp, scheme.outlineVariant),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(item.prompt, style = MaterialTheme.typography.titleSmall)
            if (item.status == "pending") {
                item.options.forEach { opt ->
                    OutlinedButton(
                        onClick = { onSubmit(opt.label) },
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(10.dp),
                    ) {
                        Text(opt.label)
                    }
                }
                if (item.allowFreeText) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(
                            value = customAnswer,
                            onValueChange = { customAnswer = it },
                            placeholder = { Text("输入回复…") },
                            singleLine = true,
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(10.dp),
                        )
                        Button(
                            onClick = { onSubmit(customAnswer) },
                            enabled = customAnswer.isNotBlank(),
                            shape = RoundedCornerShape(10.dp),
                        ) {
                            Text("提交")
                        }
                    }
                }
            } else {
                Text(
                    text = item.answerSummary.ifBlank { "已提交回答" },
                    style = MaterialTheme.typography.labelMedium,
                    color = scheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun StatusNoteRow(row: TimelineRow.StatusNote) {
    val scheme = MaterialTheme.colorScheme
    Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
        Text(
            text = row.text,
            style = MaterialTheme.typography.bodySmall,
            color = if (row.isError) scheme.error else scheme.onSurfaceVariant,
            modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .background(if (row.isError) scheme.errorContainer else scheme.surfaceVariant)
                .padding(horizontal = 12.dp, vertical = 5.dp),
        )
    }
}

@Composable
private fun ChatComposerBar(
    state: WeftAppState,
    onPickAttachment: () -> Unit,
    onVoiceInput: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    var approvalMenuOpen by remember { mutableStateOf(false) }
    val isComputerChat = state.isUsingComputer && state.activeConversation?.isPhone != true
    val canSend = state.draft.isNotBlank() || state.draftAttachments.isNotEmpty()

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        // 2.5s Voice confirmation banner (if voice command arrived while in-app)
        state.pendingVoiceConfirm?.let { vc ->
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
                color = scheme.secondaryContainer.copy(alpha = 0.6f),
                border = BorderStroke(1.dp, scheme.secondary.copy(alpha = 0.35f)),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "语音「${vc.text.take(22)}」",
                        style = MaterialTheme.typography.labelMedium,
                        color = scheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Surface(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .clickable { state.resolveVoiceConfirm(vc.id, TurnIntent.Steer) },
                        shape = RoundedCornerShape(999.dp),
                        color = scheme.secondary,
                    ) {
                        Text(
                            text = "插话",
                            style = MaterialTheme.typography.labelSmall,
                            color = scheme.onSecondary,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                        )
                    }
                    Surface(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .clickable { state.resolveVoiceConfirm(vc.id, TurnIntent.Queue) },
                        shape = RoundedCornerShape(999.dp),
                        color = scheme.surface,
                        border = BorderStroke(1.dp, scheme.outlineVariant),
                    ) {
                        Text(
                            text = "排队",
                            style = MaterialTheme.typography.labelSmall,
                            color = scheme.onSurface,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                        )
                    }
                    Surface(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .clickable { state.resolveVoiceConfirm(vc.id, null) },
                        shape = RoundedCornerShape(999.dp),
                        color = scheme.surfaceVariant,
                    ) {
                        Text(
                            text = "撤销",
                            style = MaterialTheme.typography.labelSmall,
                            color = scheme.onSurfaceVariant,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                        )
                    }
                }
            }
        }

        // Queued follow-up instructions strip (FIFO queue, max 5, with Promote / Resume / Cancel)
        if (state.queuedTurns.isNotEmpty()) {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
                color = scheme.surface,
                border = BorderStroke(1.dp, scheme.outlineVariant),
            ) {
                Column(
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = if (state.turnQueuePaused) {
                                "队列已暂停 · ${state.queuedTurns.size}/${AndroidTurnCoordinator.MAX_QUEUE_SIZE}"
                            } else {
                                "排队中 · ${state.queuedTurns.size}/${AndroidTurnCoordinator.MAX_QUEUE_SIZE}"
                            },
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = if (state.turnQueuePaused) scheme.error else scheme.secondary,
                            modifier = Modifier.weight(1f),
                        )
                        if (state.turnQueuePaused) {
                            Text(
                                text = "继续队列",
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = scheme.secondary,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable { state.resumeQueuedTurns() }
                                    .padding(horizontal = 6.dp, vertical = 2.dp),
                            )
                        }
                        Text(
                            text = "清空",
                            style = MaterialTheme.typography.labelSmall,
                            color = scheme.onSurfaceVariant,
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .clickable { state.clearQueuedTurns() }
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                        )
                    }
                    state.queuedTurns.forEachIndexed { idx, item ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(scheme.surfaceVariant.copy(alpha = 0.55f))
                                .padding(horizontal = 9.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = "${idx + 1}. ${item.text}",
                                style = MaterialTheme.typography.bodySmall,
                                color = scheme.onSurface,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = "插话",
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = scheme.secondary,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(scheme.secondaryContainer.copy(alpha = 0.7f))
                                    .clickable { state.promoteQueuedTurn(item.id) }
                                    .padding(horizontal = 8.dp, vertical = 2.dp),
                            )
                            IconButton(
                                onClick = { state.cancelQueuedTurn(item.id) },
                                modifier = Modifier.size(22.dp),
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.wm_close),
                                    contentDescription = "取消排队",
                                    modifier = Modifier.size(12.dp),
                                    tint = scheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                }
            }
        }

        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(22.dp),
            color = scheme.surface,
            border = BorderStroke(1.dp, scheme.outlineVariant),
            shadowElevation = 2.dp,
        ) {
            Column(modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp)) {
                if (state.draftAttachments.isNotEmpty()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(bottom = 10.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        state.draftAttachments.forEach { att ->
                            val thumbBitmap = remember(att.id, att.filePath) {
                                if (att.kind == "image" && att.filePath.isNotBlank()) {
                                    runCatching {
                                        val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                                        BitmapFactory.decodeFile(att.filePath, opts)
                                        val maxDim = maxOf(opts.outWidth, opts.outHeight).coerceAtLeast(1)
                                        var sample = 1
                                        while (maxDim / sample > 256) sample *= 2
                                        BitmapFactory.decodeFile(
                                            att.filePath,
                                            BitmapFactory.Options().apply { inSampleSize = sample },
                                        )
                                    }.getOrNull()
                                } else null
                            }
                            if (thumbBitmap != null) {
                                Box(modifier = Modifier.size(64.dp)) {
                                    Surface(
                                        modifier = Modifier
                                            .fillMaxSize()
                                            .clip(RoundedCornerShape(14.dp))
                                            .clickable {
                                                state.openImageViewer(
                                                    localPath = att.filePath,
                                                    title = att.name,
                                                    startEdit = false,
                                                    draftAttachmentId = att.id,
                                                )
                                            },
                                        shape = RoundedCornerShape(14.dp),
                                        border = BorderStroke(1.dp, scheme.outlineVariant),
                                    ) {
                                        Image(
                                            bitmap = thumbBitmap.asImageBitmap(),
                                            contentDescription = att.name,
                                            contentScale = ContentScale.Crop,
                                            modifier = Modifier.fillMaxSize(),
                                        )
                                    }
                                    Box(
                                        modifier = Modifier
                                            .align(Alignment.TopEnd)
                                            .padding(4.dp)
                                            .size(20.dp)
                                            .clip(CircleShape)
                                            .background(Color.Black.copy(alpha = 0.65f))
                                            .clickable { state.removeAttachment(att.id) },
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Icon(
                                            painter = painterResource(R.drawable.wm_close),
                                            contentDescription = "移除图片",
                                            modifier = Modifier.size(11.dp),
                                            tint = Color.White,
                                        )
                                    }
                                }
                            } else {
                                Surface(
                                    shape = RoundedCornerShape(12.dp),
                                    color = scheme.surfaceVariant,
                                    border = BorderStroke(1.dp, scheme.outlineVariant),
                                ) {
                                    Row(
                                        modifier = Modifier.padding(start = 10.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Icon(
                                            painter = painterResource(if (att.kind == "image") R.drawable.wm_image else R.drawable.wm_file),
                                            contentDescription = null,
                                            modifier = Modifier.size(16.dp),
                                            tint = scheme.secondary,
                                        )
                                        Text(
                                            text = att.name,
                                            style = MaterialTheme.typography.labelMedium,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.widthIn(max = 128.dp),
                                        )
                                        IconButton(
                                            onClick = { state.removeAttachment(att.id) },
                                            modifier = Modifier.size(22.dp),
                                        ) {
                                            Icon(
                                                painter = painterResource(R.drawable.wm_close),
                                                contentDescription = "移除附件",
                                                modifier = Modifier.size(12.dp),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                val haptic = LocalHapticFeedback.current
                val density = LocalDensity.current
                val focusManager = LocalFocusManager.current
                val keyboardController = LocalSoftwareKeyboardController.current
                val dragThresholdPx = with(density) { 48.dp.toPx() }
                val touchSlopPx = with(density) { 18.dp.toPx() }

                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 36.dp, max = 120.dp)
                        .padding(horizontal = 4.dp, vertical = 4.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    if (state.draft.isEmpty()) {
                        Text(
                            text = when {
                                state.isRunning -> "输入可随时插话或排队，不打断当前进度…"
                                state.approvalMode == ApprovalMode.Plan && isComputerChat -> "计划模式：描述目标，只分析规划不改文件…"
                                else -> "向 M-Weft 说说你的目标…"
                            },
                            style = MaterialTheme.typography.bodyLarge,
                            color = scheme.onSurfaceVariant.copy(alpha = 0.7f),
                        )
                    }
                    BasicTextField(
                        value = state.draft,
                        onValueChange = { state.draft = it },
                        modifier = Modifier.fillMaxWidth(),
                        textStyle = TextStyle(
                            color = scheme.onSurface,
                            fontSize = 15.sp,
                            lineHeight = 22.sp,
                        ),
                        cursorBrush = SolidColor(scheme.primary),
                        maxLines = 5,
                    )
                }

                Spacer(Modifier.height(6.dp))

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Surface(
                        modifier = Modifier
                            .size(34.dp)
                            .clip(CircleShape)
                            .clickable(onClick = onPickAttachment),
                        shape = CircleShape,
                        color = scheme.surfaceVariant,
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                painter = painterResource(R.drawable.wm_plus),
                                contentDescription = "添加附件",
                                modifier = Modifier.size(18.dp),
                                tint = scheme.onSurfaceVariant,
                            )
                        }
                    }

                    Row(
                        modifier = Modifier
                            .weight(1f)
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        // 1) Compact Model Picker Pill right inside the composer bar
                        val compactModel = shortModelLabel(
                            state.selectedModel?.displayName.orEmpty(),
                            fallback = if (isComputerChat) "选模型" else "手机模型",
                        )
                        WeftActionPill(
                            label = compactModel,
                            iconRes = if (isComputerChat) R.drawable.wm_model else R.drawable.wm_phone,
                            selected = !isComputerChat,
                            onClick = { state.showModelSheet = true },
                        )

                        // 2) Thinking Mode Pill (Off / Low / Medium / High) when supported
                        if (state.canToggleThinking) {
                            var thinkingMenuOpen by remember { mutableStateOf(false) }
                            val isThinkingOn = state.thinkingEffort != ThinkingEffort.Off
                            Box {
                                WeftActionPill(
                                    label = if (isThinkingOn) "思考·${state.thinkingEffort.shortLabel}" else "思考·关",
                                    selected = isThinkingOn,
                                    accent = isThinkingOn,
                                    onClick = { thinkingMenuOpen = true },
                                )
                                DropdownMenu(
                                    expanded = thinkingMenuOpen,
                                    onDismissRequest = { thinkingMenuOpen = false },
                                    containerColor = scheme.surface,
                                    tonalElevation = 0.dp,
                                    shadowElevation = 6.dp,
                                    shape = RoundedCornerShape(14.dp),
                                ) {
                                    ThinkingEffort.entries.forEach { level ->
                                        val chosen = state.thinkingEffort == level
                                        DropdownMenuItem(
                                            text = {
                                                Text(
                                                    text = when (level) {
                                                        ThinkingEffort.Off -> "关闭思考（快速回复）"
                                                        ThinkingEffort.Low -> "低 · 轻度思考"
                                                        ThinkingEffort.Medium -> "中 · 均衡思考"
                                                        ThinkingEffort.High -> "高 · 深度思考"
                                                    },
                                                    fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Medium,
                                                    color = if (chosen) scheme.secondary else scheme.onSurface,
                                                )
                                            },
                                            trailingIcon = if (chosen) {
                                                {
                                                    Icon(
                                                        painterResource(R.drawable.wm_check),
                                                        null,
                                                        modifier = Modifier.size(16.dp),
                                                        tint = scheme.secondary,
                                                    )
                                                }
                                            } else null,
                                            onClick = {
                                                thinkingMenuOpen = false
                                                state.setSessionThinkingEffort(level)
                                            },
                                        )
                                    }
                                }
                            }
                        }

                        // 3) Approval Mode Pill (Computer chat only)
                        if (isComputerChat) {
                            Box {
                                val isPlan = state.approvalMode == ApprovalMode.Plan
                                WeftActionPill(
                                    label = state.approvalMode.shortLabel,
                                    iconRes = if (isPlan) R.drawable.wm_goal else R.drawable.wm_shield,
                                    selected = !isPlan && state.approvalMode != ApprovalMode.Auto,
                                    accent = isPlan,
                                    onClick = { approvalMenuOpen = true },
                                )
                                DropdownMenu(
                                    expanded = approvalMenuOpen,
                                    onDismissRequest = { approvalMenuOpen = false },
                                    containerColor = scheme.surface,
                                    tonalElevation = 0.dp,
                                    shadowElevation = 6.dp,
                                    shape = RoundedCornerShape(14.dp),
                                ) {
                                    ApprovalMode.entries.forEach { mode ->
                                        val isChosen = state.approvalMode == mode
                                        DropdownMenuItem(
                                            text = {
                                                Column(modifier = Modifier.padding(vertical = 2.dp)) {
                                                    Text(
                                                        text = mode.label,
                                                        fontWeight = if (isChosen) FontWeight.SemiBold else FontWeight.Medium,
                                                        color = if (isChosen) scheme.secondary else scheme.onSurface,
                                                    )
                                                    Text(
                                                        mode.description,
                                                        style = MaterialTheme.typography.bodySmall,
                                                        color = scheme.onSurfaceVariant,
                                                    )
                                                }
                                            },
                                            trailingIcon = if (isChosen) {
                                                {
                                                    Icon(
                                                        painterResource(R.drawable.wm_check),
                                                        null,
                                                        modifier = Modifier.size(16.dp),
                                                        tint = scheme.secondary,
                                                    )
                                                }
                                            } else null,
                                            onClick = {
                                                approvalMenuOpen = false
                                                state.setHostApprovalMode(mode)
                                            },
                                        )
                                    }
                                }
                            }
                        }
                    }

                    // Unified Voice Button: Tap = Full-Screen Voice Call, Hold = Voice Bar (zero paste conflict!)
                    Surface(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .pointerInput(state.isRunning) {
                                awaitEachGesture {
                                    val down = awaitFirstDown(requireUnconsumed = false)
                                    val downPos = down.position
                                    down.consume()
                                    var movedTooMuch = false
                                    val liftedEarly = withTimeoutOrNull(240L) {
                                        while (true) {
                                            val ev = awaitPointerEvent()
                                            val ch = ev.changes.firstOrNull { it.id == down.id } ?: continue
                                            ch.consume()
                                            if (!ch.pressed) return@withTimeoutOrNull true
                                            if ((ch.position - downPos).getDistance() > touchSlopPx) {
                                                movedTooMuch = true
                                                return@withTimeoutOrNull true
                                            }
                                        }
                                    }
                                    if (liftedEarly != null) {
                                        if (!movedTooMuch) {
                                            focusManager.clearFocus(force = true)
                                            keyboardController?.hide()
                                            onVoiceInput()
                                        }
                                        return@awaitEachGesture
                                    }
                                    // Long-press on mic button -> Voice Bar (also works while running to steer/queue!)
                                    focusManager.clearFocus(force = true)
                                    keyboardController?.hide()
                                    haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                    state.startVoiceBar()
                                    var currentZone = VoiceBarZone.Send
                                    while (true) {
                                        val ev = awaitPointerEvent()
                                        val ch = ev.changes.firstOrNull { it.id == down.id } ?: break
                                        ch.consume()
                                        if (!ch.pressed) {
                                            state.finishVoiceBar()
                                            break
                                        }
                                        val dx = ch.position.x - downPos.x
                                        val dy = ch.position.y - downPos.y
                                        val nextZone = when {
                                            dy < -dragThresholdPx && dx < -dragThresholdPx * 0.45f -> VoiceBarZone.ToText
                                            dy < -dragThresholdPx && dx > dragThresholdPx * 0.45f -> VoiceBarZone.Cancel
                                            else -> VoiceBarZone.Send
                                        }
                                        if (nextZone != currentZone) {
                                            currentZone = nextZone
                                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            state.updateVoiceBarZone(nextZone)
                                        }
                                    }
                                }
                            },
                        shape = CircleShape,
                        color = scheme.secondaryContainer.copy(alpha = 0.75f),
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                painter = painterResource(R.drawable.wm_mic),
                                contentDescription = "轻点语音通话，长按发语音条",
                                modifier = Modifier.size(18.dp),
                                tint = scheme.secondary,
                            )
                        }
                    }

                    if (state.isRunning && canSend) {
                        // While running with non-empty draft: offer explicit Steer (插话) & Queue (排队) + independent Stop!
                        Surface(
                            modifier = Modifier
                                .height(34.dp)
                                .clip(RoundedCornerShape(999.dp))
                                .clickable { state.sendDraft(TurnIntent.Steer) },
                            shape = RoundedCornerShape(999.dp),
                            color = scheme.secondary,
                        ) {
                            Box(
                                contentAlignment = Alignment.Center,
                                modifier = Modifier.padding(horizontal = 11.dp),
                            ) {
                                Text(
                                    text = "插话",
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = scheme.onSecondary,
                                )
                            }
                        }
                        if (state.draftAttachments.isEmpty()) {
                            Surface(
                                modifier = Modifier
                                    .height(34.dp)
                                    .clip(RoundedCornerShape(999.dp))
                                    .clickable { state.sendDraft(TurnIntent.Queue) },
                                shape = RoundedCornerShape(999.dp),
                                color = scheme.surfaceVariant,
                                border = BorderStroke(1.dp, scheme.outlineVariant),
                            ) {
                                Box(
                                    contentAlignment = Alignment.Center,
                                    modifier = Modifier.padding(horizontal = 10.dp),
                                ) {
                                    Text(
                                        text = "排队",
                                        style = MaterialTheme.typography.labelMedium,
                                        fontWeight = FontWeight.Medium,
                                        color = scheme.onSurface,
                                    )
                                }
                            }
                        }
                    }

                    val activeAction = state.isRunning || canSend
                    Surface(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .clickable(enabled = activeAction) {
                                if (state.isRunning) state.stopReply() else state.sendDraft()
                            },
                        shape = CircleShape,
                        color = when {
                            state.isRunning -> scheme.primary
                            canSend -> scheme.secondary
                            else -> scheme.surfaceVariant
                        },
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            AnimatedContent(targetState = state.isRunning, label = "send-stop") { running ->
                                if (running) {
                                    Icon(
                                        painter = painterResource(R.drawable.wm_stop),
                                        contentDescription = "停止回复",
                                        modifier = Modifier.size(15.dp),
                                        tint = scheme.onPrimary,
                                    )
                                } else {
                                    Icon(
                                        painter = painterResource(R.drawable.wm_arrow),
                                        contentDescription = "发送",
                                        modifier = Modifier.size(17.dp),
                                        tint = if (canSend) scheme.onSecondary else scheme.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
