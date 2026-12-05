import XCTest

/// Settings › Cloud's GitHub card and a task's lost-access line (#254), a screenshot of each
/// state, against a real server signed in to a dev site whose control port flips what the site
/// answers (`/phase/base`, `unlinked`, `suspended`, `noorg`), and whose task `WAIN_TASK` holds a
/// `cloud_github_lost` line:
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:… TEST_RUNNER_WAIN_TOKEN=… TEST_RUNNER_WAIN_CONTROL=http://127.0.0.1:…
///   TEST_RUNNER_WAIN_TASK=… TEST_RUNNER_WAIN_SHOTS=<dir> TEST_RUNNER_WAIN_SUFFIX=dark
/// `TEST_RUNNER_WAIN_CLOUD_ONLY=1` shoots the Cloud page alone, for light and the largest text.
final class CloudSettingsTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testCloudScreens() throws {
        guard let url = env["WAIN_URL"], let token = env["WAIN_TOKEN"], let control = env["WAIN_CONTROL"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_URL, _TOKEN and _CONTROL")
        }
        phase(control, "base")
        let app = XCUIApplication()
        app.launchArguments = ["-servers", ""]
        app.launch()
        var link = URLComponents(string: "wain://connect")!
        link.queryItems = [.init(name: "url", value: url), .init(name: "token", value: token), .init(name: "name", value: "Studio Mac")]
        app.open(link.url!)
        XCTAssertTrue(app.buttons["Add"].waitForExistence(timeout: 10), "the link opened no add sheet")
        app.buttons["Add"].tap()
        let deny = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Don’t Allow"]
        if deny.waitForExistence(timeout: 3) { deny.tap() }

        // Settings sits in the machines sheet, behind the tabs' machines button.
        let machines = app.buttons["machines"].firstMatch
        XCTAssertTrue(machines.waitForExistence(timeout: 20), "no machines button")
        machines.tap()
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5), "no Settings in the machines sheet")
        app.buttons["Settings"].tap()
        openCloud(app)
        XCTAssertTrue(text(app, "Linked as ismatBabirli").waitForExistence(timeout: 30), "no linked account")
        XCTAssertTrue(text(app, "GitHub organization · All repositories").waitForExistence(timeout: 10), "no plorigo row")
        sleep(1)
        snap(app, "cloud")
        if env["WAIN_CLOUD_ONLY"] != nil { return }

        let picker = app.buttons["Organization, Plorigo"]
        picker.tap()
        XCTAssertTrue(app.buttons["Chatale AI"].waitForExistence(timeout: 5), "no organization menu")
        sleep(1)
        snap(app, "org-picker")
        app.buttons["Chatale AI"].tap()
        let chatale = app.buttons["chatale-ai options"]
        XCTAssertTrue(chatale.waitForExistence(timeout: 20), "no chatale-ai row")
        chatale.tap()
        app.buttons["Show repositories"].tap()
        XCTAssertTrue(text(app, "chatale-app").waitForExistence(timeout: 20), "no repositories")
        sleep(1)
        snap(app, "repos")
        app.navigationBars.buttons.firstMatch.tap()
        app.buttons["Organization, Chatale AI"].tap()
        app.buttons["Plorigo"].tap()

        let owner = app.buttons["plorigo options"]
        XCTAssertTrue(owner.waitForExistence(timeout: 20), "no plorigo row")
        owner.tap()
        XCTAssertTrue(app.buttons["Show repositories"].waitForExistence(timeout: 5), "no owner menu")
        sleep(1)
        snap(app, "owner-menu")
        app.buttons["Disconnect"].tap()
        XCTAssertTrue(text(app, "Disconnect plorigo from Plorigo?").waitForExistence(timeout: 5), "no disconnect confirm")
        sleep(1)
        snap(app, "disconnect")
        // iOS 26 draws the confirm as a popover, which hides Cancel: a tap outside is its cancel.
        if app.buttons["Cancel"].exists { app.buttons["Cancel"].tap() }
        else { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap() }
        XCTAssertTrue(app.buttons["plorigo options"].waitForExistence(timeout: 5), "the confirm stayed open")

        reopen(app, control, "unlinked")
        XCTAssertTrue(text(app, "Not linked").waitForExistence(timeout: 30), "still linked")
        sleep(1)
        snap(app, "not-linked")

        reopen(app, control, "suspended")
        XCTAssertTrue(text(app, "Not connected").waitForExistence(timeout: 30), "still connected")
        sleep(1)
        snap(app, "not-connected")

        reopen(app, control, "noorg")
        XCTAssertTrue(text(app, "Cloud belongs to an organization.").waitForExistence(timeout: 30), "still in an org")
        sleep(1)
        snap(app, "no-org")

        // Closed to the account: back in Settings, the Cloud row goes.
        phase(control, "closed")
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.buttons["Cloud"].firstMatch.waitForNonExistence(timeout: 30), "the Cloud row stayed")
        sleep(1)
        snap(app, "settings-closed")
        phase(control, "base")

        guard let task = env["WAIN_TASK"] else { return }
        app.navigationBars.buttons.firstMatch.tap()
        app.tab("Tasks")
        let row = app.staticTexts[task].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20), "no row \(task)")
        row.tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Lost access to")).firstMatch
            .waitForExistence(timeout: 20), "no lost-access line")
        sleep(1)
        snap(app, "lost")
    }

    private func openCloud(_ app: XCUIApplication) {
        let row = app.buttons["Cloud"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10), "Settings has no Cloud row")
        row.tap()
    }

    /// Back out of Cloud and in again, which reads the card afresh.
    private func reopen(_ app: XCUIApplication, _ control: String, _ name: String) {
        phase(control, name)
        app.navigationBars.buttons.firstMatch.tap()
        openCloud(app)
    }

    private func phase(_ control: String, _ name: String) {
        let done = expectation(description: name)
        URLSession.shared.dataTask(with: URL(string: "\(control)/phase/\(name)")!) { _, response, _ in
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200, "phase \(name)")
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: 20)
    }

    private func text(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = app.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = env["WAIN_SHOTS"] {
            let file = "\(name)-\(env["WAIN_SUFFIX"] ?? "shot").png"
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent(file))
        }
    }
}
