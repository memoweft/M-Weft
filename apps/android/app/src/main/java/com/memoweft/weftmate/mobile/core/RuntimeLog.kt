package com.memoweft.weftmate.mobile.core

import android.content.Context
import androidx.compose.runtime.mutableStateListOf
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

enum class LogLevel(val label: String) {
    INFO("信息"),
    WARN("警告"),
    ERROR("错误"),
}

data class RuntimeLogEntry(
    val id: Long,
    val timestampMs: Long,
    val timeText: String,
    val level: LogLevel,
    val tag: String,
    val message: String,
)

/**
 * Lightweight in-app runtime log ring buffer + file tail for debugging
 * background execution, Root/Shizuku, self-update, sync, and cloud APIs on-device.
 */
object RuntimeLog {
    private const val MAX_ENTRIES = 400
    private val lock = Any()
    private val timeFmt = SimpleDateFormat("HH:mm:ss.SSS", Locale.US)
    private var nextId = 1L
    @Volatile
    private var logFile: File? = null

    val entries = mutableStateListOf<RuntimeLogEntry>()

    fun init(context: Context) {
        val file = File(context.applicationContext.filesDir, "runtime-log.txt")
        logFile = file
        synchronized(lock) {
            if (entries.isEmpty() && file.isFile) {
                runCatching {
                    val lines = file.readLines(Charsets.UTF_8).takeLast(120)
                    for (line in lines) {
                        val parts = line.split(" | ", limit = 4)
                        if (parts.size == 4) {
                            val level = when (parts[1]) {
                                "WARN" -> LogLevel.WARN
                                "ERROR" -> LogLevel.ERROR
                                else -> LogLevel.INFO
                            }
                            entries.add(
                                RuntimeLogEntry(
                                    id = nextId++,
                                    timestampMs = System.currentTimeMillis(),
                                    timeText = parts[0],
                                    level = level,
                                    tag = parts[2],
                                    message = parts[3],
                                ),
                            )
                        }
                    }
                }
            }
        }
    }

    fun i(tag: String, message: String) = append(LogLevel.INFO, tag, message)
    fun w(tag: String, message: String) = append(LogLevel.WARN, tag, message)
    fun e(tag: String, message: String, error: Throwable? = null) {
        val suffix = error?.let { " (${it.javaClass.simpleName}: ${it.message.orEmpty().take(180)})" }.orEmpty()
        append(LogLevel.ERROR, tag, message + suffix)
    }

    private fun append(level: LogLevel, tag: String, rawMessage: String) {
        val now = System.currentTimeMillis()
        val timeText = synchronized(lock) { timeFmt.format(Date(now)) }
        val cleanMsg = rawMessage.replace('\n', ' ').replace('\r', ' ').take(400)
        val entry = synchronized(lock) {
            val item = RuntimeLogEntry(
                id = nextId++,
                timestampMs = now,
                timeText = timeText,
                level = level,
                tag = tag.take(24),
                message = cleanMsg,
            )
            entries.add(item)
            while (entries.size > MAX_ENTRIES) {
                entries.removeAt(0)
            }
            item
        }
        val file = logFile ?: return
        runCatching {
            file.appendText("${entry.timeText} | ${entry.level.name} | ${entry.tag} | ${entry.message}\n", Charsets.UTF_8)
            if (file.length() > 256 * 1024L) {
                val tail = file.readLines(Charsets.UTF_8).takeLast(200)
                file.writeText(tail.joinToString("\n") + "\n", Charsets.UTF_8)
            }
        }
    }

    fun clear() {
        synchronized(lock) { entries.clear() }
        runCatching { logFile?.writeText("", Charsets.UTF_8) }
    }

    fun exportText(filter: LogLevel? = null): String {
        val snapshot = synchronized(lock) {
            if (filter == null) entries.toList() else entries.filter { it.level == filter }
        }
        return snapshot.joinToString("\n") {
            "${it.timeText} [${it.level.name}] ${it.tag}: ${it.message}"
        }
    }
}
