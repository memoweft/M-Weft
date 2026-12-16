package com.memoweft.weftmate.mobile.core

import android.annotation.SuppressLint
import android.content.Context
import android.content.res.AssetManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaPlayer
import android.media.MediaRecorder
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import java.util.zip.ZipInputStream
import kotlin.math.sqrt

const val DEFAULT_VOICE_PACK_URL =
    "https://github.com/memoweft/weftmate/releases/download/android-preview-0.8.52/weftmate-voice-pack-v1.zip"

enum class VoiceBarZone {
    Send,
    ToText,
    Cancel,
}

enum class VoiceCallPhase {
    Loading,
    Listening,
    Thinking,
    Speaking,
    Muted,
}

enum class VoiceTtsMode(val key: String) {
    Api("api"),
    Cloned("cloned"),
    Online("online"),
    Offline("offline"),
    ;

    companion object {
        fun fromKey(key: String?): VoiceTtsMode = when (key) {
            Api.key -> Api
            Cloned.key -> Cloned
            Offline.key -> Offline
            else -> Online
        }
    }
}

sealed interface PreparedSpeechClip {
    val text: String

    data class ApiAudio(
        override val text: String,
        val audioBytes: ByteArray,
        val suffix: String = ".mp3",
    ) : PreparedSpeechClip

    data class ClonedWav(
        override val text: String,
        val wavBytes: ByteArray,
    ) : PreparedSpeechClip

    data class EdgeMp3(
        override val text: String,
        val mp3Bytes: ByteArray,
    ) : PreparedSpeechClip

    data class OfflinePcm(
        override val text: String,
        val pcm16: ShortArray,
        val sampleRate: Int,
    ) : PreparedSpeechClip
}

data class VoiceSpeakerOption(
    val id: Int,
    val label: String,
)

val LOCAL_VOICE_SPEAKERS = listOf(
    VoiceSpeakerOption(3, "温暖女声"),
    VoiceSpeakerOption(10, "清亮女声"),
)

/**
 * Pure-native offline voice engine powered by sherpa-onnx (when bundled):
 * - ASR: SenseVoiceSmall INT8 (ZH/EN/JA/KO/YUE + emotion + ITN)
 * - VAD: Silero VAD (real-time end-of-speech for voice call mode)
 * - TTS: Kokoro v1.1 Multi-Lang INT8 (natural Chinese & English neural speech)
 *
 * Uses reflection against com.k2fsa.sherpa.onnx.* so CI builds without the local
 * binary model pack continue to compile and pass unit tests cleanly.
 */
