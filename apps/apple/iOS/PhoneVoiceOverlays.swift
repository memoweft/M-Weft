import SwiftUI
import UniformTypeIdentifiers
import WeftMateCore

// MARK: - Full-Screen Voice Call Overlay (Android Weft Silk Ribbon Parity)

struct PhoneVoiceCallOverlay: View {
    @ObservedObject var engine: PhoneVoiceCallEngine
    @Environment(\.colorScheme) private var scheme
    @State private var showSpeakerSheet = false
    @State private var showTranscriptSheet = false
    @State private var dragOffset: CGFloat = 0

    private var isDark: Bool { scheme == .dark }
    private var bgTop: Color { isDark ? Color(red: 0.045, green: 0.06, blue: 0.105) : Color(red: 0.985, green: 0.978, blue: 0.96) }
    private var bgBottom: Color { isDark ? Color(red: 0.03, green: 0.04, blue: 0.075) : Color(red: 0.955, green: 0.945, blue: 0.922) }
    private var textMain: Color { isDark ? Color(red: 0.97, green: 0.98, blue: 0.995) : Color(red: 0.09, green: 0.105, blue: 0.14) }
    private var textSub: Color { isDark ? Color(red: 0.56, green: 0.62, blue: 0.72) : Color(red: 0.42, green: 0.45, blue: 0.50) }
    private var accent: Color { isDark ? Color(red: 0.49, green: 0.83, blue: 0.99) : Color(red: 0.15, green: 0.39, blue: 0.92) }
    private var pillFill: Color { isDark ? Color.white.copyWithAlpha(0.08) : Color.black.copyWithAlpha(0.05) }
    private var circleFill: Color { isDark ? Color.white.copyWithAlpha(0.11) : Color.black.copyWithAlpha(0.065) }

