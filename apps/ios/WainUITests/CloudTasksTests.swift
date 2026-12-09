import XCTest

/// Wain Cloud tasks on the iPhone (#256): the Tasks list's cloud mark, New task's machine and
/// size menus, the Project and payer pages, the four greyed rows, a start sitting on its clone,
/// a refused start with Retry, the chat's machine line and sheet, and a saved and a deleted task.
/// Runs against scratch servers and a stand-in site, and moves the site between states by
/// writing its scenario file: `cloud-proof/proof.sh ios light|dark [large]` sets it up.
/// Skipped without them.
final class CloudTasksTests: XCTestCase, CloudProof {
    private let prompt = "Fix the login redirect loop"

    func testManualPauseAndRetry() throws {
        let app = try paired()
        app.tab("Tasks")
        let task = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", prompt)).firstMatch
        XCTAssertTrue(task.waitForExistence(timeout: 30), app.debugDescription)
        task.tap()
        let machine = app.buttons.matching(NSPredicate(format: "identifier == 'cloudMachine' AND label BEGINSWITH 'Cloud machine'")).firstMatch
        XCTAssertTrue(machine.waitForExistence(timeout: 20))
        machine.tap()
        let pause = app.buttons["Pause now"]
        XCTAssertTrue(pause.waitForExistence(timeout: 10))
        pause.tap()
        XCTAssertTrue(app.staticTexts["Cloud machine paused"].waitForExistence(timeout: 20))
        machine.tap()
        let meter = app.staticTexts["Awake 18 min · $0.03"]
        XCTAssertTrue(meter.waitForExistence(timeout: 10))
        snap(app, "manual-pause-frozen")
        XCTAssertTrue(meter.exists)
        app.buttons["Done"].tap()

        scenario(["failWake": true])
        let reply = "Check the expired token case"
        type(app, reply)
        app.buttons["Send message and wake Cloud machine"].tap()
        XCTAssertTrue(app.staticTexts["Couldn’t wake the Cloud machine"].waitForExistence(timeout: 45))
        XCTAssertEqual(app.composer.value as? String, reply)
        snap(app, "manual-pause-retry")
        app.terminate()
        app.launchArguments.removeFirst(2) // Keep the proof's paired server across this launch.
        app.launch()
        if !app.composer.waitForExistence(timeout: 5) {
            app.tab("Tasks")
            XCTAssertTrue(task.waitForExistence(timeout: 30))
            task.tap()
        }
        XCTAssertTrue(app.buttons["Retry sending message"].waitForExistence(timeout: 20))
        XCTAssertEqual(app.composer.value as? String, reply)
        app.buttons["Retry sending message"].tap()
        XCTAssertTrue(app.staticTexts["Sent"].waitForExistence(timeout: 45))
        XCTAssertTrue(app.staticTexts[reply].exists)
        XCTAssertNotEqual(app.composer.value as? String, reply)
        snap(app, "manual-pause-sent")

        let hold = "Hold the current reply"
        type(app, hold)
        XCTAssertTrue(app.buttons["Send"].waitForExistence(timeout: 15))
        app.buttons["Send"].tap()
        XCTAssertTrue(app.staticTexts[hold].waitForExistence(timeout: 15))
        let uncertain = "Keep this uncertain draft"
        type(app, uncertain)
        XCTAssertTrue(app.buttons["Queue"].waitForExistence(timeout: 15))
        app.buttons["Queue"].tap()
        let later = "Keep the next failed draft"
        type(app, later)
        XCTAssertTrue(app.buttons["Queue"].waitForExistence(timeout: 15))
        app.buttons["Queue"].tap()
        let proof = URL(fileURLWithPath: try XCTUnwrap(env["PROOF"]))
        let home = proof.appendingPathComponent("homes/m1")
        let indexBytes = try Data(contentsOf: home.appendingPathComponent("sessions/index.json"))
        let index = try JSONSerialization.jsonObject(with: indexBytes) as? [[String: Any]]
        let session = try XCTUnwrap(index?.first?["sessionId"] as? String)
        let queue = home.appendingPathComponent("queued/\(session).json")
        var ids: [String: String] = [:]
        for _ in 0..<50 {
            if let bytes = try? Data(contentsOf: queue), let json = try? JSONSerialization.jsonObject(with: bytes),
               let held = json as? [[String: Any]] {
                for reply in held {
                    if let text = reply["text"] as? String, let id = reply["id"] as? String { ids[text] = id }
                }
                if ids[uncertain] != nil && ids[later] != nil { break }
            }
            Thread.sleep(forTimeInterval: 0.2)
        }
        let firstIntent = home.appendingPathComponent("cloud-delivery/\(session)/\(try XCTUnwrap(ids[uncertain])).intent")
        let secondIntent = home.appendingPathComponent("cloud-delivery/\(session)/\(try XCTUnwrap(ids[later])).intent")
        for intent in [firstIntent, secondIntent] { try Data("writing\n".utf8).write(to: intent, options: .atomic) }
        try Data().write(to: proof.appendingPathComponent("pause-reply-go"))
        let check = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Check delivery status for message from'")).firstMatch
        let retry = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Retry message from'")).firstMatch
        let next = app.buttons["Newer saved message"]
        let previous = app.buttons["Older saved message"]
        XCTAssertTrue(app.staticTexts["Saved message 1 of 2"].waitForExistence(timeout: 20), app.debugDescription)
        XCTAssertTrue(app.staticTexts[uncertain].exists)
        XCTAssertNotEqual(app.composer.value as? String, uncertain)
        previous.tap()
        XCTAssertTrue(app.staticTexts["Saved message 1 of 2"].exists)
        check.tap()
        XCTAssertTrue(app.staticTexts["Delivery still unconfirmed. Your message is saved."].waitForExistence(timeout: 10))
        XCTAssertFalse(retry.exists)
        snap(app, "saved-message-unconfirmed")
        let standardArguments = app.launchArguments
        app.terminate()
        app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL"]
        app.launch()
        if !check.waitForExistence(timeout: 5) {
            app.tab("Tasks")
            task.tap()
        }
        XCTAssertTrue(check.waitForExistence(timeout: 15))
        XCTAssertTrue(next.isHittable)
        XCTAssertTrue(app.composer.isHittable)
        snap(app, "saved-message-large")
        app.terminate()
        app.launchArguments = standardArguments
        app.launch()
        if !check.waitForExistence(timeout: 5) {
            app.tab("Tasks")
            task.tap()
        }
        XCTAssertTrue(check.waitForExistence(timeout: 15))
        next.tap()
        XCTAssertTrue(app.staticTexts["Saved message 2 of 2"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts[later].exists)
        next.tap()
        XCTAssertTrue(app.staticTexts["Saved message 2 of 2"].exists)
        previous.tap()
        XCTAssertTrue(app.staticTexts[uncertain].exists)
        let edited = "Send a separate edited reply"
        type(app, edited)
        app.buttons["Send"].tap()
        XCTAssertTrue(app.staticTexts[edited].waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["Delivery unconfirmed"].exists)
        XCTAssertNotEqual(app.composer.value as? String, uncertain)
        // The fake writer now supplies durable evidence for the first card only.
        try Data("accepted\n".utf8).write(to: firstIntent, options: .atomic)
        check.tap()
        XCTAssertTrue(app.staticTexts[later].waitForExistence(timeout: 15))
        XCTAssertFalse(next.exists)
        XCTAssertNotEqual(app.composer.value as? String, later)
        try Data("pending\n".utf8).write(to: secondIntent, options: .atomic)
        check.tap()
        XCTAssertTrue(retry.waitForExistence(timeout: 15))
        let draft = "Leave this in the composer"
        type(app, draft)
        XCTAssertEqual(app.composer.value as? String, draft)
        snap(app, "saved-message-retry")
        retry.tap()
        XCTAssertTrue(app.staticTexts["Sent"].waitForExistence(timeout: 25))
        XCTAssertEqual(app.composer.value as? String, draft)
        let prompts = try String(contentsOf: proof.appendingPathComponent("pause-prompts.txt"), encoding: .utf8)
        XCTAssertFalse(prompts.contains(uncertain))
        XCTAssertEqual(prompts.split(separator: "\n").filter { $0 == later }.count, 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: secondIntent.deletingPathExtension().path))
        XCTAssertTrue(prompts.contains(edited))
    }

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

