import AVFoundation
import Foundation
import Speech
import SwiftUI
import WeftMateCore

enum PhoneVoiceTtsMode: String, Sendable {
    case cloned
    case online
}

enum PhoneVoiceCallPhase: Equatable, Sendable {
    case idle
    case listening
    case thinking
    case speaking
}

struct PhoneVoiceTranscriptItem: Identifiable, Equatable, Sendable {
    let id = UUID()
    let isUser: Bool
    let text: String
}

/// Bridges non-Sendable AVAudioEngine tap & SFSpeechAudioBufferRecognitionRequest cleanly under Swift 6 strict concurrency.
private final class PhoneAudioTapBridge: @unchecked Sendable {
    let request: SFSpeechAudioBufferRecognitionRequest
    init(request: SFSpeechAudioBufferRecognitionRequest) { self.request = request }

    nonisolated func install(
        on inputNode: AVAudioInputNode,
        format: AVAudioFormat,
        onAmplitude: @escaping @Sendable (Float) -> Void
    ) {
        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            self.request.append(buffer)
            let rms = Self.computeNormalizedRMS(buffer)
            onAmplitude(rms)
        }
    }

    private nonisolated static func computeNormalizedRMS(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let channelData = buffer.floatChannelData?[0] else { return 0 }
        let count = Int(buffer.frameLength)
        guard count > 0 else { return 0 }
        var sum: Float = 0
        for i in 0..<count {
            let sample = channelData[i]
            sum += sample * sample
        }
        let rms = sqrt(sum / Float(count))
        return min(1.0, max(0.0, rms * 8.5))
    }

    nonisolated static func startRecognition(
        recognizer: SFSpeechRecognizer,
        request: SFSpeechAudioBufferRecognitionRequest,
        onEvent: @escaping @Sendable (String, Bool, String?) -> Void
    ) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, error in
            let text = result?.bestTranscription.formattedString ?? ""
            let isFinal = result?.isFinal ?? false
            onEvent(text, isFinal, error?.localizedDescription)
        }
    }
}

private enum PhoneVoicePermissions {
    nonisolated static func requestMic() async -> Bool {
        await withCheckedContinuation { continuation in
            AVAudioApplication.requestRecordPermission { granted in
                continuation.resume(returning: granted)
            }
        }
    }

    nonisolated static func requestSpeech() async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
    }
}

/// Unified iOS voice engine powering:
/// 1. Full-screen real-time Voice Call (SFSpeechRecognizer + AVAudioEngine + IndexTTS-2.5 / Edge Neural TTS)
/// 2. Hold-to-talk Voice Bar transcription on the mic button
/// 3. 5-second live mic sample capture for zero-shot voice cloning
@MainActor final class PhoneVoiceCallEngine: NSObject, ObservableObject {
    static let shared = PhoneVoiceCallEngine()

    // MARK: - Published UI state
    @Published var callActive = false
    @Published var phase: PhoneVoiceCallPhase = .idle
    @Published var muted = false
    @Published var amplitude: CGFloat = 0
    @Published var userSubtitle = ""
    @Published var aiSubtitle = ""
    @Published var speakProgress: Double = 0
    @Published var notice: String?
    @Published var transcript: [PhoneVoiceTranscriptItem] = []

    // Hold-to-talk Voice Bar
    @Published var voiceBarActive = false
    @Published var voiceBarText = ""
    private var voiceBarOnCommit: ((String) -> Void)?

    // Voice & Clone settings
    @Published var ttsMode: PhoneVoiceTtsMode = .online
    @Published var selectedEdgeVoiceID: String = PhoneEdgeVoices.all[0].id
    @Published var voiceCloneURL: String = ""
    @Published var voiceCloneToken: String = ""
    @Published var clonedVoices: [PhoneClonedVoiceItem] = []
    @Published var selectedClonedVoiceID: String = ""
    @Published var voiceCloneBusy = false
    @Published var voiceCloneStatus = ""

    // 5-second sample capture for voice cloning
    @Published var sampleRecording = false
    @Published var sampleElapsedSec: Double = 0
    @Published var pendingImportFileName = ""
    @Published var pendingImportData: Data?
    @Published var showImportNameDialog = false

