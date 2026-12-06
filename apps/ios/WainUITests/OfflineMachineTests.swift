import XCTest

/// #340: a paired machine that's down stays in New task's machine menu, greyed with the
/// Servers list's word for it, and can't be picked. "Build box" never answers, so no server
/// is needed; with a scratch one it sits beside "Worker", which is up:
///   [TEST_RUNNER_WAIN_URL=ws://127.0.0.1:… TEST_RUNNER_WAIN_TOKEN=…] [TEST_RUNNER_SHOTS=<dir>]
///   [TEST_RUNNER_MODE=dark] [TEST_RUNNER_TEXT=large]
///   xcodebuild test … -only-testing:WainUITests/OfflineMachineTests
final class OfflineMachineTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testADownMachineIsListedGreyed() throws {
        XCUIDevice.shared.appearance = env["MODE"] == "dark" ? .dark : .light
        let saved = #"[{"id":"7B1E4F0A-2C3D-4E5F-8A9B-0C1D2E3F4A5B","name":"Build box","url":"ws://127.0.0.1:9","on":true}]"#
        // A plist data literal, which the argument domain reads into `servers` as the app saves it.
        let hex = "<" + Data(saved.utf8).map { String(format: "%02x", $0) }.joined() + ">"
        let app = XCUIApplication()
        app.launchArguments = ["-servers", hex, "-pushRelay", "http://127.0.0.1:9"]
        if env["TEXT"] == "large" {
            app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
        }
        app.launch()
        if let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"] {
            var link = URLComponents(string: "wain://connect")!
            link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Worker")]
            app.open(link.url!)
            let add = app.buttons["Add"]
            XCTAssertTrue(add.waitForExistence(timeout: 10), "the link opened no add sheet")
            add.tap()
        }
        let compose = app.buttons.matching(NSPredicate(format: "label == %@ AND identifier == %@", "New task", "newTask")).firstMatch
        XCTAssertTrue(compose.waitForExistence(timeout: 15), "no New task button")
        compose.tap()
        let machine = app.buttons["row.Machine"]
        XCTAssertTrue(machine.waitForExistence(timeout: 10), "no Machine row")
        if env["WAIN_URL"] != nil {
            // Opened once Worker is up, or the menu would list it as down too.
            expectation(for: NSPredicate(format: "label CONTAINS %@", "Worker"), evaluatedWith: machine)
            waitForExpectations(timeout: 30)
        }
        machine.tap()
        // Before the check, so a run that fails it still shows what the menu held.
        snap(app, "machine-menu-offline")
        let down = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Build box")).firstMatch
        XCTAssertTrue(down.waitForExistence(timeout: 10), "Build box isn't in the machine menu")
        XCTAssertFalse(down.isEnabled, "Build box can be picked while it's down")
    }

    /// Kept as an attachment, and written to TEST_RUNNER_SHOTS where set, for the PR.
    private func snap(_ app: XCUIApplication, _ name: String) {
        sleep(1)
        let shot = app.screenshot()
        let file = XCTAttachment(screenshot: shot)
        file.name = name
        file.lifetime = .keepAlways
        add(file)
        if let dir = env["SHOTS"] {
            let suffix = [env["MODE"], env["TEXT"]].compactMap { $0 }.map { "-" + $0 }.joined()
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name)\(suffix).png"))
        }
    }
}
