package com.memoweft.weftmate.mobile.ui.memory

import android.graphics.Paint
import android.graphics.Typeface
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import com.memoweft.weftmate.mobile.core.MemorySphereItem
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.acos
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

private const val PHI2 = 1.324717957244746
private const val A1 = 1.0 / PHI2
private const val A2 = 1.0 / (PHI2 * PHI2)

private data class Vec3(val x: Float, val y: Float, val z: Float)

private fun norm3(x: Float, y: Float, z: Float): Vec3 {
    val len = sqrt(x * x + y * y + z * z).coerceAtLeast(1e-5f)
    return Vec3(x / len, y / len, z / len)
}

private fun cross3(a: Vec3, b: Vec3) = Vec3(
    a.y * b.z - a.z * b.y,
    a.z * b.x - a.x * b.z,
    a.x * b.y - a.y * b.x,
)

private fun clampf(v: Float, lo: Float, hi: Float) = v.coerceIn(lo, hi)

private fun smoothstep(e0: Float, e1: Float, x: Float): Float {
    val t = ((x - e0) / (e1 - e0)).coerceIn(0f, 1f)
    return t * t * (3f - 2f * t)
}

private fun wrapAngle(a: Float): Float {
    val twoPi = (PI * 2.0).toFloat()
    var r = ((a + PI.toFloat()) % twoPi) - PI.toFloat()
    if (r < -PI.toFloat()) r += twoPi
    return r
}

private fun hash01(n: Double): Float {
    val s = sin(n * 127.1 + 311.7) * 43758.5453123
    return (s - floor(s)).toFloat()
}

private fun hashStr(str: String): Int {
    var h = -2128831035 // 2166136261u
    for (ch in str) {
        h = h xor ch.code
        h *= 16777619
    }
    return (h and 0x7FFFFFFF) % 100_000
}

private val DOMAIN_ANCHORS: Map<String, Vec3> = mapOf(
    "工作与项目" to norm3(0.12f, 0.15f, 0.98f),
    "称呼与风格" to norm3(-0.92f, 0.28f, 0.26f),
    "日常记录" to norm3(0.22f, -0.94f, 0.25f),
    "生活与习惯" to norm3(-0.25f, -0.22f, -0.94f),
    "设备与网络" to norm3(0.93f, 0.22f, -0.28f),
    "重要人物" to norm3(-0.18f, 0.94f, -0.26f),
    "个人与生活" to norm3(-0.58f, 0.52f, 0.62f),
)

private data class DeepBgStar(val x: Float, val y: Float, val r: Float, val a: Float, val phase: Float)

private val DEEP_STARS: List<DeepBgStar> = List(96) { i ->
    DeepBgStar(
        x = hash01(i * 2.7 + 1.0),
        y = hash01(i * 5.9 + 3.0),
        r = if (i % 15 == 0) 1.15f else 0.50f + hash01(i * 8.1) * 0.42f,
        a = 0.06f + hash01(i * 12.3) * 0.15f,
        phase = hash01(i * 16.7) * (PI * 2.0).toFloat(),
    )
}

private class SphereStarNode(
    val key: String,
    val item: MemorySphereItem?,
    val isMe: Boolean = false,
    var title: String,
    val domain: String,
    val dir: Vec3,
    val baseShell: Float,
    val pinned: Boolean,
    val strength: Float,
    val recency: Float,
    val confidence: Float,
    val isDormant: Boolean,
    val links: List<String>,
    val twinklePhase: Float,
    val twinkleJitter: Float,
    val createdMs: Long,
) {
    var curRf: Float = targetRadiusFactor()
    var curS: Float = strength
    var appear: Float = 1f
    var ripple: Float = 0f
    var synapseExcite: Float = 0f
    var synapseRing: Float = 0f

    fun targetRadiusFactor(): Float {
        if (isMe) return 0f
        if (pinned) return baseShell
        if (strength >= 0.30f) {
            val drift = max(0f, 0.52f - strength) * 0.28f
            return baseShell + drift
        }
        val h = hash01(hashStr(key) * 0.19)
        return 1.12f + (1f - strength / 0.30f) * 0.13f + h * 0.05f
    }

    val isActivePulsing: Boolean get() = isMe || pinned || strength >= 0.44f
}

private data class ProjectedStar(
    val node: SphereStarNode,
    val sx: Float,
    val sy: Float,
    val z: Float,
    val persp: Float,
    val px: Float,
    val py: Float,
    val pz: Float,
    val rf: Float,
    val searchHit: Boolean,
)

private data class GeodesicEdge(
    val aKey: String,
    val bKey: String,
    val order: Float,
)

private class SynapticPulse(
    val fromKey: String,
    val toKey: String,
    var delayMs: Float,
    var t: Float,
    val durMs: Float,
    val isSpoke: Boolean = false,
)

private class EchoLink(
    val fromKey: String,
    val toKey: String,
    var lifeMs: Float,
    val maxLifeMs: Float,
)

private class BirthWeft(
    val fromKey: String,
    val toKey: String,
    var lifeMs: Float,
    val maxLifeMs: Float,
)

