import XCTest
@testable import Wain

/// Wain Cloud's words and rules on the phone (#256): the machine menu's Cloud row, who
/// pays, sizes, a start's steps and a task's machine line, as the boards draw them.
@MainActor
final class CloudTests: XCTestCase {
    private func state(_ json: String) throws -> CloudState {
        try JSONDecoder().decode(CloudState.self, from: Data(json.utf8))
    }

    private let orgs = """
    "orgs": [
      {"id": "o1", "slug": "plorigo", "name": "Plorigo", "plan": {"id": "plus", "name": "Plus"}, "trial": {"open": false, "on": false},
       "leftCents": 3120, "blocked": {}, "refused": null},
      {"id": "o2", "slug": "chatale", "name": "Chatale AI", "plan": {"id": "free", "name": "Free"}, "trial": {"open": false, "on": true},
       "leftCents": 90, "blocked": {"8cpu-16gb": "Plus and up"}, "refused": null}
    ]
    """

    private func cloud(repo: String = "null") throws -> CloudState {
        try state("""
        {"signedIn": true, "sizes": [{"id": "2cpu-4gb", "name": "2 vCPU · 4 GB"}, {"id": "4cpu-8gb", "name": "4 vCPU · 8 GB"}],
         "defaultSize": "4cpu-8gb", "lastSize": null, \(orgs), "repo": \(repo)}
        """)
    }

    // MARK: Machine menu

