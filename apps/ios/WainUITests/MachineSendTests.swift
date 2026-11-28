import XCTest

/// A bot's `wain session send --machine <name> <id> "…"` draws a "Messaged" row naming the task,
/// and the row opens that task, which lives on the other machine's server (#68). Against
/// `scripts/machine_send_seed.py`'s two servers, the bot's and the other machine's:
///   TEST_RUNNER_WAIN_URL=… TEST_RUNNER_WAIN_TOKEN=… TEST_RUNNER_WAIN_VPS_URL=… TEST_RUNNER_WAIN_VPS_TOKEN=…
///   TEST_RUNNER_WAIN_BOT=Ops
///   TEST_RUNNER_WAIN_TASK="Fix login redirect" TEST_RUNNER_WAIN_PROMPT="Fix login redirect?"
final class MachineSendTests: XCTestCase {
    func testSendToAnotherMachineDrawsAndOpensTheTask() throws {
        let env = ProcessInfo.processInfo.environment
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"],
              let vps = env["WAIN_VPS_URL"], let vpsToken = env["WAIN_VPS_TOKEN"],
              let bot = env["WAIN_BOT"], let task = env["WAIN_TASK"], let prompt = env["WAIN_PROMPT"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, _TOKEN, _VPS_URL, _VPS_TOKEN, _BOT, _TASK and _PROMPT")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        addServer(app, url, token, "Test Mac")
        // A second link can relaunch the app, and `-servers ""` would then empty the list again.
        app.terminate()
        app.launchArguments = []
        app.launch()
        addServer(app, vps, vpsToken, "vps")

        let row = app.buttons["bot.\(bot)"]
        // The tab bar takes no tap while the add sheet is still going down.
        for _ in 0..<15 where !row.exists {
            app.tabBars.buttons["Bots"].tap()
            _ = row.waitForExistence(timeout: 2)
        }
        XCTAssertTrue(row.exists, "no row for \(bot)")
        row.tap()
        XCTAssertTrue(app.staticTexts["Messaged"].firstMatch.waitForExistence(timeout: 30), "no Messaged row")
        // The chip names the task only once the other machine's index is in.
        let chip = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", task)).firstMatch
        XCTAssertTrue(chip.waitForExistence(timeout: 30), "the Messaged row does not name \(task)")
        sleep(1)
        snap(app, "1-messaged")

        chip.tap()
        XCTAssertTrue(app.staticTexts[prompt].firstMatch.waitForExistence(timeout: 30), "the row did not open \(task)")
        sleep(2)
        snap(app, "2-task")
    }

    private func addServer(_ app: XCUIApplication, _ url: String, _ token: String, _ name: String) {
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: name)]
        app.open(link.url!)
        let open = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if open.waitForExistence(timeout: 3) { open.tap() }
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link to \(name) opened no add sheet")
        app.buttons["Add"].tap()
        // A fresh install asks about notifications once a server is added.
        let deny = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Don’t Allow"]
        if deny.waitForExistence(timeout: 5) { deny.tap() }
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
