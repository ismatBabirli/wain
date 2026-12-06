import SwiftUI
import ThinkingOrbs
import UIKit

// MARK: New task

extension SessionKey {
    /// The new task's draft: one for the app, so a closed dock keeps what was
    /// said and dictation has a draft to land in.
    static let newSession = SessionKey(server: UUID(uuid: (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)), id: "new")
}

/// The voice dock's picks and the send that starts a task on them: the desktop
/// composer's rules (`Picks`), cut to what the dock offers — agent and model,
/// effort, project, machine, worktree and stance. The last picks are the
/// defaults next time.
@MainActor @Observable
final class NewTask {
    private let store: Store
    /// A project by name, so one repo checked out on two machines is one pick.
    var projectName: String? = UserDefaults.standard.string(forKey: "new.project") {
        didSet { UserDefaults.standard.set(projectName, forKey: "new.project") }
    }
    /// One of two same-named projects on a machine, by path; `nil` where the name is enough.
    var projectPath: String?
    /// The machine picked; `nil` or one not connected takes the first holding the last project.
    var pickedServer: UUID? = UserDefaults.standard.string(forKey: "new.server").flatMap(UUID.init(uuidString:)) {
        didSet { UserDefaults.standard.set(pickedServer?.uuidString, forKey: "new.server") }
    }
    var harness = UserDefaults.standard.string(forKey: "new.harness") ?? "claude_code" {
        didSet { UserDefaults.standard.set(harness, forKey: "new.harness") }
    }
    var stance = UserDefaults.standard.string(forKey: "new.stance") ?? "auto" {
        didSet { UserDefaults.standard.set(stance, forKey: "new.stance") }
    }
    var fast = UserDefaults.standard.bool(forKey: "new.fast") {
        didSet { UserDefaults.standard.set(fast, forKey: "new.fast") }
    }
    var worktree = UserDefaults.standard.bool(forKey: "new.worktree") {
        didSet { UserDefaults.standard.set(worktree, forKey: "new.worktree") }
    }
    /// The branch a worktree starts on, held with the checkout it was picked in so it
    /// never follows the reader to another project; `nil` is the default branch.
    private var basePick: (place: String, branch: String)?
    var worktreeBase: String? {
        get { basePick?.place == place ? basePick?.branch : nil }
        set { basePick = newValue.map { (place, $0) } }
    }
    private var modelPicks = Prefs.map("models")
    private var effortPicks = Prefs.map("efforts")
    private(set) var modelId = ""
    private var agents: [UUID: [AgentAvailability]] = [:]
    private var models: [String: [Model]] = [:]
    /// Lists that failed to read: not cached, so asking again retries, and no
    /// longer holding Start, since an empty list lets the pick stand.
    private var modelsFailed: Set<String> = []
    /// Machines whose agents could not be read; not cached, so the next load asks again.
    private var agentsFailed: Set<UUID> = []
    private(set) var sending = false
    /// Why the last start or save failed, said under the orb.
    var failure: String?
    /// The draft this text came from, removed once it starts or is saved again.
    var draftId: (server: UUID, id: String)?
    /// A repo from another machine, cloned onto the picked one when the task starts; held with that machine.
    private var clonePick: (server: UUID, offer: CloneOffer)?
    /// Wain Cloud picked as the machine (#256): the task gets a machine of its own.
    var cloud = UserDefaults.standard.bool(forKey: "new.cloud") {
        didSet { UserDefaults.standard.set(cloud, forKey: "new.cloud") }
    }
    /// The repo a Cloud task clones, `owner/name`.
    var cloudRepo: String? = UserDefaults.standard.string(forKey: "new.cloudRepo") {
        didSet { UserDefaults.standard.set(cloudRepo, forKey: "new.cloudRepo") }
    }
    /// Your Boat picked rather than Wain Cloud (#260); read only while `cloud` is.
    var boat = UserDefaults.standard.bool(forKey: "new.boat") {
        didSet { UserDefaults.standard.set(boat, forKey: "new.boat") }
    }
    /// The size picked here; nil runs the one picked last anywhere, else the default.
    var cloudSize: String?
    /// Who pays, where two orgs hold the repo. The server remembers it once a start uses it.
    var cloudOrg: String?

