import XCTest

/// The built-in terminal (#271) against a live `wain-serve` seeded by
/// `scripts/terminal_seed.py`, its terminals driven as the agent with `wain terminal`.
/// Each test is one step of the proof run; `WAIN_SHOTS`, a directory, takes a PNG
/// of each board state, prefixed by `WAIN_TAG` (the appearance and text size).
///   TEST_RUNNER_WAIN_URL=ws://… TEST_RUNNER_WAIN_TOKEN=… xcodebuild test …
final class TerminalScreenTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }
    private let task = "Fix the login redirect loop"

    /// The agent ran tests that failed and started a dev server: the chat's rows,
    /// the list, the terminal, the key row, and a localhost link (boards 16 to 18, 21).
    func testTerminalAndKeys() throws {
        let app = try launch()
        openTask(app)
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'test.sh' AND label CONTAINS 'Open'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20), "no row for the agent's command")
        snap(app, "16-transcript")

        app.buttons["Terminals"].firstMatch.tap()
        let dev = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH './dev.sh'")).firstMatch
        XCTAssertTrue(dev.waitForExistence(timeout: 10), "the dev server is not in the list")
        snap(app, "16-list")
        dev.tap()

        XCTAssertTrue(app.buttons["Close terminal"].waitForExistence(timeout: 10), "the terminal did not open")
        sleep(2)
        snap(app, "17-terminal")

        showKeyboard(app)
        snap(app, "19-agent-strip")
        app.descendants(matching: .any)["terminal"].firstMatch.swipeDown()
        sleep(1)

        // The link's row and column are fixed by dev.sh, which clears first.
        let term = app.descendants(matching: .any)["terminal"].firstMatch
        if term.exists {
            let at = term.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 22 + 18 * 7.8, dy: 12 + 3.5 * 15.5))
            at.tap()
            if app.staticTexts["localhost:5173"].waitForExistence(timeout: 10) {
                sleep(1)
                snap(app, "21-local-servers")
            }
        }
    }

    /// The whole run on video: the agent's command landing live, then typing in the key row.
    func testLiveAndTyping() throws {
        let app = try launch()
        openTask(app)
        app.buttons["Terminals"].firstMatch.tap()
        XCTAssertTrue(app.buttons["New terminal"].waitForExistence(timeout: 10))
        app.buttons["New terminal"].tap()
        XCTAssertTrue(app.buttons["Close terminal"].waitForExistence(timeout: 15), "New opened no terminal")
        sleep(2)
        snap(app, "17-new-terminal")
        // The script outside runs the agent's command here once this file appears.
        if let go = env["WAIN_GO_FILE"] { FileManager.default.createFile(atPath: go, contents: nil) }
        sleep(10)
        showKeyboard(app)
        app.typeText("ls -la")
        app.buttons["Left arrow"].tap()
        app.buttons["Left arrow"].tap()
        app.descendants(matching: .any)["Control"].firstMatch.tap()
        app.typeText("e")
        app.typeText(" | head -5\n")
        sleep(3)
        app.buttons["Up arrow"].tap()
        sleep(1)
        app.descendants(matching: .any)["Control"].firstMatch.tap()
        app.typeText("u")
        sleep(1)
        app.typeText("git status\n")
        sleep(3)
        snap(app, "18-typed")
    }

    /// Touch and hold selects; the menu's Add to chat quotes the lines into the task's reply box (board 20).
    func testAddToChat() throws {
        let app = try launch()
        openTask(app)
        app.buttons["Terminals"].firstMatch.tap()
        // The tests ran in the background (#425): under Background terminals.
        let tile = app.buttons["Background terminals"].firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 10), "no Background terminals tile")
        tile.tap()
        let tests = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH './test.sh'")).firstMatch
        XCTAssertTrue(tests.waitForExistence(timeout: 10), "the tests' terminal is not in the list")
        tests.tap()
        XCTAssertTrue(app.buttons["Close terminal"].waitForExistence(timeout: 10))
        sleep(2)
        // Touch and hold raises the keyboard anyway; up first, the rows hold still.
        // A read-only background run has no keyboard to raise.
        if app.buttons["Show keyboard"].isEnabled { showKeyboard(app) }
        let term = app.descendants(matching: .any)["terminal"].firstMatch
        // Cells grow with Dynamic Type, as the terminal's text does.
        let scale = UIFontMetrics(forTextStyle: .body).scaledValue(for: 13).rounded() / 13
        func cell(_ col: Double, _ row: Double) -> XCUICoordinate {
            term.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 22 + col * 7.8 * scale, dy: 12 + row * 15.5 * scale))
        }
        // Row 4 is test.sh's failing file ("src" its first word), under the prompt, a blank line and two
        // passing files. At accessibility sizes the lines wrap and the last six rows show: "Tests" on the third.
        let (word, end, to) = scale > 1.5 ? (cell(2, 2.5), cell(6, 2.5), cell(3, 4.5)) : (cell(4, 4.5), cell(6, 4.5), cell(40, 7.5))
        word.press(forDuration: 1)
        let select = menuItem(app, "Select")
        XCTAssertTrue(select.exists, "touch and hold drew no menu")
        select.tap()
        sleep(1)
        // A pan from the selection's end handle extends it, and lets go onto the menu again.
        end.press(forDuration: 0.3, thenDragTo: to)
        sleep(1)
        let add = menuItem(app, "Add to chat")
        XCTAssertTrue(add.exists, "the selection's menu has no Add to chat")
        XCTAssertFalse(app.menuItems["Paste"].exists, "Paste shows over a selection")
        snap(app, "20-selected")
        add.tap()
        let field = app.textViews["composer"].exists ? app.textViews["composer"] : app.textFields["composer"]
        XCTAssertTrue(field.waitForExistence(timeout: 10), "the chat did not come back")
        let quoted = (field.value as? String) ?? ""
        XCTAssertTrue(quoted.hasPrefix("From ./test.sh:\n```\n"), "the reply box holds \(quoted.debugDescription)")
        sleep(1)
        snap(app, "20-quoted")
    }

    /// A background run that needs a password raises its card in the chat (#425);
    /// Open terminal lands on that run, still the agent's.
    func testNeedsYou() throws {
        let app = try launch()
        openTask(app)
        let card = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'needs your password'")).firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 20), "no needs-you card for the asking background run")
        snap(app, "25-card")
        let open = app.buttons["Open terminal"].firstMatch
        XCTAssertTrue(open.waitForExistence(timeout: 10), "the card has no Open terminal")
        open.tap()
        XCTAssertTrue(app.buttons["Close terminal"].waitForExistence(timeout: 10), "Open terminal did not land on the run")
        let takeover = app.buttons["Take over"].firstMatch
        XCTAssertTrue(takeover.waitForExistence(timeout: 10), "the run's screen has no Take over")
        sleep(2)
        snap(app, "24-needs-you")
    }

    /// Another device drives, so the phone fits its size (decision 2).
    func testAnotherDevice() throws {
        let app = try launch()
        openTask(app)
        app.buttons["Terminals"].firstMatch.tap()
        let dev = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH './dev.sh'")).firstMatch
        XCTAssertTrue(dev.waitForExistence(timeout: 10))
        dev.tap()
        XCTAssertTrue(app.buttons["Close terminal"].waitForExistence(timeout: 10))
        // Opening it here made the phone drive; the desk takes it back once this file appears.
        if let go = env["WAIN_GO_FILE"] { FileManager.default.createFile(atPath: go, contents: nil) }
        sleep(6)
        snap(app, "size-another-device")
    }

    /// Turned on its side, the terminal takes the width back (board 22).
    func testLandscape() throws {
        let app = try launch()
        openTask(app)
        app.buttons["Terminals"].firstMatch.tap()
        let dev = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH './dev.sh'")).firstMatch
        XCTAssertTrue(dev.waitForExistence(timeout: 10))
        dev.tap()
        XCTAssertTrue(app.buttons["Close terminal"].waitForExistence(timeout: 10))
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        sleep(3)
        // XCUITest's own shot of a turned screen comes out garbled; the script outside takes it.
        if let go = env["WAIN_GO_FILE"] { FileManager.default.createFile(atPath: go, contents: nil) }
        sleep(5)
    }

    /// The server goes away under an open terminal: reconnecting, then offline (board 23).
    func testLinkDown() throws {
        let app = try launch()
        openTask(app)
        app.buttons["Terminals"].firstMatch.tap()
        let dev = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH './dev.sh'")).firstMatch
        XCTAssertTrue(dev.waitForExistence(timeout: 10))
        dev.tap()
        XCTAssertTrue(app.buttons["Close terminal"].waitForExistence(timeout: 10))
        if let go = env["WAIN_GO_FILE"] { FileManager.default.createFile(atPath: go, contents: nil) }
        let reconnecting = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Reconnecting to'")).firstMatch
        XCTAssertTrue(reconnecting.waitForExistence(timeout: 30), "no reconnecting banner")
        snap(app, "23-reconnecting")
        let offline = app.staticTexts.matching(NSPredicate(format: "label ENDSWITH 'is offline'")).firstMatch
        XCTAssertTrue(offline.waitForExistence(timeout: 90), "never read as offline")
        snap(app, "23-offline")
    }

    /// Settings → Terminal and its Extra keys page (board 26).
    func testSettings() throws {
        let app = try launch()
        app.buttons["machines"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5))
        app.buttons["Settings"].tap()
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Terminal'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5), "no Terminal row in Settings")
        snap(app, "26-settings-root")
        row.tap()
        XCTAssertTrue(app.staticTexts["Text size"].waitForExistence(timeout: 5))
        snap(app, "26-settings-terminal")
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Extra keys'")).firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Escape"].waitForExistence(timeout: 5))
        snap(app, "26-settings-keys")
        let shiftTab = app.staticTexts["Shift Tab"]
        for _ in 0..<5 where !shiftTab.isHittable { app.swipeUp() }
        XCTAssertTrue(shiftTab.waitForExistence(timeout: 5), "Shift+Tab is not offered")
        snap(app, "26-settings-hidden-keys")
    }

    /// A menu item. Where large text splits the edit menu, Forward opens the rest as a list of buttons.
    private func menuItem(_ app: XCUIApplication, _ name: String) -> XCUIElement {
        let item = app.menuItems[name], listed = app.buttons[name]
        for _ in 0..<3 {
            if item.waitForExistence(timeout: 3) { return item }
            if listed.exists { return listed }
            guard app.buttons["Forward"].exists else { break }
            app.buttons["Forward"].tap()
        }
        return listed.exists ? listed : item
    }

    /// Raises the keyboard and its key row, past the keyboard's own first-run tip.
    private func showKeyboard(_ app: XCUIApplication) {
        app.buttons["Show keyboard"].tap()
        if app.buttons["Continue"].waitForExistence(timeout: 3) { app.buttons["Continue"].tap() }
        XCTAssertTrue(app.buttons["Escape"].waitForExistence(timeout: 10), "no key row over the keyboard")
        sleep(1)
    }

    private func launch() throws -> XCUIApplication {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL and TEST_RUNNER_WAIN_TOKEN")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Studio Mac")]
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()
        sleep(2)
        return app
    }

    private func openTask(_ app: XCUIApplication) {
        app.buttons["Tasks"].firstMatch.tap()
        let row = app.staticTexts[task].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20), "the seeded task is not listed")
        row.tap()
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = app.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        let tag = env["WAIN_TAG"].map { "\($0)-" } ?? ""
        if let dir = env["WAIN_SHOTS"] { try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(tag)\(name).png")) }
    }
}
