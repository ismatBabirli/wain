import XCTest
@testable import Wain

final class CodexApprovalTests: XCTestCase {
    func testLegacyOptionsKeepAutoAndOmitAutomaticReview() throws {
        let options = CodexApprovalOptions.unavailable("unknown command codex_approval_options")
        XCTAssertEqual(options.effective, "auto")
        XCTAssertTrue(options.allows("auto"))
        XCTAssertTrue(options.allows("manual"))
        XCTAssertFalse(options.allows("approveForMe"))
        XCTAssertNil(try options.reviewForStart(mode: "auto", requested: .bool(true)))
        XCTAssertNil(try options.reviewForStart(mode: "auto", requested: .bool(false)))
    }

    func testExistingAutoOnlyToleratesMissingSetter() {
        XCTAssertTrue(CodexApprovalOptions.keepsLegacyAuto(false, error: "unknown command set_codex_approval"))
        XCTAssertFalse(CodexApprovalOptions.keepsLegacyAuto(true, error: "unknown command set_codex_approval"))
        XCTAssertFalse(CodexApprovalOptions.keepsLegacyAuto(nil, error: "unknown command set_codex_approval"))
        XCTAssertFalse(CodexApprovalOptions.keepsLegacyAuto(false, error: "Host policy disallows Auto."))
    }

    func testProbeErrorsDoNotGrantLegacyPermissions() {
        let options = CodexApprovalOptions.unavailable("Codex error: unknown command codex_approval_options")
        XCTAssertNil(options.effective)
        XCTAssertFalse(options.allows("auto"))
        XCTAssertFalse(options.allows("manual"))
        XCTAssertThrowsError(try options.reviewForStart(mode: "auto", requested: .bool(true)))
    }

    func testNoConfirmedModeDisablesBothWorkspaceChoices() throws {
        let options = try decode(#"{"effective":null,"reviewing":false,"reason":"Policy denial","autoAllowed":true,"manualAllowed":true}"#)
        XCTAssertFalse(options.allows("auto"))
        XCTAssertFalse(options.allows("manual"))
        XCTAssertThrowsError(try options.reviewForStart(mode: "auto", requested: .bool(true)))
        XCTAssertThrowsError(try options.reviewForStart(mode: "manual", requested: .bool(false)))
    }

    func testPermittedManualFallbackKeepsDefaultRequestButRejectsExplicitAuto() throws {
        let options = try decode(#"{"effective":"manual","reviewing":false,"autoAllowed":false,"manualAllowed":true}"#)
        XCTAssertEqual(try options.reviewForStart(mode: "auto", requested: .bool(true)), .bool(true))
        XCTAssertThrowsError(try options.reviewForStart(mode: "auto", requested: .bool(false)))
        XCTAssertEqual(try options.reviewForStart(mode: "manual", requested: .bool(false)), .bool(false))
    }

    private func decode(_ json: String) throws -> CodexApprovalOptions {
        try JSONDecoder().decode(CodexApprovalOptions.self, from: Data(json.utf8))
    }
}