    init(store: Store) { self.store = store }

    var text: String {
        get { store.drafts[.newSession] ?? "" }
        set { store.drafts[.newSession] = newValue.isEmpty ? nil : newValue }
    }
    var hasText: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    /// Machines to start on; a Cloud task's own machine is never one.
    var connected: [Server] { store.live.filter { store.serverState[$0.id] == .connected && store.cloudMachine(of: $0.id) == nil } }
    /// Paired machines that are down: the menu greys them rather than dropping them (#340).
    var offline: [Server] { store.machines.filter { store.serverState[$0.id] != .connected && store.cloudMachine(of: $0.id) == nil } }

    /// Cloud is the pick, the account's server is up to place it, and its row shows: an
    /// account Cloud isn't open to, or in no org, keeps no Cloud pick from before.
    var onCloud: Bool {
        guard cloud, bot == nil, let id = store.cloud.server else { return false }
        // Your Boat stands while its connection does, whatever the repo: going by the repo's
        // answer would move `cloudAsk`, which asks again, which could bring it back.
        let boatHeld = store.cloud.boat?.boat != nil && store.cloud.boat?.available == true
        return store.serverState[id] == .connected && cloudRow != nil && (!boat || boatHeld)
    }
    /// The task goes to a machine on the reader's own Boat (#260), which Boat bills.
    var onBoat: Bool { onCloud && boat }
    var boatRow: BoatRow? { CloudText.boatRow(store.cloud.boat, store.cloud.state) }
    /// The repo the machine menu's Cloud row speaks for: Cloud's pick, else the local project's GitHub repo.
    var cloudAsk: String? { onCloud ? cloudRepo : held.first { $0.path == cwd }.flatMap { CloudText.slug(remote: $0.remote) } }
    var cloudRow: CloudRow? { CloudText.row(store.cloud.state, pick: cloudOrg) }
    var size: String? {
        let s = store.cloud.state
        if onBoat {
            let sizes = boatRow?.sizes ?? []
            return cloudSize.flatMap { sizes.contains($0) ? $0 : nil } ?? CloudText.boatSize(s, sizes)
        }
        return cloudSize ?? s?.lastSize ?? s?.defaultSize
    }
    /// Who pays on Cloud; on a Boat, which bills nobody, the org whose GitHub access clones the repo.
    var payer: CloudOrg? { onBoat ? boatRow?.org : store.cloud.state.flatMap { CloudText.payer($0, pick: cloudOrg) } }
    /// Two orgs hold the repo and neither is picked or remembered.
    var asksPayer: Bool { !onBoat && store.cloud.state.map { CloudText.asksPayer($0, pick: cloudOrg) } ?? false }

    /// Picks Cloud, carrying the local project's repo over where it has one on GitHub.
    func pickCloud() { pickCloud(boat: false) }

    /// Picks Your Boat (#260) the same way.
    func pickBoat() { pickCloud(boat: true) }

    private func pickCloud(boat toBoat: Bool) {
        if let slug = cloudAsk, !cloud { cloudRepo = slug }
        // Sizes differ between the two: a Boat may not offer what was picked on Cloud.
        if boat != toBoat { cloudSize = nil }
        bot = nil
        cloud = true
        boat = toBoat
        failure = nil
    }

    func pick(cloudRepo slug: String) {
        if slug != cloudRepo { cloudOrg = nil }
        cloudRepo = slug
        failure = nil
    }

