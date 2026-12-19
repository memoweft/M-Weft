package com.memoweft.weftmate.mobile.ui.tabs

import android.graphics.BitmapFactory
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.memoweft.weftmate.mobile.R
import com.memoweft.weftmate.mobile.core.WeftAppState
import com.memoweft.weftmate.mobile.ui.components.WeftEmptyState
import com.memoweft.weftmate.mobile.ui.components.WeftMarkdown
import kotlinx.coroutines.delay

@Composable
fun FeedScreen(
    state: WeftAppState,
    onBack: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    Column(modifier = modifier.fillMaxSize().background(scheme.background)) {
        TabHeaderBar(
            title = "动态",
            onBack = onBack,
            trailing = {
                if (state.unreadFeedCount > 0) {
                    TextButton(onClick = { state.markAllFeedRead() }) { Text("全部已读") }
                }
                if (state.connection.isComputerConnected) {
                    IconButton(onClick = { state.refreshFeed() }) {
                        Icon(painterResource(R.drawable.wm_refresh), "刷新", modifier = Modifier.size(19.dp))
                    }
                }
            },
        )

        when {
            !state.connection.isComputerConnected -> {
                WeftEmptyState(
                    iconRes = R.drawable.wm_bell,
                    title = "连接电脑后查看动态",
                    subtitle = "后台任务进度、定时提醒和审批通知会自动同步到这里。",
                    primaryLabel = "连接电脑",
                    onPrimary = { state.showConnectSheet = true },
                    modifier = Modifier.weight(1f),
                )
            }

            state.feedLoading && state.feedItems.isEmpty() -> {
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(modifier = Modifier.size(28.dp), strokeWidth = 2.dp)
                }
            }

            state.feedItems.isEmpty() -> {
                WeftEmptyState(
                    iconRes = R.drawable.wm_bell,
                    title = "暂时没有新动态",
                    subtitle = "电脑完成后台任务或需要你审批时，会第一时间显示在这里。",
                    modifier = Modifier.weight(1f),
                )
            }

            else -> {
                LazyColumn(
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    contentPadding = PaddingValues(
                        start = 16.dp,
                        top = 16.dp,
                        end = 16.dp,
                        bottom = 16.dp + WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding(),
                    ),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(state.feedItems, key = { it.id }) { item ->
                        Surface(
                            modifier = Modifier.fillMaxWidth().clickable { state.markFeedItemRead(item) },
                            shape = RoundedCornerShape(14.dp),
                            color = scheme.surface,
                            border = BorderStroke(1.dp, scheme.outlineVariant),
                        ) {
                            Row(
                                modifier = Modifier.padding(14.dp),
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                verticalAlignment = Alignment.Top,
                            ) {
                                if (!item.read) {
                                    Box(
                                        modifier = Modifier
                                            .padding(top = 6.dp)
                                            .size(8.dp)
                                            .clip(CircleShape)
                                            .background(scheme.secondary),
                                    )
                                }
                                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Text(item.title, style = MaterialTheme.typography.titleSmall)
                                    if (item.summary.isNotBlank()) {
                                        Text(
                                            text = item.summary,
                                            style = MaterialTheme.typography.bodySmall,
                                            color = scheme.onSurfaceVariant,
                                            maxLines = 3,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    if (item.at.isNotBlank()) {
                                        Text(
                                            text = item.at.take(19).replace('T', ' '),
                                            style = MaterialTheme.typography.bodySmall,
                                            color = scheme.onSurfaceVariant.copy(alpha = 0.7f),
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
fun GoalsScreen(
    state: WeftAppState,
    onBack: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    var showNewGoal by remember { mutableStateOf(false) }
    var goalTitle by remember { mutableStateOf("") }
    var goalSummary by remember { mutableStateOf("") }

    Column(modifier = modifier.fillMaxSize().background(scheme.background)) {
        TabHeaderBar(
            title = "目标与计划",
            onBack = onBack,
            trailing = {
                if (state.connection.isComputerConnected) {
                    IconButton(onClick = { showNewGoal = true }) {
                        Icon(painterResource(R.drawable.wm_plus), "新建目标", modifier = Modifier.size(20.dp))
                    }
                    IconButton(onClick = { state.refreshGoals() }) {
                        Icon(painterResource(R.drawable.wm_refresh), "刷新", modifier = Modifier.size(19.dp))
                    }
                }
            },
        )

        when {
            !state.connection.isComputerConnected -> {
                WeftEmptyState(
                    iconRes = R.drawable.wm_goal,
                    title = "连接电脑管理长期目标",
                    subtitle = "同步你在电脑上创建的长期目标和定时执行任务，随时暂停或恢复。",
                    primaryLabel = "连接电脑",
                    onPrimary = { state.showConnectSheet = true },
                    modifier = Modifier.weight(1f),
                )
            }

            state.goalsLoading && state.goals.isEmpty() && state.schedules.isEmpty() -> {
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(modifier = Modifier.size(28.dp), strokeWidth = 2.dp)
                }
            }

            state.goals.isEmpty() && state.schedules.isEmpty() -> {
                WeftEmptyState(
                    iconRes = R.drawable.wm_goal,
                    title = "还没有进行中的目标",
                    subtitle = "点右上角 + 新建一个长期目标，或在对话里使用 /goal 启动自动推进。",
                    primaryLabel = "新建目标",
                    onPrimary = { showNewGoal = true },
                    modifier = Modifier.weight(1f),
                )
            }

            else -> {
                LazyColumn(
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    contentPadding = PaddingValues(
                        start = 16.dp,
                        top = 16.dp,
                        end = 16.dp,
                        bottom = 16.dp + WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding(),
                    ),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    if (state.goals.isNotEmpty()) {
                        item {
                            Text("长期目标", style = MaterialTheme.typography.labelMedium, color = scheme.onSurfaceVariant)
                        }
                        items(state.goals, key = { it.id }) { goal ->
                            Surface(
                                modifier = Modifier.fillMaxWidth(),
                                shape = RoundedCornerShape(14.dp),
                                color = scheme.surface,
                                border = BorderStroke(1.dp, scheme.outlineVariant),
                            ) {
                                Row(
                                    modifier = Modifier.padding(14.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                        Text(goal.title, style = MaterialTheme.typography.titleSmall)
                                        if (goal.summary.isNotBlank()) {
                                            Text(goal.summary, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
                                        }
                                    }
                                    if (goal.status != "completed") {
                                        OutlinedButton(onClick = { state.completeGoal(goal) }, shape = RoundedCornerShape(10.dp)) {
                                            Text("完成")
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (state.schedules.isNotEmpty()) {
                        item {
                            Spacer(Modifier.height(4.dp))
                            Text("定时任务", style = MaterialTheme.typography.labelMedium, color = scheme.onSurfaceVariant)
                        }
                        items(state.schedules, key = { it.id }) { sched ->
                            Surface(
                                modifier = Modifier.fillMaxWidth(),
                                shape = RoundedCornerShape(14.dp),
                                color = scheme.surface,
                                border = BorderStroke(1.dp, scheme.outlineVariant),
                            ) {
                                Row(
                                    modifier = Modifier.padding(14.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                        Text(sched.title, style = MaterialTheme.typography.titleSmall)
                                        Text(
                                            text = buildString {
                                                append(if (sched.paused) "已暂停" else "运行中")
                                                if (sched.cadence.isNotBlank()) append(" · ${sched.cadence}")
                                            },
                                            style = MaterialTheme.typography.bodySmall,
                                            color = scheme.onSurfaceVariant,
                                        )
                                    }
                                    IconButton(onClick = { state.toggleSchedule(sched) }) {
                                        Icon(
                                            painter = painterResource(if (sched.paused) R.drawable.wm_play else R.drawable.wm_pause),
                                            contentDescription = if (sched.paused) "恢复" else "暂停",
                                            modifier = Modifier.size(18.dp),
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

    if (showNewGoal) {
        AlertDialog(
            onDismissRequest = { showNewGoal = false },
            title = { Text("新建目标") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = goalTitle,
                        onValueChange = { goalTitle = it },
                        label = { Text("目标标题") },
                        singleLine = true,
                        shape = RoundedCornerShape(10.dp),
                    )
                    OutlinedTextField(
                        value = goalSummary,
                        onValueChange = { goalSummary = it },
                        label = { Text("补充说明（可选）") },
                        minLines = 2,
                        shape = RoundedCornerShape(10.dp),
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        state.addGoal(goalTitle, goalSummary)
                        goalTitle = ""
                        goalSummary = ""
                        showNewGoal = false
                    },
                    enabled = goalTitle.isNotBlank(),
                ) { Text("创建") }
            },
            dismissButton = {
                TextButton(onClick = { showNewGoal = false }) { Text("取消") }
            },
        )
    }
}

@Composable
fun LibraryScreen(
    state: WeftAppState,
    onBack: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    var search by remember { mutableStateOf("") }
    var searchInitialized by remember { mutableStateOf(false) }

    LaunchedEffect(search) {
        if (!searchInitialized) {
            searchInitialized = true
            return@LaunchedEffect
        }
        delay(350)
        state.refreshLibrary(query = search, force = true)
    }

    Column(modifier = modifier.fillMaxSize().background(scheme.background)) {
        TabHeaderBar(
            title = "资料库",
            onBack = onBack,
            trailing = {
                if (state.connection.isComputerConnected) {
                    IconButton(onClick = { state.refreshLibrary(query = search) }) {
                        Icon(painterResource(R.drawable.wm_refresh), "刷新", modifier = Modifier.size(19.dp))
                    }
                }
            },
        )

        when {
            !state.connection.isComputerConnected -> {
                WeftEmptyState(
                    iconRes = R.drawable.wm_folder,
                    title = "连接电脑查看资料与产物",
                    subtitle = "电脑生成的文档、摘要和工作产出物会集中展示在这里，支持在手机上直接阅读。",
                    primaryLabel = "连接电脑",
                    onPrimary = { state.showConnectSheet = true },
                    modifier = Modifier.weight(1f),
                )
            }

            else -> {
                OutlinedTextField(
                    value = search,
                    onValueChange = { search = it },
                    placeholder = { Text("搜索资料或产物…") },
                    leadingIcon = { Icon(painterResource(R.drawable.wm_search), null, modifier = Modifier.size(16.dp)) },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
                )

                if (state.libraryLoading && state.libraryItems.isEmpty()) {
                    Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(modifier = Modifier.size(28.dp), strokeWidth = 2.dp)
                    }
                } else if (state.libraryItems.isEmpty()) {
                    WeftEmptyState(
                        iconRes = R.drawable.wm_file,
                        title = "资料库为空",
                        subtitle = "电脑端生成文件或保存产物后，这里会自动出现。",
                        modifier = Modifier.weight(1f),
                    )
                } else {
                    LazyColumn(
                        modifier = Modifier.weight(1f).fillMaxWidth(),
                        contentPadding = PaddingValues(
                            start = 16.dp,
                            top = 16.dp,
                            end = 16.dp,
                            bottom = 16.dp + WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding(),
                        ),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        items(state.libraryItems, key = { it.id }) { item ->
                            Surface(
                                modifier = Modifier.fillMaxWidth().clickable { state.openLibraryPreview(item) },
                                shape = RoundedCornerShape(14.dp),
                                color = scheme.surface,
                                border = BorderStroke(1.dp, scheme.outlineVariant),
                            ) {
                                Row(
                                    modifier = Modifier.padding(14.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    Icon(
                                        painter = painterResource(R.drawable.wm_file),
                                        contentDescription = null,
                                        modifier = Modifier.size(20.dp),
                                        tint = scheme.onSurfaceVariant,
                                    )
                                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                        Text(item.title, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        Text(
                                            text = item.summary.ifBlank { item.mimeType },
                                            style = MaterialTheme.typography.bodySmall,
                                            color = scheme.onSurfaceVariant,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    Icon(
                                        painter = painterResource(R.drawable.wm_right),
                                        contentDescription = null,
                                        modifier = Modifier.size(16.dp),
                                        tint = scheme.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if (state.previewTitle != null) {
        val imgBytes = state.previewImageBytes
        val bitmap = remember(imgBytes) {
            imgBytes?.let { bytes ->
                runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap() }.getOrNull()
            }
        }
        AlertDialog(
            onDismissRequest = { state.closeLibraryPreview() },
            title = { Text(state.previewTitle.orEmpty(), maxLines = 2, overflow = TextOverflow.Ellipsis) },
            text = {
                Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                    if (bitmap != null) {
                        Image(
                            bitmap = bitmap,
                            contentDescription = state.previewTitle.orEmpty(),
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(max = 360.dp)
                                .clip(RoundedCornerShape(10.dp)),
                            contentScale = ContentScale.Fit,
                        )
                    } else {
                        WeftMarkdown(text = state.previewContent.orEmpty())
                    }
                }
            },
            confirmButton = {
                if (bitmap == null && !state.previewContent.isNullOrBlank()) {
                    TextButton(onClick = {
                        state.copyToClipboard(state.previewTitle.orEmpty(), state.previewContent.orEmpty())
                    }) { Text("复制全文") }
                }
            },
            dismissButton = {
                TextButton(onClick = { state.closeLibraryPreview() }) { Text("关闭") }
            },
        )
    }
}

@Composable
internal fun TabHeaderBar(
    title: String,
    onBack: (() -> Unit)? = null,
    trailing: @Composable () -> Unit = {},
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .padding(
                start = if (onBack != null) 8.dp else 20.dp,
                end = 12.dp,
                top = 10.dp,
                bottom = 8.dp,
            ),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (onBack != null) {
            IconButton(onClick = onBack) {
                Icon(painterResource(R.drawable.wm_back), "返回对话", modifier = Modifier.size(20.dp))
            }
        }
        Text(
            text = title,
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier.weight(1f).padding(start = if (onBack != null) 4.dp else 0.dp),
        )
        trailing()
    }
}
