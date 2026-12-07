import XCTest

/// Runs against two isolated wain-serve homes from scripts/bot_spaces_seed.py.
final class BotSpacesTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testScopedRosterAndPairedBotMove() throws {
        let app = try paired()
        scope(app, "All Spaces")
        let toggle = app.buttons["toggleBots"]
        if toggle.label == "Expand Bots" { toggle.tap() }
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
        snap(app, "iphone-all-spaces")

        scope(app, "Work")
        XCTAssertFalse(legacy.exists)
        XCTAssertTrue(peer.exists)
        XCTAssertFalse(research.exists)
        snap(app, "iphone-work")
        toggle.tap()
        XCTAssertTrue(app.buttons["bot.icon.Paired Engineer"].exists)
        XCTAssertFalse(app.buttons["bot.icon.Legacy: QA"].exists)
        XCTAssertFalse(app.buttons["bot.icon.Research"].exists)
        snap(app, "iphone-work-collapsed")
        scope(app, "Studio")
        XCTAssertTrue(app.buttons["bot.icon.Research"].exists)
        XCTAssertFalse(app.buttons["bot.icon.Paired Engineer"].exists)
        XCTAssertFalse(app.buttons["bot.icon.Legacy: QA"].exists)
        scope(app, "Work")
        toggle.tap()
        peer.press(forDuration: 1)
        app.buttons["Move to space"].tap()
        app.buttons["No space"].tap()
        XCTAssertTrue(peer.waitForNonExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["No bots in this space"].exists)
        toggle.tap()
        XCTAssertFalse(app.buttons["bot.icon.Paired Engineer"].exists)
        XCTAssertTrue(app.staticTexts["No bots in this space"].exists)
        snap(app, "iphone-cleared-collapsed")
        scope(app, "All Spaces")
        for name in ["Legacy: QA", "Paired Engineer", "Research"] {
            XCTAssertTrue(app.buttons["bot.icon.\(name)"].exists)
        }
        snap(app, "iphone-all-spaces-collapsed")
        toggle.tap()
        XCTAssertTrue(peer.waitForExistence(timeout: 10))
        peer.press(forDuration: 1)
        app.buttons["Move to space"].tap()
        app.buttons["Studio"].tap()
        scope(app, "Studio")
        XCTAssertTrue(peer.waitForExistence(timeout: 10))
        XCTAssertTrue(research.exists)
        XCTAssertFalse(legacy.exists)

        scope(app, "Work")
        app.navigationBars.buttons["plus"].tap()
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
        XCTAssertFalse(app.buttons["bot.Legacy: QA"].exists)
        toggle.tap()
        XCTAssertEqual(toggle.label, "Expand Bots")

        let icons = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'bot.icon.'"))
        let peer = app.buttons["bot.icon.Paired Engineer"]
        XCTAssertTrue(peer.waitForExistence(timeout: 10))
        XCTAssertEqual(icons.count, capacity)
        XCTAssertEqual(icons.firstMatch.label, "Paired Engineer")
        let unread = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "1 new reply"), object: peer)
        XCTAssertEqual(XCTWaiter.wait(for: [unread], timeout: 10), .completed)
        XCTAssertFalse(app.buttons["bot.icon.Research"].exists)
        XCTAssertFalse(app.buttons["bot.icon.Legacy: QA"].exists)
        snap(app, "iphone-collapsed-\(capacity)")

        let visibleNames = icons.allElementsBoundByIndex.map(\.label)
        let showNames = app.buttons["Show names"]
        showNames.tap()
        XCTAssertTrue(app.staticTexts["Bot names"].waitForExistence(timeout: 5))
        let names = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'bot.name.'"))
        XCTAssertEqual(names.allElementsBoundByIndex.map(\.label), visibleNames)
        XCTAssertEqual(names.matching(identifier: "bot.name.Paired Engineer").firstMatch.value as? String, "1 new reply")
        snap(app, "iphone-bot-names")
        app.buttons["Done"].tap()
        XCTAssertTrue(showNames.waitForExistence(timeout: 5))

        scope(app, "Studio")
        XCTAssertEqual(toggle.label, "Expand Bots")
        XCTAssertTrue(app.buttons["bot.icon.Research"].exists)
        XCTAssertFalse(peer.exists)
        XCTAssertFalse(app.buttons["bot.icon.Fixture Bot 1"].exists)
        scope(app, "Work")
        peer.tap()
        XCTAssertTrue(app.staticTexts["Fixture conversation stays here."].waitForExistence(timeout: 10))
        app.navigationBars.buttons.firstMatch.tap()
        toggle.tap()
        XCTAssertTrue(app.buttons["bot.Paired Engineer"].exists)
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
