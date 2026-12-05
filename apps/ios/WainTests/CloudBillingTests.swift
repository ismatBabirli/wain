import XCTest
@testable import Wain

/// Settings → Cloud's Plan, Usage and Biggest spenders cards (#255): reading `cloud_billing`
/// and every line the cards say, against the boards in "Cloud 2 · Plans and spend".
final class CloudBillingTests: XCTestCase {
    private var zone: TimeZone!

    override func setUp() {
        zone = NSTimeZone.default
        // Dates sit at noon UTC; pinning the zone keeps a run abroad on the same day.
        NSTimeZone.default = TimeZone(identifier: "UTC")!
    }

    override func tearDown() { NSTimeZone.default = zone }

    private func at(_ iso: String) -> Date { parseDate(iso)! }

    private func summary(_ fields: String) throws -> CloudBilling {
        try JSONDecoder().decode(CloudBilling.self, from: Data(#"{"organization":{"id":"o1","name":"Plorigo"},\#(fields)}"#.utf8))
    }

    func testPlusReadsAsTheBoard() throws {
        let s = try summary(#"""
        "plan":{"id":"plus","name":"Plus","priceCents":2000},"status":"active",
        "period":{"start":"2026-12-01T00:00:00.000Z","end":"2027-01-01T00:00:00.000Z"},
        "renewsAt":"2027-01-01T12:00:00.000Z","endsAt":null,"nextPlan":null,
        "includedCents":2000,"includedUsedCents":1380,"creditCents":2500,"leftCents":3120,
        "left":"$31.20 left · about 312 hours at 4 vCPU","trial":{"open":false,"on":false,"cents":500},
        "awakeCap":10,"warning":null,"deletesAt":null,"lapsedAt":null,"ended":null,"usage":null,"manage":true,"later":1
        """#)
        let now = at("2026-12-04T12:00:00.000Z")
        XCTAssertFalse(CloudText.noPlan(s))
        XCTAssertNil(CloudText.strip(s, now: now))
        XCTAssertEqual(CloudText.planDetail(s, now: now), "Renews 1 Jan")
        XCTAssertEqual(CloudText.meter(s), CloudText.Meter(amount: "$31.20 left", hours: "about 312 hours at 4 vCPU", used: 0.69,
                                                           tone: "normal", start: "$13.80 of $20.00 used", end: "$25.00 credit"))
        XCTAssertEqual(CloudText.planInfo(s, now: now), [])
    }

    func testTrialAtEightyPercent() throws {
        let s = try summary(#"""
        "plan":{"id":"free","name":"Free","priceCents":0},"includedCents":0,"includedUsedCents":0,"creditCents":90,"leftCents":90,
        "left":"$0.90 left · about 9 hours at 4 vCPU","trial":{"open":false,"on":true,"cents":500},
        "warning":{"kind":"low","text":"Chatale AI has used 80% of its Cloud time this month: $0.90 left, about 9 hours at 4 vCPU."}
        """#)
        XCTAssertEqual(CloudText.planDetail(s), "On the $5 trial")
        let strip = try XCTUnwrap(CloudText.strip(s))
        XCTAssertEqual(strip.tone, .warn)
        XCTAssertEqual(strip.text, "Chatale AI has used 80% of its Cloud time this month: $0.90 left, about 9 hours at 4 vCPU.")
        let m = CloudText.meter(s)
        XCTAssertEqual(m.used!, 0.82, accuracy: 0.0001)
        XCTAssertEqual([m.amount, m.hours, m.start, m.tone], ["$0.90 left", "about 9 hours at 4 vCPU", "$4.10 of $5.00 used", "warn"])
        XCTAssertNil(m.end)
    }

    func testOutOfTimePausesInRed() throws {
        let s = try summary(#"""
        "plan":{"id":"plus","name":"Plus","priceCents":2000},"renewsAt":"2027-01-01T12:00:00.000Z",
        "includedCents":2000,"includedUsedCents":2000,"creditCents":0,"leftCents":0,"left":"$0.00 left · about 0 hours at 4 vCPU",
        "warning":{"kind":"out","text":"Plorigo is out of Cloud time. Its Cloud machines are paused."}
        """#)
        XCTAssertEqual(CloudText.strip(s)?.tone, .out)
        XCTAssertEqual(CloudText.meter(s), CloudText.Meter(amount: "$0.00 left", hours: nil, used: 1, tone: "out",
                                                           start: "$20.00 of $20.00 used", end: nil))
    }

    func testDeletionWarnsAWeekAndADayBeforeWithNoBuyingWords() throws {
        let s = try summary(#"""
        "plan":{"id":"free","name":"Free","priceCents":0},"includedCents":0,"creditCents":0,"leftCents":0,"left":"$0.00 left · about 0 hours at 4 vCPU",
        "warning":{"kind":"out","text":"Plorigo is out of Cloud time. Its Cloud machines are paused."},
        "deletesAt":"2027-01-31T12:00:00.000Z","ended":{"plan":"Plus","at":"2027-01-01T12:00:00.000Z"}
        """#)
        let week = try XCTUnwrap(CloudText.strip(s, now: at("2027-01-24T13:00:00.000Z")))
        XCTAssertEqual(week.text, "Plorigo's saved Cloud tasks, bots on Cloud and project setups will be deleted on 31 Jan.")
        let day = try XCTUnwrap(CloudText.strip(s, now: at("2027-01-30T13:00:00.000Z")))
        XCTAssertEqual(day.text, "Tomorrow, 31 Jan, Plorigo's saved Cloud tasks, bots on Cloud and project setups will be deleted.")
        for text in [week.text, day.text] {
            for word in ["$", "credit", "plan", "wainhq", "buy"] { XCTAssertFalse(text.contains(word), "\(word) in \(text)") }
        }
        // Before the last week, $0 says itself.
        XCTAssertEqual(CloudText.strip(s, now: at("2027-01-10T12:00:00.000Z"))?.tone, .out)
        XCTAssertEqual(CloudText.planDetail(s, now: at("2027-01-24T13:00:00.000Z")), "Plus ended 1 Jan")
        XCTAssertEqual(CloudText.meter(s), CloudText.Meter(amount: "$0.00 left", hours: nil, used: nil, tone: "out", start: "No credit", end: nil))
    }

    func testAfterDeletionAndNoPlan() throws {
        let gone = try summary(#"""
        "plan":{"id":"free","name":"Free"},"creditCents":0,"leftCents":0,"left":"$0.00 left · about 0 hours at 4 vCPU",
        "lapsedAt":"2027-01-31T12:00:00.000Z","ended":{"plan":"Plus","at":"2027-01-01T12:00:00.000Z"}
        """#)
        XCTAssertEqual(CloudText.planInfo(gone, now: at("2027-02-02T12:00:00.000Z")),
                       ["Plorigo's saved Cloud tasks, bots on Cloud and project setups were deleted on 31 Jan, after 30 days with no plan or credit."])
        XCTAssertFalse(CloudText.noPlan(gone))
        let none = try summary(#""plan":{"id":"free","name":"Free"},"creditCents":0,"leftCents":0,"trial":{"open":true,"on":false}"#)
        XCTAssertTrue(CloudText.noPlan(none))
        XCTAssertEqual(CloudText.noPlanLine("Side Projects"), "Side Projects has no Cloud plan.")
        let credit = try summary(#"""
        "plan":{"id":"plus","name":"Plus"},"includedCents":2000,"includedUsedCents":2000,"creditCents":2500,"leftCents":2500,
        "warning":{"kind":"credit","text":"Plus's $20 is used up. Cloud is now spending Plorigo's credit: $25.00 left."}
        """#)
        XCTAssertNil(CloudText.strip(credit))
        XCTAssertEqual(CloudText.planInfo(credit), [], "a phone names no plan's price")
    }

    func testUsageBarsHoursAndSpenders() throws {
        var days = [320.0, 490, 230, 340]
        days += Array(repeating: 0, count: 27)
        let spenders = (0..<14).map { i in
            #"{"key":"m\#(i)","kind":"task","title":"Task \#(i)","by":"Ismat","size":"4cpu-8gb","seconds":3600,"cents":10}"#
        }.joined(separator: ",")
        let s = try summary(#"""
        "plan":{"id":"plus","name":"Plus"},"usage":{"from":"2026-12-01T00:00:00.000Z","to":"2027-01-01T00:00:00.000Z",
        "days":\#(days),"totalCents":1380,
        "sizes":[{"size":"4cpu-8gb","seconds":345600,"cents":960},{"size":"8cpu-16gb","seconds":75600,"cents":420}],
        "spenders":[\#(spenders)]}
        """#)
        let u = try XCTUnwrap(s.usage)
        let now = at("2026-12-04T15:00:00.000Z")
        XCTAssertEqual(CloudText.usageTitle(u), "December: $13.80")
        let ends = CloudText.usageEnds(u, now: now)
        XCTAssertEqual([ends.0, ends.1], ["1 Dec", "31 Dec"])
        let bars = CloudText.usageBars(u, now: now)
        XCTAssertEqual(bars.count, 31)
        XCTAssertEqual(bars.prefix(5).map { $0.state }, [.spent, .spent, .spent, .today, .none])
        XCTAssertEqual(bars[1].share, 1)
        XCTAssertEqual(CloudText.barsLabel(u, now: now), "1 Dec $3.20, 2 Dec $4.90, 3 Dec $2.30, 4 Dec $3.40 so far")
        XCTAssertEqual(u.sizes.map { CloudText.hours($0.seconds) }, ["96 h", "21 h"])
        XCTAssertEqual(CloudText.hours(2400), "40 min")
        XCTAssertEqual(CloudText.hours(50400, size: "8cpu-16gb"), "14 h (8 vCPU)")
        XCTAssertEqual(CloudText.spendersLine(u), "December: $13.80 across 14 tasks")
        let bot = CloudBilling.Spender(key: "b", kind: "bot", title: nil, by: "Wain ADE: Senior Engineer", size: "4cpu-8gb", seconds: 50400, cents: 280)
        XCTAssertEqual([CloudText.spenderTitle(bot), CloudText.spenderLine(bot)], ["A bot", "Wain ADE: Senior Engineer · 14 h"])
        // A month that isn't a calendar one.
        let odd = CloudBilling.Usage(from: "2026-12-15T00:00:00.000Z", to: "2027-01-15T00:00:00.000Z", days: [], totalCents: 0, sizes: [], spenders: [])
        XCTAssertEqual(CloudText.usageTitle(odd), "This month: $0.00")
    }

    func testPausedLineMenuMarkAndLinks() throws {
        let paused = try JSONDecoder().decode(CloudMachine.self, from: Data(#"""
        {"id":"m1","phase":"paused","pausedFor":"no_credit","org":{"id":"o1","name":"Plorigo"}}
        """#.utf8))
        XCTAssertEqual(CloudText.paused(paused), "Paused: Plorigo is out of Cloud time.")
        let idle = try JSONDecoder().decode(CloudMachine.self, from: Data(#"{"id":"m1","phase":"paused","pausedFor":"idle","org":{"id":"o1","name":"Plorigo"}}"#.utf8))
        XCTAssertNil(CloudText.paused(idle))

        let state = try JSONDecoder().decode(CloudState.self, from: Data(#"""
        {"signedIn":true,"orgs":[{"id":"c1","name":"Chatale AI","plan":{"name":"Free"},"trial":{"on":true},"leftCents":90,"low":true}]}
        """#.utf8))
        let row = try XCTUnwrap(CloudText.row(state, pick: nil))
        XCTAssertEqual(row.line, "Chatale AI")
        XCTAssertTrue(row.low)

        // A tapped warning opens Settings → Cloud on its org; a chat's session opens the chat.
        XCTAssertEqual(Push.cloudOrg("cloud:org_plorigo3:lapse1"), "org_plorigo3")
        XCTAssertNil(Push.cloudOrg("7f1c0a52-cloud:x"))

        XCTAssertEqual(CloudText.billingUrl(site: "https://wainhq.com/", slug: "plorigo")?.absoluteString, "https://wainhq.com/app/plorigo/billing")
        XCTAssertEqual([CloudText.price(500), CloudText.price(1250)], ["$5", "$12.50"])
    }
}
