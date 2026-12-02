import XCTest

/// A server restart's line (#165) in a task and in a bot chat, against a real server whose
/// task `TEST_RUNNER_WAIN_TASK` was resumed after a cut and cut again, and whose bot
/// `TEST_RUNNER_WAIN_BOT` was resumed once:
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:… TEST_RUNNER_WAIN_TOKEN=… TEST_RUNNER_WAIN_TASK=… TEST_RUNNER_WAIN_BOT=…
final class RestartLineTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testLines() throws {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], let task = env["WAIN_TASK"], let bot = env["WAIN_BOT"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, _TOKEN, _TASK and _BOT")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Scratch")]
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()
        let deny = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Don’t Allow"]
        if deny.waitForExistence(timeout: 3) { deny.tap() }

        app.tab("Bots")
        let botRow = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", bot)).firstMatch
        XCTAssertTrue(botRow.waitForExistence(timeout: 20), "no bot row")
        botRow.tap()
        XCTAssertTrue(app.staticTexts["Resumed after a restart"].waitForExistence(timeout: 20), "no line in the bot chat")
        sleep(1)
        snap(app, "bot-chat")
        app.navigationBars.buttons.element(boundBy: 0).tap()

        app.tab("Tasks")
        let row = app.staticTexts[task].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20), "no row \(task)")
        row.tap()
        XCTAssertTrue(app.staticTexts["Resumed after a restart"].waitForExistence(timeout: 20), "no resumed line")
        XCTAssertTrue(app.staticTexts["Cut off by a restart again. Not resumed, to avoid a loop."].exists, "no cut-again line")
        sleep(1)
        snap(app, "task")
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
