package com.memoweft.weftmate.mobile.core

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.runtime.mutableStateListOf
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

data class CapturedNotification(
    val id: String,
    val packageName: String,
    val appName: String,
    val title: String,
    val text: String,
    val timestampMs: Long,
    val timeText: String,
    val category: String, // "otp" | "delivery" | "chat" | "general"
    val extractedOtp: String = "",
) {
    fun toJson(): JSONObject = JSONObject()
        .put("id", id)
        .put("packageName", packageName)
        .put("appName", appName)
        .put("title", title)
        .put("text", text)
        .put("timestampMs", timestampMs)
        .put("timeText", timeText)
        .put("category", category)
        .put("extractedOtp", extractedOtp)

    companion object {
        fun fromJson(obj: JSONObject): CapturedNotification = CapturedNotification(
            id = obj.optString("id"),
            packageName = obj.optString("packageName"),
            appName = obj.optString("appName"),
            title = obj.optString("title"),
            text = obj.optString("text"),
            timestampMs = obj.optLong("timestampMs"),
            timeText = obj.optString("timeText"),
            category = obj.optString("category", "general"),
            extractedOtp = obj.optString("extractedOtp"),
        )
    }
}

/**
 * Privacy-first on-device ring buffer for captured system notifications.
 * Extracts OTP verification codes, delivery updates, and chat highlights locally.
 */
object NotificationVault {
    private const val MAX_ITEMS = 100
    private val lock = Any()
    private val timeFmt = SimpleDateFormat("MM-dd HH:mm", Locale.US)
    @Volatile
    private var vaultFile: File? = null

    val items = mutableStateListOf<CapturedNotification>()

    private val otpKeywordRegex = Regex("(验证码|校验码|动态码|确认码|安全码|口令|code|otp|pin|passcode)", RegexOption.IGNORE_CASE)
    private val otpDigitsRegex = Regex("(?<!\\d)(\\d{4,8})(?!\\d)")
    private val deliveryKeywordRegex = Regex("(快递|包裹|驿站|丰巢|取件码|派送|签收|顺丰|菜鸟|京东物流|中通|圆通|韵达|申通|极兔)")
    private val chatPackages = setOf(
        "com.tencent.mm",
        "com.tencent.mobileqq",
        "com.alibaba.android.rimet",
        "com.ss.android.lark",
        "com.tencent.wework",
        "org.telegram.messenger",
        "com.whatsapp",
    )

    fun init(context: Context) {
        val file = File(context.applicationContext.filesDir, "notifications-vault.json")
        vaultFile = file
        synchronized(lock) {
            if (items.isEmpty() && file.isFile) {
                runCatching {
                    val arr = JSONArray(file.readText(Charsets.UTF_8))
                    for (i in 0 until arr.length()) {
                        val obj = arr.optJSONObject(i) ?: continue
                        items.add(CapturedNotification.fromJson(obj))
                    }
                }
            }
        }
    }

    fun extractVerificationCode(title: String, text: String): String {
        val full = "$title $text"
        if (!otpKeywordRegex.containsMatchIn(full)) return ""
        val kwMatch = otpKeywordRegex.find(full) ?: return ""
        val after = full.substring(kwMatch.range.first)
        val afterCode = otpDigitsRegex.find(after)?.groupValues?.getOrNull(1)
        if (!afterCode.isNullOrBlank()) return afterCode
        return otpDigitsRegex.find(full)?.groupValues?.getOrNull(1).orEmpty()
    }

    fun classify(packageName: String, title: String, text: String, otp: String): String = when {
        otp.isNotEmpty() -> "otp"
        deliveryKeywordRegex.containsMatchIn("$title $text") -> "delivery"
        packageName in chatPackages -> "chat"
        else -> "general"
    }

    fun record(
        context: Context,
        packageName: String,
        appName: String,
        title: String,
        text: String,
        timestampMs: Long = System.currentTimeMillis(),
    ) {
        val cleanTitle = title.trim().take(120)
        val cleanText = text.trim().take(400)
        if (cleanTitle.isEmpty() && cleanText.isEmpty()) return

        val otp = extractVerificationCode(cleanTitle, cleanText)
        val category = classify(packageName, cleanTitle, cleanText, otp)
        val timeText = synchronized(lock) { timeFmt.format(Date(timestampMs)) }
        val entry = CapturedNotification(
            id = "$packageName:$timestampMs:${cleanText.hashCode()}",
            packageName = packageName,
            appName = appName.ifBlank { packageName },
            title = cleanTitle,
            text = cleanText,
            timestampMs = timestampMs,
            timeText = timeText,
            category = category,
            extractedOtp = otp,
        )

        synchronized(lock) {
            // Avoid exact back-to-back duplicates from notification updates
            val recentDup = items.firstOrNull()?.let {
                it.packageName == entry.packageName &&
                    it.title == entry.title &&
                    it.text == entry.text &&
                    (entry.timestampMs - it.timestampMs) < 15_000L
            } == true
            if (recentDup) return
            items.add(0, entry)
            while (items.size > MAX_ITEMS) items.removeAt(items.lastIndex)
            persistLocked()
        }

        if (otp.isNotEmpty()) {
            RuntimeLog.i("Notify", "识别到验证码 $otp (来自 ${entry.appName})")
            if (AppPreferences(context).autoCopyOtpEnabled()) {
                runCatching {
                    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    cm.setPrimaryClip(ClipData.newPlainText("M-Weft 验证码", otp))
                    RuntimeLog.i("Notify", "已自动复制验证码 $otp 到剪贴板")
                }
            }
        }
    }

    fun latestOtp(maxAgeMs: Long = 15 * 60_000L): CapturedNotification? {
        val cutoff = System.currentTimeMillis() - maxAgeMs
        return synchronized(lock) {
            items.firstOrNull { it.extractedOtp.isNotEmpty() && it.timestampMs >= cutoff }
        }
    }

    fun query(query: String = "", category: String = "", limit: Int = 20): List<CapturedNotification> {
        val q = query.trim().lowercase(Locale.ROOT)
        val cat = category.trim().lowercase(Locale.ROOT)
        return synchronized(lock) {
            items.filter { item ->
                (cat.isEmpty() || item.category == cat) &&
                    (q.isEmpty() || item.appName.lowercase(Locale.ROOT).contains(q) ||
                        item.title.lowercase(Locale.ROOT).contains(q) ||
                        item.text.lowercase(Locale.ROOT).contains(q))
            }.take(limit.coerceIn(1, 50))
        }
    }

    fun clear() {
        synchronized(lock) {
            items.clear()
            persistLocked()
        }
    }

    private fun persistLocked() {
        val file = vaultFile ?: return
        runCatching {
            val arr = JSONArray()
            items.forEach { arr.put(it.toJson()) }
            file.writeText(arr.toString(), Charsets.UTF_8)
        }
    }
}