    var body: some View {
        ZStack {
            // Seamless edge-to-edge background following global Light/Dark appearance
            LinearGradient(colors: [bgTop, bgBottom], startPoint: .top, endPoint: .bottom)
                .ignoresSafeArea()

            // Full-screen seamless Weft Silk Ribbons (zero box clipping)
            PhoneWeftSilkRibbonCanvas(
                phase: engine.phase,
                amplitude: engine.amplitude,
                muted: engine.muted,
                isDark: isDark
            )
            .ignoresSafeArea()

            VStack(spacing: 0) {
                // Minimalist top bar: Model name on left, borderless speaker pill on right
                HStack(alignment: .center) {
                    Text(engine.activeModelName)
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(textMain)
                        .lineLimit(1)
                    Spacer()
                    Button {
                        showSpeakerSheet = true
                    } label: {
                        HStack(spacing: 4) {
                            Text(engine.speakerShortLabel)
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle(textMain.opacity(0.9))
                                .lineLimit(1)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(textSub)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(pillFill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("voiceCall.speakerButton")
                }
                .padding(.horizontal, 22)
                .padding(.top, 14)

                Spacer()

                // Phase status + Voice-synced teleprompter caption below silk ribbons
                VStack(spacing: 12) {
                    Text(phaseLabel)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(phaseTint)

                    let caption = activeCaptionText
                    if !caption.isEmpty {
                        PhoneTeleprompterCaptionBox(
                            text: caption,
                            progress: engine.phase == .speaking ? engine.speakProgress : 0,
                            textColor: textMain.opacity(engine.phase == .listening ? 0.72 : 0.92)
                        )
                        .padding(.horizontal, 28)
                    }

                    if let notice = engine.notice, !notice.isEmpty {
                        Text(notice)
                            .font(.system(size: 12))
                            .foregroundStyle(textSub)
                            .padding(.horizontal, 24)
                    }
                }
                .padding(.bottom, 30)

                // Swipe-up handle for transcript sheet
                Capsule()
                    .fill(textSub.opacity(0.32))
                    .frame(width: 34, height: 4)
                    .padding(.bottom, 16)
                    .onTapGesture { showTranscriptSheet = true }

                // Bottom 3 borderless tonal circles (58pt): Mute / Chat<->Stop / Hangup
                HStack(spacing: 38) {
                    // 1. Mute toggle with slash state
                    Button {
                        engine.toggleMute()
                    } label: {
                        ZStack {
                            Circle()
                                .fill(engine.muted ? (isDark ? Color.white : Color(red: 0.11, green: 0.13, blue: 0.18)) : circleFill)
                                .frame(width: 58, height: 58)
                            Image(systemName: engine.muted ? "mic.slash.fill" : "mic.fill")
                                .font(.system(size: 21, weight: .medium))
                                .foregroundStyle(engine.muted ? (isDark ? Color.black : Color.white) : textMain)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(engine.muted ? "取消静音" : "静音")

                    // 2. Center button: Stop/Interrupt while thinking/speaking, or View Transcript while listening
                    let busy = engine.phase == .thinking || engine.phase == .speaking
                    Button {
                        if busy {
                            engine.interruptAndListen()
                        } else {
                            showTranscriptSheet = true
                        }
                    } label: {
                        ZStack {
                            Circle()
                                .fill(busy ? (isDark ? Color.white : Color(red: 0.10, green: 0.12, blue: 0.16)) : circleFill)
                                .frame(width: 58, height: 58)
                            Image(systemName: busy ? "stop.fill" : "text.bubble.fill")
                                .font(.system(size: busy ? 18 : 20, weight: .medium))
                                .foregroundStyle(busy ? (isDark ? Color.black : Color.white) : textMain)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(busy ? "打断" : "查看对话")

                    // 3. Hangup
                    Button {
                        engine.endCall()
                    } label: {
                        ZStack {
                            Circle()
                                .fill(Color(red: 0.90, green: 0.22, blue: 0.26))
                                .frame(width: 58, height: 58)
                            Image(systemName: "xmark")
                                .font(.system(size: 20, weight: .semibold))
                                .foregroundStyle(Color.white)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("挂断")
                }
                .padding(.bottom, 26)
            }
            .gesture(
                DragGesture(minimumDistance: 24)
                    .onChanged { value in
                        if value.translation.height < 0 {
                            dragOffset = value.translation.height
                        }
                    }
                    .onEnded { value in
                        if value.translation.height < -60 {
                            showTranscriptSheet = true
                        }
                        dragOffset = 0
                    }
            )
        }
        .sheet(isPresented: $showSpeakerSheet) {
            PhoneVoiceSpeakerSheet(
                engine: engine,
                isDark: isDark
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showTranscriptSheet) {
            PhoneVoiceTranscriptSheet(items: engine.transcript, isDark: isDark)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
    }

    private var phaseLabel: String {
        if engine.muted { return "已静音" }
        switch engine.phase {
        case .idle, .listening: return "正在聆听 · 直接说话即可"
        case .thinking: return "思考中…"
        case .speaking: return "\(engine.speakerShortLabel)回复中"
        }
    }

    private var phaseTint: Color {
        if engine.muted { return textSub }
        switch engine.phase {
        case .idle, .listening: return accent
        case .thinking: return isDark ? Color(red: 0.72, green: 0.62, blue: 1.0) : Color(red: 0.45, green: 0.28, blue: 0.85)
        case .speaking: return isDark ? Color(red: 0.35, green: 0.88, blue: 0.72) : Color(red: 0.08, green: 0.56, blue: 0.44)
        }
    }

    private var activeCaptionText: String {
        switch engine.phase {
        case .speaking:
            return engine.aiSubtitle
        case .thinking:
            return engine.aiSubtitle.isEmpty ? engine.userSubtitle : engine.aiSubtitle
        case .listening, .idle:
            return engine.userSubtitle
        }
    }
}

// MARK: - Seamless Full-Screen Weft Silk Ribbon Canvas (60fps SwiftUI Canvas)

private struct PhoneWeftSilkRibbonCanvas: View {
    let phase: PhoneVoiceCallPhase
    let amplitude: CGFloat
    let muted: Bool
    let isDark: Bool

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 60.0)) { timeline in
            let t = timeline.date.timeIntervalSinceReferenceDate
            Canvas { ctx, size in
                let centerY = size.height * 0.44
                let w = size.width
                let amp: Double = muted ? 0.04 : max(0.08, Double(amplitude))

                // 4-stop smooth radial aura (zero rectangular clipping)
                let auraColor: Color = {
                    if muted { return Color.gray }
                    switch phase {
                    case .thinking: return isDark ? Color(red: 0.52, green: 0.40, blue: 0.98) : Color(red: 0.46, green: 0.34, blue: 0.92)
                    case .speaking: return isDark ? Color(red: 0.20, green: 0.80, blue: 0.68) : Color(red: 0.16, green: 0.52, blue: 0.88)
                    default: return isDark ? Color(red: 0.30, green: 0.65, blue: 0.98) : Color(red: 0.25, green: 0.48, blue: 0.95)
                    }
                }()
                let auraRadius = min(w, size.height) * (0.48 + amp * 0.14)
                let auraGrad = Gradient(stops: [
                    .init(color: auraColor.opacity(isDark ? 0.22 : 0.13), location: 0.0),
                    .init(color: auraColor.opacity(isDark ? 0.11 : 0.06), location: 0.35),
                    .init(color: auraColor.opacity(isDark ? 0.03 : 0.015), location: 0.70),
                    .init(color: auraColor.opacity(0.0), location: 1.0),
                ])
                ctx.fill(
                    Path(CGRect(origin: .zero, size: size)),
                    with: .radialGradient(auraGrad, center: CGPoint(x: w * 0.5, y: centerY), startRadius: 0, endRadius: auraRadius)
                )

                // 5 layered Weft silk ribbon strands
                let speed = phase == .speaking ? 2.6 : phase == .thinking ? 1.9 : 1.15
                let baseHeight = (phase == .speaking ? 34.0 : phase == .thinking ? 16.0 : 20.0) * (0.55 + amp * 1.45)

                let strandColors: [Color] = isDark
                    ? [
                        Color(red: 0.42, green: 0.78, blue: 1.0),
                        Color(red: 0.62, green: 0.54, blue: 1.0),
                        Color(red: 0.30, green: 0.90, blue: 0.78),
                        Color(red: 0.82, green: 0.92, blue: 1.0),
                        Color(red: 0.46, green: 0.68, blue: 0.98),
                    ]
                    : [
                        Color(red: 0.24, green: 0.42, blue: 0.92),
                        Color(red: 0.42, green: 0.30, blue: 0.88),
                        Color(red: 0.12, green: 0.64, blue: 0.58),
                        Color(red: 0.20, green: 0.56, blue: 0.90),
                        Color(red: 0.36, green: 0.48, blue: 0.84),
                    ]

                let steps = 72
                for idx in 0..<5 {
                    let fIdx = Double(idx)
                    let freq = 1.6 + fIdx * 0.38
                    let phaseShift = t * speed * (0.9 + fIdx * 0.14) + fIdx * 1.15
                    let strandAmp = baseHeight * (0.58 + 0.42 * sin(fIdx * 1.3 + 0.7))

                    var path = Path()
                    for s in 0...steps {
                        let u = Double(s) / Double(steps)
                        let x = u * w
                        // Smooth raised-cosine envelope pinned to edges
                        let env = pow(sin(u * .pi), 1.65)
                        let wave = sin(u * .pi * 2.0 * freq + phaseShift) * 0.68
                            + sin(u * .pi * 4.0 * freq - phaseShift * 0.7) * 0.32
                        let y = centerY + wave * strandAmp * env
                        if s == 0 {
                            path.move(to: CGPoint(x: x, y: y))
                        } else {
                            path.addLine(to: CGPoint(x: x, y: y))
                        }
                    }

                    let lineWidth = idx == 0 ? 2.6 : idx == 3 ? 1.8 : 1.35
                    let alpha = muted ? 0.22 : (idx == 0 ? 0.88 : 0.46)
                    ctx.stroke(
                        path,
                        with: .color(strandColors[idx].opacity(alpha)),
                        style: StrokeStyle(lineWidth: lineWidth, lineCap: .round, lineJoin: .round)
                    )
                }

                // Subtle orbiting light bead while thinking
                if phase == .thinking && !muted {
                    let u = 0.5 + 0.32 * sin(t * 2.4)
                    let bx = u * w
                    let beadGrad = Gradient(colors: [auraColor.opacity(0.65), auraColor.opacity(0.0)])
                    ctx.fill(
                        Path(ellipseIn: CGRect(x: bx - 22, y: centerY - 22, width: 44, height: 44)),
                        with: .radialGradient(beadGrad, center: CGPoint(x: bx, y: centerY), startRadius: 0, endRadius: 22)
                    )
                }
            }
        }
    }
}

// MARK: - Voice-Synced Teleprompter Caption (True Alpha Mask, Zero Patch Edges)

private struct PhoneTeleprompterCaptionBox: View {
    let text: String
    let progress: Double
    let textColor: Color
    @State private var contentHeight: CGFloat = 0
    private let maxBoxHeight: CGFloat = 132

    private var overflows: Bool { contentHeight > maxBoxHeight + 6 }

    var body: some View {
        let maxOffset = max(0, contentHeight - maxBoxHeight)
        let targetOffset = overflows ? maxOffset * min(1.0, max(0.0, progress)) : 0

        ZStack(alignment: .top) {
            Text(text)
                .font(.system(size: 16, weight: .regular))
                .lineSpacing(6)
                .foregroundStyle(textColor)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .background(
                    GeometryReader { proxy in
                        Color.clear
                            .onAppear { contentHeight = proxy.size.height }
                            .onChange(of: text) { _, _ in contentHeight = proxy.size.height }
                            .onChange(of: proxy.size.height) { _, h in contentHeight = h }
                    }
                )
                .offset(y: -targetOffset)
                .animation(.easeOut(duration: 0.22), value: targetOffset)
        }
        .frame(maxWidth: .infinity, maxHeight: overflows ? maxBoxHeight : nil, alignment: .top)
        .clipped()
        .mask {
            if overflows {
                LinearGradient(
                    stops: [
                        .init(color: .clear, location: 0.0),
                        .init(color: .black, location: 0.14),
                        .init(color: .black, location: 0.84),
                        .init(color: .clear, location: 1.0),
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
            } else {
                Rectangle()
            }
        }
    }
}

// MARK: - Speaker Picker Sheet (2 Clean Tabs ONLY: 我的音色 | 在线)

private struct PhoneVoiceSpeakerSheet: View {
    @ObservedObject var engine: PhoneVoiceCallEngine
    let isDark: Bool
    @Environment(\.dismiss) private var dismiss
    @State private var activeTab: PhoneVoiceTtsMode
    @State private var importingAudio = false
    @State private var showServerConfig = false
    @State private var importNameDraft = ""

    init(engine: PhoneVoiceCallEngine, isDark: Bool) {
        self.engine = engine
        self.isDark = isDark
        _activeTab = State(initialValue: engine.ttsMode)
    }

    private var trackBg: Color { isDark ? Color.white.opacity(0.07) : Color(red: 0.925, green: 0.91, blue: 0.88) }
    private var activeCard: Color { isDark ? Color.white.opacity(0.13) : Color.white }
    private var textMain: Color { isDark ? Color(red: 0.97, green: 0.98, blue: 0.995) : Color(red: 0.09, green: 0.105, blue: 0.14) }
    private var textSub: Color { isDark ? Color(red: 0.56, green: 0.62, blue: 0.72) : Color(red: 0.42, green: 0.45, blue: 0.50) }
    private var accent: Color { isDark ? Color(red: 0.49, green: 0.83, blue: 0.99) : Color(red: 0.15, green: 0.39, blue: 0.92) }

    var body: some View {
        NavigationStack {
            VStack(spacing: 14) {
                HStack {
                    Text("选择音色")
                        .font(.system(size: 18, weight: .semibold))
                        .foregroundStyle(textMain)
                    Spacer()
                    HStack(spacing: 3) {
                        tabButton("我的音色", mode: .cloned)
                        tabButton("在线", mode: .online)
                    }
                    .padding(3)
                    .background(trackBg, in: Capsule())
                }
                .padding(.horizontal, 20)
                .padding(.top, 16)

                ScrollView {
                    VStack(spacing: 10) {
                        if activeTab == .cloned {
                            clonedVoicesContent
                        } else {
                            onlineVoicesContent
                        }
                    }
                    .padding(.horizontal, 20)
                    .padding(.bottom, 24)
                }
            }
            .background(isDark ? Color(red: 0.055, green: 0.075, blue: 0.12) : Color(red: 0.98, green: 0.972, blue: 0.953))
            .fileImporter(
                isPresented: $importingAudio,
                allowedContentTypes: [.audio],
                allowsMultipleSelection: false
            ) { result in
                if case .success(let urls) = result, let url = urls.first {
                    engine.stageImportedAudio(url: url)
                }
            }
            .onAppear {
                if activeTab == .cloned && !engine.voiceCloneURL.isEmpty {
                    engine.refreshClonedVoices(silent: true)
                }
            }
            .sheet(isPresented: $showServerConfig) {
                PhoneVoiceCloneServerSheet(engine: engine)
            }
            .alert("给新音色起个名字", isPresented: $engine.showImportNameDialog) {
                TextField("例如：温柔学姐", text: $importNameDraft)
                Button("保存并导入") {
                    let name = importNameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                    engine.commitPendingImport(name: name.isEmpty ? "我的音色" : name)
                    importNameDraft = ""
                }
                Button("取消", role: .cancel) {
                    engine.pendingImportData = nil
                    importNameDraft = ""
                }
            } message: {
                Text("音频将上传到你自己的电脑克隆服务（仅个人密钥可访问）。")
            }
        }
    }

    private func tabButton(_ label: String, mode: PhoneVoiceTtsMode) -> some View {
        let selected = activeTab == mode
        return Button {
            activeTab = mode
            if mode == .online || !engine.clonedVoices.isEmpty {
                engine.selectTtsMode(mode)
            } else {
                engine.refreshClonedVoices(silent: true)
            }
        } label: {
            Text(label)
                .font(.system(size: 13, weight: selected ? .semibold : .regular))
                .foregroundStyle(selected ? textMain : textSub)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(selected ? activeCard : Color.clear, in: Capsule())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder private var clonedVoicesContent: some View {
        HStack {
            Text(engine.voiceCloneStatus.isEmpty ? "接入电脑 RTX 3090 免费克隆任意女声" : engine.voiceCloneStatus)
                .font(.system(size: 12))
                .foregroundStyle(textSub)
                .lineLimit(2)
            Spacer()
            Button("配置服务") {
                showServerConfig = true
            }
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(accent)
        }
        .padding(.bottom, 4)

        // Action pills: Import audio file / Record 5s live mic
        HStack(spacing: 10) {
            Button {
                importingAudio = true
            } label: {
                Label("导入音频", systemImage: "square.and.arrow.down")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(textMain)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .background(activeCard, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(engine.voiceCloneBusy || engine.voiceCloneURL.isEmpty)

            Button {
                if engine.sampleRecording {
                    engine.finishSampleCapture()
                } else {
                    engine.startSampleCapture()
                }
            } label: {
                Label(
                    engine.sampleRecording ? String(format: "停止 %.1fs", engine.sampleElapsedSec) : "现场录 5 秒",
                    systemImage: engine.sampleRecording ? "stop.circle.fill" : "mic.fill"
                )
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(engine.sampleRecording ? Color.white : textMain)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 12)
                .background(
                    engine.sampleRecording ? Color(red: 0.90, green: 0.22, blue: 0.26) : activeCard,
                    in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                )
            }
            .buttonStyle(.plain)
            .disabled(engine.voiceCloneBusy || engine.voiceCloneURL.isEmpty)
        }

        if engine.voiceCloneBusy {
            ProgressView()
                .padding(.vertical, 10)
        }

        if engine.clonedVoices.isEmpty && !engine.voiceCloneBusy {
            Text(engine.voiceCloneToken.isEmpty ? "先点右上角「配置服务」填入你的克隆密钥，即可同步电脑上的女声音色。" : "还没有导入音色，点上方「导入音频」或「现场录 5 秒」添加。")
                .font(.system(size: 13))
                .foregroundStyle(textSub)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(14)
                .background(activeCard.opacity(0.6), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        } else {
            ForEach(engine.clonedVoices) { item in
                let selected = engine.ttsMode == .cloned && engine.selectedClonedVoiceID == item.id
                HStack {
                    Button {
                        engine.selectClonedVoice(item.id)
                        dismiss()
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(item.name)
                                    .font(.system(size: 15, weight: selected ? .semibold : .medium))
                                    .foregroundStyle(textMain)
                                Text(String(format: "样本 %.1f 秒", item.durationSec))
                                    .font(.system(size: 12))
                                    .foregroundStyle(textSub)
                            }
                            Spacer()
                            if selected {
                                Image(systemName: "checkmark")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(accent)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    Button {
                        engine.deleteClonedVoice(item.id)
                    } label: {
                        Image(systemName: "trash")
                            .font(.system(size: 14))
                            .foregroundStyle(textSub)
                            .padding(.leading, 8)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 13)
                .background(selected ? activeCard : activeCard.opacity(0.45), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            }
        }
    }

    @ViewBuilder private var onlineVoicesContent: some View {
        ForEach(PhoneEdgeVoices.all) { option in
            let selected = engine.ttsMode == .online && engine.selectedEdgeVoiceID == option.id
            Button {
                engine.selectEdgeVoice(option.id)
                dismiss()
            } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(option.label)
                            .font(.system(size: 15, weight: selected ? .semibold : .medium))
                            .foregroundStyle(textMain)
                        Text(option.description)
                            .font(.system(size: 12))
                            .foregroundStyle(textSub)
                    }
                    Spacer()
                    if selected {
                        Image(systemName: "checkmark")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(accent)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 13)
                .background(selected ? activeCard : Color.clear, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }
}

// MARK: - Voice Clone Server Configuration Sheet

struct PhoneVoiceCloneServerSheet: View {
    @ObservedObject var engine: PhoneVoiceCallEngine
    @Environment(\.dismiss) private var dismiss
    @State private var urlDraft: String
    @State private var tokenDraft: String

    init(engine: PhoneVoiceCallEngine) {
        self.engine = engine
        _urlDraft = State(initialValue: engine.voiceCloneURL.isEmpty ? "https://weftmate.com/voice-clone" : engine.voiceCloneURL)
        _tokenDraft = State(initialValue: engine.voiceCloneToken)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("电脑声音克隆服务（IndexTTS-2.5）") {
                    TextField("服务地址", text: $urlDraft)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("访问密钥（Bearer Token）", text: $tokenDraft)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                Section {
                    Text("与电脑端 IndexTTS-2.5 共享同一套女声音色库，外出 5G 也可通过加密通道直连。服务离线时会自动切回「在线」自然女声。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .navigationTitle("声音克隆服务")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        engine.saveCloneServer(url: urlDraft, token: tokenDraft)
                        dismiss()
                    }
                }
            }
        }
    }
}

// MARK: - Swipe-Up Voice Call Transcript Sheet

private struct PhoneVoiceTranscriptSheet: View {
    let items: [PhoneVoiceTranscriptItem]
    let isDark: Bool
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if items.isEmpty {
                        Text("开始说话后，本轮语音对话文字会显示在这里。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.top, 40)
                    } else {
                        ForEach(items) { item in
                            HStack {
                                if item.isUser { Spacer(minLength: 40) }
                                Text(item.text)
                                    .font(.system(size: 15))
                                    .foregroundStyle(item.isUser ? Color.white : (isDark ? Color.white : Color.black))
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 10)
                                    .background(
                                        item.isUser
                                            ? Color(red: 0.15, green: 0.39, blue: 0.92)
                                            : (isDark ? Color.white.opacity(0.10) : Color.black.opacity(0.06)),
                                        in: RoundedRectangle(cornerRadius: 16, style: .continuous)
                                    )
                                if !item.isUser { Spacer(minLength: 40) }
                            }
                        }
                    }
                }
                .padding(16)
            }
            .navigationTitle("语音记录")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }
}

// MARK: - Hold-to-Talk Floating Voice Bar & Non-Conflicting Mic Trigger

struct PhoneMicTriggerButton: View {
    let onTapVoiceCall: () -> Void
    let onStartVoiceBar: () -> Void
    let onFinishVoiceBar: (Bool) -> Void

    @State private var isPressing = false
    @State private var enteredHold = false
    @State private var cancelHold = false
    @State private var holdTask: Task<Void, Never>?

    var body: some View {
        WeftIcon("mic")
            .phoneIcon(primary: true)
            .scaleEffect(enteredHold ? 1.12 : (isPressing ? 0.94 : 1.0))
            .animation(.easeOut(duration: 0.14), value: enteredHold)
            .contentShape(Circle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        if !isPressing {
                            isPressing = true
                            enteredHold = false
                            cancelHold = false
                            holdTask?.cancel()
                            holdTask = Task { @MainActor in
                                do { try await Task.sleep(for: .milliseconds(340)) } catch { return }
                                guard isPressing else { return }
                                enteredHold = true
                                onStartVoiceBar()
                            }
                        }
                        if enteredHold {
                            cancelHold = value.translation.height < -65
                        }
                    }
                    .onEnded { _ in
                        holdTask?.cancel()
                        holdTask = nil
                        let wasHold = enteredHold
                        let shouldCancel = cancelHold
                        isPressing = false
                        enteredHold = false
                        cancelHold = false
                        if wasHold {
                            onFinishVoiceBar(!shouldCancel)
                        } else {
                            onTapVoiceCall()
                        }
                    }
            )
            .accessibilityElement(children: .ignore)
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel("语音通话（长按语音输入）")
    }
}

struct PhoneVoiceBarOverlay: View {
    @ObservedObject var engine: PhoneVoiceCallEngine

    var body: some View {
        if engine.voiceBarActive {
            VStack(spacing: 10) {
                HStack(spacing: 10) {
                    Circle()
                        .fill(Color(red: 0.90, green: 0.22, blue: 0.26))
                        .frame(width: 10, height: 10)
                        .scaleEffect(1.0 + min(0.5, engine.amplitude * 0.6))
                    Text(engine.voiceBarText.isEmpty ? "正在听你说，松开或点发送…" : engine.voiceBarText)
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(Weave.ink)
                        .lineLimit(3)
                    Spacer()
                    Button("取消") {
                        engine.finishVoiceBar(send: false)
                    }
                    .font(.system(size: 13))
                    .foregroundStyle(Weave.muted)
                    Button("发送") {
                        engine.finishVoiceBar(send: true)
                    }
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Weave.accent)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(Weave.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .shadow(color: Color.black.opacity(0.14), radius: 14, y: 4)
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 84)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }
}

private extension Color {
    func copyWithAlpha(_ alpha: Double) -> Color {
        self.opacity(alpha)
    }
}
