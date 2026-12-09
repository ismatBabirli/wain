import Foundation
import Observation

// Wain Cloud tasks on the phone (#256): the machine menu's Cloud row, its sizes
// and who pays, a task's start in steps, and its machine's state. The phone holds
// no Wain account, so it asks the server that does (`cloud_state`,
// `place_cloud_task`, `cloud_machines`, `wake_cloud_machine`, and Settings →
// Cloud's `cloud_github`/`cloud_github_repos`), and reaches each task's machine
// through that server's relay, where `machines_shared` marks it `cloud`. The
// reader's own Boat (#260) comes the same way, as `cloud_boat`.

struct CloudRefusal: Decodable, Hashable {
    let code: String
    let message: String
}

struct CloudSize: Decodable, Hashable, Identifiable {
    let id: String
    let name: String
}

struct CloudOrg: Decodable, Hashable, Identifiable {
    /// An org by name alone, as a badge draws it.
    struct Ref: Hashable { let id: String; let name: String }
    struct Plan: Decodable, Hashable { let name: String }
    struct Trial: Decodable, Hashable { let on: Bool? }
    let id: String
    let name: String
    let plan: Plan?
    let trial: Trial?
    let leftCents: Double?
    /// `cloud_orgs`' alone: the org's path on the site, and whether the reader manages it.
    var slug: String?
    var manage: Bool?
    /// At the 80% warning (#255): the machine menu's Cloud row says "80% used".
    var low: Bool?
    /// Sizes past the plan, with the line each shows ("Plus and up").
    let blocked: [String: String]?
    let refused: CloudRefusal?
    /// May run a bot on its own Cloud machine (#258): Plus or Pro. Absent from a site
    /// older than bots on Cloud, which offers none.
    var bots: Bool? = nil
    /// The size a new bot on Cloud here starts at.
    var botSize: String? = nil
}

/// The repo `cloud_state` was asked about: who may pay for it, and the one remembered.
struct CloudRepoState: Decodable, Hashable {
    let slug: String
    let orgIds: [String]?
    let payer: String?
    let refused: CloudRefusal?
}

struct CloudState: Decodable {
    let signedIn: Bool
    let sizes: [CloudSize]?
    let defaultSize: String?
    let lastSize: String?
    /// The size last picked on the reader's own Boat (#260).
    let lastBoatSize: String?
    let orgs: [CloudOrg]?
    let repo: CloudRepoState?
}

/// `cloud_boat` (#260): the reader's own Boat account, null until one is connected, whether
/// Sign in with Boat and tasks on a Boat are set up on the site, and the Cloud terms in force
/// with whether the reader accepted them, their page and what changed in them. A site from
/// before the terms sends none.
struct BoatState: Decodable {
    struct Terms: Decodable {
        let version: String
        let accepted: Bool
        var url: String?
        var changes: String?
    }
    let signIn: Bool?
    let available: Bool?
    let terms: Terms?
    let boat: BoatAccount?
}

struct BoatAccount: Decodable, Hashable {
    struct Account: Decodable, Hashable { let id: String; let name: String }
    /// Boat refused the key, or the sign-in ended: only connecting again helps.
    struct Broken: Decodable, Hashable { let reason: String; let message: String }
    let way: String
    let account: Account
    let broken: Broken?
    /// Boat didn't answer just now, which changes nothing on the connection.
    let unreachable: Bool?
    /// Cloud's sizes Boat offers this account, or null where it didn't say.
    let sizes: [String]?
    let tasks: [BoatTask]?
}

/// A task with its machine on the reader's Boat, as Remove lists it.
struct BoatTask: Decodable, Hashable, Identifiable {
    let id: String
    let repo: String
    let title: String?
    let state: String
}

/// One task's machine as `cloud_machines` lists it: never its address or token.
struct CloudMachine: Decodable, Hashable, Identifiable {
    struct Org: Decodable, Hashable {
        let id: String
        let name: String
    }
    let id: String
    let repo: String?
    let size: String?
    /// The provider's: `starting` while a start or wake is under way.
    let state: String?
    let phase: String
    let pausedFor: String?
    /// `boat` on the reader's own Boat account (#260), which bills it.
    let host: String?
    /// Set on a Boat machine while Wain can't use that Boat: removed, or its key or sign-in refused.
    let unreachable: CloudRefusal?
    let seconds: Double?
    let cents: Double?
    let perHourCents: Double?
    let org: Org?
    let deletesAt: String?
    let deletedAt: String?
    let deletedFor: String?
    /// Set on a bot's own machine (#258): its bot's name and the one line its chat shows.
    var bot: CloudBotInfo? = nil
}

struct CloudBotInfo: Decodable, Hashable {
    let name: String?
    let line: CloudBotLine?
}

/// `kind` is the site's: `deleted`, `deletes`, `needs_plan`, `out_of_time`, `waiting` or
/// `disk_full`. A string, so a new one still draws its text.
struct CloudBotLine: Decodable, Hashable {
    let kind: String
    let text: String
}

struct CloudMachines: Decodable { let machines: [CloudMachine] }

