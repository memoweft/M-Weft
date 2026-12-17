package com.memoweft.weftmate.mobile.core

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.Locale

data class PhoneDslAction(
    val cmd: String,
    val args: JSONObject,
    val rawLine: String,
)

/**
 * Native Kotlin single-line streaming GUI DSL parser + incremental line buffer + durable path cache.
 * Mirrors M-Weft's embedded Windows desktop-pilot DSL for fast sub-second streaming phone execution.
 */
object PhonePilotDsl {
    private val reClickId = Regex("""^click_id\s+(\d+)$""")
    private val reLongPressId = Regex("""^(?:long_press_id|rclick_id)\s+(\d+)$""")
    private val reTypeId = Regex("""^type_id\s+(\d+)\s+"((?:[^"\\]|\\.)*)"$""")
    private val reTypeIdLoose = Regex("""^type_id\s+(\d+)\s+"(.*)"$""")
    private val reTypeFocused = Regex("""^type\s+"((?:[^"\\]|\\.)*)"$""")
    private val reTypeLoose = Regex("""^type\s+"(.*)"$""")
    private val reTap = Regex("""^tap\s+[\[(]?([0-9]*\.?[0-9]+)[,\s]+([0-9]*\.?[0-9]+)[\])]?$""")
    private val reScroll = Regex("""^scroll\s+(up|down)(?:\s+(\d+))?$""", RegexOption.IGNORE_CASE)
    private val reSwipe = Regex("""^swipe\s+([0-9]*\.?[0-9]+)\s+([0-9]*\.?[0-9]+)\s+([0-9]*\.?[0-9]+)\s+([0-9]*\.?[0-9]+)\s+(\d+)$""")
    private val reKey = Regex("""^key\s+([A-Za-z0-9_]+)$""")
    private val reOpenApp = Regex("""^open_app\s+"((?:[^"\\]|\\.)*)"$""")
    private val reWait = Regex("""^wait\s+(\d+)$""")
    private val reWaitChange = Regex("""^wait_change(?:\s+(\d+))?$""")
    private val reVision = Regex("""^vision$""")
    private val reDone = Regex("""^done(?:\s+"((?:[^"\\]|\\.)*)")?$""")
    private val reAskHuman = Regex("""^ask_human(?:\s+"((?:[^"\\]|\\.)*)")?$""")
    private val reQuotedLoose = Regex("""^(done|ask_human|open_app)\s+"(.*)"$""")

    private fun unescape(raw: String): String = raw
        .replace("\\\"", "\"")
        .replace("\\n", "\n")
        .replace("\\t", "\t")
        .replace("\\\\", "\\")

    private fun clamp01(v: Double): Double = v.coerceIn(0.0, 1.0)

