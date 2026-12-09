import Charts
import SwiftUI
import UIKit
import WeftMateCore

/// Non-scrolling body of the standalone iPhone Health Dashboard.
/// Safe to embed inside HealthPageView's ScrollView without nested ScrollView collapse.
struct PhoneLocalHealthBody: View {
    @ObservedObject var app: AppleAppModel
    @EnvironmentObject private var health: DailyHealthModel
    var ask: ((String) -> Void)? = nil

    @State private var showManualEntry = false
    @State private var showShortcutGuide = false
    @State private var copiedToast = false

    private var sortedDays: [(day: String, value: DailyHealth)] {
        let merged = health.state.delivered.merging(health.state.pending) { _, pending in pending }
        return merged
            .filter { $0.value.status == "available" }
            .sorted { $0.key < $1.key }
            .map { (day: $0.key, value: $0.value) }
    }

    private var recent7Days: [(day: String, value: DailyHealth)] {
        Array(sortedDays.suffix(7))
    }

    private var latestEntry: (day: String, value: DailyHealth)? {
        sortedDays.last
    }

    private var latest: DailyHealth? { latestEntry?.value }

    var body: some View {
        VStack(alignment: .leading, spacing: AppleTokens.Space.p16) {
            if let feedback = health.importFeedback, !feedback.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "info.circle.fill")
                        .foregroundStyle(Weave.accent)
                    Text(feedback)
                        .font(AppleTokens.Fonts.footnote)
                        .foregroundStyle(Weave.secondary)
                    Spacer()
                }
                .padding(12)
                .background(Weave.accentSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            if !health.reader.available {
                sideloadBridgeCard
            } else if !health.state.connected || !health.state.enabled {
                connectCard
            }

            if let today = latest {
                aiSummaryCard(today)
                sleepHeroCard(today)
                activityCard(today)
                vitalsGrid(today)
                if recent7Days.count >= 2 {
                    trendsSection
                }
            } else if health.reader.available && health.state.connected && health.state.enabled && !health.busy {
                emptyReadingsCard
            }

            if health.busy {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("正在读取健康数据…")
                        .font(AppleTokens.Fonts.callout)
                        .foregroundStyle(Weave.muted)
                }
                .frame(maxWidth: .infinity, alignment: .center)
                .padding(.vertical, 12)
            }
        }
        .sheet(isPresented: $showManualEntry) {
            PhoneManualHealthEntrySheet(app: app, existing: latest)
                .environmentObject(health)
        }
        .sheet(isPresented: $showShortcutGuide) {
            PhoneShortcutsHealthGuideSheet(copiedToast: $copiedToast)
        }
    }

    // MARK: - Sideloadly / Free Apple ID Bridge Card

    private var sideloadBridgeCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: "heart.text.square.fill")
                    .font(.system(size: 26))
                    .foregroundStyle(Color(red: 0.90, green: 0.25, blue: 0.35))
                VStack(alignment: .leading, spacing: 2) {
                    Text(latest == nil ? "通过「快捷指令」同步 Apple 健康" : "Sideloadly 侧载健康同步")
                        .font(AppleTokens.Fonts.headline)
                    Text("苹果限制免费个人证书直接调用 HealthKit，可用系统快捷指令免费同步真实数据")
                        .font(AppleTokens.Fonts.caption)
                        .foregroundStyle(Weave.muted)
                }
            }

            HStack(spacing: 10) {
                Button {
                    showShortcutGuide = true
                } label: {
                    Label("快捷指令同步教程", systemImage: "bolt.horizontal.fill")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(PrimaryActionStyle())

                Button {
                    showManualEntry = true
                } label: {
                    Label(latest == nil ? "快速录入" : "更新数据", systemImage: "square.and.pencil")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(OutlineActionStyle())
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .phoneCard()
    }

    // MARK: - Native HealthKit Connect Card (Paid Developer Cert / TestFlight)

    private var connectCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image(systemName: "heart.text.square.fill")
                    .font(.system(size: 28))
                    .foregroundStyle(Color(red: 0.90, green: 0.25, blue: 0.35))
                VStack(alignment: .leading, spacing: 2) {
                    Text("连接 Apple 健康")
                        .font(AppleTokens.Fonts.title3.bold())
                    Text("无需连接电脑，iPhone 本地即可独立分析")
                        .font(AppleTokens.Fonts.caption)
                        .foregroundStyle(Weave.muted)
                }
            }
            Text("授权读取步数、睡眠分期、静息心率、HRV、血氧与运动记录。原始数据留在你的设备本地，只在你点击「AI 健康解读」时把每日汇总发给对话模型。")
                .font(AppleTokens.Fonts.callout)
                .foregroundStyle(Weave.secondary)
            HStack(spacing: 10) {
                Button("授权并读取 Apple 健康") {
                    Task { await health.expand(app: app) }
                }
                .disabled(health.busy)
                .buttonStyle(PrimaryActionStyle())
                .accessibilityIdentifier("phoneHealth.authorize")

                Button("手动录入") {
                    showManualEntry = true
                }
                .buttonStyle(OutlineActionStyle())
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .phoneCard()
    }

    // MARK: - Dashboard Cards

    private func aiSummaryCard(_ today: DailyHealth) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label("今日健康概览", systemImage: "sparkles")
                    .font(AppleTokens.Fonts.caption.weight(.semibold))
                    .foregroundStyle(Weave.accent)
                Spacer()
                if let day = latestEntry?.day {
                    Text(day)
                        .font(AppleTokens.Fonts.caption)
                        .foregroundStyle(Weave.muted)
                }
            }
            Text(localHeadline(today))
                .font(AppleTokens.Fonts.title3.bold())
                .foregroundStyle(Weave.ink)
            Text(localSubSummary(today))
                .font(AppleTokens.Fonts.callout)
                .foregroundStyle(Weave.secondary)

            HStack(spacing: 10) {
                if let ask {
                    Button {
                        ask(buildHealthPrompt())
                    } label: {
                        Label("让 AI 解读我的健康", systemImage: "bubble.left.and.sparkles.fill")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PrimaryActionStyle())
                    .accessibilityIdentifier("phoneHealth.askAI")
                }
                if health.reader.available && health.state.expandedAuthorization != true {
                    Button("补全指标权限") {
                        Task { await health.expand(app: app) }
                    }
                    .buttonStyle(OutlineActionStyle())
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .phoneCard()
    }

    private func sleepHeroCard(_ today: DailyHealth) -> some View {
        let totalMin = today.sleepMinutes ?? today.sleep?.minutes
        let deep = today.sleep?.deepMinutes ?? 0
        let rem = today.sleep?.remMinutes ?? 0
        let core = today.sleep?.coreMinutes ?? max(0, (totalMin ?? 0) - deep - rem)
        let stageSum = max(1, deep + rem + core)

        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label("昨晚睡眠", systemImage: "moon.stars.fill")
                    .font(AppleTokens.Fonts.headline)
                    .foregroundStyle(Weave.ink)
                Spacer()
                if let start = today.sleep?.start, let end = today.sleep?.end {
                    Text("\(PhoneHealthText.time(start, zone: .current)) – \(PhoneHealthText.time(end, zone: .current))")
                        .font(AppleTokens.Fonts.caption)
                        .foregroundStyle(Weave.muted)
                }
            }
            HealthDurationNumber(minutes: totalMin)

            if (totalMin ?? 0) > 0 && (deep > 0 || rem > 0) {
                GeometryReader { geo in
                    HStack(spacing: 2) {
                        Capsule()
                            .fill(Color(red: 0.25, green: 0.36, blue: 0.90))
                            .frame(width: max(6, geo.size.width * CGFloat(deep / stageSum)))
                        Capsule()
                            .fill(Color(red: 0.45, green: 0.72, blue: 0.98))
                            .frame(width: max(6, geo.size.width * CGFloat(rem / stageSum)))
                        Capsule()
                            .fill(Color(red: 0.65, green: 0.75, blue: 0.92).opacity(0.6))
                    }
                }
                .frame(height: 8)

                HStack(spacing: 14) {
                    stageLegend(color: Color(red: 0.25, green: 0.36, blue: 0.90), label: "深睡 \(formatMinutes(deep))")
                    stageLegend(color: Color(red: 0.45, green: 0.72, blue: 0.98), label: "REM \(formatMinutes(rem))")
                    stageLegend(color: Color(red: 0.65, green: 0.75, blue: 0.92), label: "核心 \(formatMinutes(core))")
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .phoneCard()
    }

    private func stageLegend(color: Color, label: String) -> some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 7, height: 7)
            Text(label).font(AppleTokens.Fonts.caption).foregroundStyle(Weave.muted)
        }
    }

    private func activityCard(_ today: DailyHealth) -> some View {
        let steps = today.steps ?? 0
        let goal = 8000.0
        let progress = min(1.0, Double(steps) / goal)

        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 16) {
                ZStack {
                    Circle()
                        .stroke(Weave.line, lineWidth: 8)
                    Circle()
                        .trim(from: 0, to: progress)
                        .stroke(
                            Color(red: 0.16, green: 0.74, blue: 0.52),
                            style: StrokeStyle(lineWidth: 8, lineCap: .round)
                        )
                        .rotationEffect(.degrees(-90))
                    Text("\(Int((progress * 100).rounded()))%")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(Weave.ink)
                }
                .frame(width: 58, height: 58)

                VStack(alignment: .leading, spacing: 4) {
                    Text("今日活动")
                        .font(AppleTokens.Fonts.headline)
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Text(today.steps.map { "\($0)" } ?? "—")
                            .font(AppleTokens.Fonts.title.bold())
                        Text("步 / 8000")
                            .font(AppleTokens.Fonts.caption)
                            .foregroundStyle(Weave.muted)
                    }
                    Text("活动能量 \(PhoneHealthText.number(today.activeEnergyKcal)) 千卡 · 运动 \(formatMinutes(today.exerciseMinutes))")
                        .font(AppleTokens.Fonts.caption)
                        .foregroundStyle(Weave.secondary)
                }
                Spacer()
            }

            if !today.workouts.isEmpty {
                Divider().overlay(Weave.line)
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(today.workouts.enumerated()), id: \.offset) { _, workout in
                        HStack {
                            Image(systemName: "figure.run")
                                .font(.system(size: 13))
                                .foregroundStyle(Weave.accent)
                            Text(workout.type)
                                .font(AppleTokens.Fonts.callout.weight(.medium))
                            Spacer()
                            Text(formatMinutes(workout.minutes))
                                .font(AppleTokens.Fonts.callout)
                                .foregroundStyle(Weave.secondary)
                            if let kcal = workout.kcal {
                                Text("· \(Int(kcal.rounded())) 千卡")
                                    .font(AppleTokens.Fonts.caption)
                                    .foregroundStyle(Weave.muted)
                            }
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .phoneCard()
    }

    private func vitalsGrid(_ today: DailyHealth) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("身体指标")
                .font(AppleTokens.Fonts.headline)
                .padding(.horizontal, 4)

            LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], spacing: 12) {
                vitalTile("静息心率", value: PhoneHealthText.number(today.restingHeartRateBpm), unit: "次/分", symbol: "heart.fill", tint: Color(red: 0.92, green: 0.28, blue: 0.36))
                vitalTile("心率变异性", value: PhoneHealthText.number(today.hrvSdnnMs), unit: "毫秒", symbol: "waveform.path.ecg", tint: Color(red: 0.22, green: 0.62, blue: 0.96))
                vitalTile("血氧饱和度", value: PhoneHealthText.number(today.spo2Pct), unit: "%", symbol: "lungs.fill", tint: Color(red: 0.14, green: 0.72, blue: 0.62))
                vitalTile("呼吸频率", value: PhoneHealthText.number(today.respiratoryRateBrpm), unit: "次/分", symbol: "wind", tint: Color(red: 0.52, green: 0.48, blue: 0.94))
                if today.wristTempC != nil || today.vo2Max != nil {
                    vitalTile("手腕温度", value: PhoneHealthText.number(today.wristTempC, metric: "wristTempC"), unit: "°C", symbol: "thermometer.medium", tint: Color(red: 0.94, green: 0.56, blue: 0.20))
                    vitalTile("最大摄氧量", value: PhoneHealthText.number(today.vo2Max), unit: "mL/kg", symbol: "flame.fill", tint: Color(red: 0.92, green: 0.42, blue: 0.22))
                }
            }
        }
    }

    private func vitalTile(_ title: String, value: String, unit: String, symbol: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: symbol)
                    .font(.system(size: 13))
                    .foregroundStyle(tint)
                Text(title)
                    .font(AppleTokens.Fonts.caption.weight(.medium))
                    .foregroundStyle(Weave.secondary)
            }
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(value)
                    .font(AppleTokens.Fonts.title2.bold())
                    .foregroundStyle(Weave.ink)
                Text(unit)
                    .font(AppleTokens.Fonts.caption)
                    .foregroundStyle(Weave.muted)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 84, alignment: .leading)
        .phoneCard()
    }

    private var trendsSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("近 7 天趋势")
                .font(AppleTokens.Fonts.headline)
                .padding(.horizontal, 4)

            VStack(alignment: .leading, spacing: 8) {
                Text("每日步数")
                    .font(AppleTokens.Fonts.callout.weight(.medium))
                    .foregroundStyle(Weave.secondary)
                Chart(recent7Days, id: \.day) { item in
                    BarMark(
                        x: .value("日期", shortDay(item.day)),
                        y: .value("步数", item.value.steps ?? 0)
                    )
                    .foregroundStyle(Color(red: 0.16, green: 0.74, blue: 0.52).gradient)
                    .cornerRadius(5)
                }
                .frame(height: 128)
            }
            .phoneCard()

            if recent7Days.contains(where: { ($0.value.sleepMinutes ?? 0) > 0 }) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("睡眠时长（小时）")
                        .font(AppleTokens.Fonts.callout.weight(.medium))
                        .foregroundStyle(Weave.secondary)
                    Chart(recent7Days, id: \.day) { item in
                        BarMark(
                            x: .value("日期", shortDay(item.day)),
                            y: .value("小时", (item.value.sleepMinutes ?? 0) / 60.0)
                        )
                        .foregroundStyle(Color(red: 0.30, green: 0.48, blue: 0.94).gradient)
                        .cornerRadius(5)
                    }
                    .frame(height: 128)
                }
                .phoneCard()
            }
        }
    }

    private var emptyReadingsCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("暂时还没有读到健康数据")
                .font(AppleTokens.Fonts.headline)
            Text("请确认已在 iPhone「设置 → 健康 → 数据访问与设备 → WeftMate」中打开读取权限，然后下拉刷新；也可以直接手动快速录入。")
                .font(AppleTokens.Fonts.callout)
                .foregroundStyle(Weave.muted)
            HStack(spacing: 10) {
                Button("重新请求权限") {
                    Task { await health.expand(app: app) }
                }
                .buttonStyle(OutlineActionStyle())
                Button("快速录入") {
                    showManualEntry = true
                }
                .buttonStyle(OutlineActionStyle())
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .phoneCard()
    }

    // MARK: - Helpers

    private func localHeadline(_ today: DailyHealth) -> String {
        if let sleep = today.sleepMinutes, sleep >= 420 { return "昨晚睡眠充足，今天状态不错" }
        if let sleep = today.sleepMinutes, sleep < 360 { return "昨晚睡得偏短，今天记得留出恢复时间" }
        if let steps = today.steps, steps >= 8000 { return "今日步数已达标，保持节奏" }
        return "听听身体今天的节奏"
    }

    private func localSubSummary(_ today: DailyHealth) -> String {
        var parts: [String] = []
        if let sleep = today.sleepMinutes { parts.append("睡眠 \(formatMinutes(sleep))") }
        if let steps = today.steps { parts.append("步数 \(steps)") }
        if let rhr = today.restingHeartRateBpm { parts.append("静息心率 \(Int(rhr.rounded())) 次/分") }
        if let hrv = today.hrvSdnnMs { parts.append("HRV \(Int(hrv.rounded())) ms") }
        return parts.isEmpty ? "今天的测量正在陆续同步中。" : parts.joined(separator: " · ")
    }

    private func buildHealthPrompt() -> String {
        var lines: [String] = ["请根据我最近从 iPhone 健康记录读取的汇总数据，帮我分析一下睡眠、恢复状态和今天的运动/作息建议（语气自然简洁）："]
        for item in recent7Days {
            let v = item.value
            var segs: [String] = []
            if let s = v.steps { segs.append("步数\(s)") }
            if let sl = v.sleepMinutes { segs.append("睡眠\(formatMinutes(sl))") }
            if let deep = v.sleep?.deepMinutes, deep > 0 { segs.append("深睡\(formatMinutes(deep))") }
            if let rem = v.sleep?.remMinutes, rem > 0 { segs.append("REM \(formatMinutes(rem))") }
            if let rhr = v.restingHeartRateBpm { segs.append("静息心率\(Int(rhr.rounded()))") }
            if let hrv = v.hrvSdnnMs { segs.append("HRV \(Int(hrv.rounded()))ms") }
            if let spo2 = v.spo2Pct { segs.append("血氧\(String(format: "%.1f", spo2))%") }
            if let ex = v.exerciseMinutes, ex > 0 { segs.append("运动\(formatMinutes(ex))") }
            if !segs.isEmpty {
                lines.append("- \(item.day): " + segs.joined(separator: "，"))
            }
        }
        return lines.joined(separator: "\n")
    }

    private func shortDay(_ iso: String) -> String { String(iso.suffix(5)) }

    private func formatMinutes(_ value: Double?) -> String {
        guard let value else { return "—" }
        let n = Int(value.rounded())
        return n >= 60 ? "\(n / 60)小时\(n % 60)分" : "\(n)分钟"
    }
}