private fun buildStarNodes(items: List<MemorySphereItem>): List<SphereStarNode> {
    if (items.isEmpty()) return emptyList()
    val dirs = ArrayList<Vec3>(items.size)
    val baseShells = FloatArray(items.size)
    val sorted = items.sortedBy { it.key }
    val domainCounters = HashMap<String, Int>()

    sorted.forEachIndexed { idx, item ->
        val dom = item.domain.ifBlank { "个人与生活" }
        val anchor = DOMAIN_ANCHORS[dom] ?: DOMAIN_ANCHORS["个人与生活"]!!
        val rank = domainCounters[dom] ?: 0
        domainCounters[dom] = rank + 1
        val seed = hashStr(item.key) + rank + 1
        val u1 = ((0.5 + A1 * seed) % 1.0).toFloat()
        val u2 = ((0.5 + A2 * seed) % 1.0).toFloat()

        // Local tangent frame around domain anchor
        val up = if (abs(anchor.y) < 0.9f) Vec3(0f, 1f, 0f) else Vec3(1f, 0f, 0f)
        val t1 = norm3(
            cross3(up, anchor).x,
            cross3(up, anchor).y,
            cross3(up, anchor).z,
        )
        val t2 = cross3(anchor, t1)

        // Spread smoothly over S² cap so domains cluster softly while filling a round sphere
        val maxAngle = (PI * 0.62).toFloat()
        val theta = acos((1f - u1 * (1f - cos(maxAngle))).coerceIn(-1f, 1f))
        val phi = u2 * (PI * 2.0).toFloat()
        val sinT = sin(theta)
        val cosT = cos(theta)
        val dx = anchor.x * cosT + (t1.x * cos(phi) + t2.x * sin(phi)) * sinT
        val dy = anchor.y * cosT + (t1.y * cos(phi) + t2.y * sin(phi)) * sinT
        val dz = anchor.z * cosT + (t1.z * cos(phi) + t2.z * sin(phi)) * sinT
        dirs += norm3(dx, dy, dz)

        // 86% cortical shell (0.90..0.99), 14% subtle interior depth (0.58..0.84)
        val shellRoll = hash01(seed * 3.7 + idx * 0.13)
        baseShells[idx] = if (shellRoll < 0.86f) {
            0.90f + hash01(seed * 7.3) * 0.09f
        } else {
            0.58f + hash01(seed * 5.1) * 0.26f
        }
    }

    // 10 iterations of spherical spring relaxation so stars never stack on top of each other
    val n = dirs.size
    val minDist = (1.65f / sqrt(max(6, n).toFloat())).coerceIn(0.14f, 0.56f)
    val mut = dirs.toMutableList()
    if (n > 1) {
        val iters = if (n > 160) 6 else 10
        repeat(iters) {
            val fx = FloatArray(n)
            val fy = FloatArray(n)
            val fz = FloatArray(n)
            for (i in 0 until n) {
                val a = mut[i]
                for (j in i + 1 until n) {
                    val b = mut[j]
                    val dx = a.x - b.x
                    val dy = a.y - b.y
                    val dz = a.z - b.z
                    val d2 = dx * dx + dy * dy + dz * dz
                    if (d2 < minDist * minDist && d2 > 1e-6f) {
                        val d = sqrt(d2)
                        val push = ((minDist - d) / d) * 0.14f
                        fx[i] += dx * push; fy[i] += dy * push; fz[i] += dz * push
                        fx[j] -= dx * push; fy[j] -= dy * push; fz[j] -= dz * push
                    }
                }
            }
            for (i in 0 until n) {
                val p = mut[i]
                mut[i] = norm3(p.x + fx[i], p.y + fy[i], p.z + fz[i])
            }
        }
    }

    return sorted.mapIndexed { idx, item ->
        val h = hashStr(item.key)
        val parsedMs = runCatching { java.time.Instant.parse(item.effectiveTime).toEpochMilli() }.getOrDefault(0L)
        SphereStarNode(
            key = item.key,
            item = item,
            isMe = false,
            title = item.title,
            domain = item.domain,
            dir = mut[idx],
            baseShell = baseShells[idx],
            pinned = item.pinned,
            strength = item.strength,
            recency = item.recency,
            confidence = item.confidence,
            isDormant = item.isDormant,
            links = item.links,
            twinklePhase = hash01(h * 1.17) * (PI * 2.0).toFloat(),
            twinkleJitter = 0.65f + hash01(h * 2.91) * 0.75f,
            createdMs = parsedMs,
        )
    }
}

private fun buildMeOrbLattice(nodes: List<SphereStarNode>): Pair<List<GeodesicEdge>, List<String>> {
    val active = nodes.filter { it.pinned || it.strength >= 0.50f }
    if (active.isEmpty()) return emptyList<GeodesicEdge>() to emptyList()
    val k = when {
        active.size <= 14 -> 3
        active.size <= 60 -> 3
        else -> 2
    }
    val edgeSet = HashSet<String>()
    val edges = ArrayList<GeodesicEdge>()
    for (i in active.indices) {
        val a = active[i]
        val nearest = active.indices
            .asSequence()
            .filter { it != i }
            .map { j ->
                val b = active[j]
                val dot = (a.dir.x * b.dir.x + a.dir.y * b.dir.y + a.dir.z * b.dir.z).coerceIn(-1f, 1f)
                j to dot
            }
            .sortedByDescending { it.second }
            .take(k)
        for ((j, _) in nearest) {
            val b = active[j]
            val id = if (a.key < b.key) "${a.key}|${b.key}" else "${b.key}|${a.key}"
            if (edgeSet.add(id)) {
                val latOrder = ((a.dir.y + b.dir.y) * 0.25f + 0.5f).coerceIn(0f, 1f)
                edges += GeodesicEdge(a.key, b.key, latOrder)
            }
        }
    }
    // 10-14 radial spokes from center "我" star to brightest/pinned stars around the sphere
    val spokes = active
        .sortedByDescending { (if (it.pinned) 2f else 0f) + it.strength }
        .take(min(14, active.size))
        .map { it.key }
    return edges to spokes
}

private fun rotate3D(x: Float, y: Float, z: Float, ry: Float, rx: Float): Vec3 {
    val cy = cos(ry); val sy = sin(ry)
    val x1 = x * cy + z * sy
    val z1 = -x * sy + z * cy
    val cx = cos(rx); val sx = sin(rx)
    return Vec3(x1, y * cx - z1 * sx, y * sx + z1 * cx)
}

private fun geodesicPoint3D(a: ProjectedStar, b: ProjectedStar, t: Float): Vec3 {
    if (a.node.isMe || b.node.isMe) {
        return Vec3(
            a.px + (b.px - a.px) * t,
            a.py + (b.py - a.py) * t,
            a.pz + (b.pz - a.pz) * t,
        )
    }
    val da = a.node.dir
    val db = b.node.dir
    val dot = (da.x * db.x + da.y * db.y + da.z * db.z).coerceIn(-1f, 1f)
    val omega = acos(dot)
    val vx: Float; val vy: Float; val vz: Float
    if (omega < 0.002f) {
        vx = da.x + (db.x - da.x) * t
        vy = da.y + (db.y - da.y) * t
        vz = da.z + (db.z - da.z) * t
    } else {
        val sinO = sin(omega)
        val w0 = sin((1f - t) * omega) / sinO
        val w1 = sin(t * omega) / sinO
        vx = da.x * w0 + db.x * w1
        vy = da.y * w0 + db.y * w1
        vz = da.z * w0 + db.z * w1
    }
    val r = a.rf + (b.rf - a.rf) * t
    return Vec3(vx * r, vy * r, vz * r)
}

