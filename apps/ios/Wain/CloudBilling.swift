import StoreKit
import SwiftUI

// Settings → Cloud's Plan, Usage and Biggest spenders cards (#255), read from
// `cloud_billing {org}`: the site's plan summary, passed through the server
// whole. Drawn to "Cloud 2 · Plans and spend" in Paper ("Wain — Design
// System" › iPhone — tabs). Buying is the website's alone: the only way out is
// Manage on wainhq.com, shown on the US storefront where Apple allows the link.

// MARK: Wire

struct CloudBilling: Decodable, Equatable {
    struct Org: Decodable, Equatable { let id: String; let name: String }
    struct Plan: Decodable, Equatable { let id: String; let name: String; var priceCents: Double? }
    struct Period: Decodable, Equatable { let start: String; let end: String }
    struct Trial: Decodable, Equatable { var open: Bool?; var on: Bool?; var cents: Double? }
    /// `low` at 80%, `out` at $0, `credit` once credit pays.
    struct Warning: Decodable, Equatable { let kind: String; let text: String }
    struct Ended: Decodable, Equatable { let plan: String; var at: String? }
    struct Size: Decodable, Equatable { let size: String; let seconds: Double; let cents: Double }
    struct Spender: Decodable, Equatable, Identifiable {
        let key: String
        /// `task`, `bot` or `base`.
        let kind: String
        var title: String?
        /// A bot's name for a task its bot started, else a person's first name.
        var by: String?
        let size: String
        let seconds: Double
        let cents: Double
        var id: String { key }
    }
    struct Usage: Decodable, Equatable {
        let from: String
        let to: String
        /// One figure per day from `from`, today's still growing.
        let days: [Double]
        let totalCents: Double
        let sizes: [Size]
        /// Biggest first.
        let spenders: [Spender]
    }

    let organization: Org
    let plan: Plan
    var period: Period?
    var renewsAt: String?
    var endsAt: String?
    var nextPlan: String?
    var includedCents: Double?
    var includedUsedCents: Double?
    var creditCents: Double?
    var leftCents: Double?
    /// "$31.20 left · about 312 hours at 4 vCPU".
    var left: String?
    var trial: Trial?
    var warning: Warning?
    /// Set while the org pays nothing: when its saved Cloud work is deleted.
    var deletesAt: String?
    var lapsedAt: String?
    var ended: Ended?
    var usage: Usage?
    /// Owner or admin.
    var manage: Bool?
}

/// What Show all opens: one org's spenders this month.
struct CloudSpendersPage: Hashable {
    let org: String
    let usage: CloudBilling.Usage

    static func == (a: Self, b: Self) -> Bool { a.org == b.org && a.usage == b.usage }
    func hash(into h: inout Hasher) { h.combine(org); h.combine(usage.from); h.combine(usage.totalCents) }
}

// MARK: Words

extension CloudText {
    private static let dayLength: TimeInterval = 86_400
    /// The size hours are counted at unless a row says otherwise.
    private static let defaultSize = "4cpu-8gb"

    /// "1 Jan", with the year only for a date more than six months off, as the desktop's card.
    static func billingDay(_ iso: String, now: Date = .now) -> String {
        parseDate(iso).map { dayText($0, now: now) } ?? iso
    }

