package com.memoweft.weftmate.mobile.core

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

data class EdgeVoiceSpeaker(
    val id: String,
    val shortName: String,
    val label: String,
    val description: String = "",
    val rate: String = "+3%",
    val pitch: String = "+0Hz",
)

val EDGE_VOICE_SPEAKERS = listOf(
    EdgeVoiceSpeaker("hsiaochen-warm", "zh-TW-HsiaoChenNeural", "晓臻 · 治愈温柔", "语气柔和自然、亲切温暖，听感轻柔细腻（推荐）", rate = "-2%", pitch = "+0Hz"),
    EdgeVoiceSpeaker("xiaoxiao-warm", "zh-CN-XiaoxiaoNeural", "晓晓 · 温暖陪伴", "标准普通话温暖细腻女声，适合日常倾听与对话", rate = "+0%", pitch = "+0Hz"),
    EdgeVoiceSpeaker("xiaoyi-lively", "zh-CN-XiaoyiNeural", "晓伊 · 灵动少女", "轻快明亮 · 口语语气自然", rate = "+0%", pitch = "+2Hz"),
    EdgeVoiceSpeaker("hsiaoyu-calm", "zh-TW-HsiaoYuNeural", "晓雨 · 轻柔舒缓", "清澈温润 · 适合晚间与轻松闲聊", rate = "-4%", pitch = "-1Hz"),
    EdgeVoiceSpeaker("xiaoxiao-calm", "zh-CN-XiaoxiaoNeural", "晓晓 · 深夜静谧", "放缓语速 · 温暖静谧陪伴", rate = "-6%", pitch = "-2Hz"),
)

internal fun normalizeEdgeVoiceKey(raw: String): String = when (raw.trim()) {
    "", "xiaoyi-soft", "xiaochen-warm", "xiaoshuang-sweet",
    "zh-CN-XiaochenMultilingualNeural", "zh-CN-XiaoshuangNeural",
    -> EDGE_VOICE_SPEAKERS.first().id
    "zh-CN-XiaoxiaoMultilingualNeural" -> "xiaoxiao-warm"
    else -> raw.trim()
}

/**
 * Pure-Kotlin Microsoft Edge Neural TTS client (Sec-MS-GEC v2 + automatic clock-skew correction).
 * Produces natural human-like Chinese/English speech when online; callers fall back to local
 * offline Kokoro TTS whenever network is unavailable or synthesis fails.
 */
object EdgeTtsClient {
    private const val BASE_URL = "speech.platform.bing.com/consumer/speech/synthesize/readaloud"
    private const val TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4"
    private const val CHROMIUM_FULL_VERSION = "143.0.3650.75"
    private const val CHROMIUM_MAJOR = "143"
    private const val SEC_MS_GEC_VERSION = "2-$CHROMIUM_FULL_VERSION"
    private const val WIN_EPOCH = 11644473600.0
    private const val U32 = 0xFFFFFFFFL

    @Volatile
    private var clockSkewSeconds: Double = 0.0

