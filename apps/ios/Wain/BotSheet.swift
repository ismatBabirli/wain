import SwiftUI

/// The desktop's `SHAPES` and `HUES` (botAvatar.ts), in its order.
private let botShapes = ["round", "organic", "boxy", "capsule", "nub", "cloud", "hexagon", "sun", "triangle"]
private let botHues: [(name: String, hue: Double)] = [
    ("Red", 25), ("Orange", 50), ("Amber", 80), ("Green", 145), ("Teal", 185), ("Blue", 250), ("Purple", 295), ("Pink", 340),
]
/// What a Wain Cloud machine runs (#258).
private let cloudAgents = ["claude_code", "codex"]
/// `DEFAULT_AVATAR`: where a bot made before there was a pick starts.
private let defaultAvatar = BotAvatar(shape: "cloud", hue: 250)

/// The desktop's New bot / Edit bot dialog: a face, a name, a shape and a
/// colour, with the agent and model it runs on. A new bot also picks its machine
/// and starts its chat on them, the bot speaking first. Editing says where it
/// runs; its agent and model go with the chat's next message, as the desktop's
/// bot composer has them, another agent moving the chat to a new session.
struct BotSheet: View {
    @Environment(Store.self) private var store
    @Environment(NewTask.self) private var task
    @Environment(\.dismiss) private var dismiss
    /// Nil makes a new bot.
    let editing: (server: UUID, bot: Bot)?
    /// A new bot's chat, once it started.
    var onStarted: (SessionKey) -> Void = { _ in }

    @State private var name = ""
    @State private var space = ""
    @State private var avatar = defaultAvatar
    @State private var server: UUID?
    @State private var busy = false
    @State private var error: String?
    /// A bot made whose chat failed to start: a retry starts that one, never a second bot.
    @State private var made: Bot?
    @State private var harness = ""
    @State private var modelId = ""
    @State private var agents: [AgentAvailability] = []
    /// The machine `agents` was read from, and whether for Cloud.
    @State private var agentsOf: UUID?
    @State private var agentsCloud = false
    @State private var models: [Model] = []
    /// Cloud picked for a new bot (#258): who pays and how big. Nil runs it on a machine.
    @State private var cloud: BotCloudPick?
    /// How far a bot on Cloud's start got, while Create is out.
    @State private var step: CloudBotStep?
    @Environment(\.dynamicTypeSize) private var typeSize

