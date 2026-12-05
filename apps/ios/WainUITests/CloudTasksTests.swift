import XCTest

/// Wain Cloud tasks on the iPhone (#256): the Tasks list's cloud mark, New task's machine and
/// size menus, the Project and payer pages, the four greyed rows, a start sitting on its clone,
/// a refused start with Retry, the chat's machine line and sheet, and a saved and a deleted task.
/// Runs against scratch servers and a stand-in site, and moves the site between states by
/// writing its scenario file: `cloud-proof/proof.sh ios light|dark [large]` sets it up.
/// Skipped without them.
final class CloudTasksTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }
    private let prompt = "Fix the login redirect loop"

    func testCloudTasks() throws {
        let app = try paired()

        app.tab("Tasks")
        XCTAssertTrue(app.staticTexts["Fix the flaky worktree test"].waitForExistence(timeout: 30), "the Cloud tasks never listed")
        XCTAssertTrue(app.images["Cloud"].firstMatch.waitForExistence(timeout: 5), "no cloud mark on a Cloud task")
        snap(app, "tasks-list")
        if env["TEXT"] == "large" { return largestText(app) }

        openNewTask(app)
        // As drawn, the menu opens on the MacBook Pro; New task keeps the last run's Cloud pick.
        app.buttons["row.Machine"].tap()
        XCTAssertTrue(menuItem(app, "Cloud").waitForExistence(timeout: 20), "no Cloud row in the machine menu")
        menuItem(app, "MacBook Pro").tap()
        app.buttons["row.Machine"].tap()
        let cloud = menuItem(app, "Cloud")
        XCTAssertTrue(cloud.waitForExistence(timeout: 10))
        // A menu row's second line reaches no XCUI query; the shots carry it.
        snap(app, "machine-menu")
        cloud.tap()

        XCTAssertTrue(app.buttons["row.Size"].waitForExistence(timeout: 10), "no Size row on Cloud")
        app.buttons["row.Size"].tap()
        let size = menuItem(app, "4 vCPU · 8 GB")
        XCTAssertTrue(size.waitForExistence(timeout: 5), "no size menu")
        snap(app, "size-menu")
        size.tap()

        app.buttons["row.Project"].tap()
        let wain = app.buttons["cloudRepo.plorigo/wain"]
        XCTAssertTrue(wain.waitForExistence(timeout: 30), "no repos by organization")
        XCTAssertTrue(app.staticTexts["Side Projects"].exists, "Side Projects' repos aren't grouped under it")
        snap(app, "projects-by-org")
        wain.tap()
        XCTAssertTrue(app.buttons["startTask"].waitForExistence(timeout: 5), "not back on New task")
        snap(app, "new-task-cloud")

        // The board draws each greyed row with the reader on a machine, Cloud speaking for its project.
        app.buttons["row.Machine"].tap()
        menuItem(app, "MacBook Pro").tap()
        let greyed: [(String, [String: Any])] = [
            ("no-plan", ["holds": ["plorigo/wain": ["o3"], "plorigo/site": ["o3"]]]),
            ("out-of-time", ["refused": ["o1": ["code": "out_of_time", "message": "Plorigo is out of Cloud time"]]]),
            ("awake-cap", ["refused": ["o1": ["code": "machine_cap", "message": "Plorigo has 10 of 10 Cloud machines awake."]]]),
            ("github", ["repoRefused": ["code": "no_org", "message": "Connect plorigo's GitHub to use Cloud."]]),
        ]
        for (name, state) in greyed {
            scenario(state)
            pickLocal(app, "wain")
            app.buttons["row.Machine"].tap()
            let row = menuItem(app, "Cloud")
            XCTAssertTrue(row.waitForExistence(timeout: 10))
            XCTAssertFalse(row.isEnabled, "a greyed Cloud row can be picked")
            if name == "github" { XCTAssertTrue(app.buttons["Connect GitHub"].exists, "no Connect GitHub") }
            snap(app, "greyed-\(name)")
            dismissMenu(app)
        }

        // Picking Cloud for a repo two organizations hold asks who pays, as its own step.
        scenario(["holds": ["plorigo/wain": ["o1", "o2"]], "place": "clone"])
        pickLocal(app, "wain")
        app.buttons["row.Machine"].tap()
        menuItem(app, "Cloud").tap()
        let plorigo = app.buttons["payer.Plorigo"]
        XCTAssertTrue(plorigo.waitForExistence(timeout: 10), "two organizations hold the repo and nothing asked who pays")
        snap(app, "which-org-pays")
        plorigo.tap()
        XCTAssertTrue(app.buttons["startTask"].waitForExistence(timeout: 5), "not back on New task")

        type(app, prompt)
        app.buttons["startTask"].tap()
        XCTAssertTrue(app.staticTexts["Sends once Claude Code starts"].waitForExistence(timeout: 10), "the start opened no steps")
        let cloning = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Cloning plorigo/wain' AND value == 'In progress'")).firstMatch
        XCTAssertTrue(cloning.waitForExistence(timeout: 60), "the start never reached its clone")
        snap(app, "starting")
        app.navigationBars.buttons.element(boundBy: 0).tap()

        scenario(["holds": ["plorigo/wain": ["o1", "o2"]], "place": "busy"])
        openNewTask(app)
        type(app, prompt)
        app.buttons["startTask"].tap()
        if app.buttons["payer.Plorigo"].waitForExistence(timeout: 3) { app.buttons["payer.Plorigo"].tap() }
        XCTAssertTrue(app.buttons["cloudRetry"].waitForExistence(timeout: 30), "a refused start offered no Retry")
        XCTAssertTrue(app.staticTexts["Couldn't start: Cloud is busy. Try again in a minute."].exists, "the failure doesn't say why")
        snap(app, "failed-start")
        app.navigationBars.buttons.element(boundBy: 0).tap()

        scenario([:])
        openChat(app, "Fix the login redirect loop")
        // The toolbar hands the title the line's identifier too; the line is the one reading "Cloud, …".
        let line = app.buttons.matching(NSPredicate(format: "identifier == 'cloudMachine' AND label BEGINSWITH 'Cloud'")).firstMatch
        XCTAssertTrue(line.waitForExistence(timeout: 20), "no machine line in the header")
        XCTAssertTrue(line.label.contains("Awake") || app.staticTexts["Cloud · Awake"].exists, "the header doesn't say Awake")
        snap(app, "chat-title")
        line.tap()
        XCTAssertTrue(app.staticTexts["Plorigo pays"].waitForExistence(timeout: 10), "the sheet doesn't say who pays")
        XCTAssertTrue(app.staticTexts["Cloud · 8 vCPU · 16 GB"].exists, "the sheet doesn't name the size")
        snap(app, "machine-sheet")
        app.buttons["Done"].tap()

        for (phase, words) in [("saved", "This task will be deleted on 31 Jan."), ("deleted", "Deleted on 31 Jan")] {
            scenario(["phases": ["c1": phase]])
            app.navigationBars.buttons.element(boundBy: 0).tap()
            openChat(app, "Fix the login redirect loop")
            let notice = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
            XCTAssertTrue(notice.waitForExistence(timeout: 20), "no \(phase) notice")
            XCTAssertEqual(app.composer.exists, phase == "saved", "a \(phase) task's composer is wrong")
            snap(app, "\(phase)-task")
        }
        scenario([:])
    }

    /// Agent sign-in (#257): Settings → Cloud's Your accounts and its paste sheet, then a start on
    /// a machine whose claude is signed out: the card, its login in the task's own terminal, and
    /// the task once signed in. At the largest text, the card alone.
    /// `SIGN_IN=1 cloud-proof/proof.sh ios light|dark [large]` sets it up.
    func testAgentSignIn() throws {
        guard let go = env["SIGN_IN_GO"] else { throw XCTSkip("set TEST_RUNNER_SIGN_IN_GO") }
        let app = try paired()
        let large = env["TEXT"] == "large"
        if !large {
            scenario(["accounts": ["anthropic": ["last4": "4f2a", "way": "key"]]])
            let machines = app.buttons["machines"].firstMatch
            XCTAssertTrue(machines.waitForExistence(timeout: 20), "no machines button")
            machines.tap()
            XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5), "no Settings in the machines sheet")
            app.buttons["Settings"].tap()
            let cloud = app.buttons["Cloud"].firstMatch
            XCTAssertTrue(cloud.waitForExistence(timeout: 20), "Settings has no Cloud row")
            cloud.tap()
            let more = app.buttons["Claude (Anthropic) options"]
            XCTAssertTrue(more.waitForExistence(timeout: 30), "no key on the Claude row")
            XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Cloud tasks use'")).firstMatch.exists, "no Cloud tasks use row")
            // The section's heading just under the bar, its Boat rows and footer in view.
            let heading = app.staticTexts["Your accounts"].firstMatch
            heading.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
                .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.17)),
                       withVelocity: .slow, thenHoldForDuration: 0.5)
            snap(app, "your-accounts")

            removeKey(app, more)
            let add = app.buttons["Add an Anthropic API key"]
            XCTAssertTrue(add.waitForExistence(timeout: 20), "no Add row once the key went")
            add.tap()
            let field = app.secureTextFields["cloudKey"]
            XCTAssertTrue(field.waitForExistence(timeout: 10), "no paste sheet")
            XCTAssertFalse(app.buttons["Save"].isEnabled, "Save before a key")
            snap(app, "add-key")
            field.tap()
            field.typeText("sk-ant-proof-000000000000000000009b1c")
            app.buttons["Save"].tap()
            XCTAssertTrue(text(app, "API key ····9b1c · in your Vault").waitForExistence(timeout: 20), "the saved key isn't on its row")
            // Signed out again, so the start below asks.
            removeKey(app, app.buttons["Claude (Anthropic) options"])
            XCTAssertTrue(add.waitForExistence(timeout: 20), "the key stayed")
            app.navigationBars.buttons.firstMatch.tap()
            app.swipeDown(velocity: .fast)
        }

        openNewTask(app)
        type(app, "The login page sends you back to itself after sign-in. Fix it and open a PR.")
        app.buttons["row.Machine"].tap()
        let cloud = menuItem(app, "Cloud")
        XCTAssertTrue(cloud.waitForExistence(timeout: 20), "no Cloud row in the machine menu")
        cloud.tap()
        app.buttons["row.Project"].tap()
        let wain = app.buttons["cloudRepo.plorigo/wain"]
        XCTAssertTrue(wain.waitForExistence(timeout: 30), "no repos by organization")
        wain.tap()
        XCTAssertTrue(app.buttons["startTask"].waitForExistence(timeout: 5), "not back on New task")
        app.buttons["startTask"].tap()

        XCTAssertTrue(app.staticTexts["Sign in to Claude"].waitForExistence(timeout: 120), "the start never asked to sign in")
        XCTAssertTrue(text(app, "Sends once you sign in to Claude").exists, "the held message doesn't say what it waits on")
        snap(app, large ? "largest-text" : "sign-in-card")
        if large { return }

        app.buttons["cloudSignIn"].tap()
        XCTAssertTrue(app.staticTexts["Signing in to Claude"].waitForExistence(timeout: 90), "the login's terminal never opened")
        XCTAssertFalse(app.buttons["Add to chat"].exists, "a sign-in's terminal offers Add to chat")
        sleep(2)
        snap(app, "signing-in")
        // Stands in for the code typed back: the machine's claude takes it as signed in.
        FileManager.default.createFile(atPath: go, contents: Data())
        let signed = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Signed in to Claude'")).firstMatch
        XCTAssertTrue(signed.waitForExistence(timeout: 90), "the task never said it signed in")
        snap(app, "signed-in")
    }

    private func removeKey(_ app: XCUIApplication, _ more: XCUIElement) {
        more.tap()
        let remove = app.buttons["Remove"]
        XCTAssertTrue(remove.waitForExistence(timeout: 5), "no Remove in the row's menu")
        remove.tap()
        let confirm = app.buttons.matching(NSPredicate(format: "label == 'Remove'")).firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "no remove confirm")
        confirm.tap()
    }

    private func text(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    /// The largest-text board: New task on Cloud with a repo picked and the prompt typed.
    private func largestText(_ app: XCUIApplication) {
        openNewTask(app)
        // Typed first: further down the page scrolls the field out of reach.
        type(app, "Fix the login redirect loop and open a PR.")
        app.buttons["row.Machine"].tap()
        let cloud = menuItem(app, "Cloud")
        XCTAssertTrue(cloud.waitForExistence(timeout: 20), "no Cloud row in the machine menu")
        cloud.tap()
        app.buttons["row.Project"].tap()
        let wain = app.buttons["cloudRepo.plorigo/wain"]
        XCTAssertTrue(wain.waitForExistence(timeout: 30), "no repos by organization")
        wain.tap()
        XCTAssertTrue(app.buttons["startTask"].waitForExistence(timeout: 5), "not back on New task")
        snap(app, "largest-text")
        app.buttons["row.Size"].swipeDown(velocity: .slow)
        snap(app, "largest-text-top")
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

    private func openNewTask(_ app: XCUIApplication) {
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

    private func openChat(_ app: XCUIApplication, _ title: String) {
        app.tab("Tasks")
        let row = app.staticTexts[title].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20), "no \(title) row")
        row.tap()
    }

    /// Picks one of the machine's own projects. Picked again, the same one asks nothing,
    /// so a project already picked is left for the other first.
    private func pickLocal(_ app: XCUIApplication, _ name: String) {
        for target in app.buttons["row.Project"].label.hasSuffix(name) ? ["site", name] : [name] {
            app.buttons["row.Project"].tap()
            let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", target)).firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 10), "no \(target) on the Project page")
            row.tap()
            XCTAssertTrue(app.buttons["startTask"].waitForExistence(timeout: 5), "not back on New task")
        }
    }

    private func type(_ app: XCUIApplication, _ text: String) {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 20), "no prompt field")
        field.tap()
        field.clearText()
        field.typeText(text)
    }

    /// A menu row by the start of its label, a button or a toggle.
    private func menuItem(_ app: XCUIApplication, _ start: String) -> XCUIElement {
        let kinds = [XCUIElement.ElementType.button, .switch].map(\.rawValue)
        return app.descendants(matching: .any)
            .matching(NSPredicate(format: "elementType IN %@ AND label BEGINSWITH %@", kinds, start)).firstMatch
    }

    private func dismissMenu(_ app: XCUIApplication) {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)).tap()
        sleep(1)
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
