import SwiftUI

/// A card on New bot's sheet (#202): the desktop's `BOT_TEMPLATES` (botTemplates.ts), in its
/// order and words. The bot itself is made from the server's own copy (`templates.rs`).
struct BotTemplate: Identifiable {
    let id: String
    let name: String
    let blurb: String
    let avatar: BotAvatar
}

let botTemplates = [
    BotTemplate(id: "designer", name: "Designer", blurb: "Map flows, review designs, and refine prototypes.",
                avatar: BotAvatar(shape: "round", hue: 80)),
    BotTemplate(id: "senior-software-engineer", name: "Senior Software Engineer",
                blurb: "Investigate bugs, test fixes, and review code.", avatar: BotAvatar(shape: "boxy", hue: 295)),
    BotTemplate(id: "product-manager", name: "Product Manager", blurb: "Set priorities, draft specs, and synthesize feedback.",
                avatar: BotAvatar(shape: "organic", hue: 145)),
]

extension Store {
    /// Where Add makes a bot: the machine of the bot made last, on any device, while it is
    /// connected; else the first one connected. Wain Bot is left out, since every Mac makes its own.
    nonisolated static func templateMachine(_ bots: [(server: UUID, bot: Bot)], connected: [UUID]) -> UUID? {
        let made = { (b: (server: UUID, bot: Bot)) in b.bot.created.flatMap(parseDate) ?? .distantPast }
        let newest = bots.filter { $0.bot.welcome == nil }.max { made($0) < made($1) }
        if let server = newest?.server, connected.contains(server) { return server }
        return connected.first
    }

    /// Why Add cannot make a bot on `server`, or nil where it can. One from before templates
    /// would answer `unknown command`.
    func templatesBlocked(_ server: UUID?) -> String? {
        guard let server else { return "Connect a machine to add a bot" }
        return connection(server)?.welcome?.botTemplates == nil ? "\(name(of: server)) needs a Wain update to add template bots." : nil
    }
}