    // Active chat bridge closures (bound when starting Voice Call)
    private var sendUtteranceHandler: ((String) async -> String?)?
    private var stopReplyHandler: (() -> Void)?
    @Published var activeModelName: String = "WeftMate"

    // Audio / Speech internals
    private let audioEngine = AVAudioEngine()
    private let speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")) ?? SFSpeechRecognizer()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var activeTapBridge: PhoneAudioTapBridge?
    private var listenCaptureID: Int = 0
    private var silenceCommitTask: Task<Void, Never>?
    private var speechGeneration: Int = 0
    private var speakTask: Task<Void, Never>?
    private var replyTask: Task<Void, Never>?
    private var activePlayer: AVAudioPlayer?
    private var meterTimer: Timer?
    private var sampleRecorder: AVAudioRecorder?
    private var sampleTimer: Timer?
    private var sampleFileURL: URL?

    private enum Keys {
        static let ttsMode = "weftmate.ios.voice.ttsMode"
        static let edgeVoice = "weftmate.ios.voice.edgeVoice"
        static let cloneURL = "weftmate.ios.voice.cloneURL"
        static let cloneToken = "weftmate.ios.voice.cloneToken"
        static let clonedID = "weftmate.ios.voice.clonedID"
    }

    var speakerLabel: String {
        if ttsMode == .cloned, let match = clonedVoices.first(where: { $0.id == selectedClonedVoiceID }) {
            return match.name
        }
        return PhoneEdgeVoices.resolve(selectedEdgeVoiceID).label
    }

    var speakerShortLabel: String {
        speakerLabel.components(separatedBy: " · ").first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? speakerLabel
    }

    override init() {
        super.init()
        let ud = UserDefaults.standard
        let savedMode = ud.string(forKey: Keys.ttsMode) ?? "online"
        self.ttsMode = savedMode == "cloned" ? .cloned : .online
        self.selectedEdgeVoiceID = ud.string(forKey: Keys.edgeVoice) ?? PhoneEdgeVoices.all[0].id
        self.voiceCloneURL = ud.string(forKey: Keys.cloneURL) ?? "https://weftmate.com/voice-clone"
        self.voiceCloneToken = ud.string(forKey: Keys.cloneToken) ?? ""
        self.selectedClonedVoiceID = ud.string(forKey: Keys.clonedID) ?? ""
    }

    // MARK: - Voice Selection & Cloning

    func selectTtsMode(_ mode: PhoneVoiceTtsMode) {
        ttsMode = mode
        UserDefaults.standard.set(mode.rawValue, forKey: Keys.ttsMode)
        if mode == .cloned {
            refreshClonedVoices(silent: false)
        }
    }

    func selectEdgeVoice(_ id: String) {
        selectedEdgeVoiceID = id
        ttsMode = .online
        UserDefaults.standard.set(id, forKey: Keys.edgeVoice)
        UserDefaults.standard.set(PhoneVoiceTtsMode.online.rawValue, forKey: Keys.ttsMode)
    }

    func selectClonedVoice(_ id: String) {
        selectedClonedVoiceID = id
        ttsMode = .cloned
        UserDefaults.standard.set(id, forKey: Keys.clonedID)
        UserDefaults.standard.set(PhoneVoiceTtsMode.cloned.rawValue, forKey: Keys.ttsMode)
    }

    func saveCloneServer(url: String, token: String) {
        voiceCloneURL = url.trimmingCharacters(in: .whitespacesAndNewlines)
        voiceCloneToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        UserDefaults.standard.set(voiceCloneURL, forKey: Keys.cloneURL)
        UserDefaults.standard.set(voiceCloneToken, forKey: Keys.cloneToken)
        refreshClonedVoices(silent: false)
    }

    func refreshClonedVoices(silent: Bool = true) {
        let url = voiceCloneURL
        let token = voiceCloneToken
        guard !url.isEmpty else {
            voiceCloneStatus = "未配置电脑克隆服务地址"
            return
        }
        Task {
            voiceCloneBusy = true
            let res = await PhoneVoiceCloneClient.shared.fetchVoices(baseURL: url, token: token)
            voiceCloneBusy = false
            if res.ok {
                clonedVoices = res.voices
                if selectedClonedVoiceID.isEmpty, let first = res.voices.first {
                    selectedClonedVoiceID = first.id
                    UserDefaults.standard.set(first.id, forKey: Keys.clonedID)
                }
                voiceCloneStatus = res.modelLoaded
                    ? "电脑显卡已就绪 · \(res.voices.count) 个音色"
                    : "已连接服务 · \(res.voices.count) 个音色"
            } else {
                voiceCloneStatus = res.error
                if !silent { notice = res.error }
            }
        }
    }