/// Cloud picked in New bot or the template sheet: who pays, and how big.
struct BotCloudPick: Equatable {
    var org: CloudOrg
    var size: String
}

/// What `start_cloud_bot` answers: the account server's row for the new machine.
struct StartedCloudBot: Decodable {
    let server: String
    let name: String
}

struct CloudStepEvent: Decodable {
    let sessionId: String?
    let step: String
    let state: String
    let message: String?
}

/// `agent_sign_in`: how a Cloud agent's login ended (`signed_in`, `failed`, `cancelled`,
/// `expired`). Never logged.
struct SignInEnded: Decodable {
    let harness: String
    let state: String
    let sessionId: String
}

struct PlacedCloudTask: Decodable {
    let machine: String
    let path: String
}

/// One agent's sign-in on a Cloud machine, as `cloud_agent_sign_ins` reads it (#257).
struct AgentSignIn: Decodable {
    let harness: String
    /// `key` or `machine`; nil while it isn't signed in, or its status couldn't be read.
    let way: String?
    let signingIn: Bool
    /// No key there and signed out: a task can't start until the reader signs it in.
    let needed: Bool
}

/// What Sign in answers: the private terminal the agent's login runs in, and for Claude
/// the page to open. No terminal where the agent is signed in already.
struct SignInStarted: Decodable {
    let terminal: TerminalInfo?
    let url: String?
}

/// One of the reader's own accounts for Cloud's agents (#257), as `cloud_accounts` lists
/// it: a key by its last four alone, and which way Cloud tasks sign its agent in.
struct CloudAccount: Decodable, Hashable, Identifiable {
    struct Key: Decodable, Hashable { let last4: String }
    /// `anthropic` or `openai`.
    let provider: String
    /// "Anthropic".
    let name: String
    /// The harness its key serves.
    let agent: String
    /// "Claude".
    let agentName: String
    let key: Key?
    /// `key` or `machine`.
    let way: String
    var id: String { provider }
}

struct CloudAccounts: Decodable { let accounts: [CloudAccount] }
struct CloudAccountAnswer: Decodable { let account: CloudAccount }

/// The machine menu's Cloud row: its second line, and whether it can be picked.
struct CloudRow: Equatable {
    let line: String
    let greyed: Bool
    /// The repo's owner is held by none of the reader's orgs: Connect GitHub.
    let connect: Bool
    let org: CloudOrg?
    /// At 80%: the row names the org alone, and "80% used" sits at its end.
    var low = false
}

/// The machine menu's Your Boat row (#260): its second line, whether it can be picked, and
/// whether Fix, which opens Settings → Cloud, is what helps. `org` is whose GitHub access
/// clones the repo; Boat bills nobody, so an org's plan or credit never greys it.
struct BoatRow: Equatable {
    let line: String
    let greyed: Bool
    let fix: Bool
    let org: CloudOrg?
    let sizes: [String]
}

/// The words every Cloud surface draws, kept apart from the views so both phones agree.
/// Declared here, not in Cloud.swift: Wain Island compiles this file and not that one.
enum CloudText {
    static func dollars(_ cents: Double) -> String {
        String(format: "$%.2f", max(0, cents) / 100)
    }

    /// "Plus · $31.20 left", or "Free trial · $0.90 left" while the trial is all it has.
    static func planLine(_ org: CloudOrg) -> String {
        let plan = org.trial?.on == true ? "Free trial" : org.plan?.name ?? "Free"
        return "\(plan) · \(dollars(org.leftCents ?? 0)) left"
    }

    /// "two organizations": the number in words up to ten.
    static func count(_ n: Int) -> String {
        let f = NumberFormatter()
        f.numberStyle = .spellOut
        f.locale = Locale(identifier: "en")
        return n <= 10 ? f.string(from: NSNumber(value: n)) ?? "\(n)" : "\(n)"
    }

    /// A size by its name, else spelled from its id ("8cpu-16gb" → "8 vCPU · 16 GB").
    static func sizeName(_ id: String?, _ sizes: [CloudSize] = []) -> String? {
        guard let id else { return nil }
        if let named = sizes.first(where: { $0.id == id }) { return named.name }
        let parts = id.split(separator: "-")
        guard parts.count == 2, let cpu = Int(parts[0].dropLast(3)), let gb = Int(parts[1].dropLast(2)),
              parts[0].hasSuffix("cpu"), parts[1].hasSuffix("gb") else { return id }
        return "\(cpu) vCPU · \(gb) GB"
    }

    /// Time awake: "40 s", "12 min", "2 h 10 min".
    static func duration(_ seconds: Double) -> String {
        let s = Int(max(0, seconds))
        if s < 60 { return "\(s) s" }
        let m = s / 60
        if m < 60 { return "\(m) min" }
        return m % 60 == 0 ? "\(m / 60) h" : "\(m / 60) h \(m % 60) min"
    }

    /// "31 Jan" from the site's ISO time, in the reader's own time zone.
    static func day(_ iso: String?) -> String? {
        guard let iso, let date = parseDate(iso) else { return nil }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_GB")
        f.setLocalizedDateFormatFromTemplate("d MMM")
        return f.string(from: date)
    }

