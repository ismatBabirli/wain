import XCTest

/// A bot's subtask waits on its task, never on the reader: "Test the export
/// page" (started by "Build the export page", on its branch) reaches neither
/// the bot chat's Waiting on you card nor Home's, while its parent does. The
/// parent's chat also holds the long prompt stopped at three lines.
/// Against `scripts/subtasks_seed.py`'s server behind its proxy:
///   TEST_RUNNER_SUBTASKS_URL=ws://127.0.0.1:7461 TEST_RUNNER_WAIN_TOKEN=2175…
///   xcodebuild test -only-testing:WainUITests/SubtasksTests
final class SubtasksTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testSubtaskOffWaitingAndPromptClamped() throws {
        let app = try pairedChat()
        XCTAssertTrue(app.staticTexts["Waiting on you"].waitForExistence(timeout: 20), "no Waiting on you card")
        XCTAssertTrue(row(app, "Build the export page").exists, "the parent is not on the card")
        XCTAssertFalse(row(app, "Test the export page").exists, "a subtask reached Waiting on you")
        snap(app, "1-card")

        // The parent's card row opens its task, whose long prompt stops at
        // three lines until Show more.
        row(app, "Build the export page").tap()
        XCTAssertTrue(app.buttons["Show more"].firstMatch.waitForExistence(timeout: 15), "the long prompt is not clamped")
        snap(app, "2-clamped")
        app.buttons["Show more"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Show less"].waitForExistence(timeout: 5), "Show more did not open the prompt")
        snap(app, "3-opened")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.staticTexts["Waiting on you"].waitForExistence(timeout: 15), "back with no card")

        // Home files the same pair: the parent waits there, the subtask sharing
        // its pull request does not.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.tabBars.buttons["Home"].waitForExistence(timeout: 10), "no tab bar after leaving the chat")
        app.tab("Home")
        XCTAssertTrue(app.staticTexts["Waiting on you"].waitForExistence(timeout: 20), "no Home Waiting on you")
        XCTAssertTrue(app.descendants(matching: .any)["waiting"].firstMatch.waitForExistence(timeout: 10), "no Home waiting row")
        XCTAssertTrue(app.staticTexts["Build the export page"].exists, "the parent is not on Home")
        XCTAssertFalse(app.staticTexts["Test the export page"].exists, "a subtask reached Home's Waiting on you")
        snap(app, "4-home")
    }

    private func row(_ app: XCUIApplication, _ title: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
    }

    /// Pairs the seeded server and opens its bot's chat, as WaitingOnYouTests does.
    private func pairedChat() throws -> XCUIApplication {
        guard let url = env["SUBTASKS_URL"], let token = env["WAIN_TOKEN"] else { throw XCTSkip("no server") }
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Test Mac")]
        let app = XCUIApplication()
        app.launchArguments = ["-servers", "", "-bot.dismissedStalls", ""]
        app.launch()
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()
        // Adding the first machine can raise the Machines sheet over the list.
        for _ in 0..<5 where app.buttons["Done"].exists {
            app.buttons["Done"].tap()
            sleep(1)
        }
        app.tab("Bots")
        XCTAssertTrue(app.staticTexts["Developer"].waitForExistence(timeout: 15), "no bot row after pairing")
        // The list's cache is written two seconds after it settles; a lone bot opens itself from it.
        sleep(3)
        app.terminate()
        app.launchArguments = []
        app.launch()
        XCTAssertTrue(app.buttons["Tasks"].waitForExistence(timeout: 15), "the bot's chat did not open")
        return app
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
