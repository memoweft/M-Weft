package com.memoweft.weftmate.mobile.ui.memory

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.memoweft.weftmate.mobile.R
import com.memoweft.weftmate.mobile.core.MemoryConsolidationConfig
import com.memoweft.weftmate.mobile.core.MemoryJsonParser
import com.memoweft.weftmate.mobile.core.MemorySphereItem
import com.memoweft.weftmate.mobile.core.MemorySphereSnapshot
import com.memoweft.weftmate.mobile.core.WeftAppState
import kotlinx.coroutines.delay
import org.json.JSONObject
import kotlin.math.roundToInt

private data class SpherePalette(
    val dark: Boolean,
    val bg: Color,
    val overlayScrim: Color,
    val glassBg: Color,
    val glassBorder: Color,
    val cardBg: Color,
    val cardBorder: Color,
    val ink1: Color,
    val ink2: Color,
    val ink3: Color,
    val accent: Color,
    val accentSoft: Color,
    val danger: Color,
    val dangerSoft: Color,
    val ok: Color,
    val okSoft: Color,
    val warn: Color,
    val warnSoft: Color,
)

private fun spherePalette(dark: Boolean): SpherePalette = if (dark) {
    SpherePalette(
        dark = true,
        bg = Color(0xFF03050A),
        overlayScrim = Color(0xBC04070E),
        glassBg = Color(0xCC0D1320),
        glassBorder = Color(0x2894A3B8),
        cardBg = Color(0xD8111827),
        cardBorder = Color(0x2294A3B8),
        ink1 = Color(0xFFF1F5F9),
        ink2 = Color(0xFFA5B4C8),
        ink3 = Color(0xFF6B7B93),
        accent = Color(0xFF60A5FA),
        accentSoft = Color(0x263B82F6),
        danger = Color(0xFFF87171),
        dangerSoft = Color(0x26EF4444),
        ok = Color(0xFF4ADE80),
        okSoft = Color(0x2222C55E),
        warn = Color(0xFFFBBF24),
        warnSoft = Color(0x22F59E0B),
    )
} else {
    SpherePalette(
        dark = false,
        bg = Color.White,
        overlayScrim = Color(0xD4FFFFFF),
        glassBg = Color(0xE8FFFFFF),
        glassBorder = Color(0x1F0F172A),
        cardBg = Color(0xF5FFFFFF),
        cardBorder = Color(0x180F172A),
        ink1 = Color(0xFF0F172A),
        ink2 = Color(0xFF475569),
        ink3 = Color(0xFF94A3B8),
        accent = Color(0xFF1D4ED8),
        accentSoft = Color(0x161D4ED8),
        danger = Color(0xFFDC2626),
        dangerSoft = Color(0x14DC2626),
        ok = Color(0xFF15803D),
        okSoft = Color(0x1615803D),
        warn = Color(0xFFB45309),
        warnSoft = Color(0x18D97706),
    )
}

