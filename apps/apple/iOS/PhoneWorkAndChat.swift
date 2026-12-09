import SwiftUI
import WeftMateCore
import UniformTypeIdentifiers
import PhotosUI

private struct PhoneWorkAppKey: EnvironmentKey { static let defaultValue: AppleAppModel? = nil }
extension EnvironmentValues {
    var phoneWorkApp: AppleAppModel? {
        get { self[PhoneWorkAppKey.self] }
        set { self[PhoneWorkAppKey.self]=newValue }
    }
}

struct PhoneConversationModes: View {
    @Binding var selection: ConversationMode
    var body: some View {
        HStack(spacing: AppleTokens.Space.p4) {
            ForEach(ConversationMode.allCases, id: \.self) { mode in
                Button { selection = mode } label: {
                    WeftLabel(mode.title, icon: mode.icon)
                        .frame(maxWidth: .infinity, minHeight: AppleTokens.Space.p44)
                        .foregroundStyle(selection == mode ? Weave.ink : Weave.secondary)
                        .background(selection == mode ? Weave.surface : .clear, in: Capsule())
                }.buttonStyle(.plain).accessibilityLabel(mode.title)
                    .accessibilityValue(selection == mode ? "已选择" : "未选择")
                    .accessibilityIdentifier("phone.mode." + mode.rawValue)
            }
        }.padding(AppleTokens.Space.p4).background(Weave.soft, in: Capsule())
            .padding(.horizontal, AppleTokens.Space.p12)
    }
}

struct PhoneWorkSelection: View {
    @ObservedObject var app: AppleAppModel
    @ObservedObject private var cloud: CloudLoginModel
    @Binding var projectID: String
    var allowsComputer = true
    init(app: AppleAppModel, projectID: Binding<String>, allowsComputer: Bool = true) {
        self.app = app; cloud = app.cloudLogin; _projectID = projectID; self.allowsComputer = allowsComputer
    }
    var body: some View {
        VStack(spacing:0) {
            if allowsComputer {
                NavigationLink {
                    List {
                        ForEach(cloud.hosts) { host in
                            Button {
                                if (host.hostId ?? host.id) != app.session?.hostId {
                                    projectID=""; Task { await cloud.connectHost(id:host.hostId ?? host.id) }
                                }
                            } label: {
                                HStack {
                                    PhoneChatPageRow(title:host.computerName,subtitle:host.online ? "在线" : "不在线",icon:"desktop")
                                    if (host.hostId ?? host.id) == app.session?.hostId { WeftIcon("allow",size:16) }
                                }
                            }.buttonStyle(.plain).disabled(!host.online).accessibilityIdentifier("phone.work.computer."+host.id)
                        }
                        if cloud.hosts.isEmpty { Text("从设置里添加电脑，再回到这里。") }
                        if let error=cloud.error { Text(error).foregroundStyle(Weave.danger) }
                    }.navigationTitle("选择电脑").toolbar(.visible,for:.navigationBar).background(Weave.grouped)
                } label: { PhoneChatPageRow(title:cloud.selectedComputerName,subtitle:app.offline.hostOffline ? "电脑暂时不在线" : "当前连接的电脑",icon:"desktop") }
                    .accessibilityIdentifier("phone.work.computer")
                Divider()
            }
            NavigationLink {
                PhoneWorkProjects(app:app,projectID:$projectID)
            } label: {
                let project=app.projects.first { $0.id == projectID }
                PhoneChatPageRow(title:project?.name ?? "选择项目或文件夹",subtitle:project.map { "项目 · "+$0.permission.title } ?? "先确定读写范围",icon:"folder")
            }.accessibilityIdentifier("phone.work.project")
        }.buttonStyle(.plain).padding(.horizontal,AppleTokens.Space.p16)
            .background(Weave.surface,in:RoundedRectangle(cornerRadius:AppleTokens.Phone.groupRadius))
    }
}
private struct PhoneWorkProjects: View {
    @ObservedObject var app: AppleAppModel
    @Binding var projectID: String
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        List {
            Section("项目与读写范围") {
                ForEach(app.projects.filter { !$0.revoked }) { project in
                    Button { projectID=project.id; dismiss() } label: {
                        HStack {
                            PhoneChatPageRow(title:project.name,subtitle:project.permission.title,icon:"folder")
                            if project.id == projectID { WeftIcon("allow",size:16) }
                        }
                    }.buttonStyle(.plain).accessibilityIdentifier("phone.work.project."+project.id)
                }
            }
            Section {
                Text("工作只使用所选项目的文件范围，危险操作继续询问。项目在电脑上创建和管理。")
                    .font(AppleTokens.Fonts.callout).foregroundStyle(Weave.muted)
                if app.projects.isEmpty { Button("刷新项目") { Task { await app.refresh() } } }
                if let error=app.projectsError { Text(error).foregroundStyle(Weave.danger) }
            }
        }.navigationTitle("选择项目").toolbar(.visible,for:.navigationBar).background(Weave.grouped)
    }
}

