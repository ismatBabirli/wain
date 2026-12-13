import XCTest
@testable import Wain

/// The built-in terminal on the phone (#271): the wire's terminal, what its bars
/// and rows say, output fed once across an attach, the extra keys and the
/// transcript's row for the agent's command.
final class TerminalTests: XCTestCase {
    private func info(_ json: String) throws -> TerminalInfo {
        try JSONDecoder().decode(TerminalInfo.self, from: Data(json.utf8))
    }

    private let now = ISO8601DateFormatter().date(from: "2026-12-05T12:12:00Z")!

    func testDecodesTheCoresTerminalAndToleratesMissingFields() throws {
        let t = try info(#"""
        {"id":"t1","sessionId":"s","number":2,"name":"Terminal 2","customName":false,"openedBy":"agent",
         "cwd":"/Users/ismat/wain","createdAt":"2026-12-05T12:00:00Z","kept":false,
         "command":{"text":"npm run dev","by":"agent","since":"2026-12-05T12:00:00Z"},
         "ports":[5173],"needsYou":false,"agent":{"state":"running","command":"npm run dev"},
         "stopPending":false,"cols":80,"rows":24,"driver":{"client":"c1","label":"MacBook"},"end":4096,"integrated":true,
         "aNewerField":{"x":1}}
        """#)
        XCTAssertEqual(t.title, "npm run dev")
        XCTAssertTrue(t.byAgent)
        XCTAssertEqual(t.ports, [5173])
        XCTAssertEqual(t.driver?.label, "MacBook")
        XCTAssertEqual(t.cols, 80)

        // Only the id and session are required: a field that moves costs that field.
        let bare = try info(#"{"id":"t2","sessionId":"s","ports":"bad","ended":{"reason":"exit","code":0}}"#)
        XCTAssertEqual(bare.name, "Terminal")
        XCTAssertEqual(bare.ports, [])
        XCTAssertTrue(bare.isEnded)
        XCTAssertFalse(bare.isPrivate)
        XCTAssertTrue(try info(#"{"id":"t3","sessionId":"s","private":true}"#).isPrivate, "a Cloud sign-in's terminal")
        XCTAssertFalse(bare.background, "absent on an older server reads as shown")
        XCTAssertTrue(try info(#"{"id":"t4","sessionId":"s","openedBy":"agent","background":true}"#).background, "routine agent work (#425)")
    }

    func testTheBarSaysWhatMattersMost() throws {
        let agent = try info(#"{"id":"a","sessionId":"s","agent":{"state":"typing","command":"npm test"},"command":{"text":"npm test","by":"agent","since":"2026-12-05T12:00:00Z"}}"#)
        XCTAssertEqual(agent.status(agentName: "Claude Code", now: now), TerminalStatus(kind: .agent, title: "Claude Code is typing", detail: "npm test"))

        let started = try info(#"{"id":"b","sessionId":"s","command":{"text":"npm run dev","by":"agent","since":"2026-12-05T12:00:00Z"}}"#)
        XCTAssertEqual(started.status(agentName: "Claude Code", now: now),
                       TerminalStatus(kind: .running, title: "Claude Code started it", detail: "npm run dev · 12 min"))
        XCTAssertEqual(started.subtitle(agentName: "Claude Code", now: now), "Claude Code started it · 12 min")

        let mine = try info(#"{"id":"c","sessionId":"s","command":{"text":"make","by":"user","since":"2026-12-05T10:00:00Z"}}"#)
        XCTAssertEqual(mine.status(agentName: "Codex", now: now).title, "Running · 2 h")

        let failed = try info(#"{"id":"d","sessionId":"s","lastCommand":"npm test","lastExit":1}"#)
        XCTAssertEqual(failed.status(agentName: "Codex", now: now), TerminalStatus(kind: .failed, title: "Exited · code 1", detail: "npm test"))

        let idle = try info(#"{"id":"e","sessionId":"s","cwd":"/home/dev/app"}"#)
        XCTAssertEqual(idle.status(agentName: "Codex", now: now), TerminalStatus(kind: .idle, title: "Ready", detail: "~/app"))
        XCTAssertEqual(idle.subtitle(agentName: "Codex"), "Yours · ~/app")

        let restarted = try info(#"{"id":"f","sessionId":"s","ended":{"reason":"restart","code":130}}"#)
        XCTAssertEqual(restarted.status(agentName: "Codex").title, "Ended when its server restarted · code 130")

        let asks = try info(#"{"id":"g","sessionId":"s","needsYou":true,"waiting":"password","name":"sudo"}"#)
        XCTAssertEqual(asks.subtitle(agentName: "Codex"), "Needs you")
        XCTAssertEqual(asks.spoken(agentName: "Codex"), "sudo, needs you")
    }

    func testListPutsWhatNeedsYouFirstThenWhatRuns() throws {
        let list = try [
            info(#"{"id":"ended","sessionId":"s","number":1,"ended":{"reason":"exit"}}"#),
            info(#"{"id":"idle","sessionId":"s","number":2}"#),
            info(#"{"id":"runs","sessionId":"s","number":3,"command":{"text":"x","by":"user","since":""}}"#),
            info(#"{"id":"asks","sessionId":"s","number":4,"needsYou":true}"#),
        ]
        XCTAssertEqual(sortedTerminals(list).map(\.id), ["asks", "runs", "idle", "ended"])
    }

    func testBackgroundRunsStayOutOfTheReadersOwnListAndCountWords() throws {
        let sudo = try info(#"{"id":"sudo","sessionId":"s","number":3,"name":"Terminal 3","openedBy":"agent","background":true,"needsYou":true,"waiting":"password","command":{"text":"sudo apt install ffmpeg","by":"agent","since":""}}"#)
        let tests = try info(#"{"id":"tests","sessionId":"s","number":1,"openedBy":"agent","background":true,"command":{"text":"pnpm test src/linear","by":"agent","since":""}}"#)
        let mine = try info(#"{"id":"mine","sessionId":"s","number":2,"openedBy":"user"}"#)
        XCTAssertEqual(ownTerminals([sudo, tests, mine]).map(\.id), ["mine"], "the button counts only the reader's own (#425)")
        XCTAssertEqual(backgroundTerminals([sudo, tests, mine]).map(\.id), ["sudo", "tests"])
        XCTAssertEqual(backgroundSummary([sudo, tests]), "1 needs you · sudo apt install ffmpeg")
        XCTAssertEqual(backgroundSummary([sudo, tests], separator: ","), "1 needs you, sudo apt install ffmpeg")
        XCTAssertEqual(backgroundSummary([tests]), "1 running · read only")
        XCTAssertEqual(sudo.backgroundSubtitle, "Needs you")
        XCTAssertEqual(tests.backgroundSubtitle, "Running · read only")
        XCTAssertEqual(tests.spoken(agentName: "Claude Code"), "pnpm test src/linear, running, opened by Claude Code, read only")
        XCTAssertEqual(sudo.spoken(agentName: "Claude Code"), "sudo apt install ffmpeg, needs you, opened by Claude Code")
    }

    func testOutputAlreadyFedIsNotFedTwice() {
        var cursor = OutputCursor(fed: 5)
        // Repeats what the attach replayed, then carries on past it.
        XCTAssertEqual(cursor.take(at: 3, end: 8, data: "abcde"), Array("cde".utf8))
        XCTAssertEqual(cursor.take(at: 3, end: 8, data: "abcde"), [])
        // A gap feeds what came, as the desktop does.
        XCTAssertEqual(cursor.take(at: 20, end: 22, data: "zz"), Array("zz".utf8))
        XCTAssertEqual(cursor.fed, 22)
    }

    func testPasteAsksForSeveralLinesOrALongOne() {
        XCTAssertFalse(pasteNeedsAsk("npm test"))
        XCTAssertFalse(pasteNeedsAsk("npm test\n"))
        XCTAssertTrue(pasteNeedsAsk("cd app\nnpm test"))
        XCTAssertTrue(pasteNeedsAsk(String(repeating: "a", count: 1001)))
    }

    func testAddToChatQuotesTheLinesUnderTheDraft() {
        XCTAssertEqual(addingQuote(to: nil, from: "npm test", "  × keeps the session\nAssertionError  \n\n"),
                       "From npm test:\n```\n  × keeps the session\nAssertionError\n```\n")
        XCTAssertEqual(addingQuote(to: "Why does this fail?\n", from: "zsh", "x"), "Why does this fail?\n\nFrom zsh:\n```\nx\n```\n")
        XCTAssertEqual(addingQuote(to: "  ", from: "zsh", "x"), "From zsh:\n```\nx\n```\n")
        XCTAssertEqual(addingQuote(to: nil, from: "zsh", "a ``` b"), "From zsh:\n````\na ``` b\n````\n")
    }

    func testFindsTheLinkUnderAColumn() {
        let line = "  ➜  Local:   http://localhost:5173/, then"
        let col = Array(line).firstIndex(of: "h")! + 4
        XCTAssertEqual(terminalLink(in: line, at: col), "http://localhost:5173/")
        XCTAssertNil(terminalLink(in: line, at: 3))
        XCTAssertNil(terminalLink(in: "see https://", at: 6))
        XCTAssertEqual(terminalLink(in: "(https://wainhq.com/docs)", at: 5), "https://wainhq.com/docs")
    }

    func testExtraKeysSendWhatATerminalExpects() {
        XCTAssertEqual(ExtraKey.up.bytes(applicationCursor: false), [0x1b, 0x5b, 0x41])
        XCTAssertEqual(ExtraKey.up.bytes(applicationCursor: true), [0x1b, 0x4f, 0x41])
        XCTAssertEqual(ExtraKey.shiftTab.bytes(applicationCursor: false), Array("\u{1b}[Z".utf8))
        XCTAssertEqual(ExtraKey.ctrl.bytes(applicationCursor: false), [])
        XCTAssertEqual(controlled(Array("c".utf8)), [0x03])
        XCTAssertEqual(controlled(Array("C".utf8)), [0x03])
        XCTAssertEqual(controlled(Array("[".utf8)), [0x1b])
        XCTAssertEqual(controlled(Array("ab".utf8)), Array("ab".utf8))
    }

    func testTheRowKeepsItsOrderAndShiftTabWaitsInSettings() {
        XCTAssertEqual(Array(ExtraKey.parse("").prefix(10)).map(\.label), ["esc", "tab", "ctrl", "alt", "←", "↑", "↓", "→", "|", "~"])
        XCTAssertFalse(ExtraKey.parse("").contains(.shiftTab))
        let picked: [ExtraKey] = [.tab, .shiftTab, .esc]
        XCTAssertEqual(ExtraKey.parse(ExtraKey.save(picked)), picked)
        XCTAssertEqual(ExtraKey.parse("esc,bogus,up"), [.esc, .up])
        XCTAssertEqual(ExtraKey.ctrl.spoken, "Control")
    }

    func testTheAgentsCommandIsARowThatOpensItsTerminal() throws {
        func event(_ id: String, _ payload: String) throws -> AgentEvent {
            try JSONDecoder().decode(AgentEvent.self, from: Data(#"{"id":"\#(id)","sessionId":"s","ts":null,"subagent":null,"payload":\#(payload)}"#.utf8))
        }
        let events = try [
            event("p", #"{"type":"user_message","text":"run the tests"}"#),
            event("r", #"{"type":"terminal_command","commandId":"c1","terminalId":"t2","terminal":"Terminal 2","command":"npm test"}"#),
            event("e", #"{"type":"terminal_command_ended","commandId":"c1","terminalId":"t2","exitCode":1}"#),
            event("x", #"{"type":"terminal_command","commandId":"c2","terminalId":"t2","terminal":"Terminal 2","command":"npm run dev"}"#),
        ]
        let rows = buildTurns(events, busy: true)[0].work.compactMap { item -> TerminalRun? in
            if case .terminal(_, let run) = item { run } else { nil }
        }
        XCTAssertEqual(rows, [
            TerminalRun(terminalId: "t2", terminal: "Terminal 2", command: "npm test", ended: true, exitCode: 1, stopped: false),
            TerminalRun(terminalId: "t2", terminal: "Terminal 2", command: "npm run dev", ended: false, exitCode: nil, stopped: false),
        ])
    }
}
