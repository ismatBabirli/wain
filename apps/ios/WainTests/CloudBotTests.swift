import XCTest
@testable import Wain

/// A bot on its own Wain Cloud machine on the phone (#258): who may pay, the size it starts
/// at, the Bots section's words, and the lines and routine prompts its chat draws.
@MainActor
final class CloudBotTests: XCTestCase {
    private func state(_ json: String) throws -> CloudState {
        try JSONDecoder().decode(CloudState.self, from: Data(json.utf8))
    }

    private func cloud(_ orgs: String) throws -> CloudState {
        try state("""
        {"signedIn": true, "sizes": [{"id": "2cpu-4gb", "name": "2 vCPU · 4 GB"}, {"id": "4cpu-8gb", "name": "4 vCPU · 8 GB"},
         {"id": "8cpu-16gb", "name": "8 vCPU · 16 GB"}], "defaultSize": "4cpu-8gb", "orgs": [\(orgs)]}
        """)
    }

    private let free = #"{"id": "o2", "name": "Chatale AI", "bots": false, "blocked": {"8cpu-16gb": "Plus and up"}}"#
    private let plus = #"{"id": "o1", "name": "Plorigo", "bots": true, "botSize": "2cpu-4gb", "blocked": {}}"#

    private func events(_ payloads: [String]) throws -> [AgentEvent] {
        try payloads.enumerated().map { i, payload in
            try JSONDecoder().decode(AgentEvent.self, from: Data(#"{"id":"e\#(i)","sessionId":"s","ts":null,"subagent":null,"payload":\#(payload)}"#.utf8))
        }
    }

    // MARK: Who pays

    /// The first org that can pay is picked, at its own size for bots; a Free one says why it can't.
    func testPayerSkipsAFreeOrg() throws {
        let s = try cloud("\(free), \(plus)")
        XCTAssertEqual(CloudBotText.refusal(s.orgs![0]), "Bots on Cloud need Plus or Pro")
        XCTAssertNil(CloudBotText.refusal(s.orgs![1]))
        XCTAssertEqual(CloudBotText.pick(s), BotCloudPick(org: s.orgs![1], size: "2cpu-4gb"))
    }

    /// A size the plan doesn't take falls back to the default.
    func testStartSizeLeavesABlockedSize() throws {
        let s = try cloud(#"{"id": "o1", "name": "Plorigo", "bots": true, "botSize": "8cpu-16gb", "blocked": {"8cpu-16gb": "Pro"}}"#)
        XCTAssertEqual(CloudBotText.startSize(s, s.orgs![0]), "4cpu-8gb")
    }

    /// No Cloud choice for an account Cloud isn't open to, a site without bots on Cloud, or no sizes.
    func testCloudShownOnlyWhereOffered() throws {
        XCTAssertTrue(CloudBotText.shown(try cloud(free)))
        XCTAssertFalse(CloudBotText.shown(try cloud(#"{"id": "o1", "name": "Plorigo"}"#)))
        XCTAssertFalse(CloudBotText.shown(try state(#"{"signedIn": false, "orgs": []}"#)))
        XCTAssertFalse(CloudBotText.shown(try state(#"{"signedIn": true, "sizes": [], "orgs": [{"id": "o1", "name": "P", "bots": true}]}"#)))
        XCTAssertFalse(CloudBotText.shown(nil))
        // Every org on Free still shows Cloud, greyed with why; no payer to start on.
        XCTAssertNil(CloudBotText.pick(try cloud(free)))
    }

    func testTemplateMachineRow() throws {
        let s = try cloud(plus)
        XCTAssertEqual(CloudBotText.on(BotCloudPick(org: s.orgs![0], size: "4cpu-8gb"), s.sizes ?? []), "On Cloud · Plorigo · 4 vCPU · 8 GB")
    }

    // MARK: Bots section

    func testBotsSectionWords() throws {
        let card = try JSONDecoder().decode(OrgBots.self, from: Data("""
        {"defaultSize": "4cpu-8gb", "manage": true, "since": "2026-12-01T00:00:00.000Z", "bots": [
          {"id": "m1", "name": "Designer", "avatar": null, "size": "4cpu-8gb", "phase": "awake", "pausedFor": null, "line": null,
           "seconds": 115199, "cents": 310, "mine": true},
          {"id": "m2", "name": "Docs", "avatar": null, "size": "4cpu-8gb", "phase": "deleted", "pausedFor": null,
           "line": {"kind": "deleted", "text": "Docs's Cloud machine was deleted on 31 Jan: Plorigo had no Cloud plan or credit for 30 days."},
           "seconds": 0, "cents": 0, "mine": false}
        ]}
        """.utf8))
        XCTAssertEqual(CloudBotText.month(card.since), "December")
        XCTAssertEqual(CloudBotText.phase(card.bots[0]), "Awake")
        // 32 hours less a second is still 31 whole hours.
        XCTAssertEqual(CloudBotText.spend(card.bots[0]), "31 h · $3.10")
        XCTAssertNil(CloudBotText.phase(card.bots[1]))
        XCTAssertNil(CloudBotText.month(nil))
    }

    func testHeaderNamesThePayerUntilDeleted() throws {
        let m = try JSONDecoder().decode(CloudMachine.self, from: Data("""
        {"id": "m1", "phase": "paused", "org": {"id": "o1", "name": "Plorigo"}, "bot": {"name": "Designer", "line": null}}
        """.utf8))
        XCTAssertEqual(CloudBotText.header(m), "Cloud · Plorigo")
        XCTAssertNil(CloudText.notice(m), "a bot's machine says its own lines in its chat")
        let gone = try JSONDecoder().decode(CloudMachine.self, from: Data("""
        {"id": "m1", "phase": "deleted", "org": {"id": "o1", "name": "Plorigo"}, "deletedAt": "2027-01-31T00:00:00Z", "deletedFor": "lapsed"}
        """.utf8))
        XCTAssertEqual(CloudBotText.header(gone), "No Cloud machine")
    }

    // MARK: Its chat

    func testLineKindsByTheSitesWords() {
        XCTAssertEqual(CloudBotText.lineKind("Skipped: Plorigo is out of Cloud time."), "skipped")
        XCTAssertEqual(CloudBotText.lineKind("Waiting for a free Cloud machine"), "waiting")
        XCTAssertEqual(CloudBotText.lineKind("Plorigo has no Cloud plan or credit. Designer's Cloud machine will be deleted on 31 Jan."), "deletes")
        XCTAssertEqual(CloudBotText.lineKind("Designer's Cloud machine was deleted on 31 Jan: Plorigo had no Cloud plan or credit for 30 days."), "deleted")
        XCTAssertEqual(CloudBotText.lineKind("Plorigo is on Free. Bots on Cloud need Plus or Pro."), "info")
        XCTAssertEqual(CloudBotText.lineKind("Plorigo is out of Cloud time."), "info")
        XCTAssertNil(CloudBotText.lineKind("Switched to Sonnet for this session."))
        XCTAssertEqual(CloudBotText.kind(CloudBotLine(kind: "needs_plan", text: "x")), "info")
        XCTAssertEqual(CloudBotText.kind(CloudBotLine(kind: "deletes", text: "x")), "deletes")
    }

    /// A routine's prompt draws once per run, however often the run reports; a skipped run's
    /// notice draws its prompt above the line; a notice that isn't Cloud's draws plain.
    func testRoutinePromptsAndCloudLines() throws {
        let from = #""from": {"sessionId": "run1", "title": "Morning check", "routine": true, "prompt": "Check yesterday's merged PRs."}"#
        let items = botItems(try events([
            #"{"type": "user_message", "text": "Report", \#(from)}"#,
            #"{"type": "notice", "text": "Waiting for a free Cloud machine"}"#,
            #"{"type": "assistant_text", "text": "Two PRs changed the settings cards."}"#,
            #"{"type": "user_message", "text": "More", \#(from)}"#,
            #"{"type": "notice", "text": "Skipped: Plorigo is out of Cloud time.", "routine": {"name": "Morning check", "prompt": "Check yesterday's merged PRs."}}"#,
            #"{"type": "notice", "text": "Switched to Sonnet for this session."}"#,
        ]))
        let drawn = items.map { item -> String in
            switch item {
            case .routinePrompt(_, let name, let prompt, _): "prompt \(name): \(prompt)"
            case .line(_, let kind, _, _): "line \(kind ?? "plain")"
            case .assistant: "reply"
            default: "other"
            }
        }
        XCTAssertEqual(drawn, [
            "prompt Morning check: Check yesterday's merged PRs.",
            "line waiting",
            "reply",
            "prompt Morning check: Check yesterday's merged PRs.",
            "line skipped",
            "line plain",
        ])
    }

    /// A report from a run with no prompt still reads as before: its label, from the routines named.
    func testOlderReportKeepsItsLabel() throws {
        let items = botItems(try events([
            #"{"type": "user_message", "text": "Report", "from": {"sessionId": "run1", "title": "Morning check"}}"#,
        ]), routines: ["run1"])
        guard case .routine(_, let name, _)? = items.first else { return XCTFail("\(items)") }
        XCTAssertEqual(name, "Morning check")
    }
}
