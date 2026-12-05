import XCTest
@testable import Wain

/// Where a secret card's line lands in a task's turns, that the prompt carrying the
/// secret's path draws no bubble, and the picker's search.
final class SecretTests: XCTestCase {
    private func events(_ lines: [(String, String)]) throws -> [AgentEvent] {
        try lines.map { id, payload in
            try JSONDecoder().decode(AgentEvent.self, from: Data(#"{"id":"\#(id)","sessionId":"s","ts":null,"subagent":null,"payload":\#(payload)}"#.utf8))
        }
    }

    private let asked = #"{"type":"secret_requested","requestId":"r","name":"GH_TOKEN","reason":"gh login"}"#
    private func answered(_ outcome: String) -> String {
        #"{"type":"secret_answered","requestId":"r","name":"GH_TOKEN","outcome":"\#(outcome)"}"#
    }

    /// The server logs the path's prompt, then the answer; either order leads the new turn.
    func testAnswerLeadsTheTurnItsPathOpens() throws {
        let path = #"{"type":"user_message","text":"GH_TOKEN is at /x","kickoff":true}"#
        for (first, second) in [(("k", path), ("a", answered("saved"))), (("a", answered("saved")), ("k", path))] {
            let turns = buildTurns(try events([
                ("p", #"{"type":"user_message","text":"log in"}"#),
                ("q", asked),
                ("t", #"{"type":"assistant_text","text":"Asked for it."}"#),
                ("c", #"{"type":"turn_completed","status":"completed"}"#),
                first, second,
                ("d", #"{"type":"assistant_text","text":"Done."}"#),
            ]), busy: false)
            XCTAssertEqual(turns.count, 2)
            XCTAssertNil(turns[1].prompt, "the path's prompt drew a bubble")
            XCTAssertEqual(turns[1].lead.map(\.id), ["a"])
            XCTAssertTrue(turns[1].secrets.isEmpty)
            XCTAssertTrue(turns[0].secrets.isEmpty && turns[0].lead.isEmpty, "the ask itself drew a line")
        }
    }

    /// Answered while the agent still works: the path's prompt is queued into that turn, and still no bubble.
    func testQueuedPathDrawsNoBubble() throws {
        let turns = buildTurns(try events([
            ("p", #"{"type":"user_message","text":"log in"}"#),
            ("q", asked),
            ("t", #"{"type":"assistant_text","text":"Asked; carrying on."}"#),
            ("k", #"{"type":"user_message","text":"GH_TOKEN is at /x","queued":true,"kickoff":true}"#),
            ("a", answered("saved")),
        ]), busy: true)
        XCTAssertEqual(turns.count, 1)
        XCTAssertFalse(turns[0].work.contains { $0.isPrompt }, "the queued path drew a bubble")
        XCTAssertEqual(turns[0].secrets.map(\.id), ["a"])
    }

    /// A task's ask of its bot elsewhere is a line in its own turn, never a card.
    func testAskOfItsBotIsALine() throws {
        let turns = buildTurns(try events([
            ("p", #"{"type":"user_message","text":"log in"}"#),
            ("t", #"{"type":"assistant_text","text":"Asking my bot."}"#),
            ("q", #"{"type":"secret_requested","requestId":"r","name":"GH_TOKEN","reason":"gh login","bot":true}"#),
        ]), busy: true)
        XCTAssertEqual(turns.count, 1)
        XCTAssertEqual(turns[0].secrets.map(\.id), ["q"])
    }

    func testReplacedCardDrawsNothing() throws {
        let turns = buildTurns(try events([("p", #"{"type":"user_message","text":"x"}"#), ("a", answered("replaced"))]), busy: false)
        XCTAssertTrue(turns.allSatisfy { $0.secrets.isEmpty && $0.lead.isEmpty })
        XCTAssertTrue(botItems(try events([("a", answered("replaced"))])).isEmpty)
        XCTAssertEqual(botItems(try events([("a", answered("declined"))])).count, 1)
    }

    /// The desktop's and Android's rule: every word, case aside, `_` as a space.
    func testSearchMatchesEveryWord() {
        let names = ["GITHUB_TOKEN", "GH_TOKEN", "OPENAI_API_KEY", "STRIPE_KEY"]
        XCTAssertEqual(matchSecrets(names, "github token"), ["GITHUB_TOKEN"])
        XCTAssertEqual(matchSecrets(names, "token"), ["GITHUB_TOKEN", "GH_TOKEN"])
        XCTAssertEqual(matchSecrets(names, "key_open"), ["OPENAI_API_KEY"])
        XCTAssertEqual(matchSecrets(names, "  "), names)
        XCTAssertTrue(matchSecrets(names, "aws").isEmpty)
    }

    private func ask(_ id: String, _ name: String, group: String? = "g", closest: String? = nil, saved: [String]? = nil) -> String {
        let g = group.map { #","group":"\#($0)""# } ?? ""
        let c = closest.map { #","closest":"\#($0)""# } ?? ""
        let s = saved.map { #","savedNames":["\#($0.joined(separator: #"",""#))"]"# } ?? ""
        return #"{"type":"secret_requested","requestId":"\#(id)","name":"\#(name)","reason":"test"\#(g)\#(c)\#(s)}"#
    }

    private func request(_ e: AgentEvent) -> SecretRequest {
        guard case .secretRequested(let r) = e.payload else { fatalError("not a secret ask") }
        return r
    }

    /// One `wain secret request A B C` is one card where its first open ask stands; the
    /// rest draw nothing, an ungrouped ask draws itself, and one answered leaves the rest grouped.
    func testGroupDrawsOneCardAtItsFirst() throws {
        let open = try events([("1", ask("a", "A")), ("2", ask("b", "B")), ("3", ask("x", "X", group: nil)), ("4", ask("c", "C"))])
        let asks = open.map(request)
        XCTAssertEqual(secretGroup(open, asks[0]).map(\.requestId), ["a", "b", "c"])
        XCTAssertTrue(secretGroup(open, asks[1]).isEmpty)
        XCTAssertTrue(secretGroup(open, asks[3]).isEmpty)
        XCTAssertEqual(secretGroup(open, asks[2]).map(\.requestId), ["x"])
        let left = Array(open.dropFirst())
        XCTAssertEqual(secretGroup(left, asks[1]).map(\.requestId), ["b", "c"])
        XCTAssertEqual(secretGroup(Array(open.suffix(1)), asks[3]).map(\.requestId), ["c"])
    }

    /// A list keeps one card per group, under the group's slot, as its first ask leaves.
    func testOneCardEachKeepsItsSlot() throws {
        let open = try events([("1", ask("a", "A")), ("2", ask("b", "B")), ("3", ask("x", "X", group: nil)), ("4", ask("c", "C"))])
        let slots = oneCardEach(open).map(\.slot)
        XCTAssertEqual(slots.count, 2)
        XCTAssertEqual(oneCardEach(open).map(\.id), ["1", "3"])
        XCTAssertEqual(oneCardEach(Array(open.dropFirst())).map(\.slot), [slots[0], "3"])
        XCTAssertEqual(oneCardEach(Array(open.dropFirst())).map(\.id), ["2", "3"])
    }

    /// The answers go out one per ask: declined as its id alone, saved with the pick,
    /// pasted trimmed and kept wherever Auto is on; the card's × declines every row.
    func testAnswersPayload() throws {
        let asks = try events([
            ("1", ask("a", "A", closest: "A", saved: ["A", "A_TEST"])),
            ("2", ask("b", "B")),
            ("3", ask("c", "C")),
            ("4", ask("d", "D")),
        ]).map(request)
        var fields: [String: SecretField] = [:]
        var a = SecretField(asks[0])
        XCTAssertFalse(a.pasting)
        a.pick = "A_TEST"
        a.auto = true
        fields["a"] = a
        var b = SecretField(asks[1])
        XCTAssertTrue(b.pasting)
        b.value = "  made-up-value \n"
        b.auto = true
        fields["b"] = b
        var c = SecretField(asks[2])
        c.value = "other-made-up"
        c.keep = true
        fields["c"] = c
        var d = SecretField(asks[3])
        d.value = "dropped"
        d.declined = true
        fields["d"] = d

        XCTAssertEqual(secretAnswers(asks, fields, declineAll: false), [
            ["requestId": .string("a"), "useSaved": .bool(true), "always": .bool(true), "from": .string("A_TEST")],
            ["requestId": .string("b"), "value": .string("made-up-value"), "keep": .bool(true), "always": .bool(true)],
            ["requestId": .string("c"), "value": .string("other-made-up"), "keep": .bool(true), "always": .bool(false)],
            ["requestId": .string("d")],
        ])
        XCTAssertEqual(secretAnswers(asks, fields, declineAll: true), asks.map { ["requestId": .string($0.requestId)] })
        // A row never touched answers from its start: a saved one with its closest, a new one empty.
        XCTAssertEqual(secretAnswers(Array(asks.prefix(2)), [:], declineAll: false), [
            ["requestId": .string("a"), "useSaved": .bool(true), "always": .bool(false), "from": .string("A")],
            ["requestId": .string("b"), "value": .string(""), "keep": .bool(false), "always": .bool(false)],
        ])
    }

    /// The line under a card says what happens to what was pasted.
    func testLifeLine() {
        XCTAssertEqual(secretLifeLine(keeps: nil, task: nil), "Kept out of chat and logs. Unsaved ones deleted in 24 hours.")
        XCTAssertEqual(secretLifeLine(keeps: true, task: nil), "Kept out of chat and logs. Saved on this machine.")
        XCTAssertEqual(secretLifeLine(keeps: false, task: nil), "Kept out of chat and logs. Deleted in 24 hours.")
    }
}