/// Standalone page wrapper used when Phone-Direct mode is active.
struct PhoneLocalHealthView: View {
    @ObservedObject var app: AppleAppModel
    @EnvironmentObject private var health: DailyHealthModel
    var ask: ((String) -> Void)? = nil

    var body: some View {
        ScrollView {
            PhoneLocalHealthBody(app: app, ask: ask)
                .padding(AppleTokens.Space.p16)
        }
        .background(Weave.canvas)
        .navigationTitle("健康")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await health.activate(app: app) }
                } label: {
                    WeftIcon("sync")
                }
                .disabled(health.busy)
                .accessibilityLabel("刷新健康数据")
                .accessibilityIdentifier("phoneHealth.refresh")
            }
        }
        .refreshable {
            await health.activate(app: app)
        }
        .task(id: app.phoneAccountIdentity) {
            await health.enteredHealthPage(app: app)
            if health.state.connected && health.state.expandedAuthorization != true {
                _ = await health.checkExpansion(app: app)
            }
        }
    }
}

// MARK: - Apple Shortcuts Sync Guide Sheet (Works Free with Sideloadly!)

private struct PhoneShortcutsHealthGuideSheet: View {
    @Binding var copiedToast: Bool
    @Environment(\.dismiss) private var dismiss

    private let urlTemplate = "com.weftmate.apple://health-import?steps=步数&sleepMin=睡眠分钟&rhr=静息心率&hrv=HRV&spo2=血氧&kcal=活动能量&exMin=运动分钟"

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text("为什么需要快捷指令？")
                        .font(AppleTokens.Fonts.headline)
                    Text("苹果规定免费个人 Apple ID 签名的 App（如 Sideloadly 侧载）不能直接申请 HealthKit 证书权限。但系统自带的「快捷指令」App 拥有完整免费的 Apple 健康读取权限，可以一键把今日步数、睡眠、心率传回 WeftMate，还能设置每天早上自动静默同步！")
                        .font(AppleTokens.Fonts.callout)
                        .foregroundStyle(Weave.secondary)

