package com.memoweft.weftmate.mobile.core

import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.URL
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.TimeUnit

data class VoiceApiDiscoveryResult(
    val ok: Boolean,
    val baseUrl: String = "",
    val allModels: List<String> = emptyList(),
    val sttModels: List<String> = emptyList(),
    val ttsModels: List<String> = emptyList(),
    val voices: List<ClonedVoiceItem> = emptyList(),
    val error: String = "",
)

/**
 * OpenAI-compatible Voice API client for custom STT (`/v1/audio/transcriptions`),
 * TTS (`/v1/audio/speech`), and model/voice catalog discovery (`/v1/models`, `/v1/voices`).
 */
object VoiceApiClient {
    private val activeCalls = CopyOnWriteArraySet<Call>()
    private val sttHint = Regex("(?i)whisper|sensevoice|asr|stt|transcri|funasr|paraformer|teleasr")
    private val ttsHint = Regex("(?i)tts|speech|voice|cosy|fish|kokoro|index|sovits|bark|melotts")

    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(45, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .build()
    }

    fun cancelActive() {
        val snapshot = activeCalls.toList()
        activeCalls.clear()
        for (call in snapshot) {
            runCatching { call.cancel() }
        }
    }

    fun normalizeBaseUrl(rawUrl: String): String {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return ""
        val parsed = runCatching { URL(trimmed) }.getOrNull() ?: return ""
        if (parsed.protocol !in setOf("http", "https") || parsed.host.isNullOrBlank()) return ""
        var path = parsed.path.orEmpty().trimEnd('/')
        path = path.replace(
            Regex("/(?:chat/completions|audio/transcriptions|audio/speech|models|voices)$", RegexOption.IGNORE_CASE),
            "",
        )
        if (path.isEmpty() || path == "/") path = "/v1"
        return "${parsed.protocol}://${parsed.authority}$path"
    }

    private fun Request.Builder.withBearer(apiKey: String): Request.Builder {
        val clean = apiKey.trim()
        if (clean.isNotEmpty()) {
            header("Authorization", "Bearer $clean")
        }
        return this
    }