@Composable
fun MemoryScreen(
    state: WeftAppState,
    onBack: () -> Unit,
    onLookDarkChanged: (Boolean) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    // Follow app theme initially, user can toggle freely between 纯白 / 深空
    var userPinnedDark by remember { mutableStateOf<Boolean?>(null) }
    val dark = userPinnedDark ?: state.isDark
    val p = remember(dark) { spherePalette(dark) }

    LaunchedEffect(dark) {
        onLookDarkChanged(dark)
    }

    var activeTab by remember { mutableStateOf("sphere") } // sphere | profile | timeline | auto
    var selectedKey by remember { mutableStateOf<String?>(null) }
    var searchOpen by remember { mutableStateOf(false) }
    var searchQuery by remember { mutableStateOf("") }
    var zoomLevel by remember { mutableFloatStateOf(1f) }
    var replayPlaying by remember { mutableStateOf(false) }
    var replayShown by remember { mutableIntStateOf(0) }
    var replayTotal by remember { mutableIntStateOf(0) }
    var showAddDialog by remember { mutableStateOf(false) }

    // Secret temporary reveal map: key -> expiresAtMs (30s auto-relock)
    val revealedSecrets = remember { mutableStateMapOf<String, Long>() }
    LaunchedEffect(revealedSecrets.size) {
        while (revealedSecrets.isNotEmpty()) {
            delay(1000L)
            val now = System.currentTimeMillis()
            val expired = revealedSecrets.filterValues { it <= now }.keys.toList()
            expired.forEach { revealedSecrets.remove(it) }
        }
    }

    // Refresh sphere when entering Memory screen
    LaunchedEffect(state.connection.isComputerConnected, state.connection.isOnline) {
        if (state.connection.isComputerConnected) {
            state.refreshMemorySphere(silent = state.memorySphere != null)
        }
    }

    val snapshot = state.memorySphere
    val items = snapshot?.items.orEmpty()
    val stats = snapshot?.stats
    val rememberedCallName = remember(items, snapshot?.portrait) {
        MemoryJsonParser.extractRememberedCallName(items, snapshot?.portrait)
    }
    val callName = state.userProfile.aiCallName.trim()
        .ifBlank { rememberedCallName }
        .ifBlank { state.personalizationSettings.optString("preferredName").trim() }
        .ifBlank { state.userProfile.displayName.trim() }
    val meTitle = if (callName.isNotBlank()) "我 · $callName" else "我"

    val selectedItem = remember(selectedKey, items) {
        if (selectedKey == null || selectedKey == "me") null
        else items.firstOrNull { it.key == selectedKey }
    }

    // Load lazy provenance when selecting a world item
    LaunchedEffect(selectedItem?.key) {
        selectedItem?.let { state.loadMemoryItemSources(it) }
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(p.bg),
    ) {
        // 1. Live 3D Geodesic Star-Sphere Canvas (runs smoothly in sphere view; softly visible behind glass)
        MemorySphereCanvas(
            items = items,
            meTitle = meTitle,
            dark = dark,
            selectedKey = if (activeTab == "sphere") selectedKey else null,
            searchQuery = if (activeTab == "sphere" && searchOpen) searchQuery else "",
            zoomLevel = zoomLevel,
            replayPlaying = replayPlaying && activeTab == "sphere",
            isRenderingActive = true,
            onZoomChange = { zoomLevel = it },
            onSelectKey = { key ->
                if (activeTab == "sphere") {
                    selectedKey = key
                }
            },
            onReplayProgress = { shown, total ->
                replayShown = shown
                replayTotal = total
            },
            onReplayFinished = { replayPlaying = false },
            modifier = Modifier.fillMaxSize(),
        )

        // 2. Secondary frosted overlays (画像 | 时间线 | 整理) — stars remain softly alive behind glass!
        if (activeTab != "sphere") {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(p.overlayScrim)
                    .statusBarsPadding()
                    .padding(top = 108.dp),
            ) {
                when (activeTab) {
                    "profile" -> MemoryPortraitOverlay(
                        state = state,
                        snapshot = snapshot,
                        p = p,
                        revealedSecrets = revealedSecrets,
                        onRevealSecret = { key -> revealedSecrets[key] = System.currentTimeMillis() + 30_000L },
                        onHideSecret = { key -> revealedSecrets.remove(key) },
                    )
                    "timeline" -> MemoryTimelineOverlay(
                        state = state,
                        episodes = snapshot?.episodes.orEmpty().ifEmpty {
                            items.filter { it.layer == "episode" || it.kind == "episode" }
                        },
                        p = p,
                        onOpenConversation = { sid -> state.openMemorySourceConversation(sid) },
                    )
                    "auto" -> MemoryConsolidationOverlay(
                        state = state,
                        snapshot = snapshot,
                        p = p,
                        onSelectStar = { key ->
                            activeTab = "sphere"
                            selectedKey = key
                        },
                    )
                }
            }
        }

        // 3. Floating Top Header + 4-Tab Capsule (edge-to-edge behind status bar)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .align(Alignment.TopCenter)
                .statusBarsPadding()
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Surface(
                    modifier = Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .clickable(onClick = onBack),
                    shape = CircleShape,
                    color = p.glassBg,
                    border = BorderStroke(1.dp, p.glassBorder),
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            painter = painterResource(R.drawable.wm_back),
                            contentDescription = "返回",
                            modifier = Modifier.size(18.dp),
                            tint = p.ink1,
                        )
                    }
                }

                Column(modifier = Modifier.weight(1f)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = "记忆",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = p.ink1,
                        )
                        val issueCount = snapshot?.activeIssuesCount ?: 0
                        if (issueCount > 0) {
                            Surface(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .clickable { activeTab = "auto" },
                                shape = RoundedCornerShape(999.dp),
                                color = p.warnSoft,
                                border = BorderStroke(1.dp, p.warn.copy(alpha = 0.35f)),
                            ) {
                                Text(
                                    text = "待处理 $issueCount",
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = p.warn,
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                                )
                            }
                        }
                    }
                    val meta = when {
                        state.memorySphereLoading && snapshot == null -> "正在加载记忆…"
                        stats != null && stats.totalCount > 0 -> buildString {
                            append("已织入 ${stats.totalCount} 条")
                            if (stats.companionDays > 0) append(" · 相伴 ${stats.companionDays} 天")
                        }
                        !state.connection.isComputerConnected -> "连接电脑后同步长期记忆"
                        else -> "暂无长期记忆"
                    }
                    Text(
                        text = meta,
                        fontSize = 11.5.sp,
                        color = p.ink2,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                if (activeTab == "sphere") {
                    GlassIconBtn(
                        iconRes = R.drawable.wm_search,
                        contentDescription = "搜索记忆",
                        active = searchOpen,
                        p = p,
                        onClick = {
                            searchOpen = !searchOpen
                            if (!searchOpen) searchQuery = ""
                        },
                    )
                }

                // 2-segment Pure White | Deep Space look switch (mirrors Windows)
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = p.glassBg,
                    border = BorderStroke(1.dp, p.glassBorder),
                ) {
                    Row(
                        modifier = Modifier.padding(2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        listOf(false to "纯白", true to "深空").forEach { (isDarkOpt, label) ->
                            val selected = dark == isDarkOpt
                            Box(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(if (selected) p.accentSoft else Color.Transparent)
                                    .clickable { userPinnedDark = isDarkOpt }
                                    .padding(horizontal = 9.dp, vertical = 5.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = label,
                                    fontSize = 11.5.sp,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                    color = if (selected) p.accent else p.ink2,
                                )
                            }
                        }
                    }
                }

                GlassIconBtn(
                    iconRes = R.drawable.wm_plus,
                    contentDescription = "添加记忆",
                    active = false,
                    p = p,
                    onClick = { showAddDialog = true },
                )
            }

            // 4-tab frosted pill bar: 记忆 | 画像 | 时间线 | 整理
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(999.dp),
                color = p.glassBg,
                border = BorderStroke(1.dp, p.glassBorder),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(3.dp),
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    listOf(
                        "sphere" to "记忆",
                        "profile" to "画像",
                        "timeline" to "时间线",
                        "auto" to "整理",
                    ).forEach { (id, label) ->
                        val active = activeTab == id
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .height(32.dp)
                                .clip(RoundedCornerShape(999.dp))
                                .background(if (active) p.accentSoft else Color.Transparent)
                                .clickable {
                                    activeTab = id
                                    if (id != "sphere") selectedKey = null
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = label,
                                fontSize = 13.sp,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                color = if (active) p.accent else p.ink2,
                            )
                        }
                    }
                }
            }

            // Expandable floating search input on sphere view
            AnimatedVisibility(visible = activeTab == "sphere" && searchOpen) {
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                    color = p.glassBg,
                    border = BorderStroke(1.dp, p.glassBorder),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.wm_search),
                            contentDescription = null,
                            modifier = Modifier.size(15.dp),
                            tint = p.ink2,
                        )
                        Box(modifier = Modifier.weight(1f)) {
                            if (searchQuery.isEmpty()) {
                                Text("搜索关键词高亮对应记忆…", fontSize = 13.sp, color = p.ink3)
                            }
                            BasicTextField(
                                value = searchQuery,
                                onValueChange = { searchQuery = it },
                                singleLine = true,
                                textStyle = TextStyle(color = p.ink1, fontSize = 13.5.sp),
                                cursorBrush = SolidColor(p.accent),
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        if (searchQuery.isNotEmpty()) {
                            Icon(
                                painter = painterResource(R.drawable.wm_close),
                                contentDescription = "清空",
                                modifier = Modifier
                                    .size(16.dp)
                                    .clickable { searchQuery = "" },
                                tint = p.ink2,
                            )
                        }
                    }
                }
            }
        }

        // 4. Empty state prompt when sphere has 0 items
        if (activeTab == "sphere" && items.isEmpty() && !state.memorySphereLoading && selectedKey == null) {
            Surface(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .navigationBarsPadding()
                    .padding(horizontal = 20.dp, vertical = 84.dp),
                shape = RoundedCornerShape(18.dp),
                color = p.glassBg,
                border = BorderStroke(1.dp, p.glassBorder),
            ) {
                Column(
                    modifier = Modifier.padding(18.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = if (state.connection.isComputerConnected) "还没有长期记忆" else "连接电脑后查看长期记忆",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = p.ink1,
                    )
                    Text(
                        text = if (state.connection.isComputerConnected) {
                            "随着日常对话的积累，每一条记忆都会化作一颗微光，逐渐汇聚成只属于你的圆球。"
                        } else {
                            "连接你的 Windows M-Weft 后，长期记忆、画像和空闲整理会自动同步到手机。"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = p.ink2,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        if (state.connection.isComputerConnected) {
                            Button(
                                onClick = { showAddDialog = true },
                                shape = RoundedCornerShape(10.dp),
                            ) {
                                Text("手动记一条")
                            }
                        } else {
                            Button(
                                onClick = { state.showConnectSheet = true },
                                shape = RoundedCornerShape(10.dp),
                            ) {
                                Text("连接电脑")
                            }
                        }
                    }
                }
            }
        }

        // 5. Quiet Bottom HUD (▶ 轨迹回放 + zoom − 100% +) when on sphere tab & no inspector open
        AnimatedVisibility(
            visible = activeTab == "sphere" && selectedKey == null,
            enter = fadeIn(),
            exit = fadeOut(),
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 14.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Surface(
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .clickable(enabled = items.isNotEmpty()) {
                            replayPlaying = !replayPlaying
                        },
                    shape = RoundedCornerShape(999.dp),
                    color = p.glassBg,
                    border = BorderStroke(1.dp, p.glassBorder),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(
                            painter = painterResource(if (replayPlaying) R.drawable.wm_pause else R.drawable.wm_play),
                            contentDescription = "轨迹回放",
                            modifier = Modifier.size(13.dp),
                            tint = if (replayPlaying) p.accent else p.ink1,
                        )
                        Text(
                            text = if (replayPlaying) "回放中 $replayShown/$replayTotal" else "轨迹回放",
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            color = if (replayPlaying) p.accent else p.ink1,
                        )
                    }
                }

                // Zoom controls (− 100% +)
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = p.glassBg,
                    border = BorderStroke(1.dp, p.glassBorder),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 3.dp),
                    ) {
                        Text(
                            text = "−",
                            fontSize = 15.sp,
                            fontWeight = FontWeight.Medium,
                            color = p.ink1,
                            modifier = Modifier
                                .clip(CircleShape)
                                .clickable { zoomLevel = (zoomLevel - 0.18f).coerceIn(0.62f, 2.35f) }
                                .padding(horizontal = 8.dp, vertical = 2.dp),
                        )
                        Text(
                            text = "${(zoomLevel * 100f).roundToInt()}%",
                            fontSize = 11.5.sp,
                            color = p.ink2,
                            modifier = Modifier
                                .clickable { zoomLevel = 1f }
                                .padding(horizontal = 4.dp),
                        )
                        Text(
                            text = "+",
                            fontSize = 15.sp,
                            fontWeight = FontWeight.Medium,
                            color = p.ink1,
                            modifier = Modifier
                                .clip(CircleShape)
                                .clickable { zoomLevel = (zoomLevel + 0.18f).coerceIn(0.62f, 2.35f) }
                                .padding(horizontal = 8.dp, vertical = 2.dp),
                        )
                    }
                }
            }
        }

        // 6. Sliding Frosted Inspector Sheet (Selected Memory Star OR Center 「我」 Star)
        AnimatedVisibility(
            visible = activeTab == "sphere" && selectedKey != null,
            enter = slideInVertically { it } + fadeIn(),
            exit = slideOutVertically { it } + fadeOut(),
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .navigationBarsPadding()
                .imePadding()
                .fillMaxWidth(),
        ) {
            if (selectedKey == "me") {
                MeOverviewInspectorSheet(
                    meTitle = meTitle,
                    snapshot = snapshot,
                    p = p,
                    onOpenPortrait = {
                        selectedKey = null
                        activeTab = "profile"
                    },
                    onOpenAuto = {
                        selectedKey = null
                        activeTab = "auto"
                    },
                    onClose = { selectedKey = null },
                )
            } else if (selectedItem != null) {
                MemoryDetailInspectorSheet(
                    item = selectedItem,
                    allItems = items,
                    sources = state.memorySourcesByKey[selectedItem.key].orEmpty(),
                    p = p,
                    isSecretRevealed = revealedSecrets.containsKey(selectedItem.key),
                    onRevealSecret = { revealedSecrets[selectedItem.key] = System.currentTimeMillis() + 30_000L },
                    onHideSecret = { revealedSecrets.remove(selectedItem.key) },
                    onJumpToLinked = { nextKey -> selectedKey = nextKey },
                    onOpenConversation = { sid -> state.openMemorySourceConversation(sid) },
                    onSaveEdit = { newText -> state.updateMemoryItem(selectedItem, text = newText) },
                    onTogglePin = { state.updateMemoryItem(selectedItem, pinned = !selectedItem.pinned) },
                    onActivate = { state.activateMemoryItem(selectedItem) },
                    onRestoreRevision = { ver -> state.restoreMemoryItemRevision(selectedItem, ver) },
                    onDelete = {
                        state.deleteMemoryItem(selectedItem) {
                            selectedKey = null
                        }
                    },
                    onClose = { selectedKey = null },
                )
            }
        }

        // Error banner if refresh failed and no cached data exists
        if (state.memorySphereError.isNotBlank() && items.isEmpty() && activeTab == "sphere") {
            Surface(
                modifier = Modifier
                    .align(Alignment.Center)
                    .padding(horizontal = 24.dp),
                shape = RoundedCornerShape(14.dp),
                color = p.dangerSoft,
                border = BorderStroke(1.dp, p.danger.copy(alpha = 0.35f)),
            ) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(state.memorySphereError, fontSize = 13.sp, color = p.danger)
                    TextButton(onClick = { state.refreshMemorySphere(silent = false) }) {
                        Text("重新加载", color = p.accent)
                    }
                }
            }
        }
    }

    if (showAddDialog) {
        AddMemoryDialog(
            onDismiss = { showAddDialog = false },
            onSubmit = { text, layer, pinned ->
                showAddDialog = false
                state.addManualMemoryItem(text, layer = layer, pinned = pinned)
            },
        )
    }
}