    /// The org that pays for the repo: the reader's pick, the server's remembered one, else the only one.
    static func payer(_ s: CloudState, pick: String?) -> CloudOrg? {
        let orgs = s.orgs ?? []
        let held = s.repo?.orgIds ?? []
        for id in [pick, s.repo?.payer].compactMap({ $0 }) where held.contains(id) {
            if let org = orgs.first(where: { $0.id == id }) { return org }
        }
        if held.count == 1 { return orgs.first { $0.id == held[0] } }
        return nil
    }

    /// Two of the reader's orgs hold the repo and none is picked or remembered: ask once.
    static func asksPayer(_ s: CloudState, pick: String?) -> Bool {
        (s.repo?.orgIds?.count ?? 0) > 1 && payer(s, pick: pick) == nil
    }

    /// The Cloud row for the repo asked about, or for the reader's first usable org before
    /// one is picked. Nil hides the row: signed out, or in no org at all.
    static func row(_ s: CloudState?, pick: String?) -> CloudRow? {
        guard let s, s.signedIn else { return nil }
        if let refused = s.repo?.refused {
            return CloudRow(line: refused.message, greyed: true, connect: refused.code == "no_org", org: nil)
        }
        let orgs = s.orgs ?? []
        let held = s.repo?.orgIds ?? []
        let org = payer(s, pick: pick) ?? orgs.first { held.contains($0.id) && $0.refused == nil }
            ?? orgs.first { held.contains($0.id) } ?? orgs.first { $0.refused == nil } ?? orgs.first
        guard let org else { return nil }
        if let refused = org.refused { return CloudRow(line: refused.message, greyed: true, connect: false, org: org) }
        if org.low == true { return CloudRow(line: org.name, greyed: false, connect: false, org: org, low: true) }
        return CloudRow(line: "\(org.name) · \(dollars(org.leftCents ?? 0)) left", greyed: false, connect: false, org: org)
    }

    static let billedByBoat = "Billed by Boat"
    static let couldntReachBoat = "Couldn't reach Boat"
    static let removeOnly = "Remove only keeps those machines on Boat, and the tasks can't reach them until you connect again."

    /// The Cloud terms step (#260), "Cloud 7 · Your own Boat". The In short lines are draft copy,
    /// to be checked before launch.
    static let termsIntro = "They cover tasks on your own Boat too."
    static let termsInShort = [
        "Tasks on your Boat follow the same use rules as Wain Cloud.",
        "Each task gets its own machine on your Boat, on your Boat bill. It's deleted when the task is settled.",
        "Your Boat key or sign-in is kept sealed, and used only for your machines.",
    ]
    static let termsNotAccepted = "Cloud terms not accepted"

    /// Connected, but not on the terms in force: their Boat tasks keep running, and opening
    /// Settings → Cloud asks again.
    static func renewsTerms(_ b: BoatState?) -> Bool { b?.boat != nil && b?.terms?.accepted == false }

    static func termsTitle(_ b: BoatState?) -> String { renewsTerms(b) ? "The Cloud terms changed" : "Accept the Cloud terms" }

    /// Settings → Cloud's Boat row: who it is connected as, why it broke, or not connected, and
    /// that the terms weren't accepted where the reader said Not now to them.
    static func boatDetail(_ a: BoatAccount?, declined: Bool = false) -> String {
        guard let a else { return declined ? "Not connected · \(termsNotAccepted)" : "Not connected" }
        if let broken = a.broken { return broken.message }
        let who = "Connected as \(a.account.name)"
        if a.unreachable == true { return "\(who) · \(couldntReachBoat)" }
        return declined ? "\(who) · \(termsNotAccepted)" : who
    }

    /// "2 tasks have machines on your Boat.": the Remove confirm's line.
    static func boatTasks(_ n: Int) -> String {
        n == 1 ? "1 task has its machine on your Boat." : "\(n) tasks have machines on your Boat."
    }

    /// The Your Boat row, the desktop's `boatRow`: hidden with no connection, Boat not set up on
    /// the site, or a repo none of the reader's orgs holds (the Cloud row says why); greyed with
    /// Fix where only connecting again helps; greyed alone while Boat doesn't answer.
    static func boatRow(_ b: BoatState?, _ s: CloudState?) -> BoatRow? {
        guard let account = b?.boat, b?.available == true, let s, s.signedIn, s.repo?.refused == nil else { return nil }
        let orgs = s.orgs ?? []
        let holders = s.repo.map { r in orgs.filter { (r.orgIds ?? []).contains($0.id) } } ?? orgs
        guard let first = holders.first else { return nil }
        let org = holders.first { $0.id == s.repo?.payer } ?? first
        if let broken = account.broken { return BoatRow(line: broken.message, greyed: true, fix: true, org: org, sizes: []) }
        guard account.unreachable != true, let sizes = account.sizes else {
            return BoatRow(line: couldntReachBoat, greyed: true, fix: false, org: org, sizes: [])
        }
        if sizes.isEmpty { return BoatRow(line: "Boat offers none of Cloud's sizes", greyed: true, fix: false, org: org, sizes: []) }
        return BoatRow(line: billedByBoat, greyed: false, fix: false, org: org, sizes: sizes)
    }

