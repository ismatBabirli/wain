import XCTest

/// Bots on Cloud on the iPhone (#258): Designer on its own machine in the Bots tab, its chat's
/// routine prompts and Cloud's lines, then its deletion lines; Settings → Cloud's Bots section
/// before and after a deletion; the delete confirm; the template sheet and New bot with Cloud
/// picked, and a bot made on Cloud. Runs against scratch servers and a stand-in site:
/// `TEST=CloudBotsTests cloud-proof/proof.sh ios light|dark [large]`. Skipped without them.
final class CloudBotsTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }
    /// seed.py's id for Designer's chat.
    private let chat = "d3519000-0000-4000-8000-000000000001"
    private let deletes = "Plorigo has no Cloud plan or credit. Designer's Cloud machine will be deleted on 31 Jan."
    private let deleted = "Designer's Cloud machine was deleted on 31 Jan: Plorigo had no Cloud plan or credit for 30 days."

    func testBotsOnCloud() throws {
        var app = try paired()
        if env["TEXT"] == "large" { return largestText(app) }

        app.tab("Bots")
        let row = app.buttons["bot.Designer"]
        XCTAssertTrue(row.waitForExistence(timeout: 40), "Designer's Cloud machine never listed its bot")
        XCTAssertTrue(waitFor { row.label.contains("On Cloud") }, "no cloud glyph after Designer's name")
        snap(app, "bots-tab")

        row.tap()
        XCTAssertTrue(text(app, "Waiting for a free Cloud machine").waitForExistence(timeout: 30), "no waiting line")
        XCTAssertTrue(text(app, "Skipped: Plorigo is out of Cloud time.").exists, "no skipped line")
        XCTAssertTrue(text(app, "Plorigo is on Free. Bots on Cloud need Plus or Pro.").exists, "no plan line")
        // A combined row is listed beside its own text, so count rows by where they sit.
        let prompts = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Morning check · routine'"))
        XCTAssertEqual(Set(prompts.allElementsBoundByIndex.map { Int($0.frame.minY) }).count, 3, "each run's prompt draws once")
        XCTAssertTrue(text(app, "Cloud · Plorigo").waitForExistence(timeout: 20), "the header doesn't name the payer")
        snap(app, "chat-three-lines")

        // The machine posts the deletion warning; then the site deletes it, and its line comes from the listing.
        // A held transcript isn't read again on reopening, so a fresh launch reads what the machine wrote.
        append(["type": "notice", "text": deletes, "model": NSNull()])
        scenario(["phases": ["b1": "deleted"], "botLine": ["kind": "deleted", "text": deleted]])
        app.terminate()
        app = try paired(fresh: false)
        app.tab("Bots")
        XCTAssertTrue(app.buttons["bot.Designer"].waitForExistence(timeout: 40), "Designer never listed after a relaunch")
        app.buttons["bot.Designer"].tap()
        XCTAssertTrue(text(app, deletes).waitForExistence(timeout: 30), "no deletion warning")
        XCTAssertTrue(text(app, deleted).waitForExistence(timeout: 30), "no deleted line")
        XCTAssertTrue(text(app, "No Cloud machine").exists, "the header still names a machine")
        app.swipeUp()
        snap(app, "chat-deletion-lines")
        scenario([:])
        back(app)

        // Delete asks first, and says the machine goes too.
        app.buttons["bot.Designer"].press(forDuration: 1)
        XCTAssertTrue(app.buttons["Delete bot…"].waitForExistence(timeout: 5), "no Delete bot… in the menu")
        app.buttons["Delete bot…"].tap()
        XCTAssertTrue(text(app, "Delete Designer?").waitForExistence(timeout: 5), "no confirm")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ENDSWITH 'Its Cloud machine and everything on it go too.'")).firstMatch.exists,
                      "the confirm doesn't say the machine goes")
        snap(app, "delete-confirm")
        // Off the popover iOS 26 draws it in.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.75)).tap()
        XCTAssertTrue(app.buttons["bot.Designer"].waitForExistence(timeout: 5), "dismissing deleted the bot")

        settingsCloud(app)
        XCTAssertTrue(text(app, "Default size for bots").waitForExistence(timeout: 30), "no Bots section")
        XCTAssertTrue(text(app, "December").exists, "no month")
        snap(app, "settings-bots")
        let lapse: [(String, [String: Any])] = [
            ("settings-bots-deletes", ["since": "2027-01-01T00:00:00.000Z", "orgBots": [designer(phase: "paused", line: ["kind": "deletes", "text": deletes])]]),
            ("settings-bots-deleted", ["since": "2027-02-01T00:00:00.000Z", "orgBots": [designer(phase: "deleted", line: ["kind": "deleted", "text": deleted])]]),
        ]
        for (name, state) in lapse {
            scenario(state)
            back(app)
            app.buttons["Cloud"].firstMatch.tap()
            let line = name.hasSuffix("deleted") ? deleted : deletes
            XCTAssertTrue(text(app, line).waitForExistence(timeout: 30), "no \(name) line")
            snap(app, name)
        }
        scenario([:])
        app.swipeDown(velocity: .fast)
        app.buttons["Done"].firstMatch.tapIfThere()

        // The template sheet with Cloud picked.
        newBot(app)
        app.buttons["Machine"].tap()
        let cloud = menuItem(app, "Cloud")
        XCTAssertTrue(cloud.waitForExistence(timeout: 20), "no Cloud in the template sheet's machine menu")
        cloud.tap()
        XCTAssertTrue(waitFor { app.buttons["Machine"].value as? String == "On Cloud · Plorigo · 4 vCPU · 8 GB" },
                      "the machine row doesn't read On Cloud · Plorigo · 4 vCPU · 8 GB")
        snap(app, "template-cloud")

        // New bot from scratch, Cloud picked, then made.
        app.buttons["Start from scratch"].tap()
        let field = app.textFields["Bot name"]
        XCTAssertTrue(field.waitForExistence(timeout: 10), "no name field")
        field.tap()
        field.typeText("Reviewer\n")
        app.buttons["Runs on"].tap()
        menuItem(app, "Cloud").tap()
        XCTAssertTrue(app.buttons["Organization"].waitForExistence(timeout: 10), "no Organization pick on Cloud")
        XCTAssertEqual(app.buttons["Organization"].value as? String, "Plorigo")
        XCTAssertEqual(app.buttons["Size"].value as? String, "4 vCPU · 8 GB")
        snap(app, "new-bot-cloud")
        app.buttons["Organization"].tap()
        XCTAssertFalse(menuItem(app, "Chatale AI").isEnabled, "a Free org can pay for a bot on Cloud")
        snap(app, "new-bot-orgs")
        menuItem(app, "Plorigo").tap()
        app.navigationBars.buttons["Create"].tap()
        XCTAssertTrue(text(app, "Reviewer").waitForExistence(timeout: 120), "the bot on Cloud's chat never opened")
        snap(app, "new-bot-started")
    }

    /// The largest-text board: New bot scrolled to its Cloud, Organization and Size rows.
    private func largestText(_ app: XCUIApplication) {
        app.tab("Bots")
        XCTAssertTrue(app.buttons["bot.Designer"].waitForExistence(timeout: 40), "Designer never listed")
        newBot(app)
        let scratch = app.buttons["Start from scratch"]
        for _ in 0..<4 where !scratch.isHittable { app.swipeUp() }
        scratch.tap()
        let runsOn = app.buttons["Runs on"]
        for _ in 0..<8 where !runsOn.isHittable { app.swipeUp() }
        runsOn.tap()
        menuItem(app, "Cloud").tap()
        let size = app.buttons["Size"]
        XCTAssertTrue(size.waitForExistence(timeout: 10), "no Size pick on Cloud")
        for _ in 0..<6 where !size.isHittable { app.swipeUp() }
        app.swipeUp()
        snap(app, "largest-text")
    }

    // MARK: Steps

    private func designer(phase: String, line: [String: String]) -> [String: Any] {
        ["id": "b1", "name": "Designer", "avatar": ["shape": "round", "hue": 80], "size": "4cpu-8gb", "phase": phase,
         "pausedFor": phase == "paused" ? "no_credit" : NSNull(), "line": line, "seconds": 0, "cents": 0, "mine": true]
    }

    private func paired(fresh: Bool = true) throws -> XCUIApplication {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], env["CLOUD_SCENARIO"] != nil, env["PROOF"] != nil else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, TEST_RUNNER_WAIN_TOKEN, TEST_RUNNER_CLOUD_SCENARIO and TEST_RUNNER_PROOF")
        }
        if fresh { scenario([:]) }
        XCUIDevice.shared.appearance = env["MODE"] == "dark" ? .dark : .light
        let app = XCUIApplication()
        // No relay: the simulator's token must not reach wainhq.com.
        app.launchArguments = ["-servers", "", "-pushRelay", "http://127.0.0.1:9"]
        if env["TEXT"] == "large" {
            app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
        }
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "MacBook Pro")]
        app.open(link.url!)
        let add = app.buttons["Add"]
        XCTAssertTrue(add.waitForExistence(timeout: 10), "the link opened no add sheet")
        add.tap()
        let deny = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"]
        if deny.waitForExistence(timeout: 3) { deny.tap() }
        return app
    }

    private func newBot(_ app: XCUIApplication) {
        let button = app.navigationBars.buttons["New bot"]
        XCTAssertTrue(button.waitForExistence(timeout: 20), "no New bot button")
        button.tap()
        XCTAssertTrue(app.buttons["template.designer"].waitForExistence(timeout: 10), "New bot opened no template sheet")
    }

    private func settingsCloud(_ app: XCUIApplication) {
        let machines = app.buttons["machines"].firstMatch
        XCTAssertTrue(machines.waitForExistence(timeout: 20), "no machines button")
        machines.tap()
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5), "no Settings in the machines sheet")
        app.buttons["Settings"].tap()
        let row = app.buttons["Cloud"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20), "Settings has no Cloud row")
        row.tap()
    }

    private func back(_ app: XCUIApplication) {
        app.navigationBars.buttons.element(boundBy: 0).tap()
        sleep(1)
    }

    /// One more line in Designer's log, numbered after the seed's, as its machine would write it.
    private func append(_ payload: [String: Any]) {
        guard let root = env["PROOF"] else { return }
        let path = "\(root)/homes/b1/sessions/\(chat).jsonl"
        let line: [String: Any] = ["id": UUID().uuidString.lowercased(), "sessionId": chat, "harness": "claude_code", "seq": 99,
                                   "ts": ISO8601DateFormatter().string(from: .now), "turnId": NSNull(), "subagent": NSNull(), "payload": payload]
        guard var data = try? JSONSerialization.data(withJSONObject: line), let file = FileHandle(forWritingAtPath: path) else {
            return XCTFail("can't append to \(path)")
        }
        data.append(0x0A)
        file.seekToEndOfFile()
        file.write(data)
        try? file.close()
    }

    private func text(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    private func waitFor(_ timeout: TimeInterval = 20, _ check: () -> Bool) -> Bool {
        let until = Date.now.addingTimeInterval(timeout)
        while Date.now < until {
            if check() { return true }
            usleep(300_000)
        }
        return check()
    }

    /// A menu row by the start of its label, a button or a toggle.
    private func menuItem(_ app: XCUIApplication, _ start: String) -> XCUIElement {
        let kinds = [XCUIElement.ElementType.button, .switch].map(\.rawValue)
        return app.descendants(matching: .any)
            .matching(NSPredicate(format: "elementType IN %@ AND label BEGINSWITH %@", kinds, start)).firstMatch
    }

    /// The stand-in site reads this file on every request.
    private func scenario(_ state: [String: Any]) {
        guard let path = env["CLOUD_SCENARIO"], let data = try? JSONSerialization.data(withJSONObject: state) else { return }
        try? data.write(to: URL(fileURLWithPath: path))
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
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("bots-\(name)\(suffix).png"))
        }
    }
}

private extension XCUIElement {
    func tapIfThere() { if exists && isHittable { tap() } }
}
