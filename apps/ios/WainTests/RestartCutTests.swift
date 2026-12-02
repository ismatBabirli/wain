import XCTest
@testable import Wain

/// A server restart's line (#165): where it lands in the turns, and what it says.
final class RestartCutTests: XCTestCase {
    private func events(_ lines: [(String, String)]) throws -> [AgentEvent] {
        try lines.map { id, payload in
            try JSONDecoder().decode(AgentEvent.self, from: Data(#"{"id":"\#(id)","sessionId":"s","ts":null,"subagent":null,"payload":\#(payload)}"#.utf8))
        }
    }

    private func cut(_ outcome: String, cause: String = "restart", extra: String = "") -> String {
        #"{"type":"restart_cut","outcome":"\#(outcome)","cause":"\#(cause)","subagents":[]\#(extra)}"#
    }

    /// The cut turn never closes, so the line closes it, and the hidden resume draws no bubble.
    func testLineSitsUnderTheCutTurn() throws {
        let turns = buildTurns(try events([
            ("p", #"{"type":"user_message","text":"push it"}"#),
            ("t", #"{"type":"tool_call_started","callId":"a","name":"Bash","input":{"command":"git push"}}"#),
            ("r", cut("resumed")),
            ("k", #"{"type":"user_message","text":"[Wain: …]","kickoff":true}"#),
            ("d", #"{"type":"assistant_text","text":"Checking whether it landed."}"#),
        ]), busy: false)
        XCTAssertEqual(turns.count, 2)
        XCTAssertEqual(turns[0].secrets.map(\.id), ["r"])
        XCTAssertNil(turns[1].prompt)
        XCTAssertTrue(turns[1].lead.isEmpty)
    }

    func testWords() throws {
        func line(_ json: String, now: Date = .now) throws -> String? {
            guard case .restartCut(let c) = try events([("x", json)])[0].payload else { return "not decoded" }
            return c.line(now: now)
        }
        XCTAssertEqual(try line(cut("resumed")), "Resumed after a restart")
        XCTAssertEqual(try line(cut("resumed", cause: "update")), "Resumed after an update")
        XCTAssertEqual(try line(#"{"type":"restart_cut","outcome":"resumed","cause":"crash","subagents":["a","b"]}"#),
                       "Resumed after a restart · 2 subagents were stopped")
        XCTAssertEqual(try line(cut("cut_again")), "Cut off by a restart again. Not resumed, to avoid a loop.")
        XCTAssertEqual(try line(cut("stopped", cause: "server_stop")), "Stopped by `wain server stop`.")
        let now = try XCTUnwrap(parseDate("2026-12-05T14:00:00Z"))
        XCTAssertEqual(try line(cut("too_old", extra: #","at":"2026-12-02T13:00:00Z""#), now: now),
                       "Not resumed: a restart cut this off 3 days ago.")
        XCTAssertNil(try line(cut("later")), "an outcome this build cannot spell drew a line")
    }
}
