import XCTest
@testable import Wain

/// The composer's `/` and `@` rules, restated from the desktop's `slash.ts` and `mention.ts`,
/// and the auto-continue line's time and wire fields.
final class AssistTests: XCTestCase {
    private func command(_ name: String, _ description: String = "", aliases: [String] = []) -> SlashCommand {
        try! JSONDecoder().decode(SlashCommand.self, from: JSONSerialization.data(withJSONObject: [
            "name": name, "description": description, "argumentHint": "", "aliases": aliases,
        ]))
    }

    func testSlashOpensOnALeadingWordOnly() {
        XCTAssertEqual(slashQuery("/"), "")
        XCTAssertEqual(slashQuery("/rev"), "rev")
        XCTAssertNil(slashQuery("/review now"))
        XCTAssertNil(slashQuery("see /usr"))
    }

    func testMentionIsTheLastWordAndNeverAnEmail() {
        XCTAssertEqual(mentionQuery("look at @src/ma"), "src/ma")
        XCTAssertEqual(mentionQuery("@"), "")
        XCTAssertNil(mentionQuery("mail me@example.com"))
        XCTAssertNil(mentionQuery("@a.ts then"))
        XCTAssertEqual(applyMention("look at @ma", "src/main.ts"), "look at @src/main.ts ")
        XCTAssertEqual(applyMention("@", "a.ts"), "@a.ts ")
    }

    func testCommandsRankPrefixAheadOfDescription() {
        let list = [command("compact", "review the context"), command("review"), command("pr:review-it"), command("model", aliases: ["rev"])]
        XCTAssertEqual(filterCommands(list, "rev").map(\.name), ["review", "model", "pr:review-it", "compact"])
        XCTAssertEqual(filterCommands(list, "").map(\.name), list.map(\.name))
        XCTAssertEqual(filterCommands(list, "zzz").map(\.name), [])
    }

    func testResetTimeSaysTomorrowAcrossMidnight() {
        let now = parseDate("2026-12-03T12:00:00Z")!
        let next = Calendar.current.date(byAdding: .day, value: 1, to: now)!
        XCTAssertTrue(resetTime(ISO8601DateFormatter().string(from: next), now: now).hasSuffix("tomorrow"))
        let soon = parseDate("2026-12-03T12:05:00Z")!
        XCTAssertEqual(resetTime("2026-12-03T12:05:00Z", now: now), soon.formatted(date: .omitted, time: .shortened))
        XCTAssertEqual(resetTime("not a date", now: now), "")
    }

    func testSessionItemReadsTheContinueFields() throws {
        let json = """
        {"sessionId":"s","harness":"claude_code","cwd":"/x","projectPath":"/x","title":"t","model":"m",
         "permissionMode":"auto","status":"idle","modified":"2026-12-03T12:00:00Z",
         "continueAt":"2026-12-03T15:40:00Z","continueOff":true,"cut":{"cause":"update","at":"2026-12-03T12:00:00Z"}}
        """
        let item = try JSONDecoder().decode(SessionItem.self, from: Data(json.utf8))
        XCTAssertEqual(item.continueAt, "2026-12-03T15:40:00Z")
        XCTAssertEqual(item.continueOff, true)
        XCTAssertNotNil(item.cut)
    }
}
