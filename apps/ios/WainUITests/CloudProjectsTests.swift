import XCTest

/// Settings → Cloud → Projects on the iPhone (#259): the Projects card, a project's setup, editing a
/// variable, a build running, a build failed, and New task's no-base notice. Runs against scratch
/// servers and the stand-in site, which `cloud-proof/proof.sh ios light|dark [large] CloudProjectsTests`
/// sets up. Skipped without them.
final class CloudProjectsTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testProjects() throws {
        let app = try paired()
        openCloud(app)
        let wain = app.buttons["project.plorigo/wain"]
        XCTAssertTrue(wain.waitForExistence(timeout: 30), "no Projects card")
        XCTAssertTrue(app.buttons["project.plorigo/wainhq-site"].exists, "the building project isn't listed")
        snap(app, "projects-list")

        wain.tap()
        XCTAssertTrue(app.buttons["baseBuild"].waitForExistence(timeout: 20), "no Rebuild on a ready base")
        snap(app, "setup")
        if env["TEXT"] == "large" { return }

        // The eye reveals through the server, and the site logs it.
        let eye = app.buttons["Show value of STRIPE_SECRET_KEY"]
        XCTAssertTrue(eye.waitForExistence(timeout: 5), "no eye on a variable")
        eye.tap()
        XCTAssertTrue(app.staticTexts["proof-only-not-a-key"].waitForExistence(timeout: 10), "the value never showed")
        XCTAssertTrue(app.buttons["Hide value of STRIPE_SECRET_KEY"].exists, "the eye didn't turn")
        app.buttons["Hide value of STRIPE_SECRET_KEY"].tap()

        app.staticTexts["STRIPE_SECRET_KEY"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Edit variable"].waitForExistence(timeout: 5), "no Edit variable sheet")
        app.secureTextFields.firstMatch.typeText("proof-only-new-value")
        snap(app, "edit-env")
        app.buttons["Save"].tap()
        XCTAssertTrue(app.navigationBars["Edit variable"].waitForNonExistence(timeout: 10), "the save never closed the sheet")
        // Saved setup: the base is out of date until it is built again.
        XCTAssertTrue(text(app, "Out of date").waitForExistence(timeout: 10), "a saved setup didn't put the base out of date")
        // Swiped up, never down: at the top a swipe down takes Settings' sheet away.
        app.swipeUp(velocity: .slow)
        snap(app, "setup-bottom")

        back(app)
        app.buttons["project.plorigo/wainhq-site"].tap()
        XCTAssertTrue(app.buttons["baseCancel"].waitForExistence(timeout: 20), "no Cancel on a running build")
        XCTAssertTrue(text(app, "Step 3 of 5 · Build web").exists, "the base doesn't say its step")
        snap(app, "building")

        back(app)
        pickOrg(app, from: "Plorigo", to: "Chatale AI")
        let chatale = app.buttons["project.chatale-ai/chatale-app"]
        XCTAssertTrue(chatale.waitForExistence(timeout: 20), "no Chatale AI project")
        chatale.tap()
        XCTAssertTrue(text(app, "Failed at Test api").waitForExistence(timeout: 20), "the failed step isn't named")
        snap(app, "failed")
        back(app)
        pickOrg(app, from: "Chatale AI", to: "Plorigo")

        // A reader who can't push sees the setup with nothing to change.
        scenario(["readOnly": true])
        XCTAssertTrue(wain.waitForExistence(timeout: 20))
        wain.tap()
        XCTAssertTrue(text(app, "Only someone who can push to plorigo/wain can change its setup, build its base or see its values.")
            .waitForExistence(timeout: 20), "no read-only line")
        XCTAssertTrue(text(app, "Ask a repository maintainer for push access.").exists)
        XCTAssertFalse(app.buttons["baseBuild"].exists, "a reader who can't push can build")
        XCTAssertFalse(app.buttons["Show value of STRIPE_SECRET_KEY"].exists, "a reader who can't push can reveal")
        snap(app, "read-only")
        scenario([:])
    }