/// New bot (#202): the three templates, each made at once by Add on the machine named above
/// them, and Start from scratch, the blank-bot form. The bot made opens once the sheet is gone.
struct TemplateSheet: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    let scratch: () -> Void
    let machines: () -> Void
    let added: (UUID, Bot) -> Void

    @State private var space = ""
    @State private var picked: UUID?
    /// The template whose Add is out, which holds every other control.
    @State private var adding: String?
    @State private var error: String?
    @State private var height: CGFloat = 500
    /// Cloud picked (#258): who pays and how big. Nil adds the bot on `target`.
    @State private var cloud: BotCloudPick?
    @State private var step: CloudBotStep?

    /// A Cloud machine is a task's or a bot's own, never one to add a bot to.
    private var connected: [Server] {
        store.machines.filter { store.serverState[$0.id] == .connected && store.cloudMachine(of: $0.id) == nil }
    }
    private var target: UUID? {
        connected.first { $0.id == picked }?.id ?? Store.templateMachine(store.allBots, connected: connected.map(\.id))
    }
    private var offersCloud: CloudState? { CloudBotText.shown(store.cloud.state) ? store.cloud.state : nil }
    private var blocked: String? { cloud == nil ? store.templatesBlocked(target) : nil }

    var body: some View {
        ScrollView {
            VStack(spacing: Theme.Space.xs) {
                header
                machine.padding(.horizontal, Theme.Space.l)
                BotSpacePicker(selection: $space, allowed: cloud != nil || target.map(store.botSpacesOn) == true)
                    .disabled(adding != nil)
                    .padding(.horizontal, Theme.Space.l)
                VStack(spacing: 0) {
                    ForEach(botTemplates) { t in
                        row(t)
                        if t.id != botTemplates.last?.id { Rectangle().fill(Theme.hairline).frame(height: 1) }
                    }
                }
                .padding(.horizontal, Theme.Space.l)
                if let step, adding != nil {
                    Text(words(step)).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20)
                }
                if let error {
                    Text(sentence(error)).font(Theme.Font.footnote).foregroundStyle(Theme.destructive)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20)
                }
                Button("Start from scratch", action: scratch)
                    .font(TypeStyle(15, 22, .semibold, .subheadline))
                    .foregroundStyle(target == nil || adding != nil ? Theme.tertiary : Theme.text)
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .contentShape(.rect)
                    .buttonStyle(.plain)
                    .disabled(target == nil || adding != nil)
            }
            .padding(.bottom, Theme.Space.s)
            .onGeometryChange(for: CGFloat.self, of: \.size.height) { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        // Fitted to the cards; past the screen's height iOS holds it at full and the list scrolls.
        .presentationDetents([.height(height)])
        .presentationDragIndicator(.visible)
        .presentationBackground(Theme.card)
        .interactiveDismissDisabled(adding != nil)
        .task { await store.cloud.refresh(store, repo: nil) }
    }

    /// The desktop's start steps, said while Add is out on Cloud.
    private func words(_ step: CloudBotStep) -> String {
        let name = botTemplates.first { $0.id == adding }?.name ?? "the bot"
        switch step {
        case .machine: return "Making \(name)'s machine"
        case .copy: return "Copying its instructions and memory"
        case .agent: return "Starting \(name)"
        }
    }

    private var header: some View {
        ZStack {
            Text("New bot").font(Theme.Font.headline).foregroundStyle(Theme.text)
                .accessibilityAddTraits(.isHeader)
            HStack {
                Button("Close") { dismiss() }
                    .font(TypeStyle(16, 22, .medium, .body))
                    .foregroundStyle(Theme.secondary)
                    .buttonStyle(.plain)
                    .disabled(adding != nil)
                Spacer()
            }
        }
        .frame(minHeight: 52)
        .padding(.horizontal, Theme.Space.l)
        .padding(.top, 18)
    }

    /// The machine Add makes the bot on: a menu while two or more are up, else said, with why
    /// Add is off where it is.
    @ViewBuilder private var machine: some View {
        let switchable = (connected.count > 1 || offersCloud != nil) && adding == nil
        let words = cloud.map { CloudBotText.on($0, offersCloud?.sizes ?? []) } ?? blocked ?? "On \(target.map(store.name(of:)) ?? "")"
        let line = HStack(spacing: 10) {
            if cloud != nil {
                Image(systemName: "cloud").font(.system(size: 15, weight: .medium)).foregroundStyle(Theme.secondary)
                    .frame(width: 20, height: 20)
            } else {
                ServerIcon().frame(width: 18, height: 18).foregroundStyle(Theme.secondary)
            }
            Text(words)
                .font(TypeStyle(14, 20, .medium, .subheadline))
                .foregroundStyle(Theme.text)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
            if switchable { Image(systemName: "chevron.down").font(.footnote.weight(.semibold)).foregroundStyle(Theme.text) }
        }
        .padding(.horizontal, Theme.Space.m)
        .padding(.vertical, Theme.Space.xs)
        .frame(minHeight: 48)
        .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.lg, style: .continuous))
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            if switchable {
                Menu { machineItems } label: { line }
                .accessibilityLabel("Machine")
                .accessibilityValue(words)
            } else {
                line.accessibilityElement(children: .combine)
            }
            if target == nil && cloud == nil {
                Button("Open Machines", action: machines)
                    .font(TypeStyle(14, 20, .semibold, .subheadline))
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, Theme.Space.m)
                    .frame(minHeight: 44)
                    .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.md, style: .continuous))
                    .buttonStyle(.plain)
            }
        }
    }

    /// The machines up, then Cloud with its organization and size once picked. An org that
    /// can't pay, and a size past its plan, are listed greyed with why.
    @ViewBuilder private var machineItems: some View {
        ForEach(connected) { s in
            Button { cloud = nil; picked = s.id } label: {
                if cloud == nil && s.id == target { Label(s.name, systemImage: "checkmark") } else { Text(s.name) }
            }
        }
        if let state = offersCloud {
            if let first = CloudBotText.pick(state) {
                Button { if cloud == nil { cloud = first } } label: {
                    if cloud != nil { Label("Cloud", systemImage: "checkmark") } else { Text("Cloud") }
                }
            } else {
                Button {} label: { Text("Cloud"); Text("Bots on Cloud need Plus or Pro") }.disabled(true)
            }
            if let pick = cloud {
                Menu("Organization") {
                    ForEach(state.orgs ?? []) { org in
                        if let why = CloudBotText.refusal(org) {
                            Button {} label: { Text(org.name); Text(why) }.disabled(true)
                        } else {
                            Button { cloud = BotCloudPick(org: org, size: CloudBotText.startSize(state, org)) } label: {
                                if org.id == pick.org.id { Label(org.name, systemImage: "checkmark") } else { Text(org.name) }
                            }
                        }
                    }
                }
                Menu("Size") {
                    ForEach(state.sizes ?? []) { size in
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
    }

    /// A template's card: its face, name and line, and Add, which drops under the line at the
    /// accessibility sizes so neither is cut. VoiceOver reads it as one item with Add as its action.
    private func row(_ t: BotTemplate) -> some View {
        layout(t)
            .padding(.vertical, 10)
            .padding(.horizontal, Theme.Space.xs)
            .frame(minHeight: 86)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(t.name). \(t.blurb)")
            .accessibilityValue(adding == t.id ? "Adding" : "")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { Task { await add(t) } }
            .accessibilityAction(named: "Add \(t.name)") { Task { await add(t) } }
            .accessibilityIdentifier("template.\(t.id)")
    }

    @ViewBuilder private func layout(_ t: BotTemplate) -> some View {
        if typeSize.isAccessibilitySize {
            HStack(alignment: .top, spacing: 10) {
                BotFace(seed: t.id, avatar: t.avatar, size: 32)
                VStack(alignment: .trailing, spacing: Theme.Space.s) {
                    copy(t)
                    addButton(t)
                }
            }
        } else {
            HStack(spacing: 10) {
                BotFace(seed: t.id, avatar: t.avatar, size: 46)
                copy(t)
                addButton(t)
            }
        }
    }

    private func copy(_ t: BotTemplate) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(t.name).font(TypeStyle(16, 21, .semibold, .body)).foregroundStyle(Theme.text)
            Text(t.blurb).font(TypeStyle(14, 19, .regular, .subheadline)).foregroundStyle(Theme.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func addButton(_ t: BotTemplate) -> some View {
        let ready = adding == nil && blocked == nil
        return Button { Task { await add(t) } } label: {
            Text(adding == t.id ? "Adding…" : "Add")
                .font(TypeStyle(14, 20, .semibold, .subheadline))
                .foregroundStyle(ready || adding == t.id ? Theme.text : Theme.tertiary)
                .padding(.horizontal, Theme.Space.m)
                .frame(minWidth: 54, minHeight: 44)
                .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.xl, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(!ready)
    }

    private func add(_ t: BotTemplate) async {
        if let pick = cloud { return await addOnCloud(t, pick) }
        guard adding == nil, blocked == nil, let at = target else { return }
        adding = t.id
        error = nil
        defer { adding = nil }
        do {
            let made = try await make(t, on: at)
            await store.loadBots(at)
            // The listed copy: only `list_bots` words the greeting the chat opens on.
            let bot = store.bots[at]?.first { $0.id == made.id } ?? made
            // A `wain-serve` has no key to count it with; the Mac's own server counts what it makes.
            if store.connection(at)?.welcome?.isApp != true { Analytics.botCreated(template: t.id) }
            Haptic.success()
            dismiss()
            added(at, bot)
        } catch {
            self.error = error.localizedDescription
            Haptic.error()
        }
    }

    /// The template's bot on its own Cloud machine; its chat starts with its first message.
    private func addOnCloud(_ t: BotTemplate, _ pick: BotCloudPick) async {
        guard adding == nil else { return }
        adding = t.id
        error = nil
        defer { adding = nil; step = nil }
        do {
            let made = try await store.startCloudBot(name: t.name, avatar: t.avatar, pick: pick, template: t.id, space: space) { step = $0 }
            let bot = store.bots[made.server]?.first { $0.id == made.bot.id } ?? made.bot
            Analytics.botCreated(template: t.id)
            Haptic.success()
            dismiss()
            added(made.server, bot)
        } catch {
            self.error = error.localizedDescription
            Haptic.error()
        }
    }

    /// `create_template_bot`, and where it fails, a bot from this template with no chat that
    /// appeared during the call: one a lost reply made, opened rather than made twice.
    private func make(_ t: BotTemplate, on at: UUID) async throws -> Bot {
        let placement = try store.botSpaceArgs(at, space)
        // Read fresh, not from the cache: a bot missing there would read as new.
        let before = Set(try await store.call(at, "list_bots", as: [Bot].self).map(\.id))
        do {
            let args: [String: JSON] = ["template": .string(t.id), "device": .string(sendingDevice)]
            return try await store.call(at, "create_template_bot", args.merging(placement) { _, new in new })
        } catch {
            await store.loadBots(at)
            let orphan = (store.bots[at] ?? []).first {
                !before.contains($0.id) && $0.template == t.id && store.botChat(at, $0).isEmpty
            }
            guard let orphan else { throw error }
            return orphan
        }
    }
}