    /// The size a Boat pick starts on: the last picked on the Boat where Boat still offers it,
    /// else Cloud's default where offered, else the first.
    static func boatSize(_ s: CloudState?, _ sizes: [String]) -> String? {
        [s?.lastBoatSize, s?.defaultSize].compactMap { $0 }.first { sizes.contains($0) } ?? sizes.first
    }

    /// The header's state word. `local` is the phone's own: a wake or a start under way.
    static func state(_ m: CloudMachine?, local: String? = nil) -> String {
        if let local { return local }
        guard let m else { return "Starting" }
        if m.unreachable != nil, m.phase != "deleted" { return "Can't reach" }
        switch m.phase {
        case "awake": return m.state == "starting" ? "Starting" : "Awake"
        case "paused": return m.pausedFor == "no_credit" ? "Paused: out of Cloud time" : "Paused"
        case "saved": return "Saved"
        case "deleted": return "Deleted"
        default: return m.phase.capitalized
        }
    }

    /// Time awake and cost so far, counted on from the read while it runs: "Awake 2 h 10 min · $0.43".
    /// On the reader's Boat, which bills it, no cost, and only while awake.
    static func spend(_ m: CloudMachine, since read: Date, now: Date = .now) -> String {
        if let unreachable = m.unreachable { return unreachable.message }
        let running = m.phase == "awake" && m.state != "starting"
        let extra = running ? max(0, now.timeIntervalSince(read)) : 0
        let awake = "Awake \(duration((m.seconds ?? 0) + extra))"
        if m.host == "boat" { return m.phase == "awake" ? awake : "Wakes on your next message" }
        let cents = (m.cents ?? 0) + (m.perHourCents ?? 0) * extra / 3600
        return "\(awake) · \(dollars(cents))"
    }

    /// A saved task's line once its org is inside the 7-day warning, or a deleted one's.
    static func notice(_ m: CloudMachine?) -> (line: String, deleted: Bool)? {
        // A bot's machine says its own lines in its chat.
        guard let m, m.bot == nil, let org = m.org?.name else { return nil }
        if m.phase == "deleted", m.deletedFor == "lapsed", let day = day(m.deletedAt) {
            return ("Deleted on \(day): \(org) had no Cloud plan or credit for 30 days.", true)
        }
        if m.phase != "deleted", let day = day(m.deletesAt) {
            return ("\(org) has no Cloud plan or credit. This task will be deleted on \(day).", false)
        }
        return nil
    }

    /// The name a sign-in card gives an agent that signs in on a Cloud machine (#257).
    static func signInName(_ harness: String) -> String? {
        ["claude_code": "Claude", "codex": "Codex"][harness]
    }

    /// The command its login runs, which the sign-in terminal is titled with.
    static func program(_ harness: String) -> String { harness == "codex" ? "codex" : "claude" }

    static func signInBody(_ harness: String) -> String {
        "\(Picks.agentLabels[harness] ?? harness) on this Cloud machine needs you to sign in. Your sign-in stays on this machine. Wain never sees or keeps it."
    }

    static let deviceCode = "First turn on device code sign-in in ChatGPT's settings."

    /// "API key ····4f2a · in your Vault", or the way it signs in without one.
    static func accountLine(_ a: CloudAccount) -> String {
        a.key.map { "API key ····\($0.last4) · in your Vault" } ?? "Signs in on each machine"
    }

    /// A Cloud key's line in Settings → Vault: "····4f2a · Claude Code on your Cloud tasks".
    static func keyDetail(_ a: CloudAccount) -> String {
        "····\(a.key?.last4 ?? "") · \(Picks.agentLabels[a.agent] ?? a.agentName) on your Cloud tasks"
    }

    /// "These are yours, not Plorigo's." ahead of the desktop's line, as the phones draw it;
    /// Boat's part only under its row.
    static func accountsNote(org: String?, boat: Bool = false) -> String {
        let bills = boat ? "Anthropic and OpenAI bill you for them, and Boat bills you for tasks on your Boat."
            : "Anthropic and OpenAI bill you for them."
        let line = "API keys let your bots' Cloud tasks run without you. \(bills)"
        return org.map { "These are yours, not \($0)'s. \(line)" } ?? line
    }

    /// Where each provider hands out keys, for the paste sheet's link.
    static func keyPage(_ provider: String) -> URL? {
        URL(string: provider == "openai" ? "https://platform.openai.com/api-keys" : "https://console.anthropic.com/settings/keys")
    }

    /// The repo's slug from a project's `origin`, where it is on GitHub.
    static func slug(remote: String?) -> String? {
        guard let rest = remote?.lowercased().hasPrefix("github.com/") == true ? remote?.dropFirst(11) : nil else { return nil }
        let parts = rest.split(separator: "/")
        return parts.count == 2 ? String(rest) : nil
    }
}

