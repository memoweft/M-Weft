package com.memoweft.weftmate.mobile.ui.components

import android.graphics.Bitmap
import android.graphics.Canvas as AndroidCanvas
import android.graphics.Paint as AndroidPaint
import android.graphics.Path as AndroidPath
import android.graphics.RectF
import android.net.Uri
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import com.memoweft.weftmate.mobile.R
import com.memoweft.weftmate.mobile.core.ChatImageCache
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

// ---- 1. Interactive Circular Avatar Cropper ----

@Composable
fun AvatarCropperOverlay(
    uri: Uri,
    onCancel: () -> Unit,
    onConfirm: (Bitmap) -> Unit,
) {
    val context = LocalContext.current
    var sourceBitmap by remember(uri) { mutableStateOf<Bitmap?>(null) }
    var loadError by remember(uri) { mutableStateOf(false) }
    var stageSize by remember { mutableStateOf(IntSize.Zero) }
    var zoom by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }

    LaunchedEffect(uri) {
        val decoded = withContext(Dispatchers.IO) {
            ChatImageCache.decodeOrientedBitmapFromUri(context, uri, maxEdge = 1600)
        }
        if (decoded == null) {
            loadError = true
        } else {
            sourceBitmap = decoded
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding(),
        ) {
            // Top bar
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                TextButton(onClick = onCancel) {
                    Text("取消", color = Color.White)
                }
                Text(
                    text = "移动与缩放裁剪头像",
                    style = MaterialTheme.typography.titleMedium,
                    color = Color.White,
                    fontWeight = FontWeight.Medium,
                )
                TextButton(
                    onClick = {
                        zoom = 1f
                        offset = Offset.Zero
                    },
                ) {
                    Text("重置", color = Color.White.copy(alpha = 0.85f))
                }
            }

            // Interactive crop stage
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .onSizeChanged { stageSize = it }
                    .pointerInput(sourceBitmap, stageSize) {
                        val bmp = sourceBitmap ?: return@pointerInput
                        detectTransformGestures { _, pan, gestureZoom, _ ->
                            val sw = stageSize.width.toFloat().coerceAtLeast(1f)
                            val sh = stageSize.height.toFloat().coerceAtLeast(1f)
                            val cropDiameter = min(sw, sh) * 0.78f
                            val baseScale = max(cropDiameter / bmp.width, cropDiameter / bmp.height)
                            val newZoom = (zoom * gestureZoom).coerceIn(1f, 5f)
                            val dispW = bmp.width * baseScale * newZoom
                            val dispH = bmp.height * baseScale * newZoom
                            val maxX = ((dispW - cropDiameter) / 2f).coerceAtLeast(0f)
                            val maxY = ((dispH - cropDiameter) / 2f).coerceAtLeast(0f)
                            zoom = newZoom
                            offset = Offset(
                                x = (offset.x + pan.x).coerceIn(-maxX, maxX),
                                y = (offset.y + pan.y).coerceIn(-maxY, maxY),
                            )
                        }
                    },
                contentAlignment = Alignment.Center,
            ) {
                when {
                    loadError -> {
                        Text("无法读取所选图片", color = Color.White.copy(alpha = 0.8f))
                    }
                    sourceBitmap == null -> {
                        CircularProgressIndicator(color = Color.White)
                    }
                    else -> {
                        val bmp = sourceBitmap!!
                        val sw = stageSize.width.toFloat().coerceAtLeast(1f)
                        val sh = stageSize.height.toFloat().coerceAtLeast(1f)
                        val cropDiameter = min(sw, sh) * 0.78f
                        val baseScale = max(cropDiameter / bmp.width, cropDiameter / bmp.height)
                        val imgBitmap = remember(bmp) { bmp.asImageBitmap() }

                        Image(
                            bitmap = imgBitmap,
                            contentDescription = "头像预览",
                            contentScale = ContentScale.None,
                            modifier = Modifier
                                .fillMaxSize()
                                .graphicsLayer {
                                    val s = baseScale * zoom
                                    scaleX = s
                                    scaleY = s
                                    translationX = offset.x
                                    translationY = offset.y
                                },
                        )

                        // Circular cutout scrim + crisp ring
                        Canvas(
                            modifier = Modifier
                                .fillMaxSize()
                                .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen),
                        ) {
                            val r = min(size.width, size.height) * 0.39f
                            val center = Offset(size.width / 2f, size.height / 2f)
                            drawRect(Color.Black.copy(alpha = 0.64f))
                            drawCircle(
                                color = Color.Transparent,
                                radius = r,
                                center = center,
                                blendMode = BlendMode.Clear,
                            )
                            drawCircle(
                                color = Color.White.copy(alpha = 0.92f),
                                radius = r,
                                center = center,
                                style = Stroke(width = 2.dp.toPx()),
                            )
                        }
                    }
                }
            }

            // Bottom confirm bar
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 18.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "双指缩放 · 单指拖动位置",
                    style = MaterialTheme.typography.bodySmall,
                    color = Color.White.copy(alpha = 0.7f),
                    modifier = Modifier.weight(1f),
                )
                Button(
                    enabled = sourceBitmap != null && stageSize.width > 0,
                    onClick = {
                        val bmp = sourceBitmap ?: return@Button
                        val cropped = cropSquareFromStage(
                            source = bmp,
                            stageSize = stageSize,
                            zoom = zoom,
                            offset = offset,
                        )
                        onConfirm(cropped)
                    },
                    shape = RoundedCornerShape(999.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = Color(0xFF1F6FEB),
                        contentColor = Color.White,
                    ),
                ) {
                    Text("确认裁剪", fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(horizontal = 8.dp))
                }
            }
        }
    }
}