    func stageImportedAudio(url: URL) {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: url), data.count >= 2048 else {
            notice = "音频文件无法读取或过短"
            return
        }
        guard data.count <= 24 * 1024 * 1024 else {
            notice = "音频文件不能超过 24 MB"
            return
        }
        pendingImportFileName = url.lastPathComponent
        pendingImportData = data
        showImportNameDialog = true
    }

    func commitPendingImport(name: String) {
        guard let data = pendingImportData else { return }
        let fileName = pendingImportFileName
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanName.isEmpty else { return }
        showImportNameDialog = false
        pendingImportData = nil
        pendingImportFileName = ""
        let url = voiceCloneURL
        let token = voiceCloneToken
        Task {
            voiceCloneBusy = true
            let res = await PhoneVoiceCloneClient.shared.importVoice(
                baseURL: url,
                token: token,
                name: cleanName,
                fileName: fileName,
                audioData: data
            )
            voiceCloneBusy = false
            if res.ok {
                clonedVoices = res.voices
                if let created = res.voice {
                    selectClonedVoice(created.id)
                }
                voiceCloneStatus = "已导入「\(cleanName)」"
            } else {
                notice = res.error
                voiceCloneStatus = res.error
            }
        }
    }

    func deleteClonedVoice(_ id: String) {
        let url = voiceCloneURL
        let token = voiceCloneToken
        Task {
            voiceCloneBusy = true
            let res = await PhoneVoiceCloneClient.shared.deleteVoice(baseURL: url, token: token, voiceID: id)
            voiceCloneBusy = false
            if res.ok {
                clonedVoices = res.voices
                if selectedClonedVoiceID == id {
                    selectedClonedVoiceID = res.voices.first?.id ?? ""
                    UserDefaults.standard.set(selectedClonedVoiceID, forKey: Keys.clonedID)
                }
            }
        }
    }

    // MARK: - 5-Second Live Mic Sample Recording

    func startSampleCapture() {
        Task {
            let allowed = await requestMicPermission()
            guard allowed else {
                notice = "请先在系统设置中开启麦克风权限"
                return
            }
            stopListeningInternal()
            stopPlaybackInternal()
            let session = AVAudioSession.sharedInstance()
            try? session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothA2DP])
            try? session.setActive(true)

            let fileURL = FileManager.default.temporaryDirectory.appendingPathComponent("weft_sample_\(UUID().uuidString).wav")
            let settings: [String: Any] = [
                AVFormatIDKey: kAudioFormatLinearPCM,
                AVSampleRateKey: 24_000,
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsFloatKey: false,
                AVLinearPCMIsBigEndianKey: false,
            ]
            guard let recorder = try? AVAudioRecorder(url: fileURL, settings: settings) else {
                notice = "无法初始化录音器"
                return
            }
            recorder.record(forDuration: 8.0)
            sampleRecorder = recorder
            sampleFileURL = fileURL
            sampleElapsedSec = 0
            sampleRecording = true

            sampleTimer?.invalidate()
            sampleTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, self.sampleRecording else { return }
                    self.sampleElapsedSec += 0.1
                    if self.sampleElapsedSec >= 8.0 {
                        self.finishSampleCapture()
                    }
                }
            }
        }
    }

    func finishSampleCapture() {
        sampleTimer?.invalidate()
        sampleTimer = nil
        sampleRecorder?.stop()
        sampleRecorder = nil
        sampleRecording = false
        guard let fileURL = sampleFileURL else { return }
        sampleFileURL = nil
        defer { try? FileManager.default.removeItem(at: fileURL) }
        guard let data = try? Data(contentsOf: fileURL), data.count > 24_000 else {
            notice = "录音时间太短，请至少录制 2 秒清晰人声"
            return
        }
        pendingImportFileName = "mic-sample.wav"
        pendingImportData = data
        showImportNameDialog = true
    }

    func cancelSampleCapture() {
        sampleTimer?.invalidate()
        sampleTimer = nil
        sampleRecorder?.stop()
        sampleRecorder = nil
        sampleRecording = false
        if let url = sampleFileURL {
            try? FileManager.default.removeItem(at: url)
            sampleFileURL = nil
        }
    }

    // MARK: - Hold-to-Talk Voice Bar

    func startVoiceBar(onCommit: @escaping (String) -> Void) {
        guard !callActive else { return }
        voiceBarOnCommit = onCommit
        voiceBarText = ""
        voiceBarActive = true
        Task {
            let ok = await requestVoicePermissions()
            guard ok, voiceBarActive else {
                voiceBarActive = false
                return
            }
            startSpeechCapture(autoCommitOnSilence: false)
        }
    }

    func finishVoiceBar(send: Bool) {
        guard voiceBarActive else { return }
        let captured = voiceBarText.trimmingCharacters(in: .whitespacesAndNewlines)
        let commit = voiceBarOnCommit
        voiceBarActive = false
        voiceBarText = ""
        voiceBarOnCommit = nil
        stopListeningInternal()
        if send && !captured.isEmpty {
            commit?(captured)
        }
    }

    // MARK: - Full-Screen Voice Call

    func startCall(
        modelName: String,
        sendUtterance: @escaping (String) async -> String?,
        stopReply: @escaping () -> Void
    ) {
        activeModelName = modelName
        sendUtteranceHandler = sendUtterance
        stopReplyHandler = stopReply
        userSubtitle = ""
        aiSubtitle = ""
        speakProgress = 0
        amplitude = 0
        muted = false
        notice = nil
        transcript = []
        callActive = true
        phase = .listening

        if !voiceCloneURL.isEmpty {
            refreshClonedVoices(silent: true)
        }

        Task {
            let ok = await requestVoicePermissions()
            guard ok else {
                notice = "需要麦克风与语音识别权限才能进行语音通话"
                endCall()
                return
            }
            guard callActive else { return }
            beginListeningTurn()
        }
    }

    func toggleMute() {
        muted.toggle()
        if muted {
            stopListeningInternal()
            amplitude = 0
        } else if callActive && phase == .listening {
            beginListeningTurn()
        }
    }

    func interruptAndListen() {
        speechGeneration += 1
        stopReplyHandler?()
        replyTask?.cancel()
        replyTask = nil
        stopPlaybackInternal()
        Task {
            await PhoneEdgeTtsClient.shared.cancelAll()
            await PhoneVoiceCloneClient.shared.cancelAll()
        }
        aiSubtitle = ""
        speakProgress = 0
        if callActive {
            phase = .listening
            if !muted {
                beginListeningTurn()
            }
        }
    }

    func endCall() {
        speechGeneration += 1
        callActive = false
        phase = .idle
        muted = false
        amplitude = 0
        speakProgress = 0
        replyTask?.cancel()
        replyTask = nil
        stopReplyHandler?()
        stopListeningInternal()
        stopPlaybackInternal()
        cancelSampleCapture()
        Task {
            await PhoneEdgeTtsClient.shared.cancelAll()
            await PhoneVoiceCloneClient.shared.cancelAll()
        }
        sendUtteranceHandler = nil
        stopReplyHandler = nil
    }

    // MARK: - Speech Capture (SFSpeechRecognizer + AVAudioEngine)

    private func beginListeningTurn() {
        guard callActive, !muted else { return }
        phase = .listening
        userSubtitle = ""
        startSpeechCapture(autoCommitOnSilence: true)
    }

    private func startSpeechCapture(autoCommitOnSilence: Bool) {
        stopListeningInternal()
        guard let recognizer = speechRecognizer, recognizer.isAvailable else {
            notice = "系统语音识别暂不可用"
            return
        }

        let audioSession = AVAudioSession.sharedInstance()
        do {
            try audioSession.setCategory(.playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .allowBluetoothA2DP, .duckOthers])
            try audioSession.setActive(true, options: .notifyOthersOnDeactivation)
        } catch {
            notice = "无法启动音频会话：\(error.localizedDescription)"
            return
        }

        audioEngine.reset()
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        request.requiresOnDeviceRecognition = false
        recognitionRequest = request

        let inputNode = audioEngine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0 && format.channelCount > 0 else {
            notice = "麦克风输入格式暂不可用，请重试"
            return
        }
        let tapBridge = PhoneAudioTapBridge(request: request)
        activeTapBridge = tapBridge
        tapBridge.install(on: inputNode, format: format) { [weak self] rms in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.phase == .listening || self.voiceBarActive {
                    self.amplitude = self.amplitude * 0.55 + CGFloat(rms) * 0.45
                }
            }
        }

        audioEngine.prepare()
        do {
            try audioEngine.start()
        } catch {
            stopListeningInternal()
            notice = "无法开启麦克风采集：\(error.localizedDescription)"
            return
        }

        let captureGen = speechGeneration
        let captureID = listenCaptureID
        recognitionTask = PhoneAudioTapBridge.startRecognition(recognizer: recognizer, request: request) { [weak self] text, isFinal, errorMessage in
            Task { @MainActor [weak self] in
                guard let self, captureGen == self.speechGeneration, captureID == self.listenCaptureID else { return }
                if self.voiceBarActive {
                    if !text.isEmpty { self.voiceBarText = text }
                    return
                }
                guard self.callActive, self.phase == .listening else { return }
                if !text.isEmpty {
                    self.notice = nil
                    self.userSubtitle = text
                    if autoCommitOnSilence {
                        self.scheduleSilenceCommit(text: text, generation: captureGen)
                    }
                }
                if isFinal {
                    let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !clean.isEmpty {
                        self.commitSpokenUtterance(clean, generation: captureGen)
                    }
                } else if let errorMessage, self.userSubtitle.isEmpty {
                    self.stopListeningInternal()
                    try? await Task.sleep(for: .milliseconds(450))
                    if self.callActive && self.phase == .listening && !self.muted && captureGen == self.speechGeneration {
                        self.beginListeningTurn()
                    } else if !errorMessage.isEmpty {
                        self.notice = "语音识别中断，请再说一次"
                    }
                }
            }
        }
    }

    private func scheduleSilenceCommit(text: String, generation: Int) {
        silenceCommitTask?.cancel()
        silenceCommitTask = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(650)) } catch { return }
            guard let self, generation == self.speechGeneration, self.callActive, self.phase == .listening else { return }
            let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty {
                self.commitSpokenUtterance(clean, generation: generation)
            }
        }
    }

    private func commitSpokenUtterance(_ text: String, generation: Int) {
        guard generation == speechGeneration, callActive, phase == .listening else { return }
        silenceCommitTask?.cancel()
        silenceCommitTask = nil
        stopListeningInternal()
        amplitude = 0
        userSubtitle = text
        aiSubtitle = ""
        speakProgress = 0
        transcript.append(PhoneVoiceTranscriptItem(isUser: true, text: text))
        phase = .thinking

        let handler = sendUtteranceHandler
        replyTask?.cancel()
        replyTask = Task { [weak self] in
            guard let self else { return }
            let reply = await handler?(text)
            guard !Task.isCancelled, self.callActive, generation == self.speechGeneration else { return }
            let cleanReply = PhoneSpeechText.stripMarkdown(reply ?? "")
            if cleanReply.isEmpty {
                self.phase = .listening
                if !self.muted { self.beginListeningTurn() }
                return
            }
            self.transcript.append(PhoneVoiceTranscriptItem(isUser: false, text: cleanReply))
            self.aiSubtitle = cleanReply
            await self.speakReplyText(cleanReply, generation: generation)
            guard !Task.isCancelled, self.callActive, generation == self.speechGeneration else { return }
            self.phase = .listening
            self.speakProgress = 0
            if !self.muted {
                self.beginListeningTurn()
            }
        }
    }

    // MARK: - Concurrent Prefetch TTS Playback (Cloned -> Online Edge fallback)

    private func speakReplyText(_ cleanText: String, generation: Int) async {
        let chunks = PhoneSpeechText.chunkForSpeech(cleanText)
        guard !chunks.isEmpty else { return }

        let totalChars = max(1, chunks.reduce(0) { $0 + $1.count })
        let mode = ttsMode
        let cloneURL = voiceCloneURL
        let cloneToken = voiceCloneToken
        let cloneID = selectedClonedVoiceID
        let edgeKey = selectedEdgeVoiceID

        // Start prefetching chunks concurrently with bounded lookahead
        var tasks: [Task<Data?, Never>] = []
        for idx in chunks.indices {
            let chunk = chunks[idx]
            tasks.append(Task.detached(priority: .userInitiated) {
                await Self.synthesizeChunk(
                    text: chunk,
                    mode: mode,
                    cloneURL: cloneURL,
                    cloneToken: cloneToken,
                    cloneID: cloneID,
                    edgeVoiceKey: edgeKey
                )
            })
        }

        var spokenChars = 0
        for (idx, chunkTask) in tasks.enumerated() {
            guard !Task.isCancelled, callActive, generation == speechGeneration else {
                tasks.forEach { $0.cancel() }
                return
            }
            let audioData = await chunkTask.value
            guard !Task.isCancelled, callActive, generation == speechGeneration else {
                tasks.forEach { $0.cancel() }
                return
            }
            let chunkLen = chunks[idx].count
            if let audioData, !audioData.isEmpty {
                phase = .speaking
                let baseFrac = Double(spokenChars) / Double(totalChars)
                let spanFrac = Double(chunkLen) / Double(totalChars)
                await playAudioData(audioData, generation: generation) { localFrac in
                    self.speakProgress = min(1.0, baseFrac + spanFrac * localFrac)
                }
            }
            spokenChars += chunkLen
        }
        amplitude = 0
    }

    private nonisolated static func synthesizeChunk(
        text: String,
        mode: PhoneVoiceTtsMode,
        cloneURL: String,
        cloneToken: String,
        cloneID: String,
        edgeVoiceKey: String
    ) async -> Data? {
        if mode == .cloned, !cloneURL.isEmpty, !cloneID.isEmpty {
            if let wav = await PhoneVoiceCloneClient.shared.synthesizeWav(
                baseURL: cloneURL,
                token: cloneToken,
                voiceID: cloneID,
                text: text
            ) {
                return wav
            }
        }
        guard !Task.isCancelled else { return nil }
        return await PhoneEdgeTtsClient.shared.synthesizeMp3(text: text, voiceKey: edgeVoiceKey)
    }

    private func playAudioData(_ data: Data, generation: Int, onProgress: @escaping @MainActor (Double) -> Void) async {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothA2DP])
        try? session.setActive(true)

        guard let player = try? AVAudioPlayer(data: data) else { return }
        player.isMeteringEnabled = true
        player.prepareToPlay()
        activePlayer = player
        player.play()

        meterTimer?.invalidate()
        meterTimer = Timer.scheduledTimer(withTimeInterval: 0.04, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, let current = self.activePlayer, current.isPlaying else { return }
                current.updateMeters()
                let power = current.averagePower(forChannel: 0)
                let normalized = max(0, min(1, (power + 50) / 45))
                self.amplitude = self.amplitude * 0.4 + CGFloat(normalized) * 0.6
                if current.duration > 0.05 {
                    onProgress(min(1, max(0, current.currentTime / current.duration)))
                }
            }
        }

        while player.isPlaying && !Task.isCancelled && callActive && generation == speechGeneration {
            try? await Task.sleep(for: .milliseconds(50))
        }
        if player.isPlaying {
            player.stop()
        }
        meterTimer?.invalidate()
        meterTimer = nil
        if activePlayer === player {
            activePlayer = nil
        }
    }

    private func stopListeningInternal() {
        listenCaptureID &+= 1
        silenceCommitTask?.cancel()
        silenceCommitTask = nil
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        audioEngine.inputNode.removeTap(onBus: 0)
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        activeTapBridge = nil
    }

    private func stopPlaybackInternal() {
        meterTimer?.invalidate()
        meterTimer = nil
        activePlayer?.stop()
        activePlayer = nil
        amplitude = 0
    }

    // MARK: - Permissions

    private func requestMicPermission() async -> Bool {
        await PhoneVoicePermissions.requestMic()
    }

    private func requestVoicePermissions() async -> Bool {
        let mic = await PhoneVoicePermissions.requestMic()
        guard mic else { return false }
        let speechStatus = await PhoneVoicePermissions.requestSpeech()
        return speechStatus == .authorized
    }
}
