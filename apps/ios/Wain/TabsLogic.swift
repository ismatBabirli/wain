import Foundation

// The rules the four tabs and the usage chips file things by, kept apart from
// any view so `WainTests` can hold them to the rules both phone apps follow.

// MARK: Home

/// What Home knows of one session, read off the store: enough to file it.
struct HomeFact {
    let key: SessionKey
    let modified: Date
    /// A bot's chat rather than a task.
    var bot = false
    /// A bot's task the lists leave out: it counts only while it waits on the reader.
    var hidden = false
    var asking = false
    /// An open PR GitHub calls ready, the Tasks sheet's rule.
    var readyPr = false
    /// A bot's task gone quiet on the reader (its bot's stall card).
    var stalled = false
    var busy = false
    /// Finished and not yet looked at.
    var unread = false
}

/// One row on Home and why it is there.
enum HomeRow: Hashable, Identifiable {
    case ask(SessionKey), merge(SessionKey), stall(SessionKey), working(SessionKey), new(SessionKey)
    var id: Self { self }
    var key: SessionKey {
        switch self { case .ask(let k), .merge(let k), .stall(let k), .working(let k), .new(let k): k }
    }
}

struct HomeSections: Equatable {
    var waiting: [HomeRow] = []
    var working: [HomeRow] = []
    var new: [HomeRow] = []
    var isEmpty: Bool { waiting.isEmpty && working.isEmpty && new.isEmpty }
}

/// Home's three sections, newest first in each: what waits on the reader (a card,
/// a PR ready to merge, a bot's task gone quiet), what is mid-turn, and what
/// finished unread. A session is filed once, the first section that holds it.
func homeSections(_ facts: [HomeFact]) -> HomeSections {
    var out = HomeSections()
    for f in facts.sorted(by: { $0.modified > $1.modified }) {
        if f.asking { out.waiting.append(.ask(f.key)) }
        else if f.readyPr && !f.bot { out.waiting.append(.merge(f.key)) }
        else if f.stalled { out.waiting.append(.stall(f.key)) }
        else if f.hidden { continue }
        else if f.busy { out.working.append(.working(f.key)) }
        else if f.unread { out.new.append(.new(f.key)) }
    }
    return out
}

// MARK: Bots

/// One bot as the roster orders it.
struct BotFact {
    let id: String
    var waiting = false
    var unread = false
    var working = false
    var active: Date?
    /// Its place from the desktop's drag; nil while unplaced.
    var order: Int? = nil
}

/// The roster's order: waiting on the reader, unread, working, the rest; within each, the
/// desktop's order, then newest activity first for bots never placed.
func botOrder(_ bots: [BotFact]) -> [String] {
    func rank(_ b: BotFact) -> Int { b.waiting ? 0 : b.unread ? 1 : b.working ? 2 : 3 }
    return bots.enumerated().sorted { a, b in
        let (ra, rb) = (rank(a.element), rank(b.element))
        if ra != rb { return ra < rb }
        let (oa, ob) = (a.element.order ?? .max, b.element.order ?? .max)
        if oa != ob { return oa < ob }
        let (ta, tb) = (a.element.active ?? .distantPast, b.element.active ?? .distantPast)
        return ta != tb ? ta > tb : a.offset < b.offset
    }.map(\.element.id)
}

// MARK: Bot groups

// The desktop's rules from `lib/bots.ts` (#183), restated for #196 and held by the same cases.

/// A group's identity: its name trimmed and in any case, as the server matches it.
/// Nil is ungrouped, a blank name included.
func groupKey(_ group: String?) -> String? {
    let key = group?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    return key.isEmpty ? nil : key
}

/// One run of the Bots tab: the ungrouped bots, under no header, or a group,
/// spelled as its first bot spells it.
struct BotSection<T> {
    let key: String?
    let name: String?
    var items: [T]
}