private fun cropSquareFromStage(
    source: Bitmap,
    stageSize: IntSize,
    zoom: Float,
    offset: Offset,
): Bitmap {
    val sw = stageSize.width.toFloat().coerceAtLeast(1f)
    val sh = stageSize.height.toFloat().coerceAtLeast(1f)
    val cropDiameter = min(sw, sh) * 0.78f
    val baseScale = max(cropDiameter / source.width, cropDiameter / source.height)
    val totalScale = (baseScale * zoom).coerceAtLeast(0.001f)

    // Viewport center relative to source image center, converted to source pixels
    val srcSide = (cropDiameter / totalScale).coerceIn(1f, min(source.width, source.height).toFloat())
    val srcCenterX = source.width / 2f - offset.x / totalScale
    val srcCenterY = source.height / 2f - offset.y / totalScale
    val left = (srcCenterX - srcSide / 2f).toInt().coerceIn(0, (source.width - srcSide.toInt()).coerceAtLeast(0))
    val top = (srcCenterY - srcSide / 2f).toInt().coerceIn(0, (source.height - srcSide.toInt()).coerceAtLeast(0))
    val safeSide = srcSide.toInt().coerceIn(1, min(source.width - left, source.height - top).coerceAtLeast(1))

    val square = Bitmap.createBitmap(source, left, top, safeSide, safeSide)
    val scaled = Bitmap.createScaledBitmap(square, 256, 256, true)
    if (scaled !== square) square.recycle()
    return scaled
}

// ---- 2. Full-Screen Image Viewer + Markup / Circle Annotator ----

enum class MarkupTool(val label: String) {
    Freehand("画笔"),
    Oval("画圈"),
    Rect("方框"),
    Arrow("箭头"),
}

private data class MarkupStroke(
    val tool: MarkupTool,
    val color: Color,
    val widthNorm: Float, // relative to image min edge
    val points: List<Offset>, // normalized 0f..1f coordinates within the image rect!
)

private val MARKUP_COLORS = listOf(
    Color(0xFFFF3B30), // Red
    Color(0xFFFFCC00), // Yellow
    Color(0xFF0A84FF), // Blue
    Color(0xFF34C759), // Green
    Color(0xFFFFFFFF), // White
)

