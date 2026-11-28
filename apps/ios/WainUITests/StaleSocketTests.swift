import XCTest

/// A bot chat after the app sat in the background while its socket died under it,
/// the server's side gone and the phone's still open and silent (#68). Against
/// `scripts/stale_socket_seed.py`'s server behind `scripts/freeze_proxy.py`, whose
/// freeze command has the chat say `WAIN_PHRASE` while the app is away:
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:47300 TEST_RUNNER_WAIN_TOKEN=… TEST_RUNNER_WAIN_BOT=Ops
///   TEST_RUNNER_WAIN_PHRASE="Night shift started." TEST_RUNNER_WAIN_CONTROL=http://127.0.0.1:47302
final class StaleSocketTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    /// Back at the front, the chat holds what was said while away.
    func testForegroundRevivesHalfDeadSocket() throws {
        let (app, bot) = try openBot()
        bot.tap()
        XCTAssertTrue(text(app, "Reply 6").waitForExistence(timeout: 20), "the chat's history never drew")
        snap(app, "1-before-background")

        XCUIDevice.shared.press(.home)
        try control("freeze")
        // Short of the 25s ping finding the socket dead, so only the foreground can.
        sleep(8)
        app.activate()
        sleep(2)
        snap(app, "2-foreground-2s")
        XCTAssertTrue(text(app, env["WAIN_PHRASE"] ?? "Night shift started.").waitForExistence(timeout: 15),
                      "what the bot said while the app was away never came in")
        snap(app, "3-foreground-caught-up")
    }

    /// The first open since launch says it is checking; the next open of the same chat does not.
    func testCheckingNewMessagesOncePerLaunch() throws {
        let (app, bot) = try openBot()
        try control("slow?ms=1500")
        defer { try? control("slow?ms=0") }
        bot.tap()
        let checking = app.staticTexts["Checking new messages…"]
        XCTAssertTrue(checking.waitForExistence(timeout: 10), "no checking line on the first open")
        snap(app, "1-first-open-checking")
        XCTAssertTrue(checking.waitForNonExistence(timeout: 40), "the checking line never went")
        snap(app, "2-first-open-read")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(bot.waitForExistence(timeout: 5))
        bot.tap()
        XCTAssertFalse(checking.waitForExistence(timeout: 3), "the checking line came back on a second open")
        snap(app, "3-second-open")
    }

    private func openBot() throws -> (XCUIApplication, XCUIElement) {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], let name = env["WAIN_BOT"], env["WAIN_CONTROL"] != nil else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, _TOKEN, _BOT and _CONTROL")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Test Mac")]
        app.open(link.url!)
        let open = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if open.waitForExistence(timeout: 3) { open.tap() }
        let add = app.buttons["Add"]
        XCTAssertTrue(add.waitForExistence(timeout: 10), "the link opened no add sheet")
        add.tap()
        // A fresh install asks about notifications once a server is added.
        let deny = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Don’t Allow"]
        if deny.waitForExistence(timeout: 5) { deny.tap() }
        let bot = app.buttons["bot.\(name)"]
        // The tab bar takes no tap while the add sheet is still going down.
        for _ in 0..<15 where !bot.exists {
            app.tabBars.buttons["Bots"].tap()
            _ = bot.waitForExistence(timeout: 2)
        }
        XCTAssertTrue(bot.exists, "no bot row")
        sleep(2)
        return (app, bot)
    }

    private func text(_ app: XCUIApplication, _ s: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", s)).firstMatch
    }

    /// One of the proxy's routes, answered before going on.
    private func control(_ route: String) throws {
        let url = URL(string: "\(env["WAIN_CONTROL"]!)/\(route)")!
        let done = expectation(description: route)
        URLSession.shared.dataTask(with: url) { _, _, _ in done.fulfill() }.resume()
        wait(for: [done], timeout: 5)
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