@Composable
fun MemorySphereCanvas(
    items: List<MemorySphereItem>,
    meTitle: String,
    dark: Boolean,
    selectedKey: String?,
    searchQuery: String,
    zoomLevel: Float,
    replayPlaying: Boolean,
    isRenderingActive: Boolean,
    onZoomChange: (Float) -> Unit,
    onSelectKey: (String?) -> Unit,
    onReplayProgress: (shown: Int, total: Int) -> Unit,
    onReplayFinished: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val density = LocalDensity.current
    val hitRadiusPx = with(density) { 30.dp.toPx() }
    val labelTextSizePx = with(density) { 12.dp.toPx() }
    val subLabelTextSizePx = with(density) { 10.dp.toPx() }

    val nodes = remember(items) { buildStarNodes(items) }
    val nodeMap = remember(nodes) { nodes.associateBy { it.key } }
    val chronoNodes = remember(nodes) { nodes.sortedBy { it.createdMs } }
    val (meEdges, meSpokes) = remember(nodes) { buildMeOrbLattice(nodes) }
    val meNode = remember {
        SphereStarNode(
            key = "me",
            item = null,
            isMe = true,
            title = "我",
            domain = "记忆总览",
            dir = Vec3(0f, 0f, 0f),
            baseShell = 0f,
            pinned = true,
            strength = 1f,
            recency = 1f,
            confidence = 1f,
            isDormant = false,
            links = emptyList(),
            twinklePhase = 0.4f,
            twinkleJitter = 0.72f,
            createdMs = 0L,
        )
    }
    meNode.title = meTitle

    // Mutable physics state (updated smoothly at display refresh rate, zero Compose recomposition churn!)
    val phys = remember {
        object {
            var rotY = 0.35f
            var rotX = 0.14f
            var vx = 0f
            var vy = 0f
            var targetRotY: Float? = null
            var targetRotX: Float? = null
            var scaleZoom = 1f
            var dragging = false
            var linkWeave = 0f
            var meReveal = 0f
            var meWeave = 0f
            var synapseNextMs = 0f
            var synapseRoundIdx = 0
            var mePulseTickMs = 0f
            var replayFloat = 0f
            var lastReplayShown = -1
            var lastTapTimeMs = 0L
            var lastTapPos = Offset.Zero
            val pulses = ArrayList<SynapticPulse>()
            val mePulses = ArrayList<SynapticPulse>()
            val echoLinks = ArrayList<EchoLink>()
            val birthWefts = ArrayList<BirthWeft>()
            var lastProjected: List<ProjectedStar> = emptyList()
        }
    }

    val latestSelected by rememberUpdatedState(selectedKey)
    val latestDark by rememberUpdatedState(dark)
    val latestSearch by rememberUpdatedState(searchQuery)
    val latestZoom by rememberUpdatedState(zoomLevel)
    val latestReplay by rememberUpdatedState(replayPlaying)
    val latestOnZoomChange by rememberUpdatedState(onZoomChange)
    val latestOnSelectKey by rememberUpdatedState(onSelectKey)
    val latestOnReplayProgress by rememberUpdatedState(onReplayProgress)
    val latestOnReplayFinished by rememberUpdatedState(onReplayFinished)

    fun linkedKeysFor(key: String, exclude: String? = null, limit: Int = 8): List<String> {
        val m = nodeMap[key] ?: return emptyList()
        val direct = m.links.toHashSet()
        return nodes
            .asSequence()
            .filter { it.key != key && it.key != exclude && (direct.contains(it.key) || it.links.contains(key)) }
            .sortedWith(compareByDescending<SphereStarNode> { if (direct.contains(it.key)) 1 else 0 }.thenByDescending { it.strength })
            .take(limit)
            .map { it.key }
            .toList()
    }

    // React to selection changes: rotate selected star to front & launch geodesic silk weave + synaptic pulse wave
    LaunchedEffect(selectedKey, nodes) {
        phys.pulses.clear()
        phys.echoLinks.clear()
        phys.mePulses.clear()
        if (selectedKey == "me") {
            phys.meWeave = 0f
            phys.targetRotY = null
            phys.targetRotX = null
            meNode.ripple = 0.02f
            meSpokes.forEachIndexed { idx, toKey ->
                phys.mePulses += SynapticPulse("me", toKey, 160f + idx * 95f, 0f, 1350f + (idx % 3) * 180f, isSpoke = true)
            }
            phys.mePulseTickMs = 950f
        } else if (selectedKey != null) {
            val target = nodeMap[selectedKey]
            if (target != null) {
                target.ripple = 0.02f
                // Rotate target direction cleanly toward viewer (+z)
                val d = target.dir
                phys.targetRotY = atan2(-d.x, d.z)
                phys.targetRotX = atan2(d.y, hypot(d.x, d.z)).coerceIn(-1.15f, 1.15f)
                phys.linkWeave = 0f
                val linked = linkedKeysFor(selectedKey)
                linked.forEachIndexed { idx, toKey ->
                    phys.pulses += SynapticPulse(selectedKey, toKey, 200f + idx * 300f, 0f, 1700f + (idx % 3) * 240f)
                }
                phys.synapseRoundIdx = 0
                phys.synapseNextMs = 2600f + linked.size * 340f
            }
        } else {
            phys.targetRotY = null
            phys.targetRotX = null
        }
    }

    // React to chronological replay start/stop
    LaunchedEffect(replayPlaying, chronoNodes) {
        phys.birthWefts.clear()
        if (replayPlaying && chronoNodes.isNotEmpty()) {
            phys.replayFloat = 0f
            phys.lastReplayShown = 0
            chronoNodes.forEach { it.appear = 0f }
            latestOnReplayProgress(0, chronoNodes.size)
        } else {
            chronoNodes.forEach { it.appear = 1f }
            phys.lastReplayShown = chronoNodes.size
        }
    }

    // Animation ticker — runs ONLY while MemorySphereCanvas is actively visible! (0% CPU off-screen)
    var frameTick by remember { mutableLongStateOf(0L) }
    LaunchedEffect(isRenderingActive) {
        if (!isRenderingActive) return@LaunchedEffect
        var lastNs = 0L
        while (true) {
            withFrameNanos { nowNs ->
                val dtMs = if (lastNs == 0L) 16.67f else ((nowNs - lastNs) / 1_000_000f).coerceIn(1f, 64f)
                lastNs = nowNs

                // Smooth zoom easing
                val easeFast = 1f - exp(-dtMs * 0.009f)
                val easeMed = 1f - exp(-dtMs * 0.0055f)
                phys.scaleZoom += (latestZoom - phys.scaleZoom) * easeFast

                // Rotation physics: calm ~180s/rev drift, natural inertia, smooth target focus
                val sel = latestSelected
                if (!phys.dragging) {
                    val ty = phys.targetRotY
                    val tx = phys.targetRotX
                    if (ty != null && tx != null && sel != null && sel != "me") {
                        val dy = wrapAngle(ty - phys.rotY)
                        val dx = tx - phys.rotX
                        phys.rotY += dy * easeMed
                        phys.rotX += dx * easeMed
                        if (abs(dy) < 0.004f && abs(dx) < 0.004f) {
                            phys.targetRotY = null
                            phys.targetRotX = null
                        }
                    } else {
                        val driftSpeed = when {
                            sel == "me" -> 0.000018f
                            sel != null -> 0.000012f
                            else -> 0.000035f // ~180s full revolution
                        }
                        phys.rotY += driftSpeed * dtMs + phys.vy
                        phys.rotX = (phys.rotX + phys.vx).coerceIn(-1.25f, 1.25f)
                        val damp = exp(-dtMs * 0.0042f)
                        phys.vy *= damp
                        phys.vx *= damp
                    }
                }

                // Weave & reveal transitions
                val meTarget = if (sel == "me") 1f else 0f
                phys.meReveal += (meTarget - phys.meReveal) * (1f - exp(-dtMs * 0.0055f))
                if (sel == "me") {
                    phys.meWeave = (phys.meWeave + dtMs * 0.00062f).coerceAtMost(1.25f)
                }
                if (sel != null && sel != "me") {
                    phys.linkWeave = (phys.linkWeave + dtMs * 0.00145f).coerceAtMost(1f)
                }

                // Chronological growth replay
                if (latestReplay && chronoNodes.isNotEmpty()) {
                    val speed = max(2.2f, chronoNodes.size / 9.5f) // ~9-10s full chronological growth
                    phys.replayFloat = (phys.replayFloat + (dtMs / 1000f) * speed).coerceAtMost(chronoNodes.size.toFloat())
                    val shown = floor(phys.replayFloat).toInt().coerceIn(0, chronoNodes.size)
                    if (shown > phys.lastReplayShown) {
                        for (idx in max(0, phys.lastReplayShown) until shown) {
                            val born = chronoNodes[idx]
                            born.ripple = 0.02f
                            val prevKey = if (idx > 0) chronoNodes[idx - 1].key else "me"
                            phys.birthWefts += BirthWeft(prevKey, born.key, 0f, 1100f)
                        }
                        phys.lastReplayShown = shown
                        latestOnReplayProgress(shown, chronoNodes.size)
                    }
                    for (idx in chronoNodes.indices) {
                        val n = chronoNodes[idx]
                        val targetAppear = if (idx < shown) 1f else 0f
                        n.appear += (targetAppear - n.appear) * easeFast
                    }
                    if (shown >= chronoNodes.size) {
                        latestOnReplayFinished()
                    }
                } else {
                    for (n in nodes) {
                        if (n.appear < 0.999f) n.appear = (n.appear + dtMs * 0.004f).coerceAtMost(1f)
                    }
                }

                // Update per-star ripple, synaptic excitation & smooth radius interpolation
                val decayFast = 1f - exp(-dtMs * 0.0028f)
                for (n in nodes) {
                    val targetRf = n.targetRadiusFactor()
                    n.curRf += (targetRf - n.curRf) * easeMed
                    n.curS += (n.strength - n.curS) * easeMed
                    if (n.ripple > 0f) {
                        n.ripple += dtMs * 0.0011f
                        if (n.ripple >= 1f) n.ripple = 0f
                    }
                    if (n.synapseRing > 0f) {
                        n.synapseRing += dtMs * 0.00115f
                        if (n.synapseRing >= 1f) n.synapseRing = 0f
                    }
                    if (n.synapseExcite > 0.002f) {
                        n.synapseExcite *= (1f - decayFast)
                    } else {
                        n.synapseExcite = 0f
                    }
                }
                if (meNode.ripple > 0f) {
                    meNode.ripple += dtMs * 0.0010f
                    if (meNode.ripple >= 1f) meNode.ripple = 0f
                }

                // Advance synaptic pulses (selected star -> linked stars)
                val pIter = phys.pulses.iterator()
                while (pIter.hasNext()) {
                    val p = pIter.next()
                    if (p.delayMs > 0f) {
                        p.delayMs -= dtMs
                        continue
                    }
                    p.t += dtMs / p.durMs
                    if (p.t >= 1f) {
                        val dst = nodeMap[p.toKey]
                        if (dst != null) {
                            dst.synapseExcite = 1f
                            dst.synapseRing = 0.02f
                            // Trigger brief 2nd-degree synaptic echoes
                            if (sel != null && sel != "me") {
                                linkedKeysFor(p.toKey, exclude = sel, limit = 2).forEach { hopKey ->
                                    if (phys.echoLinks.none { it.fromKey == p.toKey && it.toKey == hopKey }) {
                                        phys.echoLinks += EchoLink(p.toKey, hopKey, 0f, 1700f)
                                        nodeMap[hopKey]?.let { it.synapseExcite = max(it.synapseExcite, 0.48f) }
                                    }
                                }
                            }
                        }
                        pIter.remove()
                    }
                }
                if (sel != null && sel != "me") {
                    phys.synapseNextMs -= dtMs
                    if (phys.synapseNextMs <= 0f) {
                        val linked = linkedKeysFor(sel)
                        if (linked.isNotEmpty()) {
                            val toKey = linked[phys.synapseRoundIdx % linked.size]
                            phys.synapseRoundIdx++
                            phys.pulses += SynapticPulse(sel, toKey, 0f, 0f, 1850f)
                        }
                        phys.synapseNextMs = 2600f
                    }
                }

                // Advance Me-orb synaptic impulses
                val mpIter = phys.mePulses.iterator()
                while (mpIter.hasNext()) {
                    val mp = mpIter.next()
                    if (mp.delayMs > 0f) {
                        mp.delayMs -= dtMs
                        continue
                    }
                    mp.t += dtMs / mp.durMs
                    if (mp.t >= 1f) {
                        nodeMap[mp.toKey]?.let { dst ->
                            dst.synapseExcite = max(dst.synapseExcite, 0.85f)
                            dst.synapseRing = 0.02f
                        }
                        mpIter.remove()
                    }
                }
                if (sel == "me" && meEdges.isNotEmpty()) {
                    phys.mePulseTickMs -= dtMs
                    if (phys.mePulseTickMs <= 0f) {
                        val edge = meEdges[((nowNs / 1_000_000L).toInt() and 0x7FFFFFFF) % meEdges.size]
                        phys.mePulses += SynapticPulse(edge.aKey, edge.bKey, 0f, 0f, 1500f, isSpoke = false)
                        phys.mePulseTickMs = 520f
                    }
                }

                // Advance echo links & chronological birth wefts
                val eIter = phys.echoLinks.iterator()
                while (eIter.hasNext()) {
                    val e = eIter.next()
                    e.lifeMs += dtMs
                    if (e.lifeMs >= e.maxLifeMs) eIter.remove()
                }
                val bIter = phys.birthWefts.iterator()
                while (bIter.hasNext()) {
                    val b = bIter.next()
                    b.lifeMs += dtMs
                    if (b.lifeMs >= b.maxLifeMs) bIter.remove()
                }

                frameTick = nowNs / 1_000_000L
            }
        }
    }

    val titlePaint = remember {
        Paint(Paint.ANTI_ALIAS_FLAG).apply {
            textSize = labelTextSizePx
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.NORMAL)
        }
    }
    val subPaint = remember {
        Paint(Paint.ANTI_ALIAS_FLAG).apply {
            textSize = subLabelTextSizePx
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.NORMAL)
        }
    }

    Canvas(
        modifier = modifier
            .fillMaxSize()
            .pointerInput(hitRadiusPx) {
                awaitEachGesture {
                    val firstDown = awaitFirstDown(requireUnconsumed = false)
                    val downPos = firstDown.position
                    val downTimeMs = System.currentTimeMillis()
                    var movedTotal = 0f
                    var multiTouch = false
                    phys.dragging = true
                    phys.targetRotY = null
                    phys.targetRotX = null

                    do {
                        val event = awaitPointerEvent()
                        val pressed = event.changes.filter { it.pressed }
                        if (pressed.size >= 2) {
                            multiTouch = true
                            val zoomFactor = event.calculateZoom()
                            if (abs(zoomFactor - 1f) > 0.002f) {
                                val nextZ = (latestZoom * zoomFactor).coerceIn(0.62f, 2.35f)
                                latestOnZoomChange(nextZ)
                            }
                            val pan = event.calculatePan()
                            if (pan != Offset.Zero) {
                                phys.rotY += pan.x * 0.0038f
                                phys.rotX = (phys.rotX - pan.y * 0.0038f).coerceIn(-1.25f, 1.25f)
                            }
                            pressed.forEach { if (it.positionChanged()) it.consume() }
                        } else if (pressed.size == 1 && !multiTouch) {
                            val change = pressed[0]
                            val delta = change.position - change.previousPosition
                            movedTotal += hypot(delta.x, delta.y)
                            if (movedTotal > 6f) {
                                // Natural drag: drag down -> moves down, drag up -> moves up!
                                val dRotY = delta.x * 0.0052f
                                val dRotX = -delta.y * 0.0052f
                                phys.rotY += dRotY
                                phys.rotX = (phys.rotX + dRotX).coerceIn(-1.25f, 1.25f)
                                phys.vy = dRotY * 0.65f
                                phys.vx = dRotX * 0.65f
                                change.consume()
                            }
                        }
                    } while (event.changes.any { it.pressed })

                    phys.dragging = false

                    // Clean tap or double-tap detection
                    if (!multiTouch && movedTotal < 16f && System.currentTimeMillis() - downTimeMs < 380L) {
                        val now = System.currentTimeMillis()
                        val isDoubleTap = (now - phys.lastTapTimeMs < 320L) &&
                            hypot(downPos.x - phys.lastTapPos.x, downPos.y - phys.lastTapPos.y) < hitRadiusPx * 1.5f
                        phys.lastTapTimeMs = now
                        phys.lastTapPos = downPos

                        // Hit test front-most star within touch radius
                        var best: ProjectedStar? = null
                        var bestDist = hitRadiusPx
                        for (pr in phys.lastProjected) {
                            if (pr.z < -0.52f || pr.node.appear < 0.45f) continue
                            val d = hypot(downPos.x - pr.sx, downPos.y - pr.sy)
                            if (d < bestDist) {
                                bestDist = d
                                best = pr
                            }
                        }
                        if (best != null) {
                            latestOnSelectKey(best.node.key)
                        } else if (isDoubleTap) {
                            phys.targetRotY = 0.35f
                            phys.targetRotX = 0.14f
                            latestOnZoomChange(1f)
                            latestOnSelectKey(null)
                        } else if (latestSelected != null) {
                            latestOnSelectKey(null)
                        }
                    }
                }
            },
    ) {
        // Read frameTick so Compose invalidates the draw phase cleanly each frame
        val tNow = frameTick
        val w = size.width
        val h = size.height
        if (w < 10f || h < 10f) return@Canvas

        val isDark = latestDark
        val sel = latestSelected
        val q = latestSearch.trim().lowercase()
        val cx = w * 0.5f
        val cy = h * (if (sel != null) 0.41f else 0.50f)
        val radius = min(w, h) * 0.37f * phys.scaleZoom

        // 1. Pure Backdrop (Deep Space #03050A + gentle parallax stars, or spotless Pure White #FFFFFF)
        if (isDark) {
            drawRect(color = Color(0xFF03050A))
            val pxShift = -phys.rotY * 32f
            val pyShift = phys.rotX * 24f
            for (s in DEEP_STARS) {
                val tw = s.a * (0.72f + 0.28f * sin(tNow * 0.0007f + s.phase))
                val sx = ((s.x * w + pxShift) % w + w) % w
                val sy = ((s.y * h + pyShift) % h + h) % h
                drawCircle(
                    color = Color(0xFFE2E8F0).copy(alpha = tw.coerceIn(0.01f, 0.4f)),
                    radius = s.r * density.density * 0.65f,
                    center = Offset(sx, sy),
                )
            }
        } else {
            drawRect(color = Color.White)
        }

        // 2. Project all stars in 3D
        val fov = 3.45f
        fun project3D(x: Float, y: Float, z: Float): Pair<Offset, Float> {
            val p = rotate3D(x, y, z, phys.rotY, phys.rotX)
            val persp = fov / (fov - p.z)
            return Offset(cx + p.x * radius * persp, cy + p.y * radius * persp) to p.z
        }

        val projMap = HashMap<String, ProjectedStar>(nodes.size + 1)
        val projectedList = ArrayList<ProjectedStar>(nodes.size + 1)
        var activeVisCount = 0

        val (meOff, meZ) = project3D(0f, 0f, 0f)
        val meProj = ProjectedStar(meNode, meOff.x, meOff.y, meZ, fov / (fov - meZ), 0f, 0f, 0f, 0f, q.isEmpty())
        projMap["me"] = meProj
        projectedList += meProj

        for (n in nodes) {
            if (n.appear <= 0.015f) continue
            val rf = n.curRf
            val px = n.dir.x * rf
            val py = n.dir.y * rf
            val pz = n.dir.z * rf
            val pRot = rotate3D(px, py, pz, phys.rotY, phys.rotX)
            val persp = fov / (fov - pRot.z)
            val sx = cx + pRot.x * radius * persp
            val sy = cy + pRot.y * radius * persp
            if (n.isActivePulsing && n.appear > 0.5f) activeVisCount++
            val hit = q.isEmpty() ||
                n.title.lowercase().contains(q) ||
                n.item?.text?.lowercase()?.contains(q) == true ||
                n.domain.lowercase().contains(q) ||
                n.item?.tags?.any { it.lowercase().contains(q) } == true
            val pr = ProjectedStar(n, sx, sy, pRot.z, persp, px, py, pz, rf, hit)
            projMap[n.key] = pr
            projectedList += pr
        }
        phys.lastProjected = projectedList

        // Collective inner radiance ONLY in Deep Space once >= 38 active memories gather
        val collectiveRadiance = if (isDark) smoothstep(38f, 220f, activeVisCount.toFloat()) else 0f
        if (collectiveRadiance > 0.01f) {
            val lumBreathe = 0.94f + sin(tNow * 0.00085f) * 0.06f
            val glowR = radius * 1.18f
            drawCircle(
                brush = Brush.radialGradient(
                    0f to Color(0xFF93C5FD).copy(alpha = 0.085f * collectiveRadiance * lumBreathe),
                    0.55f to Color(0xFF38BDF8).copy(alpha = 0.028f * collectiveRadiance * lumBreathe),
                    1f to Color.Transparent,
                    center = Offset(cx, cy),
                    radius = glowR,
                ),
                radius = glowR,
                center = Offset(cx, cy),
            )
        }

        // 3. Chronological replay ephemeral SLERP stitching threads
        for (bw in phys.birthWefts) {
            val a = projMap[bw.fromKey] ?: continue
            val b = projMap[bw.toKey] ?: continue
            val p = (bw.lifeMs / bw.maxLifeMs).coerceIn(0f, 1f)
            drawGeodesicWeft(
                a = a,
                b = b,
                project = ::project3D,
                alpha = sin(p * PI.toFloat()) * (if (isDark) 0.30f else 0.26f),
                dark = isDark,
                drawFrac = smoothstep(0f, 0.35f, p),
                secondary = true,
                segments = 8,
            )
        }

        // 4. Full woven 3D geodesic silk sphere when center "我" star is clicked
        if (phys.meReveal > 0.01f) {
            for (edge in meEdges) {
                val a = projMap[edge.aKey] ?: continue
                val b = projMap[edge.bKey] ?: continue
                val pairAppear = min(a.node.appear, b.node.appear)
                if (pairAppear < 0.08f) continue
                val edgeFrac = smoothstep(0.14f + edge.order * 0.44f, 0.56f + edge.order * 0.44f, phys.meWeave)
                if (edgeFrac <= 0.01f) continue
                val zAvg = (a.z + b.z) * 0.5f
                val depthFactor = 0.24f + 0.76f * smoothstep(-1.05f, 0.95f, zAvg)
                val rimSheen = 1.0f + 0.42f * (1f - abs(zAvg))
                val baseA = (if (isDark) 0.16f else 0.20f) * phys.meReveal * pairAppear * depthFactor * rimSheen
                val activePulses = phys.mePulses.filter {
                    !it.isSpoke && it.delayMs <= 0f && it.t in 0.01f..0.99f &&
                        ((it.fromKey == edge.aKey && it.toKey == edge.bKey) || (it.fromKey == edge.bKey && it.toKey == edge.aKey))
                }.map { it.t }
                drawGeodesicWeft(
                    a = a,
                    b = b,
                    project = ::project3D,
                    alpha = baseA.coerceAtMost(0.34f),
                    dark = isDark,
                    drawFrac = edgeFrac,
                    pulses = activePulses,
                    secondary = true,
                    width = 0.65f * density.density,
                    segments = 5,
                )
            }
            // Radial core spokes from center "我"
            for (spokeKey in meSpokes) {
                val dst = projMap[spokeKey] ?: continue
                val spokeFrac = smoothstep(0f, 0.36f, phys.meWeave)
                val spokePulses = phys.mePulses
                    .filter { it.isSpoke && it.toKey == spokeKey && it.delayMs <= 0f && it.t in 0.01f..0.99f }
                    .map { it.t }
                drawGeodesicWeft(
                    a = meProj,
                    b = dst,
                    project = ::project3D,
                    alpha = (if (isDark) 0.24f else 0.26f) * phys.meReveal * dst.node.appear,
                    dark = isDark,
                    drawFrac = spokeFrac,
                    pulses = spokePulses,
                    secondary = false,
                    width = 0.85f * density.density,
                    segments = 6,
                )
            }
        }

        // 5. Click-only SLERP silk arcs + synaptic pulses for a selected memory star
        val linkedSet = HashSet<String>()
        if (sel != null && sel != "me") {
            val src = projMap[sel]
            if (src != null) {
                val targets = linkedKeysFor(sel)
                linkedSet.addAll(targets)
                for (toKey in targets) {
                    val dst = projMap[toKey] ?: continue
                    val activePulses = phys.pulses
                        .filter { it.fromKey == sel && it.toKey == toKey && it.delayMs <= 0f && it.t in 0.01f..0.99f }
                        .map { it.t }
                    drawGeodesicWeft(
                        a = src,
                        b = dst,
                        project = ::project3D,
                        alpha = (if (isDark) 0.36f else 0.34f) * min(src.node.appear, dst.node.appear),
                        dark = isDark,
                        drawFrac = phys.linkWeave,
                        pulses = activePulses,
                        secondary = false,
                        width = 0.95f * density.density,
                        segments = 10,
                    )
                }
            }
            // Brief 2nd-degree echo arcs
            for (echo in phys.echoLinks) {
                val a = projMap[echo.fromKey] ?: continue
                val b = projMap[echo.toKey] ?: continue
                val p = (echo.lifeMs / echo.maxLifeMs).coerceIn(0f, 1f)
                drawGeodesicWeft(
                    a = a,
                    b = b,
                    project = ::project3D,
                    alpha = sin(p * PI.toFloat()) * (if (isDark) 0.22f else 0.20f),
                    dark = isDark,
                    drawFrac = smoothstep(0f, 0.30f, p),
                    secondary = true,
                    width = 0.65f * density.density,
                    segments = 8,
                )
            }
        }

        // 6. Depth-sorted Optical PSF Starlight Rendering (back to front)
        projectedList.sortBy { it.z }
        val pxScale = density.density
        for (pr in projectedList) {
            val n = pr.node
            val isSelected = sel == n.key
            val isLinked = linkedSet.contains(n.key)
            val depthAlpha = 0.30f + 0.70f * smoothstep(-1.15f, 0.95f, pr.z)
            val focusDim = when {
                sel == "me" -> if (n.isMe || !n.isDormant) 1f else 0.32f
                sel != null -> if (isSelected || isLinked) 1f else 0.28f
                q.isNotEmpty() -> if (pr.searchHit) 1f else 0.16f
                else -> 1f
            }
            val baseAlpha = when {
                n.isMe -> 0.96f
                n.isDormant -> 0.36f * depthAlpha
                else -> (0.48f + n.curS * 0.50f) * depthAlpha
            } * focusDim * n.appear

            // Organic breathing shimmer for active stars only (dormant boundary stars stay calm)
            val pulse = if (n.isActivePulsing && !n.isDormant) {
                val freq = 0.00075f + n.curS * 0.00085f
                0.5f + 0.5f * sin(tNow * freq * n.twinkleJitter + n.twinklePhase)
            } else 0f

            val baseR = when {
                n.isMe -> 3.0f
                n.pinned -> 2.45f
                n.isDormant -> 1.35f
                else -> 1.45f + n.curS * 1.05f
            } * pr.persp.coerceIn(0.72f, 1.45f) * pxScale * 0.95f

            drawOpticalStar(
                center = Offset(pr.sx, pr.sy),
                r = baseR,
                alpha = baseAlpha.coerceIn(0.02f, 1f),
                dark = isDark,
                pulse = pulse,
                warmth = if (n.isMe) 0.3f else n.recency,
                selected = isSelected,
                dim = n.isDormant && !isSelected,
                ripple = n.ripple,
                synapseRing = n.synapseRing,
                synapseExcite = n.synapseExcite,
            )
        }

        // 7. Clean borderless star labels (NO diagonal leader ticks!)
        val labelTargets = ArrayList<ProjectedStar>()
        if (sel != null) {
            projMap[sel]?.let { labelTargets += it }
            if (sel != "me") {
                linkedSet.mapNotNull { projMap[it] }
                    .sortedByDescending { it.z }
                    .take(5)
                    .forEach { labelTargets += it }
            }
        } else if (q.isNotEmpty()) {
            projectedList.filter { !it.node.isMe && it.searchHit && it.z > -0.25f }
                .sortedByDescending { it.z }
                .take(7)
                .forEach { labelTargets += it }
        } else {
            // Subtle quiet labels: center "我" + top 4 front-most bright stars so canvas stays breathable
            labelTargets += meProj
            projectedList.filter { !it.node.isMe && !it.node.isDormant && it.z > 0.25f }
                .sortedByDescending { (if (it.node.pinned) 1.5f else 0f) + it.z + it.node.curS }
                .take(4)
                .forEach { labelTargets += it }
        }

        val placedRects = ArrayList<FloatArray>()
        drawIntoCanvas { canvas ->
            val nc = canvas.nativeCanvas
            for (pr in labelTargets) {
                val n = pr.node
                val isPrimary = sel == n.key || (sel == null && n.isMe)
                val title = n.title.take(16)
                titlePaint.isFakeBoldText = isPrimary
                titlePaint.textSize = if (isPrimary) labelTextSizePx * 1.08f else labelTextSizePx * 0.92f
                val tw = titlePaint.measureText(title)
                val gap = 10f * pxScale
                val lx = if (pr.sx + gap + tw > w - 16f * pxScale) pr.sx - gap - tw else pr.sx + gap
                val ly = pr.sy + titlePaint.textSize * 0.34f
                val box = floatArrayOf(lx - 4f, ly - titlePaint.textSize, lx + tw + 4f, ly + (if (isPrimary) subLabelTextSizePx + 6f else 4f))

                // Prevent label overlaps unless primary selected star
                if (!isPrimary && placedRects.any { r ->
                        !(box[2] < r[0] || box[0] > r[2] || box[3] < r[1] || box[1] > r[3])
                    }
                ) continue
                placedRects += box

                val labelAlpha = when {
                    isPrimary -> 0.96f
                    sel != null -> 0.80f
                    else -> (0.58f + 0.32f * smoothstep(0.15f, 0.95f, pr.z)).coerceIn(0.45f, 0.88f)
                } * pr.node.appear

                titlePaint.color = if (isDark) {
                    Color(0xFFF1F5F9).copy(alpha = labelAlpha).toArgb()
                } else {
                    Color(0xFF0F172A).copy(alpha = labelAlpha).toArgb()
                }
                nc.drawText(title, lx, ly, titlePaint)

                if (isPrimary) {
                    val sub = if (n.isMe) {
                        if (sel == "me") "全部 ${nodes.count { !it.isDormant }} 条活跃记忆已织成圆球"
                        else "${nodes.size} 条记忆"
                    } else {
                        val pct = (n.curS * 100f).roundToInt()
                        val stage = if (n.pinned) "置顶保留" else "活跃 $pct%"
                        "${n.domain} · $stage"
                    }
                    subPaint.color = if (isDark) {
                        Color(0xFF94A3B8).copy(alpha = 0.82f * pr.node.appear).toArgb()
                    } else {
                        Color(0xFF64748B).copy(alpha = 0.86f * pr.node.appear).toArgb()
                    }
                    nc.drawText(sub, lx, ly + subLabelTextSizePx * 1.28f, subPaint)
                }
            }
        }
    }
}