class LocalVoiceEngine(
    private val context: Context,
    private val scope: CoroutineScope,
) {
    private val asrLock = Any()
    private val ttsLock = Any()
    private val ttsSynthLock = Any()
    private val vadLock = Any()

    @Volatile private var recognizerObj: Any? = null
    @Volatile private var vadObj: Any? = null
    @Volatile private var ttsObj: Any? = null
    @Volatile private var ttsSampleRate: Int = 24_000

    private val recordingFlag = AtomicBoolean(false)
    private var captureJob: Job? = null
    private var partialJob: Job? = null
    private var currentPcmBuffer = ArrayList<Float>(16_000 * 15)
    private val pcmLock = Any()

    private val speakingFlag = AtomicBoolean(false)
    private val speakGeneration = AtomicInteger(0)
    @Volatile private var postSpeechCooldownUntilMs: Long = 0L
    private val activeTrack = AtomicReference<AudioTrack?>(null)
    private val activePlayer = AtomicReference<MediaPlayer?>(null)
    private val downloadCancelled = AtomicBoolean(false)

    private val localModelRoot: File
        get() = File(context.noBackupFilesDir, "voice-models")

    private val downloadMarker: File
        get() = File(localModelRoot, ".pack-ready-v1")

    fun isEngineAvailable(): Boolean = runCatching {
        Class.forName("com.k2fsa.sherpa.onnx.OfflineRecognizer")
        true
    }.getOrDefault(false)

    private fun hasDownloadedAsr(): Boolean {
        val asr = File(localModelRoot, "asr")
        return File(asr, "model.int8.onnx").isFile && File(asr, "tokens.txt").isFile
    }

    private fun hasDownloadedVad(): Boolean =
        File(localModelRoot, "vad/silero_vad.onnx").isFile

    private fun hasDownloadedTts(): Boolean {
        val tts = File(localModelRoot, "tts")
        return File(tts, "model.int8.onnx").isFile && File(tts, "voices.bin").isFile
    }

    private fun hasBundledAsr(): Boolean = runCatching {
        val asrFiles = context.assets.list("voice-models/asr").orEmpty()
        asrFiles.contains("model.int8.onnx") && asrFiles.contains("tokens.txt")
    }.getOrDefault(false)

    private fun hasBundledTts(): Boolean = runCatching {
        val ttsFiles = context.assets.list("voice-models/tts").orEmpty()
        ttsFiles.contains("model.int8.onnx") && ttsFiles.contains("voices.bin")
    }.getOrDefault(false)

    fun isBundledAvailable(): Boolean = isEngineAvailable() && (hasDownloadedAsr() || hasBundledAsr())

    fun isTtsAvailable(): Boolean = isEngineAvailable() && (hasDownloadedTts() || hasBundledTts())

    fun isVoicePackReady(): Boolean = isEngineAvailable() && (
        (hasDownloadedAsr() && hasDownloadedVad()) || hasBundledAsr()
    )

    fun installedPackBytes(): Long {
        if (!localModelRoot.isDirectory) return 0L
        return localModelRoot.walkTopDown().filter { it.isFile }.sumOf { it.length() }
    }

    suspend fun downloadVoicePack(
        url: String = DEFAULT_VOICE_PACK_URL,
        onProgress: (Float, String) -> Unit,
    ) = withContext(Dispatchers.IO) {
        downloadCancelled.set(false)
        val stagingZip = File(context.noBackupFilesDir, "voice-pack-download.zip.part")
        stagingZip.parentFile?.mkdirs()
        if (stagingZip.exists()) stagingZip.delete()

        var conn: HttpURLConnection? = null
        try {
            var currentUrl = url
            var redirects = 0
            while (true) {
                val c = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = false
                    connectTimeout = 20_000
                    readTimeout = 30_000
                    requestMethod = "GET"
                    setRequestProperty("User-Agent", "WeftMate-Android")
                }
                val code = c.responseCode
                if (code in setOf(301, 302, 303, 307, 308)) {
                    val loc = c.getHeaderField("Location")
                    c.disconnect()
                    if (loc.isNullOrBlank() || redirects++ >= 6) {
                        throw IllegalStateException("下载重定向失败")
                    }
                    currentUrl = URL(URL(currentUrl), loc).toString()
                    continue
                }
                if (code !in 200..299) {
                    c.disconnect()
                    throw IllegalStateException("服务器返回 HTTP $code")
                }
                conn = c
                break
            }

            val totalBytes = conn!!.contentLengthLong
            var downloaded = 0L
            var lastReportAt = 0L
            conn.inputStream.use { input ->
                FileOutputStream(stagingZip).use { output ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        if (downloadCancelled.get()) {
                            throw java.util.concurrent.CancellationException("已取消下载")
                        }
                        val n = input.read(buf)
                        if (n <= 0) break
                        output.write(buf, 0, n)
                        downloaded += n
                        val now = System.currentTimeMillis()
                        if (now - lastReportAt >= 200L) {
                            lastReportAt = now
                            val frac = if (totalBytes > 0L) (downloaded.toFloat() / totalBytes.toFloat()).coerceIn(0f, 0.92f) else 0f
                            val mbDone = downloaded / (1024f * 1024f)
                            val mbTotal = if (totalBytes > 0L) totalBytes / (1024f * 1024f) else 292f
                            val text = String.format("正在下载 %.1f / %.1f MB…", mbDone, mbTotal)
                            withContext(Dispatchers.Main) { onProgress(frac, text) }
                        }
                    }
                }
            }

            withContext(Dispatchers.Main) { onProgress(0.94f, "下载完成，正在解压模型文件…") }
            val extractParent = context.noBackupFilesDir
            val canonicalParent = extractParent.canonicalFile
            ZipInputStream(BufferedInputStream(FileInputStream(stagingZip))).use { zis ->
                val buf = ByteArray(64 * 1024)
                var entry = zis.nextEntry
                while (entry != null) {
                    if (downloadCancelled.get()) {
                        throw java.util.concurrent.CancellationException("已取消下载")
                    }
                    val outFile = File(extractParent, entry.name)
                    val canonicalOut = outFile.canonicalFile
                    if (!canonicalOut.path.startsWith(canonicalParent.path + File.separator)) {
                        throw SecurityException("Invalid zip entry path")
                    }
                    if (entry.isDirectory) {
                        canonicalOut.mkdirs()
                    } else {
                        canonicalOut.parentFile?.mkdirs()
                        FileOutputStream(canonicalOut).use { fos ->
                            var read = zis.read(buf)
                            while (read > 0) {
                                fos.write(buf, 0, read)
                                read = zis.read(buf)
                            }
                        }
                    }
                    zis.closeEntry()
                    entry = zis.nextEntry
                }
            }
            if (!hasDownloadedAsr() || !hasDownloadedVad()) {
                throw IllegalStateException("语音包校验失败，文件不完整")
            }
            downloadMarker.parentFile?.mkdirs()
            downloadMarker.writeText("ok")
            withContext(Dispatchers.Main) { onProgress(1f, "离线语音模型已就绪") }
        } finally {
            conn?.disconnect()
            if (stagingZip.exists()) stagingZip.delete()
        }
    }

    fun cancelDownload() {
        downloadCancelled.set(true)
    }

    fun deleteDownloadedModels() {
        stopCaptureInternal()
        stopSpeaking()
        synchronized(asrLock) {
            runCatching { recognizerObj?.javaClass?.getMethod("release")?.invoke(recognizerObj) }
            recognizerObj = null
        }
        synchronized(vadLock) {
            runCatching { vadObj?.javaClass?.getMethod("release")?.invoke(vadObj) }
            vadObj = null
        }
        synchronized(ttsLock) {
            runCatching { ttsObj?.javaClass?.getMethod("release")?.invoke(ttsObj) }
            ttsObj = null
        }
        if (localModelRoot.exists()) {
            localModelRoot.deleteRecursively()
        }
    }

    suspend fun ensureAsrReady(): Boolean = withContext(Dispatchers.IO) {
        if (recognizerObj != null) return@withContext true
        if (!isBundledAvailable()) return@withContext false
        synchronized(asrLock) {
            if (recognizerObj != null) return@withContext true
            recognizerObj = if (hasDownloadedAsr()) {
                createSenseVoiceRecognizer(null, File(localModelRoot, "asr").absolutePath)
            } else {
                createSenseVoiceRecognizer(context.assets, "voice-models/asr")
            }
            recognizerObj != null
        }
    }

    suspend fun ensureVadReady(): Boolean = withContext(Dispatchers.IO) {
        if (vadObj != null) return@withContext true
        if (!isBundledAvailable()) return@withContext false
        synchronized(vadLock) {
            if (vadObj != null) return@withContext true
            vadObj = if (hasDownloadedVad()) {
                createSileroVad(null, File(localModelRoot, "vad/silero_vad.onnx").absolutePath)
            } else {
                createSileroVad(context.assets, "voice-models/vad/silero_vad.onnx")
            }
            vadObj != null
        }
    }

    suspend fun ensureTtsReady(): Boolean = withContext(Dispatchers.IO) {
        if (ttsObj != null) return@withContext true
        if (!isTtsAvailable()) return@withContext false
        synchronized(ttsLock) {
            if (ttsObj != null) return@withContext true
            val created = if (hasDownloadedTts()) {
                val ttsDir = File(localModelRoot, "tts")
                createKokoroTts(null, ttsDir.absolutePath, ttsDir)
            } else {
                val ttsDir = ensureTtsDataExtracted()
                createKokoroTts(context.assets, "voice-models/tts", ttsDir)
            }
            if (created != null) {
                ttsObj = created
                ttsSampleRate = runCatching {
                    created.javaClass.getMethod("sampleRate").invoke(created) as? Int ?: 24_000
                }.getOrDefault(24_000)
            }
            ttsObj != null
        }
    }

    // ---- Mode 1: Hold-to-Talk Gesture Voice Bar ----

    @SuppressLint("MissingPermission")
    fun startVoiceBarRecording(
        requireLocalAsr: Boolean = true,
        onAmplitude: (Float) -> Unit,
        onPartialText: (String) -> Unit,
        onError: (String) -> Unit,
    ) {
        stopCaptureInternal()
        synchronized(pcmLock) { currentPcmBuffer.clear() }
        recordingFlag.set(true)

        captureJob = scope.launch(Dispatchers.IO) {
            if (requireLocalAsr && !ensureAsrReady()) {
                recordingFlag.set(false)
                withContext(Dispatchers.Main) {
                    onError("离线语音模型尚未准备就绪，请下载离线语音包或开启语音识别 API。")
                }
                return@launch
            } else if (!requireLocalAsr && recognizerObj == null && isBundledAvailable()) {
                ensureAsrReady()
            }
            val sampleRate = 16_000
            val minBuf = AudioRecord.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            ).coerceAtLeast(sampleRate / 5)
            val recorder = runCatching {
                AudioRecord(
                    MediaRecorder.AudioSource.VOICE_RECOGNITION,
                    sampleRate,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    minBuf * 2,
                )
            }.getOrNull()
            if (recorder == null || recorder.state != AudioRecord.STATE_INITIALIZED) {
                recorder?.release()
                recordingFlag.set(false)
                withContext(Dispatchers.Main) { onError("无法打开麦克风，请检查录音权限。") }
                return@launch
            }

            try {
                recorder.startRecording()
                val shortBuf = ShortArray(1024)
                var lastPartialAt = System.currentTimeMillis()
                var lastPartialSize = 0
                while (isActive && recordingFlag.get()) {
                    val read = recorder.read(shortBuf, 0, shortBuf.size)
                    if (read > 0) {
                        var sumSq = 0.0
                        val chunk = FloatArray(read)
                        for (i in 0 until read) {
                            val v = shortBuf[i] / 32768f
                            chunk[i] = v
                            sumSq += (v * v).toDouble()
                        }
                        val rms = sqrt(sumSq / read).toFloat()
                        val normalized = ((rms * 6.5f).coerceIn(0f, 1f))
                        withContext(Dispatchers.Main) { onAmplitude(normalized) }

                        val totalSamples: Int
                        synchronized(pcmLock) {
                            // Cap at 60 seconds
                            if (currentPcmBuffer.size < sampleRate * 60) {
                                for (i in 0 until read) currentPcmBuffer.add(chunk[i])
                            }
                            totalSamples = currentPcmBuffer.size
                        }

                        val now = System.currentTimeMillis()
                        if (recognizerObj != null && now - lastPartialAt >= 680L && totalSamples - lastPartialSize >= 4_000) {
                            lastPartialAt = now
                            lastPartialSize = totalSamples
                            val snapshot = synchronized(pcmLock) { currentPcmBuffer.toFloatArray() }
                            val text = decodeSamples(snapshot)
                            if (text.isNotBlank() && recordingFlag.get()) {
                                withContext(Dispatchers.Main) { onPartialText(text) }
                            }
                        }
                    }
                }
            } finally {
                runCatching { recorder.stop() }
                runCatching { recorder.release() }
            }
        }
    }

    suspend fun finishVoiceBarRecording(
        remoteTranscriber: (suspend (ByteArray) -> String?)? = null,
    ): String = withContext(Dispatchers.IO) {
        recordingFlag.set(false)
        captureJob?.join()
        captureJob = null
        val samples = synchronized(pcmLock) {
            val arr = currentPcmBuffer.toFloatArray()
            currentPcmBuffer.clear()
            arr
        }
        if (samples.size < 2_400) return@withContext ""
        val stats = evaluateSpeechActivity(samples)
        if (!stats.hasSpeech) return@withContext ""
        val wavBytes = if (remoteTranscriber != null) encodePcm16ToWav(floatToPcm16(samples), 16_000) else null
        val rawText = if (remoteTranscriber != null && wavBytes != null) {
            runCatching { remoteTranscriber(wavBytes) }.getOrNull()?.takeIf { it.isNotBlank() }
                ?: if (recognizerObj != null) decodeSamples(samples) else ""
        } else {
            decodeSamples(samples)
        }
        filterPhantomFillerTranscript(rawText, stats, isContinuousCall = false)
    }

    fun cancelVoiceBarRecording() {
        stopCaptureInternal()
        synchronized(pcmLock) { currentPcmBuffer.clear() }
    }

    // ---- Mode 2: Full-Screen Real-Time Local Voice Call (VAD + SenseVoice + Kokoro TTS) ----

    @SuppressLint("MissingPermission")
    fun startVoiceCallListening(
        shouldListen: () -> Boolean,
        remoteTranscriber: (suspend (ByteArray) -> String?)? = null,
        onAmplitude: (Float) -> Unit,
        onLivePartial: (String) -> Unit,
        onUtteranceFinal: (String) -> Unit,
        onError: (String) -> Unit,
    ) {
        stopCaptureInternal()
        recordingFlag.set(true)

        captureJob = scope.launch(Dispatchers.IO) {
            val useRemote = remoteTranscriber != null
            val asrOk = if (useRemote) {
                if (isBundledAvailable()) ensureAsrReady()
                true
            } else {
                ensureAsrReady()
            }
            val vadOk = if (isBundledAvailable()) ensureVadReady() else false
            if (!asrOk || (!useRemote && !vadOk)) {
                recordingFlag.set(false)
                withContext(Dispatchers.Main) {
                    onError("语音模型尚未准备就绪，请开启识别 API 或下载离线语音包。")
                }
                return@launch
            }
            val vad = if (vadOk) vadObj else null
            val sampleRate = 16_000
            val windowSize = 512
            val minBuf = AudioRecord.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            ).coerceAtLeast(windowSize * 4)
            val recorder = runCatching {
                AudioRecord(
                    MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                    sampleRate,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    minBuf * 2,
                )
            }.getOrNull()
            if (recorder == null || recorder.state != AudioRecord.STATE_INITIALIZED) {
                recorder?.release()
                recordingFlag.set(false)
                withContext(Dispatchers.Main) { onError("无法打开麦克风，请检查录音权限。") }
                return@launch
            }

            val acceptMethod = vad?.javaClass?.getMethod("acceptWaveform", FloatArray::class.java)
            val emptyMethod = vad?.javaClass?.getMethod("empty")
            val frontMethod = vad?.javaClass?.getMethod("front")
            val popMethod = vad?.javaClass?.getMethod("pop")
            val isSpeechMethod = vad?.javaClass?.getMethod("isSpeechDetected")
            val resetMethod = vad?.javaClass?.getMethod("reset")
            if (vad != null) runCatching { resetMethod?.invoke(vad) }

            val activeSpeechBuf = ArrayList<Float>(16_000 * 10)
            val preRollFrames = ArrayDeque<FloatArray>(6)
            var energySpeechActive = false
            var energyOnsetCount = 0
            var energyLastVoiceMs = 0L
            var lastPartialAt = 0L

            suspend fun emitSegment(segSamples: FloatArray) {
                if (segSamples.size < 4_800) return
                val stats = evaluateSpeechActivity(segSamples, sampleRate)
                if (!stats.hasSpeech) return
                val rawText = if (useRemote) {
                    val wav = encodePcm16ToWav(floatToPcm16(segSamples), sampleRate)
                    runCatching { remoteTranscriber!!(wav) }.getOrNull()?.takeIf { it.isNotBlank() }
                        ?: if (recognizerObj != null) decodeSamples(segSamples) else ""
                } else {
                    decodeSamples(segSamples)
                }
                val clean = filterPhantomFillerTranscript(rawText, stats, isContinuousCall = true)
                if (clean.isNotBlank() && shouldListen()) {
                    withContext(Dispatchers.Main) { onUtteranceFinal(clean) }
                }
            }

            try {
                recorder.startRecording()
                val shortBuf = ShortArray(windowSize)
                while (isActive && recordingFlag.get()) {
                    val read = recorder.read(shortBuf, 0, shortBuf.size)
                    if (read <= 0) continue

                    val inCooldown = System.currentTimeMillis() < postSpeechCooldownUntilMs
                    if (!shouldListen() || inCooldown) {
                        if (activeSpeechBuf.isNotEmpty() || energySpeechActive) {
                            activeSpeechBuf.clear()
                            energySpeechActive = false
                            energyOnsetCount = 0
                            preRollFrames.clear()
                            if (vad != null) runCatching { resetMethod?.invoke(vad) }
                        }
                        continue
                    }

                    var sumSq = 0.0
                    val chunk = FloatArray(read)
                    for (i in 0 until read) {
                        val v = shortBuf[i] / 32768f
                        chunk[i] = v
                        sumSq += (v * v).toDouble()
                    }
                    val rms = sqrt(sumSq / read).toFloat()
                    val normalized = (rms * 7f).coerceIn(0f, 1f)
                    withContext(Dispatchers.Main) { onAmplitude(normalized) }

                    if (vad != null && acceptMethod != null) {
                        acceptMethod.invoke(vad, chunk)
                        val speechNow = (isSpeechMethod?.invoke(vad) as? Boolean) == true
                        if (speechNow) {
                            if (activeSpeechBuf.size < sampleRate * 30) {
                                for (i in 0 until read) activeSpeechBuf.add(chunk[i])
                            }
                            val now = System.currentTimeMillis()
                            if (recognizerObj != null && now - lastPartialAt >= 700L && activeSpeechBuf.size >= 6_400) {
                                lastPartialAt = now
                                val partial = decodeSamples(activeSpeechBuf.toFloatArray())
                                if (partial.isNotBlank() && shouldListen()) {
                                    withContext(Dispatchers.Main) { onLivePartial(partial) }
                                }
                            }
                        }
                        while ((emptyMethod?.invoke(vad) as? Boolean) == false) {
                            val segment = frontMethod?.invoke(vad)
                            popMethod?.invoke(vad)
                            activeSpeechBuf.clear()
                            val segSamples = segment?.javaClass?.getMethod("getSamples")?.invoke(segment) as? FloatArray
                            if (segSamples != null) {
                                emitSegment(segSamples)
                            }
                        }
                    } else {
                        // Built-in RMS energy VAD so API STT works cleanly without local Silero weights
                        val now = System.currentTimeMillis()
                        if (!energySpeechActive) {
                            if (preRollFrames.size >= 6) preRollFrames.removeFirst()
                            preRollFrames.addLast(chunk)
                            if (rms >= 0.022f) {
                                energyOnsetCount++
                                if (energyOnsetCount >= 3) {
                                    energySpeechActive = true
                                    energyLastVoiceMs = now
                                    activeSpeechBuf.clear()
                                    for (pf in preRollFrames) {
                                        for (s in pf) activeSpeechBuf.add(s)
                                    }
                                    preRollFrames.clear()
                                }
                            } else {
                                energyOnsetCount = 0
                            }
                        } else {
                            if (activeSpeechBuf.size < sampleRate * 24) {
                                for (i in 0 until read) activeSpeechBuf.add(chunk[i])
                            }
                            if (rms >= 0.015f) {
                                energyLastVoiceMs = now
                            }
                            if (now - energyLastVoiceMs >= 620L || activeSpeechBuf.size >= sampleRate * 24) {
                                val seg = activeSpeechBuf.toFloatArray()
                                activeSpeechBuf.clear()
                                energySpeechActive = false
                                energyOnsetCount = 0
                                emitSegment(seg)
                            }
                        }
                    }
                }
            } finally {
                runCatching { recorder.stop() }
                runCatching { recorder.release() }
            }
        }
    }

    private val sampleRecordingFlag = AtomicBoolean(false)
    private var sampleRecordJob: Job? = null
    private val samplePcmLock = Any()
    private var samplePcmBuf = ArrayList<Short>(16_000 * 12)

    @SuppressLint("MissingPermission")
    fun startSampleRecording(
        onAmplitude: (Float) -> Unit,
        onElapsedSec: (Float) -> Unit,
        onError: (String) -> Unit,
    ) {
        stopSampleRecordingInternal()
        sampleRecordingFlag.set(true)
        synchronized(samplePcmLock) { samplePcmBuf.clear() }
        sampleRecordJob = scope.launch(Dispatchers.IO) {
            val sampleRate = 16_000
            val minBuf = AudioRecord.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            ).coerceAtLeast(3200)
            val recorder = runCatching {
                AudioRecord(
                    MediaRecorder.AudioSource.MIC,
                    sampleRate,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    minBuf * 2,
                )
            }.getOrNull()
            if (recorder == null || recorder.state != AudioRecord.STATE_INITIALIZED) {
                recorder?.release()
                sampleRecordingFlag.set(false)
                withContext(Dispatchers.Main) { onError("无法打开麦克风，请检查录音权限") }
                return@launch
            }
            val startedAt = System.currentTimeMillis()
            try {
                recorder.startRecording()
                val buf = ShortArray(1600)
                while (isActive && sampleRecordingFlag.get()) {
                    val read = recorder.read(buf, 0, buf.size)
                    if (read <= 0) continue
                    var sumSq = 0.0
                    synchronized(samplePcmLock) {
                        if (samplePcmBuf.size < sampleRate * 15) {
                            for (i in 0 until read) {
                                val s = buf[i]
                                samplePcmBuf.add(s)
                                val v = s / 32768.0
                                sumSq += v * v
                            }
                        }
                    }
                    val rms = sqrt(sumSq / read.coerceAtLeast(1)).toFloat()
                    val amp = (rms * 7f).coerceIn(0f, 1f)
                    val sec = ((System.currentTimeMillis() - startedAt) / 1000f).coerceAtMost(15f)
                    withContext(Dispatchers.Main) {
                        onAmplitude(amp)
                        onElapsedSec(sec)
                    }
                    if (sec >= 15f) {
                        sampleRecordingFlag.set(false)
                        break
                    }
                }
            } finally {
                runCatching { recorder.stop() }
                runCatching { recorder.release() }
            }
        }
    }

    fun stopSampleRecordingToWav(): ByteArray? {
        stopSampleRecordingInternal()
        val samples = synchronized(samplePcmLock) {
            if (samplePcmBuf.size < 16_000) return null
            val out = ShortArray(samplePcmBuf.size)
            for (i in samplePcmBuf.indices) out[i] = samplePcmBuf[i]
            samplePcmBuf.clear()
            out
        }
        return encodePcm16ToWav(samples, 16_000)
    }

    fun cancelSampleRecording() {
        stopSampleRecordingInternal()
        synchronized(samplePcmLock) { samplePcmBuf.clear() }
    }

    private fun stopSampleRecordingInternal() {
        sampleRecordingFlag.set(false)
        sampleRecordJob?.cancel()
        sampleRecordJob = null
    }

    fun stopVoiceCallListening() {
        stopCaptureInternal()
    }

    suspend fun prepareSpeechClip(
        text: String,
        ttsMode: VoiceTtsMode = VoiceTtsMode.Online,
        preferOnline: Boolean = true,
        edgeVoiceShortName: String = EDGE_VOICE_SPEAKERS.first().id,
        voiceApiUrl: String = "",
        voiceApiKey: String = "",
        voiceTtsModel: String = "",
        voiceTtsVoice: String = "",
        voiceCloneUrl: String = "",
        voiceCloneToken: String = "",
        clonedVoiceId: String = "",
        offlineSpeakerId: Int = 3,
        speed: Float = 1.0f,
        generation: Int = speakGeneration.get(),
    ): PreparedSpeechClip? = withContext(Dispatchers.IO) {
        val clean = stripMarkdownForSpeech(text)
        if (clean.isBlank()) return@withContext null
        if (generation != speakGeneration.get()) return@withContext null

        if (ttsMode == VoiceTtsMode.Api && voiceApiUrl.isNotBlank() && (voiceTtsModel.isNotBlank() || voiceTtsVoice.isNotBlank())) {
            val apiResult = runCatching {
                VoiceApiClient.synthesizeSpeech(
                    rawBaseUrl = voiceApiUrl,
                    apiKey = voiceApiKey,
                    model = voiceTtsModel,
                    voice = voiceTtsVoice,
                    text = clean,
                    speed = speed,
                    isCancelled = { generation != speakGeneration.get() },
                )
            }.getOrNull()
            if (apiResult != null && apiResult.first.size > 44 && generation == speakGeneration.get()) {
                return@withContext PreparedSpeechClip.ApiAudio(clean, apiResult.first, apiResult.second)
            }
            if (generation != speakGeneration.get()) return@withContext null
        }

        if (ttsMode == VoiceTtsMode.Cloned && voiceCloneUrl.isNotBlank() && clonedVoiceId.isNotBlank()) {
            val wav = runCatching {
                VoiceCloneClient.synthesizeWav(
                    baseUrl = voiceCloneUrl,
                    token = voiceCloneToken,
                    voiceId = clonedVoiceId,
                    text = clean,
                    isCancelled = { generation != speakGeneration.get() },
                )
            }.getOrNull()
            if (wav != null && wav.size > 44 && generation == speakGeneration.get()) {
                return@withContext PreparedSpeechClip.ClonedWav(clean, wav)
            }
            if (generation != speakGeneration.get()) return@withContext null
        }

        val mp3 = runCatching {
            EdgeTtsClient.synthesizeMp3(
                text = clean,
                voiceShortName = edgeVoiceShortName,
                isCancelled = { generation != speakGeneration.get() },
            )
        }.getOrNull()
        if (mp3 != null && mp3.isNotEmpty() && generation == speakGeneration.get()) {
            return@withContext PreparedSpeechClip.EdgeMp3(clean, mp3)
        }
        null
    }

    suspend fun playPreparedSpeechClip(
        clip: PreparedSpeechClip,
        generation: Int = speakGeneration.get(),
        onAmplitude: (Float) -> Unit = {},
        onProgress: (Float) -> Unit = {},
    ): Boolean = when (clip) {
        is PreparedSpeechClip.ApiAudio -> playTempAudioBytes(clip.audioBytes, clip.suffix, generation, onAmplitude, onProgress)
        is PreparedSpeechClip.ClonedWav -> playTempAudioBytes(clip.wavBytes, ".wav", generation, onAmplitude, onProgress)
        is PreparedSpeechClip.EdgeMp3 -> playTempAudioBytes(clip.mp3Bytes, ".mp3", generation, onAmplitude, onProgress)
        is PreparedSpeechClip.OfflinePcm -> playPcm16Samples(clip.pcm16, clip.sampleRate, generation, onAmplitude, onProgress)
    }

    suspend fun speakOnlineOrOffline(
        text: String,
        preferOnline: Boolean = true,
        edgeVoiceShortName: String = EDGE_VOICE_SPEAKERS.first().id,
        offlineSpeakerId: Int = 3,
        speed: Float = 1.05f,
        generation: Int = speakGeneration.get(),
        onAmplitude: (Float) -> Unit = {},
    ): Boolean {
        val clean = stripMarkdownForSpeech(text)
        if (clean.isBlank()) return true
        if (generation != speakGeneration.get()) return false
        val clip = prepareSpeechClip(
            text = clean,
            ttsMode = if (preferOnline) VoiceTtsMode.Online else VoiceTtsMode.Offline,
            preferOnline = preferOnline,
            edgeVoiceShortName = edgeVoiceShortName,
            offlineSpeakerId = offlineSpeakerId,
            speed = speed,
            generation = generation,
        ) ?: return false
        return playPreparedSpeechClip(clip, generation, onAmplitude)
    }

    private suspend fun playTempAudioBytes(
        audioBytes: ByteArray,
        suffix: String,
        generation: Int,
        onAmplitude: (Float) -> Unit,
        onProgress: (Float) -> Unit,
    ): Boolean = withContext(Dispatchers.IO) {
        if (generation != speakGeneration.get()) return@withContext false
        speakingFlag.set(true)
        var tempFile: File? = null
        var player: MediaPlayer? = null
        try {
            val file = File(context.cacheDir, "weft-tts-$generation-${System.nanoTime()}$suffix")
            file.writeBytes(audioBytes)
            tempFile = file

            val finished = AtomicBoolean(false)
            val mp = MediaPlayer().apply {
                setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                setDataSource(file.absolutePath)
                setOnCompletionListener { finished.set(true) }
                setOnErrorListener { _, _, _ ->
                    finished.set(true)
                    true
                }
                prepare()
            }
            player = mp
            activePlayer.set(mp)
            if (generation != speakGeneration.get() || !speakingFlag.get()) {
                return@withContext false
            }
            mp.start()

            var phase = 0f
            val totalDurationMs = runCatching { mp.duration }.getOrDefault(0)
            while (!finished.get() && generation == speakGeneration.get() && speakingFlag.get()) {
                val stillPlaying = runCatching { mp.isPlaying }.getOrDefault(false)
                if (!stillPlaying && finished.get()) break
                phase += 0.55f
                val syntheticAmp = (0.35f + 0.35f * kotlin.math.abs(kotlin.math.sin(phase.toDouble())).toFloat())
                val posMs = runCatching { mp.currentPosition }.getOrDefault(0)
                val progress = if (totalDurationMs > 0) (posMs.toFloat() / totalDurationMs.toFloat()).coerceIn(0f, 1f) else 0f
                scope.launch(Dispatchers.Main) {
                    onAmplitude(syntheticAmp)
                    onProgress(progress)
                }
                delay(45L)
            }
            if (generation == speakGeneration.get()) {
                scope.launch(Dispatchers.Main) { onProgress(1f) }
            }
            generation == speakGeneration.get()
        } catch (t: Throwable) {
            runCatching { com.memoweft.weftmate.mobile.RunDiagnostics.failed("voice.edge_tts.failure", "edge-tts", t) }
            false
        } finally {
            val mp = player
            if (mp != null) {
                activePlayer.compareAndSet(mp, null)
                runCatching { if (mp.isPlaying) mp.stop() }
                runCatching { mp.release() }
            }
            tempFile?.delete()
            if (generation == speakGeneration.get()) {
                speakingFlag.set(false)
                postSpeechCooldownUntilMs = System.currentTimeMillis() + 450L
            }
        }
    }

    private suspend fun playPcm16Samples(
        pcm16: ShortArray,
        sampleRate: Int,
        generation: Int,
        onAmplitude: (Float) -> Unit,
        onProgress: (Float) -> Unit,
    ): Boolean = withContext(Dispatchers.IO) {
        if (generation != speakGeneration.get()) return@withContext false
        speakingFlag.set(true)
        var track: AudioTrack? = null
        try {
            val minBufBytes = AudioTrack.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            if (minBufBytes <= 0) {
                return@withContext false
            }
            val bufferBytes = maxOf(minBufBytes * 2, sampleRate / 5 * 2)
            val createdTrack = AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(sampleRate)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build(),
                )
                .setBufferSizeInBytes(bufferBytes)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build()

            if (createdTrack.state != AudioTrack.STATE_INITIALIZED) {
                runCatching { createdTrack.release() }
                return@withContext false
            }
            track = createdTrack
            activeTrack.set(createdTrack)
            createdTrack.play()

            // Stream in ~40ms chunks for responsive interrupt and live waveform animation
            val chunkShorts = (sampleRate / 25).coerceAtLeast(512)
            var offset = 0
            while (offset < pcm16.size && generation == speakGeneration.get() && speakingFlag.get()) {
                val count = minOf(chunkShorts, pcm16.size - offset)
                var sumSq = 0.0
                val step = (count / 32).coerceAtLeast(1)
                var n = 0
                var i = 0
                while (i < count) {
                    val v = pcm16[offset + i] / 32768.0
                    sumSq += v * v
                    n++
                    i += step
                }
                val amp = (sqrt(sumSq / n.coerceAtLeast(1)).toFloat() * 4.5f).coerceIn(0.08f, 1f)
                val progress = if (pcm16.isNotEmpty()) (offset.toFloat() / pcm16.size.toFloat()).coerceIn(0f, 1f) else 1f
                scope.launch(Dispatchers.Main) {
                    onAmplitude(amp)
                    onProgress(progress)
                }

                val written = createdTrack.write(pcm16, offset, count, AudioTrack.WRITE_BLOCKING)
                if (written <= 0) break
                offset += written
            }
            if (generation == speakGeneration.get()) {
                scope.launch(Dispatchers.Main) { onProgress(1f) }
            }
            generation == speakGeneration.get()
        } catch (t: Throwable) {
            runCatching { com.memoweft.weftmate.mobile.RunDiagnostics.failed("voice.tts.failure", "local-voice", t) }
            false
        } finally {
            val t = track
            if (t != null) {
                activeTrack.compareAndSet(t, null)
                runCatching { t.pause() }
                runCatching { t.flush() }
                runCatching { t.stop() }
                runCatching { t.release() }
            }
            if (generation == speakGeneration.get()) {
                speakingFlag.set(false)
                postSpeechCooldownUntilMs = System.currentTimeMillis() + 450L
            }
        }
    }

    suspend fun speakSentence(
        text: String,
        speakerId: Int = 3,
        speed: Float = 1.05f,
        generation: Int = speakGeneration.get(),
        onAmplitude: (Float) -> Unit = {},
    ): Boolean {
        val clip = prepareSpeechClip(
            text = text,
            preferOnline = false,
            offlineSpeakerId = speakerId,
            speed = speed,
            generation = generation,
        ) ?: return false
        return playPreparedSpeechClip(clip, generation, onAmplitude)
    }

    fun nextSpeakGeneration(): Int = speakGeneration.incrementAndGet()
    fun currentSpeakGeneration(): Int = speakGeneration.get()

    fun stopSpeaking() {
        speakGeneration.incrementAndGet()
        speakingFlag.set(false)
        postSpeechCooldownUntilMs = 0L
        EdgeTtsClient.cancelActive()
        VoiceCloneClient.cancelActive()
        VoiceApiClient.cancelActive()
        val mp = activePlayer.getAndSet(null)
        if (mp != null) {
            runCatching { if (mp.isPlaying) mp.stop() }
            runCatching { mp.release() }
        }
        val track = activeTrack.getAndSet(null)
        if (track != null) {
            runCatching { track.pause() }
            runCatching { track.flush() }
            runCatching { track.stop() }
            runCatching { track.release() }
        }
    }

    fun isSpeaking(): Boolean = speakingFlag.get()

    fun dispose() {
        stopCaptureInternal()
        stopSpeaking()
        runCatching { recognizerObj?.javaClass?.getMethod("release")?.invoke(recognizerObj) }
        runCatching { vadObj?.javaClass?.getMethod("release")?.invoke(vadObj) }
        runCatching { ttsObj?.javaClass?.getMethod("release")?.invoke(ttsObj) }
        recognizerObj = null
        vadObj = null
        ttsObj = null
    }

    private fun stopCaptureInternal() {
        recordingFlag.set(false)
        captureJob?.cancel()
        captureJob = null
        partialJob?.cancel()
        partialJob = null
    }

    private fun decodeSamples(samples: FloatArray): String {
        val recognizer = recognizerObj ?: return ""
        return synchronized(asrLock) {
            runCatching {
                val stream = recognizer.javaClass.getMethod("createStream").invoke(recognizer)
                try {
                    stream.javaClass.getMethod(
                        "acceptWaveform",
                        FloatArray::class.java,
                        Int::class.javaPrimitiveType,
                    ).invoke(stream, samples, 16_000)
                    recognizer.javaClass.getMethod("decode", stream.javaClass).invoke(recognizer, stream)
                    val result = recognizer.javaClass.getMethod("getResult", stream.javaClass).invoke(recognizer, stream)
                    val rawText = result.javaClass.getMethod("getText").invoke(result) as? String ?: ""
                    cleanAsrOutput(rawText)
                } finally {
                    runCatching { stream.javaClass.getMethod("release").invoke(stream) }
                }
            }.getOrDefault("")
        }
    }

    private fun createSenseVoiceRecognizer(assets: AssetManager?, baseDir: String): Any? = runCatching {
        val senseCfgCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineSenseVoiceModelConfig")
        val senseCfg = senseCfgCls.getDeclaredConstructor().newInstance()
        senseCfgCls.getMethod("setModel", String::class.java).invoke(senseCfg, "$baseDir/model.int8.onnx")
        senseCfgCls.getMethod("setLanguage", String::class.java).invoke(senseCfg, "auto")
        senseCfgCls.getMethod("setUseInverseTextNormalization", Boolean::class.javaPrimitiveType).invoke(senseCfg, true)

        val modelCfgCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineModelConfig")
        val modelCfg = modelCfgCls.getDeclaredConstructor().newInstance()
        modelCfgCls.getMethod("setSenseVoice", senseCfgCls).invoke(modelCfg, senseCfg)
        modelCfgCls.getMethod("setTokens", String::class.java).invoke(modelCfg, "$baseDir/tokens.txt")
        modelCfgCls.getMethod("setNumThreads", Int::class.javaPrimitiveType).invoke(modelCfg, 4)
        modelCfgCls.getMethod("setProvider", String::class.java).invoke(modelCfg, "cpu")
        modelCfgCls.getMethod("setDebug", Boolean::class.javaPrimitiveType).invoke(modelCfg, false)

        val recCfgCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineRecognizerConfig")
        val recCfg = recCfgCls.getDeclaredConstructor().newInstance()
        recCfgCls.getMethod("setModelConfig", modelCfgCls).invoke(recCfg, modelCfg)

        val recCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineRecognizer")
        recCls.getConstructor(AssetManager::class.java, recCfgCls).newInstance(assets, recCfg)
    }.getOrNull()

    private fun createSileroVad(assets: AssetManager?, modelPath: String): Any? = runCatching {
        val sileroCls = Class.forName("com.k2fsa.sherpa.onnx.SileroVadModelConfig")
        val silero = sileroCls.getDeclaredConstructor().newInstance()
        sileroCls.getMethod("setModel", String::class.java).invoke(silero, modelPath)
        sileroCls.getMethod("setThreshold", Float::class.javaPrimitiveType).invoke(silero, 0.62f)
        sileroCls.getMethod("setMinSilenceDuration", Float::class.javaPrimitiveType).invoke(silero, 0.55f)
        sileroCls.getMethod("setMinSpeechDuration", Float::class.javaPrimitiveType).invoke(silero, 0.32f)
        sileroCls.getMethod("setWindowSize", Int::class.javaPrimitiveType).invoke(silero, 512)
        sileroCls.getMethod("setMaxSpeechDuration", Float::class.javaPrimitiveType).invoke(silero, 30.0f)

        val vadCfgCls = Class.forName("com.k2fsa.sherpa.onnx.VadModelConfig")
        val vadCfg = vadCfgCls.getDeclaredConstructor().newInstance()
        vadCfgCls.getMethod("setSileroVadModelConfig", sileroCls).invoke(vadCfg, silero)
        vadCfgCls.getMethod("setSampleRate", Int::class.javaPrimitiveType).invoke(vadCfg, 16_000)
        vadCfgCls.getMethod("setNumThreads", Int::class.javaPrimitiveType).invoke(vadCfg, 2)
        vadCfgCls.getMethod("setProvider", String::class.java).invoke(vadCfg, "cpu")
        vadCfgCls.getMethod("setDebug", Boolean::class.javaPrimitiveType).invoke(vadCfg, false)

        val vadCls = Class.forName("com.k2fsa.sherpa.onnx.Vad")
        vadCls.getConstructor(AssetManager::class.java, vadCfgCls).newInstance(assets, vadCfg)
    }.getOrNull()

    private fun ensureTtsDataExtracted(): File {
        val base = File(context.noBackupFilesDir, "voice-models/tts")
        val marker = File(base, ".extracted-v1")
        if (marker.isFile) return base
        copyAssetSubtree("voice-models/tts/espeak-ng-data", File(base, "espeak-ng-data"))
        copyAssetSubtree("voice-models/tts/dict", File(base, "dict"))
        base.mkdirs()
        marker.writeText("ok")
        return base
    }

    private fun copyAssetSubtree(assetPath: String, dest: File) {
        val children = context.assets.list(assetPath) ?: return
        if (children.isEmpty()) {
            dest.parentFile?.mkdirs()
            context.assets.open(assetPath).use { input ->
                dest.outputStream().use { output -> input.copyTo(output) }
            }
        } else {
            dest.mkdirs()
            for (child in children) {
                copyAssetSubtree("$assetPath/$child", File(dest, child))
            }
        }
    }

    private fun createKokoroTts(assets: AssetManager?, baseDir: String, extractedDir: File): Any? = runCatching {
        val kokoroCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTtsKokoroModelConfig")
        val kokoro = kokoroCls.getDeclaredConstructor().newInstance()
        kokoroCls.getMethod("setModel", String::class.java).invoke(kokoro, "$baseDir/model.int8.onnx")
        kokoroCls.getMethod("setVoices", String::class.java).invoke(kokoro, "$baseDir/voices.bin")
        kokoroCls.getMethod("setTokens", String::class.java).invoke(kokoro, "$baseDir/tokens.txt")
        kokoroCls.getMethod("setLexicon", String::class.java)
            .invoke(kokoro, "$baseDir/lexicon-us-en.txt,$baseDir/lexicon-zh.txt")
        kokoroCls.getMethod("setDataDir", String::class.java)
            .invoke(kokoro, File(extractedDir, "espeak-ng-data").absolutePath)
        kokoroCls.getMethod("setDictDir", String::class.java)
            .invoke(kokoro, File(extractedDir, "dict").absolutePath)
        kokoroCls.getMethod("setLengthScale", Float::class.javaPrimitiveType).invoke(kokoro, 1.0f)

        val ttsModelCfgCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTtsModelConfig")
        val ttsModelCfg = ttsModelCfgCls.getDeclaredConstructor().newInstance()
        ttsModelCfgCls.getMethod("setKokoro", kokoroCls).invoke(ttsModelCfg, kokoro)
        ttsModelCfgCls.getMethod("setNumThreads", Int::class.javaPrimitiveType).invoke(ttsModelCfg, 4)
        ttsModelCfgCls.getMethod("setProvider", String::class.java).invoke(ttsModelCfg, "cpu")
        ttsModelCfgCls.getMethod("setDebug", Boolean::class.javaPrimitiveType).invoke(ttsModelCfg, false)

        val ttsCfgCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTtsConfig")
        val ttsCfg = ttsCfgCls.getDeclaredConstructor().newInstance()
        ttsCfgCls.getMethod("setModel", ttsModelCfgCls).invoke(ttsCfg, ttsModelCfg)
        ttsCfgCls.getMethod("setRuleFsts", String::class.java)
            .invoke(ttsCfg, "$baseDir/phone-zh.fst,$baseDir/date-zh.fst,$baseDir/number-zh.fst")
        ttsCfgCls.getMethod("setMaxNumSentences", Int::class.javaPrimitiveType).invoke(ttsCfg, 1)

        val ttsCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTts")
        ttsCls.getConstructor(AssetManager::class.java, ttsCfgCls).newInstance(assets, ttsCfg)
    }.getOrNull()
}

