import XCTest

/// The compose button on Home and Tasks is found by the label VoiceOver reads, "New task" (#247),
/// and opens New task. Against a scratch server:
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:… TEST_RUNNER_WAIN_TOKEN=… \
///   xcodebuild test -only-testing:WainUITests/NewTaskLabelTests …
final class NewTaskLabelTests: XCTestCase {
    func testComposeButtonIsLabelledNewTask() throws {
        let env = ProcessInfo.processInfo.environment
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL and TEST_RUNNER_WAIN_TOKEN")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "scratch")]
        app.open(link.url!)
        let add = app.buttons["Add"]
        XCTAssertTrue(add.waitForExistence(timeout: 10), "the link opened no add sheet")
        add.tap()

        // Home's empty state has a "New task" button of its own, so the identifier picks the compose one.
        let compose = app.buttons.matching(NSPredicate(format: "label == %@ AND identifier == %@", "New task", "newTask")).firstMatch
        for tab in ["Home", "Tasks"] {
            app.tabBars.buttons[tab].tap()
            XCTAssertTrue(compose.waitForExistence(timeout: 15), "no button labelled New task on \(tab)")
            XCTAssertTrue(compose.isEnabled, "New task is disabled on \(tab)")
        }
        compose.tap()
        XCTAssertTrue(app.navigationBars["New task"].waitForExistence(timeout: 10), "New task never opened")
    }
}
