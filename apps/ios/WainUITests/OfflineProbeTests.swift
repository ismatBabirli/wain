import XCTest

/// A captive portal keeps the phone's path up, so only the HTTPS probe can tell
/// the server is down because the network is (#149). The harness stops the server
/// once the stop file appears, and serves plain HTTP at `PORTAL`, whose answer to
/// a TLS hello fails the way a portal's page does.
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:… TEST_RUNNER_WAIN_TOKEN=… TEST_RUNNER_WAIN_STOP_FILE=/tmp/…
///   TEST_RUNNER_WAIN_PORTAL=https://127.0.0.1:…/ xcodebuild test -only-testing:WainUITests/OfflineProbeTests …
final class OfflineProbeTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testPortalReadsOffline() throws {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], let stopAt = env["WAIN_STOP_FILE"],
              let portal = env["WAIN_PORTAL"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, _TOKEN, _STOP_FILE and _PORTAL")
        }
        // The real probe hosts answer, so a server going down is that server's fault.
        var app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Test Mac")]
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()
        let deny = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Don’t Allow"]
        if deny.waitForExistence(timeout: 3) { deny.tap() }
        let connected = NSPredicate { _, _ in !app.staticTexts["Connecting"].exists && !app.staticTexts["Pair a machine"].exists }
        expectation(for: connected, evaluatedWith: nil)
        waitForExpectations(timeout: 20)
        FileManager.default.createFile(atPath: stopAt, contents: nil)
        XCTAssertTrue(app.staticTexts["Can't reach Test Mac"].waitForExistence(timeout: 60), "a down server on a good network says nothing")
        XCTAssertFalse(app.staticTexts["You're offline"].exists)
        sleep(1)
        snap(app, "1-server-down-network-fine")

        // Same server still down, now behind the portal: the path stays up and the probe fails.
        app.terminate()
        app = XCUIApplication()
        app.launchArguments = ["-probe", portal]
        app.launch()
        XCTAssertTrue(app.staticTexts["You're offline"].waitForExistence(timeout: 30), "a portal reads as the server's fault")
        XCTAssertFalse(app.staticTexts["Can't reach Test Mac"].exists)
        sleep(1)
        snap(app, "2-captive-portal-offline")
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