    fun parseLine(line: String): PhoneDslAction? {
        var s = line.trim()
        if (s.isEmpty() || s.startsWith("```") || s.startsWith("#") || s.startsWith("//")) return null
        s = s.replace(Regex("""^(?:[-*•]\s+|\d+\.\s+)"""), "").trim()
        if (s.isEmpty()) return null

        reClickId.matchEntire(s)?.let { m ->
            val id = m.groupValues[1].toInt()
            if (id <= 0) throw IllegalArgumentException("id must be >= 1")
            return PhoneDslAction("click_id", JSONObject().put("id", id), s)
        }
        reLongPressId.matchEntire(s)?.let { m ->
            val id = m.groupValues[1].toInt()
            if (id <= 0) throw IllegalArgumentException("id must be >= 1")
            return PhoneDslAction("long_press_id", JSONObject().put("id", id), s)
        }
        reTypeId.matchEntire(s)?.let { m ->
            val id = m.groupValues[1].toInt()
            return PhoneDslAction("type_id", JSONObject().put("id", id).put("text", unescape(m.groupValues[2])), s)
        }
        reTypeIdLoose.matchEntire(s)?.let { m ->
            val id = m.groupValues[1].toInt()
            return PhoneDslAction("type_id", JSONObject().put("id", id).put("text", m.groupValues[2]), s)
        }
        reTypeFocused.matchEntire(s)?.let { m ->
            return PhoneDslAction("type", JSONObject().put("text", unescape(m.groupValues[1])), s)
        }
        reTypeLoose.matchEntire(s)?.let { m ->
            return PhoneDslAction("type", JSONObject().put("text", m.groupValues[1]), s)
        }
        reTap.matchEntire(s)?.let { m ->
            val x = clamp01(m.groupValues[1].toDouble())
            val y = clamp01(m.groupValues[2].toDouble())
            return PhoneDslAction("tap", JSONObject().put("x", x).put("y", y), s)
        }
        reScroll.matchEntire(s)?.let { m ->
            val dir = m.groupValues[1].lowercase(Locale.ROOT)
            val steps = (m.groupValues[2].toIntOrNull() ?: 3).coerceIn(1, 10)
            return PhoneDslAction("scroll", JSONObject().put("direction", dir).put("steps", steps), s)
        }
        reSwipe.matchEntire(s)?.let { m ->
            return PhoneDslAction(
                "swipe",
                JSONObject()
                    .put("x1", clamp01(m.groupValues[1].toDouble()))
                    .put("y1", clamp01(m.groupValues[2].toDouble()))
                    .put("x2", clamp01(m.groupValues[3].toDouble()))
                    .put("y2", clamp01(m.groupValues[4].toDouble()))
                    .put("ms", m.groupValues[5].toInt().coerceIn(100, 2500)),
                s,
            )
        }
        reKey.matchEntire(s)?.let { m ->
            val k = m.groupValues[1].lowercase(Locale.ROOT)
            val mapped = when (k) {
                "back", "esc", "escape" -> "back"
                "home" -> "home"
                "recents", "overview" -> "recents"
                "enter" -> "enter"
                else -> throw IllegalArgumentException("unsupported key: $k")
            }
            return PhoneDslAction("key", JSONObject().put("key", mapped), s)
        }
        reOpenApp.matchEntire(s)?.let { m ->
            return PhoneDslAction("open_app", JSONObject().put("target", unescape(m.groupValues[1])), s)
        }
        reWait.matchEntire(s)?.let { m ->
            val ms = m.groupValues[1].toLong().coerceIn(200L, 300_000L)
            return PhoneDslAction("wait", JSONObject().put("ms", ms), s)
        }
        reWaitChange.matchEntire(s)?.let { m ->
            val ms = (m.groupValues[1].toLongOrNull() ?: 12_000L).coerceIn(1_000L, 300_000L)
            return PhoneDslAction("wait_change", JSONObject().put("timeoutMs", ms), s)
        }
        if (reVision.matches(s)) {
            return PhoneDslAction("vision", JSONObject(), s)
        }
        reDone.matchEntire(s)?.let { m ->
            val msg = m.groupValues[1].takeIf { it.isNotEmpty() }?.let(::unescape) ?: "任务已完成"
            return PhoneDslAction("done", JSONObject().put("msg", msg), s)
        }
        reAskHuman.matchEntire(s)?.let { m ->
            val msg = m.groupValues[1].takeIf { it.isNotEmpty() }?.let(::unescape) ?: "需要你确认或接管"
            return PhoneDslAction("ask_human", JSONObject().put("msg", msg), s)
        }
        reQuotedLoose.matchEntire(s)?.let { m ->
            val cmd = m.groupValues[1]
            val txt = m.groupValues[2]
            return if (cmd == "open_app") {
                PhoneDslAction("open_app", JSONObject().put("target", txt), s)
            } else {
                PhoneDslAction(cmd, JSONObject().put("msg", txt), s)
            }
        }
        throw IllegalArgumentException("unrecognized DSL: $s")
    }
}

/** Incremental streaming line buffer that strips <think>...</think> blocks and yields complete lines immediately. */
class PhoneLineStreamBuffer {
    private val buf = StringBuilder()
    private var inThink = false

    fun feed(delta: String): List<String> {
        if (delta.isEmpty()) return emptyList()
        buf.append(delta)
        val out = mutableListOf<String>()
        while (true) {
            if (inThink) {
                val endIdx = buf.indexOf("</think>")
                if (endIdx < 0) break
                buf.delete(0, endIdx + 8)
                inThink = false
                continue
            }
            val thinkIdx = buf.indexOf("<think>")
            val nlIdx = buf.indexOf("\n")
            if (thinkIdx >= 0 && (nlIdx < 0 || thinkIdx < nlIdx)) {
                val before = buf.substring(0, thinkIdx).trim()
                if (before.isNotEmpty()) out += before
                buf.delete(0, thinkIdx + 7)
                inThink = true
                continue
            }
            if (nlIdx < 0) break
            val line = buf.substring(0, nlIdx).trim()
            buf.delete(0, nlIdx + 1)
            if (line.isNotEmpty()) out += line
        }
        return out
    }

