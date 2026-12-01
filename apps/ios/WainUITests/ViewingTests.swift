import XCTest

/// #121: the chat on screen is told to its server (`set_viewing`), which holds that chat's push.
/// A second socket asks the server `viewed_elsewhere` at each step, the lease its push checks.
/// Any server with a bot does; `scripts/stale_socket_seed.py`'s, straight on its port:
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:47301 TEST_RUNNER_WAIN_TOKEN=… TEST_RUNNER_WAIN_BOT=Ops
///   TEST_RUNNER_WAIN_SESSION=<its chat's id> xcodebuild test -only-testing:WainUITests/ViewingTests
@MainActor
final class ViewingTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }
    private var probe: URLSessionWebSocketTask?
    private var nextId = 1

    func testChatOnScreenHoldsItsPush() async throws {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], let name = env["WAIN_BOT"], let session = env["WAIN_SESSION"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, _TOKEN, _BOT and _SESSION")
        }
        try await openProbe(url, token)
        let app = XCUIApplication()
        app.launchArguments = ["-servers", "", "-notify.allow", "<false/>"]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Test Mac")]
        app.open(link.url!)
        let open = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if open.waitForExistence(timeout: 3) { open.tap() }
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()
        let bot = app.buttons["bot.\(name)"]
        // The tab bar takes no tap while the add sheet is still going down.
        for _ in 0..<15 where !bot.exists {
            app.tabBars.buttons["Bots"].tap()
            _ = bot.waitForExistence(timeout: 2)
        }
        XCTAssertTrue(bot.exists, "no bot row")
        try await viewed(session, false, "nothing open yet")

        bot.tap()
        try await viewed(session, true, "the chat open in the front")
        snap(app, "1-chat-open")

        // Past the server's 60s lease: the 20s renewal holds it.
        try await Task.sleep(for: .seconds(65))
        try await viewed(session, true, "the lease lapsed while the chat stayed open")

        app.navigationBars.buttons.element(boundBy: 0).tap()
        try await viewed(session, false, "back on the list")
        snap(app, "2-list")

        bot.tap()
        try await viewed(session, true, "the chat opened again")
        XCUIDevice.shared.press(.home)
        try await viewed(session, false, "the app in the background")

        app.activate()
        try await viewed(session, true, "back in the front, still on the chat")
        snap(app, "3-back")
    }

    /// The server's word on whether another connection shows `session`, waited on until it is `want`.
    private func viewed(_ session: String, _ want: Bool, _ step: String) async throws {
        var now: Bool?
        for _ in 0..<16 {
            now = try await ask("viewed_elsewhere", ["sessionId": session]) as? Bool
            if now == want { return }
            try await Task.sleep(for: .milliseconds(500))
        }
        XCTFail("\(step): viewed_elsewhere is \(now.map(String.init) ?? "nil"), wanted \(want)")
    }

    private func openProbe(_ url: String, _ token: String) async throws {
        let t = URLSession.shared.webSocketTask(with: URL(string: url)!)
        t.resume()
        let hello = try JSONSerialization.data(withJSONObject: ["v": 1, "token": token])
        try await t.send(.string(String(decoding: hello, as: UTF8.self)))
        _ = try await t.receive()
        probe = t
    }

    /// One call on the probe socket, skipping the events the server streams beside its replies.
    private func ask(_ cmd: String, _ args: [String: Any]) async throws -> Any? {
        guard let probe else { throw XCTSkip("no probe") }
        let id = nextId
        nextId += 1
        let frame = try JSONSerialization.data(withJSONObject: ["id": id, "cmd": cmd, "args": args])
        try await probe.send(.string(String(decoding: frame, as: UTF8.self)))
        while true {
            guard case .string(let text) = try await probe.receive(),
                  let reply = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
                  reply["id"] as? Int == id else { continue }
            if let err = reply["err"] { throw NSError(domain: "wain", code: 0, userInfo: [NSLocalizedDescriptionKey: "\(err)"]) }
            return reply["ok"]
        }
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