@Composable
private fun GlassIconBtn(
    iconRes: Int,
    contentDescription: String,
    active: Boolean,
    p: SpherePalette,
    onClick: () -> Unit,
) {
    Surface(
        modifier = Modifier
            .size(34.dp)
            .clip(CircleShape)
            .clickable(onClick = onClick),
        shape = CircleShape,
        color = if (active) p.accentSoft else p.glassBg,
        border = BorderStroke(1.dp, if (active) p.accent.copy(alpha = 0.45f) else p.glassBorder),
    ) {
        Box(contentAlignment = Alignment.Center) {
            Icon(
                painter = painterResource(iconRes),
                contentDescription = contentDescription,
                modifier = Modifier.size(16.dp),
                tint = if (active) p.accent else p.ink1,
            )
        }
    }
}

@Composable
private fun MeOverviewInspectorSheet(
    meTitle: String,
    snapshot: MemorySphereSnapshot?,
    p: SpherePalette,
    onOpenPortrait: () -> Unit,
    onOpenAuto: () -> Unit,
    onClose: () -> Unit,
) {
    val stats = snapshot?.stats
    val activeCount = stats?.activeCount ?: snapshot?.items?.count { !it.isDormant } ?: 0
    val totalCount = stats?.totalCount ?: snapshot?.items?.size ?: 0
    val pinnedCount = stats?.pinnedCount ?: snapshot?.items?.count { it.pinned } ?: 0
    val dormantCount = stats?.dormantCount ?: snapshot?.items?.count { it.isDormant } ?: 0

    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 10.dp, vertical = 8.dp),
        shape = RoundedCornerShape(22.dp),
        color = p.cardBg,
        border = BorderStroke(1.dp, p.cardBorder),
        shadowElevation = 12.dp,
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = "$meTitle · 记忆总览",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = p.ink1,
                    )
                    Text(
                        text = "全部 $activeCount 条活跃记忆已织成圆球",
                        fontSize = 12.sp,
                        color = p.ink2,
                    )
                }
                IconButton(onClick = onClose, modifier = Modifier.size(32.dp)) {
                    Icon(painterResource(R.drawable.wm_close), "关闭", modifier = Modifier.size(17.dp), tint = p.ink2)
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                StatChip("总记忆", "$totalCount", p, Modifier.weight(1f))
                StatChip("活跃", "$activeCount", p, Modifier.weight(1f))
                StatChip("置顶", "$pinnedCount", p, Modifier.weight(1f))
                StatChip("已淡化", "$dormantCount", p, Modifier.weight(1f))
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Button(
                    onClick = onOpenPortrait,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    Text("查看完整画像")
                }
                OutlinedButton(
                    onClick = onOpenAuto,
                    shape = RoundedCornerShape(12.dp),
                    border = BorderStroke(1.dp, p.glassBorder),
                    modifier = Modifier.weight(1f),
                ) {
                    Text("空闲整理", color = p.ink1)
                }
            }
        }
    }
}