struct PhoneNewConversation: View {
    @ObservedObject var app: AppleAppModel
    var mode: ConversationMode
    @ObservedObject private var catalogue: MainChatModel
    init(app: AppleAppModel, mode: ConversationMode, initialProjectID:String = "") { self.app=app; self.mode=mode; catalogue=app.mainChat; _projectID=State(initialValue:initialProjectID) }
    @State private var files: [ConversationAttachmentDraft] = []
    @State private var importing=false
    @State private var camera=false
    @State private var photos=false
    @State private var photoSelection: [PhotosPickerItem] = []
    @State private var importEpoch: UUID?
    @State private var dictation=false
    private var text: String {
        get { app.phoneNewConversationDraft }
        nonmutating set { app.phoneNewConversationDraft=newValue }
    }
    @State private var projectID = ""
    @State private var modelsOpen = false
    @State private var targetSheetOpen = false
    @State private var busy = false
    @State private var error: String?
    @FocusState private var focused: Bool
    @Environment(\.phoneNewChat) private var startNewChat
    private var canWork: Bool { WorkAndChat.canCreateWork(connected: app.session?.verification == .verified && !app.offline.hostOffline && !app.cloudLogin.selectedComputerUnavailable, taskAvailable: app.executionAccount) }
    private var activeComputerModelLabel: String {
        let currentID = catalogue.modelID
        if let serviceModel = app.modelServices.flatMap(\.models).first(where: { $0.matches(currentID) || $0.modelId == currentID }) {
            return serviceModel.name
        }
        if let legacy = catalogue.models.first(where: { $0.id == currentID }) { return legacy.name }
        return currentID.isEmpty ? "选择模型" : currentID
    }
    var body: some View {
        VStack(spacing: AppleTokens.Space.p0) {
            if mode == .chat {
                PhoneChatHeader(
                    title: activeComputerModelLabel,
                    status: app.cloudLogin.selectedComputerName + (app.offline.hostOffline ? " · 离线" : " · 在线"),
                    online: !app.offline.hostOffline,
                    onTitleTap: { focused = false; targetSheetOpen = true }
                ) {
                    Button { focused = false; startNewChat?() } label: { WeftIcon("plus") }
                        .accessibilityLabel("新建对话")
                        .accessibilityIdentifier("phone.new.reset")
                }
            }
            if mode == .work {
                ScrollView {
                    VStack(alignment:.leading,spacing:AppleTokens.Space.p20) {
                        Text("开始一件工作").font(AppleTokens.Fonts.largeTitle.bold())
                        Text("先选好电脑和项目，再交代事情。").foregroundStyle(Weave.muted)
                        Text("这次在哪里做").font(AppleTokens.Fonts.caption).foregroundStyle(Weave.muted)
                        PhoneWorkSelection(app:app,projectID:$projectID)
                        composer
                        Text("开始工作后，这段对话保持工作模式；想纯聊天可以另开一段。")
                            .font(AppleTokens.Fonts.callout).foregroundStyle(Weave.secondary)
                        Button { focused=false; Task { await send() } } label: { Text(busy ? "正在开始…" : "开始工作").frame(maxWidth:.infinity) }
                            .buttonStyle(PrimaryActionStyle()).disabled(busy || !canWork || !app.projects.contains { $0.id == projectID } || text.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty && files.isEmpty)
                            .accessibilityIdentifier("phone.work.start")
                        if !canWork {
                            Text(WorkAndChat.noComputer).font(AppleTokens.Fonts.callout).foregroundStyle(Weave.muted)
                            if WorkAndChat.offlineWorkAvailable(snapshot:app.offline.workSnapshot,authorization:app.cloudLogin.offlineWorkAuthorization,authenticated:app.cloudLogin.authenticated) { PhoneOfflineWork(app:app) }
                        }
                        if let error { Text(error).foregroundStyle(Weave.danger) }
                    }.padding(AppleTokens.Phone.pageInset)
                }
            } else {
                PhoneAgentWelcomeView(
                    app: app,
                    phone: app.phoneChat,
                    usingComputer: true,
                    errorText: error,
                    onPickPrompt: { prompt in app.phoneNewConversationDraft = prompt; focused = true },
                    onAddPhoneModel: { focused = false; targetSheetOpen = true }
                )
            }

        }.safeAreaInset(edge:.bottom,spacing:0) { if mode == .chat { composer } }
            .background(mode == .work ? Weave.grouped : Weave.canvas)
            .navigationTitle("").navigationBarTitleDisplayMode(.inline)
            .toolbar(mode == .work ? .visible : .hidden, for: .navigationBar)
            .sheet(isPresented: $targetSheetOpen) {
                PhoneUnifiedModelSheet(app: app, phone: app.phoneChat, onClose: { targetSheetOpen = false })
            }
            .fileImporter(isPresented:$importing,allowedContentTypes:[.item],allowsMultipleSelection:true,onCompletion:importCallback)
            .photosPicker(isPresented:$photos,selection:$photoSelection,maxSelectionCount:4,matching:.images)
            .onChange(of:photoSelection) { _,items in
                let epoch=importEpoch
                Task {
                    for item in items {
                        guard epoch == app.accountEpoch else { return }
                        if let data=try? await item.loadTransferable(type:Data.self) {
                            let url=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString+".jpg")
                            do { try data.write(to:url); addFiles([url]); try? FileManager.default.removeItem(at:url) } catch { self.error="照片没能打开，请重试。" }
                        }
                    }
                    photoSelection=[]
                }
            }
            .onChange(of:app.accountEpoch) { _,_ in files.forEach { $0.removeTemporaryFiles() };files=[];text="";importing=false;photos=false }
            .sheet(isPresented:$camera) { ComposerCamera { url in camera=false; if let url,importEpoch == app.accountEpoch { addFiles([url]);try? FileManager.default.removeItem(at:url) } } }
            .sheet(isPresented: $modelsOpen) { SettingsView(model: app, route: .init(categoryID: "models"), onClose: { modelsOpen = false }) }
            .onChange(of: app.session?.hostId) { _, _ in projectID = "" }
    }
    private var composer: some View {
                VStack(alignment: .leading, spacing: AppleTokens.Space.p8) {
                    if !files.isEmpty {
                        ScrollView(.horizontal) { HStack {
                            ForEach(files) { file in PhoneAttachmentBlock(name:file.original.name,image:file.original.isImage ? file.file : nil,isImage:file.original.isImage,status:nil,remove:{ file.removeTemporaryFiles(); files.removeAll { $0.id == file.id } }) }
                        } }
                    }
                    TextField(mode == .chat ? "聊一聊…" : "让电脑做什么…", text: $app.phoneNewConversationDraft, axis: .vertical)
                        .lineLimit(1...5).focused($focused).accessibilityIdentifier("phone.new.text")
                    composerTools
                }.phoneChatComposer()
    }
    private var composerTools: some View {
                    HStack {
                        PhoneActionMenu {
                            if UIImagePickerController.isSourceTypeAvailable(.camera) { Button("拍照") { focused=false;importEpoch=app.accountEpoch;camera=true } }
                            Button("照片图库") { focused=false;importEpoch=app.accountEpoch;photos=true }
                            Button("选择文件") { focused=false;importEpoch=app.accountEpoch;importing=true }
                        } label: { WeftIcon("plus").phoneMenuLabel(circle:true,onCard:true) }.phoneIcon().accessibilityLabel("添加").accessibilityIdentifier("phone.new.plus")
                        ApprovalModeControl(model:app,sessionID:nil,compact:true)
                        if app.modelServicesSupported == true {
                        ServiceModelMenuButton(services: app.modelServices, current: app.mainChat.modelID,
                            label: activeComputerModelLabel, usesImages: false, thinkingSupported: false, thinking: .constant(false),
                            select: { service, item in Task { await app.chooseServiceModel(service, item, conversation: nil) } },
                            add: { modelsOpen = true }, refresh: { Task { await app.refreshServiceMenus() } }, identifier: "phone.new.model")
                        } else {
                            Menu {
                                ForEach(catalogue.models.filter(\.configured)) { item in
                                    Button { catalogue.modelID=item.id } label: {
                                        if item.id == catalogue.modelID { Label(item.name,systemImage:"checkmark") } else { Text(item.name) }
                                    }
                                }
                                Button("添加模型服务…") { modelsOpen=true }
                            } label: { WeftIcon("model").phoneMenuLabel(circle:true,onCard:true) }.phoneIcon().accessibilityLabel("模型选择").accessibilityIdentifier("phone.new.model")
                        }
                        Spacer()
                        if mode == .chat {
                        let isVoice = text.isEmpty && files.isEmpty && !busy
                        if isVoice {
                            PhoneMicTriggerButton(
                                onTapVoiceCall: {
                                    focused = false
                                    PhoneVoiceChatBridge.startCall(app: app, mainChat: app.mainChat)
                                },
                                onStartVoiceBar: {
                                    focused = false
                                    PhoneVoiceCallEngine.shared.startVoiceBar { spoken in
                                        app.phoneNewConversationDraft = spoken
                                        Task { await send() }
                                    }
                                },
                                onFinishVoiceBar: { shouldSend in
                                    PhoneVoiceCallEngine.shared.finishVoiceBar(send: shouldSend)
                                }
                            )
                            .accessibilityIdentifier("phone.new.send")
                        } else {
                            Button {
                                focused = false
                                Task { await send() }
                            } label: { WeftIcon(busy ? "stop" : "send") }
                                .phoneIcon(primary: true)
                                .disabled(busy || catalogue.modelID.isEmpty || (mode == .work && !app.projects.contains { $0.id == projectID }))
                                .accessibilityLabel("发送").accessibilityIdentifier("phone.new.send")
                        }
                        }
                    }
    }
    private var importCallback: @Sendable (Result<[URL],Error>) -> Void {
        let epoch=importEpoch
        return Self.fileCallback { result in
            guard epoch == app.accountEpoch else { return }
            if case .success(let urls)=result { addFiles(urls) }
            else if case .failure=result { error="文件没能打开，请重试。" }
        }
    }
    nonisolated private static func fileCallback(_ complete: @escaping @MainActor @Sendable (Result<[URL],Error>) -> Void) -> @Sendable (Result<[URL],Error>) -> Void {
        { @Sendable result in Task { @MainActor in complete(result) } }
    }
    private func addFiles(_ urls: [URL]) {
        do {
            guard files.count+urls.count <= 4 else { error="每条消息最多添加 4 个附件。";return }
            for url in urls { files.append(try ConversationAttachmentDraft.prepare(file:url)) }
        } catch { self.error="附件未添加，请重试。" }
    }
    private func send() async {
        busy = true; defer { busy = false }
        error = nil; app.mainChat.error = nil
        let draft = text, epoch = app.accountEpoch
        app.openedSessionID = nil
        app.phoneCreatingWork = mode == .work
        defer { app.phoneCreatingWork = false }
        if mode == .work {
            guard let project = app.projects.first(where: { $0.id == projectID }), canWork else { return }
            await app.beginProjectConversation(project)
            if app.projectModels.contains(where: { $0.id == app.mainChat.modelID }) { app.projectModelID = app.mainChat.modelID }
            // The selection remains in the composer; the existing creation flow owns retries and receipts.
            await app.createProjectConversation()
        } else {
            if app.mainChat.chat == nil { await app.mainChat.configure() }
            await app.mainChat.createSide(fresh: true)
        }
        guard app.accountEpoch == epoch, let id = app.openedSessionID,
              let row = app.conversations.first(where: { $0.id == id }) else { error = app.projectError ?? app.mainChat.error ?? "还没能新建，请重试。"; return }
        await app.open(row)
        guard app.accountEpoch == epoch else { return }
        guard app.transferComposer(from:nil,to:row,text:draft,files:files,epoch:epoch) else { error="草稿还没能接着发送，请重试。";return }
        text = ""; files=[]
        await app.send(row, accountEpoch: epoch)
    }
}

