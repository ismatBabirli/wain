import XCTest

/// Wain Cloud's plans and spend on the iPhone (#255): Settings → Cloud's Plan, Usage and Biggest
/// spenders cards in each state the boards draw, Manage on wainhq.com on the US storefront alone,
/// a task paused at $0, the machine menu's "80% used", and the pushes at 80%, $0 and before a
/// deletion, a tap on one opening Settings → Cloud. `TEST=CloudBillingTests cloud-proof/proof.sh
/// ios light|dark [large]` sets it up; skipped without it.
final class CloudBillingTests: XCTestCase, CloudProof {
    private let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")

    func testPlansAndSpend() throws {
        var app = try paired(storefront: "GBR")
        openCloud(app)
        XCTAssertTrue(text(app, "$31.20 left").waitForExistence(timeout: 30), "no balance on Plorigo's plan")
        XCTAssertTrue(text(app, "Renews").exists, "no renewal under the plan")
        XCTAssertFalse(app.buttons["cloud.manage"].exists, "Manage on wainhq.com off the US storefront")
        snap(app, "plus")
        if env["TEXT"] == "large" {
            closeSheet(app)
            machineMenu80(app)
            return
        }

        app.swipeUp()
        XCTAssertTrue(text(app, "Biggest spenders").waitForExistence(timeout: 5), "no spenders card")
        snap(app, "plus-usage")
        app.buttons["cloud.showAll"].tap()
        XCTAssertTrue(text(app, "across 5 tasks").waitForExistence(timeout: 5), "Show all lists no spenders")
        snap(app, "spenders")
        app.navigationBars.buttons.firstMatch.tap()
        app.swipeDown()

        pickOrg(app, from: "Plorigo", to: "Chatale AI")
        XCTAssertTrue(text(app, "Chatale AI has used 80%").waitForExistence(timeout: 20), "no 80% strip")
        snap(app, "chatale-82")
        pickOrg(app, from: "Chatale AI", to: "Side Projects")
        XCTAssertTrue(text(app, "Side Projects has no Cloud plan.").waitForExistence(timeout: 20), "no no-plan row")
        snap(app, "no-plan")
        pickOrg(app, from: "Side Projects", to: "Plorigo")

        for (state, words) in [("out", "Plorigo is out of Cloud time"), ("lapse7", "will be deleted on"),
                               ("lapse1", "Tomorrow,"), ("deleted", "were deleted on")] {
            scenario(["plorigo": state])
            reopenCloud(app)
            XCTAssertTrue(text(app, words).waitForExistence(timeout: 20), "no \(state) words")
            snap(app, "plorigo-\(state)")
        }

        // A task whose machine paused at $0 says so at the end of its chat.
        scenario(["plorigo": "out", "phases": ["c1": "paused"], "pausedFor": ["c1": "no_credit"]])
        app.navigationBars.buttons.firstMatch.tap()
        closeSheet(app)
        openChat(app, "Fix the login redirect loop")
        XCTAssertTrue(text(app, "Paused: Plorigo is out of Cloud time.").waitForExistence(timeout: 30), "no paused line")
        snap(app, "task-paused")
        app.navigationBars.buttons.element(boundBy: 0).tap()

        machineMenu80(app)

        // The US storefront alone links out.
        app.terminate()
        app = launch(storefront: "USA")
        scenario([:])
        openCloud(app)
        XCTAssertTrue(app.buttons["cloud.manage"].waitForExistence(timeout: 30), "no Manage on wainhq.com on the US storefront")
        snap(app, "manage-us")
        closeSheet(app)

        // The warnings the server held while the relay said push off go out once it is on.
        XCUIDevice.shared.perform(NSSelectorFromString("pressLockButton"))
        scenario(["pushes": true, "plorigo": "out"])
        XCTAssertTrue(notification("Plorigo is out of Cloud time").waitForExistence(timeout: 40), "no $0 push")
        XCTAssertTrue(notification("Chatale AI has used 80%").waitForExistence(timeout: 20), "no 80% push")
        snap(springboard, "pushes-80-and-0")
        scenario(["pushes": true, "plorigo": "lapse7"])
        XCTAssertTrue(notification("will be deleted on").waitForExistence(timeout: 40), "no 7-day push")
        scenario(["pushes": true, "plorigo": "lapse1"])
        let day = notification("Tomorrow,")
        XCTAssertTrue(day.waitForExistence(timeout: 40), "no 1-day push")
        snap(springboard, "pushes-7-and-1")

        // A tap on the lock screen waits for an unlock, so unlock and tap it in Notification Center.
        XCUIDevice.shared.press(.home)
        sleep(1)
        if !springboard.icons.firstMatch.isHittable { XCUIDevice.shared.press(.home); sleep(1) }
        springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.005))
            .press(forDuration: 0.1, thenDragTo: springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.7)))
        XCTAssertTrue(day.waitForExistence(timeout: 10), "no 1-day warning in Notification Center")
        day.tap()
        // A stack opens out on the first tap and opens the app on the next.
        if !app.wait(for: .runningForeground, timeout: 3) { day.tap() }
        XCTAssertTrue(app.buttons["Organization, Plorigo"].waitForExistence(timeout: 20), "the push opened no Settings → Cloud on Plorigo")
        XCTAssertTrue(text(app, "Tomorrow,").waitForExistence(timeout: 20), "Settings → Cloud doesn't show the deletion")
        snap(app, "push-opened")
        scenario([:])
    }

    // MARK: Steps

    private func paired(storefront: String) throws -> XCUIApplication {
        let app = try paired(allowAlerts: true)
        app.terminate()
        return launch(storefront: storefront)
    }

    /// Again, servers kept: `paired()` cleared them on its own launch.
    private func launch(storefront: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-pushRelay", "http://127.0.0.1:9", "-storefront", storefront]
        if env["TEXT"] == "large" {
            app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
        }
        app.launch()
        return app
    }

    /// Chatale AI at 80% pays for the repo: its Cloud row carries the mark.
    private func machineMenu80(_ app: XCUIApplication) {
        scenario(["holds": ["plorigo/wain": ["o2"], "plorigo/site": ["o2"]]])
        openNewTask(app)
        pickLocal(app, "wain")
        app.buttons["row.Machine"].tap()
        XCTAssertTrue(menuItem(app, "Cloud").waitForExistence(timeout: 20), "no Cloud row")
        XCTAssertTrue(text(app, "80% used").waitForExistence(timeout: 20), "the Cloud row has no 80% mark")
        snap(app, "machine-menu-80")
        dismissMenu(app)
        app.buttons["Cancel"].firstMatch.tap()
    }

    /// Settings sits in the machines sheet, behind the tabs' machines button.
    private func openCloud(_ app: XCUIApplication) {
        let machines = app.buttons["machines"].firstMatch
        XCTAssertTrue(machines.waitForExistence(timeout: 30), "no machines button")
        machines.tap()
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5), "no Settings in the machines sheet")
        app.buttons["Settings"].tap()
        let row = app.buttons["Cloud"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 30), "Settings has no Cloud row")
        row.tap()
    }

    /// Back out of Cloud and in again, which reads the plan afresh.
    private func reopenCloud(_ app: XCUIApplication) {
        app.navigationBars.buttons.firstMatch.tap()
        let row = app.buttons["Cloud"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10), "Settings has no Cloud row")
        row.tap()
    }

    private func closeSheet(_ app: XCUIApplication) {
        app.swipeDown(velocity: .fast)
        sleep(1)
        if app.buttons["Settings"].exists { app.swipeDown(velocity: .fast) }
        sleep(1)
    }

    private func pickOrg(_ app: XCUIApplication, from: String, to: String) {
        app.buttons["Organization, \(from)"].tap()
        XCTAssertTrue(app.buttons[to].waitForExistence(timeout: 5), "no \(to) in the organization menu")
        app.buttons[to].tap()
    }

    private func text(_ app: XCUIApplication, _ words: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
    }

    private func notification(_ words: String) -> XCUIElement {
        springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
    }
}