private fun DrawScope.drawGeodesicWeft(
    a: ProjectedStar,
    b: ProjectedStar,
    project: (Float, Float, Float) -> Pair<Offset, Float>,
    alpha: Float,
    dark: Boolean,
    drawFrac: Float = 1f,
    pulses: List<Float> = emptyList(),
    secondary: Boolean = false,
    width: Float = 2f,
    segments: Int = 8,
) {
    if (alpha <= 0.004f || drawFrac <= 0.01f) return
    val f = clampf(drawFrac, 0f, 1f)
    val pts = ArrayList<Offset>(segments + 1)
    for (s in 0..segments) {
        val p3 = geodesicPoint3D(a, b, (s.toFloat() / segments) * f)
        pts += project(p3.x, p3.y, p3.z).first
    }
    if (pts.size < 2) return

    val hasFlow = pulses.isNotEmpty()
    val peakA = if (hasFlow) min(0.50f, alpha * 1.20f) else alpha
    val midA = peakA * (if (secondary) 0.56f else 0.66f)
    val baseColor = if (dark) {
        if (secondary) Color(0xFF94B9EB) else Color(0xFFCBE8FE)
    } else {
        if (secondary) Color(0xFF60A5FA) else Color(0xFF2563EB)
    }

    val path = Path().apply {
        moveTo(pts[0].x, pts[0].y)
        for (i in 1 until pts.size) lineTo(pts[i].x, pts[i].y)
    }
    val brush = Brush.linearGradient(
        0f to baseColor.copy(alpha = peakA.coerceIn(0f, 1f)),
        0.5f to baseColor.copy(alpha = midA.coerceIn(0f, 1f)),
        1f to baseColor.copy(alpha = (peakA * if (f < 1f) 0.85f else 0.96f).coerceIn(0f, 1f)),
        start = pts.first(),
        end = pts.last(),
    )
    drawPath(
        path = path,
        brush = brush,
        style = Stroke(width = width, cap = StrokeCap.Round, join = StrokeJoin.Round),
        blendMode = if (dark) BlendMode.Plus else BlendMode.SrcOver,
    )

    // Subtle synaptic light motes traveling along the geodesic silk arc
    if (hasFlow && alpha > 0.025f && f > 0.8f) {
        for (p in pulses) {
            val u = 0.5f - 0.5f * cos(p * PI.toFloat())
            val env = sin(u * PI.toFloat())
            val moteA = env * min(1f, alpha * 1.75f) * (if (dark) 0.68f else 0.55f)
            if (moteA <= 0.01f) continue

            val tailStart = max(0f, u - 0.16f)
            val steps = 5
            val tailColor = if (dark) Color(0xFFF0F9FF) else Color(0xFF2563EB)
            for (si in 0 until steps) {
                val t0 = tailStart + (u - tailStart) * (si.toFloat() / steps)
                val t1 = tailStart + (u - tailStart) * ((si + 1).toFloat() / steps)
                val p0 = project(
                    geodesicPoint3D(a, b, t0).x,
                    geodesicPoint3D(a, b, t0).y,
                    geodesicPoint3D(a, b, t0).z,
                ).first
                val p1 = project(
                    geodesicPoint3D(a, b, t1).x,
                    geodesicPoint3D(a, b, t1).y,
                    geodesicPoint3D(a, b, t1).z,
                ).first
                val segFrac = (si + 1).toFloat() / steps
                val segA = moteA * segFrac.pow(1.6f) * 0.72f
                drawLine(
                    color = tailColor.copy(alpha = segA.coerceIn(0f, 1f)),
                    start = p0,
                    end = p1,
                    strokeWidth = (1.1f + segFrac * 0.9f) * density,
                    cap = StrokeCap.Round,
                    blendMode = if (dark) BlendMode.Plus else BlendMode.SrcOver,
                )
            }

            val h3 = geodesicPoint3D(a, b, u)
            val head = project(h3.x, h3.y, h3.z).first
            val headR = 4.6f * density
            val headBrush = if (dark) {
                Brush.radialGradient(
                    0f to Color.White.copy(alpha = moteA.coerceIn(0f, 1f)),
                    0.45f to Color(0xFFBAE6FD).copy(alpha = (moteA * 0.45f).coerceIn(0f, 1f)),
                    1f to Color.Transparent,
                    center = head,
                    radius = headR,
                )
            } else {
                Brush.radialGradient(
                    0f to Color.White.copy(alpha = min(1f, moteA * 1.2f)),
                    0.32f to Color(0xFF38BDF8).copy(alpha = moteA.coerceIn(0f, 1f)),
                    0.68f to Color(0xFF2563EB).copy(alpha = (moteA * 0.40f).coerceIn(0f, 1f)),
                    1f to Color.Transparent,
                    center = head,
                    radius = headR,
                )
            }
            drawCircle(
                brush = headBrush,
                radius = headR,
                center = head,
                blendMode = if (dark) BlendMode.Plus else BlendMode.SrcOver,
            )
        }
    }
}