                    VStack(alignment: .leading, spacing: 10) {
                        Text("3 步配置（约 1 分钟）")
                            .font(AppleTokens.Fonts.headline)
                        Text("1. 打开 iPhone 自带的「快捷指令」App，点右上角「+」新建。")
                        Text("2. 搜索添加「查找健康样本」（比如：类型选「步数」/「睡眠」/「静息心率」，开始日期选「今天」）。")
                        Text("3. 添加「打开 URL」操作，粘贴下方链接，把等号后面的中文替换成上一步查到的健康变量（只填你关心的几项就行，不填的可删掉）：")
                    }
                    .font(AppleTokens.Fonts.callout)

                    Text(urlTemplate)
                        .font(.system(.caption, design: .monospaced))
                        .textSelection(.enabled)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Weave.soft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))

                    HStack(spacing: 10) {
                        Button {
                            UIPasteboard.general.string = urlTemplate
                            copiedToast = true
                        } label: {
                            Label(copiedToast ? "已复制链接模板" : "复制回调链接模板", systemImage: copiedToast ? "checkmark" : "doc.on.doc")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(PrimaryActionStyle())

                        Button {
                            if let url = URL(string: "shortcuts://") {
                                UIApplication.shared.open(url)
                            }
                        } label: {
                            Label("打开快捷指令", systemImage: "arrow.up.forward.app")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(OutlineActionStyle())
                    }
                }
                .padding(20)
            }
            .background(Weave.canvas)
            .navigationTitle("快捷指令同步健康")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
        }
    }
}

