import XCTest
@testable import Wain

/// Wain Cloud's words and rules on the phone (#256): the machine menu's Cloud row, who
/// pays, sizes, a start's steps and a task's machine line, as the boards draw them.
@MainActor
final class CloudTaskTests: XCTestCase {
    func testQueueAdmissionSurvivesRestartWithoutAStaleRecovery() {
        let key = SessionKey(server: UUID(), id: UUID().uuidString)
        let first = CloudReply(id: UUID().uuidString, text: "Already queued", phase: .sendFailed)
        let later = CloudReply(id: UUID().uuidString, text: "Still needs retry", phase: .sendFailed)
        let initial = CloudModel()
        defer {
            initial.saveReply(key, nil)
            initial.updateQueuedReply(key, id: first.id)
            initial.resolveFailure(key, id: first.id)
            initial.resolveFailure(key, id: later.id)
        }
        initial.recordFailure(key, first)
        initial.recordFailure(key, later)
        var active = first
        active.phase = .dispatching
        initial.saveReply(key, active)
        initial.updateQueuedReply(key, id: first.id, reply: active)

        let restarted = CloudModel()
        _ = restarted.restoreReply(key)
        XCTAssertEqual(restarted.recoveryReplies(key).map(\.id), [later.id])
        restarted.reconcileQueuedReply(key, active, delivered: true)

        let subsequentLaunch = CloudModel()
        XCTAssertTrue(subsequentLaunch.queuedReplies(key).isEmpty)
        _ = subsequentLaunch.restoreReply(key)
        XCTAssertEqual(subsequentLaunch.recoveryReplies(key).map(\.id), [later.id])
        subsequentLaunch.resolveFailure(key, id: later.id)
        XCTAssertNil(subsequentLaunch.restoreReply(key))
    }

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
        XCTAssertEqual(CloudText.planLine(s.orgs![0]), "Plus · $31.20 left")
        XCTAssertEqual(CloudText.planLine(s.orgs![1]), "Free trial · $0.90 left")
        XCTAssertEqual(CloudText.count(2), "two")
        XCTAssertEqual(CloudText.count(12), "12")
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

    // MARK: Your Boat (#260)

    private func boat(_ account: String, available: Bool = true) throws -> BoatState {
        try JSONDecoder().decode(BoatState.self, from: Data("""
        {"signIn": true, "available": \(available), "terms": {"version": "2026-12-04", "accepted": true}, "boat": \(account)}
        """.utf8))
    }

    private let connected = """
    {"way": "key", "account": {"id": "usr_1", "name": "plorigo-boat"}, "broken": null, "unreachable": false,
     "sizes": ["2cpu-4gb", "4cpu-8gb"], "tasks": []}
    """