internal fun floatToPcm16(samples: FloatArray): ShortArray {
    val out = ShortArray(samples.size)
    for (i in samples.indices) {
        val clamped = samples[i].coerceIn(-1.0f, 1.0f)
        out[i] = (clamped * 32767.0f).toInt().coerceIn(-32768, 32767).toShort()
    }
    return out
}

internal data class SpeechActivityStats(
    val durationSec: Float,
    val voicedFrames: Int,
    val p90Rms: Float,
    val hasSpeech: Boolean,
)

private val PHANTOM_FILLERS = setOf(
    "嗯", "嗯嗯", "呃", "呃呃", "啊", "啊啊", "哦", "噢", "唔", "诶", "哎", "哼", "哈",
    "字幕", "谢谢观看", "感谢观看", "thankyou", "thanksforwatching", "um", "uh", "hmm",
)

internal fun evaluateSpeechActivity(samples: FloatArray, sampleRate: Int = 16_000): SpeechActivityStats {
    if (samples.isEmpty() || sampleRate <= 0) return SpeechActivityStats(0f, 0, 0f, false)
    val durationSec = samples.size.toFloat() / sampleRate.toFloat()
    val frameSize = (sampleRate / 50).coerceAtLeast(160) // 20ms frame
    val rmsList = ArrayList<Float>((samples.size / frameSize).coerceAtLeast(1))
    var voicedFrames = 0
    var pos = 0
    while (pos < samples.size) {
        val end = minOf(samples.size, pos + frameSize)
        val count = end - pos
        var sumSq = 0.0
        for (i in pos until end) {
            val v = samples[i].toDouble()
            sumSq += v * v
        }
        val rms = kotlin.math.sqrt(sumSq / count.coerceAtLeast(1)).toFloat()
        rmsList += rms
        if (rms >= 0.015f) voicedFrames++
        pos = end
    }
    rmsList.sort()
    val p90Rms = if (rmsList.isNotEmpty()) {
        rmsList[minOf(rmsList.lastIndex, (rmsList.size * 0.9f).toInt())]
    } else 0f
    return SpeechActivityStats(
        durationSec = durationSec,
        voicedFrames = voicedFrames,
        p90Rms = p90Rms,
        hasSpeech = voicedFrames >= 6 && p90Rms >= 0.015f,
    )
}