struct PhoneWorkDirectoryLine: View {
    @ObservedObject var app: AppleAppModel
    var row: ConversationSummary
    var body: some View {
        NavigationLink {
            PhoneWorkProjects(app:app,projectID:Binding(get:{row.projectId ?? ""},set:{ id in Task { await app.updateMetadata(row,projectID:id,changeProject:true) } }))
        } label: { PhoneChatPageRow(title:row.projectName ?? "选择项目",subtitle:"工作 · "+app.cloudLogin.selectedComputerName,icon:"folder") }
            .buttonStyle(.plain).disabled(row.running || app.lifecycleBusy || row.taskAvailable == false)
            .padding(.horizontal,AppleTokens.Space.p12)

    }
}

struct PhoneWorkSwitchCard: View {
    @ObservedObject var app: AppleAppModel
    @ObservedObject var model: TaskInteractionModel
    var approval: SessionApproval
    @State private var projectID = ""
    private var key: String { "approval:" + approval.id }
    private func decide(accept: Bool) async {
        await model.switchToWork(approval,capabilities:app.mainChat.capabilities,project:app.projects.first { $0.id == projectID },accept:accept)
        if model.isRegistered(key) { await app.refresh() }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: AppleTokens.Space.p12) {
            Text("这件事需要在电脑上做。要切换到工作吗？").font(AppleTokens.Fonts.headline)
            Text("由 " + app.cloudLogin.selectedComputerName + " 接着做，保留这段对话。电脑操作仍会按原来的权限询问。")
                .font(AppleTokens.Fonts.callout).foregroundStyle(Weave.muted)
            if app.offline.hostOffline {
                Text("需要一台在线的电脑").foregroundStyle(Weave.muted)
                if app.cloudLogin.authenticated, app.offline.workSnapshot?.taskRecipient != nil, app.cloudLogin.offlineWorkAuthorization?.supportsTasks == true { PhoneOfflineWork(app:app) }
            }
            else { PhoneWorkSelection(app: app, projectID: $projectID, allowsComputer: false) }
            HStack {
                Spacer()
                Button("继续对话") { Task { await decide(accept:false) } }.buttonStyle(OutlineActionStyle())
                    .disabled(!model.canRespond(key)).accessibilityIdentifier("phone.work.reject")
                Button("切换到工作") { Task { await decide(accept:true) } }
                    .buttonStyle(PrimaryActionStyle()).disabled(!model.canRespond(key) || app.offline.hostOffline || !app.projects.contains { $0.id == projectID })
                    .accessibilityIdentifier("phone.work.accept")
            }
            if let error = model.errors[key] { Text(error).font(AppleTokens.Fonts.caption).foregroundStyle(Weave.danger) }
            if model.hasSaved(key) { Button("核对并继续原提交") { Task { await model.continueOriginal(key); await app.refresh() } } }
        }.padding(AppleTokens.Space.p16).background(Weave.surface, in: RoundedRectangle(cornerRadius: AppleTokens.Radius.r24))
            .overlay(RoundedRectangle(cornerRadius: AppleTokens.Radius.r24).strokeBorder(Weave.line))
            .accessibilityElement(children: .contain).accessibilityIdentifier("phone.work.switchCard")
    }
}

