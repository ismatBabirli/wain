import XCTest

/// #202 against real servers: New bot's template sheet, Add making the bot and opening its chat on
/// the template's first message, a second Designer numbered, the machine switch, and a machine too
/// old for templates. Each scratch server is its own fresh `wain-serve` home:
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:… TEST_RUNNER_WAIN_TOKEN=… \
///   TEST_RUNNER_WAIN_URL2=… TEST_RUNNER_WAIN_TOKEN2=… \
///   TEST_RUNNER_WAIN_OLD_URL=<scripts/no_templates_proxy.py> TEST_RUNNER_WAIN_OLD_TOKEN=… \
///   xcodebuild test -only-testing:WainUITests/BotTemplateTests …
final class BotTemplateTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testAddFromTemplate() throws {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL and TEST_RUNNER_WAIN_TOKEN")
        }
        let app = launch()
        pair(app, url: url, token: token, name: "Studio")
        app.tab("Bots")
        open(app)
        for id in ["designer", "senior-software-engineer", "product-manager"] {
            XCTAssertTrue(app.buttons["template.\(id)"].exists, "no \(id) card")
        }
        XCTAssertTrue(labelled(app, "On Studio").exists, "the sheet does not name the machine")
        XCTAssertTrue(app.buttons["Start from scratch"].isHittable, "Start from scratch is off the screen")
        snap(app, "sheet")

        // Closing makes nothing.
        app.buttons["Close"].tap()
        XCTAssertTrue(app.buttons["template.designer"].waitForNonExistence(timeout: 5), "Close left the sheet up")
        XCTAssertFalse(app.buttons["bot.Designer"].exists, "Close made a bot")

        open(app)
        add(app, "designer")
        let chip = app.buttons["botChip"]
        XCTAssertTrue(chip.waitForExistence(timeout: 20), "Add opened no chat")
        XCTAssertEqual(chip.label, "Designer")
        let opening = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "I'll map your flows")).firstMatch
        XCTAssertTrue(opening.waitForExistence(timeout: 5), "the chat does not open on the template's first message")
        sleep(1)
        snap(app, "first-chat")

        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.buttons["bot.Designer"].waitForExistence(timeout: 10), "the new bot is not in the list")
        snap(app, "bots-after-add")
        open(app)
        add(app, "designer")
        XCTAssertTrue(chip.waitForExistence(timeout: 20), "the second Add opened no chat")
        wait(chip, "label == %@", "Designer 2", "a second Designer is not Designer 2")

        // The first answer, where a turn may run: the bot's first result, what it saved, the rename offer.
        guard let answer = env["WAIN_ANSWER"] else { return }
        app.reply(answer)
        let offer = app.staticTexts.containing(NSPredicate(format: "label CONTAINS[c] %@", "rename")).firstMatch
        XCTAssertTrue(offer.waitForExistence(timeout: 300), "no rename offer after the first answer")
        sleep(2)
        snap(app, "first-result")
    }

    /// Two machines up: the line under the title is a menu of both, and the pick lands.
    func testMachineSwitch() throws {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], let url2 = env["WAIN_URL2"], let token2 = env["WAIN_TOKEN2"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, _TOKEN, _URL2 and _TOKEN2")
        }
        let app = launch()
        pair(app, url: url, token: token, name: "Studio")
        addServer(app, url: url2, token: token2, name: "Dev server")
        app.tab("Bots")
        open(app)
        let machine = app.buttons["Machine"]
        XCTAssertTrue(machine.waitForExistence(timeout: 10), "no machine menu with two machines up")
        machine.tap()
        let dev = app.buttons["Dev server"]
        XCTAssertTrue(dev.waitForExistence(timeout: 5), "the menu does not list the second machine")
        snap(app, "machine-menu")
        dev.tap()
        wait(machine, "value == %@", "Dev server", "the pick did not land")
        snap(app, "machine-picked")
    }

    /// A machine from before templates: the cards show, Add is off and the line says why.
    func testOldMachine() throws {
        guard let url = env["WAIN_OLD_URL"], let token = env["WAIN_OLD_TOKEN"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_OLD_URL and TEST_RUNNER_WAIN_OLD_TOKEN")
        }
        let app = launch()
        pair(app, url: url, token: token, name: "Old box")
        app.tab("Bots")
        open(app)
        XCTAssertTrue(labelled(app, "Old box needs a Wain update to add template bots.").waitForExistence(timeout: 5),
                      "the sheet does not say the machine needs an update")
        add(app, "designer")
        sleep(2)
        XCTAssertFalse(app.buttons["botChip"].exists, "Add made a bot on a machine from before templates")
        XCTAssertTrue(app.buttons["Start from scratch"].isEnabled, "Start from scratch is off")
        snap(app, "old-machine")
    }

    /// The bar's +, not the empty Bots tab's button of the same name.
    private func open(_ app: XCUIApplication) {
        let newBot = app.navigationBars.buttons["New bot"]
        XCTAssertTrue(newBot.waitForExistence(timeout: 20), "no New bot button")
        newBot.tap()
        XCTAssertTrue(app.buttons["template.designer"].waitForExistence(timeout: 5), "New bot opened no template sheet")
        sleep(1)
    }

    /// Add sits at the card's trailing edge; the card reads as one item, so it is tapped there.
    private func add(_ app: XCUIApplication, _ id: String) {
        app.buttons["template.\(id)"].coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.5)).tap()
    }

    /// The machine line reads as one element, whatever SwiftUI makes its type.
    private func labelled(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    private func wait(_ element: XCUIElement, _ format: String, _ value: String, _ message: String) {
        let done = XCTNSPredicateExpectation(predicate: NSPredicate(format: format, value), object: element)
        XCTAssertEqual(XCTWaiter().wait(for: [done], timeout: 10), .completed, message)
    }

    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        return app
    }

    /// Pairs through the link a QR carries, then turns down the alerts prompt a fresh install raises.
    private func pair(_ app: XCUIApplication, url: String, token: String, name: String) {
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: name)]
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()
        let deny = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Don’t Allow"]
        if deny.waitForExistence(timeout: 5) { deny.tap() }
        sleep(2)
    }

    /// Typed in, not a second link: opening one relaunches the app, which drops the first server.
    private func addServer(_ app: XCUIApplication, url: String, token: String, name: String) {
        app.buttons["machines"].firstMatch.tap()
        app.buttons["Settings"].tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5), "Machines opened no Settings")
        sleep(1)
        app.buttons["Add server"].tap()
        XCTAssertTrue(app.textFields["Address"].waitForExistence(timeout: 5), "Add server opened no sheet")
        for (field, text) in [("Address", url), ("Token", token), ("Name", name)] {
            app.textFields[field].tap()
            app.textFields[field].typeText(text)
        }
        app.buttons["Add"].tap()
        XCTAssertTrue(app.staticTexts[name].waitForExistence(timeout: 10), "the second server was not added")
        sleep(3)
        app.buttons["Done"].tap()
        sleep(1)
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
