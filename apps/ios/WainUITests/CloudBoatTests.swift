import XCTest

/// The reader's own Boat on the iPhone (#260), a screenshot of each "Cloud 7 · Your own Boat"
/// board: New task with Your Boat picked and the machine menu open, then Settings → Cloud's Boat
/// row connected with its menu open, not connected, and with its key refused. Runs against the
/// scratch servers and stand-in site of `cloud-proof/proof.sh`, with `PROOF_TEST=CloudBoatTests`.
/// Skipped without them.
final class CloudBoatTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testCloudBoat() throws {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], env["CLOUD_SCENARIO"] != nil else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, TEST_RUNNER_WAIN_TOKEN and TEST_RUNNER_CLOUD_SCENARIO")
        }
        let large = env["TEXT"] == "large"
        // The Boat is read when Cloud is, so it is connected before the app first asks.
        scenario(large ? [:] : ["boat": "connected"])
        let app = launch(url, token)

        if large {
            openCloud(app)
            boatRow(app, "Not connected")
            // As drawn: the row's two actions and the line under them on screen.
            let last = app.buttons["Use an API key"]
            for _ in 0..<4 where !(last.exists && last.isHittable) { app.swipeUp(velocity: .slow) }
            app.swipeUp(velocity: .slow)
            snap(app, "boat-largest")
            return
        }

        // New task: Your Boat beside Cloud, picked, its menu open as drawn.
        let compose = app.buttons["newTask"]
        XCTAssertTrue(compose.waitForExistence(timeout: 20), "no New task button")
        compose.tap()
        let machine = app.buttons["row.Machine"]
        XCTAssertTrue(machine.waitForExistence(timeout: 30), "no server connected")
        machine.tap()
        let boat = menuItem(app, "Your Boat")
        XCTAssertTrue(boat.waitForExistence(timeout: 20), "no Your Boat row in the machine menu")
        boat.tap()
        XCTAssertTrue(app.buttons["row.Size"].waitForExistence(timeout: 10), "no Size row on Your Boat")
        XCTAssertTrue(machine.label.contains("Your Boat"), "the Machine row doesn't say Your Boat: \(machine.label)")
        snap(app, "new-task-boat")
        machine.tap()
        XCTAssertTrue(menuItem(app, "Your Boat").waitForExistence(timeout: 10))
        snap(app, "boat-machine-menu")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
        sleep(1)
        app.buttons["Cancel"].firstMatch.tap()

        // Settings → Cloud: connected, then its menu.
        openCloud(app)
        boatRow(app, "Connected as plorigo-boat")
        snap(app, "boat-connected")
        app.buttons["Boat options"].tap()
        XCTAssertTrue(app.buttons["Remove"].waitForExistence(timeout: 5), "no Boat menu")
        snap(app, "boat-menu")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.1)).tap()
        sleep(1)

        for (name, state, line) in [("boat-not-connected", [String: Any](), "Not connected"),
                                    ("boat-key-refused", ["boat": "key_refused"], "Boat refused the key. It may have been revoked.")] {
            scenario(state)
            // Out and in again: the page reads the Boat afresh each time it opens.
            app.navigationBars.buttons.firstMatch.tap()
            openCloud(app, again: true)
            boatRow(app, line)
            snap(app, name)
        }
        scenario([:])
    }

    /// The Cloud terms step (#260): Sign in with Boat asks first, ticked as drawn, Not now leaves its
    /// line on the row, Use an API key goes on to the key, and a Boat connected on an earlier version
    /// is asked again, titled "The Cloud terms changed", as Settings → Cloud opens. With TEXT=large,
    /// the step at the largest text, scrolled to Continue.
    func testCloudTerms() throws {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], env["CLOUD_SCENARIO"] != nil else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, TEST_RUNNER_WAIN_TOKEN and TEST_RUNNER_CLOUD_SCENARIO")
        }
        let large = env["TEXT"] == "large"
        scenario(["termsUnaccepted": true])
        let app = launch(url, token)
        openCloud(app)
        boatRow(app, "Not connected")

        app.buttons["Sign in with Boat"].tap()
        let tick = app.buttons["I accept the Cloud terms"]
        XCTAssertTrue(tick.waitForExistence(timeout: 10), "Sign in with Boat opened no terms step")
        XCTAssertTrue(text(app, "Accept the Cloud terms").exists)
        XCTAssertFalse(app.buttons["Continue to Boat"].isEnabled, "Continue before the tick")
        tick.tap()
        XCTAssertTrue(app.buttons["Continue to Boat"].isEnabled, "the tick didn't enable Continue")
        if large {
            let next = app.buttons["Continue to Boat"]
            for _ in 0..<4 where !next.isHittable { app.swipeUp(velocity: .slow) }
            // As drawn: scrolled to the end, Not now on screen.
            app.swipeUp(velocity: .slow)
            snap(app, "terms-largest")
            return
        }
        snap(app, "terms-accept")
        app.buttons["Not now"].tap()
        boatRow(app, "Not connected · Cloud terms not accepted")
        snap(app, "terms-not-now")

        // Use an API key: the same step, its button Continue, then the key.
        app.buttons["Use an API key"].tap()
        XCTAssertTrue(app.buttons["I accept the Cloud terms"].waitForExistence(timeout: 10), "Use an API key opened no terms step")
        XCTAssertTrue(app.buttons["Continue"].exists, "the key path's button isn't Continue")
        app.buttons["I accept the Cloud terms"].tap()
        app.buttons["Continue"].tap()
        XCTAssertTrue(app.alerts["Add a Boat API key"].waitForExistence(timeout: 10), "Continue didn't go on to the key")
        app.alerts.buttons["Cancel"].tap()

        // Connected on an earlier version: asked again on opening, and Continue accepts alone.
        scenario(["boat": "connected", "termsUnaccepted": true])
        app.navigationBars.buttons.firstMatch.tap()
        openCloud(app, again: true)
        XCTAssertTrue(text(app, "The Cloud terms changed").waitForExistence(timeout: 20), "a connected reader wasn't asked again")
        XCTAssertTrue(app.buttons["What changed"].exists, "no What changed link")
        app.buttons["I accept the Cloud terms"].tap()
        snap(app, "terms-changed")
        app.buttons["Continue"].tap()
        boatRow(app, "Connected as plorigo-boat")
        scenario([:])
    }

    // MARK: Steps

    private func launch(_ url: String, _ token: String) -> XCUIApplication {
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

    /// Settings sits in the machines sheet, behind the tabs' machines button.
    private func openCloud(_ app: XCUIApplication, again: Bool = false) {
        if !again {
            let machines = app.buttons["machines"].firstMatch
            XCTAssertTrue(machines.waitForExistence(timeout: 20), "no machines button")
            machines.tap()
            XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5), "no Settings in the machines sheet")
            app.buttons["Settings"].tap()
        }
        let row = app.buttons["Cloud"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20), "Settings has no Cloud row")
        row.tap()
    }

    /// Scrolls Your accounts' Boat row into view and waits for its line.
    private func boatRow(_ app: XCUIApplication, _ line: String) {
        XCTAssertTrue(text(app, "Your accounts").waitForExistence(timeout: 30), "no Your accounts")
        let detail = text(app, line)
        for _ in 0..<4 where !(detail.exists && detail.isHittable) { app.swipeUp(velocity: .slow) }
        XCTAssertTrue(detail.waitForExistence(timeout: 10), "the Boat row doesn't say \(line)")
    }

    private func text(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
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
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name)\(suffix).png"))
        }
    }
}