    /// The site's billing months are UTC ones, so their days are named in UTC.
    private static func dayText(_ date: Date, now: Date, utc: Bool = false) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_GB")
        if utc { f.timeZone = utcZone }
        f.setLocalizedDateFormatFromTemplate(abs(date.timeIntervalSince(now)) > 183 * dayLength ? "d MMM y" : "d MMM")
        return f.string(from: date)
    }

    /// "$20", or "$12.50" where it has cents.
    static func price(_ cents: Double) -> String {
        cents.truncatingRemainder(dividingBy: 100) == 0 ? "$\(Int(cents / 100))" : dollars(cents)
    }

    /// The site's Billing page for the org.
    static func billingUrl(site: String, slug: String) -> URL? {
        URL(string: "\(site.hasSuffix("/") ? String(site.dropLast()) : site)/app/\(slug)/billing")
    }

    /// Free with nothing at all: no plan, credit, trial, warning or clock. The card is one row.
    static func noPlan(_ s: CloudBilling) -> Bool {
        s.plan.id == "free" && s.trial?.on != true && (s.leftCents ?? 0) <= 0 && (s.creditCents ?? 0) <= 0
            && s.warning == nil && s.deletesAt == nil && s.lapsedAt == nil && s.ended == nil
    }

    static func noPlanLine(_ org: String) -> String { "\(org) has no Cloud plan." }

    /// The line under the plan's name, or nil.
    static func planDetail(_ s: CloudBilling, now: Date = .now) -> String? {
        let org = s.organization.name
        if let at = s.endsAt { return "\(s.plan.name) ends \(billingDay(at, now: now)). \(org) moves to Free and keeps its credit." }
        if let next = s.nextPlan, let end = s.period?.end { return "Moves to \(next.prefix(1).uppercased() + next.dropFirst()) on \(billingDay(end, now: now))" }
        if let at = s.renewsAt { return "Renews \(billingDay(at, now: now))" }
        if s.trial?.on == true { return "On the \(price(s.trial?.cents ?? 0)) trial" }
        if let ended = s.ended, let at = ended.at { return "\(ended.plan) ended \(billingDay(at, now: now))" }
        return nil
    }

    /// Days to the deletion while it is inside its last week.
    private static func lapseDays(_ s: CloudBilling, now: Date) -> Double? {
        guard let at = s.deletesAt.flatMap(parseDate) else { return nil }
        let left = at.timeIntervalSince(now) / dayLength
        return left > 0 && left <= 7 ? left : nil
    }

    enum StripTone { case warn, out }

    /// The strip over the plan: the deletion inside its last week, else $0, else 80%. The
    /// phones' words carry no buying: the deletion as the pushes say it.
    static func strip(_ s: CloudBilling, now: Date = .now) -> (tone: StripTone, text: String)? {
        let org = s.organization.name
        if let days = lapseDays(s, now: now), let at = s.deletesAt {
            let on = billingDay(at, now: now)
            return (.warn, days <= 1 ? "Tomorrow, \(on), \(org)'s saved Cloud tasks, bots on Cloud and project setups will be deleted."
                : "\(org)'s saved Cloud tasks, bots on Cloud and project setups will be deleted on \(on).")
        }
        switch s.warning?.kind {
        case "out": return (.out, s.warning!.text)
        case "low": return (.warn, s.warning!.text)
        default: return nil
        }
    }

    struct Meter: Equatable {
        /// "$31.20 left".
        let amount: String
        /// "about 312 hours at 4 vCPU", absent at $0.
        let hours: String?
        /// Share of the bar filled, 0 to 1; nil draws no bar.
        let used: Double?
        /// `normal`, `warn` or `out`.
        let tone: String
        /// "$13.80 of $20.00 used", and "$25.00 credit" at the row's end.
        let start: String
        let end: String?
    }

    /// The balance: what's left, the bar, the figures under it. The trial fills against its
    /// own amount, a plan against its included time; credit alone draws no bar.
    static func meter(_ s: CloudBilling) -> Meter {
        let parts = (s.left ?? "\(dollars(s.leftCents ?? 0)) left").components(separatedBy: " · ")
        let hours = (s.leftCents ?? 0) > 0 && parts.count > 1 ? parts.dropFirst().joined(separator: " · ") : nil
        let tone = s.warning?.kind == "out" ? "out" : s.warning?.kind == "low" ? "warn" : "normal"
        let credit = (s.creditCents ?? 0) > 0 ? "\(dollars(s.creditCents!)) credit" : nil
        if s.trial?.on == true, let cents = s.trial?.cents, cents > 0 {
            let spent = min(cents, max(0, cents - (s.creditCents ?? 0)))
            return Meter(amount: parts[0], hours: hours, used: spent / cents, tone: tone,
                         start: "\(dollars(spent)) of \(dollars(cents)) used", end: nil)
        }
        if let included = s.includedCents, included > 0 {
            let used = s.includedUsedCents ?? 0
            return Meter(amount: parts[0], hours: hours, used: min(1, used / included), tone: tone,
                         start: "\(dollars(used)) of \(dollars(included)) used", end: credit)
        }
        return Meter(amount: parts[0], hours: hours, used: nil, tone: tone, start: credit ?? "No credit", end: nil)
    }

    /// The line under the balance once the deletion happened. Credit taking over is the
    /// desktop's alone: its sentence names the plan's price, and phones name none (#255).
    static func planInfo(_ s: CloudBilling, now: Date = .now) -> [String] {
        var lines: [String] = []
        if let at = s.lapsedAt, s.deletesAt == nil, s.plan.id == "free", (s.leftCents ?? 0) <= 0 {
            lines.append("\(s.organization.name)'s saved Cloud tasks, bots on Cloud and project setups were deleted on \(billingDay(at, now: now)), after 30 days with no plan or credit.")
        }
        return lines
    }

    // Usage

    private static let utcZone = TimeZone(identifier: "UTC")!

    /// "December" where the billing month is a calendar month, "This month" otherwise.
    static func monthName(_ u: CloudBilling.Usage) -> String {
        guard let from = parseDate(u.from), let to = parseDate(u.to) else { return "This month" }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = utcZone
        let a = cal.dateComponents([.day, .month], from: from), b = cal.dateComponents([.day, .month], from: to)
        guard a.day == 1, b.day == 1, let m1 = a.month, let m2 = b.month, (m2 - m1 + 12) % 12 == 1 else { return "This month" }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_GB")
        f.timeZone = utcZone
        f.dateFormat = "LLLL"
        return f.string(from: from)
    }

    /// "December: $13.80".
    static func usageTitle(_ u: CloudBilling.Usage) -> String { "\(monthName(u)): \(dollars(u.totalCents))" }

    /// The chart's two ends: "1 Dec" and "31 Dec".
    static func usageEnds(_ u: CloudBilling.Usage, now: Date = .now) -> (String, String) {
        guard let from = parseDate(u.from) else { return ("", "") }
        let last = from.addingTimeInterval(Double(max(0, u.days.count - 1)) * dayLength)
        return (dayText(from, now: now, utc: true), dayText(last, now: now, utc: true))
    }

    enum BarState { case spent, today, none }

    /// Each day's bar as a share of the biggest. Today's is still growing, so draws lighter;
    /// a day with nothing spent, or still to come, is a stub.
    static func usageBars(_ u: CloudBilling.Usage, now: Date = .now) -> [(share: Double, state: BarState)] {
        let top = u.days.max() ?? 0
        let today = parseDate(u.from).map { Int(floor(now.timeIntervalSince($0) / dayLength)) } ?? -1
        return u.days.enumerated().map { i, cents in
            if i > today || cents <= 0 || top <= 0 { return (0, .none) }
            return (cents / top, i == today ? .today : .spent)
        }
    }

    /// What VoiceOver reads for the bars: "1 Dec $3.20, 2 Dec $4.90 so far".
    static func barsLabel(_ u: CloudBilling.Usage, now: Date = .now) -> String {
        guard let from = parseDate(u.from) else { return usageTitle(u) }
        let spent = u.days.enumerated().filter { $0.element > 0 }.map { i, cents in
            "\(dayText(from.addingTimeInterval(Double(i) * dayLength), now: now, utc: true)) \(dollars(cents))"
        }
        return spent.isEmpty ? "Nothing spent yet" : spent.joined(separator: ", ") + " so far"
    }

    /// "96 h", "40 min" under an hour, and "(8 vCPU)" after it where `size` isn't the default.
    static func hours(_ seconds: Double, size: String? = nil) -> String {
        let h = Int((seconds / 3600).rounded())
        let time = h >= 1 ? "\(h) h" : "\(max(1, Int((seconds / 60).rounded()))) min"
        guard let size, size != defaultSize, let cpu = Int(size.prefix { $0.isNumber }) else { return time }
        return "\(time) (\(cpu) vCPU)"
    }

    static func spenderTitle(_ s: CloudBilling.Spender) -> String {
        s.title ?? (s.kind == "bot" ? "A bot" : s.kind == "base" ? "A project setup" : "A task")
    }

    /// "Ismat · 22 h".
    static func spenderLine(_ s: CloudBilling.Spender) -> String {
        [s.by, hours(s.seconds, size: s.size)].compactMap { $0 }.joined(separator: " · ")
    }

    /// "December: $13.80 across 14 tasks".
    static func spendersLine(_ u: CloudBilling.Usage) -> String {
        "\(usageTitle(u)) across \(u.spenders.count) \(u.spenders.count == 1 ? "task" : "tasks")"
    }

    /// The task's line while its machine is paused for want of credit.
    static func paused(_ m: CloudMachine?) -> String? {
        guard let m, m.phase == "paused", m.pausedFor == "no_credit", let org = m.org?.name else { return nil }
        return "Paused: \(org) is out of Cloud time."
    }
}

