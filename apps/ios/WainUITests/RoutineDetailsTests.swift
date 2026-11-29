import XCTest

/// A routine opened from the bot's Tasks sheet (#94), against a real server seeded by
/// `scripts/routine_details_seed.py`: a bot with two routines, "Scratch watch" and "Scratch gone".
/// The switch flips without opening one; a refused save keeps the edit; both fields edit and
/// save; an edit survives a list read; the details go back when the routine is deleted; and
/// Delete still works from the row. The host changes the routines when the test writes a file
/// in `WAIN_SIGNAL` (the seed's `watch`): `pause` pauses Scratch watch, `gone` deletes Scratch gone.
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:… TEST_RUNNER_WAIN_TOKEN=… TEST_RUNNER_WAIN_BOT=Snapper TEST_RUNNER_WAIN_SIGNAL=/private/tmp/… xcodebuild test …
final class RoutineDetailsTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testOpenEditSave() throws {
        guard let name = env["WAIN_BOT"], let signal = env["WAIN_SIGNAL"] else { throw XCTSkip("set TEST_RUNNER_WAIN_BOT and _SIGNAL") }
        let app = try connected()
        app.tab("Bots")
        let bot = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 20), "no bot row")
        bot.tap()
        XCTAssertTrue(app.buttons["Tasks"].waitForExistence(timeout: 10))
        app.buttons["Tasks"].tap()
        let open = app.buttons["Open Scratch watch"]
        XCTAssertTrue(open.waitForExistence(timeout: 10), "no routine row")
        let save = app.buttons["Save changes"]
        let discard = app.buttons["Discard"]

        // The switch flips and opens nothing.
        app.switches["Turn off Scratch watch"].tap()
        XCTAssertTrue(app.switches["Turn on Scratch watch"].waitForExistence(timeout: 5), "did not turn off")
        XCTAssertFalse(save.exists, "the switch opened the routine")
        app.switches["Turn on Scratch watch"].tap()
        XCTAssertTrue(app.switches["Turn off Scratch watch"].waitForExistence(timeout: 5), "did not turn back on")
        snap(app, "list")

        open.tap()
        XCTAssertTrue(save.waitForExistence(timeout: 5), "the routine did not open")
        XCTAssertFalse(save.isEnabled, "Save is on with nothing changed")
        XCTAssertFalse(discard.exists, "Discard shows with nothing changed")
        // A fresh install asks for notifications about now, and the alert eats keystrokes.
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow"]
        if allow.waitForExistence(timeout: 3) { allow.tap() }
        snap(app, "details")

        // The other routine's name: the server refuses it, and the edit stays.
        let field = app.textFields["Name"]
        field.tap()
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: "watch".count) + "gone")
        save.tap()
        let refused = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH \"Couldn't save it\"")).firstMatch
        XCTAssertTrue(refused.waitForExistence(timeout: 10), "no error for a taken name")
        XCTAssertEqual(field.value as? String, "Scratch gone", "a refused save dropped the edit")
        XCTAssertTrue(save.isEnabled, "Save is off after a refusal")
        snap(app, "save-refused")
        discard.tap()
        XCTAssertEqual(field.value as? String, "Scratch watch", "Discard did not put the name back")
        XCTAssertFalse(discard.exists, "Discard still shows after discarding")

        field.tap()
        field.typeText(" 2")
        let instructions = app.textViews["Instructions"]
        // Past the end of the one line of text, so the caret lands after it.
        instructions.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.12)).tap()
        sleep(1)
        instructions.typeText(" Also check CI.")
        XCTAssertEqual(instructions.value as? String, "Check the scratch folder for new files. Also check CI.")
        XCTAssertTrue(discard.exists, "no Discard after an edit")
        XCTAssertTrue(save.isEnabled, "Save is off after an edit")

        // A list read while editing: the schedule moves, the edit stays.
        try "pause".write(toFile: "\(signal)/pause", atomically: true, encoding: .utf8)
        let paused = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Paused'")).firstMatch
        XCTAssertTrue(paused.waitForExistence(timeout: 30), "the paused routine never showed through")
        XCTAssertEqual(field.value as? String, "Scratch watch 2", "the name edit was lost on a list read")
        snap(app, "edited")

        save.tap()
        XCTAssertTrue(app.navigationBars["Scratch watch 2"].waitForExistence(timeout: 10), "the save did not land")
        XCTAssertFalse(save.isEnabled, "Save still on after saving")
        XCTAssertFalse(discard.exists, "Discard still shows after saving")
        XCTAssertFalse(refused.exists, "the refusal outlived a save that worked")
        snap(app, "saved")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let renamed = app.buttons["Open Scratch watch 2"]
        XCTAssertTrue(renamed.waitForExistence(timeout: 5), "back did not return to the list")

        // Opened again, it reads back what the server kept.
        renamed.tap()
        XCTAssertTrue(save.waitForExistence(timeout: 5))
        XCTAssertEqual(instructions.value as? String, "Check the scratch folder for new files. Also check CI.", "the instructions did not save")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(renamed.waitForExistence(timeout: 5))

        // A routine deleted while open goes back to the list.
        app.buttons["Open Scratch gone"].tap()
        XCTAssertTrue(save.waitForExistence(timeout: 5))
        try "gone".write(toFile: "\(signal)/gone", atomically: true, encoding: .utf8)
        let back = NSPredicate(format: "exists == false")
        expectation(for: back, evaluatedWith: save)
        waitForExpectations(timeout: 30)
        XCTAssertTrue(renamed.waitForExistence(timeout: 5), "not back on the list")

        // Delete from the long-press menu, as before.
        renamed.press(forDuration: 1.2)
        let delete = app.buttons["Delete routine"]
        XCTAssertTrue(delete.waitForExistence(timeout: 5), "no Delete in the long-press menu")
        delete.tap()
        expectation(for: back, evaluatedWith: renamed)
        waitForExpectations(timeout: 10)
        snap(app, "deleted")
    }

    private func connected() throws -> XCUIApplication {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL and TEST_RUNNER_WAIN_TOKEN")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Test Mac")]
        app.open(link.url!)
        let add = app.buttons["Add"]
        XCTAssertTrue(add.waitForExistence(timeout: 10), "the link opened no add sheet")
        add.tap()
        return app
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
