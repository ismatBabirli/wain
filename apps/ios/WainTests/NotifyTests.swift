import XCTest
@testable import Wain

/// #224's phone half: the switches every device shares, a chat's own setting, and the words
/// the desktop's `notifyWords.ts` says them in.
final class NotifyTests: XCTestCase {
    private func iso(_ d: Date) -> String { Store.stamp(d) }

    func testStampsCompareAsTheServersDo() {
        let at = Store.stamp(Date(timeIntervalSince1970: 1_796_400_000.123))
        XCTAssertEqual(at, "2026-12-04T16:00:00.123Z")
        XCTAssertLessThan(Store.stamp(Date(timeIntervalSince1970: 1)), Store.stamp(Date(timeIntervalSince1970: 2)))
    }

    func testNewestCopyOfTheSwitchesWins() {
        let old = Toggles(ready: false, at: "2026-12-04T10:00:00.000Z")
        let new = Toggles(asks: false, at: "2026-12-05T10:00:00.000Z")
        XCTAssertEqual(Store.newest([old, Toggles(), new]), new)
        // Nothing ever set reads all on.
        XCTAssertEqual(Store.newest([]), Toggles())
        XCTAssertEqual(Store.newest([Toggles()]), Toggles())
    }

    func testCarryOverOffOnlyWhereEveryOldSwitchWasOff() {
        let off = { (kinds: Set<String>) in Store.carried { !kinds.contains($0) } }
        XCTAssertEqual(off([]), Toggles())
        XCTAssertTrue(off(["permission"]).asks, "one of the two ask kinds still on keeps asks on")
        XCTAssertFalse(off(["permission", "question"]).asks)
        let done = off(["done"])
        XCTAssertFalse(done.messages)
        XCTAssertFalse(done.failures)
        XCTAssertTrue(done.ready)
        XCTAssertFalse(off(["ready"]).ready)
    }

    func testCarriedSwitchesLoseToAnyChoiceMade() {
        let carried = Toggles(ready: false, at: Store.carriedAt)
        let chosen = Toggles(asks: false, at: "2026-12-04T10:00:00.000Z")
        XCTAssertEqual(Store.newest([carried, chosen]), chosen)
        // Still newer than a server that never had any, so it reaches that one.
        XCTAssertEqual(Store.newest([Toggles(), carried]), carried)
    }

    func testStateDecodesLeniently() throws {
        let state = try JSONDecoder().decode(NotifyState.self, from: Data(#"""
        {"toggles":{"asks":false,"at":"2026-12-05T10:00:00.000Z"},
         "chats":[{"chat":"bot:b1","mode":"muted","since":"2026-12-04T09:00:00.000Z","until":null,"by":"Wain Bot"},
                  {"chat":"broken"},
                  {"chat":"s1","mode":"everything","since":"2026-12-04T09:00:00.000Z"}]}
        """#.utf8))
        XCTAssertFalse(state.toggles.asks)
        XCTAssertTrue(state.toggles.messages, "a switch the server left out reads on")
        XCTAssertEqual(state.chats.map(\.chat), ["bot:b1", "s1"], "one bad entry costs that entry")
    }

    func testRanOutOrUnknownSettingsAreGone() {
        let now = Date()
        XCTAssertTrue(ChatSetting(chat: "s", mode: "muted", since: iso(now)).live(now))
        XCTAssertTrue(ChatSetting(chat: "s", mode: "muted", since: iso(now), until: iso(now + 60)).live(now))
        XCTAssertFalse(ChatSetting(chat: "s", mode: "muted", since: iso(now), until: iso(now - 60)).live(now))
        XCTAssertFalse(ChatSetting(chat: "s", mode: "whisper", since: iso(now)).live(now), "a mode this build cannot draw")
    }

    func testTheLineDecodesFromTheLog() throws {
        let e = try JSONDecoder().decode(AgentEvent.self, from: Data(#"""
        {"id":"n","sessionId":"s","ts":null,"subagent":null,"payload":{"type":"notify_set","chat":"bot:b1","name":"Designer",
         "mode":"muted","previous":{"chat":"bot:b1","mode":"everything","since":"2026-12-04T09:00:00.000Z"}}}
        """#.utf8))
        guard case .notifySet(let set) = e.payload else { return XCTFail("not a notify_set") }
        XCTAssertEqual(set.name, "Designer")
        XCTAssertEqual(set.previous?.mode, "everything")
        // It draws in a bot's chat, where the reader asked.
        XCTAssertEqual(botItems([e]).count, 1)
    }

    func testWords() {
        let since = "2026-12-04T09:00:00.000Z"
        let until = Store.stamp(Calendar.current.date(bySettingHour: 15, minute: 40, second: 0, of: .now)!)
        let asked = Store.stamp(Calendar.current.date(bySettingHour: 13, minute: 40, second: 0, of: .now)!)
        let muted = ChatSetting(chat: "bot:d", mode: "muted", since: since, by: "Wain Bot")
        XCTAssertEqual(NotifyWords.label(muted), "Muted")
        XCTAssertEqual(NotifyWords.explained(muted).title, "Muted since 4 Dec")
        XCTAssertEqual(NotifyWords.explained(muted).body, "Questions and approvals still come through. You asked Wain Bot. Ask any bot to change it.")
        let timed = ChatSetting(chat: "bot:m", mode: "muted", since: asked, until: until, by: "Wain Bot")
        XCTAssertEqual(NotifyWords.label(timed), "Muted until 15:40")
        XCTAssertEqual(NotifyWords.explained(timed).title, "Muted until 15:40")
        XCTAssertEqual(NotifyWords.explained(timed).body,
                       "Questions and approvals still come through. You asked Wain Bot at 13:40. Ask any bot to change it.")
        XCTAssertEqual(NotifyWords.explained(ChatSetting(chat: "s", mode: "everything", since: since)).body,
                       "Every reply and every message here notifies you. Ask any bot to change it.")
        XCTAssertEqual(NotifyWords.line(NotifySet(chat: "bot:d", name: "Designer", mode: "muted", until: nil, previous: nil)), "Muted Designer")
        XCTAssertEqual(NotifyWords.line(NotifySet(chat: "s", name: "Fix login", mode: "everything", until: nil, previous: nil)),
                       "Everything for Fix login")
        XCTAssertEqual(NotifyWords.line(NotifySet(chat: "bot:d", name: "Designer", mode: nil, until: nil, previous: nil)),
                       "Back to your settings for Designer")
        XCTAssertEqual(NotifyWords.line(NotifySet(chat: "bot:m", name: "Manager", mode: "muted", until: until, previous: nil)),
                       "Muted Manager until 15:40")
    }
}