/// Apple lets an app link out to buy on the US storefront alone.
enum Storefronts {
    static func linksOut() async -> Bool {
        #if DEBUG
        // `-storefront USA` or `-storefront GBR` at launch, for the UI tests.
        if let code = UserDefaults.standard.string(forKey: "storefront") { return code == "USA" }
        #endif
        return await Storefront.current?.countryCode == "USA"
    }
}

// MARK: Cards

/// Every billing card's group: white on the page in light, as the boards draw them.
private struct BillingGroup<Content: View>: View {
    @ViewBuilder let content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content }
            .background(Theme.groupFill, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
            .clipShape(.rect(cornerRadius: Theme.Radius.group, style: .continuous))
    }
}

private struct BillingHeader: View {
    let title: String
    var body: some View {
        Text(title).font(Theme.Font.footnote).foregroundStyle(Theme.secondary).padding(.horizontal, Theme.Space.m)
            .accessibilityAddTraits(.isHeader)
    }
}

private struct Hairline: View {
    var body: some View { Rectangle().fill(Theme.hairline).frame(height: 0.5) }
}

/// The plan, its strip, the balance and its bar.
struct CloudPlanCard: View {
    let billing: CloudBilling
    /// Manage on wainhq.com: a manager's, on the US storefront.
    let manage: URL?
    @Environment(\.openURL) private var openURL
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let s = billing
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            BillingHeader(title: "Plan")
            BillingGroup {
                if CloudText.noPlan(s) {
                    planRow(CloudText.noPlanLine(s.organization.name), detail: nil, divider: false)
                } else {
                    if let strip = CloudText.strip(s) { stripRow(strip.tone, strip.text) }
                    planRow(s.plan.name, detail: CloudText.planDetail(s), divider: true)
                    balance(CloudText.meter(s), info: CloudText.planInfo(s))
                    if let manage {
                        Hairline()
                        Button { openURL(manage) } label: {
                            HStack(spacing: Theme.Space.m) {
                                Text("Manage on wainhq.com").font(Theme.Font.body).foregroundStyle(Theme.text)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                Image(systemName: "arrow.up.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.tertiary)
                            }
                            .padding(.leading, Theme.Space.l).padding(.trailing, 14).padding(.vertical, 11)
                            .frame(minHeight: 44).contentShape(.rect)
                        }
                        .buttonStyle(RowButtonStyle())
                        .accessibilityIdentifier("cloud.manage")
                    }
                }
            }
        }
    }

    private func stripRow(_ tone: CloudText.StripTone, _ text: String) -> some View {
        let colour = tone == .out ? Theme.destructive : Theme.accent
        return HStack(alignment: .top, spacing: 10) {
            Image(systemName: tone == .out ? "pause.circle.fill" : "exclamationmark.circle.fill")
                .font(.system(size: 17)).foregroundStyle(colour).padding(.top, 1)
            Text(text).font(Theme.Font.footnote).foregroundStyle(Theme.text).monospacedDigit()
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, Theme.Space.m).padding(.horizontal, Theme.Space.l)
        .background(colour.opacity(tone == .out ? 0.12 : 0.18))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("cloud.strip")
    }

    private func planRow(_ title: String, detail: String?, divider: Bool) -> some View {
        let big = typeSize.isAccessibilitySize
        return VStack(spacing: 0) {
            HStack(alignment: big ? .top : .center, spacing: Theme.Space.m) {
                Image(systemName: "cloud").font(.system(size: big ? 30 : 19)).foregroundStyle(Theme.secondary)
                    .frame(width: big ? 34 : 22).padding(.top, big ? 7 : 0)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(Theme.Font.body).foregroundStyle(Theme.text)
                    if let detail { Text(detail).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, Theme.Space.l).padding(.trailing, 14).padding(.vertical, Theme.Space.m)
            .frame(minHeight: 52)
            .accessibilityElement(children: .combine)
            if divider { Hairline() }
        }
    }

    private func balance(_ m: CloudText.Meter, info: [String]) -> some View {
        let big = typeSize.isAccessibilitySize
        let fill = m.tone == "out" ? Theme.destructive : m.tone == "warn" ? Theme.accent : Theme.text
        return VStack(alignment: .leading, spacing: big ? 12 : 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(m.amount).font(Theme.Font.amount).foregroundStyle(Theme.text).monospacedDigit()
                if let hours = m.hours { Text(hours).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary) }
            }
            .accessibilityElement(children: .combine)
            if let used = m.used {
                let height: CGFloat = big ? 10 : 6
                GeometryReader { g in
                    Capsule().fill(Theme.card)
                        .overlay(alignment: .leading) { Capsule().fill(fill).frame(width: (g.size.width * used).rounded()) }
                }
                .frame(height: height)
                .accessibilityElement()
                .accessibilityLabel("Cloud time used")
                .accessibilityValue("\(Int((used * 100).rounded())) percent, \(m.start)")
            }
            if big {
                VStack(alignment: .leading, spacing: 4) {
                    Text(m.start)
                    if let end = m.end { Text(end) }
                }
                .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).monospacedDigit()
            } else {
                HStack(spacing: Theme.Space.m) {
                    Text(m.start)
                    Spacer(minLength: 0)
                    if let end = m.end { Text(end) }
                }
                .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).monospacedDigit()
            }
            ForEach(info, id: \.self) { line in
                VStack(alignment: .leading, spacing: 0) {
                    Hairline().padding(.bottom, Theme.Space.m)
                    HStack(alignment: .top, spacing: Theme.Space.s) {
                        Image(systemName: "info.circle.fill").font(.system(size: 15)).foregroundStyle(Theme.tertiary).padding(.top, 1)
                        Text(line).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .accessibilityElement(children: .combine)
                }
                .padding(.top, 2)
            }
        }
        .padding(.horizontal, Theme.Space.l).padding(.top, 14).padding(.bottom, Theme.Space.l)
    }
}

