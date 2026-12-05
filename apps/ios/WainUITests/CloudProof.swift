import XCTest

/// The steps both Cloud proofs take (#256, #255): pairing with the account's scratch server,
/// moving the stand-in site between states, the New task rows, and screenshots for the PR.
/// A protocol, not an extension of XCTestCase, so other tests keep their own `env` and `snap`.
protocol CloudProof: XCTestCase {}

extension CloudProof {
    var env: [String: String] { ProcessInfo.processInfo.environment }

    /// `allowAlerts` answers the alerts prompt Allow, for a pass that needs pushes on screen.
    func paired(allowAlerts: Bool = false) throws -> XCUIApplication {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], env["CLOUD_SCENARIO"] != nil else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, TEST_RUNNER_WAIN_TOKEN and TEST_RUNNER_CLOUD_SCENARIO")
        }
        scenario([:])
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
        let answer = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons[allowAlerts ? "Allow" : "Don’t Allow"]
        if answer.waitForExistence(timeout: 3) { answer.tap() }
        return app
    }

    func openNewTask(_ app: XCUIApplication) {
        let compose = app.buttons["newTask"]
        if compose.waitForExistence(timeout: 10) {
            compose.tap()
        } else {
            // At the largest text the toolbar folds New task away; Home's empty page still offers it.
            app.tab("Home")
            app.buttons["New task"].firstMatch.tap()
        }
        XCTAssertTrue(app.buttons["row.Machine"].waitForExistence(timeout: 30), "no server connected")
    }

    func openChat(_ app: XCUIApplication, _ title: String) {
        app.tab("Tasks")
        let row = app.staticTexts[title].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20), "no \(title) row")
        row.tap()
    }

    /// Picks one of the machine's own projects. Picked again, the same one asks nothing,
    /// so a project already picked is left for the other first.
    func pickLocal(_ app: XCUIApplication, _ name: String) {
        for target in app.buttons["row.Project"].label.hasSuffix(name) ? ["site", name] : [name] {
            app.buttons["row.Project"].tap()
            let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", target)).firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 10), "no \(target) on the Project page")
            row.tap()
            XCTAssertTrue(app.buttons["startTask"].waitForExistence(timeout: 5), "not back on New task")
        }
    }

    func type(_ app: XCUIApplication, _ text: String) {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 20), "no prompt field")
        field.tap()
        field.clearText()
        field.typeText(text)
    }

    /// A menu row by the start of its label, a button or a toggle.
    func menuItem(_ app: XCUIApplication, _ start: String) -> XCUIElement {
        let kinds = [XCUIElement.ElementType.button, .switch].map(\.rawValue)
        return app.descendants(matching: .any)
            .matching(NSPredicate(format: "elementType IN %@ AND label BEGINSWITH %@", kinds, start)).firstMatch
    }

    func dismissMenu(_ app: XCUIApplication) {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)).tap()
        sleep(1)
    }

    /// The stand-in site reads this file on every request.
    func scenario(_ state: [String: Any]) {
        guard let path = env["CLOUD_SCENARIO"], let data = try? JSONSerialization.data(withJSONObject: state) else { return }
        try? data.write(to: URL(fileURLWithPath: path))
    }

    /// Kept as an attachment, and written to TEST_RUNNER_SHOTS where set, for the PR.
    func snap(_ app: XCUIApplication, _ name: String) {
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