// MARK: - Quick Manual Health Entry Sheet

private struct PhoneManualHealthEntrySheet: View {
    @ObservedObject var app: AppleAppModel
    @EnvironmentObject private var health: DailyHealthModel
    @Environment(\.dismiss) private var dismiss

    @State private var stepsText: String
    @State private var sleepHoursText: String
    @State private var rhrText: String
    @State private var hrvText: String
    @State private var spo2Text: String
    @State private var exMinText: String

    init(app: AppleAppModel, existing: DailyHealth?) {
        self.app = app
        _stepsText = State(initialValue: existing?.steps.map { "\($0)" } ?? "")
        _sleepHoursText = State(initialValue: existing?.sleepMinutes.map { String(format: "%.1f", $0 / 60.0) } ?? "")
        _rhrText = State(initialValue: existing?.restingHeartRateBpm.map { "\(Int($0.rounded()))" } ?? "")
        _hrvText = State(initialValue: existing?.hrvSdnnMs.map { "\(Int($0.rounded()))" } ?? "")
        _spo2Text = State(initialValue: existing?.spo2Pct.map { "\(Int($0.rounded()))" } ?? "")
        _exMinText = State(initialValue: existing?.exerciseMinutes.map { "\(Int($0.rounded()))" } ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("今日健康指标（可只填其中几项）") {
                    HStack {
                        Text("今日步数")
                        Spacer()
                        TextField("例如 7500", text: $stepsText)
                            .keyboardType(.numberPad)
                            .multilineTextAlignment(.trailing)
                    }
                    HStack {
                        Text("昨晚睡眠（小时）")
                        Spacer()
                        TextField("例如 7.5", text: $sleepHoursText)
                            .keyboardType(.decimalPad)
                            .multilineTextAlignment(.trailing)
                    }
                    HStack {
                        Text("静息心率（次/分）")
                        Spacer()
                        TextField("例如 60", text: $rhrText)
                            .keyboardType(.decimalPad)
                            .multilineTextAlignment(.trailing)
                    }
                    HStack {
                        Text("心率变异性 HRV（毫秒）")
                        Spacer()
                        TextField("例如 55", text: $hrvText)
                            .keyboardType(.decimalPad)
                            .multilineTextAlignment(.trailing)
                    }
                    HStack {
                        Text("血氧饱和度（%）")
                        Spacer()
                        TextField("例如 98", text: $spo2Text)
                            .keyboardType(.decimalPad)
                            .multilineTextAlignment(.trailing)
                    }
                    HStack {
                        Text("今日运动（分钟）")
                        Spacer()
                        TextField("例如 30", text: $exMinText)
                            .keyboardType(.numberPad)
                            .multilineTextAlignment(.trailing)
                    }
                }
            }
            .navigationTitle("记录今日健康")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        health.importLocalSnapshot(
                            steps: Int(stepsText.trimmingCharacters(in: .whitespaces)),
                            sleepMinutes: Double(sleepHoursText.trimmingCharacters(in: .whitespaces)).map { $0 * 60.0 },
                            restingHeartRateBpm: Double(rhrText.trimmingCharacters(in: .whitespaces)),
                            hrvSdnnMs: Double(hrvText.trimmingCharacters(in: .whitespaces)),
                            spo2Pct: Double(spo2Text.trimmingCharacters(in: .whitespaces)),
                            exerciseMinutes: Double(exMinText.trimmingCharacters(in: .whitespaces)),
                            app: app
                        )
                        dismiss()
                    }
                }
            }
        }
    }
}