/// The ungrouped run first, then each group where its first bot sits; the same name
/// on two servers is one group, and a run with no bots is left out (`botSections`).
func botSections<T>(_ list: [T], group: (T) -> String?) -> [BotSection<T>] {
    var ungrouped = BotSection<T>(key: nil, name: nil, items: [])
    var groups: [BotSection<T>] = []
    for item in list {
        guard let key = groupKey(group(item)) else { ungrouped.items.append(item); continue }
        if let i = groups.firstIndex(where: { $0.key == key }) { groups[i].items.append(item) }
        else { groups.append(BotSection(key: key, name: group(item)!.trimmingCharacters(in: .whitespacesAndNewlines), items: [item])) }
    }
    return (ungrouped.items.isEmpty ? [] : [ungrouped]) + groups
}

/// Why `name` cannot name a new group, or a renamed one whose key is `own`: blank,
/// or another group's in any case. Worded as the iPhone board words it.
func groupNameProblem(_ name: String, groups: [String], own: String? = nil) -> String? {
    guard let key = groupKey(name) else { return "A group needs a name." }
    return key != own && groups.contains { groupKey($0) == key } ? "A group with that name already exists." : nil
}

/// A grouped bot's name with its group's name, and a separator after it, off the front:
/// in Wain, "Wain: Senior Engineer" reads "Senior Engineer" and "Wain Manager" reads
/// "Manager". The whole name where it does not start with the group's, or nothing is left.
func shortName(_ name: String, group: String) -> String {
    let head = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let lead = group.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !lead.isEmpty, head.lowercased().hasPrefix(lead.lowercased()) else { return name }
    let rest = String(head.dropFirst(lead.count))
    guard let m = rest.wholeMatch(of: /(?:\s*[:\-·]\s*|\s+)(\S.*)/.dotMatchesNewlines()) else { return name }
    return String(m.output.1)
}

/// One group's names, short where that leaves no two alike: two that would read the same keep their whole names.
func shortNames(_ names: [String], group: String) -> [String] {
    let short = names.map { shortName($0, group: group).lowercased() }
    return names.indices.map { i in short.filter { $0 == short[i] }.count == 1 ? shortName(names[i], group: group) : names[i] }
}

/// What a collapsed group's header says it hides: each on its own, both where both apply.
struct BotRollUp: Equatable {
    var asking = false
    var unread = false

    init(_ facts: [BotFact]) {
        asking = facts.contains(where: \.waiting)
        unread = facts.contains(where: \.unread)
    }

    /// The header's spoken roll-up: "needs you, unread", as the desktop's label reads.
    var spoken: String { [asking ? "needs you" : nil, unread ? "unread" : nil].compactMap { $0 }.joined(separator: ", ") }
}

/// The collapsed groups' keys, kept on this phone alone (the desktop's `wain.collapsedBotGroups`).
enum BotFolds {
    static let key = "bots.collapsedGroups"

    static func parse(_ raw: String) -> [String] { raw.split(separator: "\n").map(String.init) }

    static func with(_ raw: String, _ key: String, collapsed: Bool) -> String {
        let rest = parse(raw).filter { $0 != key }
        return (collapsed ? rest + [key] : rest).joined(separator: "\n")
    }

    /// Opens `group` where it is collapsed: a bot opened from outside the list is seen in its group on the way back.
    static func open(_ group: String?, in defaults: UserDefaults = .standard) {
        guard let key = groupKey(group) else { return }
        let raw = defaults.string(forKey: Self.key) ?? ""
        if parse(raw).contains(key) { defaults.set(with(raw, key, collapsed: false), forKey: Self.key) }
    }
}

// MARK: Routines

/// Every bot's routines in one list: soonest next run first, one with no run
/// scheduled after those, paused ones last; ties keep the order they came in.
func routineOrder<T>(_ rows: [T], paused: (T) -> Bool, next: (T) -> Date?) -> [T] {
    rows.enumerated().sorted { a, b in
        let (pa, pb) = (paused(a.element), paused(b.element))
        if pa != pb { return !pa }
        let (na, nb) = (next(a.element) ?? .distantFuture, next(b.element) ?? .distantFuture)
        return na != nb ? na < nb : a.offset < b.offset
    }.map(\.element)
}

// MARK: New task

