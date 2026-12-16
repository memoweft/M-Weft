import XCTest

final class A6SettingsUITests: XCTestCase {
    override func setUp() { super.setUp(); continueAfterFailure = false }
    private var driver: String { ProcessInfo.processInfo.environment["WEFTMATE_A5_DRIVER"]! }
    @MainActor private func get(_ path: String) async throws -> [String: Any] {
        let (data, response) = try await URLSession.shared.data(from: URL(string: driver + path)!)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw NSError(domain: "A6Driver", code: 1) }
        return try JSONSerialization.jsonObject(with: data) as! [String: Any]
    }
    @MainActor private func expect(_ element: XCUIElement) throws {
        XCTAssertTrue(element.exists || element.waitForExistence(timeout: 30), "Missing required native control")
        if !element.exists { throw NSError(domain: "A6UI", code: 1) }
    }
    @MainActor private func tap(_ app: XCUIApplication, _ name: String) throws {
        let element = app.buttons[name]; try expect(element)
        if !element.isEnabled || !element.isHittable {
            let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true AND hittable == true"), object: element)
            XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 30), .completed)
        }
        // Native iOS menus can expose an invalid AX activation point even
        // while hittable. Use the centre of the identified control's frame.
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }
    @MainActor private func fill(_ app: XCUIApplication, _ name: String, _ value: String, secure: Bool = false) throws {
        let field = secure ? app.secureTextFields[name] : app.textFields[name]
        try expect(field); field.tap(); field.typeText(value)
    }
    @MainActor private func reveal(_ app: XCUIApplication, _ element: XCUIElement) {
        for up in [true, false] {
            for _ in 0..<6 {
                if element.exists && element.isHittable { return }
                if up { app.swipeUp() } else { app.swipeDown() }
            }
        }
    }
    @MainActor private func keep(_ app: XCUIApplication, _ scene: String, _ theme: String) {
        let image = XCTAttachment(screenshot: app.screenshot()); image.name = "review-iphone-" + scene + "-" + theme
        image.lifetime = .keepAlways; add(image)
    }
    @MainActor private func launch(_ theme: String) async throws -> (XCUIApplication, [String: Any]) {
        let ready = try await get("/ready"), credentials = try await get("/credentials")
        let app = XCUIApplication()
        let namespace = "a6-" + UUID().uuidString.prefix(8)
        app.launchArguments = ["--ui-testing", "--ui-testing-namespace", namespace, "--server-url", ready["host"] as! String,
                               "--s1c-cloud-url", ready["cloud"] as! String, "--s1c-qr-url", driver + "/pairing.png", "--lg2-cloud", "--a5-theme", theme]
        app.launch()
        try fill(app, "accountEmail", credentials["email"] as! String)
        try tap(app, "accountRegistration"); try tap(app, "accountSubmit")
        try expect(app.textFields["accountCode"])
        try fill(app, "accountCode", try await get("/code")["code"] as! String); try tap(app, "accountSubmit")
        try fill(app, "accountPassword", credentials["password"] as! String, secure: true)
        try fill(app, "accountRepeatedPassword", credentials["password"] as! String, secure: true); try tap(app, "accountSubmit")
        try expect(app.textFields["accountDeviceName"]); try tap(app, "accountSubmit")
        try expect(app.textFields["accountCode"])
        try fill(app, "accountCode", try await get("/code")["code"] as! String); try tap(app, "accountSubmit")
        try expect(app.staticTexts["已登录 M-Weft"]); _ = try await get("/bootstrap"); _ = try await get("/a7/seed-archived")
        try tap(app, "设置 → 设备"); try tap(app, "刷新设备")
        try tap(app, "connectHost." + (ready["hostId"] as! String))
        try expect(app.descendants(matching: .any)["cloudPairingReady"].firstMatch)
        try tap(app, "cloudRequestApproval"); try expect(app.staticTexts["cloudWaiting"]); _ = try await get("/approve")
        let sideList = app.descendants(matching: .any).matching(identifier: "mainChat.sideList").firstMatch
        try expect(sideList); sideList.tap()
        try expect(app.descendants(matching: .any)["conversationList"].firstMatch)
        return (app, try await get("/a5/ids"))
    }
    @MainActor private func openSettings(_ app: XCUIApplication) throws {
        try tap(app, "phoneAccountMenu"); try tap(app, "phoneMenu.settings")
        try expect(app.navigationBars["设置"])
    }
    @MainActor @discardableResult private func category(_ app: XCUIApplication, _ id: String) throws -> CGRect {
        let row = app.buttons["settingsCategory." + id]
        let search = app.searchFields["搜索设置"]
        // iOS 26's floating bottom search field can cover a hittable list row.
        // Drag inside the list, then tap only a row whose centre is in its visible area.
        let top = app.navigationBars["设置"].frame.maxY
        for _ in 0..<12 {
            let bottom = search.exists ? min(search.frame.minY, app.frame.maxY) : app.frame.maxY
            if row.exists && row.isEnabled && row.isHittable && row.frame.midY > top && row.frame.maxY < bottom {
                let frame = row.frame
                row.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
                try expect(app.descendants(matching: .any)["settingsPage." + id].firstMatch)
                return frame
            }
            let down = row.exists && row.frame.midY < top
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: down ? 0.35 : 0.65))
            let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: down ? 0.65 : 0.35))
            start.press(forDuration: 0.05, thenDragTo: end)
        }
        XCTFail("Settings row has no unobscured tap area: " + id)
        throw NSError(domain: "A6UI.RowVisibility", code: 1)
    }
    @MainActor private func back(_ app: XCUIApplication) throws {
        let button = app.navigationBars.buttons["设置"].firstMatch; try expect(button); button.tap()
    }
    @MainActor func testLightSettingsReachabilitySearchDeepLinkAndDeviceOperation() async throws { try await allSettings("light") }
    @MainActor func testDarkSettingsReachabilitySearchDeepLinkAndDeviceOperation() async throws { try await allSettings("dark") }
    @MainActor private func allSettings(_ theme: String) async throws {
        let (app, ids) = try await launch(theme)
        defer { app.terminate() }
        try openSettings(app)
        XCTAssertFalse(app.buttons["settingsCategory.system"].exists)
        XCTAssertFalse(app.buttons["settingsCategory.backups"].exists)
        for id in ["general", "appearance", "account", "devices", "usage", "archived", "models", "approvals", "memory", "schedules", "about"] {
            if id == "archived" {
                let row = app.buttons["settingsCategory.archived"]
                XCTAssertTrue(row.label.contains("1 条"), "Archive summary must show its count: " + row.label)
                XCTAssertFalse(row.label.contains("0.1.0"))
                keep(app, "settings-home", theme)
            }
            let listFrame = try category(app, id)
            try expect(app.descendants(matching: .any)["settingsPage." + id].firstMatch)
            if id == "appearance" { try expect(app.segmentedControls["appearancePicker"]); keep(app, "appearance", theme) }
            if id == "usage" { try expect(app.staticTexts["usageTotalCost"]); keep(app, "usage", theme) }
            if id == "account" { try expect(app.staticTexts["signedInEmail"]); reveal(app, app.buttons["accountLogout"]); try expect(app.buttons["accountLogout"]) }
            if id == "devices" {
                let rename = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "renameDevice.")).firstMatch
                reveal(app, rename); try expect(rename); rename.tap()
                let name = app.alerts.textFields.firstMatch; try expect(name); name.tap()
                name.typeText(" 合成改名")
                app.alerts.buttons["保存"].tap()
                try expect(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "合成改名")).firstMatch)
            }
            keep(app, "settings-" + id, theme)
            if id == "schedules" {
                try tap(app, "提醒操作"); keep(app, "settings-schedules-menu", theme)
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.25)).tap()
            }
            try back(app)
            if id == "about" { XCTAssertEqual(app.buttons["settingsCategory.about"].frame.minY, listFrame.minY, accuracy: 2, "Returning must retain the list position") }
            // category() scrolls to the next row. A global pull-down at the top
            // dismisses the native settings sheet instead of scrolling its list.
        }
        try await searchAndDeepLink(app, ids: ids, theme: theme)
    }
    @MainActor private func searchAndDeepLink(_ app: XCUIApplication, ids: [String: Any], theme: String = "light") async throws {
        let search = app.searchFields["搜索设置"]
        // Pull the native list down to reveal its searchable field.
        for _ in 0..<3 { if search.isHittable { break }; app.swipeDown() }
        try expect(search); search.tap(); search.typeText("月度 上限")
        XCTAssertTrue(app.buttons["settingsCategory.usage"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["settingsCategory.account"].exists)
        app.buttons["settingsCategory.usage"].tap(); try expect(app.staticTexts["usageTotalCost"])
        try back(app)
        XCTAssertEqual(search.value as? String, "月度 上限")
        try tap(app, "关闭") // Native iOS search dismissal; restores the settings toolbar.
        try tap(app, "closeAuxiliarySheetButton")
        let row = app.descendants(matching: .any)["conversationRow." + ((ids["chatIDs"] as! [String:String])["review"]!)].firstMatch
        try expect(row); row.tap()
        try tap(app, "对话菜单")
        keep(app, "conversation-menu", theme)
        let menuTree = XCTAttachment(string: app.debugDescription)
        menuTree.name = "a6-menu-accessibility"; menuTree.lifetime = .keepAlways; add(menuTree)
        try tap(app, "conversationUsage")
        keep(app, "conversation-usage-opened", theme)
        let focus = app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "本对话：")).firstMatch
        try expect(focus)
        XCTAssertTrue(focus.label.contains("整理项目资料"))
        try expect(app.staticTexts["usageTotalCost"])
        let report = try await get("/a5/report")
        let rows = (report["usage"] as! [String: Any])["sessions"] as! [[String: Any]]
        let ledger = rows.first { $0["sessionId"] as? String == ids["review"] as? String }!
        let expected = String(format: "¥%.6f", ledger["cost"] as! Double)
        XCTAssertTrue(app.staticTexts["usageTotalCost"].label.contains(expected), "Conversation usage must match its host ledger")
    }
    @MainActor func testFocusedSearchAndConversationUsage() async throws {
        let (app, ids) = try await launch("light")
        defer { app.terminate() }
        try openSettings(app)
        try await searchAndDeepLink(app, ids: ids)
    }
    @MainActor func testSchedulesUseTheRealPersonalAPI() async throws {
        let (app, _) = try await launch("light")
        defer { app.terminate() }
        try openSettings(app); try category(app, "schedules")
        try expect(app.staticTexts["合成提醒：检查本周计划"])
        try tap(app, "提醒操作"); try tap(app, "暂停"); try tap(app, "提醒操作"); try expect(app.buttons["恢复"])
        XCTAssertFalse(app.sheets["删除这条提醒或定时任务？已启动的任务和历史记录保留。"].exists)
        try tap(app, "恢复"); try tap(app, "提醒操作"); try expect(app.buttons["暂停"])
        XCTAssertFalse(app.sheets["删除这条提醒或定时任务？已启动的任务和历史记录保留。"].exists)
        try tap(app, "立即运行")
        try tap(app, "提醒操作"); try tap(app, "删除")
        let confirm = app.sheets.buttons["删除"].firstMatch
        try expect(confirm); confirm.tap()
        try expect(app.staticTexts["暂无提醒或定时任务"])
        let report = try await get("/a6/settings-report")
        let actions = report["schedules"] as! [[String: Any]]
        XCTAssertEqual(actions.filter { $0["action"] as? String == "run" }.count, 1)
        XCTAssertTrue(["pause", "resume", "delete"].allSatisfy { action in actions.contains { $0["action"] as? String == action } })
        XCTAssertEqual((report["backups"] as! [String: Any])["status"] as? Int, 200)
    }
    @MainActor func testLightSettingsReview() async throws { try await review("light") }
    @MainActor func testDarkSettingsReview() async throws { try await review("dark") }
    @MainActor private func review(_ theme: String) async throws {
        let (app, _) = try await launch(theme)
        defer { app.terminate() }
        try openSettings(app); try category(app, "appearance")
        try expect(app.segmentedControls["appearancePicker"]); keep(app, "appearance", theme)
        try back(app); try category(app, "usage"); try expect(app.staticTexts["usageTotalCost"]); keep(app, "usage", theme)
    }
}