    /// The server comes first and the project is picked from what it holds, so a
    /// machine with nothing attached yet is still a place to start: it attaches one.
    var server: UUID? {
        // A bot's folder is on its own machine: down, there is nowhere to send, never another machine.
        if let bot { return connected.contains { $0.id == bot.server } ? bot.server : nil }
        // The account's server places a Cloud task, and its agents and models stand in for the machine's.
        if onCloud { return store.cloud.server }
        return connected.first { $0.id == pickedServer }?.id
            ?? connected.first { s in (store.projects[s.id] ?? []).contains { $0.name == projectName } }?.id
            ?? connected.first?.id
    }
    /// The picked server's projects by name, newest pick first.
    var projectNames: [String] {
        var seen = Set<String>()
        return held.sorted { $0.lastSelected > $1.lastSelected }.map(\.name).filter { seen.insert($0).inserted }
    }
    private var held: [Project] { server.flatMap { store.projects[$0] } ?? [] }
    /// The picked project where this server has it, else the one picked last here.
    var project: String? { bot?.bot.name ?? projectName.flatMap { projectNames.contains($0) ? $0 : nil } ?? projectNames.first }
    var cwd: String? {
        if let bot { return bot.bot.path }
        let named = held.filter { $0.name == project }
        return named.first { $0.path == projectPath }?.path ?? named.first?.path
    }
    /// The checkout the picks speak for.
    var place: String { "\(server?.uuidString ?? "")|\(cwd ?? "")" }
    /// The repo picked to clone onto the picked machine, if it is still that machine.
    var cloning: CloneOffer? { bot == nil ? clonePick.flatMap { $0.server == server ? $0.offer : nil } : nil }
    /// The checkout the branch rows read: none while the project is still to be cloned.
    var checkout: String? { cloning == nil ? cwd : nil }

    /// The other connected machines' repos the picked one lacks, one row per repo.
    var cloneOffers: [CloneOffer] {
        guard let server else { return [] }
        let others = store.machines.filter { $0.id != server && store.serverState[$0.id] == .connected && store.cloudMachine(of: $0.id) == nil }
        return offersToClone(here: held, others: others.map { ($0.name, store.projects[$0.id] ?? []) })
    }

    /// The project menu: a name per repo, split by folder where the server holds two of that name.
    var projectChoices: [ProjectChoice] {
        projectNames.flatMap { name -> [ProjectChoice] in
            let paths = held.filter { $0.name == name }.map(\.path)
            return paths.count > 1 ? paths.map { ProjectChoice(name: name, path: $0) } : [ProjectChoice(name: name, path: nil)]
        }
    }
    var projectChoice: ProjectChoice? {
        projectChoices.first { $0.name == project && $0.path == cwd } ?? projectChoices.first { $0.name == project && $0.path == nil }
    }

    /// A new server keeps the project by name where it has one, as the old pick did across machines.
    /// A bot with no chat yet: the send goes to its folder, which is what starts
    /// the chat, the desktop's empty composer aimed at a bot. Any other pick leaves it.
    var bot: (server: UUID, bot: Bot)?

    func aim(at bot: Bot, on server: UUID) {
        self.bot = (server, bot)
        cloud = false
    }

    func pick(server: UUID?) {
        bot = nil
        cloud = false
        pickedServer = server
        projectPath = nil
        clonePick = nil
        failure = nil
    }

    func pick(_ choice: ProjectChoice?) {
        guard let choice else { return }
        // The menu lists the bot's machine's projects, so leaving the bot stays on that machine.
        if let bot { pickedServer = bot.server }
        bot = nil
        projectName = choice.name
        projectPath = choice.path
        clonePick = nil
        failure = nil
    }

    /// Picks a repo to clone without cloning it: the start clones, so a stray pick costs nothing.
    func pickClone(_ offer: CloneOffer) {
        guard let server else { return }
        clonePick = (server, offer)
        // A failed clone's reason speaks for that pick alone.
        failure = nil
    }

    /// Opens a saved draft with the picks it was saved on, so starting it or saving it again keeps them.
    func open(_ draft: DraftItem, on server: UUID) {
        bot = nil
        cloud = false
        clonePick = nil
        text = draft.prompt
        draftId = (server, draft.id)
        if let name = draft.project { projectName = name }
        projectPath = draft.projectPath
        pickedServer = server
        if let h = draft.harness { harness = h }
        if let m = draft.model {
            pickModel(m)
            if let e = draft.effort { pickEffort(e) }
        }
        if let p = draft.permissionMode { stance = p }
        if let f = draft.fast { fast = f }
        if let w = draft.useWorktree { worktree = w }
        // Held with the draft's own folder, not whatever `cwd` resolves to before the server's projects land.
        basePick = draft.base.map { ("\(server.uuidString)|\(draft.projectPath ?? cwd ?? "")", $0) }
    }

