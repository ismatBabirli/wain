import XCTest

/// A bot's task browsing in its Mac's own Wain app (#210), which no phone can
/// show: the login card in the bot's chat and the task's Local servers sheet
/// both say to go to Wain there. Needs the bot's server (`WAIN_BOT_URL`,
/// `_BOT_TOKEN`) with a bot named Ops, the Mac's server with its app connected
/// (`WAIN_MAC_URL`, `_MAC_TOKEN`), and Ops's task `WAIN_TASK` there holding an
/// open ask. `WAIN_SHOTS`, a directory, takes a PNG of each step.
final class AppBrowserTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testAppBrowserSaysWhereToGo() throws {
        guard let mac = env["WAIN_MAC_URL"], let macToken = env["WAIN_MAC_TOKEN"], let task = env["WAIN_TASK"],
              let bot = env["WAIN_BOT_URL"], let botToken = env["WAIN_BOT_TOKEN"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_MAC_URL, _MAC_TOKEN, _TASK, _BOT_URL and _BOT_TOKEN")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        add(app, mac, macToken, "macbook")
        add(app, bot, botToken, "worker-ai")

        let ops = app.staticTexts["Ops"]
        XCTAssertTrue(ops.waitForExistence(timeout: 20), "no bot row after pairing")
        ops.tap()
        XCTAssertTrue(text(app, "Open this request in Wain on macbook. Sign in, then click Done.").waitForExistence(timeout: 20),
                      "the card did not say where to log in")
        XCTAssertFalse(app.buttons["Log in"].isEnabled, "the card offered a Log in this phone cannot do")
        snap(app, "ios-login-card")

        app.buttons["Tasks"].tap()
        let row = app.buttons.matching(identifier: "botTask").containing(.staticText, identifier: task).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10), "\(task) is not in the bot's tasks")
        row.tap()
        let servers = app.buttons["Local servers"]
        XCTAssertTrue(servers.waitForExistence(timeout: 15), "the task did not open")
        servers.tap()
        XCTAssertTrue(text(app, "Open Wain on macbook to see this session's pages.").waitForExistence(timeout: 15),
                      "the sheet did not say where the pages are")
        snap(app, "ios-task-browser")
    }

    private func add(_ app: XCUIApplication, _ url: String, _ token: String, _ name: String) {
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: name)]
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()
        sleep(2)
    }

    private func text(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = app.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = env["WAIN_SHOTS"] { try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png")) }
    }
}