/// The month's spend a bar a day, then hours and cost by size.
struct CloudUsageCard: View {
    let usage: CloudBilling.Usage

    var body: some View {
        let u = usage
        let (first, last) = CloudText.usageEnds(u)
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            BillingHeader(title: "Usage")
            BillingGroup {
                VStack(alignment: .leading, spacing: 10) {
                    Text(CloudText.usageTitle(u)).font(Theme.Font.bodyStrong).foregroundStyle(Theme.text).monospacedDigit()
                    DayBars(bars: CloudText.usageBars(u))
                        .frame(height: 72)
                        .accessibilityElement()
                        .accessibilityLabel(CloudText.barsLabel(u))
                    HStack {
                        Text(first)
                        Spacer()
                        Text(last)
                    }
                    .font(.system(size: 12)).foregroundStyle(Theme.tertiary)
                    .accessibilityHidden(true)
                }
                .padding(.vertical, 14).padding(.horizontal, Theme.Space.l)
                ForEach(u.sizes, id: \.size) { s in
                    Hairline()
                    HStack(spacing: Theme.Space.m) {
                        Text(CloudText.sizeName(s.size) ?? s.size).foregroundStyle(Theme.text).frame(maxWidth: .infinity, alignment: .leading)
                        Text(CloudText.hours(s.seconds)).foregroundStyle(Theme.tertiary).frame(minWidth: 44, alignment: .trailing)
                        Text(CloudText.dollars(s.cents)).foregroundStyle(Theme.text).frame(minWidth: 56, alignment: .trailing)
                    }
                    .font(Theme.Font.body).monospacedDigit()
                    .padding(.vertical, 10).padding(.horizontal, Theme.Space.l)
                    .frame(minHeight: 44)
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }
}

/// Thirty-odd bars on one baseline, rounded on top, as the board's chart.
private struct DayBars: View {
    let bars: [(share: Double, state: CloudText.BarState)]

    var body: some View {
        Canvas { ctx, size in
            let n = CGFloat(max(1, bars.count))
            // The board's 612 viewBox: 15.87 a slot and 4 between, scaled to the width.
            let gap = size.width * 4 / 612
            let width = (size.width - gap * (n - 1)) / n
            for (i, bar) in bars.enumerated() {
                let x = CGFloat(i) * (width + gap)
                switch bar.state {
                case .none:
                    ctx.fill(Path(CGRect(x: x, y: size.height - 3, width: width, height: 3)), with: .color(Theme.hairline))
                case .spent, .today:
                    let h = max(3, size.height * bar.share)
                    let rect = CGRect(x: x, y: size.height - h, width: width, height: h)
                    let path = Path(roundedRect: rect, cornerRadii: .init(topLeading: 2.5, topTrailing: 2.5))
                    ctx.fill(path, with: .color(bar.state == .today ? Theme.text.opacity(0.38) : Theme.text))
                }
            }
        }
    }
}

/// The three biggest spenders, and Show all for the rest.
struct CloudSpendersCard: View {
    let org: String
    let usage: CloudBilling.Usage
    static let shown = 3

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            BillingHeader(title: "Biggest spenders")
            BillingGroup {
                ForEach(Array(usage.spenders.prefix(Self.shown).enumerated()), id: \.element.id) { i, s in
                    if i > 0 { Hairline() }
                    CloudSpenderRow(spender: s)
                }
                if usage.spenders.count > Self.shown {
                    Hairline()
                    NavigationLink(value: SettingsPage.cloudSpenders(CloudSpendersPage(org: org, usage: usage))) {
                        SettingsRow("Show all").frame(minHeight: 44)
                    }
                    .buttonStyle(RowButtonStyle())
                    .accessibilityIdentifier("cloud.showAll")
                }
            }
        }
    }
}

