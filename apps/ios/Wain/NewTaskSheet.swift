import SwiftUI

/// A new task, opened from the compose button on Home and Tasks: the words, by
/// typing or the mic, then who runs it, where, and on what. "Run by" a bot sends
/// the words to that bot's folder instead, which is what starts its chat. Project
/// and Agent each push a page of their own; nothing is asked twice.
struct NewTaskSheet: View {
    @Environment(Store.self) private var store
    @Environment(NewTask.self) private var task
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    let started: (Route) -> Void
    @State private var confirming = false
    /// "Which organization pays?" on screen; `thenStart` where Start asked it.
    @State private var paying = false
    @State private var thenStart = false
    /// Orgs to connect the repo's GitHub owner to, where the reader is in several.
    @State private var connecting: [CloudOrg]?
    /// Settings → Cloud over the sheet, from Your Boat's Fix (#260).
    @State private var fixing = false
    /// The no-base notice's target while one is due (#259), and the project Set up opened.
    @State private var notice: BaseNoticeTarget?
    @State private var settingUp: CloudProjectRef?

    private var idle: Bool { Dictations.shared.state(.newSession) == .idle }

    var body: some View {
        @Bindable var task = task
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.l) {
                    // Locked while starting: a clone can take minutes, and the start runs on the picks it began with.
                    Composer(draft: .newSession, placeholder: task.bot.map { "Message \($0.bot.name)" } ?? "What should it do?",
                             form: true, assist: assist)
                        .disabled(task.sending)
                        // Its picker hangs over the picks below.
                        .zIndex(1)
                    if let failure = task.failure {
                        Text(sentence(failure)).font(Theme.Font.footnote).foregroundStyle(Theme.destructive)
                            .padding(.horizontal, Theme.Space.xs)
                    }
                    // Machine before Project: the Project page lists what the picked machine holds.
                    PickCard {
                        runBy
                        if !task.connected.isEmpty || !task.offline.isEmpty || task.cloudRow != nil {
                            PickDivider()
                            machine
                        }
                        if task.onCloud {
                            PickDivider()
                            size
                        }
                        if task.bot == nil {
                            PickDivider()
                            NavigationLink { ProjectPage(task: task) } label: {
                                ValueRow("Project", value: projectValue, wide: task.onCloud ? task.cloudRepo : nil)
                            }
                            .disabled(task.server == nil)
                            .accessibilityIdentifier("row.Project")
                            // A Cloud task always runs in a worktree on a new branch.
                            if !task.onCloud && (task.cloning != nil || !task.projectChoices.isEmpty) {
                                PickDivider()
                                WorktreeRows(task: task)
                            }
                        }
                        PickDivider()
                        NavigationLink { AgentPage(task: task) } label: {
                            ValueRow("Agent", value: [task.model?.label ?? "Default", task.effort.map { Picks.effortLabels[$0] ?? $0 }]
                                .compactMap { $0 }.joined(separator: " · "))
                        }
                        .accessibilityIdentifier("row.Agent")
                    }
                    .disabled(task.sending)
                    if let notice, task.onCloud, let repo = task.cloudRepo {
                        BaseNoticeCard(repo: repo) {
                            Analytics.send("feature_used", ["feature": "cloud_base_notice_setup"])
                            Task { await setUp(repo, notice) }
                        } skip: {
                            Analytics.send("feature_used", ["feature": "cloud_base_notice_skip"])
                            ProjectText.skip(repo)
                            self.notice = nil
                        }
                        .disabled(task.sending)
                    }
                    if let offer = task.cloning, let server = task.server {
                        Label {
                            Text("\(offer.name) isn't on \(store.name(of: server)) yet. Starting clones \(offer.slug) into ~/wain/\(offer.name) first, then the task runs there.")
                        } icon: {
                            Image(systemName: "arrow.down.to.line").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.link)
                        }
                        .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                        .padding(.horizontal, Theme.Space.l)
                    }
                }
                .padding(Theme.Space.l)
            }
            .scrollDismissesKeyboard(.interactively)
            // Read inside Start's inset, so the form's picker stops above the button.
            .assistBand()
            .safeAreaInset(edge: .bottom, spacing: 0) {
                Button {
                    if notice != nil && task.onCloud { Analytics.send("feature_used", ["feature": "cloud_base_notice_start"]) }
                    if task.onCloud && task.asksPayer {
                        thenStart = true
                        paying = true
                    } else {
                        Task { await start() }
                    }
                } label: { startLabel }
                .buttonStyle(CapsuleButtonStyle(height: 52))
                .disabled(!task.ready || !idle)
                .padding(.horizontal, Theme.Space.l)
                .padding(.vertical, Theme.Space.s)
                .accessibilityIdentifier("startTask")
            }
            .navigationTitle("New task")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(item: $settingUp) { CloudProjectPage(ref: $0) }
            .navigationDestination(isPresented: $paying) {
                PayerPage(task: task) {
                    paying = false
                    if thenStart { Task { await start() } }
                    thenStart = false
                }
            }
            .toolbar {
                // No way out mid-start: a clone dropped half way would still start its task after a Discard.
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { task.hasText ? confirming = true : dismiss() }
                        .disabled(task.sending)
                }
                // A bot's folder holds no drafts: its words are a message, not a task to start later.
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { if await task.saveDraft() { dismiss() } } }
                        .disabled(!task.hasText || task.bot != nil || task.cloning != nil || task.onCloud || task.sending || !idle)
                }
            }
            .background(Theme.card.ignoresSafeArea())
            .confirmationDialog("Keep this task?", isPresented: $confirming, titleVisibility: .visible) {
                if task.bot == nil && task.cloning == nil && !task.onCloud {
                    Button("Save draft") { Task { if await task.saveDraft() { dismiss() } } }
                }
                Button("Discard", role: .destructive) {
                    Dictations.shared.cancel(.newSession)
                    task.discard()
                    dismiss()
                }
                Button("Keep editing", role: .cancel) {}
            }
            .sheet(isPresented: $fixing, onDismiss: { Task { await store.cloud.loadBoat(store, fresh: true) } }) {
                SettingsView(focus: nil, page: .cloud)
            }
            .confirmationDialog("Connect GitHub to which organization?", isPresented: Binding(
                get: { connecting != nil }, set: { if !$0 { connecting = nil } }
            ), titleVisibility: .visible, presenting: connecting) { orgs in
                ForEach(orgs) { org in Button(org.name) { Task { await connect(org) } } }
            }
        }
        .task(id: "\(task.server?.uuidString ?? "")|\(task.harness)") { await task.load() }
        // The Cloud row speaks for the repo picked, so it is asked again whenever that moves.
        .task(id: task.cloudAsk ?? "") { await store.cloud.refresh(store, repo: task.cloudAsk) }
        // Asked again on coming back from Set up, and whenever the repo or who pays moves.
        .task(id: "\(task.onCloud)|\(task.onBoat)|\(task.cloudRepo ?? "")|\(task.payer?.id ?? "")|\(settingUp == nil)") {
            guard settingUp == nil else { return }
            // The old repo's target must not sit behind the new repo's name while this is asked.
            notice = nil
            // Bases are Wain Cloud's: a task on the reader's Boat (#260) starts bare either way.
            let due = task.onCloud && !task.onBoat ? await BaseNotice.due(store, server: store.cloud.server, repo: task.cloudRepo, org: task.payer?.id) : nil
            // A repo picked meanwhile cancelled this one; its answer is stale.
            if !Task.isCancelled { notice = due }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Theme.card)
        .interactiveDismissDisabled(task.sending)
        // A recording left running would have no Done once the sheet goes: stopped and kept, its words here next time.
        .onDisappear {
            if Dictations.shared.state(.newSession) == .recording { Task { await Dictations.shared.stop(store, draft: .newSession) } }
        }
    }

    /// Where `/` and `@` look: the picked agent in the picked folder. None until there is a folder,
    /// nor while the project is still to be cloned or the task goes to Cloud, whose checkout is not
    /// that folder; a bot's folder holds its notes, so no files.
    private var assist: AssistScope? {
        guard let server = task.server, let cwd = task.cwd, task.cloning == nil, !task.onCloud else { return nil }
        return AssistScope(server: server, cwd: cwd, harness: task.harness, files: task.bot == nil)
    }

    /// Set up: the repo's project, added first where the org has none, opened in the sheet.
    private func setUp(_ repo: String, _ target: BaseNoticeTarget) async {
        guard let server = store.cloud.server else { return }
        if let ref = await BaseNotice.open(store, server: server, repo: repo, target: target) {
            settingUp = ref
        } else {
            task.failure = "Couldn't add \(repo) to Cloud projects."
        }
    }

    private func start() async {
        guard let route = await task.start() else { return }
        dismiss()
        started(route)
    }

    private var projectValue: String {
        if task.onCloud { return task.cloudRepo.map { String($0.split(separator: "/").last ?? "") } ?? "None" }
        return task.cloning?.name ?? task.projectChoice?.label ?? "None"
    }

    /// Me, or a bot on a machine that is up.
    private var runBy: some View {
        let bots = store.allBots.filter { b in task.connected.contains { $0.id == b.server } }
        let several = Set(bots.map(\.server)).count > 1
        return Menu {
            Picker("Run by", selection: Binding(
                get: { task.bot.map { "\($0.server.uuidString)/\($0.bot.id)" } ?? "" },
                set: { ref in
                    if let b = store.botRef(ref) { task.aim(at: b.bot, on: b.server) } else { task.bot = nil }
                })) {
                Text("Me").tag("")
                ForEach(bots, id: \.bot.id) { b in
                    Text(several ? "\(b.bot.name) · \(store.name(of: b.server))" : b.bot.name)
                        .tag("\(b.server.uuidString)/\(b.bot.id)")
                }
            }
        } label: { ValueRow("Run by", value: task.bot?.bot.name ?? "Me", menu: true) }
        .accessibilityIdentifier("row.Run by")
    }

    /// Cloud first, with its org and balance or why it can't be picked, then Your Boat beside it
    /// once connected (#260), billed by Boat or greyed with why, then the machines that are up.
    private var machine: some View {
        let row = task.cloudRow
        let boat = task.boatRow
        let pick = Binding<String>(
            get: { task.onBoat ? "boat" : task.onCloud ? "cloud" : task.server?.uuidString ?? "" },
            set: { tag in
                switch tag {
                case "cloud": pickCloud()
                case "boat":
                    task.pickBoat()
                    Haptic.select()
                default: task.pick(server: UUID(uuidString: tag))
                }
            })
        return Menu {
            if let row {
                Section {
                    // A Toggle, not a Picker option: a Picker drops the second line.
                    Toggle(isOn: Binding(get: { task.onCloud && !task.onBoat }, set: { if $0 { pick.wrappedValue = "cloud" } })) {
                        Label("Cloud", systemImage: "cloud")
                        // A menu item draws no badge and shrinks any image to an icon, so the mark rides the org's line.
                        Text(row.low ? "\(row.line) · 80% used" : row.line)
                    }
                    // A menu item reads its title alone to VoiceOver.
                    .accessibilityLabel(row.low ? "Cloud, \(row.line), 80% used" : "Cloud, \(row.line)")
                    .disabled(row.greyed)
                    if row.connect { Button("Connect GitHub") { connectGitHub() } }
                    if let boat {
                        Toggle(isOn: Binding(get: { task.onBoat }, set: { if $0 { pick.wrappedValue = "boat" } })) {
                            Label { Text("Your Boat") } icon: { Image(uiImage: BoatGlyph.menuImage) }
                            Text(boat.line)
                        }
                        .disabled(boat.greyed)
                        if boat.fix { Button("Fix") { fixing = true } }
                    }
                }
            }
            Picker("Machine", selection: pick) {
                ForEach(task.connected) { Text($0.name).tag($0.id.uuidString) }
            }
            // Down machines keep their place, in the Servers list's words, but can't be picked (#340).
            ForEach(task.offline) { s in
                Button {} label: {
                    Text(s.name)
                    Text(store.stateLabel(s.id))
                }
                .disabled(true)
                .accessibilityLabel("\(s.name), \(store.stateLabel(s.id))")
            }
        } label: {
            ValueRow("Machine", value: task.onBoat ? "Your Boat" : task.onCloud ? "Cloud" : task.server.map(store.name(of:)) ?? "None connected",
                     note: task.onBoat ? boat?.line : task.onCloud ? row?.line : nil, menu: true)
        }
        .accessibilityIdentifier("row.Machine")
    }

    /// The sizes, the default marked and those past the payer's plan greyed with the plan they need.
    /// On a Boat, the ones Boat offers, with no rate or plan: Boat bills them.
    private var size: some View {
        let state = store.cloud.state
        let named = state?.sizes ?? []
        let sizes = task.onBoat ? (task.boatRow?.sizes ?? []).map { CloudSize(id: $0, name: CloudText.sizeName($0, named) ?? $0) } : named
        let blocked = task.onBoat ? [:] : task.payer?.blocked ?? [:]
        return Menu {
            ForEach(sizes) { s in
                Toggle(isOn: Binding(get: { task.size == s.id }, set: { if $0 { task.cloudSize = s.id } })) {
                    Text(s.name)
                    if let line = blocked[s.id] ?? (!task.onBoat && s.id == state?.defaultSize ? "Default" : nil) { Text(line) }
                }
                .disabled(blocked[s.id] != nil)
            }
        } label: { ValueRow("Size", value: CloudText.sizeName(task.size, sizes) ?? "", menu: true) }
        .accessibilityIdentifier("row.Size")
    }

    /// Picks Cloud; where two orgs hold the repo, who pays is asked as its own step.
    private func pickCloud() {
        task.pickCloud()
        Haptic.select()
        if (store.cloud.state?.repo?.orgIds?.count ?? 0) > 1 {
            thenStart = false
            paying = true
        }
    }

    /// The repo's owner is in none of the reader's orgs: GitHub's page to install Wain's app for one.
    private func connectGitHub() {
        let orgs = store.cloud.state?.orgs ?? []
        if orgs.count == 1 { Task { await connect(orgs[0]) } } else if !orgs.isEmpty { connecting = orgs }
    }

    private func connect(_ org: CloudOrg) async {
        guard let server = store.cloud.server else { return }
        do {
            let link: [String: String] = try await store.call(server, "cloud_github_connect", ["org": .string(org.id)], timeout: .seconds(30))
            if let url = link["url"].flatMap(URL.init(string:)) { openURL(url) }
        } catch {
            task.failure = error.localizedDescription
        }
    }

    /// Start, or Clone and start where the project is still to be cloned; a clone in flight shows git's own line.
    @ViewBuilder private var startLabel: some View {
        if task.sending {
            HStack(spacing: Theme.Space.s) {
                ProgressView().tint(Theme.page)
                if let offer = task.cloning, let server = task.server {
                    Text(store.cloneProgress[server]?[offer.slug] ?? "Cloning \(offer.name)…").lineLimit(1)
                }
            }
        } else if let bot = task.bot {
            Text("Send to \(bot.bot.name)")
        } else if notice != nil && task.onCloud {
            Text("Start anyway")
        } else {
            Text(task.cloning == nil || task.onCloud ? "Start task" : "Clone and start")
        }
    }
}

