import XCTest

/// #89 against a real server: the Bots tab's rows stand in the order the desktop set.
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:… TEST_RUNNER_WAIN_TOKEN=… TEST_RUNNER_WAIN_BOTS=Backup,Scout,Ops,Marketer xcodebuild test …
final class BotOrderTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testBotsInPlacedOrder() throws {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], let names = env["WAIN_BOTS"]?.split(separator: ",").map(String.init) else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, TEST_RUNNER_WAIN_TOKEN and TEST_RUNNER_WAIN_BOTS")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Test Mac")]
        app.open(link.url!)
        let addButton = app.buttons["Add"]
        XCTAssertTrue(addButton.waitForExistence(timeout: 10), "the link opened no add sheet")
        addButton.tap()
        app.tab("Bots")
        let rows = names.map { app.buttons["bot.\($0)"] }
        for (row, name) in zip(rows, names) { XCTAssertTrue(row.waitForExistence(timeout: 20), "no \(name) row") }
        sleep(2)
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "bots-" + names.joined(separator: "-")
        shot.lifetime = .keepAlways
        add(shot)
        let ys = rows.map(\.frame.minY)
        XCTAssertEqual(ys, ys.sorted(), "rows are not in the order \(names)")
    }
}
