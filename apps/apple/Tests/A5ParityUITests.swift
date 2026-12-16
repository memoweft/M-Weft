// 保护：原生窗口的排队、审批和记忆删除操作必须与宿主回执一致。
import XCTest

final class A5ParityUITests: XCTestCase {
    override func setUp() { super.setUp(); continueAfterFailure = false }
    private var driver: String { ProcessInfo.processInfo.environment["WEFTMATE_A5_DRIVER"]! }
    @MainActor private func get(_ path: String) async throws -> [String: Any] {
        let (data,response) = try await URLSession.shared.data(from: URL(string:driver + path)!)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode,200)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw NSError(domain:"A5Driver",code:1) }
        return try JSONSerialization.jsonObject(with:data) as! [String: Any]
    }
    @MainActor private func expect(_ element: XCUIElement, _ timeout: TimeInterval = 30) throws {
        XCTAssertTrue(element.waitForExistence(timeout:timeout),"Missing control: " + element.identifier)
        if !element.exists { throw NSError(domain:"A5UI",code:1) }
    }
    @MainActor private func tap(_ app: XCUIApplication, _ name: String) throws { let element=app.buttons[name];try expect(element);element.tap() }
    @MainActor private func fill(_ app: XCUIApplication, _ name: String, _ text: String, secure: Bool = false) throws {
        let element=secure ? app.secureTextFields[name] : app.textFields[name];try expect(element);element.tap();element.typeText(text)
    }
    @MainActor private func keep(_ app: XCUIApplication, _ scene: String, _ theme: String) {
        let attachment=XCTAttachment(screenshot:app.screenshot());attachment.name="review-iphone-" + scene + "-" + theme;attachment.lifetime = .keepAlways;add(attachment)
    }
    @MainActor private func reveal(_ app: XCUIApplication, _ element: XCUIElement) {
        for up in [true, false] {
            for _ in 0..<8 {
                if element.exists && element.isHittable { return }
                if up { app.swipeUp() } else { app.swipeDown() }
            }
        }
    }
    @MainActor private func openSideList(_ app: XCUIApplication) throws {
        let side = app.descendants(matching: .any).matching(identifier: "mainChat.sideList").firstMatch
        try expect(side); side.tap()
        try expect(app.descendants(matching: .any).matching(identifier: "conversationList").firstMatch)
    }
    @MainActor private func row(_ app: XCUIApplication, _ id: String) throws { let element=app.descendants(matching:.any).matching(identifier:"conversationRow." + id).firstMatch;try expect(element);element.tap() }
    @MainActor private func back(_ app: XCUIApplication) throws { let button=app.navigationBars.buttons.firstMatch;try expect(button);button.tap() }
    @MainActor private func send(_ app: XCUIApplication, _ text: String) throws {
        try fill(app,"conversationDraft",text)
        let button=app.buttons["sendButton"];let ready=NSPredicate(format:"enabled == true")
        let enabled=XCTNSPredicateExpectation(predicate:ready,object:button)
        let readyResult=XCTWaiter.wait(for:[enabled],timeout:20);XCTAssertEqual(readyResult,.completed)
        guard readyResult == .completed else { throw NSError(domain:"A5SendReadiness",code:1) };button.tap()
        let empty=NSPredicate(format:"value == %@", "向 M-Weft 说说你的目标")
        // A cleared TextField reports its placeholder as value.
        let cleared=XCTNSPredicateExpectation(predicate:empty,object:app.textFields["conversationDraft"])
        XCTAssertEqual(XCTWaiter.wait(for:[cleared],timeout:20),.completed)
    }
    @MainActor func testLightParityFlowAndGallery() async throws { try await run(theme:"light",behavior:true) }
    @MainActor func testNightlyLightGallery() async throws { try await nightlyGallery("light") }
    @MainActor func testNightlyDarkGallery() async throws { try await nightlyGallery("dark") }
    @MainActor private func nightlyGallery(_ theme: String) async throws {
        let ready = try await get("/ready"), ids = try await get("/a5/ids")
        let app = XCUIApplication(), namespace = "nightly-" + UUID().uuidString
        defer { app.terminate() }
        for scene in ["login", "sessions", "conversation", "approval", "question", "outputs-sources", "memory", "appearance", "general", "usage", "onboarding", "session-menu", "composer-context", "composer-menu"] {
            app.terminate()
            app.launchArguments = ["--ui-testing", "--ui-testing-namespace", namespace, "--a5-theme", theme, "--server-url", ready["host"] as! String, "--s1c-cloud-url", ready["cloud"] as! String]
            app.launchArguments += scene == "login" ? ["--lg2-cloud"] : ["--a5-local-server", "--a10-ephemeral-credentials"]
            app.launch()
            if scene == "login" { try expect(app.staticTexts["登录 M-Weft"]) }
            else {
                try openSideList(app)
                if ["conversation", "approval", "question", "outputs-sources", "session-menu", "composer-context", "composer-menu"].contains(scene) {
                    try row(app, (ids["chatIDs"] as! [String:String])["review"]!)
                    try expect(app.buttons["openConversationResources"])
                    if scene == "approval" { PhoneChatTestSupport.openPending(app); let control = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "approveOnce.")).firstMatch; reveal(app, control); try expect(control) }
                    if scene == "question" { let control = app.staticTexts["报告要采用哪种格式？"]; reveal(app, control); try expect(control) }
                    if scene == "outputs-sources" { try tap(app, "openConversationResources"); try expect(app.staticTexts[PhoneChatTestSupport.outputTitle]) }
                    if scene == "session-menu" { try tap(app, "对话菜单"); try expect(app.buttons["归档"]) }
                    if scene == "composer-context" { try tap(app, "contextUsage"); try expect(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "背景信息窗口")).firstMatch) }
                    if scene == "composer-menu" { try tap(app, "addAttachmentButton"); try expect(app.buttons["composer.file"]) }
                } else if scene != "sessions" {
                    try tap(app, "phoneAccountMenu")
                    if scene == "memory" { try tap(app, "phoneMenu.memory"); try expect(app.staticTexts["我的记忆"]) }
                    else {
                        try tap(app, "phoneMenu.settings")
                        let category = scene == "onboarding" ? "devices" : scene
                        let control = app.buttons["settingsCategory." + category]; reveal(app, control); try expect(control); control.tap()
                        try expect(app.descendants(matching: .any)["settingsPage." + category].firstMatch)
                    }
                }
            }
            try await Task.sleep(for: .milliseconds(400))
            let timestamp = ISO8601DateFormatter().string(from: Date())
            keep(app, scene, theme)
            let meta = XCTAttachment(string: timestamp); meta.name = "nightly-time-iphone-" + scene + "-" + theme; meta.lifetime = .keepAlways; add(meta)
        }
    }
    @MainActor func testDarkGallery() async throws { try await run(theme:"dark",behavior:false) }
    @MainActor func testFocusedDeletionOption() async throws {
        _ = try await get("/a5/setup");_ = try await get("/bootstrap")
        let ready=try await get("/ready"),ids=try await get("/a5/ids")
        let app=XCUIApplication();app.launchArguments=["--ui-testing","--ui-testing-namespace","a5-delete-" + UUID().uuidString.prefix(8),"--a5-local-server","--a5-theme","light","--server-url",ready["host"] as! String]
        app.launch();try openSideList(app)
        try row(app,(ids["chatIDs"] as! [String:String])["forget"]!);try tap(app,"对话菜单");try tap(app,"删除")
        let toggle=app.buttons["forgetConversationMemories"];try expect(toggle);XCTAssertEqual(toggle.value as? String,"未勾选")
        toggle.tap()
        let checked=XCTNSPredicateExpectation(predicate:NSPredicate(format:"value == %@","已勾选"),object:toggle)
        let checkedResult=await XCTWaiter.fulfillment(of:[checked],timeout:10);XCTAssertEqual(checkedResult,.completed)
        try tap(app,"confirmDeleteConversation")
        let dismissed=XCTNSPredicateExpectation(predicate:NSPredicate(format:"exists == false"),object:app.buttons["confirmDeleteConversation"])
        let dismissedResult=await XCTWaiter.fulfillment(of:[dismissed],timeout:20);XCTAssertEqual(dismissedResult,.completed)
        let report=try await get("/a5/report")
        XCTAssertEqual((report["memoryDeletes"] as! [[String:Any]]).count,1)
        XCTAssertEqual((report["workspaceExists"] as! [String:Bool])["forget"],false)
        app.terminate()
    }
    @MainActor func testFramedLightGallery() async throws { try await framedGallery("light") }
    @MainActor func testFramedDarkGallery() async throws { try await framedGallery("dark") }
    @MainActor private func framedGallery(_ theme: String) async throws {
        _ = try await get("/a5/setup");_ = try await get("/bootstrap")
        let ready=try await get("/ready"),ids=try await get("/a5/ids")
        let app=XCUIApplication(),namespace="a5-frame-" + UUID().uuidString.prefix(8)
        for scene in ["conversation","approval","question"] {
            app.launchArguments=["--ui-testing","--ui-testing-namespace",namespace,"--a5-local-server","--a5-theme",theme,"--a5-review-scene",scene,"--server-url",ready["host"] as! String]
            app.launch();try openSideList(app);try row(app,(ids["chatIDs"] as! [String:String])["review"]!)
            if scene == "approval" { PhoneChatTestSupport.openPending(app); try expect(app.buttons.matching(NSPredicate(format:"identifier BEGINSWITH %@","approveOnce.")).firstMatch) }
            else if scene == "question" { try expect(app.staticTexts["报告要采用哪种格式？"]) }
            else { try expect(app.buttons["openConversationResources"]) }
            try await Task.sleep(for:.seconds(1))
            keep(app,scene,theme);app.terminate()
        }
    }
    @MainActor private func run(theme: String, behavior: Bool) async throws {
        let ready=try await get("/ready"),credentials=try await get("/credentials")
        let app=XCUIApplication();app.launchArguments=["--ui-testing","--ui-testing-namespace","a5-" + UUID().uuidString.prefix(8),"--lg2-cloud","--a5-theme",theme,
            "--server-url",ready["host"] as! String,"--s1c-cloud-url",ready["cloud"] as! String,"--s1c-qr-url",driver + "/pairing.png"]
        app.launch();try expect(app.staticTexts["登录 M-Weft"]);keep(app,"login",theme)
        try fill(app,"accountEmail",credentials["email"] as! String);try tap(app,"accountRegistration");try tap(app,"accountSubmit")
        try fill(app,"accountCode",try await get("/code")["code"] as! String);try tap(app,"accountSubmit")
        try fill(app,"accountPassword",credentials["password"] as! String,secure:true);try fill(app,"accountRepeatedPassword",credentials["password"] as! String,secure:true);try tap(app,"accountSubmit")
        try expect(app.textFields["accountDeviceName"]);try tap(app,"accountSubmit");try expect(app.textFields["accountCode"])
        try fill(app,"accountCode",try await get("/code")["code"] as! String);try tap(app,"accountSubmit")
        try expect(app.staticTexts["已登录 M-Weft"]);_ = try await get("/bootstrap")
        try tap(app,"设置 → 设备");try tap(app,"刷新设备")
        try tap(app,"connectHost." + (ready["hostId"] as! String));try expect(app.descendants(matching:.any)["cloudPairingReady"].firstMatch)
        try tap(app,"cloudRequestApproval");try expect(app.staticTexts["cloudWaiting"]);_ = try await get("/approve")
        let ids=try await get("/a5/ids");try openSideList(app);keep(app,"sessions",theme)
        if behavior {
            try row(app,(ids["chatIDs"] as! [String:String])["queue"]!)
            try send(app,"A5_HOLD original task")
            try send(app,"A5_STEER supplemental instruction")
            try expect(app.staticTexts["已补充到当前任务"])
            app.segmentedControls["sendIntent"].buttons["新任务"].tap()
            for text in ["A5_QUEUE_1", "A5_QUEUE_2", "A5_CANCEL", "A5_EDIT"] { try send(app,text) }
            let queued=app.buttons["4 个排队中"];try expect(queued);queued.tap()
            let cancelCard=app.descendants(matching:.any).matching(NSPredicate(format:"identifier BEGINSWITH %@ AND label CONTAINS %@","queuedTask.","A5_CANCEL")).firstMatch
            // Locate the named task card, then its named cancel action; no position assumptions.
            let cancelText=app.staticTexts["A5_CANCEL"];try expect(cancelText)
            let report=try await get("/a5/report"),ops=report["operations"] as! [[String:Any]]
            let cancelReceipt=ops.last { $0["text"] as? String == "A5_CANCEL" }!["receiptId"] as! String
            _ = cancelReceipt;_ = cancelCard
            try tap(app,"取消排队任务 A5_CANCEL")
            try tap(app,"编辑排队任务 A5_EDIT")
            let editable=app.textFields["conversationDraft"]
            let restored=XCTNSPredicateExpectation(predicate:NSPredicate(format:"value == %@","A5_EDIT"),object:editable)
            let restoredResult=await XCTWaiter.fulfillment(of:[restored],timeout:20);XCTAssertEqual(restoredResult,.completed)
            editable.tap();editable.typeText("-changed")
            XCTAssertEqual(editable.value as? String,"A5_EDIT-changed")
            try tap(app,"sendButton")
            try tap(app,"stopActiveTask")
            // The real host projection is polled until both queued goals have been consumed in order.
            var finalReport:[String:Any]=[:]
            for _ in 0..<100 {
                finalReport=try await get("/a5/report")
                let starts=(finalReport["operations"] as! [[String:Any]]).filter { $0["kind"] as? String == "started" }.compactMap { $0["text"] as? String }
                if starts.contains("A5_EDIT-changed") { break };try await Task.sleep(for:.milliseconds(200))
            }
            let starts=(finalReport["operations"] as! [[String:Any]]).filter { $0["kind"] as? String == "started" }.compactMap { $0["text"] as? String }
            XCTAssertEqual(starts.filter { $0.hasPrefix("A5_QUEUE_") },["A5_QUEUE_1","A5_QUEUE_2"])
            XCTAssertFalse(starts.contains("A5_CANCEL"));XCTAssertFalse(starts.contains("A5_EDIT"));XCTAssertTrue(starts.contains("A5_EDIT-changed"));XCTAssertFalse(starts.contains("A5_STEER supplemental instruction"))
            try back(app)
        }
        try row(app,(ids["chatIDs"] as! [String:String])["review"]!)
        try expect(app.buttons["openConversationResources"]);keep(app,"conversation",theme)
        PhoneChatTestSupport.openPending(app)
        let allow=app.buttons.matching(NSPredicate(format:"identifier BEGINSWITH %@","approveOnce.")).firstMatch
        reveal(app,allow)
        try expect(allow);keep(app,"approval",theme)
        if behavior {
            XCTAssertTrue(app.staticTexts["删除合成草稿文件"].exists);allow.tap(); let deny=try await get("/a5/deny");try tap(app,"refreshHistoryButton")
            PhoneChatTestSupport.openPending(app)
            let reject=app.buttons["rejectApproval." + (deny["approvalId"] as! String)]
            reveal(app,reject)
            try expect(reject);reject.tap(); }
        let question=app.staticTexts["报告要采用哪种格式？"]
        reveal(app,question)
        try expect(question);keep(app,"question",theme)
        try tap(app,"openConversationResources");try expect(app.staticTexts[PhoneChatTestSupport.outputTitle]);keep(app,"outputs-sources",theme);PhoneChatTestSupport.returnFromResources(app)
        try tap(app,"phoneAccountMenu");try tap(app,"phoneMenu.memory");try expect(app.staticTexts["我的记忆"]);keep(app,"memory",theme);try tap(app,"closeAuxiliarySheetButton")
        try tap(app,"phoneAccountMenu");try tap(app,"phoneMenu.settings");try tap(app,"settingsCategory.appearance");try expect(app.segmentedControls["appearancePicker"]);keep(app,"appearance",theme)
        try tap(app,"设置");try tap(app,"settingsCategory.usage");try expect(app.descendants(matching:.any)["usageTotalCost"].firstMatch);keep(app,"usage",theme)
        if behavior {
            let report=try await get("/a5/report"),usage=report["usage"] as! [String:Any],total=usage["total"] as! [String:Any]
            let totalCost=app.descendants(matching:.any)["usageTotalCost"].firstMatch
            XCTAssertTrue((totalCost.label + " " + String(describing: totalCost.value ?? "")).contains(String(format:"¥%.6f",total["cost"] as! Double)))
            _ = try await get("/a5/usage-warning");app.swipeUp();try tap(app,"刷新用量");try expect(app.staticTexts.containing(NSPredicate(format:"label CONTAINS %@","80%")).firstMatch)
            _ = try await get("/a5/usage-blocked");try tap(app,"刷新用量");try expect(app.staticTexts.containing(NSPredicate(format:"label CONTAINS %@","云端模型请求已暂停")).firstMatch)
            let refused=try await get("/a5/refused");XCTAssertEqual(refused["status"] as? Int,402)
            try fill(app,"usageTemporaryLimit","1");try tap(app,"临时提高本月上限")
            try tap(app,"closeAuxiliarySheetButton");try back(app)
            try row(app,(ids["chatIDs"] as! [String:String])["deletion"]!);try tap(app,"对话菜单");try tap(app,"归档");try back(app)
            try tap(app,"phoneAccountMenu");try tap(app,"phoneMenu.settings");try tap(app,"settingsCategory.archived")
            try tap(app,"restoreArchived." + ((ids["chatIDs"] as! [String:String])["deletion"]!));try tap(app,"完成")
            try row(app,(ids["chatIDs"] as! [String:String])["deletion"]!);try tap(app,"对话菜单");try tap(app,"删除")
            try expect(app.buttons["forgetConversationMemories"])
            XCTAssertEqual(app.buttons["forgetConversationMemories"].value as? String,"未勾选");try tap(app,"confirmDeleteConversation")
            try back(app);try row(app,(ids["chatIDs"] as! [String:String])["forget"]!);try tap(app,"对话菜单");try tap(app,"删除")
            try expect(app.buttons["forgetConversationMemories"]);app.buttons["forgetConversationMemories"].tap()
            let checked=XCTNSPredicateExpectation(predicate:NSPredicate(format:"value == %@","已勾选"),object:app.buttons["forgetConversationMemories"])
            let checkedResult=await XCTWaiter.fulfillment(of:[checked],timeout:10);XCTAssertEqual(checkedResult,.completed)
            guard checkedResult == .completed else { throw NSError(domain:"A5ForgetSelection",code:1) }
            try expect(app.staticTexts["forgetPreviewSummary"]);try tap(app,"confirmDeleteConversation")
            let finalReport=try await get("/a5/report");XCTAssertEqual((finalReport["memoryDeletes"] as! [[String:Any]]).count,1)
            let exists=finalReport["workspaceExists"] as! [String:Bool];XCTAssertEqual(exists["deletion"],false);XCTAssertEqual(exists["forget"],false)
        }
        if !behavior { try tap(app,"closeAuxiliarySheetButton") }
        if behavior { try back(app);try row(app,(ids["chatIDs"] as! [String:String])["review"]!) }
        try tap(app,"对话菜单");try expect(app.buttons["归档"]);keep(app,"session-menu",theme)
        app.terminate()
    }
}
