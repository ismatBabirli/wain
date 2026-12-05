import Foundation
import Observation

// Wain Cloud tasks on the phone (#256): the machine menu's Cloud row, its sizes
// and who pays, a task's start in steps, and its machine's state. The phone holds
// no Wain account, so it asks the server that does (`cloud_state`,
// `place_cloud_task`, `cloud_machines`, `wake_cloud_machine`, and Settings →
// Cloud's `cloud_github`/`cloud_github_repos`), and reaches each task's machine
// through that server's relay, where `machines_shared` marks it `cloud`.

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
    /// Sizes past the plan, with the line each shows ("Plus and up").
    let blocked: [String: String]?
    let refused: CloudRefusal?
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
    let orgs: [CloudOrg]?
    let repo: CloudRepoState?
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
    let seconds: Double?
    let cents: Double?
    let perHourCents: Double?
    let org: Org?
    let deletesAt: String?
    let deletedAt: String?
    let deletedFor: String?
}

struct CloudMachines: Decodable { let machines: [CloudMachine] }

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
        return CloudRow(line: "\(org.name) · \(dollars(org.leftCents ?? 0)) left", greyed: false, connect: false, org: org)
    }

    /// The header's state word. `local` is the phone's own: a wake or a start under way.
    static func state(_ m: CloudMachine?, local: String? = nil) -> String {
        if let local { return local }
        guard let m else { return "Starting" }
        switch m.phase {
        case "awake": return m.state == "starting" ? "Starting" : "Awake"
        case "paused": return m.pausedFor == "no_credit" ? "Paused: out of Cloud time" : "Paused"
        case "saved": return "Saved"
        case "deleted": return "Deleted"
        default: return m.phase.capitalized
        }
    }

    /// Time awake and cost so far, counted on from the read while it runs: "Awake 2 h 10 min · $0.43".
    static func spend(_ m: CloudMachine, since read: Date, now: Date = .now) -> String {
        let running = m.phase == "awake" && m.state != "starting"
        let extra = running ? max(0, now.timeIntervalSince(read)) : 0
        let cents = (m.cents ?? 0) + (m.perHourCents ?? 0) * extra / 3600
        return "Awake \(duration((m.seconds ?? 0) + extra)) · \(dollars(cents))"
    }

    /// A saved task's line once its org is inside the 7-day warning, or a deleted one's.
    static func notice(_ m: CloudMachine?) -> (line: String, deleted: Bool)? {
        guard let m, let org = m.org?.name else { return nil }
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

    /// "These are yours, not Plorigo's." ahead of the desktop's line, as the phones draw it.
    static func accountsNote(org: String?) -> String {
        let line = "API keys let your bots' Cloud tasks run without you. Anthropic and OpenAI bill you for them."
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

    init(id: String, server: UUID, repo: String, org: String?, size: String, prompt: String, harness: String, picks: [String: JSON]) {
        self.id = id
        self.server = server
        self.repo = repo
        self.org = org
        self.size = size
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
    private(set) var starts: [String: CloudStart] = [:]
    /// Settings → Cloud → Your accounts (#257), read through the account's server: Settings,
    /// and a task's card for Use an API key, read the one list.
    private(set) var accounts: [CloudAccount]?

    /// Asks each direct server for `cloud_state` until one is signed in. A server from before
    /// Cloud answers `unknown command`, and one whose account Cloud isn't open to answers the
    /// site's 404: neither offers Cloud anywhere.
    func refresh(_ store: Store, repo: String?) async {
        let args: [String: JSON] = repo.map { ["repo": .string($0)] } ?? [:]
        let order = ([server].compactMap { $0 } + store.direct.map(\.id)).reduce(into: [UUID]()) { if !$0.contains($1) { $0.append($1) } }
        for id in order {
            if let read: CloudState = try? await store.call(id, "cloud_state", args, timeout: .seconds(30)), read.signedIn {
                server = id
                state = read
                return
            }
        }
        server = nil
        state = nil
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