/// One org's repos for the Project page, read through Settings → Cloud's GitHub card.
struct CloudOrgRepos: Hashable, Identifiable {
    let org: CloudOrg
    let repos: [String]
    var id: String { org.id }
}

private struct GithubCard: Decodable {
    struct Owner: Decodable {
        let id: Int
        let state: String
    }
    let owners: [Owner]
}

private struct OwnerRepos: Decodable {
    struct Repo: Decodable { let fullName: String }
    let repos: [Repo]
}

// MARK: Bots on Cloud (#258)

/// One bot on Settings → Cloud's Bots section, as `cloud_org_bots` answers. `id` is its machine's.
struct OrgBot: Decodable, Hashable, Identifiable {
    let id: String
    let name: String?
    let avatar: BotAvatar?
    let size: String
    let phase: String
    let pausedFor: String?
    let line: CloudBotLine?
    let seconds: Double
    let cents: Double
    /// Its chat is the reader's to open.
    let mine: Bool
}

struct OrgBots: Decodable, Hashable {
    let defaultSize: String
    /// Owners and admins change the default size.
    let manage: Bool
    /// Where the hours and costs start counting.
    let since: String?
    let bots: [OrgBot]
}

enum CloudBotText {
    /// Why an org can't pay for a bot on Cloud, in the picker's words, or nil where it can.
    static func refusal(_ org: CloudOrg) -> String? {
        if org.bots != true { return "Bots on Cloud need Plus or Pro" }
        return org.refused?.message
    }

    /// Whether Cloud is offered for a bot at all: signed in, on a site with bots on Cloud.
    /// An account Cloud isn't open to never gets this far: its `cloud_state` is not signed in.
    static func shown(_ s: CloudState?) -> Bool {
        guard let s, s.signedIn, !(s.sizes ?? []).isEmpty else { return false }
        return (s.orgs ?? []).contains { $0.bots != nil }
    }

    /// The org a new bot on Cloud bills by default: the first that can pay.
    static func payer(_ s: CloudState) -> CloudOrg? { (s.orgs ?? []).first { refusal($0) == nil } }

    /// The org's size for bots where its plan takes it, else the default.
    static func startSize(_ s: CloudState, _ org: CloudOrg) -> String {
        let size = org.botSize ?? s.defaultSize ?? s.sizes?.first?.id ?? "4cpu-8gb"
        return org.blocked?[size] != nil ? (s.defaultSize ?? size) : size
    }

    /// The pick New bot opens on, or nil where no org can pay.
    static func pick(_ s: CloudState) -> BotCloudPick? {
        payer(s).map { BotCloudPick(org: $0, size: startSize(s, $0)) }
    }

    /// "On Cloud · Plorigo · 4 vCPU · 8 GB", the template sheet's machine row.
    static func on(_ pick: BotCloudPick, _ sizes: [CloudSize]) -> String {
        ["On Cloud", pick.org.name, CloudText.sizeName(pick.size, sizes)].compactMap { $0 }.joined(separator: " · ")
    }

    /// Which of Wain Cloud's lines a chat notice is, by the site's own words. Nil for any other.
    static func lineKind(_ text: String) -> String? {
        if text.hasPrefix("Skipped: ") { return "skipped" }
        if text == "Waiting for a free Cloud machine" { return "waiting" }
        if text.contains("Cloud machine will be deleted on ") { return "deletes" }
        if text.contains("Cloud machine was deleted on ") { return "deleted" }
        if text.hasSuffix("Bots on Cloud need Plus or Pro.") || text.hasSuffix(" is out of Cloud time.")
            || text.hasPrefix("This bot's disk is full") { return "info" }
        return nil
    }

    /// A listing's line by the same kinds `lineKind` reads off a notice.
    static func kind(_ line: CloudBotLine) -> String {
        ["deleted", "deletes", "waiting"].contains(line.kind) ? line.kind : "info"
    }

    /// A Bots row's state: "Awake", or nil once its machine is deleted.
    static func phase(_ bot: OrgBot) -> String? {
        if bot.phase == "deleted" || bot.line?.kind == "deleted" { return nil }
        return bot.phase.prefix(1).uppercased() + bot.phase.dropFirst()
    }

    /// "31 h · $3.10": whole hours awake this period, and their cost.
    static func spend(_ bot: OrgBot) -> String {
        "\(Int(max(0, bot.seconds) / 3600)) h · \(CloudText.dollars(bot.cents))"
    }

    /// The month the Bots section counts from. UTC, since a period without a plan starts at
    /// midnight UTC on the 1st, which a western time zone reads as the month before.
    static func month(_ since: String?) -> String? {
        guard let since, let date = parseDate(since) else { return nil }
        let f = DateFormatter()
        f.timeZone = TimeZone(identifier: "UTC")
        f.setLocalizedDateFormatFromTemplate("MMMM")
        return f.string(from: date)
    }

    /// A bot's chat header under its name: its payer, or that its machine is gone.
    static func header(_ m: CloudMachine?) -> String {
        if m?.phase == "deleted" || m?.bot?.line?.kind == "deleted" { return "No Cloud machine" }
        return ["Cloud", m?.org?.name].compactMap { $0 }.joined(separator: " · ")
    }
}