    fun flush(): List<String> {
        if (inThink) {
            buf.setLength(0)
            inThink = false
            return emptyList()
        }
        val rem = buf.toString().trim()
        buf.setLength(0)
        return if (rem.isEmpty()) emptyList() else listOf(rem)
    }
}

/** Durable on-device path cache for 0ms / 0-token repeated phone UI actions. */
class PhoneActionCache(private val file: File? = null) {
    private data class Entry(
        val key: String,
        val actions: List<String>,
        var hits: Int = 0,
        var failCount: Int = 0,
        var updatedAt: Long = System.currentTimeMillis(),
    )

    private val lock = Any()
    private val entries = LinkedHashMap<String, Entry>()

    init {
        if (file != null) load()
    }

    private fun keyFor(pkg: String, pageSig: String, goal: String): String {
        val normGoal = goal.trim().lowercase(Locale.ROOT).replace(Regex("\\s+"), " ")
        val digest = MessageDigest.getInstance("SHA-256")
            .digest("$pkg|$pageSig|$normGoal".toByteArray(Charsets.UTF_8))
        return digest.take(16).joinToString("") { "%02x".format(it) }
    }

    private fun load() {
        synchronized(lock) {
            val f = file ?: return
            if (!f.isFile) return
            runCatching {
                val root = JSONObject(f.readText(Charsets.UTF_8))
                val arr = root.optJSONArray("items") ?: return
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val key = obj.optString("key")
                    val actsArr = obj.optJSONArray("actions") ?: continue
                    val acts = (0 until actsArr.length()).mapNotNull { idx -> actsArr.optString(idx).takeIf { it.isNotBlank() } }
                    if (key.isNotEmpty() && acts.isNotEmpty()) {
                        entries[key] = Entry(
                            key = key,
                            actions = acts,
                            hits = obj.optInt("hits", 0),
                            failCount = obj.optInt("failCount", 0),
                            updatedAt = obj.optLong("updatedAt", System.currentTimeMillis()),
                        )
                    }
                }
            }
        }
    }

    private fun save() {
        val f = file ?: return
        runCatching {
            val arr = JSONArray()
            entries.values.sortedByDescending { it.updatedAt }.take(400).forEach { e ->
                val acts = JSONArray()
                e.actions.forEach { acts.put(it) }
                arr.put(
                    JSONObject()
                        .put("key", e.key)
                        .put("actions", acts)
                        .put("hits", e.hits)
                        .put("failCount", e.failCount)
                        .put("updatedAt", e.updatedAt),
                )
            }
            val tmp = File(f.parentFile, "${f.name}.tmp")
            tmp.writeText(JSONObject().put("schemaVersion", 1).put("items", arr).toString(), Charsets.UTF_8)
            tmp.renameTo(f)
        }
    }

    fun lookup(pkg: String, pageSig: String, goal: String): List<String>? {
        if (pageSig.isBlank() || goal.isBlank()) return null
        synchronized(lock) {
            val entry = entries[keyFor(pkg, pageSig, goal)] ?: return null
            if (entry.failCount >= 2) return null
            entry.hits += 1
            entry.updatedAt = System.currentTimeMillis()
            return entry.actions.toList()
        }
    }

    fun recordSuccess(pkg: String, pageSig: String, goal: String, actions: List<String>) {
        if (pageSig.isBlank() || goal.isBlank()) return
        val clean = actions.map { it.trim() }.filter {
            it.isNotEmpty() && !it.startsWith("done") && !it.startsWith("ask_human") && !it.startsWith("vision")
        }
        if (clean.isEmpty()) return
        synchronized(lock) {
            val k = keyFor(pkg, pageSig, goal)
            val prev = entries[k]
            entries[k] = Entry(key = k, actions = clean, hits = prev?.hits ?: 0, failCount = 0, updatedAt = System.currentTimeMillis())
            save()
        }
    }

    fun recordFailure(pkg: String, pageSig: String, goal: String) {
        if (pageSig.isBlank() || goal.isBlank()) return
        synchronized(lock) {
            val k = keyFor(pkg, pageSig, goal)
            val entry = entries[k] ?: return
            entry.failCount += 1
            if (entry.failCount >= 2) entries.remove(k)
            save()
        }
    }
}
