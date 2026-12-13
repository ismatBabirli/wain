import XCTest
@testable import Wain

/// A Set aside or Archive queued on another server draws over the row this
/// phone last read, for that session's generation only.
final class HeldFlagTests: XCTestCase {
    private func item(_ created: String) throws -> SessionItem {
        let json = #"{"sessionId":"s","harness":"claude_code","cwd":"/r","projectPath":"/r","title":"t","model":"m","permissionMode":"auto","status":"idle","modified":"2026-11-01T00:00:00Z","archived":false,"pinned":false,"aside":false,"created":"\#(created)"}"#
        return try JSONDecoder().decode(SessionItem.self, from: Data(json.utf8))
    }

    private func flag(_ json: String) throws -> HeldFlag {
        try JSONDecoder().decode(HeldFlag.self, from: Data(json.utf8))
    }

    func testQueuedAsideAndArchiveDrawOverTheirGeneration() throws {
        let created = "2026-11-01T00:00:00Z"
        let aside = try flag(#"{"machine":"m","sessionId":"s","created":"2026-11-01T00:00:00Z","aside":true,"pinned":true,"at":"2026-11-03T00:00:00Z"}"#)
        XCTAssertEqual(try item(created).overlayingHeld([aside])?.aside, true)
        XCTAssertEqual(try item(created).overlayingHeld([aside])?.pinned, true)
        // A newer generation of the same session is not the flag's row.
        XCTAssertEqual(try item("2026-11-02T00:00:00Z").overlayingHeld([aside])?.aside, false)

        let settle = try flag(#"{"machine":"m","sessionId":"s","archived":true,"removeWorktree":true,"end":{"created":"2026-11-01T00:00:00Z","delete":false},"at":"2026-11-03T00:00:00Z"}"#)
        XCTAssertEqual(try item(created).overlayingHeld([settle])?.archived, true)
        XCTAssertEqual(try item("2026-11-02T00:00:00Z").overlayingHeld([settle])?.archived, false)
        // A settle naming no generation settles no row.
        let nameless = try flag(#"{"machine":"m","sessionId":"s","archived":true,"removeWorktree":true,"at":"2026-11-03T00:00:00Z"}"#)
        XCTAssertEqual(try item(created).overlayingHeld([nameless])?.archived, false)
    }

    func testQueuedDeleteEndsTheRowAndBringBackRestartsTheClock() throws {
        let created = "2026-11-01T00:00:00Z"
        let end = try flag(#"{"machine":"m","sessionId":"s","end":{"created":"2026-11-01T00:00:00Z","delete":true},"at":"2026-11-03T00:00:00Z"}"#)
        XCTAssertNil(try item(created).overlayingHeld([end]))

        let back = try flag(#"{"machine":"m","sessionId":"s","aside":false,"at":"2026-11-04T00:00:00Z"}"#)
        let brought = try item(created).overlayingHeld([back])
        XCTAssertEqual(brought?.aside, false)
        XCTAssertEqual(brought?.modified, "2026-11-04T00:00:00Z")
    }
}