    func testNoBaseNotice() throws {
        continueAfterFailure = false
        let app = try paired()
        scenario(["noBase": true])
        app.buttons["newTask"].firstMatch.tap()
        XCTAssertTrue(app.buttons["row.Machine"].waitForExistence(timeout: 30), "no server connected")
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        field.tap()
        dismissKeyboardTip(app)
        let draft = "Fix the login redirect loop and open a PR."
        field.typeText(draft)
        app.buttons["row.Machine"].tap()
        let cloud = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Cloud'")).matching(NSPredicate(format: "elementType IN %@",
            [XCUIElement.ElementType.button, .switch].map(\.rawValue))).firstMatch
        XCTAssertTrue(cloud.waitForExistence(timeout: 20), "no Cloud row in the machine menu")
        cloud.tap()
        app.buttons["row.Project"].tap()
        let wain = app.buttons["cloudRepo.plorigo/wain"]
        XCTAssertTrue(wain.waitForExistence(timeout: 30), "no repos by organization")
        wain.tap()
        XCTAssertTrue(app.buttons["baseSetUp"].waitForExistence(timeout: 20), "no notice for a repo with no base")
        XCTAssertEqual(app.buttons["baseSetUp"].label, "Build base")
        XCTAssertEqual(app.buttons["baseSkip"].label, "Don't ask for this project")
        XCTAssertEqual(app.buttons["startTask"].label, "Start without a base")
        if env["TEXT"] == "large" {
            let build = app.buttons["baseSetUp"]
            let skip = app.buttons["baseSkip"]
            let start = app.buttons["startTask"]
            reveal(app, build)
            XCTAssertTrue(build.isHittable)
            for action in [build, skip, start] { XCTAssertGreaterThanOrEqual(action.frame.height, 44) }
            snap(app, "notice")
            return
        }
        reveal(app, app.buttons["baseSetUp"])
        snap(app, "notice")

        XCTAssertTrue(text(app, "Set up once so future Cloud sessions start with dependencies installed.").exists)
        XCTAssertTrue(text(app, "A base is optional. Without one, the task installs dependencies as it runs.").exists)
        reveal(app, app.buttons["baseSetUp"])
        app.buttons["baseSetUp"].tap()
        XCTAssertTrue(app.buttons["baseBuild"].waitForExistence(timeout: 20), "Build base opened no project")
        XCTAssertEqual(app.buttons["baseBuild"].label, "Build base")
        XCTAssertTrue(text(app, "Not built").exists, "New task's button started a build")
        snap(app, "notice-setup")

        scenario(["noBase": true, "readOnly": true])
        app.buttons["baseBuild"].tap()
        XCTAssertTrue(text(app, "Ask a repository maintainer for push access.").waitForExistence(timeout: 20))
        XCTAssertFalse(app.buttons["baseBuild"].exists)
        snap(app, "notice-read-only")
        back(app)
        XCTAssertTrue(app.buttons["Choose another project"].waitForExistence(timeout: 15))
        XCTAssertTrue(text(app, "Push access required").exists)
        XCTAssertFalse(app.buttons["startTask"].exists)
        XCTAssertEqual(field.value as? String, draft)
        snap(app, "notice-denied")

        scenario(["noBase": true])
        reveal(app, app.buttons["Choose another project"])
        app.buttons["Choose another project"].tap()
        XCTAssertTrue(wain.waitForExistence(timeout: 10), "Choose another project did not open the existing picker")
        wain.tap()
        XCTAssertTrue(app.buttons["baseSetUp"].waitForExistence(timeout: 15), "Permission recovery did not restore the notice")
        XCTAssertEqual(field.value as? String, draft)
        reveal(app, app.buttons["baseSetUp"])
        app.buttons["baseSetUp"].tap()
        XCTAssertTrue(app.buttons["baseBuild"].waitForExistence(timeout: 15))
        app.buttons["baseBuild"].tap()
        XCTAssertTrue(app.buttons["baseCancel"].waitForExistence(timeout: 15), "Project page's Build base did not start the fixture build")
        snap(app, "notice-building")
        back(app)
        XCTAssertTrue(app.buttons["baseSkip"].waitForExistence(timeout: 15))

        reveal(app, app.buttons["baseSkip"])
        app.buttons["baseSkip"].tap()
        XCTAssertTrue(app.buttons["baseSetUp"].waitForNonExistence(timeout: 5))
        XCTAssertEqual(app.buttons["startTask"].label, "Start task")
        app.buttons["row.Project"].tap()
        app.buttons["cloudRepo.plorigo/site"].tap()
        XCTAssertTrue(text(app, "plorigo/site has no base yet.").waitForExistence(timeout: 15))
        app.buttons["row.Project"].tap()
        wain.tap()
        XCTAssertTrue(app.buttons["startTask"].waitForExistence(timeout: 10))
        XCTAssertEqual(app.buttons["startTask"].label, "Start task")
        XCTAssertFalse(app.buttons["baseSetUp"].exists, "Returning to the opted-out repo showed the notice")

        app.buttons["row.Project"].tap()
        app.buttons["cloudRepo.plorigo/site"].tap()
        XCTAssertTrue(app.buttons["baseSetUp"].waitForExistence(timeout: 15))
        scenario(["noBase": true, "readOnly": true])
        app.buttons["startTask"].tap()
        XCTAssertTrue(app.buttons["Choose another project"].waitForExistence(timeout: 15))
        XCTAssertEqual(field.value as? String, draft)

        scenario(["noBase": true, "recordStart": true, "place": "busy", "holds": ["plorigo/site": ["o1", "o2"]]])
        reveal(app, app.buttons["Choose another project"])
        app.buttons["Choose another project"].tap()
        wain.tap()
        app.buttons["row.Project"].tap()
        app.buttons["cloudRepo.plorigo/site"].tap()
        XCTAssertTrue(app.buttons["baseSetUp"].waitForExistence(timeout: 15))
        app.buttons["startTask"].tap()
        let chatale = app.buttons["payer.Chatale AI"]
        XCTAssertTrue(chatale.waitForExistence(timeout: 15), "The new repo did not offer its own payer")
        chatale.tap()
        XCTAssertTrue(app.buttons["Retry"].waitForExistence(timeout: 20), "Start did not reach the disposable fixture")
        if let proof = env["PROOF"] {
            let data = try Data(contentsOf: URL(fileURLWithPath: proof).appendingPathComponent("start-request.json"))
            XCTAssertEqual(try JSONSerialization.jsonObject(with: data) as? [String: String],
                           ["repo": "plorigo/site", "org": "org_chatale4", "task": draft])
        }
    }

    // MARK: Steps

    private func paired() throws -> XCUIApplication {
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
        let deny = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Don’t Allow"]
        if deny.waitForExistence(timeout: 3) { deny.tap() }
        return app
    }

    private func openCloud(_ app: XCUIApplication) {
        let machines = app.buttons["machines"].firstMatch
        XCTAssertTrue(machines.waitForExistence(timeout: 20), "no machines button")
        machines.tap()
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5), "no Settings in the machines sheet")
        app.buttons["Settings"].tap()
        let row = app.buttons["Cloud"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 30), "Settings has no Cloud row")
        row.tap()
    }

    private func pickOrg(_ app: XCUIApplication, from: String, to: String) {
        let picker = app.buttons["Organization, \(from)"]
        XCTAssertTrue(picker.waitForExistence(timeout: 10), "no organization picker")
        picker.tap()
        let item = app.buttons[to]
        XCTAssertTrue(item.waitForExistence(timeout: 5), "no organization menu")
        item.tap()
        XCTAssertTrue(app.buttons["Organization, \(to)"].waitForExistence(timeout: 10), "the organization didn't change")
    }

    private func back(_ app: XCUIApplication) {
        app.navigationBars.buttons.element(boundBy: 0).tap()
    }

    private func dismissKeyboardTip(_ app: XCUIApplication) {
        let tip = app.buttons["Continue"].firstMatch
        if tip.exists { tip.tap() }
    }

    private func reveal(_ app: XCUIApplication, _ action: XCUIElement) {
        let keyboard = app.keyboards.firstMatch
        for _ in 0..<3 {
            dismissKeyboardTip(app)
            if action.isHittable && (!keyboard.exists || action.frame.maxY < keyboard.frame.minY) { break }
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.82, dy: 0.53))
            let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.82, dy: 0.24))
            start.press(forDuration: 0.05, thenDragTo: end)
        }
        dismissKeyboardTip(app)
    }

    private func text(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ OR label CONTAINS %@", label, label)).firstMatch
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
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("projects-\(name)\(suffix).png"))
        }
    }
}