    fun discover(rawBaseUrl: String, apiKey: String): VoiceApiDiscoveryResult {
        val base = normalizeBaseUrl(rawBaseUrl)
        if (base.isEmpty()) {
            return VoiceApiDiscoveryResult(ok = false, error = "请先填写有效的语音 API 地址（如 https://example.com/v1）")
        }
        val req = Request.Builder()
            .url("$base/models")
            .get()
            .withBearer(apiKey)
            .build()
        val allModels = mutableListOf<String>()
        try {
            client.newCall(req).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (resp.code == 401 || resp.code == 403) {
                    return VoiceApiDiscoveryResult(ok = false, baseUrl = base, error = "认证失败（HTTP ${resp.code}），请检查 API Key")
                }
                if (!resp.isSuccessful) {
                    return VoiceApiDiscoveryResult(ok = false, baseUrl = base, error = "连接失败（HTTP ${resp.code}）")
                }
                val parsed = runCatching { JSONObject(body) }.getOrNull()
                val arr: JSONArray? = parsed?.optJSONArray("data") ?: parsed?.optJSONArray("models")
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        val item = arr.opt(i)
                        val id = when (item) {
                            is String -> item.trim()
                            is JSONObject -> item.optString("id").ifBlank { item.optString("modelId") }.trim()
                            else -> ""
                        }
                        if (id.isNotEmpty() && id !in allModels) allModels += id
                    }
                }
            }
        } catch (t: Throwable) {
            return VoiceApiDiscoveryResult(ok = false, baseUrl = base, error = t.message ?: "无法连接语音 API")
        }

        val voices = mutableListOf<ClonedVoiceItem>()
        runCatching {
            val vReq = Request.Builder()
                .url("$base/voices")
                .get()
                .withBearer(apiKey)
                .build()
            client.newCall(vReq).execute().use { resp ->
                if (resp.isSuccessful) {
                    val vJson = JSONObject(resp.body?.string().orEmpty())
                    val vArr = vJson.optJSONArray("voices") ?: vJson.optJSONArray("data")
                    if (vArr != null) {
                        for (i in 0 until vArr.length()) {
                            val obj = vArr.optJSONObject(i) ?: continue
                            val id = obj.optString("id").ifBlank { obj.optString("voice") }.trim()
                            val name = obj.optString("name").ifBlank { id }.trim()
                            if (id.isNotEmpty()) voices += ClonedVoiceItem(id = id, name = name)
                        }
                    }
                }
            }
        }

        val sttModels = allModels.filter { sttHint.containsMatchIn(it) }
        val ttsModels = allModels.filter { ttsHint.containsMatchIn(it) }
        return VoiceApiDiscoveryResult(
            ok = true,
            baseUrl = base,
            allModels = allModels,
            sttModels = sttModels,
            ttsModels = ttsModels,
            voices = voices,
        )
    }

    fun transcribeWav(
        rawBaseUrl: String,
        apiKey: String,
        model: String,
        wavBytes: ByteArray,
        language: String = "auto",
    ): Result<String> {
        val base = normalizeBaseUrl(rawBaseUrl)
        val cleanModel = model.trim()
        if (base.isEmpty() || cleanModel.isEmpty() || wavBytes.size <= 44) {
            return Result.failure(IllegalArgumentException("VOICE_API_NOT_CONFIGURED"))
        }
        val bodyBuilder = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart(
                "file",
                "speech.wav",
                wavBytes.toRequestBody("audio/wav".toMediaType()),
            )
            .addFormDataPart("model", cleanModel)
            .addFormDataPart("response_format", "json")
        if (language.isNotBlank() && language != "auto") {
            bodyBuilder.addFormDataPart("language", language)
        }
        val req = Request.Builder()
            .url("$base/audio/transcriptions")
            .post(bodyBuilder.build())
            .withBearer(apiKey)
            .build()
        return runCatching {
            client.newCall(req).execute().use { resp ->
                val rawText = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    throw IllegalStateException("HTTP ${resp.code}")
                }
                val parsedText = runCatching { JSONObject(rawText).optString("text") }.getOrNull()
                val text = (parsedText ?: rawText).trim()
                text
            }
        }
    }

    fun synthesizeSpeech(
        rawBaseUrl: String,
        apiKey: String,
        model: String,
        voice: String,
        text: String,
        speed: Float = 1.0f,
        isCancelled: () -> Boolean = { false },
    ): Pair<ByteArray, String>? {
        val base = normalizeBaseUrl(rawBaseUrl)
        val cleanText = text.trim()
        val chosenVoice = voice.trim().ifBlank { "alloy" }
        val chosenModel = model.trim().ifBlank { "tts-1" }
        if (base.isEmpty() || cleanText.isEmpty() || isCancelled()) return null
        val payload = JSONObject()
            .put("model", chosenModel)
            .put("input", cleanText)
            .put("voice", chosenVoice)
            .put("speed", speed.coerceIn(0.6f, 1.6f).toDouble())
            .put("response_format", "mp3")
            .put("emotionAuto", true)
            .toString()
        val req = Request.Builder()
            .url("$base/audio/speech")
            .post(payload.toRequestBody("application/json; charset=utf-8".toMediaType()))
            .withBearer(apiKey)
            .build()
        val call = client.newCall(req)
        activeCalls.add(call)
        return try {
            if (isCancelled()) {
                call.cancel()
                return null
            }
            call.execute().use { resp ->
                if (!resp.isSuccessful || isCancelled()) return null
                val bytes = resp.body?.bytes() ?: return null
                if (bytes.size <= 44 || isCancelled()) return null
                val isWav = bytes.size >= 4 &&
                    bytes[0] == 'R'.code.toByte() &&
                    bytes[1] == 'I'.code.toByte() &&
                    bytes[2] == 'F'.code.toByte() &&
                    bytes[3] == 'F'.code.toByte()
                val isOgg = bytes.size >= 4 &&
                    bytes[0] == 'O'.code.toByte() &&
                    bytes[1] == 'g'.code.toByte() &&
                    bytes[2] == 'g'.code.toByte() &&
                    bytes[3] == 'S'.code.toByte()
                val suffix = when {
                    isWav -> ".wav"
                    isOgg -> ".ogg"
                    else -> ".mp3"
                }
                bytes to suffix
            }
        } catch (_: Throwable) {
            null
        } finally {
            activeCalls.remove(call)
        }
    }
}