    private var modelsKey: String { "\(server?.uuidString ?? "")|\(harness)" }
    var list: [Model] { models[modelsKey] ?? [] }
    var model: Model? { list.first { $0.id == modelId } }
    var effort: String? { model.map { Picks.usableEffort($0, effortPicks[modelId]) } ?? effortPicks[modelId] }
    var available: [AgentAvailability] {
        // A Cloud machine has every agent Wain supports installed.
        if onCloud { return Picks.agentLabels.sorted { $0.value < $1.value }.map { AgentAvailability(harness: $0.key, available: true, label: $0.value, reason: "") } }
        return server.flatMap { agents[$0] } ?? []
    }
    private var agent: AgentAvailability? { available.first { $0.harness == harness } }
    var codexStance = "approveForMe"
    var codexOptions: CodexApprovalOptions?

    var selectedStance: String { harness == "codex" ? codexStance : Picks.stanceFor(harness, stance) }
    var stanceLabel: String {
        if selectedStance == "approveForMe", let codexOptions, !codexOptions.reviewing {
            return codexOptions.effective.map(Picks.stanceLabel) ?? "Permissions"
        }
        return Picks.stanceLabel(selectedStance)
    }

    func pickPermission(_ mode: String) {
        if harness == "codex" { codexStance = mode }
        else { stance = mode }
    }

    func checkCodexPermissions() async {
        guard harness == "codex", let server, let checkout else { return }
        let options = await store.codexApprovalOptions(server, cwd: checkout)
        if !Task.isCancelled, self.server == server, self.checkout == checkout { codexOptions = options }
    }


    var ready: Bool {
        let models = models[modelsKey] != nil || modelsFailed.contains(modelsKey)
        if onCloud {
            let row = onBoat ? boatRow?.greyed : cloudRow?.greyed
            return !sending && hasText && cloudRepo != nil && size != nil && row == false && models
        }
        // An unread availability lets Start stand: `send_msg` refuses a missing agent itself, in words.
        return !sending && hasText && (checkout != nil || cloning != nil) && (agent?.available == true || server.map(agentsFailed.contains) == true)
            && models
    }

    func pickModel(_ id: String) {
        modelId = id
        modelPicks[harness] = id
        Prefs.set(modelPicks, "models")
    }

    func pickEffort(_ level: String) {
        effortPicks[modelId] = level
        Prefs.set(effortPicks, "efforts")
    }

    /// What the picks need from the machine they point at: its agents and
    /// this agent's models. Read once per machine and agent.
    func load() async {
        guard let server else { return }
        if agents[server] == nil {
            if let read: [AgentAvailability] = try? await store.call(server, "agent_availability") {
                agents[server] = read
                agentsFailed.remove(server)
            } else {
                agentsFailed.insert(server)
            }
        }
        // A machine without the remembered agent starts on one it has; with only one, no picker shows to fix it.
        // Only while that machine is still the pick: a late answer for another must not move this one's agent.
        if server == self.server, !onCloud, let held = agents[server], !held.contains(where: { $0.harness == harness && $0.available }),
           let first = held.first(where: \.available) {
            harness = first.harness
        }
        // Taken before the read: the picks can move to another machine while it is out.
        let harness = harness
        let key = "\(server.uuidString)|\(harness)"
        if models[key] == nil {
            do {
                models[key] = try await store.call(server, "list_models", ["harness": .string(harness)])
                modelsFailed.remove(key)
            } catch {
                modelsFailed.insert(key)
            }
        }
        // At once on the list landing: the old agent's model must never go out under the new agent's name.
        if key == modelsKey { modelId = Picks.usableModel(list, modelPicks[harness] ?? Picks.defaultModel[harness] ?? "", harness) }
    }

