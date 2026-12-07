import XCTest

/// Runs against two isolated wain-serve homes from scripts/bot_spaces_seed.py.
final class BotSpacesTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testScopedRosterAndPairedBotMove() throws {
        let app = try paired()
        scope(app, "All Spaces")
        let legacy = app.buttons["bot.Legacy: QA"]
        let peer = app.buttons["bot.Paired Engineer"]
        let research = app.buttons["bot.Research"]
        guard peer.waitForExistence(timeout: 20) else {
            snap(app, "iphone-pairing-failure")
            XCTFail(app.debugDescription)
            return
        }
        XCTAssertTrue(legacy.exists)
        XCTAssertTrue(research.exists)
        XCTAssertLessThan(legacy.frame.minY, peer.frame.minY)

        scope(app, "Work")
        XCTAssertTrue(legacy.exists)
        XCTAssertTrue(peer.exists)
        XCTAssertFalse(research.exists)
        peer.press(forDuration: 1)
        app.buttons["Move to space"].tap()
        XCTAssertTrue(app.buttons["Studio"].waitForExistence(timeout: 5))
        snap(app, "iphone-move-to-space")
        app.buttons["Studio"].tap()
        XCTAssertTrue(peer.waitForNonExistence(timeout: 10))
        scope(app, "Studio")
        XCTAssertTrue(peer.waitForExistence(timeout: 5))
        XCTAssertTrue(research.exists)
        XCTAssertTrue(legacy.exists)
        snap(app, "iphone-studio")

        peer.press(forDuration: 1)
        app.buttons["Move to space"].tap()
        app.buttons["No space"].tap()
        scope(app, "Work")
        XCTAssertTrue(peer.waitForExistence(timeout: 10))

        app.buttons["New bot"].tap()
        let picker = app.buttons["newBotSpace"]
        XCTAssertTrue(picker.waitForExistence(timeout: 10))
        picker.tap()
        XCTAssertTrue(app.buttons["Studio"].waitForExistence(timeout: 5))
        app.buttons["Studio"].tap()
        snap(app, "iphone-template-space")
        let add = app.buttons["template.designer"]
        XCTAssertTrue(add.waitForExistence(timeout: 5))
        add.coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.5)).tap()
        XCTAssertTrue(app.buttons["botChip"].waitForExistence(timeout: 20))
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertFalse(app.buttons["bot.Designer"].exists)
        scope(app, "Studio")
        XCTAssertTrue(app.buttons["bot.Designer"].waitForExistence(timeout: 10))

    }

    func testCollapsedRosterFitsAndOpensTheSameBot() throws {
        guard let raw = env["WAIN_COLLAPSE_SLOTS"], let capacity = Int(raw) else {
            throw XCTSkip("set TEST_RUNNER_WAIN_COLLAPSE_SLOTS for the expanded roster fixture")
        }
        let app = try paired()
        scope(app, "Work")
        let toggle = app.buttons["toggleBots"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        if toggle.label == "Expand Bots" { toggle.tap() }
        XCTAssertTrue(app.buttons["bot.Legacy: QA"].exists)
        toggle.tap()
        XCTAssertEqual(toggle.label, "Expand Bots")

        let icons = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'bot.icon.'"))
        let peer = app.buttons["bot.icon.Paired Engineer"]
        XCTAssertTrue(peer.waitForExistence(timeout: 10))
        XCTAssertEqual(icons.count, capacity)
        XCTAssertEqual(icons.firstMatch.label, "Paired Engineer")
        XCTAssertEqual(peer.value as? String, "1 new reply")
        XCTAssertFalse(app.buttons["bot.icon.Research"].exists)
        snap(app, "iphone-collapsed-\(capacity)")

        scope(app, "Studio")
        XCTAssertEqual(toggle.label, "Expand Bots")
        if capacity > 2 { XCTAssertTrue(app.buttons["bot.icon.Research"].exists) }
        XCTAssertFalse(app.buttons["bot.icon.Fixture Bot 1"].exists)
        peer.tap()
        XCTAssertTrue(app.staticTexts["Fixture conversation stays here."].waitForExistence(timeout: 10))
        app.navigationBars.buttons.firstMatch.tap()
        toggle.tap()
        XCTAssertTrue(app.buttons["bot.Research"].exists)
    }

    private func scope(_ app: XCUIApplication, _ name: String) {
        let menu = app.buttons["botSpace"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        menu.tap()
        let option = app.buttons[name].firstMatch
        XCTAssertTrue(option.waitForExistence(timeout: 5))
        option.tap()
    }

    private func paired() throws -> XCUIApplication {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL and TEST_RUNNER_WAIN_TOKEN")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Fixture Mac")]
        app.open(link.url!)
        let addServer = app.buttons["Add"]
        XCTAssertTrue(addServer.waitForExistence(timeout: 10))
        addServer.tap()
        let deny = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Don’t Allow"]
        if deny.waitForExistence(timeout: 3) { deny.tap() }
        app.tab("Bots")
        return app
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = app.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = env["SHOTS"] {
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }
}