@Composable
private fun StatChip(label: String, value: String, p: SpherePalette, modifier: Modifier = Modifier) {
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(12.dp),
        color = if (p.dark) Color(0x16FFFFFF) else Color(0x0A0F172A),
    ) {
        Column(
            modifier = Modifier.padding(vertical = 8.dp, horizontal = 6.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text(value, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, color = p.ink1)
            Text(label, fontSize = 11.sp, color = p.ink2)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MemoryDetailInspectorSheet(
    item: MemorySphereItem,
    allItems: List<MemorySphereItem>,
    sources: List<com.memoweft.weftmate.mobile.core.MemorySourceItem>,
    p: SpherePalette,
    isSecretRevealed: Boolean,
    onRevealSecret: () -> Unit,
    onHideSecret: () -> Unit,
    onJumpToLinked: (String) -> Unit,
    onOpenConversation: (String) -> Unit,
    onSaveEdit: (String) -> Unit,
    onTogglePin: () -> Unit,
    onActivate: () -> Unit,
    onRestoreRevision: (Int) -> Unit,
    onDelete: () -> Unit,
    onClose: () -> Unit,
) {
    var editing by remember(item.key) { mutableStateOf(false) }
    var draftText by remember(item.key, item.text) { mutableStateOf(item.text) }
    var confirmDelete by remember(item.key) { mutableStateOf(false) }

    val linkedItems = remember(item.key, allItems) {
        val out = item.links.toHashSet()
        allItems.filter { it.key != item.key && (out.contains(it.key) || it.links.contains(item.key)) }
            .sortedByDescending { it.strength }
            .take(6)
    }

    val stageLabel = when {
        item.pinned -> "置顶保留"
        item.retentionStage == "active" -> "活跃"
        item.retentionStage == "fading" -> "自然淡化"
        else -> "已淡化"
    }
    val channelLabel = when (item.sourceChannel) {
        "capsule_voice", "voice" -> "语音"
        "android", "mobile", "phone" -> "手机"
        "manual" -> "手动"
        else -> "电脑"
    }

    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(max = 460.dp)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        shape = RoundedCornerShape(22.dp),
        color = p.cardBg,
        border = BorderStroke(1.dp, p.cardBorder),
        shadowElevation = 14.dp,
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            // Top bar: domain + 微调 + close
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 16.dp, end = 8.dp, top = 12.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = item.domain,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    color = p.accent,
                    modifier = Modifier.weight(1f),
                )
                if (item.kind != "episode") {
                    TextButton(
                        onClick = { editing = !editing },
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 2.dp),
                    ) {
                        Text(if (editing) "取消微调" else "微调", fontSize = 12.5.sp, color = p.ink2)
                    }
                }
                IconButton(onClick = onClose, modifier = Modifier.size(32.dp)) {
                    Icon(painterResource(R.drawable.wm_close), "关闭", modifier = Modifier.size(17.dp), tint = p.ink2)
                }
            }

            Column(
                modifier = Modifier
                    .weight(1f, fill = false)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // Title & Body (with secret masking & 30s reveal)
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = item.title,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = p.ink1,
                    )
                    if (editing) {
                        OutlinedTextField(
                            value = draftText,
                            onValueChange = { draftText = it },
                            minLines = 2,
                            maxLines = 5,
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(
                                onClick = {
                                    if (draftText.isNotBlank()) {
                                        onSaveEdit(draftText)
                                        editing = false
                                    }
                                },
                                shape = RoundedCornerShape(10.dp),
                            ) { Text("保存修改") }
                            OutlinedButton(
                                onClick = {
                                    draftText = item.text
                                    editing = false
                                },
                                shape = RoundedCornerShape(10.dp),
                            ) { Text("取消", color = p.ink2) }
                        }
                    } else {
                        val shownText = if (item.isSecret && !isSecretRevealed) item.safeDisplayText else item.text
                        Text(
                            text = shownText,
                            style = MaterialTheme.typography.bodyMedium,
                            color = p.ink1.copy(alpha = 0.92f),
                        )
                        if (item.isSecret) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = if (isSecretRevealed) "已临时显示明文（30 秒后自动收起）" else "敏感信息已默认脱敏",
                                    fontSize = 11.5.sp,
                                    color = p.warn,
                                )
                                Text(
                                    text = if (isSecretRevealed) "立即隐藏" else "明文 30s",
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = p.accent,
                                    modifier = Modifier.clickable {
                                        if (isSecretRevealed) onHideSecret() else onRevealSecret()
                                    },
                                )
                            }
                        }
                    }
                }

                // 活跃度 card
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                    color = if (p.dark) Color(0x14FFFFFF) else Color(0x080F172A),
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("活跃度", fontSize = 12.sp, color = p.ink2)
                            Text(
                                text = "${(item.strength * 100f).roundToInt()}% · $stageLabel",
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.Medium,
                                color = p.ink1,
                            )
                        }
                        LinearProgressIndicator(
                            progress = { item.strength.coerceIn(0.04f, 1f) },
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(4.dp)
                                .clip(RoundedCornerShape(999.dp)),
                            color = if (item.isDormant) p.ink3 else p.accent,
                            trackColor = p.glassBorder,
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = "已召回 ${item.recallCount} 次 · 置信度 ${(item.confidence * 100f).roundToInt()}%",
                                fontSize = 11.5.sp,
                                color = p.ink3,
                            )
                            if (!item.pinned && item.strength < 0.72f) {
                                Text(
                                    text = "重新激活",
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = p.accent,
                                    modifier = Modifier.clickable(onClick = onActivate),
                                )
                            }
                        }
                    }
                }

                // 相关记忆 (顺着脉络继续看)
                if (linkedItems.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("相关记忆 · 顺着脉络继续看", fontSize = 12.sp, color = p.ink2)
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            linkedItems.forEach { rel ->
                                Surface(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(999.dp))
                                        .clickable { onJumpToLinked(rel.key) },
                                    shape = RoundedCornerShape(999.dp),
                                    color = p.accentSoft,
                                ) {
                                    Text(
                                        text = rel.title,
                                        fontSize = 12.sp,
                                        color = p.accent,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                                    )
                                }
                            }
                        }
                    }
                }

                // 来龙去脉 (Provenance + 原对话 ↗ + Revisions)
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                    color = if (p.dark) Color(0x14FFFFFF) else Color(0x080F172A),
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = "来龙去脉 · $channelLabel ${formatShortIso(item.effectiveTime)}",
                                fontSize = 12.sp,
                                color = p.ink2,
                            )
                            val sid = item.primarySessionId.ifBlank { sources.firstOrNull { it.sessionId.isNotBlank() }?.sessionId.orEmpty() }
                            if (sid.isNotBlank()) {
                                Text(
                                    text = "原对话 ↗",
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = p.accent,
                                    modifier = Modifier.clickable { onOpenConversation(sid) },
                                )
                            }
                        }
                        if (item.userQuote.isNotBlank()) {
                            Text(
                                text = "「${item.userQuote}」",
                                fontSize = 12.5.sp,
                                color = p.ink2,
                            )
                        }
                        sources.take(2).forEach { src ->
                            if (src.summary.isNotBlank()) {
                                Text(
                                    text = "• ${src.summary}",
                                    fontSize = 12.sp,
                                    color = p.ink2,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        if (item.revisions.size > 1 && item.kind == "manual") {
                            HorizontalDivider(color = p.glassBorder, modifier = Modifier.padding(vertical = 2.dp))
                            Text("修订记录（${item.revisions.size} 版）", fontSize = 11.5.sp, color = p.ink3)
                            item.revisions.takeLast(3).reversed().forEach { rev ->
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        text = "v${rev.version} · ${rev.text.take(28)}",
                                        fontSize = 11.5.sp,
                                        color = p.ink2,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    Text(
                                        text = "恢复此版",
                                        fontSize = 11.5.sp,
                                        color = p.accent,
                                        modifier = Modifier
                                            .clickable { onRestoreRevision(rev.version) }
                                            .padding(start = 8.dp),
                                    )
                                }
                            }
                        }
                    }
                }

                Spacer(Modifier.height(2.dp))
            }

            // Footer actions: 置顶保留 + 忘掉 (two-step inline confirmation)
            HorizontalDivider(color = p.glassBorder)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp, vertical = 10.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (item.kind != "episode") {
                    Surface(
                        modifier = Modifier
                            .clip(RoundedCornerShape(10.dp))
                            .clickable(onClick = onTogglePin),
                        shape = RoundedCornerShape(10.dp),
                        color = if (item.pinned) p.accentSoft else Color.Transparent,
                        border = BorderStroke(1.dp, if (item.pinned) p.accent.copy(alpha = 0.45f) else p.glassBorder),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.wm_pin),
                                contentDescription = null,
                                modifier = Modifier.size(14.dp),
                                tint = if (item.pinned) p.accent else p.ink2,
                            )
                            Text(
                                text = if (item.pinned) "已置顶保留" else "置顶保留",
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.Medium,
                                color = if (item.pinned) p.accent else p.ink1,
                            )
                        }
                    }
                } else {
                    Spacer(Modifier.width(1.dp))
                }

                if (confirmDelete) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            text = "取消",
                            fontSize = 12.5.sp,
                            color = p.ink2,
                            modifier = Modifier
                                .clickable { confirmDelete = false }
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                        )
                        Surface(
                            modifier = Modifier
                                .clip(RoundedCornerShape(10.dp))
                                .clickable {
                                    confirmDelete = false
                                    onDelete()
                                },
                            shape = RoundedCornerShape(10.dp),
                            color = p.danger,
                        ) {
                            Text(
                                text = "确认忘掉",
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = Color.White,
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                            )
                        }
                    }
                } else {
                    Surface(
                        modifier = Modifier
                            .clip(RoundedCornerShape(10.dp))
                            .clickable { confirmDelete = true },
                        shape = RoundedCornerShape(10.dp),
                        color = p.dangerSoft,
                    ) {
                        Text(
                            text = "忘掉",
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.Medium,
                            color = p.danger,
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 7.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MemoryPortraitOverlay(
    state: WeftAppState,
    snapshot: MemorySphereSnapshot?,
    p: SpherePalette,
    revealedSecrets: Map<String, Long>,
    onRevealSecret: (String) -> Unit,
    onHideSecret: (String) -> Unit,
) {
    val portrait = snapshot?.portrait
    val secrets = remember(snapshot?.items) { snapshot?.items?.filter { it.isSecret }.orEmpty() }
    var editing by remember { mutableStateOf(false) }
    var draftText by remember(portrait?.bullets) { mutableStateOf(portrait?.bullets?.joinToString("\n").orEmpty()) }

    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    LazyColumn(
        modifier = Modifier.fillMaxSize().imePadding(),
        contentPadding = PaddingValues(start = 16.dp, top = 10.dp, end = 16.dp, bottom = 16.dp + navBottom),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            GlassOverlayCard(p = p) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column {
                        Text("关于你的画像", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = p.ink1)
                        Text(
                            text = portrait?.updatedAt?.takeIf { it.isNotBlank() }?.let { "更新于 ${formatShortIso(it)}" }
                                ?: "由日常对话与长期记忆自然提炼",
                            fontSize = 12.sp,
                            color = p.ink2,
                        )
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        TextButton(onClick = { state.refreshMemoryPortrait() }) {
                            Text("刷新", fontSize = 12.5.sp, color = p.accent)
                        }
                        TextButton(onClick = { editing = !editing }) {
                            Text(if (editing) "取消" else "编辑", fontSize = 12.5.sp, color = p.ink2)
                        }
                    }
                }

                if (editing) {
                    OutlinedTextField(
                        value = draftText,
                        onValueChange = { draftText = it },
                        placeholder = { Text("每行一条画像要点…") },
                        minLines = 4,
                        maxLines = 10,
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Button(
                        onClick = {
                            val list = draftText.lines().map { it.trim() }.filter { it.isNotBlank() }
                            state.saveMemoryPortrait(list)
                            editing = false
                        },
                        shape = RoundedCornerShape(10.dp),
                    ) { Text("保存画像") }
                } else {
                    val bullets = portrait?.bullets.orEmpty()
                    if (bullets.isEmpty()) {
                        Text(
                            text = "还没有生成画像要点。你可以多聊几次，或点右上角「刷新」生成。",
                            fontSize = 13.sp,
                            color = p.ink2,
                        )
                    } else {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            bullets.forEach { b ->
                                Row(
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalAlignment = Alignment.Top,
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .padding(top = 7.dp)
                                            .size(5.dp)
                                            .clip(CircleShape)
                                            .background(p.accent),
                                    )
                                    Text(b, fontSize = 13.5.sp, color = p.ink1, modifier = Modifier.weight(1f))
                                }
                            }
                        }
                    }
                }
            }
        }

        // Strict Secret Isolation section (never mixed into portrait!)
        if (secrets.isNotEmpty()) {
            item {
                GlassOverlayCard(p = p) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(painterResource(R.drawable.wm_key), null, modifier = Modifier.size(15.dp), tint = p.warn)
                        Text("敏感凭证与密钥（独立隔离）", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = p.ink1)
                    }
                    Text(
                        text = "默认脱敏存放，不会混入画像或普通聊天背景；点击可临时查看 30 秒。",
                        fontSize = 12.sp,
                        color = p.ink2,
                    )
                    secrets.forEach { sec ->
                        val revealed = revealedSecrets.containsKey(sec.key)
                        HorizontalDivider(color = p.glassBorder)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(sec.title, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = p.ink1)
                                Text(
                                    text = if (revealed) sec.text else sec.safeDisplayText,
                                    fontSize = 12.sp,
                                    color = p.ink2,
                                )
                            }
                            Text(
                                text = if (revealed) "隐藏" else "明文 30s",
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                color = p.accent,
                                modifier = Modifier.clickable {
                                    if (revealed) onHideSecret(sec.key) else onRevealSecret(sec.key)
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun MemoryTimelineOverlay(
    state: WeftAppState,
    episodes: List<MemorySphereItem>,
    p: SpherePalette,
    onOpenConversation: (String) -> Unit,
) {
    var query by remember { mutableStateOf("") }
    val sortedEpisodes = remember(episodes) {
        episodes.sortedByDescending { it.effectiveTime }
    }

    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    LazyColumn(
        modifier = Modifier.fillMaxSize().imePadding(),
        contentPadding = PaddingValues(start = 16.dp, top = 10.dp, end = 16.dp, bottom = 16.dp + navBottom),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            GlassOverlayCard(p = p) {
                Text("问问我之前说过什么", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = p.ink1)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    OutlinedTextField(
                        value = query,
                        onValueChange = { query = it },
                        placeholder = { Text("例如：之前说的外卖、配色偏好…", fontSize = 13.sp) },
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.weight(1f),
                    )
                    Button(
                        onClick = { state.searchMemoryHistory(query) },
                        enabled = !state.memoryTimelineLoading,
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        if (state.memoryTimelineLoading) {
                            CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = Color.White)
                        } else {
                            Text("检索")
                        }
                    }
                }
            }
        }

        if (state.memoryTimelineHits.isNotEmpty()) {
            item {
                Text(
                    text = "检索结果（${state.memoryTimelineHits.size}）",
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    color = p.ink2,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
            }
            items(state.memoryTimelineHits, key = { "hit-${it.id}-${it.occurredAt}" }) { hit ->
                GlassOverlayCard(p = p) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(formatShortIso(hit.occurredAt).ifBlank { "对话记录" }, fontSize = 11.5.sp, color = p.ink3)
                        if (hit.sessionId.isNotBlank()) {
                            Text(
                                text = "原对话 ↗",
                                fontSize = 12.sp,
                                color = p.accent,
                                modifier = Modifier.clickable { onOpenConversation(hit.sessionId) },
                            )
                        }
                    }
                    Text(hit.text, fontSize = 13.5.sp, color = p.ink1)
                    if (hit.userQuote.isNotBlank()) {
                        Text("「${hit.userQuote}」", fontSize = 12.sp, color = p.ink2)
                    }
                }
            }
        }

        item {
            Text(
                text = "对话事件时间线（${sortedEpisodes.size}）",
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                color = p.ink2,
                modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp),
            )
        }

        if (sortedEpisodes.isEmpty()) {
            item {
                GlassOverlayCard(p = p) {
                    Text(
                        text = "暂无对话时间线记录。重要对话片段会自动按时间沉淀在这里，随时可追溯原对话。",
                        fontSize = 13.sp,
                        color = p.ink2,
                    )
                }
            }
        } else {
            items(sortedEpisodes, key = { it.key }) { ep ->
                GlassOverlayCard(p = p) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "${formatShortIso(ep.effectiveTime)} · ${ep.topic.ifBlank { ep.domain }}",
                            fontSize = 11.5.sp,
                            color = p.ink3,
                        )
                        val sid = ep.primarySessionId
                        if (sid.isNotBlank()) {
                            Text(
                                text = "原对话 ↗",
                                fontSize = 12.sp,
                                color = p.accent,
                                modifier = Modifier.clickable { onOpenConversation(sid) },
                            )
                        }
                    }
                    Text(
                        text = "「${ep.userQuote.ifBlank { ep.safeDisplayText }}」",
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.Medium,
                        color = p.ink1,
                    )
                    if (ep.assistantOutcome.isNotBlank()) {
                        Text(ep.assistantOutcome, fontSize = 12.sp, color = p.ink2)
                    }
                }
            }
        }
    }
}