    /// The argument set `useSessions.ts` sends for a new session, with the
    /// stance and fast mode narrowed to what this agent and model honour.
    func start() async -> Route? {
        guard let server, ready else { return nil }
        if onCloud { return await startCloud(on: server) }
        sending = true
        failure = nil
        defer { sending = false }
        // Read before a clone, which can run for minutes.
        let sent = text
        var cwd = checkout
        if let offer = cloning {
            guard let made = await clone(offer, on: server) else { return nil }
            cwd = made
        }
        guard let cwd else { return nil }
        let opened = draftId
        let id = UUID().uuidString.lowercased()
        let base = basePick
        do {
            if harness == "codex", selectedStance == "approveForMe" {
                let options = await store.codexApprovalOptions(server, cwd: cwd)
                guard options.effective != nil else {
                    throw WainError(options.reason ?? "This host has no confirmed workspace permission mode.")
                }
            }
            let outcome: SendOutcome = try await store.call(server, "send_msg", [
                "sessionId": .string(id),
                "prompt": .string(sent),
                "attachmentPaths": [],
                "harness": .string(harness),
                "model": .string(modelId),
                "effort": JSON(effort),
                // A bot's first message starts its chat on Auto, as New bot does: the dock's stance is a task's.
                "permissionMode": .string(Picks.stanceFor(harness, bot == nil ? selectedStance : "auto")),
                "codexAutoReview": harness == "codex" && bot == nil ? .bool(selectedStance == "approveForMe") : .null,
                "fast": .bool(fast && Picks.offersFast(harness, model)),
                "cwd": .string(cwd),
                "branch": nil,
                "useWorktree": .bool(worktree && bot == nil),
                "worktreeName": nil,
                // The server resolves it as `wain session new --base` does.
                "baseRef": JSON(worktree && bot == nil ? worktreeBase : nil),
                "isNewSession": true,
                "device": .string(sendingDevice),
                "sentAt": sentAt(),
            ])
            if let item = outcome.snapshot { store.created(server, item) }
            bot = nil
            // Only the pick this start used: another may have been made while it was out.
            if basePick?.place == base?.place && basePick?.branch == base?.branch { basePick = nil }
            await dropDraft(opened)
            // Words added while the start was out were never sent, so they stay.
            if text == sent { text = "" }
            Haptic.success()
            return .session(SessionKey(server: server, id: id))
        } catch {
            failure = error.localizedDescription
            Haptic.error()
            return nil
        }
    }

    /// Hands a Cloud task to the store, which places its machine and sends there. The task
    /// opens at once on its steps; the words leave this draft, kept on the start until they go.
    private func startCloud(on server: UUID) async -> Route? {
        guard let repo = cloudRepo, let size else { return nil }
        let start = CloudStart(id: UUID().uuidString.lowercased(), server: server, repo: repo, org: payer?.id, size: size,
                               host: onBoat ? "boat" : nil, prompt: text, harness: harness, picks: [
                                   "harness": .string(harness),
                                   "model": .string(modelId),
                                   "effort": JSON(effort),
                                   "permissionMode": .string(Picks.stanceFor(harness, selectedStance)),
                                   "codexAutoReview": harness == "codex" ? .bool(selectedStance == "approveForMe") : .null,
                                   "fast": .bool(fast && Picks.offersFast(harness, model)),
                               ])
        store.cloud.begin(start)
        Task { await store.runCloudStart(start) }
        let opened = draftId
        text = ""
        await dropDraft(opened)
        Haptic.success()
        return .cloudStart(start.id)
    }

    /// Clones the picked repo onto `server` and picks the checkout it makes, answering its path.
    /// A failure stays on the sheet, said in the server's words.
    private func clone(_ offer: CloneOffer, on server: UUID) async -> String? {
        store.cloneProgress[server]?[offer.slug] = nil
        do {
            // A clone runs as long as the repository is big; `clone_progress` arrives meanwhile.
            let list: [Project] = try await store.call(server, "clone_github_repo", ["slug": .string(offer.slug)],
                                                       timeout: .seconds(1800))
            store.attached(server, list)
            guard let made = list.first(where: { $0.remote?.lowercased() == "github.com/" + offer.slug.lowercased() })
                ?? list.max(by: { $0.lastSelected < $1.lastSelected }) else { return nil }
            if clonePick?.server == server && clonePick?.offer == offer { clonePick = nil }
            projectName = made.name
            projectPath = made.path
            return made.path
        } catch {
            failure = error.localizedDescription
            Haptic.error()
            return nil
        }
    }