/// A repo on another machine that the picked one has no checkout of.
struct CloneOffer: Hashable, Identifiable {
    let slug: String
    let name: String
    /// The machine it was seen on, for the row's subtitle.
    let machine: String
    var id: String { slug }
}

/// The Project page's "On your other machines": each GitHub repo another machine has a checkout of
/// and this one does not, first machine named. `remote` is the server's host-and-path key
/// (`github.com/owner/repo`); one with none, or on another host, is never offered, since the
/// clone goes through `gh`.
func offersToClone(here: [Project], others: [(machine: String, projects: [Project])]) -> [CloneOffer] {
    var seen = Set(here.compactMap { $0.remote?.lowercased() })
    return others.flatMap { m in
        m.projects.compactMap { p -> CloneOffer? in
            guard let remote = p.remote?.lowercased(), remote.hasPrefix("github.com/"),
                  seen.insert(remote).inserted else { return nil }
            let slug = String(remote.dropFirst("github.com/".count))
            return CloneOffer(slug: slug, name: slug.split(separator: "/").last.map(String.init) ?? slug, machine: m.machine)
        }
    }
}

// MARK: Usage

extension UsageReading {
    /// A window's figure: as sent, or spent where a limited reading sent none.
    func used(_ w: Window) -> Double? { w.usedPercent ?? (limited == true ? 100 : nil) }
    var fiveHour: Window? { windows.first { $0.kind == "five_hour" } }
    /// The window the reading speaks by: five-hour, else its fullest. Never one with no figure.
    var headline: Window? {
        if let f = fiveHour, used(f) != nil { return f }
        return windows.filter { used($0) != nil }.max { used($0)! < used($1)! }
    }
    var percent: Double { headline.flatMap(used) ?? 0 }
    var spent: [Window] { windows.filter { (used($0) ?? 0) >= 100 } }
    /// Spent: the server says so, or a window is full.
    var atLimit: Bool { limited == true || !spent.isEmpty }
    /// When it is back: the latest reset of its spent windows, else its headline's.
    var back: Date? {
        spent.compactMap { $0.resetsAt.flatMap(parseDate) }.max() ?? headline?.resetsAt.flatMap(parseDate)
    }
}

/// One agent's chip on Home.
struct UsageChip: Equatable, Identifiable {
    let harness: String
    let percent: Double
    let limited: Bool
    let back: Date?
    var id: String { harness }
}

/// One chip per agent with a reading, spoken for by its worst reading across the shown
/// machines: one at its limit first, then the highest headline percent. Nothing is mixed
/// across machines. Limited chips lead, then the fullest.
func usageChips(_ readings: [UsageReading]) -> [UsageChip] {
    let worse = { (a: UsageReading, b: UsageReading) in a.atLimit != b.atLimit ? a.atLimit : a.percent > b.percent }
    let chips = Dictionary(grouping: readings, by: \.harness).compactMap { harness, list -> UsageChip? in
        guard let r = list.sorted(by: worse).first else { return nil }
        return UsageChip(harness: harness, percent: r.percent, limited: r.atLimit, back: r.back)
    }
    return chips.sorted { a, b in
        if a.limited != b.limited { return a.limited }
        return a.percent != b.percent ? a.percent > b.percent : a.harness < b.harness
    }
}

/// A window's name in the Usage sheet: "5-hour", "Weekly", else its length in days.
func windowLabel(_ w: UsageReading.Window) -> String {
    switch w.kind {
    case "five_hour": return "5-hour"
    case "weekly": return "Weekly"
    default:
        guard let m = w.minutes, m > 0 else { return "Other" }
        return m % 1440 == 0 ? "\(m / 1440)-day" : m % 60 == 0 ? "\(m / 60)-hour" : "\(m)-minute"
    }
}

/// What a machine added by its Tailscale address says when out of reach: nothing else answers there.
let tailnetOnlyLine = "Only reachable over Tailscale. Turn Tailscale on here and it connects."

/// A tailnet address, `<machine>.<tailnet>.ts.net`, answers no phone off the tailnet.
func tailnetOnly(_ url: String) -> Bool {
    URLComponents(string: url)?.host?.lowercased().hasSuffix(".ts.net") ?? false
}