private fun DrawScope.drawOpticalStar(
    center: Offset,
    r: Float,
    alpha: Float,
    dark: Boolean,
    pulse: Float,
    warmth: Float,
    selected: Boolean,
    dim: Boolean,
    ripple: Float,
    synapseRing: Float,
    synapseExcite: Float,
) {
    val focusEnergy = max(if (selected) 0.92f else 0f, synapseExcite * 0.95f)
    val coreR = min(3.2f * density, r * if (dim) 0.85f else (0.78f + pulse * 0.08f + focusEnergy * 0.14f))

    // Feathered volumetric arrival/click light wave (zero stiff 1px rings!)
    val waveT = if (synapseRing > 0.015f) synapseRing else ripple
    if (waveT in 0.015f..0.98f) {
        val isSyn = synapseRing > 0.015f
        val easeOut = 1f - (1f - waveT).pow(2.2f)
        val fade = sin(waveT * PI.toFloat()) * (1f - waveT * 0.55f)
        val outerWaveR = coreR * 2.2f + easeOut * (if (isSyn) 20f else 24f) * density
        val bandInner = max(0f, 1f - if (isSyn) 0.52f else 0.45f)
        val peakPos = (bandInner + 1f) * 0.5f
        val wA = fade * if (dark) (if (isSyn) 0.25f else 0.28f) else (if (isSyn) 0.22f else 0.25f)
        if (wA > 0.004f && outerWaveR > 1f) {
            val waveColor = if (dark) Color(0xFFE2F0FF) else Color(0xFF38BDF8)
            drawCircle(
                brush = Brush.radialGradient(
                    0f to Color.Transparent,
                    bandInner to Color.Transparent,
                    peakPos to waveColor.copy(alpha = wA.coerceIn(0f, 1f)),
                    1f to Color.Transparent,
                    center = center,
                    radius = outerWaveR,
                ),
                radius = outerWaveR,
                center = center,
                blendMode = if (dark) BlendMode.Plus else BlendMode.SrcOver,
            )
        }
    }

    if (dark) {
        // Deep Space: Additive Exponential Optical PSF (crystal white -> ice-blue #A5CCFC)
        val bloomR = if (dim) coreR * 3.4f else coreR * (5.2f + pulse * 1.8f + focusEnergy * 4.2f)
        val brush = if (dim) {
            Brush.radialGradient(
                0.00f to Color(0xFFB4C2D4).copy(alpha = (alpha * 0.85f).coerceIn(0f, 1f)),
                0.24f to Color(0xFF8294AC).copy(alpha = (alpha * 0.34f).coerceIn(0f, 1f)),
                0.58f to Color(0xFF5E708A).copy(alpha = (alpha * 0.08f).coerceIn(0f, 1f)),
                1.00f to Color.Transparent,
                center = center,
                radius = bloomR.coerceAtLeast(1f),
            )
        } else {
            val a = alpha.coerceIn(0f, 1f)
            val hot = min(1f, 0.88f + pulse * 0.12f + focusEnergy * 0.15f)
            val haloBoost = 0.74f + pulse * 0.28f + focusEnergy * 0.48f
            val innerCol = if (warmth > 0.65f) Color(0xFFFFFAF2) else Color(0xFFF4F9FF)
            val midCol = if (warmth > 0.65f) Color(0xFFEEECE6) else Color(0xFFD4E8FF)
            val outerCol = Color(0xFFA5CCFC)
            Brush.radialGradient(
                0.00f to Color.White.copy(alpha = (a * hot).coerceIn(0f, 1f)),
                0.09f to innerCol.copy(alpha = (a * 0.86f).coerceIn(0f, 1f)),
                0.20f to midCol.copy(alpha = min(1f, a * 0.44f * haloBoost)),
                0.36f to outerCol.copy(alpha = min(1f, a * 0.18f * haloBoost)),
                0.58f to outerCol.copy(alpha = min(1f, a * 0.06f * haloBoost)),
                0.82f to outerCol.copy(alpha = min(1f, a * 0.015f * haloBoost)),
                1.00f to Color.Transparent,
                center = center,
                radius = bloomR.coerceAtLeast(1f),
            )
        }
        drawCircle(brush = brush, radius = bloomR.coerceAtLeast(1f), center = center, blendMode = BlendMode.Plus)
        if (!dim) {
            drawCircle(
                color = Color.White.copy(alpha = min(1f, alpha * (0.85f + focusEnergy * 0.15f))),
                radius = max(0.85f * density, coreR * 0.56f),
                center = center,
                blendMode = BlendMode.Plus,
            )
        }
    } else {
        // Pure White: Luminous M-Weft Aurora Blue-Cyan star pearls + gamma-lifted contrast + #F0F9FF core
        val a = min(1f, max(0.01f, alpha).pow(0.58f))
        val bloomR = if (dim) coreR * 3.1f else coreR * (5.2f + pulse * 1.7f + focusEnergy * 3.8f)
        val brush = if (dim) {
            Brush.radialGradient(
                0.00f to Color(0xFF64748B).copy(alpha = (a * 0.84f).coerceIn(0f, 1f)),
                0.28f to Color(0xFF94A3B8).copy(alpha = (a * 0.34f).coerceIn(0f, 1f)),
                1.00f to Color.Transparent,
                center = center,
                radius = bloomR.coerceAtLeast(1f),
            )
        } else {
            val haloBoost = 0.85f + pulse * 0.28f + focusEnergy * 0.45f
            val coreCol = if (warmth > 0.65f) Color(0xFF0284C7) else Color(0xFF1D4ED8)
            val midCol = if (warmth > 0.65f) Color(0xFF0EA5E9) else Color(0xFF3B82F6)
            val outerCol = if (warmth > 0.65f) Color(0xFF38BDF8) else Color(0xFF60A5FA)
            Brush.radialGradient(
                0.00f to coreCol.copy(alpha = a),
                0.18f to coreCol.copy(alpha = min(1f, a * 0.88f)),
                0.32f to midCol.copy(alpha = min(0.75f, a * 0.44f * haloBoost)),
                0.54f to outerCol.copy(alpha = min(0.42f, a * 0.17f * haloBoost)),
                0.80f to outerCol.copy(alpha = min(0.14f, a * 0.045f * haloBoost)),
                1.00f to Color.Transparent,
                center = center,
                radius = bloomR.coerceAtLeast(1f),
            )
        }
        drawCircle(brush = brush, radius = bloomR.coerceAtLeast(1f), center = center)
        if (!dim && a > 0.45f) {
            drawCircle(
                color = Color(0xFFF0F9FF).copy(alpha = min(1f, a * (0.76f + pulse * 0.20f + focusEnergy * 0.24f))),
                radius = max(0.65f * density, coreR * 0.36f),
                center = center,
            )
        }
    }
}
