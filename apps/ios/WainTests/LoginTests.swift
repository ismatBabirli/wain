import XCTest
@testable import Wain

/// A login card's wire shape, which closes draw a line, and that a task's ask of its
/// bot is a line in its own chat rather than a card (#168).
final class LoginTests: XCTestCase {
    private func events(_ lines: [(String, String)]) throws -> [AgentEvent] {
        try lines.map { id, payload in
            try JSONDecoder().decode(AgentEvent.self, from: Data(#"{"id":"\#(id)","sessionId":"s","ts":null,"subagent":null,"payload":\#(payload)}"#.utf8))
        }
    }

    private func asked(bot: Bool = false) -> String {
        #"{"type":"browser_login_requested","requestId":"r","what":"Log in to linear.app","reason":"To read the board.","site":"linear.app","url":"https://linear.app/login","bot":\#(bot)}"#
    }
    private func answered(_ outcome: String) -> String {
        #"{"type":"browser_login_answered","requestId":"r","site":"linear.app","outcome":"\#(outcome)"}"#
    }

    func testTheCardDecodesAndIsThisChatsOwn() throws {
        let e = try events([("q", asked())])[0]
        guard case .loginRequested(let r) = e.payload else { return XCTFail("not a login card: \(e.payload)") }
        XCTAssertEqual(r.site, "linear.app")
        XCTAssertEqual(r.url, "https://linear.app/login")
        XCTAssertEqual(e.payload.cardId, "r")
        XCTAssertTrue(e.payload.isOwnCard)
        XCTAssertFalse(try events([("q", asked(bot: true))])[0].payload.isOwnCard)
    }

    func testDoneAndDeclinedDrawALineAndTheRestNothing() throws {
        for (outcome, draws) in [("done", true), ("declined", true), ("withdrawn", false), ("replaced", false)] {
            let turns = buildTurns(try events([
                ("p", #"{"type":"user_message","text":"read the board"}"#),
                ("q", asked()),
                ("a", answered(outcome)),
            ]), busy: true)
            XCTAssertEqual(turns.flatMap { $0.lead + $0.secrets }.map(\.id), draws ? ["a"] : [], outcome)
            XCTAssertEqual(botItems(try events([("a", answered(outcome))])).count, draws ? 1 : 0, outcome)
        }
    }

    /// A card's Log in finds the agent's tab by the site the server named, `www.` and all.
    @MainActor func testSiteOfMatchesTheServersHost() {
        XCTAssertEqual(ServerBrowsers.site(of: "https://www.linear.app/login?next=/"), "linear.app")
        XCTAssertEqual(ServerBrowsers.site(of: "http://localhost:7563/board.html"), "localhost")
        XCTAssertEqual(ServerBrowsers.site(of: "about:blank"), "")
    }

    func testAskOfItsBotIsALine() throws {
        let turns = buildTurns(try events([
            ("p", #"{"type":"user_message","text":"read the board"}"#),
            ("q", asked(bot: true)),
        ]), busy: true)
        XCTAssertEqual(turns.flatMap { $0.lead + $0.secrets }.map(\.id), ["q"])
    }
}