    func testCloudRowShowsThePayersBalance() throws {
        let s = try cloud(repo: #"{"slug": "plorigo/wain", "orgIds": ["o1"], "payer": null, "refused": null}"#)
        XCTAssertEqual(CloudText.row(s, pick: nil), CloudRow(line: "Plorigo · $31.20 left", greyed: false, connect: false, org: s.orgs?[0]))
    }

    /// The four greyed reasons take the balance's place; only a repo no org holds offers Connect GitHub.
    func testGreyedRowsSayWhy() throws {
        let noOrg = try cloud(repo: #"{"slug": "plorigo/wain", "orgIds": [], "refused": {"code": "no_org", "message": "Connect plorigo's GitHub to use Cloud."}}"#)
        XCTAssertEqual(CloudText.row(noOrg, pick: nil), CloudRow(line: "Connect plorigo's GitHub to use Cloud.", greyed: true, connect: true, org: nil))

        for (code, line) in [("no_plan", "No plan on Side Projects"), ("out_of_time", "Plorigo is out of Cloud time"),
                             ("machine_cap", "Plorigo has 10 of 10 Cloud machines awake.")] {
            let s = try state("""
            {"signedIn": true, "orgs": [{"id": "o1", "name": "Plorigo", "leftCents": 0, "refused": {"code": "\(code)", "message": "\(line)"}}],
             "repo": {"slug": "plorigo/wain", "orgIds": ["o1"]}}
            """)
            let row = CloudText.row(s, pick: nil)
            XCTAssertEqual(row?.line, line)
            XCTAssertEqual(row?.greyed, true)
            XCTAssertEqual(row?.connect, false)
        }
    }

    /// Signed out, or in no org: no Cloud row at all.
    func testNoRowWithoutAnAccountOrOrg() throws {
        XCTAssertNil(CloudText.row(try state(#"{"signedIn": false, "orgs": []}"#), pick: nil))
        XCTAssertNil(CloudText.row(try state(#"{"signedIn": true, "orgs": []}"#), pick: nil))
        XCTAssertNil(CloudText.row(nil, pick: nil))
    }

    // MARK: Who pays

    func testTwoOrgsAskOnceThenThePickOrTheRememberedOnePays() throws {
        let both = try cloud(repo: #"{"slug": "plorigo/wain", "orgIds": ["o1", "o2"], "payer": null}"#)
        XCTAssertTrue(CloudText.asksPayer(both, pick: nil))
        XCTAssertNil(CloudText.payer(both, pick: nil))
        XCTAssertEqual(CloudText.payer(both, pick: "o2")?.name, "Chatale AI")
        XCTAssertFalse(CloudText.asksPayer(both, pick: "o2"))

        let remembered = try cloud(repo: #"{"slug": "plorigo/wain", "orgIds": ["o1", "o2"], "payer": "o2"}"#)
        XCTAssertFalse(CloudText.asksPayer(remembered, pick: nil))
        XCTAssertEqual(CloudText.payer(remembered, pick: nil)?.id, "o2")
        // A pick of an org that doesn't hold the repo never pays for it.
        let one = try cloud(repo: #"{"slug": "plorigo/wain", "orgIds": ["o1"]}"#)
        XCTAssertEqual(CloudText.payer(one, pick: "o2")?.id, "o1")
    }

    func testPayerPageLines() throws {
        let s = try cloud()
        XCTAssertEqual(CloudText.badge(s.orgs![0]), "Plus · $31.20 left")
        XCTAssertEqual(CloudText.badge(s.orgs![1]), "Free trial · $0.90 left")
        XCTAssertEqual(CloudText.count(2), "two")
        XCTAssertEqual(CloudText.count(12), "12")
    }

    /// The same colour as the desktop's `badgeOf`, overflow included.
    func testBadgeColourMatchesDesktop() {
        XCTAssertEqual(CloudText.badgeIndex("o1"), 4)
        XCTAssertEqual(CloudText.badgeIndex("kB2nX9qLr7TzP4wYcVd8sEaHfJ3mUg6"), 2)
    }

    // MARK: Sizes and repos

    func testSizeNames() {
        XCTAssertEqual(CloudText.sizeName("4cpu-8gb", [CloudSize(id: "4cpu-8gb", name: "4 vCPU · 8 GB")]), "4 vCPU · 8 GB")
        XCTAssertEqual(CloudText.sizeName("8cpu-16gb"), "8 vCPU · 16 GB")
        XCTAssertEqual(CloudText.sizeName("huge"), "huge")
        XCTAssertNil(CloudText.sizeName(nil))
    }

    func testRepoSlugFromAProjectsRemote() {
        XCTAssertEqual(CloudText.slug(remote: "github.com/plorigo/wain"), "plorigo/wain")
        XCTAssertNil(CloudText.slug(remote: "gitlab.com/plorigo/wain"))
        XCTAssertNil(CloudText.slug(remote: nil))
    }

    // MARK: A start's steps

    func testStepsMoveOnAndAFailureKeepsItsLine() {
        let start = CloudStart(id: "s1", server: UUID(), repo: "plorigo/wain", org: nil, size: "4cpu-8gb",
                               prompt: "Fix the login redirect loop\nand open a PR.", harness: "claude_code", picks: [:])
        XCTAssertEqual(start.title, "Fix the login redirect loop")
        XCTAssertEqual(CloudStart.Step.allCases.map(start.label), ["Making the machine", "Cloning plorigo/wain", "Starting Claude Code"])
        start.heard(CloudStepEvent(sessionId: "s1", step: "clone", state: "running", message: nil))
        XCTAssertEqual(start.state(.machine), .done, "a later step running means the earlier one is done")
        XCTAssertEqual(start.state(.clone), .running)
        XCTAssertEqual(start.current, .clone)
        start.heard(CloudStepEvent(sessionId: "s1", step: "clone", state: "failed", message: "Cloud is busy. Try again in a minute."))
        XCTAssertEqual(start.state(.clone), .failed)
        XCTAssertEqual(start.failure, "Cloud is busy. Try again in a minute.")
        XCTAssertEqual(start.state(.agent), .waiting)
    }

    // MARK: The task's machine

    private func machine(_ fields: String) throws -> CloudMachine {
        try JSONDecoder().decode(CloudMachine.self, from: Data("""
        {"id": "m1", "repo": "plorigo/wain", "size": "8cpu-16gb", "org": {"id": "o1", "name": "Plorigo"}, \(fields)}
        """.utf8))
    }

    func testMachineStateWords() throws {
        XCTAssertEqual(CloudText.state(try machine(#""phase": "awake", "state": "running""#)), "Awake")
        XCTAssertEqual(CloudText.state(try machine(#""phase": "awake", "state": "starting""#)), "Starting")
        XCTAssertEqual(CloudText.state(try machine(#""phase": "paused", "pausedFor": "idle""#)), "Paused")
        XCTAssertEqual(CloudText.state(try machine(#""phase": "paused", "pausedFor": "no_credit""#)), "Paused: out of Cloud time")
        XCTAssertEqual(CloudText.state(try machine(#""phase": "saved""#)), "Saved")
        XCTAssertEqual(CloudText.state(try machine(#""phase": "saved""#), local: "Restoring"), "Restoring")
        XCTAssertEqual(CloudText.state(nil), "Starting")
    }

    /// Counted on from the read while awake; held still once paused.
    func testSpendCountsOnWhileAwake() throws {
        let read = Date(timeIntervalSince1970: 1_800_000_000)
        let awake = try machine(#""phase": "awake", "state": "running", "seconds": 7800, "cents": 43, "perHourCents": 20"#)
        XCTAssertEqual(CloudText.spend(awake, since: read, now: read), "Awake 2 h 10 min · $0.43")
        XCTAssertEqual(CloudText.spend(awake, since: read, now: read + 1800), "Awake 2 h 40 min · $0.53")
        let paused = try machine(#""phase": "paused", "seconds": 40, "cents": 1, "perHourCents": null"#)
        XCTAssertEqual(CloudText.spend(paused, since: read, now: read + 600), "Awake 40 s · $0.01")
    }

    func testSavedAndDeletedNotices() throws {
        let saved = try machine(#""phase": "saved", "deletesAt": "2027-01-31T12:00:00.000Z""#)
        XCTAssertEqual(CloudText.notice(saved)?.line, "Plorigo has no Cloud plan or credit. This task will be deleted on 31 Jan.")
        XCTAssertEqual(CloudText.notice(saved)?.deleted, false)
        let deleted = try machine(#""phase": "deleted", "deletedAt": "2027-01-31T12:00:00.000Z", "deletedFor": "lapsed""#)
        XCTAssertEqual(CloudText.notice(deleted)?.line, "Deleted on 31 Jan: Plorigo had no Cloud plan or credit for 30 days.")
        XCTAssertEqual(CloudText.notice(deleted)?.deleted, true)
        XCTAssertNil(CloudText.notice(try machine(#""phase": "saved""#)), "no notice before the 7-day warning")
    }
}