struct CloudSpenderRow: View {
    let spender: CloudBilling.Spender

    var body: some View {
        HStack(spacing: Theme.Space.m) {
            VStack(alignment: .leading, spacing: 2) {
                Text(CloudText.spenderTitle(spender)).font(Theme.Font.body).foregroundStyle(Theme.text)
                Text(CloudText.spenderLine(spender)).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Text(CloudText.dollars(spender.cents)).font(Theme.Font.body).foregroundStyle(Theme.text).monospacedDigit()
        }
        .padding(.vertical, 10).padding(.horizontal, Theme.Space.l)
        .frame(minHeight: 52)
        .accessibilityElement(children: .combine)
    }
}

/// Show all: every spender this month, biggest first.
struct CloudSpenders: View {
    let page: CloudSpendersPage

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.s) {
                Text(CloudText.spendersLine(page.usage)).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                    .monospacedDigit().padding(.horizontal, Theme.Space.m)
                BillingGroup {
                    ForEach(Array(page.usage.spenders.enumerated()), id: \.element.id) { i, s in
                        if i > 0 { Hairline() }
                        CloudSpenderRow(spender: s)
                    }
                }
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.top, Theme.Space.m)
            .padding(.bottom, Theme.Space.xl)
        }
        .background(Theme.card.ignoresSafeArea())
        .navigationTitle("Biggest spenders")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// "Paused: Plorigo is out of Cloud time." at the end of a Cloud task's chat.
struct CloudPausedLine: View {
    let text: String

    var body: some View {
        HStack(alignment: .top, spacing: Theme.Space.s) {
            Image(systemName: "pause.circle.fill").font(.system(size: 17)).foregroundStyle(Theme.destructive).padding(.top, 1)
            Text(text).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("cloud.paused")
    }
}