internal fun filterPhantomFillerTranscript(
    rawText: String,
    stats: SpeechActivityStats,
    isContinuousCall: Boolean,
): String {
    val clean = cleanAsrOutput(rawText)
    if (clean.isBlank()) return ""
    val core = clean.replace(Regex("[\\p{P}\\p{S}\\s]+"), "").lowercase()
    if (core.isEmpty()) return ""
    if (core in PHANTOM_FILLERS) {
        val minDur = if (isContinuousCall) 1.25f else 0.55f
        val minRms = if (isContinuousCall) 0.04f else 0.022f
        if (stats.durationSec < minDur || stats.p90Rms < minRms) return ""
    }
    return clean
}

internal fun cleanAsrOutput(raw: String): String =
    raw.replace(Regex("<\\|[^|>]+\\|>"), "")
        .replace(Regex("\\s+"), " ")
        .trim()

internal fun stripMarkdownForSpeech(raw: String): String {
    var text = raw
    text = text.replace(Regex("```[\\s\\S]*?```"), " 代码块 ")
    text = text.replace(Regex("`([^`]+)`"), "$1")
    text = text.replace(Regex("!\\[[^\\]]*\\]\\([^)]*\\)"), "")
    text = text.replace(Regex("\\[([^\\]]+)\\]\\([^)]*\\)"), "$1")
    text = text.replace(Regex("https?://\\S+"), "")
    text = text.replace(Regex("^\\s{0,3}#{1,6}\\s+", RegexOption.MULTILINE), "")
    text = text.replace(Regex("^\\s*[-*+]\\s+", RegexOption.MULTILINE), "")
    text = text.replace(Regex("^\\s*\\|?\\s*:?-{3,}:?\\s*(\\|\\s*:?-{3,}:?\\s*)+\\|?\\s*$", RegexOption.MULTILINE), "")
    text = text.replace(Regex("(?m)^\\s*[-*_]{3,}\\s*$"), " ")
    text = text.replace(Regex("\\s+-{3,}\\s+"), " ")
    text = text.replace("|", "，")
    text = text.replace(Regex("[*_~>]+"), "")
    text = text.replace(Regex("\\s+"), " ")
    return text.trim()
}