    /// The terms step's title, and the line Not now leaves: changed only for someone already connected.
    func testBoatTerms() throws {
        let open = """
        {"signIn": true, "available": true, "terms": {"version": "2026-12-04", "accepted": false,
         "url": "https://www.wainhq.com/docs/reference/cloud-terms", "changes": "https://www.wainhq.com/docs/reference/cloud-terms#changes"}, "boat":
        """
        let first = try JSONDecoder().decode(BoatState.self, from: Data((open + "null}").utf8))
        XCTAssertEqual(first.terms?.changes, "https://www.wainhq.com/docs/reference/cloud-terms#changes")
        XCTAssertFalse(CloudText.renewsTerms(first))
        XCTAssertEqual(CloudText.termsTitle(first), "Accept the Cloud terms")
        let renew = try JSONDecoder().decode(BoatState.self, from: Data((open + connected + "}").utf8))
        XCTAssertTrue(CloudText.renewsTerms(renew))
        XCTAssertEqual(CloudText.termsTitle(renew), "The Cloud terms changed")
        XCTAssertFalse(CloudText.renewsTerms(try boat(connected)))
        XCTAssertFalse(CloudText.renewsTerms(nil))
        XCTAssertNil(try boat("null").terms?.url, "a site from before the links sends none")

        XCTAssertEqual(CloudText.boatDetail(nil, declined: true), "Not connected · Cloud terms not accepted")
        XCTAssertEqual(CloudText.boatDetail(renew.boat, declined: true), "Connected as plorigo-boat · Cloud terms not accepted")
        let broken = connected.replacingOccurrences(of: #""broken": null"#, with: #""broken": {"reason": "key_refused", "message": "Boat refused the key. It may have been revoked."}"#)
        XCTAssertEqual(CloudText.boatDetail(try boat(broken).boat, declined: true), "Boat refused the key. It may have been revoked.")
    }

    /// Settings' Boat row says who it is, why it broke, or that Boat didn't answer.
    func testBoatDetail() throws {
        XCTAssertEqual(CloudText.boatDetail(nil), "Not connected")
        XCTAssertEqual(CloudText.boatDetail(try boat(connected).boat), "Connected as plorigo-boat")
        let quiet = connected.replacingOccurrences(of: #""unreachable": false"#, with: #""unreachable": true"#)
        XCTAssertEqual(CloudText.boatDetail(try boat(quiet).boat), "Connected as plorigo-boat · Couldn't reach Boat")
        let broken = connected.replacingOccurrences(of: #""broken": null"#, with: #""broken": {"reason": "key_refused", "message": "Boat refused the key. It may have been revoked."}"#)
        XCTAssertEqual(CloudText.boatDetail(try boat(broken).boat), "Boat refused the key. It may have been revoked.")
        XCTAssertEqual(CloudText.removeBoat([BoatTask(id: "m1", repo: "plorigo/wain", title: "Fix it", state: "paused")]),
                       "1 task has its machine on your Boat.\nFix it\n\n" + CloudText.removeOnly)
    }

    /// Billed by Boat whatever the org's plan or credit; hidden with no Boat, Boat off on the
    /// site, or a repo no org holds; greyed with Fix only where connecting again helps.
    func testBoatRow() throws {
        let held = #"{"slug": "plorigo/wain", "orgIds": ["o2"], "payer": null, "refused": null}"#
        let s = try cloud(repo: held)
        let row = try XCTUnwrap(CloudText.boatRow(try boat(connected), s))
        XCTAssertEqual([row.line, row.org?.name], ["Billed by Boat", "Chatale AI"])
        XCTAssertEqual([row.greyed, row.fix], [false, false])
        XCTAssertNil(CloudText.boatRow(try boat("null"), s))
        XCTAssertNil(CloudText.boatRow(try boat(connected, available: false), s))
        XCTAssertNil(CloudText.boatRow(try boat(connected), try cloud(repo: #"{"slug": "x/y", "orgIds": [], "refused": {"code": "no_org", "message": "m"}}"#)))
        XCTAssertNotNil(CloudText.boatRow(try boat(connected), try cloud()), "no repo picked yet still shows the row")

        let broken = connected.replacingOccurrences(of: #""broken": null"#, with: #""broken": {"reason": "sign_in_ended", "message": "Your Boat sign-in ended."}"#)
        let fix = try XCTUnwrap(CloudText.boatRow(try boat(broken), s))
        XCTAssertEqual([fix.line], ["Your Boat sign-in ended."])
        XCTAssertEqual([fix.greyed, fix.fix], [true, true])
        let quiet = try XCTUnwrap(CloudText.boatRow(try boat(connected.replacingOccurrences(of: #""unreachable": false"#, with: #""unreachable": true"#)), s))
        XCTAssertEqual([quiet.line], ["Couldn't reach Boat"])
        XCTAssertEqual([quiet.greyed, quiet.fix], [true, false])
    }

    /// The last size picked on the Boat where Boat still offers it, else Cloud's default, else the first.
    func testBoatStartingSize() throws {
        let s = try state(#"{"signedIn": true, "defaultSize": "4cpu-8gb", "lastBoatSize": "8cpu-16gb"}"#)
        XCTAssertEqual(CloudText.boatSize(s, ["2cpu-4gb", "8cpu-16gb"]), "8cpu-16gb")
        XCTAssertEqual(CloudText.boatSize(s, ["2cpu-4gb", "4cpu-8gb"]), "4cpu-8gb")
        XCTAssertEqual(CloudText.boatSize(s, ["2cpu-4gb"]), "2cpu-4gb")
    }

    /// A machine on the Boat shows no cost, and why it can't be reached once removed.
    func testBoatMachineWords() throws {
        let read = Date(timeIntervalSince1970: 1_800_000_000)
        let awake = try machine(#""phase": "awake", "state": "running", "host": "boat", "seconds": 7800, "cents": null"#)
        XCTAssertEqual(CloudText.spend(awake, since: read, now: read + 60), "Awake 2 h 11 min")
        let paused = try machine(#""phase": "paused", "host": "boat""#)
        XCTAssertEqual(CloudText.spend(paused, since: read), "Wakes on your next message")
        let gone = try machine(#""phase": "paused", "host": "boat", "unreachable": {"code": "boat_not_connected", "message": "Can't reach your Boat."}"#)
        XCTAssertEqual(CloudText.state(gone), "Can't reach")
        XCTAssertEqual(CloudText.spend(gone, since: read), "Can't reach your Boat.")
    }
}