/// A Cloud task on its way: placed by the account's server, then its first message
/// sent to the new machine through the relay. Steps are the board's three lines.
@MainActor @Observable
final class CloudStart: Identifiable {
    enum Step: String, CaseIterable { case machine, clone, agent }
    enum StepState: Equatable { case waiting, running, done, failed }

    let id: String
    let server: UUID
    let repo: String
    let org: String?
    let size: String
    /// `boat` for a task on the reader's own Boat (#260), nil on Wain Cloud.
    let host: String?
    let prompt: String
    let title: String
    let harness: String
    let picks: [String: JSON]
    private(set) var steps: [Step: StepState] = [:]
    private(set) var took: [Step: TimeInterval] = [:]
    private var began: [Step: Date] = [:]
    var failure: String?
    var placed: PlacedCloudTask?
    var landed: SessionKey?
    /// The agent waits on the reader's own sign-in on the machine (#257): the card asks, its
    /// login runs in the task's terminal, or the reader declined and the message still waits.
    var signIn: SignInState?
    var signInError: String?
    /// The private terminal the login runs in, open full screen while it waits.
    var signInTerminal: String?

    enum SignInState { case needed, signingIn, declined }

    init(id: String, server: UUID, repo: String, org: String?, size: String, host: String? = nil, prompt: String, harness: String,
         picks: [String: JSON]) {
        self.id = id
        self.server = server
        self.repo = repo
        self.org = org
        self.size = size
        self.host = host
        self.prompt = prompt
        self.harness = harness
        self.picks = picks
        title = String(prompt.split(separator: "\n").first ?? "").trimmingCharacters(in: .whitespaces)
    }

    func state(_ step: Step) -> StepState { steps[step] ?? .waiting }

    func label(_ step: Step) -> String {
        switch step {
        case .machine: "Making the machine"
        case .clone: "Cloning \(repo)"
        case .agent: "Starting \(Picks.agentLabels[harness] ?? harness)"
        }
    }

    func move(_ step: Step, _ to: StepState) {
        if to == .running, steps[step] != .running { began[step] = .now }
        if to == .done, let at = began[step] { took[step] = Date.now.timeIntervalSince(at) }
        steps[step] = to
    }

    /// A step event from the placing server. Steps it skips are done once a later one runs.
    func heard(_ e: CloudStepEvent) {
        guard let step = Step(rawValue: e.step) else { return }
        for earlier in Step.allCases.prefix(while: { $0 != step }) where state(earlier) != .done { move(earlier, .done) }
        switch e.state {
        case "running": move(step, .running)
        case "done": move(step, .done)
        case "failed":
            move(step, .failed)
            if let m = e.message { failure = m }
        default: break
        }
    }

    /// The step that failed or is running, for a failure the server never named.
    var current: Step { Step.allCases.first { state($0) != .done } ?? .agent }
}

/// What the phone holds of Wain Cloud: which server speaks for the account, its last
/// `cloud_state`, each org's repos, every task's machine, and starts under way.
@MainActor @Observable
final class CloudModel {
    /// The server holding a Wain sign-in, found by asking.
    private(set) var server: UUID?
    private(set) var state: CloudState?
    private(set) var repos: [CloudOrgRepos] = []
    private(set) var reposLoading = false
    private(set) var machines: [String: CloudMachine] = [:]
    private(set) var machinesRead = Date.distantPast
    /// "Waking" or "Restoring" while a wake is out, by machine id.
    private(set) var waking: [String: String] = [:]
    var pauses: [UUID: String] = [:]
    var replies: [SessionKey: CloudReply] = [:]
    private var failedReplies: [SessionKey: [CloudReply]] = [:]
    private(set) var confirmedReplies: [SessionKey: CloudReply] = [:]

    /// A pending send stays scoped to its task across a relaunch.
    func restoreReply(_ key: SessionKey) -> CloudReply? {
        if failedReplies[key] == nil {
            failedReplies[key] = replyList(key, suffix: ".failed")
        }
        if replies[key] == nil, var reply = savedReply(key) {
            if !queuedReplies(key).contains(where: { $0.id == reply.id }) {
                if reply.phase == .waking || reply.phase == .wakeFailed {
                    reply.phase = .wakeFailed
                } else {
                    reply.phase = reply.attempted == false ? .sendFailed : .unconfirmed
                }
                recordFailure(key, reply)
            }
            saveReply(key, nil)
        }
        return recoveryReply(key)
    }

    func recoveryReply(_ key: SessionKey) -> CloudReply? {
        let items = recoveryReplies(key)
        guard items.count == 1, let reply = items.first, reply.detached != true, reply.phase != .unconfirmed else { return nil }
        return reply
    }