    /// Cloud as New bot offers it, or nil where this account has none to offer.
    private var offersCloud: CloudState? {
        editing == nil && made == nil && CloudBotText.shown(store.cloud.state) ? store.cloud.state : nil
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: Theme.Space.xl) {
                    // A fixed seed, so the faces differ by shape and colour alone, as on the desktop.
                    BotFace(seed: "new-bot", avatar: avatar, size: 96)
                    TextField("Name your bot", text: $name)
                        .font(Theme.Font.headline)
                        .multilineTextAlignment(.center)
                        .submitLabel(.done)
                        .padding(.vertical, Theme.Space.m)
                        .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.lg, style: .continuous))
                        .accessibilityLabel("Bot name")
                    shapes
                    colours
                    agentPicks
                    place
                    if editing == nil {
                        BotSpacePicker(selection: $space, allowed: cloud != nil || target.map(store.botSpacesOn) == true)
                            .disabled(busy || made != nil)
                    }
                    if let step, busy {
                        HStack(spacing: Theme.Space.s) {
                            ProgressView()
                            Text(words(step)).font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
                        }
                        .accessibilityElement(children: .combine)
                    }
                    if let error {
                        Text(sentence(error)).font(Theme.Font.subhead).foregroundStyle(Theme.destructive)
                            .multilineTextAlignment(.center)
                    }
                }
                .padding(.horizontal, Theme.Space.l)
                .padding(.top, Theme.Space.l)
                .padding(.bottom, Theme.Space.xl)
            }
            .navigationTitle(editing == nil ? "New bot" : "Edit bot")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(editing == nil ? "Create" : "Save") { Task { await submit() } }
                        .fontWeight(.semibold)
                        .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || busy || target == nil || harness.isEmpty)
                }
            }
            .background(Theme.card.ignoresSafeArea())
        }
        .presentationDetents([.large])
        .presentationBackground(Theme.card)
        .interactiveDismissDisabled(busy)
        .onAppear {
            // An edit opens on the chat's pick: one waiting for its next message, else what it runs on.
            let pick = editing.flatMap(chat(of:)).flatMap { key in
                store.unsent[key] ?? store.items[key].map { AgentPick(harness: $0.harness, model: $0.model) }
            }
            harness = pick?.harness ?? task.harness
            modelId = pick?.model ?? task.modelId
            guard let editing else { return }
            name = editing.bot.name
            avatar = editing.bot.avatar ?? defaultAvatar
        }
        .task(id: "\(target?.uuidString ?? "")|\(harness)|\(cloud != nil)") { await loadPicks() }
        .task { if editing == nil { await store.cloud.refresh(store, repo: nil) } }
    }

    /// The desktop's start steps, said while Create is out.
    private func words(_ step: CloudBotStep) -> String {
        let name = name.trimmingCharacters(in: .whitespaces)
        switch step {
        case .machine: return "Making \(name)'s machine"
        case .copy: return "Copying its instructions and memory"
        case .agent: return "Starting \(Picks.agentLabels[harness] ?? harness)"
        }
    }

    /// The agents up on the bot's machine, then the picked one's models.
    private var agentPicks: some View {
        let up = agents.filter(\.available)
        return VStack(alignment: .leading, spacing: Theme.Space.l) {
            if !up.isEmpty {
                PickSection("Agent") {
                    ChipRow(focus: harness) {
                        ForEach(up, id: \.harness) { a in
                            PickChip(label: a.label, selected: a.harness == harness, harness: a.harness) {
                                guard a.harness != harness else { return }
                                harness = a.harness
                                modelId = ""
                                models = []
                            }
                            .id(a.harness)
                        }
                    }
                }
            }
            PickSection("Model", footer: pickNote) {
                ModelChips(models: models, harness: harness, selected: modelId) { modelId = $0 }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// When an edit's pick lands: with the next message, another agent moving the chat.
    private var pickNote: String? {
        guard let editing, let item = chat(of: editing).flatMap({ store.items[$0] }) else { return nil }
        if harness != item.harness { return "Your next message goes to \(Picks.agentLabels[harness] ?? harness)." }
        return modelId != item.model ? "Goes with your next message." : nil
    }

    /// The bot's chat a reply goes to: its newest session. None before its first message.
    private func chat(of e: (server: UUID, bot: Bot)) -> SessionKey? { store.botChat(e.server, e.bot).last }

    /// Reads the machine's agents once, moves off one it lacks, then reads that agent's
    /// models and keeps the model pick where the list has it.
    private func loadPicks() async {
        guard let at = target else { return }
        // Each read is checked against the pick it was for: the task is cancelled when the
        // server or agent moves, and a late answer must not land on the new one's picks.
        if agentsOf != at || (cloud != nil) != agentsCloud {
            var read: [AgentAvailability] = (try? await store.call(at, "agent_availability")) ?? []
            guard !Task.isCancelled, at == target else { return }
            // A Cloud machine runs Claude Code and Codex, whatever the account's own machine has.
            if cloud != nil {
                read = cloudAgents.map { h in
                    AgentAvailability(harness: h, available: true, label: read.first { $0.harness == h }?.label ?? Picks.agentLabels[h] ?? h, reason: "")
                }
            }
            agents = read
            agentsOf = at
            agentsCloud = cloud != nil
        }
        if !agents.contains(where: { $0.harness == harness && $0.available }), let first = agents.first(where: \.available) {
            harness = first.harness
            modelId = ""
            return // the task runs again under the new agent
        }
        let asked = harness
        let read: [Model] = (try? await store.call(at, "list_models", ["harness": .string(asked)])) ?? []
        guard !Task.isCancelled, asked == harness, at == target else { return }
        models = read
        modelId = Picks.usableModel(read, modelId.isEmpty ? Picks.defaultModel[asked] ?? "" : modelId, asked)
    }

    private var shapes: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: 5), spacing: Theme.Space.s) {
            ForEach(botShapes, id: \.self) { shape in
                Button { avatar = BotAvatar(shape: shape, hue: avatar.hue) } label: {
                    BotFace(seed: "new-bot", avatar: BotAvatar(shape: shape, hue: avatar.hue), size: 36)
                        .frame(width: 52, height: 52)
                        .overlay(Circle().strokeBorder(Theme.text.opacity(avatar.shape == shape ? 0.6 : 0), lineWidth: 2))
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(shape)
                .accessibilityAddTraits(avatar.shape == shape ? .isSelected : [])
            }
        }
    }

    private var colours: some View {
        HStack(spacing: 10) {
            ForEach(botHues, id: \.hue) { c in
                Button { avatar = BotAvatar(shape: avatar.shape, hue: c.hue) } label: {
                    Circle().fill(swatch(c.hue)).frame(width: 28, height: 28)
                        .padding(3)
                        .overlay(Circle().strokeBorder(Theme.text.opacity(avatar.hue == c.hue ? 0.7 : 0), lineWidth: 2))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(c.name)
                .accessibilityAddTraits(avatar.hue == c.hue ? .isSelected : [])
            }
        }
    }

    /// Where the bot runs: said when editing, picked when new where more than one machine is up,
    /// or where Cloud is on offer, with Cloud's organization and size beside it once picked.
    @ViewBuilder private var place: some View {
        if let offersCloud {
            let columns = Group {
                picker("Runs on", value: cloud == nil ? (target.map(store.name(of:)) ?? "") : "Cloud",
                       icon: { cloud == nil ? AnyView(ServerIcon().frame(width: iconSide, height: iconSide)) : AnyView(cloudIcon) }) {
                    ForEach(task.connected) { s in
                        Button { pickPlace(s.id.uuidString, offersCloud) } label: {
                            if cloud == nil && s.id == target { Label(s.name, systemImage: "checkmark") } else { Text(s.name) }
                        }
                    }
                    if CloudBotText.payer(offersCloud) != nil {
                        Button { pickPlace("cloud", offersCloud) } label: {
                            if cloud != nil { Label("Cloud", systemImage: "checkmark") } else { Text("Cloud") }
                        }
                    } else {
                        // Every org on Free: Cloud is there to see, and why it can't be picked.
                        Button {} label: { Text("Cloud"); Text("Bots on Cloud need Plus or Pro") }.disabled(true)
                    }
                }
                if let pick = cloud {
                    picker("Organization", value: pick.org.name,
                           icon: { AnyView(OrgBadge(org: pick.org, side: typeSize.isAccessibilitySize ? 28 : 16)) }) {
                        ForEach(offersCloud.orgs ?? []) { org in
                            if let why = CloudBotText.refusal(org) {
                                Button {} label: { Text(org.name); Text(why) }.disabled(true)
                            } else {
                                Button { cloud = BotCloudPick(org: org, size: CloudBotText.startSize(offersCloud, org)) } label: {
                                    if org.id == pick.org.id { Label(org.name, systemImage: "checkmark") } else { Text(org.name) }
                                }
                            }
                        }
                    }
                    picker("Size", value: CloudText.sizeName(pick.size, offersCloud.sizes ?? []) ?? pick.size, icon: { AnyView(EmptyView()) }) {
                        ForEach(offersCloud.sizes ?? []) { size in
                            if let why = pick.org.blocked?[size.id] {
                                Button {} label: { Text(size.name); Text(why) }.disabled(true)
                            } else {
                                Button { cloud?.size = size.id } label: {
                                    if size.id == pick.size { Label(size.name, systemImage: "checkmark") } else { Text(size.name) }
                                }
                            }
                        }
                    }
                }
            }
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: Theme.Space.l) { columns }.frame(maxWidth: .infinity, alignment: .leading)
            } else {
                HStack(alignment: .top, spacing: 18) { columns }.frame(maxWidth: .infinity)
            }
        } else {
            machinePlace
        }
    }

    private var iconSide: CGFloat { typeSize.isAccessibilitySize ? 26 : 14 }

    private var cloudIcon: some View {
        Image(systemName: "cloud.fill").font(.system(size: iconSide * 0.85)).foregroundStyle(Theme.text)
            .frame(width: iconSide, height: iconSide)
    }

    /// Runs on's pick: a machine by id, or Cloud on its first payer and its size.
    private func pickPlace(_ tag: String?, _ state: CloudState) {
        if tag == "cloud" {
            if cloud == nil { cloud = CloudBotText.pick(state) }
        } else {
            cloud = nil
            server = tag.flatMap(UUID.init(uuidString:))
        }
    }

    /// One of the board's pull-downs: label over value, or at the accessibility sizes a labelled
    /// row of its own. VoiceOver reads the label and the value as one.
    private func picker<Items: View>(_ label: String, value: String, icon: () -> AnyView,
                                     @ViewBuilder items: () -> Items) -> some View {
        let big = typeSize.isAccessibilitySize
        let line = HStack(spacing: big ? 12 : 5) {
            icon()
            Text(value).font(big ? Theme.Font.title : Theme.Font.subhead).foregroundStyle(Theme.text)
                .monospacedDigit()
                .lineLimit(big ? nil : 1)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: big ? .infinity : nil, alignment: .leading)
            Image(systemName: "chevron.up.chevron.down")
                .font(.system(size: big ? 18 : 10, weight: .semibold))
                .foregroundStyle(Theme.secondary)
        }
        return VStack(alignment: big ? .leading : .center, spacing: big ? 8 : 4) {
            Text(label).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
            Menu { items() } label: {
                if big {
                    line.padding(.vertical, 12).padding(.horizontal, 16).frame(minHeight: 60)
                        .background(Theme.page, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
                } else {
                    line
                }
            }
            .disabled(busy)
            .accessibilityLabel(label)
            .accessibilityValue(value)
        }
    }

    /// Runs on with machines alone: said when editing, a menu while two or more are up.
    @ViewBuilder private var machinePlace: some View {
        let label = { (id: UUID?) in
            HStack(spacing: 6) {
                ServerIcon().frame(width: 13, height: 13)
                Text(id.map(store.name(of:)) ?? "No server connected").lineLimit(1)
            }
            .font(Theme.Font.subhead)
            .foregroundStyle(Theme.secondary)
        }
        VStack(spacing: Theme.Space.xs) {
            Text("Runs on").font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
            if editing == nil && task.connected.count > 1 && made == nil {
                Menu {
                    Picker("Server", selection: Binding(get: { target }, set: { server = $0 })) {
                        ForEach(task.connected) { Text($0.name).tag(Optional($0.id)) }
                    }
                } label: {
                    HStack(spacing: 4) { label(target); Image(systemName: "chevron.up.chevron.down").font(.caption2) }
                        .foregroundStyle(Theme.secondary)
                }
                .accessibilityLabel("Server")
            } else if let editing, let m = store.cloudBot(of: editing.server).flatMap({ store.cloud.machines[$0.machine] }) {
                HStack(spacing: 6) {
                    CloudGlyph(size: 14)
                    Text(["Cloud", m.org?.name, CloudText.sizeName(m.size, store.cloud.state?.sizes ?? [])].compactMap { $0 }
                        .joined(separator: " · ")).lineLimit(1)
                }
                .font(Theme.Font.subhead)
                .foregroundStyle(Theme.secondary)
            } else {
                label(target)
            }
        }
        .accessibilityElement(children: editing == nil ? .contain : .combine)
    }

    /// The bot's machine: its own when editing; a new one's pick, else where the dock sends.
    private var target: UUID? {
        if let editing { return editing.server }
        if made != nil { return server }
        // A bot on Cloud's agents and models are read from the account's server.
        if cloud != nil { return store.cloud.server }
        // The dock aimed at a bot on a machine that is down answers nil; any machine up will do.
        return task.connected.first { $0.id == server }?.id ?? task.server ?? task.connected.first?.id
    }

    private func submit() async {
        let name = name.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty, !busy, let at = target else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            if let editing {
                let _: Bot = try await store.call(at, "edit_bot", ["id": .string(editing.bot.id), "name": .string(name), "avatar": avatar.json])
                if let key = chat(of: editing), let item = store.items[key] {
                    let pick = AgentPick(harness: harness, model: modelId)
                    store.unsent[key] = pick == AgentPick(harness: item.harness, model: item.model) ? nil : pick
                } else {
                    // No chat yet: its first message goes out from the list's dock, on the dock's picks.
                    task.harness = harness
                    task.pickModel(modelId)
                }
                await store.loadBots(at)
                Haptic.success()
                dismiss()
            } else if let pick = cloud {
                let started = try await store.startCloudBot(name: name, avatar: avatar, pick: pick, space: space, start: { startArgs($0) }) { step = $0 }
                step = nil
                Analytics.botCreated(template: nil, harness: harness)
                Haptic.success()
                dismiss()
                if let chat = started.chat { onStarted(SessionKey(server: started.server, id: chat.sessionId)) }
            } else {
                var bot: Bot
                if let made { bot = made } else {
                    bot = try await create(name, on: at)
                    made = bot
                    server = at
                }
                // A retry carries what was changed since onto the bot made.
                if bot.name != name || bot.avatar != avatar {
                    bot = try await store.call(at, "edit_bot", ["id": .string(bot.id), "name": .string(name), "avatar": avatar.json])
                    made = bot
                }
                // A start whose reply was lost may have opened the chat anyway: open that one, never a second.
                await store.loadBots(at)
                let key: SessionKey
                if let open = store.botChat(at, bot).last {
                    key = open
                } else {
                    let chat = try await store.call(at, "start_bot", startArgs(bot), as: SessionItem.self)
                    store.created(at, chat)
                    if store.connection(at)?.welcome?.isApp != true { Analytics.botCreated(template: nil, harness: harness) }
                    key = SessionKey(server: at, id: chat.sessionId)
                }
                Haptic.success()
                dismiss()
                onStarted(key)
            }
        } catch {
            step = nil
            self.error = error.localizedDescription
            Haptic.error()
        }
    }

    /// `create_bot`, and where it fails, the bot of this name that appeared during the call:
    /// one a lost reply made. A bot there before is a refused name, never adopted.
    private func create(_ name: String, on at: UUID) async throws -> Bot {
        let placement = try store.botSpaceArgs(at, space)
        // Read fresh, not from the cache: a bot missing there would read as new.
        let before = Set(try await store.call(at, "list_bots", as: [Bot].self).map(\.id))
        do {
            let args: [String: JSON] = ["name": .string(name), "avatar": avatar.json]
            return try await store.call(at, "create_bot", args.merging(placement) { _, new in new })
        } catch {
            await store.loadBots(at)
            let orphan = (store.bots[at] ?? []).first {
                !before.contains($0.id) && $0.name.lowercased() == name.lowercased() && store.botChat(at, $0).isEmpty
            }
            guard let orphan else { throw error }
            return orphan
        }
    }

    /// The picked agent and model; effort and fast mode as the dock has them, where they apply. The
    /// stance is Auto, never the dock's: a Plan task behind the sheet says nothing about how a bot runs.
    private func startArgs(_ bot: Bot) -> [String: JSON] {
        let model = models.first { $0.id == modelId }
        let asDock = harness == task.harness && modelId == task.modelId
        return [
            "id": .string(bot.id),
            "harness": .string(harness),
            "model": .string(modelId),
            "effort": JSON(model.flatMap { Picks.usableEffort($0, asDock ? task.effort : nil) }),
            "permissionMode": .string(Picks.stanceFor(harness, "auto")),
            "fast": .bool(asDock && task.fast && Picks.offersFast(harness, model)),
            "device": .string(sendingDevice),
        ]
    }
}

/// `swatch()`: `oklch(0.68 0.16 hue)`, a picked face's own colour.
private func swatch(_ hue: Double) -> Color {
    let h = hue * .pi / 180
    let (l, a, b) = (0.68, 0.16 * cos(h), 0.16 * sin(h))
    let l_ = pow(l + 0.3963377774 * a + 0.2158037573 * b, 3)
    let m_ = pow(l - 0.1055613458 * a - 0.0638541728 * b, 3)
    let s_ = pow(l - 0.0894841775 * a - 1.2914855480 * b, 3)
    // Linear sRGB; Color's .sRGBLinear space applies the transfer curve itself.
    let r = 4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_
    let g = -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_
    let bl = -0.0041960863 * l_ - 0.7034186147 * m_ + 1.7076147010 * s_
    return Color(.sRGBLinear, red: max(0, min(1, r)), green: max(0, min(1, g)), blue: max(0, min(1, bl)))
}