/// A New task row: its value beside the label, or under it at the largest text sizes,
/// where `note` joins it and `wide` stands in for the value, as Paper's "largest text" draws it.
struct ValueRow: View {
    let label: String
    let value: String
    var note: String?
    var wide: String?
    var menu = false
    @Environment(\.dynamicTypeSize) private var type

    init(_ label: String, value: String, note: String? = nil, wide: String? = nil, menu: Bool = false) {
        self.label = label
        self.value = value
        self.note = note
        self.wide = wide
        self.menu = menu
    }

    var body: some View {
        if type.isAccessibilitySize {
            HStack(spacing: Theme.Space.s) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(label).foregroundStyle(Theme.text)
                    Text(wide ?? value).foregroundStyle(Theme.secondary)
                    if let note { Text(note).foregroundStyle(Theme.secondary) }
                }
                // A menu's label centres wrapped lines.
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                accessory
            }
            .font(Theme.Font.body)
            .padding(.vertical, 12)
            .rowFrame()
        } else if menu {
            PickRow(label) { MenuValue(value) }
        } else {
            PickRow(label) {
                Text(value).foregroundStyle(Theme.secondary)
                accessory
            }
        }
    }

    private var accessory: some View {
        Image(systemName: menu ? "chevron.up.chevron.down" : "chevron.right")
            .font(.system(size: menu ? 12 : 13, weight: .semibold))
            .foregroundStyle(Theme.tertiary)
    }
}
