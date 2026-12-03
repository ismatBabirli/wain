import XCTest

/// Issues, PRs and tickets named in a bot's and a task's reply (#191): a bare
/// Linear ID links, a tap opens the issue screen over the chat and Close comes
/// back to it, a PR opens Safari, and what must stay plain stays plain. Against
/// a server `scripts/issue_links_seed.py` made, with a Linear key connected:
///   TEST_RUNNER_WAIN_URL=ws://127.0.0.1:47191 TEST_RUNNER_WAIN_TOKEN=… xcodebuild test …
/// and, for `testOlderServer`, a wain-serve from before #191 on another copy of the seed.
final class IssueLinkTests: XCTestCase {
    private var env: [String: String] { ProcessInfo.processInfo.environment }

    func testIssueLinks() throws {
        let app = try connected()
        app.tab("Bots")
        let bot = app.staticTexts["Scout"].firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 20), "no bot row")
        bot.tap()

        let ticket = app.links["PLO-637"].firstMatch
        XCTAssertTrue(ticket.waitForExistence(timeout: 20), "PLO-637 is not a link: \(app.links.allElementsBoundByIndex.map(\.label))")
        for linked in ["#PLO-671", "ismatbabirli/wain#191", "ismatbabirli/wain#197"] {
            XCTAssertTrue(app.links[linked].exists, "\(linked) is not a link")
        }
        for plain in ["#84", "#109", "UTF-8", "SHA-256", "GPT-5", "ABC-12", "plo-637-app-attest", "docs/PLO-637.md"] {
            XCTAssertFalse(app.links[plain].exists, "\(plain) linked")
        }
        // The code span's PLO-637 is the second one and must not be a link.
        XCTAssertEqual(app.links.matching(NSPredicate(format: "label == 'PLO-637'")).count, 1, "PLO-637 in code linked")
        sleep(1)
        snap(app, "1-bot-reply")

        ticket.tap()
        XCTAssertTrue(app.navigationBars["PLO-637"].waitForExistence(timeout: 10), "the ticket did not open")
        sleep(2)
        snap(app, "2-ticket-open")
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(ticket.waitForExistence(timeout: 10), "Close did not come back to the chat")
        sleep(1)
        snap(app, "3-back-in-chat")

        app.links["ismatbabirli/wain#191"].tap()
        XCTAssertTrue(app.navigationBars["#191"].waitForExistence(timeout: 10), "the GitHub issue did not open")
        sleep(2)
        snap(app, "4-github-issue-open")
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(ticket.waitForExistence(timeout: 10))

        // A bare owner/repo#N that is really a PR: Safari, at the PR.
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        app.links["ismatbabirli/wain#197"].tap()
        XCTAssertTrue(safari.wait(for: .runningForeground, timeout: 15), "the PR did not open Safari")
        sleep(4)
        snap(safari, "5-pr-in-safari")
        app.activate()

        // A task's reply: its full issue URL opens the issue screen, its PR URL Safari.
        let back = app.buttons["BackButton"].firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 10))
        sleep(1)
        back.tap()
        XCTAssertTrue(app.tabBars.buttons["Tasks"].waitForExistence(timeout: 10), "Back did not leave the chat")
        app.tab("Tasks")
        let task = app.staticTexts["Ship links"].firstMatch
        XCTAssertTrue(task.waitForExistence(timeout: 20), "no task row")
        task.tap()
        let issueUrl = app.links["https://github.com/ismatbabirli/wain/issues/191"].firstMatch
        XCTAssertTrue(issueUrl.waitForExistence(timeout: 20), "the issue URL is not a link")
        XCTAssertTrue(app.links["PLO-637"].exists, "a task's bare PLO-637 is not a link")
        sleep(1)
        snap(app, "6-task-reply")
        issueUrl.tap()
        XCTAssertTrue(app.navigationBars["#191"].waitForExistence(timeout: 10), "the task's issue URL did not open")
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(issueUrl.waitForExistence(timeout: 10))
        app.links["https://github.com/ismatbabirli/wain/pull/197"].tap()
        XCTAssertTrue(safari.wait(for: .runningForeground, timeout: 15), "the task's PR URL did not open Safari")
        app.activate()
    }

    /// A server from before #191 (`TEST_RUNNER_WAIN_OLD_URL`, the same seed): bare IDs stay
    /// plain, `owner/repo#N` still links, and an issue opens in Safari, never the issue screen.
    func testOlderServer() throws {
        guard let url = env["WAIN_OLD_URL"], let token = env["WAIN_OLD_TOKEN"] else {
            throw XCTSkip("set TEST_RUNNER_WAIN_OLD_URL and TEST_RUNNER_WAIN_OLD_TOKEN")
        }
        let app = try connected(url: url, token: token)
        app.tab("Bots")
        let bot = app.staticTexts["Scout"].firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 20), "no bot row")
        bot.tap()
        let issue = app.links["ismatbabirli/wain#191"].firstMatch
        XCTAssertTrue(issue.waitForExistence(timeout: 20), "owner/repo#N is not a link")
        XCTAssertFalse(app.links["PLO-637"].exists, "a bare ID linked with no workspace")
        sleep(1)
        snap(app, "7-older-server")
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        issue.tap()
        XCTAssertTrue(safari.wait(for: .runningForeground, timeout: 15), "the issue did not open Safari")
        app.activate()
    }

    private func connected(url: String? = nil, token: String? = nil) throws -> XCUIApplication {
        guard let url = url ?? env["WAIN_URL"], let token = token ?? env["WAIN_TOKEN"] else {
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
