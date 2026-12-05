import XCTest
@testable import Wain

/// Settings → Cloud → Projects (#259): reading the site's answers, the words each state says,
/// and the rule New task's no-base notice keeps. The same cases as the desktop's.
final class CloudProjectsTests: XCTestCase {
    private func decode<T: Decodable>(_ json: String, as: T.Type = T.self) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }

    private func project(_ state: String, base: String = "null", build: String = "null") throws -> CloudProject {
        try decode(#"""
        {"id":"p1","organizationId":"o1","repo":"plorigo/wain","branch":"main","env":[{"name":"STRIPE_SECRET_KEY"}],
         "runtime":[{"tool":"node","version":"22"}],"install":"pnpm install","apps":[],"detected":["runtime"],
         "canEdit":true,"setupAt":"2026-12-03T10:00:00Z","state":"\#(state)","base":\#(base),"build":\#(build),"activity":[],"later":1}
        """#)
    }

    private let base = #"{"buildId":"b0","builtAt":"2026-12-03T12:00:00Z","commit":"abc","seconds":372}"#
    private func build(status: String, at: String = "2", reason: String = "null", steps: String? = nil) -> String {
        let steps = steps ?? #"""
        [{"kind":"start","name":"Start the machine","app":null,"state":"done","ms":12000,"log":[]},
         {"kind":"install","name":"Install","app":null,"state":"done","ms":100000,"log":[]},
         {"kind":"build","name":"Build web","app":"web","state":"running","ms":null,"log":["> next build"]},
         {"kind":"test","name":"Test web","app":"web","state":"waiting","ms":null,"log":[]},
         {"kind":"save","name":"Save the base","app":null,"state":"waiting","ms":null,"log":[]}]
        """#
        return #"""
        {"id":"b1","status":"\#(status)","saving":false,"steps":\#(steps),"at":\#(at),"reason":\#(reason),"commit":null,
         "startedBy":null,"startedAt":"2026-12-03T10:00:00Z","endedAt":null,"seconds":240}
        """#
    }

    func testBaseCardSaysEachStateAsTheBoardsDo() throws {
        let ready = try project("ready", base: base)
        XCTAssertEqual([ProjectText.stateTitle(ready), ProjectText.baseLine(ready)], ["Ready", "Built 3 Dec from main · 6 min"])
        XCTAssertEqual(ProjectText.baseLine(try project("out_of_date", base: base)),
                       "The setup changed since the last build. Built 3 Dec from main · 6 min")
        let building = try project("building", build: build(status: "building"))
        XCTAssertEqual([ProjectText.stateTitle(building), ProjectText.baseLine(building)], ["Building", "Step 3 of 5 · Build web"])
        XCTAssertEqual(ProjectText.baseLine(try project("not_built")), "No base yet")
        XCTAssertEqual(ready.env.map(\.name), ["STRIPE_SECRET_KEY"])
        XCTAssertEqual(building.build?.steps[2].log, ["> next build"])
    }

    func testFailedNamesItsStepOrTheSitesReason() throws {
        let steps = #"""
        [{"kind":"start","name":"Start the machine","app":null,"state":"done","ms":1000,"log":[]},
         {"kind":"test","name":"Test api","app":"api","state":"failed","ms":2000,"log":["✗ src/paywall.test.ts"]}]
        """#
        let failed = try project("failed", build: build(status: "failed", at: "1", steps: steps))
        XCTAssertEqual(ProjectText.stateTitle(failed), "Failed at Test api")
        XCTAssertEqual(ProjectText.baseLine(failed), "3 Dec from main · after 4 min")
        let stalled = try project("failed", build: build(status: "failed", at: "null", reason: #""No progress for an hour, so the build stopped.""#))
        XCTAssertEqual([ProjectText.stateTitle(stalled), ProjectText.baseLine(stalled)],
                       ["Failed", "No progress for an hour, so the build stopped."])
    }

    func testStoppedSaysTheSitesWordsAndWhereItStopped() throws {
        let stopped = try project("stopped", build: build(status: "stopped", reason: #""Stopped: Plorigo is out of Cloud time.""#))
        XCTAssertEqual([ProjectText.stateTitle(stopped), ProjectText.baseLine(stopped)],
                       ["Stopped: Plorigo is out of Cloud time.", "At step 3 of 5 · Build web"])
    }

    func testTimes() {
        XCTAssertEqual([12_000, 100_000, 120_000].map(ProjectText.stepTime), ["12 s", "1 min 40 s", "2 min"])
        XCTAssertEqual([40, 372, 3900].map(ProjectText.buildTime), ["40 s", "6 min", "1 h 5 min"])
    }

    func testProjectsRows() throws {
        let rows: CloudProjectRows = try decode(#"""
        {"projects":[
          {"id":"a","repo":"plorigo/wain","state":"ready","builtAt":"2026-12-03T12:00:00Z","seconds":372,"step":null},
          {"id":"b","repo":"plorigo/site","state":"building","builtAt":null,"seconds":null,"step":{"at":2,"of":5,"name":"Build web"}},
          {"id":"c","repo":"plorigo/infra","state":"not_built","builtAt":null,"seconds":null,"step":null},
          {"id":"d","repo":"plorigo/app","state":"failed","builtAt":null,"seconds":null,"step":{"at":3,"of":5,"name":"Test api"}}]}
        """#)
        XCTAssertEqual(rows.projects.map(ProjectText.rowSummary), [
            "Ready · Built 3 Dec · 6 min", "Building · Step 3 of 5 · Build web", "No base yet", "Failed · At Test api",
        ])
    }

    func testDetectAgainsChanges() throws {
        let offer: CloudDetected = try decode(#"""
        {"changes":[
          {"part":"runtime","from":[{"tool":"node","version":"22"},{"tool":"pnpm","version":"10"},{"tool":"go","version":"1.24"}],
                            "to":[{"tool":"node","version":"24"},{"tool":"pnpm","version":"10"},{"tool":"rust","version":"stable"}]},
          {"part":"apps","from":[{"name":"web","path":"apps/web","build":"pnpm build","test":"pnpm test","enabled":true}],
                         "to":[{"name":"web","path":"apps/web","build":"pnpm build","test":"pnpm test --run","enabled":true},
                               {"name":"cli","path":".","build":"cargo build","test":"","enabled":true}]},
          {"part":"env","from":["A","B"],"to":["B","C"]}],
         "kept":["install"],"branch":"main",
         "project":{"id":"p1","repo":"plorigo/wain","branch":"main","env":[],"runtime":[],"install":"","apps":[],"detected":[],"state":"ready"}}
        """#)
        XCTAssertEqual(ProjectText.detectTitle(offer), "Detect again found 3 changes")
        XCTAssertEqual(offer.changes.map(ProjectText.changeLines), [
            ["Node.js 22 → 24", "New: Rust stable", "No longer found: Go"],
            ["web's Test command: pnpm test --run", "New app: cli"],
            ["New: C", "No longer listed: A"],
        ])
        XCTAssertEqual(ProjectText.kept("install"), "Install was edited, so it stays.")
        XCTAssertEqual(ProjectText.kept("apps"), "Apps were edited, so they stay.")
        XCTAssertEqual(ProjectText.detectTitle(nil), "Detect again")
    }

    func testTheRestOfThePage() {
        XCTAssertEqual(ProjectText.versionChoices("node", current: "22"), ["24", "22", "20", "18", ""])
        XCTAssertEqual(ProjectText.versionChoices("node", current: "22.19.0"), ["22.19.0", "24", "22", "20", "18", ""])
        XCTAssertEqual(ProjectText.version(""), "Default")
        XCTAssertEqual(["> next build", "✗ src/paywall.test.ts", "Compiled"].map(ProjectText.tone), [.echo, .bad, .plain])
        let now = ProjectText.date("2026-12-05T12:00:00Z")!
        XCTAssertEqual(["2026-12-05T11:59:30Z", "2026-12-05T10:00:00Z", "2026-12-04T11:00:00.000Z"].map { ProjectText.ago($0, now: now) },
                       ["now", "2h", "1d"])
        XCTAssertTrue(ProjectText.envNameOK("STRIPE_SECRET_KEY"))
        XCTAssertFalse(ProjectText.envNameOK("1BAD"))
        XCTAssertFalse(ProjectText.envNameOK("HAS SPACE"))
    }

    func testActivityByFirstName() throws {
        let a: CloudProject.Activity = try decode(#"{"who":{"id":"u","name":"Ismat Babirli"},"action":"reveal","names":["STRIPE_SECRET_KEY"],"at":""}"#)
        XCTAssertEqual(ProjectText.activity(a), "Ismat revealed STRIPE_SECRET_KEY")
        let b: CloudProject.Activity = try decode(#"{"who":null,"action":"set","names":["A","B"],"at":""}"#)
        XCTAssertEqual(ProjectText.activity(b), "Someone saved A, B")
    }

    func testReadOnlyWhenTheSiteSaysSo() throws {
        let p: CloudProject = try decode(#"{"id":"p1","repo":"plorigo/wain","branch":"main","env":[],"runtime":[],"install":"","apps":[],"detected":[],"canEdit":false,"state":"ready"}"#)
        XCTAssertEqual(p.canEdit, false)
        XCTAssertEqual(ProjectText.readOnly("plorigo/wain"),
                       "Only someone who can push to plorigo/wain can change its setup, build its base or see its values.")
    }

    func testNoBaseNotice() throws {
        func answer(_ projects: String...) throws -> CloudRepoProjects {
            let orgs = projects.enumerated().map { i, p in #"{"id":"o\#(i)","name":"Org \#(i)","project":\#(p)}"# }
            return try decode(#"{"repo":"plorigo/wain","orgs":[\#(orgs.joined(separator: ","))]}"#)
        }
        let unbuilt = #"{"id":"p1","state":"not_built","hasBase":false}"#, built = #"{"id":"p1","state":"ready","hasBase":true}"#
        XCTAssertEqual(ProjectText.baseNotice(try answer("null"), org: nil), BaseNoticeTarget(org: "o0", project: nil))
        XCTAssertEqual(ProjectText.baseNotice(try answer("null", unbuilt), org: nil), BaseNoticeTarget(org: "o1", project: "p1"))
        XCTAssertNil(ProjectText.baseNotice(try answer(built), org: nil))
        XCTAssertNil(ProjectText.baseNotice(try answer(), org: nil), "no org can run it at all")
        // Only the org that pays, where New task knows it.
        XCTAssertEqual(ProjectText.baseNotice(try answer(built, "null"), org: "o1"), BaseNoticeTarget(org: "o1", project: nil))
        XCTAssertNil(ProjectText.baseNotice(try answer(built, "null"), org: "o0"))
        XCTAssertEqual(ProjectText.noticeTitle("plorigo/wain"), "plorigo/wain has no base yet.")
    }

    func testDontAskForThisProject() {
        let key = "cloud.baseNoticeSkipped"
        let before = UserDefaults.standard.stringArray(forKey: key)
        defer { UserDefaults.standard.set(before, forKey: key) }
        UserDefaults.standard.removeObject(forKey: key)
        XCTAssertFalse(ProjectText.skipped("plorigo/wain"))
        ProjectText.skip("Plorigo/Wain")
        ProjectText.skip("plorigo/wain")
        XCTAssertTrue(ProjectText.skipped("plorigo/wain"))
        XCTAssertEqual(UserDefaults.standard.stringArray(forKey: key), ["plorigo/wain"])
    }
}