/// Shared Agent Welcome screen with seamless, non-destructive Computer <-> Phone switcher
/// and 2x2 quick-prompt cards.
struct PhoneAgentWelcomeView: View {
    @ObservedObject var app: AppleAppModel
    @ObservedObject var phone: PhoneStandaloneModel
    @ObservedObject private var cloud: CloudLoginModel
    let usingComputer: Bool
    var errorText: String? = nil
    let onPickPrompt: (String) -> Void
    let onAddPhoneModel: () -> Void
    @Environment(\.phoneSwitchTarget) private var switchTarget
    @Environment(\.phoneReduceMotion) private var reduceMotion
    init(
        app: AppleAppModel,
        phone: PhoneStandaloneModel,
        usingComputer: Bool,
        errorText: String? = nil,
        onPickPrompt: @escaping (String) -> Void,
        onAddPhoneModel: @escaping () -> Void
    ) {
        self.app = app
        self.phone = phone
        self.cloud = app.cloudLogin
        self.usingComputer = usingComputer
        self.errorText = errorText
        self.onPickPrompt = onPickPrompt
        self.onAddPhoneModel = onAddPhoneModel
    }
    private var onlineCloudComputer: CloudDirectoryDevice? { cloud.hosts.first(where: \.online) }
    private var computerConnected: Bool { app.session != nil && !app.offline.hostOffline }
    private var computerTabTitle: String {
        if app.session != nil { return cloud.selectedComputerName }
        if let online = onlineCloudComputer { return "连回 " + online.computerName }
        return "连接电脑"
    }
    private struct QuickPrompt: Identifiable {
        let id: String
        let icon: String
        let title: String
        let prompt: String
    }
    private var prompts: [QuickPrompt] {
        if usingComputer {
            return [
                .init(id: "todo", icon: "goal", title: "梳理今日待办", prompt: "帮我梳理今天的待办优先级"),
                .init(id: "notes", icon: "edit", title: "整理笔记要点", prompt: "把下面这段笔记整理成要点清单"),
                .init(id: "project", icon: "folder", title: "检查电脑项目", prompt: "帮我看看当前工作区有哪些最新进展"),
                .init(id: "focus", icon: "clock", title: "30 分钟专注计划", prompt: "给我一个 30 分钟专注工作计划"),
            ]
        }
        return [
            .init(id: "todo", icon: "goal", title: "梳理今日待办", prompt: "帮我梳理今天的待办优先级"),
            .init(id: "polish", icon: "edit", title: "整理与润色文字", prompt: "把下面这段内容整理成清晰要点并润色"),
            .init(id: "brainstorm", icon: "model", title: "快速灵感头脑风暴", prompt: "围绕我接下来的想法，给我 5 个可执行的切入点"),
            .init(id: "focus", icon: "clock", title: "30 分钟专注计划", prompt: "给我一个 30 分钟专注工作计划"),
        ]
    }
    var body: some View {
        ScrollView {
            VStack(spacing: AppleTokens.Space.p16) {
                Spacer(minLength: AppleTokens.Space.p24)
                ZStack {
                    RoundedRectangle(cornerRadius: AppleTokens.Radius.r16, style: .continuous)
                        .fill(Weave.accent)
                        .frame(width: 52, height: 52)
                    WeftIcon("chat", size: 24).foregroundStyle(Weave.onAccent)
                }
                Text("你好，有什么可以帮你？")
                    .font(AppleTokens.Fonts.title2.weight(.semibold))
                    .foregroundStyle(Weave.ink)
                    .multilineTextAlignment(.center)

                // Segmented Computer <-> Phone switcher (non-destructive 0ms toggle)
                HStack(spacing: AppleTokens.Space.p4) {
                    Button {
                        withAnimation(PhoneMotion.tabs(reduce: reduceMotion)) { switchTarget?(true) }
                    } label: {
                        HStack(spacing: AppleTokens.Space.p6) {
                            if cloud.busy {
                                ProgressView().controlSize(.mini)
                            } else if computerConnected {
                                Circle().fill(Weave.status).frame(width: 7, height: 7)
                            } else {
                                WeftIcon("desktop", size: 13).foregroundStyle(usingComputer ? Weave.accent : Weave.muted)
                            }
                            Text(computerTabTitle)
                                .font(AppleTokens.Fonts.caption.weight(usingComputer ? .semibold : .medium))
                                .foregroundStyle(usingComputer ? Weave.ink : Weave.muted)
                                .lineLimit(1)
                        }
                        .padding(.horizontal, AppleTokens.Space.p12)
                        .padding(.vertical, AppleTokens.Space.p8)
                        .background(usingComputer ? Weave.surface : .clear, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("phone.target.computer")

                    Button {
                        withAnimation(PhoneMotion.tabs(reduce: reduceMotion)) { switchTarget?(false) }
                    } label: {
                        HStack(spacing: AppleTokens.Space.p5) {
                            WeftIcon("phone", size: 13).foregroundStyle(!usingComputer ? Weave.accent : Weave.muted)
                            Text("手机直连")
                                .font(AppleTokens.Fonts.caption.weight(!usingComputer ? .semibold : .medium))
                                .foregroundStyle(!usingComputer ? Weave.ink : Weave.muted)
                                .lineLimit(1)
                        }
                        .padding(.horizontal, AppleTokens.Space.p12)
                        .padding(.vertical, AppleTokens.Space.p8)
                        .background(!usingComputer ? Weave.surface : .clear, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("phone.target.phone")
                }
                .padding(AppleTokens.Space.p3)
                .background(Weave.soft, in: Capsule())
                .overlay(Capsule().strokeBorder(Weave.line, lineWidth: 0.6))

                Text(usingComputer
                     ? "可直接操作电脑工作区、文件与审批"
                     : phone.models.isEmpty
                        ? "无需电脑在线，用自己的 API 密钥直接在手机上对话"
                        : "手机直连 " + phone.activeModelDisplayName + " · 随时可切回电脑")
                    .font(AppleTokens.Fonts.caption)
                    .foregroundStyle(Weave.muted)
                    .multilineTextAlignment(.center)

                if let errorText, !errorText.isEmpty {
                    InlineNotice(message: errorText, isError: true)
                }

                if !usingComputer && phone.models.isEmpty {
                    VStack(alignment: .leading, spacing: AppleTokens.Space.p12) {
                        Text("添加手机直连模型").font(AppleTokens.Fonts.headline)
                        Text("支持 DeepSeek、小米 MiMo、OpenAI、Claude、通义千问等标准 API。电脑连接会保留在后台，随时一键切回。")
                            .font(AppleTokens.Fonts.callout).foregroundStyle(Weave.muted)
                        PhoneModelEditor(model: phone)
                    }
                    .padding(AppleTokens.Space.p16)
                    .background(Weave.surface, in: RoundedRectangle(cornerRadius: AppleTokens.Radius.r16, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: AppleTokens.Radius.r16, style: .continuous).strokeBorder(Weave.line, lineWidth: 0.6))
                } else {
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: AppleTokens.Space.p10), GridItem(.flexible(), spacing: AppleTokens.Space.p10)], spacing: AppleTokens.Space.p10) {
                        ForEach(prompts) { item in
                            Button { onPickPrompt(item.prompt) } label: {
                                VStack(alignment: .leading, spacing: AppleTokens.Space.p6) {
                                    WeftIcon(item.icon, size: 18).foregroundStyle(Weave.accent)
                                    Text(item.title)
                                        .font(AppleTokens.Fonts.callout.weight(.semibold))
                                        .foregroundStyle(Weave.ink)
                                        .lineLimit(1)
                                    Text(item.prompt)
                                        .font(AppleTokens.Fonts.caption)
                                        .foregroundStyle(Weave.muted)
                                        .lineLimit(2)
                                        .multilineTextAlignment(.leading)
                                }
                                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                                .padding(AppleTokens.Space.p14)
                                .background(Weave.surface, in: RoundedRectangle(cornerRadius: AppleTokens.Radius.r16, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: AppleTokens.Radius.r16, style: .continuous).strokeBorder(Weave.line, lineWidth: 0.6))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.top, AppleTokens.Space.p8)
                }
            }
            .padding(.horizontal, AppleTokens.Space.p20)
            .padding(.bottom, AppleTokens.Space.p24)
        }
    }
}

/// Unified bottom sheet for choosing execution target (Computer vs Phone-Direct) and model.
struct PhoneUnifiedModelSheet: View {
    @ObservedObject var app: AppleAppModel
    @ObservedObject var phone: PhoneStandaloneModel
    @ObservedObject private var cloud: CloudLoginModel
    let onClose: () -> Void
    @Environment(\.phoneSwitchTarget) private var switchTarget
    @State private var section: Int
    @State private var testFeedback: (Bool, String)?
    @State private var managePhoneModels = false
    @State private var manageHostModels = false
    init(app: AppleAppModel, phone: PhoneStandaloneModel, onClose: @escaping () -> Void) {
        self.app = app
        self.phone = phone
        self.cloud = app.cloudLogin
        self.onClose = onClose
        let usingComputer = app.session != nil && !phone.showsLocalConversation(connected: app.session != nil, openedSessionID: app.openedSessionID)
        _section = State(initialValue: usingComputer ? 0 : 1)
    }
    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: AppleTokens.Space.p14) {
                    // Top 2-segment switcher inside the sheet
                    HStack(spacing: AppleTokens.Space.p4) {
                        segmentButton(title: app.session != nil ? cloud.selectedComputerName : "电脑端", icon: "desktop", onlineDot: app.session != nil && !app.offline.hostOffline, index: 0)
                        segmentButton(title: "手机直连", icon: "phone", onlineDot: false, index: 1)
                    }
                    .padding(AppleTokens.Space.p4)
                    .background(Weave.soft, in: RoundedRectangle(cornerRadius: AppleTokens.Radius.r14, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: AppleTokens.Radius.r14, style: .continuous).strokeBorder(Weave.line, lineWidth: 0.5))

                    if section == 0 {
                        computerSection
                    } else {
                        phoneSection
                    }
                }
                .padding(AppleTokens.Space.p16)
            }
            .background(Weave.canvas)
            .navigationDestination(isPresented: $managePhoneModels) { PhoneModelsView(model: phone) }
            .sheet(isPresented: $manageHostModels) { SettingsView(model: app, route: .init(categoryID: "models"), onClose: { manageHostModels = false }) }
        }
        .phoneSheet("选择运行端与模型", close: onClose)
    }
    private func segmentButton(title: String, icon: String, onlineDot: Bool, index: Int) -> some View {
        let selected = section == index
        return Button { section = index; testFeedback = nil } label: {
            HStack(spacing: AppleTokens.Space.p6) {
                if onlineDot {
                    Circle().fill(Weave.status).frame(width: 7, height: 7)
                } else {
                    WeftIcon(icon, size: 14).foregroundStyle(selected ? Weave.accent : Weave.muted)
                }
                Text(title).font(AppleTokens.Fonts.callout.weight(selected ? .semibold : .medium)).lineLimit(1)
            }
            .foregroundStyle(selected ? Weave.ink : Weave.muted)
            .frame(maxWidth: .infinity)
            .padding(.vertical, AppleTokens.Space.p10)
            .background(selected ? Weave.surface : .clear, in: RoundedRectangle(cornerRadius: AppleTokens.Radius.r10, style: .continuous))
        }
        .buttonStyle(.plain)
    }
    @ViewBuilder private var computerSection: some View {
        if app.session != nil {
            if app.offline.hostOffline {
                VStack(alignment: .leading, spacing: AppleTokens.Space.p10) {
                    Text("电脑 " + cloud.selectedComputerName + " 暂时离线").font(AppleTokens.Fonts.headline)
                    Text("可以点击下面重试连接，或切换到「手机直连」继续聊天。")
                        .font(AppleTokens.Fonts.callout).foregroundStyle(Weave.muted)
                    Button(cloud.busy ? "正在重连…" : "重新连接 " + cloud.selectedComputerName) {
                        Task {
                            await cloud.retryConnection()
                            await app.pollOffline()
                        }
                        onClose()
                    }
                    .buttonStyle(PrimaryActionStyle())
                    .disabled(cloud.busy)
                }
                .padding(AppleTokens.Space.p14)
                .background(Weave.soft, in: RoundedRectangle(cornerRadius: AppleTokens.Radius.r14, style: .continuous))
            }
            if !app.modelServices.isEmpty {
                ForEach(app.modelServices) { service in
                    let enabledModels = service.models.filter(\.enabled)
                    if !enabledModels.isEmpty {
                        if app.modelServices.count > 1 {
                            Text(service.name).font(AppleTokens.Fonts.caption.weight(.semibold)).foregroundStyle(Weave.muted).padding(.top, AppleTokens.Space.p4)
                        }
                        ForEach(enabledModels) { item in
                            let selected = !phone.preferLocalChat && (item.matches(app.mainChat.modelID) || item.modelId == app.mainChat.modelID)
                            modelOptionRow(title: item.name, subtitle: service.name + " · " + item.modelId, icon: "desktop", selected: selected) {
                                switchTarget?(true)
                                Task { await app.chooseServiceModel(service, item, conversation: nil) }
                                onClose()
                            }
                        }
                    }
                }
            } else if !app.mainChat.models.isEmpty {
                ForEach(app.mainChat.models.filter(\.configured)) { item in
                    let selected = !phone.preferLocalChat && item.id == app.mainChat.modelID
                    modelOptionRow(title: item.name, subtitle: cloud.selectedComputerName, icon: "desktop", selected: selected) {
                        switchTarget?(true)
                        app.mainChat.modelID = item.id
                        onClose()
                    }
                }
            } else {
                Text("电脑端暂无可用模型，可在设置中配置。").font(AppleTokens.Fonts.callout).foregroundStyle(Weave.muted)
            }
            Button("管理电脑模型服务") { manageHostModels = true }.buttonStyle(OutlineActionStyle())
        } else {
            let online = cloud.hosts.first(where: \.online)
            VStack(alignment: .leading, spacing: AppleTokens.Space.p10) {
                Text(online != nil ? "电脑 " + online!.computerName + " 在线" : "连接你的 WeftMate 电脑")
                    .font(AppleTokens.Fonts.headline)
                Text("连接电脑后可调用电脑端模型、查看项目文件与处理审批；你添加的手机模型会一直保留，随时可切回。")
                    .font(AppleTokens.Fonts.callout).foregroundStyle(Weave.muted)
                Button(online != nil ? "一键连回 " + online!.computerName : "登录并连接电脑") {
                    switchTarget?(true)
                    onClose()
                }
                .buttonStyle(PrimaryActionStyle())
            }
            .padding(AppleTokens.Space.p16)
            .background(Weave.soft, in: RoundedRectangle(cornerRadius: AppleTokens.Radius.r14, style: .continuous))
        }
    }
    @ViewBuilder private var phoneSection: some View {
        if phone.services.isEmpty && phone.models.isEmpty {
            VStack(alignment: .leading, spacing: AppleTokens.Space.p10) {
                Text("还没有配置手机直连模型").font(AppleTokens.Fonts.headline)
                Text("支持 DeepSeek、小米 MiMo、OpenAI、Claude、通义千问等标准 API，密钥使用系统钥匙串加密保存。切换手机直连不会断开电脑。")
                    .font(AppleTokens.Fonts.callout).foregroundStyle(Weave.muted)
                Button("添加手机模型服务") { managePhoneModels = true }.buttonStyle(PrimaryActionStyle())
            }
            .padding(AppleTokens.Space.p16)
            .background(Weave.soft, in: RoundedRectangle(cornerRadius: AppleTokens.Radius.r14, style: .continuous))
        } else {
            ForEach(phone.services) { service in
                ForEach(service.models.filter(\.enabled)) { item in
                    let selected = (phone.preferLocalChat || app.session == nil) && (item.matches(phone.modelID) || item.modelId == phone.modelID)
                    modelOptionRow(title: item.name, subtitle: service.name + " · " + item.modelId, icon: "model", selected: selected) {
                        phone.selectServiceModel(service, item)
                        switchTarget?(false)
                        onClose()
                    }
                }
            }
            if let current = phone.currentModel {
                Button {
                    Task {
                        let ok = await phone.test(current)
                        testFeedback = (ok, phone.notice ?? (ok ? "连通性测试成功" : "连接失败，请检查密钥与网络"))
                    }
                } label: {
                    Text(phone.testing ? "正在测试连通性…" : "测试当前手机模型连通性").frame(maxWidth: .infinity)
                }
                .buttonStyle(OutlineActionStyle())
                .disabled(phone.testing)
            }
            if let (ok, message) = testFeedback {
                InlineNotice(message: message, isError: !ok)
            }
            Button("+ 添加或管理手机模型服务") { managePhoneModels = true }.buttonStyle(OutlineActionStyle())
        }
    }
    private func modelOptionRow(title: String, subtitle: String, icon: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: AppleTokens.Space.p12) {
                WeftIcon(icon, size: 18).foregroundStyle(selected ? Weave.accent : Weave.muted)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(AppleTokens.Fonts.body.weight(.medium)).foregroundStyle(Weave.ink).lineLimit(1)
                    Text(subtitle).font(AppleTokens.Fonts.caption).foregroundStyle(Weave.muted).lineLimit(1)
                }
                Spacer(minLength: 8)
                if selected { WeftIcon("allow", size: 16).foregroundStyle(Weave.accent) }
            }
            .padding(.horizontal, AppleTokens.Space.p14)
            .padding(.vertical, AppleTokens.Space.p12)
            .background(selected ? Weave.accentSoft : Weave.surface, in: RoundedRectangle(cornerRadius: AppleTokens.Radius.r12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: AppleTokens.Radius.r12, style: .continuous).strokeBorder(selected ? Weave.accent.opacity(0.4) : Weave.line, lineWidth: 0.8))
        }
        .buttonStyle(.plain)
    }
}
