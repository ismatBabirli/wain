import XCTest

/// #196 against a real server seeded by `scripts/bot_groups_seed.py`: the desktop's groups on
/// the Bots tab, collapse with its roll-up, Move to group, New group…, Remove from group, a
/// header's menu, and the chat's ··· menu. Chatale AI's Manager is asked a question first
/// (the seed script says how), so its group reads "Needs you".
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:47196 TEST_RUNNER_WAIN_TOKEN=… [TEST_RUNNER_SHOTS=<dir>] xcodebuild test … -only-testing:WainUITests/BotGroupsTests
final class BotGroupsTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testGroupsOnTheBotsTab() throws {
        let app = try paired()
        let wain = header(app, "Wain ADE"), chatale = header(app, "Chatale AI"), jango = header(app, "Jango AI")
        XCTAssertTrue(wain.waitForExistence(timeout: 20), "no Wain ADE header")

        // Browse: ungrouped first, then each group in the desktop's order, rows by their short names.
        let research = bot(app, "Research")
        XCTAssertLessThan(research.frame.minY, wain.frame.minY, "an ungrouped bot is not above the groups")
        XCTAssertLessThan(wain.frame.minY, chatale.frame.minY)
        XCTAssertLessThan(chatale.frame.minY, jango.frame.minY)
        XCTAssertTrue(app.staticTexts["Senior Engineer"].exists, "a grouped row keeps its group's name")
        XCTAssertFalse(app.staticTexts["Wain ADE: Senior Engineer"].exists)
        snap(app, "1-browse")