    private val random = SecureRandom()
    private val activeSockets = CopyOnWriteArraySet<WebSocket>()

    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .writeTimeout(6, TimeUnit.SECONDS)
            .build()
    }

    fun cancelActive() {
        val snapshot = activeSockets.toList()
        activeSockets.clear()
        for (ws in snapshot) {
            runCatching { ws.cancel() }
        }
    }

    /**
     * Synthesizes [text] into raw 24kHz 48kbps mono MP3 bytes.
     * Returns null if offline, cancelled, or upstream rejects after clock-skew retry.
     */
    fun synthesizeMp3(
        text: String,
        voiceShortName: String = EDGE_VOICE_SPEAKERS.first().id,
        rate: String? = null,
        pitch: String? = null,
        isCancelled: () -> Boolean = { false },
    ): ByteArray? {
        val clean = text.trim()
        if (clean.isEmpty() || isCancelled()) return null
        val normalizedKey = normalizeEdgeVoiceKey(voiceShortName)
        val preset = EDGE_VOICE_SPEAKERS.firstOrNull { it.id == normalizedKey || it.shortName == normalizedKey }
        val resolvedVoice = preset?.shortName ?: normalizedKey
        val effectiveRate = rate ?: preset?.rate ?: "+0%"
        val effectivePitch = pitch ?: preset?.pitch ?: "+0Hz"
        val first = attemptSynthesize(clean, resolvedVoice, effectiveRate, effectivePitch, isCancelled)
        if (first.audio != null) return first.audio
        if (first.httpStatus == 403 && first.serverDate != null && !isCancelled()) {
            adjustClockSkewFromHttpDate(first.serverDate)
            val retried = attemptSynthesize(clean, resolvedVoice, effectiveRate, effectivePitch, isCancelled).audio
            if (retried != null) return retried
        }
        if (resolvedVoice != "zh-CN-XiaoxiaoNeural" && !isCancelled()) {
            return attemptSynthesize(clean, "zh-CN-XiaoxiaoNeural", "+0%", "+0Hz", isCancelled).audio
        }
        return null
    }

    private data class SynthResult(
        val audio: ByteArray? = null,
        val httpStatus: Int = 0,
        val serverDate: String? = null,
    )

    private fun attemptSynthesize(
        text: String,
        voiceShortName: String,
        rate: String,
        pitch: String,
        isCancelled: () -> Boolean,
    ): SynthResult {
        val connId = UUID.randomUUID().toString().replace("-", "")
        val gec = generateSecMsGecV2()
        val url = "wss://$BASE_URL/edge/v1?TrustedClientToken=$TRUSTED_CLIENT_TOKEN" +
            "&ConnectionId=$connId&Sec-MS-GEC=$gec&Sec-MS-GEC-Version=$SEC_MS_GEC_VERSION"
        val muid = randomHex(16)
        val ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/$CHROMIUM_MAJOR.0.0.0 Safari/537.36 Edg/$CHROMIUM_MAJOR.0.0.0"

        val req = Request.Builder()
            .url(url)
            .header("Pragma", "no-cache")
            .header("Cache-Control", "no-cache")
            .header("Origin", "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold")
            .header("User-Agent", ua)
            .header("Accept-Language", "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7")
            .header("Cookie", "muid=$muid;")
            .build()

        val latch = CountDownLatch(1)
        val audioOut = ByteArrayOutputStream(32 * 1024)
        val failed = AtomicBoolean(false)
        val statusRef = AtomicReference(0)
        val dateRef = AtomicReference<String?>(null)

        val ws = client.newWebSocket(
            req,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (isCancelled()) {
                        webSocket.cancel()
                        latch.countDown()
                        return
                    }
                    val ts = jsUtcDateString()
                    val configMsg =
                        "X-Timestamp:$ts\r\n" +
                            "Content-Type:application/json; charset=utf-8\r\n" +
                            "Path:speech.config\r\n\r\n" +
                            """{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}""" +
                            "\r\n"
                    val ssml = buildSsml(text, voiceShortName, rate, pitch)
                    val ssmlMsg =
                        "X-RequestId:$connId\r\n" +
                            "Content-Type:application/ssml+xml\r\n" +
                            "X-Timestamp:${ts}Z\r\n" +
                            "Path:ssml\r\n\r\n" +
                            ssml
                    webSocket.send(configMsg)
                    webSocket.send(ssmlMsg)
                }

                override fun onMessage(webSocket: WebSocket, textMsg: String) {
                    if (isCancelled()) {
                        webSocket.cancel()
                        latch.countDown()
                        return
                    }
                    if (textMsg.contains("Path:turn.end")) {
                        webSocket.close(1000, "done")
                        latch.countDown()
                    }
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    if (isCancelled()) {
                        webSocket.cancel()
                        latch.countDown()
                        return
                    }
                    val raw = bytes.toByteArray()
                    if (raw.size > 2) {
                        val headerLen = ((raw[0].toInt() and 0xFF) shl 8) or (raw[1].toInt() and 0xFF)
                        val dataStart = 2 + headerLen
                        if (dataStart < raw.size) {
                            val headerStr = String(raw, 2, headerLen, Charsets.UTF_8)
                            if (headerStr.contains("Path:audio")) {
                                audioOut.write(raw, dataStart, raw.size - dataStart)
                            }
                        }
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    statusRef.set(response?.code ?: 0)
                    dateRef.set(response?.header("Date"))
                    failed.set(true)
                    latch.countDown()
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    latch.countDown()
                }
            },
        )
        activeSockets.add(ws)
        try {
            val completed = latch.await(7, TimeUnit.SECONDS)
            if (!completed || isCancelled()) {
                ws.cancel()
                return SynthResult()
            }
            val bytes = audioOut.toByteArray()
            return if (!failed.get() && bytes.isNotEmpty()) {
                SynthResult(audio = bytes)
            } else {
                SynthResult(audio = null, httpStatus = statusRef.get(), serverDate = dateRef.get())
            }
        } finally {
            activeSockets.remove(ws)
        }
    }

    internal fun buildSsml(
        text: String,
        voiceShortName: String,
        rate: String = "+3%",
        pitch: String = "+0Hz",
    ): String {
        val escaped = escapeXml(text)
        val lang = voiceShortName.split('-').take(2).joinToString("-").ifBlank { "zh-CN" }
        return "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='$lang'>" +
            "<voice name='$voiceShortName'>" +
            "<prosody pitch='$pitch' rate='$rate' volume='+0%'>" +
            escaped +
            "</prosody></voice></speak>"
    }

    internal fun escapeXml(input: String): String = buildString(input.length + 16) {
        for (ch in input) {
            when (ch) {
                '&' -> append("&amp;")
                '<' -> append("&lt;")
                '>' -> append("&gt;")
                '"' -> append("&quot;")
                '\'' -> append("&apos;")
                else -> if (ch.code >= 0x20 || ch == '\n' || ch == '\r' || ch == '\t') append(ch)
            }
        }
    }

    private fun jsUtcDateString(): String {
        val fmt = SimpleDateFormat("EEE MMM dd yyyy HH:mm:ss 'GMT+0000 (Coordinated Universal Time)'", Locale.US)
        fmt.timeZone = TimeZone.getTimeZone("UTC")
        return fmt.format(Date())
    }

    private fun adjustClockSkewFromHttpDate(dateHeader: String) {
        val fmt = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss zzz", Locale.US)
        fmt.timeZone = TimeZone.getTimeZone("GMT")
        val serverDate = runCatching { fmt.parse(dateHeader) }.getOrNull() ?: return
        val serverSec = serverDate.time / 1000.0
        val localSec = System.currentTimeMillis() / 1000.0
        clockSkewSeconds = serverSec - localSec
    }

    private fun randomHex(byteCount: Int): String {
        val buf = ByteArray(byteCount)
        random.nextBytes(buf)
        return buf.joinToString("") { "%02X".format(it) }
    }

    // ---- Exact Sec-MS-GEC v2 Token Implementation (matching rany2/edge-tts 7.3.0) ----

    private val sha256Initial = longArrayOf(
        0x6A09E667L, 0xBB67AE85L, 0x3C6EF372L, 0xA54FF53AL,
        0x510E527FL, 0x9B05688CL, 0x1F83D9ABL, 0x5BE0CD19L,
    )
    private val sha256State = longArrayOf(
        0xFD9FBEA2L, 0x91243CE7L, 0xBE499094L, 0xCD2E1E0AL,
        0x6C006F49L, 0x04BD35ABL, 0xFEB0A7E4L, 0x03EFFBD2L,
    )
    private val sha256Schedule = longArrayOf(
        0xEB24BF9EL, 0x1558691FL, 0xA0C09EE2L, 0x0CFA32BAL,
        0xA622EE8CL, 0xD1DD9491L, 0xC0DD25A0L, 0xF9E70AB6L,
        0xF0C31573L, 0x7058CE4EL, 0x7188E606L, 0x00E5AB33L,
        0xD258B060L, 0x72766564L,
    )
    private val sha256RoundConstants = longArrayOf(
        0x428A2F98L, 0x71374491L, 0xB5C0FBCFL, 0xE9B5DBA5L, 0x3956C25BL, 0x59F111F1L, 0x923F82A4L, 0xAB1C5ED5L,
        0xD807AA98L, 0x12835B01L, 0x243185BEL, 0x550C7DC3L, 0x72BE5D74L, 0x80DEB1FEL, 0x9BDC06A7L, 0xC19BF174L,
        0xE49B69C1L, 0xEFBE4786L, 0x0FC19DC6L, 0x240CA1CCL, 0x2DE92C6FL, 0x4A7484AAL, 0x5CB0A9DCL, 0x76F988DAL,
        0x983E5152L, 0xA831C66DL, 0xB00327C8L, 0xBF597FC7L, 0xC6E00BF3L, 0xD5A79147L, 0x06CA6351L, 0x14292967L,
        0x27B70A85L, 0x2E1B2138L, 0x4D2C6DFCL, 0x53380D13L, 0x650A7354L, 0x766A0ABBL, 0x81C2C92EL, 0x92722C85L,
        0xA2BFE8A1L, 0xA81A664BL, 0xC24B8B70L, 0xC76C51A3L, 0xD192E819L, 0xD6990624L, 0xF40E3585L, 0x106AA070L,
        0x19A4C116L, 0x1E376C08L, 0x2748774CL, 0x34B0BCB5L, 0x391C0CB3L, 0x4ED8AA4AL, 0x5B9CCA4FL, 0x682E6FF3L,
        0x748F82EEL, 0x78A5636FL, 0x84C87814L, 0x8CC70208L, 0x90BEFFFAL, 0xA4506CEBL, 0xBEF9A3F7L, 0xC67178F2L,
    )
    private const val SHA256_ADJUSTMENT = 0xC9DC06A7L
    private const val SHA256_SIGMA0_ADJ = 0x059C0B80L
    private const val SHA256_SIGMA1_ADJ = 0x000B92C0L

    private val cs64Coefficients = arrayOf(
        0xE82E91B1L to 0xB32700D0L,
        0x44DE24C6L to 0x88DFF51DL,
        0x3BEB65BCL to 0x29514038L,
        0xC89C5933L to 0xB328CBDFL,
        0x8D1EC211L to 0xD405B4D5L,
        0x314EF5D5L to 0x26E55F3CL,
        0xE92491B1L to 0x607801C6L,
        0xF0A5B9D5L to 0x82B2C1FBL,
        0x06064CF3L to 0xFA51A3DAL,
        0xDA79FA60L to 0x207CC464L,
        0xBED20560L to 0x3C3C74F3L,
        0x89F9C9F8L to 0xD2D14B61L,
        0x35FA38C6L to 0xBB04A2C1L,
        0xCB49E3C6L to 0xC5626167L,
    )

    private fun rotr32(v: Long, n: Int): Long {
        val x = v and U32
        return ((x ushr n) or (x shl (32 - n))) and U32
    }

    private fun rol16(v: Long): Long {
        val x = v and U32
        return ((x shl 16) or (x ushr 16)) and U32
    }

    private fun sigma0(v: Long): Long = (rotr32(v, 7) xor rotr32(v, 18) xor ((v and U32) ushr 3)) and U32
    private fun sigma1(v: Long): Long = (rotr32(v, 17) xor rotr32(v, 19) xor ((v and U32) ushr 10)) and U32
    private fun bigSigma0(v: Long): Long = (rotr32(v, 2) xor rotr32(v, 13) xor rotr32(v, 22)) and U32
    private fun bigSigma1(v: Long): Long = (rotr32(v, 6) xor rotr32(v, 11) xor rotr32(v, 25)) and U32

    private fun sha256Rounds(stateIn: LongArray, words: LongArray, firstRound: Int = 0): LongArray {
        var a = stateIn[0]
        var b = stateIn[1]
        var c = stateIn[2]
        var d = stateIn[3]
        var e = stateIn[4]
        var f = stateIn[5]
        var g = stateIn[6]
        var h = stateIn[7]
        for (i in firstRound until 64) {
            val k = if (firstRound == 14 && i == 14) SHA256_ADJUSTMENT else sha256RoundConstants[i]
            val t1 = (h + bigSigma1(e) + (g xor (e and (f xor g))) + k + words[i]) and U32
            val t2 = (bigSigma0(a) + ((a and b) or (c and (a or b)))) and U32
            h = g
            g = f
            f = e
            e = (d + t1) and U32
            d = c
            c = b
            b = a
            a = (t1 + t2) and U32
        }
        return longArrayOf(a, b, c, d, e, f, g, h)
    }

    private fun expandSha256Schedule(words: LongArray, firstWord: Int = 16) {
        for (i in firstWord until 64) {
            words[i] = (sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) and U32
        }
    }

    private fun sha256Init(prefix7: ByteArray): LongArray {
        val words = LongArray(64)
        words[14] = ((prefix7[0].toLong() and 0xFF) shl 16) or
            ((prefix7[1].toLong() and 0xFF) shl 8) or
            (prefix7[2].toLong() and 0xFF)
        words[15] = ((prefix7[3].toLong() and 0xFF) shl 24) or
            ((prefix7[4].toLong() and 0xFF) shl 16) or
            ((prefix7[5].toLong() and 0xFF) shl 8) or
            (prefix7[6].toLong() and 0xFF)
        for (i in 16 until 30) {
            var value = sha256Schedule[i - 16]
            if (i - 2 >= 14) {
                value += if (i == 16) (sigma1(words[i - 2]) xor SHA256_SIGMA1_ADJ) else sigma1(words[i - 2])
            }
            if (i - 7 >= 14) {
                value += words[i - 7]
            }
            if (i - 15 >= 14) {
                value += if (i == 29) (sigma0(words[i - 15]) xor SHA256_SIGMA0_ADJ) else sigma0(words[i - 15])
            }
            words[i] = value and U32
        }
        words[30] = (
            sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] +
                SHA256_ADJUSTMENT - sha256RoundConstants[14]
            ) and U32
        expandSha256Schedule(words, 31)
        val working = sha256Rounds(sha256State, words, 14)
        return LongArray(8) { idx -> (sha256Initial[idx] + working[idx]) and U32 }
    }

    private fun sha256Digest(data: ByteArray): ByteArray {
        val length = 57L + data.size.toLong()
        val tail = data.copyOfRange(7, data.size)
        val zeroPad = ((55 - length) % 64 + 64).toInt() % 64
        val padded = ByteArray(tail.size + 1 + zeroPad + 8)
        System.arraycopy(tail, 0, padded, 0, tail.size)
        padded[tail.size] = 0x80.toByte()
        val bitLen = length * 8L
        for (b in 0 until 8) {
            padded[padded.size - 8 + b] = ((bitLen ushr (56 - b * 8)) and 0xFF).toByte()
        }
        var state = sha256Init(data.copyOfRange(0, 7))
        val words = LongArray(64)
        var offset = 0
        while (offset < padded.size) {
            for (i in 0 until 16) {
                val base = offset + i * 4
                words[i] = ((padded[base].toLong() and 0xFF) shl 24) or
                    ((padded[base + 1].toLong() and 0xFF) shl 16) or
                    ((padded[base + 2].toLong() and 0xFF) shl 8) or
                    (padded[base + 3].toLong() and 0xFF)
            }
            expandSha256Schedule(words, 16)
            val working = sha256Rounds(state, words, 0)
            state = LongArray(8) { idx -> (state[idx] + working[idx]) and U32 }
            offset += 64
        }
        val out = ByteBuffer.allocate(32).order(ByteOrder.BIG_ENDIAN)
        for (w in state) out.putInt(w.toInt())
        return out.array()
    }

    private fun wordsLe4Even(data: ByteArray): List<Long> {
        val padLen = ((-data.size) % 4 + 4) % 4
        val padded = ByteArray(data.size + padLen)
        System.arraycopy(data, 0, padded, 0, data.size)
        val out = ArrayList<Long>((padded.size / 4) + 1)
        var i = 0
        while (i < padded.size) {
            val w = (padded[i].toLong() and 0xFF) or
                ((padded[i + 1].toLong() and 0xFF) shl 8) or
                ((padded[i + 2].toLong() and 0xFF) shl 16) or
                ((padded[i + 3].toLong() and 0xFF) shl 24)
            out.add(w and U32)
            i += 4
        }
        if (out.size % 2 != 0) out.add(0L)
        return out
    }

    private fun cs64Digest(data: ByteArray, digest: ByteArray): Pair<Long, Long> {
        val bb = ByteBuffer.wrap(digest).order(ByteOrder.LITTLE_ENDIAN)
        val keyA = (bb.int.toLong() and U32) or 1L
        val keyB = (bb.int.toLong() and U32) or 1L
        val factorA = (keyA * 0x82893933L) and U32
        val factorB = (keyB * 0x82893933L) and U32
        val terms = ArrayList<Long>(32)
        val offsets = ArrayList<Long>(32)
        cs64Coefficients.forEachIndexed { idx, (coeff, off) ->
            terms.add((coeff * if (idx % 2 == 0) factorA else factorB) and U32)
            offsets.add(off)
        }
        val prefixed = ByteArray(data.size + 1)
        System.arraycopy(data, 0, prefixed, 1, data.size)
        wordsLe4Even(prefixed).forEachIndexed { idx, word ->
            var term = (word * if (idx % 2 == 0) keyA else keyB) and U32
            var off = (rol16(word) * if (idx % 2 == 0) 0xEF0569FBL else 0xC31713DBL) and U32
            if (idx == 0) {
                term = (term + (0xF2F90B1AL * factorA)) and U32
                off = (off + 0x0B1A0000L) and U32
            }
            terms.add(term and U32)
            offsets.add(off and U32)
        }
        var swapAcc = 0L
        var swapLast = 0L
        var state = 0L
        var acc = 0L
        var idx = 0
        while (idx < terms.size) {
            val x = terms[idx]
            val y = terms[idx + 1]
            var t = rol16((offsets[idx] + x) and U32)
            var q = (t * 0x76F50F34L) and U32
            swapAcc = (swapAcc + ((rol16(q) * 0xC3EFEA97L + q) and U32)) and U32
            t = rol16((offsets[idx + 1] + y) and U32)
            q = (t * 0x1881CE3CL) and U32
            swapLast = (rol16(q) * 0x35BD1EC9L + q) and U32
            swapAcc = (swapAcc + swapLast) and U32

            state = (state * keyA + x) and U32
            state = (rol16(state) * 0xCF98B111L) and U32
            state = (rol16(state) * 0x87085B9FL) and U32
            state = (rol16(state) * 0x12CEB96DL) and U32
            state = (rol16(state) * 0x257E1D83L) and U32
            acc = (acc + state) and U32
            t = (state * keyB + y) and U32
            t = (rol16(t) * 0xA27416F5L) and U32
            t = (rol16(t) * 0xD38396FFL) and U32
            state = (rol16((rol16(t) * 0x7C932B89L) and U32) * 0xBFA49F69L) and U32
            acc = (acc + state) and U32
            idx += 2
        }
        return ((swapLast xor state) and U32) to ((swapAcc xor acc) and U32)
    }

    internal fun generateSecMsGecV2(unixTimestampSeconds: Double? = null): String {
        var ticks = unixTimestampSeconds ?: (System.currentTimeMillis() / 1000.0 + clockSkewSeconds)
        ticks += WIN_EPOCH
        ticks -= ticks % 300.0
        val winTicks = Math.round(ticks * 10_000_000.0)
        val raw = "${winTicks}$TRUSTED_CLIENT_TOKEN".toByteArray(Charsets.US_ASCII)
        val digest = sha256Digest(raw)
        val (c0, c1) = cs64Digest(raw, digest)
        val csBuf = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN)
            .putInt(c0.toInt())
            .putInt(c1.toInt())
            .array()
        val csHex = csBuf.joinToString("") { "%02X".format(it) }
        val shaHex = digest.joinToString("") { "%02X".format(it) }
        return "$csHex-$shaHex"
    }
}