@Composable
private fun MemoryConsolidationOverlay(
    state: WeftAppState,
    snapshot: MemorySphereSnapshot?,
    p: SpherePalette,
    onSelectStar: (String) -> Unit,
) {
    val consolidation = snapshot?.consolidation
    val cfg = consolidation?.config ?: MemoryConsolidationConfig()
    val logs = consolidation?.logs.orEmpty()
    val dormant = remember(snapshot?.items) {
        snapshot?.items?.filter { it.isDormant || it.retentionStage == "fading" }
            ?.sortedBy { it.strength }
            .orEmpty()
    }
    val diagnostics = snapshot?.diagnostics.orEmpty()
    val queue = snapshot?.cleanupQueue

    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    LazyColumn(
        modifier = Modifier.fillMaxSize().imePadding(),
        contentPadding = PaddingValues(start = 16.dp, top = 10.dp, end = 16.dp, bottom = 16.dp + navBottom),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // 1. Idle-time autonomous consolidation & forgetting
        item {
            GlassOverlayCard(p = p) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("空闲时段自主整理与遗忘", fontSize = 14.5.sp, fontWeight = FontWeight.SemiBold, color = p.ink1)
                        Text("仅在无活跃对话时静默润色、合并摘要与自然淡化", fontSize = 12.sp, color = p.ink2)
                    }
                    Switch(
                        checked = cfg.enabled,
                        onCheckedChange = { state.updateMemoryConsolidation(JSONObject().put("enabled", it)) },
                    )
                }

                // Execution window pills (mirrors Windows segmented cards)
                Text("执行窗口", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = p.ink2)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    listOf(
                        "idle_30m" to "全天空闲满 30 分钟",
                        "night_02_05" to "凌晨 02:00–05:00",
                        "night_23_06" to "夜间 23:30–06:00",
                    ).forEach { (mode, label) ->
                        val active = cfg.windowMode == mode
                        Surface(
                            modifier = Modifier
                                .clip(RoundedCornerShape(12.dp))
                                .clickable { state.updateMemoryConsolidation(JSONObject().put("windowMode", mode)) },
                            shape = RoundedCornerShape(12.dp),
                            color = if (active) p.accentSoft else Color.Transparent,
                            border = BorderStroke(1.dp, if (active) p.accent.copy(alpha = 0.55f) else p.glassBorder),
                        ) {
                            Text(
                                text = label,
                                fontSize = 12.sp,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (active) p.accent else p.ink2,
                                modifier = Modifier.padding(horizontal = 11.dp, vertical = 7.dp),
                            )
                        }
                    }
                }

                HorizontalDivider(color = p.glassBorder)
                Text("整理与遗忘规则", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = p.ink2)
                CompactToggleRow(
                    label = "自动润色口语表达",
                    subtitle = "把零散口语整理为简洁可读的事实，保留修订历史可回退",
                    checked = cfg.autoPolish,
                    p = p,
                ) {
                    state.updateMemoryConsolidation(JSONObject().put("autoPolish", it))
                }
                CompactToggleRow(
                    label = "同主题去重合并",
                    subtitle = "仅合并高度重复的同主题条目，不误删独立记忆或敏感凭据",
                    checked = cfg.autoMerge,
                    p = p,
                ) {
                    state.updateMemoryConsolidation(JSONObject().put("autoMerge", it))
                }
                CompactToggleRow(
                    label = "自动清理碎片与临时状态",
                    subtitle = "移除无长期价值的口语插话、孤立链接与过期对话碎片",
                    checked = cfg.autoCleanNoise,
                    p = p,
                ) {
                    state.updateMemoryConsolidation(JSONObject().put("autoCleanNoise", it))
                }
                CompactToggleRow(
                    label = "淡忘仅休眠归档",
                    subtitle = "长期未提及的记忆移至边界淡化休眠，不物理删除、随时可恢复",
                    checked = cfg.archiveOnly,
                    p = p,
                ) {
                    state.updateMemoryConsolidation(JSONObject().put("archiveOnly", it))
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = consolidation?.lastRunAt?.takeIf { it.isNotBlank() }?.let { "上次整理：${formatShortIso(it)}" }
                            ?: "尚无整理记录",
                        fontSize = 12.sp,
                        color = p.ink3,
                    )
                    Button(
                        onClick = { state.runMemoryConsolidationNow() },
                        enabled = !state.memoryConsolidatingNow && state.connection.isComputerConnected,
                        shape = RoundedCornerShape(10.dp),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                    ) {
                        if (state.memoryConsolidatingNow) {
                            CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp, color = Color.White)
                        } else {
                            Text("立即整理一次", fontSize = 12.5.sp)
                        }
                    }
                }

                if (logs.isNotEmpty()) {
                    HorizontalDivider(color = p.glassBorder)
                    Text("最近整理记录", fontSize = 12.sp, color = p.ink2)
                    logs.take(4).forEach { log ->
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.Top,
                        ) {
                            Text(log.summary.ifBlank { "完成一次静默整理" }, fontSize = 12.5.sp, color = p.ink1, modifier = Modifier.weight(1f))
                            Text(formatShortIso(log.at), fontSize = 11.5.sp, color = p.ink3, modifier = Modifier.padding(start = 8.dp))
                        }
                    }
                }
            }
        }

        // 2. Diagnostics (readable capability / reason / recovery)
        val issues = diagnostics.filter { it.state != "ready" && it.state != "ok" }
        if (issues.isNotEmpty()) {
            item {
                GlassOverlayCard(p = p) {
                    Text("能力状态诊断", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = p.warn)
                    issues.forEach { diag ->
                        HorizontalDivider(color = p.glassBorder)
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text("${diag.label} · ${diag.reason}", fontSize = 13.sp, fontWeight = FontWeight.Medium, color = p.ink1)
                            if (diag.recoveryHint.isNotBlank()) {
                                Text(diag.recoveryHint, fontSize = 12.sp, color = p.ink2)
                            }
                            if (diag.recoveryAction.isNotBlank()) {
                                TextButton(
                                    onClick = { state.recoverMemoryDiagnostic(diag.recoveryAction) },
                                    contentPadding = PaddingValues(0.dp),
                                ) {
                                    Text(diag.recoveryLabel.ifBlank { "立即恢复" }, fontSize = 12.5.sp, color = p.accent)
                                }
                            }
                        }
                    }
                }
            }
        }

        // 3. Batch Cleanup Queue (compact status badges, masked preview, zero raw IDs)
        if (queue != null && queue.items.isNotEmpty()) {
            item {
                GlassOverlayCard(p = p) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column {
                            Text("批量清理队列", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = p.ink1)
                            Text(
                                text = "待处理 ${queue.pendingCount + queue.waitingApprovalCount} · 失败 ${queue.failedCount} · 已完成 ${queue.doneCount}",
                                fontSize = 12.sp,
                                color = p.ink2,
                            )
                        }
                        if (queue.doneCount > 0) {
                            TextButton(onClick = { state.performMemoryCleanupAction("clear_completed") }) {
                                Text("清空已完成", fontSize = 12.sp, color = p.ink2)
                            }
                        }
                    }
                    if (queue.waitingApprovalCount > 0 || queue.failedCount > 0) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            if (queue.waitingApprovalCount > 0) {
                                Button(
                                    onClick = { state.performMemoryCleanupAction("approve") },
                                    shape = RoundedCornerShape(10.dp),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                                ) { Text("全部放行", fontSize = 12.sp) }
                            }
                            if (queue.failedCount > 0) {
                                OutlinedButton(
                                    onClick = { state.performMemoryCleanupAction("retry") },
                                    shape = RoundedCornerShape(10.dp),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                                ) { Text("重试失败", fontSize = 12.sp, color = p.ink1) }
                            }
                        }
                    }
                    queue.items.take(8).forEach { qItem ->
                        HorizontalDivider(color = p.glassBorder)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            val (pillLabel, pillBg, pillFg) = when (qItem.status) {
                                "done" -> Triple("已清理", p.okSoft, p.ok)
                                "waiting_approval" -> Triple("待批准", p.warnSoft, p.warn)
                                "failed" -> Triple("失败", p.dangerSoft, p.danger)
                                "running" -> Triple("处理中", p.accentSoft, p.accent)
                                else -> Triple("排队中", p.accentSoft, p.accent)
                            }
                            Surface(
                                shape = RoundedCornerShape(999.dp),
                                color = pillBg,
                            ) {
                                Text(
                                    text = pillLabel,
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = pillFg,
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                                )
                            }
                            Text(
                                text = qItem.textPreview,
                                fontSize = 12.5.sp,
                                color = p.ink1,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                }
            }
        }

        // 4. Natural fading / dormant memories (one-tap 重新激活)
        item {
            GlassOverlayCard(p = p) {
                Text(
                    text = "自然淡化记忆（${dormant.size} 条 · 可随时重新激活）",
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = p.ink1,
                )
                if (dormant.isEmpty()) {
                    Text("目前所有记忆都保持活跃，暂无淡化条目。", fontSize = 12.5.sp, color = p.ink2)
                } else {
                    dormant.take(15).forEach { item ->
                        HorizontalDivider(color = p.glassBorder)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { onSelectStar(item.key) },
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(item.title, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = p.ink1)
                                Text(
                                    text = item.safeDisplayText,
                                    fontSize = 12.sp,
                                    color = p.ink2,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Text(
                                text = "重新激活",
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                color = p.accent,
                                modifier = Modifier
                                    .clickable { state.activateMemoryItem(item) }
                                    .padding(horizontal = 6.dp, vertical = 4.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun CompactToggleRow(
    label: String,
    subtitle: String = "",
    checked: Boolean,
    p: SpherePalette,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(
            modifier = Modifier
                .weight(1f)
                .padding(end = 10.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(label, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = p.ink1)
            if (subtitle.isNotBlank()) {
                Text(subtitle, fontSize = 11.5.sp, color = p.ink3, lineHeight = 15.sp)
            }
        }
        Switch(checked = checked, onCheckedChange = onCheckedChange)
    }
}

@Composable
private fun GlassOverlayCard(
    p: SpherePalette,
    content: @Composable () -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(18.dp),
        color = p.cardBg,
        border = BorderStroke(1.dp, p.cardBorder),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            content()
        }
    }
}

@Composable
private fun AddMemoryDialog(
    onDismiss: () -> Unit,
    onSubmit: (text: String, layer: String, pinned: Boolean) -> Unit,
) {
    var text by remember { mutableStateOf("") }
    var layer by remember { mutableStateOf("profile") }
    var pinned by remember { mutableStateOf(false) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("记住一件事") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedTextField(
                    value = text,
                    onValueChange = { text = it },
                    placeholder = { Text("例如：平时偏好纯白简洁界面，称呼我……") },
                    minLines = 3,
                    maxLines = 6,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("profile" to "画像与偏好", "task" to "任务与约定").forEach { (id, label) ->
                        val selected = layer == id
                        OutlinedButton(
                            onClick = { layer = id },
                            shape = RoundedCornerShape(999.dp),
                            colors = if (selected) ButtonDefaults.outlinedButtonColors(
                                containerColor = MaterialTheme.colorScheme.secondaryContainer,
                            ) else ButtonDefaults.outlinedButtonColors(),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                        ) {
                            Text(label, fontSize = 12.5.sp)
                        }
                    }
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("置顶保留（不随时间淡化）", style = MaterialTheme.typography.bodyMedium)
                    Switch(checked = pinned, onCheckedChange = { pinned = it })
                }
            }
        },
        confirmButton = {
            Button(
                onClick = { if (text.isNotBlank()) onSubmit(text.trim(), layer, pinned) },
                enabled = text.isNotBlank(),
            ) { Text("记住") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("取消") }
        },
    )
}

private fun formatShortIso(iso: String): String {
    if (iso.isBlank()) return ""
    return runCatching {
        val inst = java.time.Instant.parse(iso)
        val zdt = inst.atZone(java.time.ZoneId.systemDefault())
        val today = java.time.LocalDate.now()
        val hm = String.format("%02d:%02d", zdt.hour, zdt.minute)
        when (zdt.toLocalDate()) {
            today -> "今天 $hm"
            today.minusDays(1) -> "昨天 $hm"
            else -> "${zdt.monthValue}月${zdt.dayOfMonth}日"
        }
    }.getOrElse { iso.take(10) }
}