        // Scroll: the group's header stays at the top while its bots go by. A held drag, so it stops where let go.
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8))
        from.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25)),
                   withVelocity: .slow, thenHoldForDuration: 0.5)
        snap(app, "7-scroll")
        app.swipeUp()
        XCTAssertTrue(app.staticTexts["Infra: Engineer"].waitForExistence(timeout: 5), "Infra's engineers lost their whole names")
        XCTAssertTrue(app.staticTexts["Infra Engineer"].exists)
        snap(app, "7-scroll-end")
        app.swipeDown(velocity: .fast)
        app.swipeDown(velocity: .fast)

        // Collapse: each roll-up on its own.
        wain.tap()
        XCTAssertTrue(waitGone(bot(app, "Wain ADE: Manager")), "Wain ADE did not collapse")
        XCTAssertEqual(wain.value as? String, "collapsed, unread")
        chatale.tap()
        XCTAssertTrue(app.staticTexts["Needs you"].waitForExistence(timeout: 5))
        XCTAssertEqual(chatale.value as? String, "collapsed, needs you")
        snap(app, "2-collapse")

        // Manage a group: a header's long press, on a closed group.
        chatale.press(forDuration: 1)
        XCTAssertTrue(app.buttons["Rename group…"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Expand"].exists)
        XCTAssertTrue(app.buttons["Ungroup"].exists)
        snap(app, "6-manage")
        app.buttons["Expand"].tap()
        XCTAssertTrue(bot(app, "Chatale AI: Engineer").waitForExistence(timeout: 5), "Expand did not open Chatale AI")
        wain.tap()
        XCTAssertTrue(bot(app, "Wain ADE: Manager").waitForExistence(timeout: 5), "Wain ADE did not open")

        // Move a bot: the row's long press, Move to group ▸ Jango AI.
        let engineer = bot(app, "Chatale AI: Engineer")
        engineer.press(forDuration: 1)
        XCTAssertTrue(app.buttons["Move to group"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Remove from group"].exists)
        snap(app, "3-move-actions")
        app.buttons["Move to group"].tap()
        XCTAssertTrue(item(app, "Jango AI").waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["New group…"].exists)
        snap(app, "3-move-groups")
        item(app, "Jango AI").tap()
        XCTAssertTrue(waitBelow(engineer, jango), "the bot did not move into Jango AI")

        // Create a group: a duplicate is refused, then QA files the bot.
        engineer.press(forDuration: 1)
        app.buttons["Move to group"].tap()
        app.buttons["New group…"].tap()
        let field = app.textFields["groupName"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        // A fresh simulator's keyboard tip, which would sit over the proof.
        let tip = app.buttons["Continue"]
        if tip.waitForExistence(timeout: 2) { tip.tap() }
        field.typeText("chatale ai")
        XCTAssertTrue(app.staticTexts["A group with that name already exists."].waitForExistence(timeout: 2))
        XCTAssertFalse(app.buttons["Create"].isEnabled)
        snap(app, "4-create-duplicate")
        field.clearText()
        field.typeText("QA")
        snap(app, "4-create")
        app.buttons["Create"].tap()
        let qa = header(app, "QA")
        XCTAssertTrue(qa.waitForExistence(timeout: 5), "no QA group")
        XCTAssertTrue(waitBelow(engineer, qa))
        snap(app, "4-create-moved")

        // Remove from group: back to the ungrouped run, above every header.
        engineer.press(forDuration: 1)
        app.buttons["Remove from group"].tap()
        XCTAssertTrue(waitGone(qa), "QA outlived its only bot")
        XCTAssertLessThan(engineer.frame.minY, wain.frame.minY, "Remove from group left the bot under a header")

        // Move from chat: its ··· menu.
        bot(app, "Jango AI: Engineer").tap()
        let more = app.buttons["More"]
        XCTAssertTrue(more.waitForExistence(timeout: 10), "the bot chat has no ··· menu")
        more.tap()
        XCTAssertTrue(app.buttons["Move to group"].waitForExistence(timeout: 5))
        snap(app, "5-chat-menu")
        app.buttons["Move to group"].tap()
        XCTAssertTrue(item(app, "Wain ADE").waitForExistence(timeout: 5))
        item(app, "Wain ADE").tap()
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(waitBelow(bot(app, "Jango AI: Engineer"), wain), "the chat's move did not land in Wain ADE")
        // Put the two moved bots back, so a second run starts from the seed.
        restore(app, "Jango AI: Engineer", to: "Jango AI")
        restore(app, "Chatale AI: Engineer", to: "Chatale AI")
    }

    /// The flat roster a server with no groups still draws (`bot_groups_seed.py --flat`).
    func testFlatWithNoGroups() throws {
        let app = try paired()
        XCTAssertTrue(bot(app, "Research").waitForExistence(timeout: 20))
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'botGroup.'")).firstMatch.exists)
        snap(app, "8-flat")
    }

    /// A server from before groups: Move to group says why it can't, in the desktop's words.
    func testOldServerSaysWhy() throws {
        let app = try paired()
        let research = bot(app, "Research")
        XCTAssertTrue(research.waitForExistence(timeout: 20))
        research.press(forDuration: 1)
        app.buttons["Move to group"].tap()
        XCTAssertTrue(app.staticTexts["Update Test Mac to group its bots"].waitForExistence(timeout: 5)
            || app.buttons["Update Test Mac to group its bots"].exists)
        snap(app, "9-old-server")
    }

    private func paired() throws -> XCUIApplication {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL and TEST_RUNNER_WAIN_TOKEN")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Test Mac")]
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()
        let deny = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Don’t Allow"]
        if deny.waitForExistence(timeout: 3) { deny.tap() }
        app.tab("Bots")
        // Collapse outlives a launch, on purpose: open what an earlier run left closed.
        if header(app, "Wain ADE").waitForExistence(timeout: 20) {
            for name in ["Wain ADE", "Chatale AI", "Jango AI"] where (header(app, name).value as? String)?.hasPrefix("collapsed") == true {
                header(app, name).tap()
            }
        }
        return app
    }

    private func restore(_ app: XCUIApplication, _ name: String, to group: String) {
        if !bot(app, name).isHittable { app.swipeDown(velocity: .fast) }
        bot(app, name).press(forDuration: 1)
        app.buttons["Move to group"].tap()
        XCTAssertTrue(item(app, group).waitForExistence(timeout: 5))
        item(app, group).tap()
        XCTAssertTrue(waitBelow(bot(app, name), header(app, group)))
    }

    /// A menu's item, never the group header that shares its label.
    private func item(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label == %@ AND NOT (identifier BEGINSWITH 'botGroup.')", label)).firstMatch
    }

    private func header(_ app: XCUIApplication, _ name: String) -> XCUIElement { app.buttons["botGroup.\(name)"] }
    private func bot(_ app: XCUIApplication, _ name: String) -> XCUIElement { app.buttons["bot.\(name)"] }

    private func waitGone(_ e: XCUIElement) -> Bool {
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: e)
        return XCTWaiter.wait(for: [gone], timeout: 5) == .completed
    }

    private func waitBelow(_ row: XCUIElement, _ head: XCUIElement) -> Bool {
        for _ in 0..<20 {
            if row.exists, head.exists, row.frame.minY > head.frame.minY { return true }
            usleep(250_000)
        }
        return false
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
            let mode = env["MODE"].map { "-" + $0 } ?? ""
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name)\(mode).png"))
        }
    }
}