    /// Cloud keys in Settings → Vault (#257): both keys under the machine's secrets, the ⋯ menu,
    /// Auto and Settings → Cloud's "Cloud tasks use" as one setting, and Remove's confirm. At the
    /// largest text, the stacked rows.
    /// `TEST=CloudTasksTests/testVaultCloudKeys cloud-proof/proof.sh ios light|dark [large]` sets it up.
    func testVaultCloudKeys() throws {
        let app = try paired()
        scenario(["accounts": ["anthropic": ["last4": "4f2a", "way": "key"], "openai": ["last4": "9c1e", "way": "machine"]]])
        let machines = app.buttons["machines"].firstMatch
        XCTAssertTrue(machines.waitForExistence(timeout: 20), "no machines button")
        machines.tap()
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5), "no Settings in the machines sheet")
        app.buttons["Settings"].tap()
        let vault = app.buttons["Vault"].firstMatch
        XCTAssertTrue(vault.waitForExistence(timeout: 20), "Settings has no Vault row")
        vault.tap()
        let more = app.buttons["Anthropic API key options"]
        XCTAssertTrue(more.waitForExistence(timeout: 30), "no Cloud keys in Vault")
        XCTAssertTrue(text(app, "····4f2a · Claude Code on your Cloud tasks").exists, "the key's line isn't as drawn")
        XCTAssertTrue(app.buttons["OpenAI API key options"].exists, "no OpenAI key row")
        let auto = text(app, "Let Cloud tasks use your Anthropic API key without asking")
        XCTAssertEqual(auto.value as? String, "1", "Anthropic's Auto isn't on with its way at key")
        if env["TEXT"] == "large" {
            // Below the fold at AX3; a drag from off screen would swipe the app away.
            let heading = app.staticTexts["Cloud keys"].firstMatch
            for _ in 0..<8 where !(heading.isHittable && heading.frame.maxY < app.frame.height * 0.7) { app.swipeUp(velocity: .slow) }
            heading.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
                .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)),
                       withVelocity: .slow, thenHoldForDuration: 0.5)
            snap(app, "vault-largest-text")
            return
        }
        snap(app, "vault")

        more.tap()
        XCTAssertTrue(app.buttons["Replace"].waitForExistence(timeout: 5), "no Replace in the key's menu")
        XCTAssertTrue(app.buttons["Remove"].exists, "no Remove in the key's menu")
        snap(app, "vault-menu")
        dismissMenu(app)

        // Auto off here is "Sign in on each machine" there, and API key picked there is Auto on here.
        auto.tap()
        XCTAssertTrue(waitFor(auto, value: "0"), "Auto didn't turn off")
        app.navigationBars.buttons.firstMatch.tap()
        app.buttons["Cloud"].firstMatch.tap()
        let way = app.buttons["Cloud tasks use, Sign in on each machine"].firstMatch
        XCTAssertTrue(way.waitForExistence(timeout: 30), "Settings → Cloud didn't follow Vault's Auto")
        XCTAssertFalse(app.buttons["Cloud tasks use, API key"].exists, "a way still reads API key")
        way.tap()
        let key = menuItem(app, "API key")
        XCTAssertTrue(key.waitForExistence(timeout: 5), "no API key in Cloud tasks use")
        key.tap()
        XCTAssertTrue(app.buttons["Cloud tasks use, API key"].waitForExistence(timeout: 20), "Cloud tasks use didn't take API key")
        app.navigationBars.buttons.firstMatch.tap()
        app.buttons["Vault"].firstMatch.tap()
        XCTAssertTrue(more.waitForExistence(timeout: 20), "no Cloud keys on coming back")
        XCTAssertEqual(text(app, "Let Cloud tasks use your Anthropic API key without asking").value as? String, "1", "Vault didn't follow Cloud tasks use")

        more.tap()
        app.buttons["Remove"].tap()
        let confirm = app.buttons.matching(NSPredicate(format: "label == 'Remove'")).firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "Remove didn't ask first")
        XCTAssertTrue(text(app, "It goes from Settings → Cloud as well. Your next Cloud task signs in on its machine.").exists, "the confirm's words aren't as drawn")
        snap(app, "vault-remove")
        confirm.tap()
        XCTAssertTrue(waitGone(more), "the removed key stayed in Vault")
        XCTAssertTrue(app.buttons["OpenAI API key options"].exists, "Remove took the other key too")
        snap(app, "vault-removed")
    }

    private func waitFor(_ e: XCUIElement, value: String) -> Bool {
        XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", value), object: e)], timeout: 20) == .completed
    }

    private func waitGone(_ e: XCUIElement) -> Bool {
        XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: e)], timeout: 20) == .completed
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
}