    /// Saves the text as a draft in Wain's sidebar, on these picks, and clears it.
    func saveDraft() async -> Bool {
        guard !sending, !onCloud else { return false }
        guard let server, let cwd = checkout, hasText else {
            failure = cloning == nil ? "Pick a project first." : "A draft needs a project on the machine: start it to clone."
            return false
        }
        sending = true
        defer { sending = false }
        let saved = text
        let opened = draftId
        let draft: [String: JSON] = [
            "id": .string(UUID().uuidString.lowercased()),
            "prompt": .string(saved),
            "created": .string(Date().formatted(.iso8601)),
            "projectPath": .string(cwd),
            "harness": .string(harness),
            "model": .string(modelId),
            "effort": JSON(effort),
            "permissionMode": .string(Picks.stanceFor(harness, selectedStance)),
            "fast": .bool(fast && Picks.offersFast(harness, model)),
            "useWorktree": .bool(worktree),
            "base": JSON(worktree ? worktreeBase : nil),
        ]
        do {
            let _: JSON = try await store.call(server, "create_draft", ["draft": .object(draft)])
        } catch {
            failure = error.localizedDescription
            return false
        }
        await dropDraft(opened)
        if text == saved { text = "" }
        return true
    }

    /// Lets go of the text without saving it.
    func discard() {
        text = ""
        draftId = nil
        failure = nil
    }

    /// The draft a start or save began from goes once its text has gone somewhere else —
    /// that one, taken before the request, never whichever is open by the time it answers.
    private func dropDraft(_ d: (server: UUID, id: String)?) async {
        guard let d else { return }
        if draftId?.server == d.server && draftId?.id == d.id { draftId = nil }
        _ = try? await store.call(d.server, "delete_draft", ["id": .string(d.id)], as: JSON.self)
        store.draftsRevision += 1
    }
}

/// One entry in the dock's project menu.
struct ProjectChoice: Hashable {
    let name: String
    /// Set only where the server holds two projects of this name.
    let path: String?

    var label: String { path.map { "\(name) — \((($0 as NSString).deletingLastPathComponent as NSString).lastPathComponent)" } ?? name }
}

// MARK: Attach