@Composable
fun ImageViewerAndAnnotatorOverlay(
    imagePath: String,
    title: String,
    startInEditMode: Boolean = false,
    onDismiss: () -> Unit,
    onSendAnnotated: (Uri) -> Unit,
) {
    val context = LocalContext.current
    var bitmap by remember(imagePath) { mutableStateOf<Bitmap?>(null) }
    var loadFailed by remember(imagePath) { mutableStateOf(false) }
    var editMode by remember(imagePath, startInEditMode) { mutableStateOf(startInEditMode) }
    var selectedTool by remember { mutableStateOf(MarkupTool.Freehand) }
    var selectedColor by remember { mutableStateOf(MARKUP_COLORS.first()) }
    var saving by remember { mutableStateOf(false) }

    // View mode transform
    var viewZoom by remember { mutableFloatStateOf(1f) }
    var viewOffset by remember { mutableStateOf(Offset.Zero) }

    // Annotation strokes in normalized [0..1] image coordinates
    val strokes = remember(imagePath) { mutableStateListOf<MarkupStroke>() }
    var activeStroke by remember { mutableStateOf<MarkupStroke?>(null) }
    var canvasSize by remember { mutableStateOf(IntSize.Zero) }

    LaunchedEffect(imagePath) {
        val decoded = withContext(Dispatchers.IO) {
            ChatImageCache.decodeOrientedBitmap(File(imagePath), maxEdge = 2048)
        }
        if (decoded == null) loadFailed = true else bitmap = decoded
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding(),
        ) {
            // Top bar
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                IconButton(onClick = onDismiss) {
                    Icon(
                        painter = painterResource(R.drawable.wm_close),
                        contentDescription = "关闭",
                        tint = Color.White,
                        modifier = Modifier.size(20.dp),
                    )
                }
                Text(
                    text = if (editMode) "画圈标记 · 发给 AI" else title.ifBlank { "查看图片" },
                    style = MaterialTheme.typography.titleMedium,
                    color = Color.White,
                    maxLines = 1,
                    modifier = Modifier.weight(1f),
                )
                if (editMode) {
                    TextButton(
                        enabled = strokes.isNotEmpty(),
                        onClick = { if (strokes.isNotEmpty()) strokes.removeAt(strokes.lastIndex) },
                    ) {
                        Text("撤销", color = if (strokes.isNotEmpty()) Color.White else Color.White.copy(alpha = 0.35f))
                    }
                    TextButton(
                        enabled = strokes.isNotEmpty(),
                        onClick = { strokes.clear() },
                    ) {
                        Text("清空", color = if (strokes.isNotEmpty()) Color(0xFFFF6961) else Color.White.copy(alpha = 0.35f))
                    }
                } else {
                    Surface(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .clickable(enabled = bitmap != null) {
                                viewZoom = 1f
                                viewOffset = Offset.Zero
                                editMode = true
                            },
                        shape = RoundedCornerShape(999.dp),
                        color = Color.White.copy(alpha = 0.16f),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.wm_edit),
                                contentDescription = null,
                                tint = Color.White,
                                modifier = Modifier.size(14.dp),
                            )
                            Text("标记", style = MaterialTheme.typography.labelMedium, color = Color.White)
                        }
                    }
                }
            }

            // Center image stage
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .onSizeChanged { canvasSize = it },
                contentAlignment = Alignment.Center,
            ) {
                when {
                    loadFailed -> Text("图片加载失败", color = Color.White.copy(alpha = 0.8f))
                    bitmap == null -> CircularProgressIndicator(color = Color.White)
                    else -> {
                        val bmp = bitmap!!
                        val imgBitmap = remember(bmp) { bmp.asImageBitmap() }
                        val rect = computeFitImageRect(
                            stageW = canvasSize.width.toFloat(),
                            stageH = canvasSize.height.toFloat(),
                            imgW = bmp.width.toFloat(),
                            imgH = bmp.height.toFloat(),
                        )

                        if (!editMode) {
                            // Zoomable / pannable viewer
                            Image(
                                bitmap = imgBitmap,
                                contentDescription = title,
                                contentScale = ContentScale.Fit,
                                modifier = Modifier
                                    .fillMaxSize()
                                    .pointerInput(Unit) {
                                        detectTapGestures(
                                            onDoubleTap = {
                                                if (viewZoom > 1.2f) {
                                                    viewZoom = 1f
                                                    viewOffset = Offset.Zero
                                                } else {
                                                    viewZoom = 2.4f
                                                }
                                            },
                                        )
                                    }
                                    .pointerInput(Unit) {
                                        detectTransformGestures { _, pan, zoomChange, _ ->
                                            val next = (viewZoom * zoomChange).coerceIn(1f, 5f)
                                            viewZoom = next
                                            viewOffset = if (next <= 1.02f) Offset.Zero else viewOffset + pan
                                        }
                                    }
                                    .graphicsLayer {
                                        scaleX = viewZoom
                                        scaleY = viewZoom
                                        translationX = viewOffset.x
                                        translationY = viewOffset.y
                                    },
                            )
                        } else {
                            // Locked 1:1 coordinate annotation stage
                            Box(modifier = Modifier.fillMaxSize()) {
                                Image(
                                    bitmap = imgBitmap,
                                    contentDescription = title,
                                    contentScale = ContentScale.Fit,
                                    modifier = Modifier.fillMaxSize(),
                                )
                                Canvas(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .pointerInput(selectedTool, selectedColor, rect) {
                                            if (rect.width() <= 1f || rect.height() <= 1f) return@pointerInput
                                            fun toNorm(pos: Offset): Offset = Offset(
                                                x = ((pos.x - rect.left) / rect.width()).coerceIn(0f, 1f),
                                                y = ((pos.y - rect.top) / rect.height()).coerceIn(0f, 1f),
                                            )
                                            detectDragGestures(
                                                onDragStart = { start ->
                                                    val p = toNorm(start)
                                                    activeStroke = MarkupStroke(
                                                        tool = selectedTool,
                                                        color = selectedColor,
                                                        widthNorm = 0.0095f,
                                                        points = listOf(p, p),
                                                    )
                                                },
                                                onDrag = { change, _ ->
                                                    change.consume()
                                                    val p = toNorm(change.position)
                                                    val cur = activeStroke ?: return@detectDragGestures
                                                    activeStroke = if (cur.tool == MarkupTool.Freehand) {
                                                        cur.copy(points = cur.points + p)
                                                    } else {
                                                        cur.copy(points = listOf(cur.points.first(), p))
                                                    }
                                                },
                                                onDragEnd = {
                                                    activeStroke?.let { strokes.add(it) }
                                                    activeStroke = null
                                                },
                                                onDragCancel = {
                                                    activeStroke = null
                                                },
                                            )
                                        },
                                ) {
                                    val all = if (activeStroke != null) strokes + activeStroke!! else strokes
                                    for (s in all) {
                                        drawMarkupStroke(s, rect)
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Bottom toolbar
            if (editMode) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Color(0xFF14161A))
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    // Tool & color row
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            MarkupTool.entries.forEach { tool ->
                                val active = selectedTool == tool
                                Surface(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(999.dp))
                                        .clickable { selectedTool = tool },
                                    shape = RoundedCornerShape(999.dp),
                                    color = if (active) Color(0xFF1F6FEB) else Color.White.copy(alpha = 0.12f),
                                ) {
                                    Text(
                                        text = tool.label,
                                        style = MaterialTheme.typography.labelMedium,
                                        color = Color.White,
                                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                                    )
                                }
                            }
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            MARKUP_COLORS.forEach { c ->
                                val chosen = selectedColor == c
                                Box(
                                    modifier = Modifier
                                        .size(if (chosen) 24.dp else 20.dp)
                                        .clip(CircleShape)
                                        .background(c)
                                        .border(
                                            width = if (chosen) 2.5.dp else 1.dp,
                                            color = if (chosen) Color.White else Color.White.copy(alpha = 0.35f),
                                            shape = CircleShape,
                                        )
                                        .clickable { selectedColor = c },
                                )
                            }
                        }
                    }

                    // Action buttons
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        OutlinedButton(
                            onClick = {
                                if (startInEditMode) onDismiss() else editMode = false
                            },
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(999.dp),
                            border = BorderStroke(1.dp, Color.White.copy(alpha = 0.25f)),
                        ) {
                            Text("返回查看", color = Color.White)
                        }
                        Button(
                            enabled = bitmap != null && !saving,
                            onClick = {
                                val bmp = bitmap ?: return@Button
                                saving = true
                                val outUri = renderAndSaveAnnotatedBitmap(
                                    cacheDir = context.cacheDir,
                                    source = bmp,
                                    strokes = strokes.toList(),
                                )
                                saving = false
                                if (outUri != null) {
                                    onSendAnnotated(outUri)
                                }
                            },
                            modifier = Modifier.weight(1.5f),
                            shape = RoundedCornerShape(999.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = Color(0xFF1F6FEB),
                                contentColor = Color.White,
                            ),
                        ) {
                            Text(
                                text = if (saving) "处理中…" else "完成并加入输入框",
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }
            } else {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp, vertical = 16.dp),
                    horizontalArrangement = Arrangement.Center,
                ) {
                    Button(
                        enabled = bitmap != null,
                        onClick = {
                            viewZoom = 1f
                            viewOffset = Offset.Zero
                            editMode = true
                        },
                        shape = RoundedCornerShape(999.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = Color(0xFF1F6FEB),
                            contentColor = Color.White,
                        ),
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.wm_edit),
                            contentDescription = null,
                            modifier = Modifier.size(16.dp),
                        )
                        Spacer(Modifier.size(6.dp))
                        Text("画圈标记 · 发给 AI", fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
    }
}

private fun computeFitImageRect(stageW: Float, stageH: Float, imgW: Float, imgH: Float): RectF {
    if (stageW <= 0f || stageH <= 0f || imgW <= 0f || imgH <= 0f) return RectF(0f, 0f, 0f, 0f)
    val scale = min(stageW / imgW, stageH / imgH)
    val dw = imgW * scale
    val dh = imgH * scale
    val left = (stageW - dw) / 2f
    val top = (stageH - dh) / 2f
    return RectF(left, top, left + dw, top + dh)
}

private fun DrawScope.drawMarkupStroke(stroke: MarkupStroke, rect: RectF) {
    if (stroke.points.size < 2) return
    val strokePx = (min(rect.width(), rect.height()) * stroke.widthNorm).coerceIn(4f, 18f)
    fun pt(n: Offset) = Offset(rect.left + n.x * rect.width(), rect.top + n.y * rect.height())

    when (stroke.tool) {
        MarkupTool.Freehand -> {
            val path = Path().apply {
                val first = pt(stroke.points.first())
                moveTo(first.x, first.y)
                for (i in 1 until stroke.points.size) {
                    val p = pt(stroke.points[i])
                    lineTo(p.x, p.y)
                }
            }
            drawPath(
                path = path,
                color = stroke.color,
                style = Stroke(width = strokePx, cap = StrokeCap.Round, join = StrokeJoin.Round),
            )
        }
        MarkupTool.Oval -> {
            val a = pt(stroke.points.first())
            val b = pt(stroke.points.last())
            val l = min(a.x, b.x)
            val t = min(a.y, b.y)
            drawOval(
                color = stroke.color,
                topLeft = Offset(l, t),
                size = Size(kotlin.math.abs(b.x - a.x), kotlin.math.abs(b.y - a.y)),
                style = Stroke(width = strokePx),
            )
        }
        MarkupTool.Rect -> {
            val a = pt(stroke.points.first())
            val b = pt(stroke.points.last())
            val l = min(a.x, b.x)
            val t = min(a.y, b.y)
            drawRect(
                color = stroke.color,
                topLeft = Offset(l, t),
                size = Size(kotlin.math.abs(b.x - a.x), kotlin.math.abs(b.y - a.y)),
                style = Stroke(width = strokePx),
            )
        }
        MarkupTool.Arrow -> {
            val a = pt(stroke.points.first())
            val b = pt(stroke.points.last())
            drawLine(
                color = stroke.color,
                start = a,
                end = b,
                strokeWidth = strokePx,
                cap = StrokeCap.Round,
            )
            val angle = atan2((b.y - a.y).toDouble(), (b.x - a.x).toDouble())
            val headLen = strokePx * 4.2f
            val wing1 = Offset(
                b.x - (headLen * cos(angle - 0.5)).toFloat(),
                b.y - (headLen * sin(angle - 0.5)).toFloat(),
            )
            val wing2 = Offset(
                b.x - (headLen * cos(angle + 0.5)).toFloat(),
                b.y - (headLen * sin(angle + 0.5)).toFloat(),
            )
            drawLine(stroke.color, b, wing1, strokeWidth = strokePx, cap = StrokeCap.Round)
            drawLine(stroke.color, b, wing2, strokeWidth = strokePx, cap = StrokeCap.Round)
        }
    }
}

private fun renderAndSaveAnnotatedBitmap(
    cacheDir: File,
    source: Bitmap,
    strokes: List<MarkupStroke>,
): Uri? = runCatching {
    val mutable = source.copy(Bitmap.Config.ARGB_8888, true)
    try {
        val canvas = AndroidCanvas(mutable)
        val w = mutable.width.toFloat()
        val h = mutable.height.toFloat()
        val minEdge = min(w, h)
        for (s in strokes) {
            if (s.points.size < 2) continue
            val paint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG).apply {
                color = s.color.toArgb()
                style = AndroidPaint.Style.STROKE
                strokeWidth = (minEdge * s.widthNorm).coerceIn(5f, 28f)
                strokeCap = AndroidPaint.Cap.ROUND
                strokeJoin = AndroidPaint.Join.ROUND
            }
            fun px(o: Offset) = o.x * w
            fun py(o: Offset) = o.y * h
            when (s.tool) {
                MarkupTool.Freehand -> {
                    val path = AndroidPath().apply {
                        moveTo(px(s.points.first()), py(s.points.first()))
                        for (i in 1 until s.points.size) {
                            lineTo(px(s.points[i]), py(s.points[i]))
                        }
                    }
                    canvas.drawPath(path, paint)
                }
                MarkupTool.Oval -> {
                    val a = s.points.first()
                    val b = s.points.last()
                    canvas.drawOval(
                        RectF(min(px(a), px(b)), min(py(a), py(b)), max(px(a), px(b)), max(py(a), py(b))),
                        paint,
                    )
                }
                MarkupTool.Rect -> {
                    val a = s.points.first()
                    val b = s.points.last()
                    canvas.drawRect(
                        RectF(min(px(a), px(b)), min(py(a), py(b)), max(px(a), px(b)), max(py(a), py(b))),
                        paint,
                    )
                }
                MarkupTool.Arrow -> {
                    val ax = px(s.points.first())
                    val ay = py(s.points.first())
                    val bx = px(s.points.last())
                    val by = py(s.points.last())
                    canvas.drawLine(ax, ay, bx, by, paint)
                    val angle = atan2((by - ay).toDouble(), (bx - ax).toDouble())
                    val headLen = paint.strokeWidth * 4.2f
                    canvas.drawLine(
                        bx,
                        by,
                        bx - (headLen * cos(angle - 0.5)).toFloat(),
                        by - (headLen * sin(angle - 0.5)).toFloat(),
                        paint,
                    )
                    canvas.drawLine(
                        bx,
                        by,
                        bx - (headLen * cos(angle + 0.5)).toFloat(),
                        by - (headLen * sin(angle + 0.5)).toFloat(),
                        paint,
                    )
                }
            }
        }
        val dir = File(cacheDir, "annotated-images").apply { mkdirs() }
        val outFile = File(dir, "marked_${System.currentTimeMillis()}.jpg")
        FileOutputStream(outFile).use { out ->
            mutable.compress(Bitmap.CompressFormat.JPEG, 92, out)
        }
        Uri.fromFile(outFile)
    } finally {
        mutable.recycle()
    }
}.getOrNull()