    func recoveryReplies(_ key: SessionKey) -> [CloudReply] {
        let queued = Dictionary(queuedReplies(key).map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        return (failedReplies[key] ?? []).compactMap { reply -> CloudReply? in
            guard let held = queued[reply.id] else { return reply }
            guard held.detached == true else { return nil }
            var unresolved = reply
            unresolved.phase = .unconfirmed
            unresolved.detached = true
            return unresolved
        }.sorted {
            let left = $0.createdAt ?? .distantPast
            let right = $1.createdAt ?? .distantPast
            return left == right && $0.createdAt != nil && $1.createdAt != nil ? $0.id < $1.id : left < right
        }
    }

    private func savedReply(_ key: SessionKey) -> CloudReply? {
        guard let data = UserDefaults.standard.data(forKey: replyKey(key)) else { return nil }
        return try? JSONDecoder().decode(CloudReply.self, from: data)
    }

    private func clearInterruptedReply(_ key: SessionKey, id: String) {
        if let active = replies[key] {
            guard active.id == id, active.phase.isFailure else { return }
        } else if savedReply(key)?.id != id {
            return
        }
        saveReply(key, nil)
    }

    func saveReply(_ key: SessionKey, _ reply: CloudReply?) {
        if let reply, reply.phase != .sent, let data = try? JSONEncoder().encode(reply) {
            UserDefaults.standard.set(data, forKey: replyKey(key))
        } else {
            UserDefaults.standard.removeObject(forKey: replyKey(key))
        }
        replies[key] = reply
    }

    private func replyKey(_ key: SessionKey) -> String { "cloud.reply.\(key.server.uuidString).\(key.id)" }

    private func replyList(_ key: SessionKey, suffix: String) -> [CloudReply] {
        guard let data = UserDefaults.standard.data(forKey: replyKey(key) + suffix) else { return [] }
        return (try? JSONDecoder().decode([CloudReply].self, from: data)) ?? []
    }

    private func saveReplyList(_ key: SessionKey, _ replies: [CloudReply], suffix: String) {
        UserDefaults.standard.set(replies.isEmpty ? nil : try? JSONEncoder().encode(replies), forKey: replyKey(key) + suffix)
    }

    func queuedReplies(_ key: SessionKey) -> [CloudReply] { replyList(key, suffix: ".queued") }

    func updateQueuedReply(_ key: SessionKey, id: String, reply: CloudReply? = nil) {
        var replies = queuedReplies(key).filter { $0.id != id }
        if let reply { replies.append(reply) }
        saveReplyList(key, replies, suffix: ".queued")
    }

    func recordFailure(_ key: SessionKey, _ reply: CloudReply) {
        var failures = failedReplies[key] ?? replyList(key, suffix: ".failed")
        if failures.isEmpty { confirmedReplies[key] = nil }
        if let position = failures.firstIndex(where: { $0.id == reply.id }) { failures[position] = reply }
        else { failures.append(reply) }
        for index in failures.indices where failures.count > 1 || failures[index].phase == .unconfirmed {
            failures[index].detached = true
        }
        saveReplyList(key, failures, suffix: ".failed")
        failedReplies[key] = failures
    }

    func resolveFailure(_ key: SessionKey, id: String) {
        let failures = (failedReplies[key] ?? replyList(key, suffix: ".failed")).filter { $0.id != id }
        saveReplyList(key, failures, suffix: ".failed")
        failedReplies[key] = failures
    }

    func confirmFailure(_ key: SessionKey, id: String, fallback: CloudReply? = nil) {
        if let saved = (failedReplies[key] ?? replyList(key, suffix: ".failed")).first(where: { $0.id == id }) ?? fallback {
            confirmedReplies[key] = saved
        }
        resolveFailure(key, id: id)
        clearInterruptedReply(key, id: id)
    }

    /// Retires the queued record last so a restart can finish clearing a duplicate recovery.
    func reconcileQueuedReply(_ key: SessionKey, _ reply: CloudReply, delivered: Bool, retryable: Bool = false) {
        if delivered {
            confirmFailure(key, id: reply.id, fallback: reply.detached == true ? reply : nil)
        } else {
            var failed = reply
            failed.phase = retryable ? .sendFailed : .unconfirmed
            failed.attempted = true
            recordFailure(key, failed)
        }
        clearInterruptedReply(key, id: reply.id)
        if delivered, replies[key] == nil, reply.didWake {
            var sent = reply
            sent.phase = .sent
            saveReply(key, sent)
        }
        updateQueuedReply(key, id: reply.id)
    }
    private(set) var starts: [String: CloudStart] = [:]
    /// Settings → Cloud → Your accounts (#257), read through the account's server: Settings,
    /// and a task's card for Use an API key, read the one list.
    private(set) var accounts: [CloudAccount]?
    /// The reader's own Boat (#260), as the account's server last told it.
    private(set) var boat: BoatState?
    private var boatRead = Date.distantPast

    /// Asks each direct server for `cloud_state` until one is signed in. A server from before
    /// Cloud answers `unknown command`, and one whose account Cloud isn't open to answers the
    /// site's 404: neither offers Cloud anywhere.
    func refresh(_ store: Store, repo: String?) async {
        let args: [String: JSON] = repo.map { ["repo": .string($0)] } ?? [:]
        let order = ([server].compactMap { $0 } + store.direct.map(\.id)).reduce(into: [UUID]()) { if !$0.contains($1) { $0.append($1) } }
        for id in order {
            let read: CloudState? = try? await store.call(id, "cloud_state", args, timeout: .seconds(30))
            guard !Task.isCancelled else { return }
            if let read, read.signedIn {
                server = id
                state = read
                await loadBoat(store)
                return
            }
        }
        guard !Task.isCancelled else { return }
        server = nil
        state = nil
        boat = nil
    }

    /// The reader's own Boat (#260), from `on` or the account's server, at most every 30 seconds
    /// unless `fresh`, since a revoked key moves nothing here. A refusal (an older server, Cloud
    /// not open to the account) reads as no Boat, so nothing Boat is drawn.
    func loadBoat(_ store: Store, on: UUID? = nil, fresh: Bool = false) async {
        guard let id = on ?? server else { return }
        guard fresh || Date.now.timeIntervalSince(boatRead) > 30 else { return }
        boatRead = .now
        boat = try? await store.call(id, "cloud_boat", timeout: .seconds(30))
    }

    /// An answer the server gave elsewhere: a key saved, a test, a remove.
    func setBoat(_ next: BoatState?) {
        boat = next
        boatRead = .now
    }

    /// Every org's repos, through each connected owner on its GitHub card. A failed org lists none.
    func loadRepos(_ store: Store) async {
        guard let server, let orgs = state?.orgs, !reposLoading else { return }
        reposLoading = true
        defer { reposLoading = false }
        var out: [CloudOrgRepos] = []
        for org in orgs {
            guard let card: GithubCard = try? await store.call(server, "cloud_github", ["org": .string(org.id)], timeout: .seconds(30))
            else { continue }
            var slugs: [String] = []
            for owner in card.owners where owner.state == "connected" {
                let got: OwnerRepos? = try? await store.call(server, "cloud_github_repos",
                                                             ["org": .string(org.id), "owner": .number(Double(owner.id))], timeout: .seconds(30))
                slugs += got?.repos.map(\.fullName) ?? []
            }
            if !slugs.isEmpty { out.append(CloudOrgRepos(org: org, repos: slugs.sorted { $0.lowercased() < $1.lowercased() })) }
        }
        repos = out
    }

    /// Every task's machine, from the account's server, or `from`, the server relaying one.
    func loadMachines(_ store: Store, from: UUID? = nil) async {
        guard let server = from ?? server else { return }
        guard let read: CloudMachines = try? await store.call(server, "cloud_machines", timeout: .seconds(30)) else { return }
        machines = Dictionary(read.machines.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
        machinesRead = .now
    }

    /// Wakes a paused or saved machine for a send: "Restoring" after a day's save.
    func wake(_ store: Store, _ machine: String, via parent: UUID) async throws {
        waking[machine] = machines[machine]?.phase == "saved" ? "Restoring" : "Waking"
        defer { waking[machine] = nil }
        let _: JSON = try await store.call(parent, "wake_cloud_machine", ["id": .string(machine)], timeout: .seconds(300))
        await loadMachines(store, from: parent)
    }

    func begin(_ start: CloudStart) { starts[start.id] = start }

    // MARK: Your accounts

    func loadAccounts(_ store: Store, via server: UUID) async throws {
        accounts = try await store.call(server, "cloud_accounts", as: CloudAccounts.self).accounts
    }

    /// Adds or replaces a key: sealed by the site, which makes it the way Cloud tasks sign
    /// in. Nothing of it is kept on the phone.
    func saveKey(_ store: Store, via server: UUID, provider: String, key: String) async throws {
        put(try await store.call(server, "cloud_account_save", ["provider": .string(provider), "key": .string(key)], as: CloudAccountAnswer.self))
    }

    func setWay(_ store: Store, via server: UUID, provider: String, way: String) async throws {
        put(try await store.call(server, "cloud_account_way", ["provider": .string(provider), "way": .string(way)], as: CloudAccountAnswer.self))
    }

    func removeKey(_ store: Store, via server: UUID, provider: String) async throws {
        put(try await store.call(server, "cloud_account_remove", ["provider": .string(provider)], as: CloudAccountAnswer.self))
    }

    private func put(_ answer: CloudAccountAnswer) {
        let a = answer.account
        accounts = (accounts ?? [a]).map { $0.provider == a.provider ? a : $0 }
    }

    func heard(_ e: CloudStepEvent) {
        guard let id = e.sessionId else { return }
        starts[id]?.heard(e)
    }
}

struct CloudReply: Codable {
    enum Phase: String, Codable {
        case sending, waking, dispatching, wakeFailed, sendFailed, unconfirmed, sent
        var isFailure: Bool { self == .wakeFailed || self == .sendFailed || self == .unconfirmed }
    }
    let id: String
    let text: String
    var phase: Phase
    var didWake = false
    var createdAt: Date?
    var attempted: Bool?
    var detached: Bool?
    var attachments: [String]?

    var timeLabel: String { createdAt.map { "Message from \($0.formatted(date: .omitted, time: .shortened))" } ?? "Saved message" }
}

enum CloudRecoveryStatus: String, Decodable { case queued, sent, retryable, unconfirmed }
