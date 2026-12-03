import XCTest
@testable import Wain

/// #204: a server bounds each transcript read by bytes, so a turn larger than
/// one read arrives in several. The transcript lands it whole, read on up to
/// its prompt, in order and nothing twice.
final class TurnStartTests: XCTestCase {
    private func event(_ i: Int, prompt: Bool) throws -> AgentEvent {
        let payload = prompt ? #"{"type":"user_message","text":"go"}"# : #"{"type":"assistant_text","text":"step"}"#
        let line = #"{"id":"e\#(i)","sessionId":"s","ts":null,"subagent":null,"payload":\#(payload)}"#
        return try JSONDecoder().decode(AgentEvent.self, from: Data(line.utf8))
    }

    /// Event `i` sits at byte `i`. A one-turn page ending at `before` opens on
    /// the turn's prompt, or holds the `size` events above it where the turn is
    /// longer, as the server's byte budget does.
    private func log() throws -> [AgentEvent] {
        try (0..<12).map { try event($0, prompt: $0 == 0 || $0 == 2) }
    }

    private func page(_ log: [AgentEvent], before: Int, size: Int) -> Snapshot {
        var from = max(0, before - size)
        if let p = (from..<before).last(where: { log[$0].opensTurn }) { from = p }
        return Snapshot(events: Array(log[from..<before]), olderBefore: from > 0 ? from : nil)
    }

    func testReadsOnUpATurnSplitBetweenReads() async throws {
        let log = try log()
        var reads: [Int] = []
        let whole = try await toTurnStart(page(log, before: log.count, size: 3)) {
            reads.append($0)
            return self.page(log, before: $0, size: 3)
        }
        XCTAssertEqual(whole.events.map(\.id), log[2...].map(\.id))
        XCTAssertEqual(whole.olderBefore, 2)
        XCTAssertEqual(reads, [9, 6, 3])
    }

    func testLeavesAPageOpeningOnATurnAlone() async throws {
        let log = try log()
        let read = Snapshot(events: Array(log[2...]), olderBefore: 2)
        let whole = try await toTurnStart(read) { _ in throw WainError("read") }
        XCTAssertEqual(whole.events.map(\.id), read.events.map(\.id))
    }

    func testStopsAtTheTopAndOnAReadThatMovesNothing() async throws {
        let log = try log()
        let top = try await toTurnStart(Snapshot(events: [log[1]], olderBefore: 1)) { self.page(log, before: $0, size: 5) }
        XCTAssertEqual(top.events.map(\.id), ["e0", "e1"])
        XCTAssertNil(top.olderBefore)
        let stuck = try await toTurnStart(Snapshot(events: Array(log[4...]), olderBefore: 4)) { _ in
            Snapshot(events: [], olderBefore: 4)
        }
        XCTAssertEqual(stuck.events.count, log.count - 4)
    }
}
