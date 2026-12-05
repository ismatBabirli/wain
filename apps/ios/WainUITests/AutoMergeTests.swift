import XCTest

/// #295 against a real server seeded by `scripts/auto_merge_seed.py`, behind
/// `pr_fixture_proxy.py` so both merge cards read their PR as open: the Auto merge strip
/// off, turned on, and failing; a bot's long-press menu with Edit… and Delete bot…, and
/// Delete's confirm; a Learned line closed, opened on its diff, and undone; Settings' Auto
/// merge group; and a real Delete. Reseed between runs, since Undo and Delete stick.
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:47296 TEST_RUNNER_WAIN_TOKEN=… [TEST_RUNNER_SHOTS=<dir>]
///   [TEST_RUNNER_MODE=dark] [TEST_RUNNER_AX=1] xcodebuild test … -only-testing:WainUITests/AutoMergeTests
/// `AX` runs only what the largest-text boards draw: the strip and Delete's confirm.
final class AutoMergeTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testAutoMergeAndBotControls() throws {
        let app = try paired()
        let ax = env["AX"] == "1"

        // The strip under Senior Engineer's open PR, off, then on.
        open(app, "Wain ADE: Senior Engineer")
        let strip = app.switches["autoMergeHint"]
        XCTAssertTrue(strip.waitForExistence(timeout: 20), "no Auto merge strip under the open PR")
        XCTAssertEqual(strip.label, "Let your bot merge work you've approved")
        XCTAssertTrue(app.buttons["Don't show again"].exists)
        snap(app, "strip-off")
        strip.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
        XCTAssertTrue(waitFor { strip.label.hasPrefix("Next time") }, "the strip never read on")
        XCTAssertFalse(app.buttons["Don't show again"].exists, "Don't show again stayed once on")
        snap(app, "strip-on")
        back(app)

        if !ax {
            // Manager's settings file does not parse, so its switch fails and stays off.
            open(app, "Wain ADE: Manager")
            XCTAssertTrue(strip.waitForExistence(timeout: 20))
            strip.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
            XCTAssertTrue(waitFor { strip.label == "Couldn't change Auto merge" }, "no error on a failed switch")
            XCTAssertTrue(app.buttons["Don't show again"].exists, "Don't show again went with a failed switch")
            snap(app, "strip-error")
            back(app)
        }

        // The row's long press ends on Edit… and Delete bot…; Delete asks first.
        let row = bot(app, "Wain ADE: Senior Engineer")
        row.press(forDuration: 1)
        XCTAssertTrue(app.buttons["Edit…"].waitForExistence(timeout: 5), "no Edit… in the menu")
        XCTAssertTrue(app.buttons["Delete bot…"].exists, "no Delete bot… in the menu")
        if !ax { snap(app, "menu") }
        app.buttons["Delete bot…"].tap()
        XCTAssertTrue(app.staticTexts["Delete Wain ADE: Senior Engineer?"].waitForExistence(timeout: 5), "no confirm")
        snap(app, "delete")
        // iOS 26 draws it as a popover with no Cancel: a tap outside dismisses it.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7)).tap()
        XCTAssertTrue(row.waitForExistence(timeout: 5), "Cancel deleted the bot")
        if ax { return }

        // Designer's lesson: closed, its diff, then undone.
        open(app, "Designer")
        let lesson = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Name designs by file'")).firstMatch
        XCTAssertTrue(lesson.waitForExistence(timeout: 20), "no Learned line")
        snap(app, "learned-closed")
        lesson.tap()
        let undo = app.buttons["Undo"]
        XCTAssertTrue(undo.waitForExistence(timeout: 10), "the diff opened with no Undo")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Say which page'")).firstMatch.exists,
                      "the diff lacks the old line")
        snap(app, "learned-open")
        undo.tap()
        XCTAssertTrue(app.staticTexts["Undone"].waitForExistence(timeout: 20), "Undo never landed")
        snap(app, "learned-undone")
        back(app)

        // Settings' group: every bot, Senior Engineer on from the strip.
        app.buttons["machines"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5))
        app.buttons["Settings"].tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
        let explainer = app.staticTexts["Lets a bot merge work you approve with 👍."]
        for _ in 0..<4 where !explainer.isHittable { app.swipeUp() }
        XCTAssertTrue(explainer.exists, "no Auto merge group in Settings")
        XCTAssertEqual(app.switches["Wain ADE: Senior Engineer"].value as? String, "1", "Senior Engineer reads off")
        snap(app, "settings")
        app.buttons["Done"].tap()

        // A real Delete: the row goes.
        let manager = bot(app, "Wain ADE: Manager")
        XCTAssertTrue(manager.waitForExistence(timeout: 10))
        manager.press(forDuration: 1)
        XCTAssertTrue(app.buttons["Delete bot…"].waitForExistence(timeout: 5))
        app.buttons["Delete bot…"].tap()
        app.buttons["Delete"].firstMatch.tap()
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: manager)
        wait(for: [gone], timeout: 15)
    }

    private func paired() throws -> XCUIApplication {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL and TEST_RUNNER_WAIN_TOKEN")
        }
        let app = XCUIApplication()
        // The strip hides for good once seen on; every run starts where a new reader would.
        app.launchArguments = ["-servers", "", "-wain.autoMergeHintHidden", "0", "-bot.dismissedStalls", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Test Mac")]
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()
        let deny = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Don’t Allow"]
        if deny.waitForExistence(timeout: 3) { deny.tap() }
        app.tab("Bots")
        let group = app.buttons["botGroup.Wain ADE"]
        if group.waitForExistence(timeout: 20), (group.value as? String)?.hasPrefix("collapsed") == true { group.tap() }
        return app
    }

    private func bot(_ app: XCUIApplication, _ name: String) -> XCUIElement { app.buttons["bot.\(name)"] }

    private func open(_ app: XCUIApplication, _ name: String) {
        let row = bot(app, name)
        XCTAssertTrue(row.waitForExistence(timeout: 20), "no \(name) row")
        row.tap()
        XCTAssertTrue(app.buttons["Tasks"].waitForExistence(timeout: 15), "\(name)'s chat did not open")
        sleep(2)
    }

    private func back(_ app: XCUIApplication) {
        app.navigationBars.buttons.element(boundBy: 0).tap()
        sleep(1)
    }

    private func waitFor(_ check: @escaping () -> Bool) -> Bool {
        for _ in 0..<40 {
            if check() { return true }
            usleep(250_000)
        }
        return false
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
            let mode = (env["MODE"].map { "-" + $0 } ?? "") + (env["AX"] == "1" ? "-ax3" : "")
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name)\(mode).png"))
        }
    }
}
