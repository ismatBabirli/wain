import XCTest

/// The composer's queued Cancel, its `/` and `@` pickers, New task's pickers and the
/// auto-continue line, against a server seeded by `scripts/composer_seed.py`:
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:… TEST_RUNNER_WAIN_TOKEN=… [TEST_RUNNER_SHOTS=<dir>]
/// Reseed before each run: Cancel takes the queued prompt back for good.
final class ComposerAssistTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    override func tearDown() {
        XCUIDevice.shared.appearance = .light
        super.tearDown()
    }

    func testComposer() throws {
        let app = try launch()
        open(app, "Fix the login redirect loop")
        let cancel = app.buttons["Cancel queued message"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 20), "no Cancel on the queued message")
        both(app, "queued")
        cancel.tap()
        XCTAssertTrue(waitValue(app.composer, "Also add a test for the expired token case."), "the words did not come back")
        XCTAssertFalse(app.staticTexts["Queued"].exists, "the queued bubble stayed")
        both(app, "after-cancel")

        let field = app.composer
        empty(field)
        field.typeText("/")
        XCTAssertTrue(app.staticTexts["Commands"].waitForExistence(timeout: 30), "no command picker")
        both(app, "slash")
        // A tap on a row lands, though the picker hangs outside the dock.
        field.typeText("compa")
        let compact = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "/compact")).firstMatch
        XCTAssertTrue(compact.waitForExistence(timeout: 5), "no /compact row")
        compact.tap()
        XCTAssertTrue(waitValue(field, "/compact "), "the pick did not land")

        empty(field)
        field.typeText("Fix the redirect loop in @login")
        XCTAssertTrue(app.staticTexts["Files"].waitForExistence(timeout: 10), "no file picker")
        both(app, "mention")
        let file = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "LoginRedirect.tsx")).firstMatch
        file.tap()
        XCTAssertTrue(waitValue(field, "Fix the redirect loop in @src/auth/LoginRedirect.tsx "), "the file pick did not land")
        empty(field)
        back(app)

        open(app, "Tidy the README")
        app.composer.tap()
        app.composer.typeText("/")
        XCTAssertTrue(app.staticTexts["This agent publishes no slash commands"].waitForExistence(timeout: 30), "no empty state")
        both(app, "no-commands")
        empty(app.composer)
        back(app)

        try autoContinue(app, "")

        app.tab("Home")
        app.buttons["newTask"].tap()
        XCTAssertTrue(app.buttons["row.Machine"].waitForExistence(timeout: 30), "New task never connected")
        app.composer.tap()
        app.composer.typeText("Fix the redirect loop in @login")
        XCTAssertTrue(app.staticTexts["Files"].waitForExistence(timeout: 10), "no file picker in New task")
        both(app, "new-task")
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "LoginRedirect.tsx")).firstMatch.tap()
        XCTAssertTrue(waitValue(app.composer, "Fix the redirect loop in @src/auth/LoginRedirect.tsx "), "the New task pick did not land")
    }

    /// The largest accessibility size: pickers and the auto-continue line, in dark as the boards are.
    func testLargestText() throws {
        let app = try launch(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL"])
        XCUIDevice.shared.appearance = .dark
        open(app, "Fix the login redirect loop")
        let field = app.composer
        empty(field)
        field.typeText("/")
        XCTAssertTrue(app.staticTexts["Commands"].waitForExistence(timeout: 30), "no command picker")
        snap(app, "ax3-slash")
        empty(field)
        field.typeText("Fix the redirect loop in @login")
        XCTAssertTrue(app.staticTexts["Files"].waitForExistence(timeout: 10), "no file picker")
        snap(app, "ax3-mention")
        empty(field)
        back(app)
        try autoContinue(app, "ax3-")
    }

    /// Cancel turns it off, the line turns it back on, a shot of each.
    private func autoContinue(_ app: XCUIApplication, _ prefix: String) throws {
        open(app, "Write the login redirect tests")
        let cancel = app.buttons["Cancel auto-continue"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 20), "no auto-continue line")
        prefix.isEmpty ? both(app, "auto-on") : snap(app, prefix + "auto-on")
        cancel.tap()
        let resume = app.buttons["Continue when limit resets"]
        XCTAssertTrue(resume.waitForExistence(timeout: 10), "Cancel did not turn it off")
        prefix.isEmpty ? both(app, "auto-off") : snap(app, prefix + "auto-off")
        resume.tap()
        XCTAssertTrue(cancel.waitForExistence(timeout: 10), "the line did not turn it back on")
        back(app)
    }

    private func launch(_ args: [String] = []) throws -> XCUIApplication {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL and _TOKEN")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""] + args
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "MacBook Pro")]
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()
        let deny = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Don’t Allow"]
        if deny.waitForExistence(timeout: 3) { deny.tap() }
        return app
    }

    private func open(_ app: XCUIApplication, _ title: String) {
        app.tab("Tasks")
        let row = app.staticTexts[title].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20), "no row \(title)")
        row.tap()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 10), "no composer in \(title)")
    }

    private func back(_ app: XCUIApplication) {
        app.navigationBars.buttons.element(boundBy: 0).tap()
    }

    /// Focuses the field with the caret at its end, then deletes what it holds.
    private func empty(_ field: XCUIElement) {
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.9)).tap()
        field.clearText()
    }

    private func waitValue(_ field: XCUIElement, _ text: String) -> Bool {
        let done = expectation(for: NSPredicate(format: "value == %@", text), evaluatedWith: field)
        return XCTWaiter.wait(for: [done], timeout: 10) == .completed
    }

    /// The same moment in dark, then light.
    private func both(_ app: XCUIApplication, _ name: String) {
        XCUIDevice.shared.appearance = .dark
        snap(app, name + "-dark")
        XCUIDevice.shared.appearance = .light
        snap(app, name + "-light")
    }

    /// Kept as an attachment, and written to TEST_RUNNER_SHOTS where set, for the PR.
    private func snap(_ app: XCUIApplication, _ name: String) {
        sleep(1)
        let shot = app.screenshot()
        let file = XCTAttachment(screenshot: shot)
        file.name = name
        file.lifetime = .keepAlways
        add(file)
        if let dir = env["SHOTS"] {
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }
}