internal fun extractSpeakableSentences(text: String, flush: Boolean): Pair<List<String>, String> {
    if (text.isEmpty()) return emptyList<String>() to ""
    val out = mutableListOf<String>()
    var start = 0
    val terminators = setOf('。', '！', '？', '!', '?', '\n', '；', ';')
    for (i in text.indices) {
        val ch = text[i]
        if (ch in terminators) {
            val piece = text.substring(start, i + 1).trim()
            if (piece.length >= 2) {
                out += piece
            }
            start = i + 1
        }
    }
    val remaining = text.substring(start)
    if (flush) {
        val tail = remaining.trim()
        if (tail.isNotEmpty()) out += tail
        return out to ""
    }
    return out to remaining
}

/**
 * Extracts cohesive speech chunks so Edge Neural TTS speaks naturally without artificial
 * 1-2s pauses between short sentences:
 * - When [flush] is true (reply completed), coalesces adjacent sentences up to [maxChunkChars]
 *   so short/medium paragraphs play as one seamless natural utterance.
 * - While streaming, waits until the first chunk reaches [firstChunkMinChars] (or a natural
 *   long clause), and groups subsequent sentences up to [maxChunkChars] for lookahead prefetch.
 */
internal fun extractCohesiveSpeechChunks(
    buffer: String,
    flush: Boolean,
    isFirstChunk: Boolean,
    firstChunkMinChars: Int = 8,
    maxChunkChars: Int = 200,
): Pair<List<String>, String> {
    if (buffer.isEmpty()) return emptyList<String>() to ""
    val (rawSentences, rawRest) = extractSpeakableSentences(buffer, flush = flush)
    if (rawSentences.isEmpty()) return emptyList<String>() to buffer

    val chunks = mutableListOf<String>()
    val current = StringBuilder()
    var first = isFirstChunk
    val totalLength = rawSentences.sumOf { it.trim().length }
    val splitFastLead = flush && isFirstChunk && totalLength > 120

    for (sentence in rawSentences) {
        val cleanSentence = sentence.trim()
        if (cleanSentence.isEmpty()) continue
        if (current.isNotEmpty() && current.length + cleanSentence.length + 1 > maxChunkChars) {
            chunks += current.toString().trim()
            current.clear()
            first = false
        }
        if (current.isNotEmpty()) current.append(' ')
        current.append(cleanSentence)

        // Emit a fast lead-in chunk for streaming OR long completed replies so TTS starts immediately while rest prefetches
        if (first && ((!flush && current.length >= firstChunkMinChars) || (splitFastLead && current.length >= 28))) {
            chunks += current.toString().trim()
            current.clear()
            first = false
        }
    }

    if (flush) {
        if (current.isNotEmpty()) {
            chunks += current.toString().trim()
        }
        return chunks to ""
    }

    // While still streaming: if we haven't met the threshold for a cohesive chunk yet, hold it in rest
    val minReady = if (first) firstChunkMinChars else 64
    if (current.isNotEmpty()) {
        if (current.length >= minReady) {
            chunks += current.toString().trim()
            return chunks to rawRest
        }
        val carried = if (rawRest.isBlank()) current.toString() else "${current} $rawRest"
        return chunks to carried
    }
    return chunks to rawRest
}
