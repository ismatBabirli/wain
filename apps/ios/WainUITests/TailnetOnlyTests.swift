import XCTest

/// #312: a machine added by its Tailscale address, out of reach, says on the Machines
/// sheet that only Tailscale reaches it. Needs no server: the address never answers.
///   [TEST_RUNNER_SHOTS=<dir>] [TEST_RUNNER_MODE=dark] [TEST_RUNNER_AX=1]
///   xcodebuild test … -only-testing:WainUITests/TailnetOnlyTests
final class TailnetOnlyTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testATailnetMachineOutOfReachSaysTailscale() throws {
        let saved = #"[{"id":"4C6C8E1E-1A2B-4C3D-9E8F-0A1B2C3D4E5F","name":"Dev server","url":"wss://dev-server.tail1a2b.ts.net","on":true}]"#
        // A plist data literal, which the argument domain reads into `servers` as the app saves it.
        let hex = "<" + Data(saved.utf8).map { String(format: "%02x", $0) }.joined() + ">"
        let app = XCUIApplication()
        app.launchArguments = ["-servers", hex]
        app.launch()
        let machines = app.buttons["machines"].firstMatch
        XCTAssertTrue(machines.waitForExistence(timeout: 15), "no Machines button")
        machines.tap()
        let line = app.staticTexts["Only reachable over Tailscale. Turn Tailscale on here and it connects."]
        XCTAssertTrue(line.waitForExistence(timeout: 30), "the Tailscale-only line never showed")
        snap(app, "tailnet-only")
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
            let mode = (env["MODE"].map { "-" + $0 } ?? "") + (env["AX"] == "1" ? "-ax3" : "")
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name)\(mode).png"))
        }
    }
}