/// A GitHub repo cloned into `~/wain` on that server, or a folder already
/// there; ATTACH-PLAN.md. A repo already on the server attaches straight away.
struct AttachProjectView: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    let server: UUID
    let projects: [Project]
    let onAttached: ([Project]) -> Void

    @State private var repos: [GithubRepo]?
    /// `no_cli`, `not_authenticated`, or a sentence for anything else.
    @State private var unavailable: (kind: String, detail: String?)?
    @State private var loading = false
    @State private var stillMissing = false
    @State private var query = ""
    /// A repo not yet on the server, waiting on the reader to confirm the clone.
    @State private var confirming: GithubRepo?
    @State private var cloning: String?
    @State private var failure: String?
    @State private var typing = false
    @State private var path = ""

    private var place: String { store.name(of: server) }
    private var attached: Set<String> { Set(projects.map(\.path)) }
    private var shown: [GithubRepo] {
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        return (repos ?? []).filter {
            needle.isEmpty || $0.slug.lowercased().contains(needle) || ($0.description?.lowercased().contains(needle) ?? false)
        }
    }

    var body: some View {
        List {
            if let u = unavailable, u.kind == "no_cli" || u.kind == "not_authenticated" {
                missingCli(u.kind)
            } else if let u = unavailable {
                Text(sentence(u.detail ?? "Couldn't read repositories.")).foregroundStyle(Theme.destructive)
            } else if repos == nil {
                Label { Text("Reading your repositories…") } icon: { Orb(.loading) }
                    .foregroundStyle(Theme.secondary)
            } else if shown.isEmpty {
                Text(repos!.isEmpty ? "No repositories." : "No repository matches.").foregroundStyle(Theme.secondary)
            } else {
                Section {
                    ForEach(shown, id: \.slug) { row($0) }
                } footer: {
                    Text("Repositories not on \(place) yet clone into ~/wain there.")
                        .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                }
            }
            if let failure {
                Text(sentence(failure)).foregroundStyle(Theme.destructive)
            }
        }
        .themedList()
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search repositories")
        .navigationTitle("Attach project")
        .toolbar {
            ToolbarItem(placement: .bottomBar) {
                Button("Enter path") { typing = true }.disabled(cloning != nil)
            }
        }
        // A question rather than a toolbar Attach: an active search hides the
        // navigation bar, and with it any button there.
        .confirmationDialog("Clone \(confirming?.slug ?? "")?", isPresented: Binding(
            get: { confirming != nil }, set: { if !$0 { confirming = nil } }
        ), titleVisibility: .visible, presenting: confirming) { r in
            Button("Clone into ~/wain") { Task { await clone(r) } }
        } message: { _ in
            Text("It clones on \(place), with gh.")
        }
        .alert("Folder on \(place)", isPresented: $typing) {
            TextField("~/code/project", text: $path)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Cancel", role: .cancel) {}
            Button("Attach") { Task { await attach("add_project", ["path": .string(path.trimmingCharacters(in: .whitespaces))]) } }
        }
        .task { await read() }
    }

    private func row(_ r: GithubRepo) -> some View {
        let here = r.path.map { attached.contains($0) } ?? false
        let mark = r.path == nil ? nil : here ? "Attached" : "Cloned"
        // One already on the server attaches at once; anything else asks first,
        // since a clone is too big to start on a stray tap.
        return Button {
            if let path = r.path { Task { await attach("add_project", ["path": .string(path)]) } } else { confirming = r }
        } label: {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Text(r.slug).foregroundStyle(.primary)
                        Spacer()
                        if let mark { Text(mark).font(Theme.Font.footnote).foregroundStyle(.secondary) }
                    }
                    if cloning == r.slug {
                        Text(store.cloneProgress[server]?[r.slug] ?? "Cloning…")
                            .font(Theme.Font.footnote).foregroundStyle(.secondary).lineLimit(1)
                    } else if let d = r.description {
                        Text(d).font(Theme.Font.footnote).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
                if cloning == r.slug { ProgressView() }
            }
        }
        // Already a project here: nothing for Attach to do.
        .disabled(cloning != nil || here)
    }

    /// The PR panel's `MissingCli`, with a server's commands: the phone is never the machine.
    private func missingCli(_ kind: String) -> some View {
        let command = kind == "no_cli" ? "wain setup" : "gh auth login"
        return Section {
            Text(kind == "no_cli"
                 ? "Wain lists your repositories through GitHub's CLI, which is not on \(place). Run this there:"
                 : "GitHub's CLI on \(place) is not logged in. Run this there:")
            Button {
                UIPasteboard.general.string = command
            } label: {
                Label(command, systemImage: "doc.on.doc").font(Theme.Font.body)
            }
            Button(loading ? "Looking…" : "Recheck") { Task { await recheck(kind) } }
                .disabled(loading)
            if stillMissing {
                Text("Still no gh — Wain looks where your login shell looks.").foregroundStyle(.secondary)
            }
        }
    }

    private func read() async {
        loading = true
        defer { loading = false }
        unavailable = nil
        do {
            repos = try await store.call(server, "github_repos")
        } catch {
            // A typed reason from gh arrives as `{"kind":…,"detail":…}`.
            let reason = (error as? WainError).flatMap {
                try? JSONDecoder().decode([String: String].self, from: Data($0.message.utf8))
            }
            unavailable = (reason?["kind"] ?? "other", reason?["detail"] ?? error.localizedDescription)
        }
    }

    /// Logging in changes nothing about where `gh` is, so that half only asks GitHub again.
    private func recheck(_ kind: String) async {
        stillMissing = false
        guard kind == "no_cli" else { return await read() }
        let found = (try? await store.call(server, "recheck_gh", as: Bool.self)) ?? false
        if found { await read() } else { stillMissing = true }
    }

    private func clone(_ repo: GithubRepo) async {
        cloning = repo.slug
        store.cloneProgress[server]?[repo.slug] = nil
        await attach("clone_github_repo", ["slug": .string(repo.slug)])
        cloning = nil
    }

    private func attach(_ cmd: String, _ args: [String: JSON]) async {
        failure = nil
        do {
            // A clone runs as long as the repository is big; progress arrives meanwhile.
            let list: [Project] = try await store.call(server, cmd, args, timeout: .seconds(1800))
            onAttached(list)
            dismiss()
        } catch {
            failure = error.localizedDescription
        }
    }
}
