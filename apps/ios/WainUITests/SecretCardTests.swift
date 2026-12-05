import XCTest

/// The secret card and Settings › Vault, against a real server with real agents.
/// Each test wants the tasks `scripts/secret_seed.py ask NAME TITLE` started for it
/// after the test before it ran, since a card offers what was saved when it asked,
/// each waiting on its card:
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:… TEST_RUNNER_WAIN_TOKEN=… TEST_RUNNER_WAIN_SECRET=<throwaway value>
///   TEST_RUNNER_WAIN_DIGEST=<the first 12 of its sha256, which the agent replies with>
///
/// 1. `testPasteAndSave`: "Secret A" asks for DEMO_API_KEY. Vault gets OTHER_TOKEN, then the card is pasted into with Save to Vault on.
/// 2. `testUseSavedAndDecline`: "Secret B" asks for DEMO_API_KEY again, "Secret C" for NOPE_KEY. Use saved, then Decline.
/// 3. `testLinesReadBack`: after both, each answered task read cold from its log.
/// 4. `testPickerSheet`: a task asking for DEMO_API_KEY titled `TEST_RUNNER_WAIN_TITLE`, with `TEST_RUNNER_WAIN_SAVED` saved.
final class SecretCardTests: XCTestCase {
    private var app: XCUIApplication!
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    private func pair() throws {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL and TEST_RUNNER_WAIN_TOKEN")
        }
        app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Scratch")]
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()
        let deny = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Don’t Allow"]
        if deny.waitForExistence(timeout: 3) { deny.tap() }
    }

    /// Opens a task from Tasks, scrolled clear of the tab bar first.
    private func open(_ title: String) {
        app.tab("Tasks")
        let row = app.staticTexts[title].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20), "no row \(title)")
        let bar = app.tabBars.firstMatch
        let clear = { row.isHittable && row.frame.maxY < bar.frame.minY - 20 }
        for _ in 0..<6 where !clear() { app.swipeUp() }
        row.tap()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 20), "\(title) never opened")
    }

    private func back() { app.navigationBars.buttons.element(boundBy: 0).tap() }

    private func element(_ label: String) -> XCUIElement { app.descendants(matching: .any)[label].firstMatch }

    private func waitFor(_ predicate: String, _ arg: String, timeout: TimeInterval) -> Bool {
        app.staticTexts.matching(NSPredicate(format: predicate, arg)).firstMatch.waitForExistence(timeout: timeout)
    }

    /// The agent read the file and replied with its digest: the value reached it, and only there.
    private func digestArrives() {
        guard let digest = env["WAIN_DIGEST"] else { return }
        XCTAssertTrue(waitFor("label CONTAINS[c] %@", digest, timeout: 120), "the agent never replied with the digest")
    }

    func testPasteAndSave() throws {
        try pair()
        guard let value = env["WAIN_SECRET"] else { throw XCTSkip("set TEST_RUNNER_WAIN_SECRET") }

        // Vault: add a second secret, so the next card offers a picker.
        // Settings sits under Machines.
        XCTAssertTrue(app.buttons["machines"].firstMatch.waitForExistence(timeout: 20), "no Machines")
        app.buttons["machines"].firstMatch.tap()
        app.buttons["Settings"].tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5), "Machines opened no Settings")
        XCTAssertTrue(app.buttons["Vault"].waitForExistence(timeout: 5), "no Vault row")
        app.buttons["Vault"].tap()
        XCTAssertTrue(waitFor("label == %@", "None saved yet.", timeout: 15), "no empty Vault")
        attach("vault-empty")
        app.buttons["Add secret"].tap()
        let name = app.textFields["Name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5), "no Name field")
        name.typeText("OTHER_TOKEN")
        app.secureTextFields["Value"].tap()
        app.secureTextFields["Value"].typeText("other-throwaway-123")
        attach("vault-add")
        app.navigationBars.buttons["Save"].tap()
        XCTAssertTrue(app.staticTexts["OTHER_TOKEN"].waitForExistence(timeout: 10), "OTHER_TOKEN not listed")
        sleep(1)
        attach("vault-list")
        back()
        app.buttons["Done"].tap()

        open("Secret A")
        let field = app.secureTextFields["DEMO_API_KEY"]
        XCTAssertTrue(field.waitForExistence(timeout: 30), "no secret card")
        sleep(1)
        attach("card")
        field.tap()
        field.typeText(value)
        element("Save to Vault").tap()
        sleep(1)
        attach("card-filled")
        app.buttons["Share"].tap()
        XCTAssertTrue(waitFor("label CONTAINS %@", "on this machine", timeout: 15), "no Saved line")
        XCTAssertFalse(field.exists, "the card stayed open")
        digestArrives()
        sleep(2)
        attach("answered")
    }

    func testUseSavedAndDecline() throws {
        try pair()
        open("Secret B")
        let use = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Use saved")).firstMatch
        XCTAssertTrue(use.waitForExistence(timeout: 30), "no Use saved")
        sleep(1)
        attach("saved")
        app.buttons["Pick another saved secret"].tap()
        XCTAssertTrue(app.navigationBars["Saved secrets"].waitForExistence(timeout: 5), "no picker sheet")
        sleep(1)
        attach("saved-picker")
        app.buttons["DEMO_API_KEY"].firstMatch.tap()
        app.buttons["Paste a new one"].tap()
        sleep(1)
        attach("saved-paste-new")
        app.buttons["Use saved"].tap()
        XCTAssertTrue(use.waitForExistence(timeout: 5), "back did not return to Use saved")
        use.tap()
        XCTAssertTrue(waitFor("label CONTAINS %@", "Used saved", timeout: 15), "no Used saved line")
        digestArrives()
        sleep(2)
        attach("used")

        back()
        open("Secret C")
        XCTAssertTrue(app.secureTextFields["NOPE_KEY"].waitForExistence(timeout: 30), "no card C")
        app.buttons["Decline"].tap()
        XCTAssertTrue(waitFor("label CONTAINS %@", "Declined", timeout: 15), "no Declined line")
        sleep(15)
        attach("declined")
    }

    /// Each answered task, read cold from its log, keeps its line where the answer landed.
    func testLinesReadBack() throws {
        try pair()
        for (title, line) in [("Secret A", "Saved DEMO_API_KEY"), ("Secret B", "Used saved DEMO_API_KEY"), ("Secret C", "Declined NOPE_KEY")] {
            open(title)
            XCTAssertTrue(waitFor("label CONTAINS %@", line, timeout: 15), "no line in \(title)")
            sleep(2)
            attach(title)
            back()
        }
    }

    /// The ⌄ picker is a sheet, with search past `secretSearchAfter` saved.
    func testPickerSheet() throws {
        try pair()
        let saved = Int(env["WAIN_SAVED"] ?? "2") ?? 2
        open(env["WAIN_TITLE"] ?? "Secret D")
        let use = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Use saved")).firstMatch
        XCTAssertTrue(use.waitForExistence(timeout: 30), "no Use saved")
        app.buttons["Pick another saved secret"].tap()
        XCTAssertTrue(app.navigationBars["Saved secrets"].waitForExistence(timeout: 5), "no sheet")
        sleep(1)
        attach("\(saved)-sheet")
        let search = app.searchFields.firstMatch
        if saved > 6 {
            XCTAssertTrue(search.exists, "no search with \(saved) saved")
            search.tap()
            search.typeText("other token")
            sleep(1)
            XCTAssertFalse(app.buttons["DEMO_API_KEY"].exists, "the search kept a name it should drop")
            attach("\(saved)-search")
        } else {
            XCTAssertFalse(search.exists, "search with only \(saved) saved")
        }
        app.buttons["OTHER_TOKEN"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "OTHER_TOKEN")).firstMatch.waitForExistence(timeout: 5),
                      "the pick did not reach Use saved")
        sleep(1)
        attach("\(saved)-picked")
        // Back to the one asked for, and use it, so the card closes for the next run.
        app.buttons["Pick another saved secret"].tap()
        XCTAssertTrue(app.buttons["DEMO_API_KEY"].waitForExistence(timeout: 5))
        app.buttons["DEMO_API_KEY"].tap()
        use.tap()
        XCTAssertTrue(waitFor("label CONTAINS %@", "Used saved", timeout: 15), "no Used saved line")
    }

    /// Several names in one card (#296), in a bot's chat, asked by one of its tasks:
    ///   TEST_RUNNER_WAIN_BOT=Manager TEST_RUNNER_WAIN_SEVERAL=local|remote|large
    ///   TEST_RUNNER_WAIN_ANSWER=share|decline TEST_RUNNER_WAIN_SIGNALS=<a host folder>
    /// The card asks for STRIPE_SECRET_KEY (saved), STRIPE_WEBHOOK_SECRET and REVENUECAT_API_KEY.
    /// Sharing… is held by the host stopping the server: the test writes `stop` in the signals
    /// folder, waits for `stopped`, shares, then writes `cont`.
    func testSeveralInOneCard() throws {
        try pair()
        let bot = env["WAIN_BOT"] ?? "Manager"
        let row = app.buttons["bot.\(bot)"]
        for _ in 0..<15 where !row.exists {
            app.tabBars.buttons["Bots"].tap()
            _ = row.waitForExistence(timeout: 2)
        }
        row.tap()
        let card = app.staticTexts["Payment keys"].firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 30), "no grouped card")
        // The other task's stall note sits under the card and is not what this shows.
        let dismiss = app.buttons["Dismiss"].firstMatch
        if dismiss.waitForExistence(timeout: 2) { dismiss.tap() }
        sleep(2)
        let mode = env["WAIN_SEVERAL"] ?? "local"
        attach("several-\(mode)-opens")
        if mode == "large" {
            nudge(to: app.frame.height * 0.45)
            attach("several-large-top")
        }
        let decline = env["WAIN_ANSWER"] == "decline"
        if decline {
            element("Decline").tap()
            XCTAssertTrue(waitFor("label CONTAINS %@", "Declined", timeout: 15), "no Declined line")
            sleep(2)
            attach("several-\(mode)-declined-all")
            return
        }
        // Every saved STRIPE_* name is near STRIPE_WEBHOOK_SECRET, so its row starts on Use saved.
        let webhook = app.secureTextFields["STRIPE_WEBHOOK_SECRET"]
        if !webhook.exists { app.buttons.matching(identifier: "Paste a new one").element(boundBy: 1).tap() }
        XCTAssertTrue(webhook.waitForExistence(timeout: 5), "no webhook field")
        webhook.tap()
        webhook.typeText("made-up-webhook-value")
        element("Save to Vault, STRIPE_WEBHOOK_SECRET").tap()
        if mode == "large" {
            nudge(app.buttons["Share"].firstMatch, to: app.frame.height * 0.6)
            attach("several-large-foot")
        } else {
            nudge()
            attach("several-\(mode)-filled")
        }
        if mode == "local" {
            element("Decline REVENUECAT_API_KEY").tap()
            nudge()
            attach("several-local-declined")
            element("Use saved STRIPE_SECRET_KEY, or pick another").tap()
            XCTAssertTrue(app.navigationBars["Saved secrets"].waitForExistence(timeout: 5), "no picker sheet")
            sleep(1)
            attach("several-local-pick")
            app.buttons["STRIPE_SECRET_KEY"].firstMatch.tap()
            sleep(1)
        } else {
            let revenuecat = app.secureTextFields["REVENUECAT_API_KEY"]
            revenuecat.tap()
            revenuecat.typeText("made-up-revenuecat-value")
        }
        if mode == "local", let signals = env["WAIN_SIGNALS"] {
            FileManager.default.createFile(atPath: "\(signals)/stop", contents: nil)
            let stopped = "\(signals)/stopped"
            for _ in 0..<50 where !FileManager.default.fileExists(atPath: stopped) { usleep(200_000) }
            XCTAssertTrue(FileManager.default.fileExists(atPath: stopped), "the host never stopped the server")
            app.buttons["Share"].tap()
            sleep(1)
            attach("several-local-sharing")
            FileManager.default.createFile(atPath: "\(signals)/cont", contents: nil)
        } else {
            // At the largest text the keyboard covers Share.
            if mode == "large" { nudge(app.buttons["Share"].firstMatch, to: app.frame.height * 0.6) }
            app.buttons["Share"].tap()
        }
        expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: webhook)
        waitForExpectations(timeout: 30)
        // A task on this machine keeps its lines in its own chat; one elsewhere leaves them here.
        if mode == "remote" {
            XCTAssertTrue(waitFor("label CONTAINS %@", "Sent", timeout: 30), "no Sent line")
        }
        sleep(3)
        attach("several-\(mode)-answered")
    }

    /// Puts the keyboard away and drags the chat so `head`, the card's heading unless named, sits at `y`. Both drags
    /// start in the margin beside the card, where a press hits nothing; iOS blanks the keyboard
    /// out of screenshots while a secure field has it, so it must go first.
    private func nudge(_ head: XCUIElement? = nil, to y: CGFloat = 190) {
        let edge = app.coordinate(withNormalizedOffset: .zero)
        if app.keyboards.count > 0 {
            let from = edge.withOffset(CGVector(dx: 6, dy: app.frame.height * 0.3))
            from.press(forDuration: 0.05, thenDragTo: edge.withOffset(CGVector(dx: 6, dy: app.frame.height * 0.97)))
            sleep(1)
        }
        let head = head ?? app.staticTexts["Payment keys"].firstMatch
        // A drag stays on screen, so a long way goes in steps.
        let step = app.frame.height * 0.4
        for _ in 0..<4 {
            let dy = y - head.frame.midY
            guard head.exists, abs(dy) > 12 else { break }
            let from = edge.withOffset(CGVector(dx: 6, dy: app.frame.height * 0.5))
            from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: max(-step, min(step, dy)))))
            sleep(1)
        }
    }

    private func attach(_ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
