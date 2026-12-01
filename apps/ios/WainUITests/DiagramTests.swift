import XCTest

/// A ```mermaid fence in a PR body drawn as its diagram, in light and then dark,
/// against a real server behind `scripts/pull_inject_proxy.py`, whose header says how.
/// A simulator fresh from `simctl create` ignores appearance until it is rebooted once:
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:… TEST_RUNNER_WAIN_TOKEN=… TEST_RUNNER_WAIN_PR_TITLE="<title>"
///   xcodebuild test -only-testing:WainUITests/DiagramTests
final class DiagramTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testPrBodyDrawsItsDiagram() throws {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], let title = env["WAIN_PR_TITLE"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, _TOKEN and _PR_TITLE")
        }
        XCUIDevice.shared.appearance = .light
        defer { XCUIDevice.shared.appearance = .light }
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "This Mac")]
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()

        app.tab("Tasks")
        let page = app.buttons["Pull requests"]
        XCTAssertTrue(page.waitForExistence(timeout: 30), "no Pull requests button")
        page.tap()
        let row = app.buttons.matching(identifier: "pull.row").matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
        XCTAssertTrue(app.buttons["pull.row"].firstMatch.waitForExistence(timeout: 60), "the page drew no PR")
        // A merged PR lists under the open ones, past the fold of a lazy list.
        for _ in 0..<12 where !row.waitForExistence(timeout: 2) { app.swipeUp() }
        XCTAssertTrue(row.exists, "no PR titled \(title)")
        row.tap()

        // The diagram is drawn only once it comes near the screen, and only then exists.
        let diagram = app.descendants(matching: .any)["mermaid.diagram"]
        for _ in 0..<15 where !diagram.waitForExistence(timeout: 2) { app.swipeUp(velocity: .slow) }
        XCTAssertTrue(diagram.waitForExistence(timeout: 20), "the fence stayed code")
        // Into the middle of the screen, a step at a time. A held drag scrolls; a quick one selects the text.
        let screen = app.windows.firstMatch.frame
        let mid = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        for _ in 0..<10 {
            let off = diagram.frame.midY - screen.midY
            if abs(off) < 40 { break }
            let step = max(-250, min(250, off))
            mid.press(forDuration: 0.01, thenDragTo: mid.withOffset(CGVector(dx: 0, dy: -step)), withVelocity: .slow, thenHoldForDuration: 0.3)
        }
        sleep(2)
        XCTAssertGreaterThan(diagram.frame.height, 200, "drawn at a code block's height")
        snap(app.screenshot(), "page-light")
        both("light", diagram)

        XCUIDevice.shared.appearance = .dark
        sleep(4)
        XCTAssertTrue(diagram.exists, "a mode switch put the code back")
        both("dark", diagram)

        // Opened again, it starts from the size drawn before and must still draw.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        for _ in 0..<15 where !diagram.waitForExistence(timeout: 2) { app.swipeUp(velocity: .slow) }
        XCTAssertTrue(diagram.waitForExistence(timeout: 20), "a diagram drawn before never drew again")
    }

    /// The diagram's start and, scrolled sideways, its end: too wide for a phone, it scrolls past 0.7 of its size.
    private func both(_ mode: String, _ diagram: XCUIElement) {
        snap(diagram.screenshot(), "diagram-\(mode)")
        diagram.swipeLeft()
        sleep(1)
        snap(diagram.screenshot(), "diagram-\(mode)-end")
        diagram.swipeRight()
        sleep(1)
    }

    private func snap(_ shot: XCUIScreenshot, _ name: String) {
        let a = XCTAttachment(screenshot: shot)
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }
}
