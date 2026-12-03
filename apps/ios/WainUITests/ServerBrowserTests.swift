import XCTest

/// Logs in to a site in a server session's own browser (#168) against a live
/// `wain-serve`: Log in to a site, the browser's setup on a fresh home, driving
/// with the keyboard, Done, then watching the agent. Needs a session titled
/// `WAIN_TASK` there, and `WAIN_SITE` serving a login page whose email field
/// sits at (24…, 120…143) and password at (24…, 176…199) in CSS pixels.
/// `WAIN_WATCH_FILE` is written once the reader hands back, for whatever plays
/// the agent; `WAIN_SHOTS`, a directory, takes a PNG of each step.
///   TEST_RUNNER_WAIN_URL=ws://… TEST_RUNNER_WAIN_TOKEN=… TEST_RUNNER_WAIN_TASK=… TEST_RUNNER_WAIN_SITE=localhost:8765 xcodebuild test …
final class ServerBrowserTests: XCTestCase {
    private var shots: String?

    func testLogInDriveAndHandBack() throws {
        let env = ProcessInfo.processInfo.environment
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], let task = env["WAIN_TASK"], let site = env["WAIN_SITE"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, _TOKEN, _TASK and _SITE")
        }
        shots = env["WAIN_SHOTS"]
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "worker-ai")]
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()

        let row = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", task)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20), "\(task) is not listed")
        row.tap()
        app.buttons["Local servers"].tap()
        XCTAssertTrue(app.staticTexts["worker-ai's browser"].waitForExistence(timeout: 15), "no browser section")
        snap(app, "1-sheet")

        app.buttons["Log in to a site…"].tap()
        let field = app.textFields["Site, e.g. linear.app"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.typeText(site)
        app.buttons["Open"].tap()

        // A fresh home fetches its browser first, and the site opens once it is there.
        let setting = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'is setting up its browser'")).firstMatch
        if setting.waitForExistence(timeout: 30) {
            sleep(3)
            snap(app, "2-setting-up")
        }
        let driving = app.staticTexts["You're driving"]
        XCTAssertTrue(driving.waitForExistence(timeout: 420), "the site never opened to drive")
        let page = app.images["Live page"]
        XCTAssertTrue(page.waitForExistence(timeout: 10))
        sleep(3)
        snap(app, "3-driving")

        // The page is drawn 1:1 from its top left while driving, so CSS pixels are points.
        let origin = page.coordinate(withNormalizedOffset: .zero)
        origin.withOffset(CGVector(dx: 150, dy: 131)).tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10), "a tapped field raised no keyboard")
        app.typeText("ismat@example.com")
        sleep(2)
        snap(app, "4-typing")
        origin.withOffset(CGVector(dx: 150, dy: 187)).tap()
        sleep(1)
        app.typeText("hunter22\n")
        sleep(3)
        snap(app, "5-submitted")

        app.buttons["handBack"].tap()
        let take = app.buttons["Take over"]
        XCTAssertTrue(take.waitForExistence(timeout: 10), "Done left no Take over")
        if let watch = env["WAIN_WATCH_FILE"] { FileManager.default.createFile(atPath: watch, contents: nil) }
        let agent = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Agent is'")).firstMatch
        XCTAssertTrue(agent.waitForExistence(timeout: 90), "the agent's verb never showed")
        snap(app, "6-watching")

        take.tap()
        XCTAssertTrue(driving.waitForExistence(timeout: 15), "Take over did not drive")
        app.buttons["handBack"].tap()
        XCTAssertTrue(take.waitForExistence(timeout: 10))
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = app.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let shots { try? shot.pngRepresentation.write(to: URL(fileURLWithPath: shots).appendingPathComponent("\(name).png")) }
    }
}
