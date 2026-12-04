import XCTest

/// #224 against a real server seeded by `scripts/notify_seed.py`: the four switches, which the
/// server keeps for every device, the chats with their own setting, the bell, what a long press
/// on it says, and the line a bot's change leaves.
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:47224 TEST_RUNNER_WAIN_TOKEN=… TEST_RUNNER_WAIN_HOME=/private/tmp/wain-notify \
///     [TEST_RUNNER_SHOTS=<dir>] xcodebuild test … -only-testing:WainUITests/NotifySettingsTests
final class NotifySettingsTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testSwitchesBellAndLine() throws {
        let app = try paired()
        XCTAssertTrue(app.buttons["bot.Designer"].waitForExistence(timeout: 20), "no bots")
        sleep(2)
        snap(app, "1-bots")

        // The icon counts what the two tabs do: Wain Bot's reply to the reader, not Senior Engineer's quiet turn.
        XCUIDevice.shared.press(.home)
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let icon = springboard.icons["Wain"]
        XCTAssertTrue(icon.waitForExistence(timeout: 5), "no Wain icon")
        for _ in 0..<4 where !icon.isHittable { springboard.swipeLeft() }
        sleep(1)
        let home = XCUIScreen.main.screenshot()
        keep(home, "1b-icon-badge")
        let badge = icon.value as? String ?? ""
        XCTAssertTrue(badge.hasPrefix("2 "), "the icon reads \"\(badge)\", not the tabs' 2")
        app.activate()
        XCTAssertTrue(app.buttons["bot.Designer"].waitForExistence(timeout: 10))

        app.buttons["bot.Designer"].press(forDuration: 1)
        // A menu's preview is not in the accessibility tree, so what it says is judged off the still.
        let move = app.buttons["Move to group"]
        XCTAssertTrue(move.waitForExistence(timeout: 5), "the long press opened no menu")
        snap(app, "2-bell-explained")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85)).tap()
        XCTAssertTrue(waitGone(move), "the long press never closed")

        openNotifications(app)
        let ready = app.descendants(matching: .any)["notify.Ready to merge"]
        XCTAssertTrue(ready.waitForExistence(timeout: 10), "no switches from a server that decides alerts")
        for name in ["Questions and approvals", "Messages to me", "Failures"] {
            XCTAssertTrue(app.descendants(matching: .any)["notify.\(name)"].exists, "no \(name) switch")
        }
        snap(app, "3-switches-on")

        ready.tap()
        XCTAssertTrue(waitFor { self.toggles()?["ready"] as? Bool == false }, "the server never heard Ready to merge go off")
        XCTAssertNotNil(toggles()?["at"] as? String, "the switches went out unstamped")
        snap(app, "4-ready-off")

        app.swipeUp()
        XCTAssertTrue(app.staticTexts["Chats with their own setting"].waitForExistence(timeout: 5))
        snap(app, "5-own-settings")

        app.swipeDown()
        ready.tap()
        XCTAssertTrue(waitFor { self.toggles()?["ready"] as? Bool == true }, "Ready to merge never came back on")
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 5))
        app.buttons["Done"].tap()
        sleep(1)

        // One flow, since the Undo at its end takes Designer's setting away from what comes before it.
        app.buttons["bot.Designer"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["botChip"].waitForExistence(timeout: 10))
        XCTAssertEqual(app.descendants(matching: .any)["botChip"].label, "Designer, muted")
        sleep(2)
        snap(app, "6-designer-chat")
        app.navigationBars.buttons.firstMatch.tap()

        app.buttons["bot.Wain Bot"].tap()
        let undo = app.buttons["Undo"]
        XCTAssertTrue(undo.waitForExistence(timeout: 10), "no Undo on the line a bot's change left")
        sleep(1)
        snap(app, "7-chat-line")
        // Undo puts back what the change replaced: nothing, so Designer goes back on the switches.
        undo.tap()
        XCTAssertTrue(waitFor { !self.chats().contains("bot:") }, "Undo never reached the server")
        XCTAssertTrue(waitGone(undo), "Undo stayed on a change no longer held")
    }

    private func openNotifications(_ app: XCUIApplication) {
        app.buttons["machines"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5), "Machines opened with no Settings")
        app.buttons["Settings"].tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5), "Machines opened no Settings")
        sleep(1)
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Notifications'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.tap()
    }

    /// The server's own file, which every device's switches are read from.
    private func state() -> [String: Any]? {
        guard let home = env["WAIN_HOME"], let data = FileManager.default.contents(atPath: home + "/notify.json") else { return nil }
        return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }

    private func toggles() -> [String: Any]? { state()?["toggles"] as? [String: Any] }

    private func chats() -> String {
        ((state()?["chats"] as? [[String: Any]]) ?? []).compactMap { $0["chat"] as? String }.joined(separator: ",")
    }

    private func waitFor(_ check: @escaping () -> Bool) -> Bool {
        for _ in 0..<40 {
            if check() { return true }
            usleep(250_000)
        }
        return false
    }

    private func waitGone(_ e: XCUIElement) -> Bool {
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: e)
        return XCTWaiter.wait(for: [gone], timeout: 5) == .completed
    }

    private func paired() throws -> XCUIApplication {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], env["WAIN_HOME"] != nil else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, TEST_RUNNER_WAIN_TOKEN and TEST_RUNNER_WAIN_HOME")
        }
        XCUIDevice.shared.appearance = env["MODE"] == "dark" ? .dark : .light
        let app = XCUIApplication()
        // No relay: the simulator's token must not reach wainhq.com.
        app.launchArguments = ["-servers", "", "-pushRelay", "http://127.0.0.1:9"]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "This Mac")]
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Allow"]
        if allow.waitForExistence(timeout: 3) { allow.tap() }
        app.tab("Bots")
        return app
    }

    /// Kept as an attachment, and written to TEST_RUNNER_SHOTS where set, for the PR.
    private func snap(_ app: XCUIApplication, _ name: String) {
        sleep(1)
        keep(app.screenshot(), name)
    }

    private func keep(_ shot: XCUIScreenshot, _ name: String) {
        let file = XCTAttachment(screenshot: shot)
        file.name = name
        file.lifetime = .keepAlways
        add(file)
        if let dir = env["SHOTS"] {
            let mode = env["MODE"].map { "-" + $0 } ?? ""
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name)\(mode).png"))
        }
    }
}
