import SwiftUI

/// The flat roster, scoped to the selected space.
struct BotsView: View {
    @Environment(Store.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.dynamicTypeSize) private var typeSize
    @AppStorage("bots.collapsed") private var collapsed = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage("bots.activeSpace") private var storedSpace = ""
    @State private var editing: BotStart?
    /// The bot whose Delete is waiting on its confirm.
    @State private var deleting: BotStart?

    var body: some View {
        let shown = nav.shownIds(store)
        let spaces = store.botSpaceNames
        let space = spaces.contains(storedSpace) ? storedSpace : ""
        let bots = store.allBots.filter { shown.contains($0.server) && $0.bot.isInSpace(space) }
        let showStrip = collapsed && !bots.isEmpty
        ZStack(alignment: .topLeading) {
            rosterList {
                ForEach(bots, id: \.bot.id) { row($0, visible: !showStrip) }
            }
            .botRosterLayer(visible: !showStrip, animation: rosterFade)

            rosterList {
                if !bots.isEmpty { BotIconStrip(bots: bots, active: showStrip) }
            }
            .botRosterLayer(visible: showStrip, animation: rosterFade)
        }
        .overlay {
            if let blocked = ConnectState(store: store, nav: nav) {
                blocked
            } else if bots.isEmpty {
                EmptyScreen(art: RingsArt(symbol: "face.smiling"), title: space.isEmpty ? "No bots yet" : "No bots in this space",
                            message: space.isEmpty ? "A bot keeps a chat, hands work out as tasks and checks things on a schedule." : "Choose All Spaces to see every bot.") {
                    Button { nav.sheet = .newBot } label: { Label("New bot", systemImage: "plus") }
                        .buttonStyle(EmptyCapsuleStyle(kind: .retry))
                        .background(Theme.raised, in: Capsule())
                }
                .padding(.horizontal, 40)
                .padding(.bottom, 80)
                .page()
            }
        }
        .tabBar("Bots")
        .sheet(item: $editing) { BotSheet(editing: ($0.server, $0.bot)) }
        .confirmationDialog("Delete \(deleting?.bot.name ?? "")?", isPresented: Binding(
            get: { deleting != nil }, set: { if !$0 { deleting = nil } }
        ), titleVisibility: .visible, presenting: deleting) { b in
            Button("Delete", role: .destructive) {
                Task {
                    let chat = Set(store.botChat(b.server, b.bot))
                    let gone = if let place = store.cloudBot(of: b.server) {
                        await store.deleteCloudBot(b.server, b.bot, via: place.via)
                    } else {
                        await store.deleteBot(b.server, b.bot)
                    }
                    guard gone else { return Haptic.error() }
                    // Its chat open falls back to the list, as a deleted session does.
                    if case .session(let open)? = nav.paths[.bots]?.last, chat.contains(open) { nav.paths[.bots] = [] }
                }
            }
        } message: { b in
            Text("Its instructions and memory go with it, and its chat is settled."
                + (store.cloudBot(of: b.server) != nil ? " Its Cloud machine and everything on it go too." : ""))
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { collapsed.toggle() } label: {
                    Image(systemName: collapsed ? "chevron.right" : "chevron.down")
                }
                .accessibilityLabel(collapsed ? "Expand Bots" : "Collapse Bots")
                .accessibilityValue(collapsed ? "Collapsed" : "Expanded")
                .accessibilityIdentifier("toggleBots")
            }
            if !spaces.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Picker("Space", selection: Binding(get: { space }, set: { storedSpace = $0 })) {
                            Text("All Spaces").tag("")
                            ForEach(spaces, id: \.self) { Text($0).tag($0) }
                        }
                    } label: {
                        if typeSize.isAccessibilitySize {
                            Image(systemName: "square.stack")
                        } else {
                            Text(space.isEmpty ? "All Spaces" : space)
                                .lineLimit(1)
                        }
                    }
                    .accessibilityLabel(space.isEmpty ? "All Spaces" : space)
                    .accessibilityIdentifier("botSpace")
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                // On with no machine up too: the sheet shows the templates and says what Add needs.
                Button { nav.sheet = .newBot } label: { Image(systemName: "plus") }
                    .accessibilityLabel("New bot")
            }
        }
    }

    private var rosterFade: Animation? {
        reduceMotion ? nil : .easeOut(duration: collapsed ? 0.12 : 0.14)
    }

    private func rosterList<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        List(content: content)
            .listStyle(.plain)
            .listSectionSpacing(0)
            .contentMargins(.top, Theme.Space.s, for: .scrollContent)
            .themedList()
            .refreshable { await store.refresh() }
    }

    /// A bot keeps its full name in every space.
    private func row(_ b: (server: UUID, bot: Bot), visible: Bool) -> some View {
        Button { nav.openBot(b.server, b.bot, in: store) } label: {
            BotListRow(server: b.server, bot: b.bot, chat: store.botChat(b.server, b.bot).last, showsWork: visible)
                .opacity(store.offline(b.server) ? 0.45 : 1)
        }
        .buttonStyle(RowButtonStyle())
        .notifyMenu(store.chatSetting(b.server, store.botChat(b.server, b.bot).last?.id, bot: b.bot.id)) {
            MoveToSpaceMenu(server: b.server, bot: b.bot)
            // The desktop sidebar's Edit… and Delete bot….
            Divider()
            Button("Edit…", systemImage: "pencil") { editing = BotStart(server: b.server, bot: b.bot) }
            Button("Delete bot…", systemImage: "trash", role: .destructive) { deleting = BotStart(server: b.server, bot: b.bot) }
        } row: {
            BotListRow(server: b.server, bot: b.bot, chat: store.botChat(b.server, b.bot).last).environment(store)
        }
        .moveToSpaceActions(store, server: b.server, bot: b.bot)
        .sessionRow(selected: false)
        .accessibilityIdentifier("bot.\(b.bot.name)")
    }


}

private extension View {
    /// Keep the outgoing list visible only for the crossfade. Input switches with the toolbar.
    func botRosterLayer(visible: Bool, animation: Animation?) -> some View {
        opacity(visible ? 1 : 0)
            .animation(animation, value: visible)
            .allowsHitTesting(visible)
            .disabled(!visible)
            .accessibilityHidden(!visible)
    }
}

/// Measures whole targets once, then shares those entries with the names sheet.
private struct BotIconStrip: View {
    @Environment(Store.self) private var store
    @Environment(Nav.self) private var nav
    @ScaledMetric(relativeTo: .caption) private var iconSlot = 48.0
    @State private var width = 0.0
    @State private var showNames = false
    @FocusState private var namesFocused: Bool
    @AccessibilityFocusState private var namesAccessibilityFocused: Bool

    let bots: [(server: UUID, bot: Bot)]
    let active: Bool

    var body: some View {
        let slot = max(48, iconSlot)
        let gap = Theme.Space.s
        let count = max(0, Int((width + gap) / (slot + gap)))
        let shown = Array(bots.enumerated().map { index, row in
            let attention = BotAttention(store, server: row.server, bot: row.bot, chat: store.botChat(row.server, row.bot).last, forStrip: true)
            return (index: index, row: row, attention: attention)
        }.sorted { ($0.attention.stripPriority, $0.index) < ($1.attention.stripPriority, $1.index) }.prefix(count))

        VStack(alignment: .leading, spacing: gap) {
            HStack(spacing: gap) {
                ForEach(shown, id: \.row.bot.id) { entry in
                    Button { nav.openBot(entry.row.server, entry.row.bot, in: store) } label: {
                        BotStripFace(bot: entry.row.bot, attention: entry.attention, slot: slot, active: active)
                            .opacity(store.offline(entry.row.server) ? 0.45 : 1)
                    }
                    .buttonStyle(BotStripPress())
                    .accessibilityLabel(entry.row.bot.name)
                    .accessibilityValue(entry.attention.accessibilityStatus)
                    .accessibilityIdentifier("bot.icon.\(entry.row.bot.name)")
                }
            }
            if !shown.isEmpty {
                Button { showNames = true } label: {
                    Text("Show names")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.text)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                }
                .buttonStyle(BotStripPress(shape: AnyShape(Capsule()), resting: Theme.raised))
                .focused($namesFocused)
                .accessibilityFocused($namesAccessibilityFocused)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
        .padding(.horizontal, 14)
        .sessionRow(selected: false)
        .sheet(isPresented: $showNames, onDismiss: {
            namesFocused = true
            namesAccessibilityFocused = true
        }) {
            VStack(spacing: Theme.Space.s) {
                HStack {
                    Text("Bot names")
                        .font(.title2.weight(.semibold))
                        .accessibilityAddTraits(.isHeader)
                    Spacer()
                    Button("Done") { showNames = false }
                        .font(.body.weight(.semibold))
                        .frame(minWidth: 44, minHeight: 44)
                }
                ScrollView {
                    VStack(alignment: .leading, spacing: Theme.Space.m) {
                        ForEach(shown, id: \.row.bot.id) { entry in
                            HStack(spacing: Theme.Space.m) {
                                BotFace(bot: entry.row.bot, size: 44)
                                    .overlay(alignment: .bottomTrailing) { entry.attention.badge }
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(entry.row.bot.name).font(Theme.Font.headline)
                                    if !entry.attention.accessibilityStatus.isEmpty {
                                        Text(entry.attention.accessibilityStatus)
                                            .font(.subheadline)
                                            .foregroundStyle(Theme.secondary)
                                    }
                                }
                                .fixedSize(horizontal: false, vertical: true)
                            }
                            .opacity(store.offline(entry.row.server) ? 0.45 : 1)
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel(entry.row.bot.name)
                            .accessibilityValue(entry.attention.accessibilityStatus)
                            .accessibilityIdentifier("bot.name.\(entry.row.bot.name)")
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(Theme.Space.l)
            .foregroundStyle(Theme.text)
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
            .presentationBackground(Theme.page)
        }
    }
}

private struct BotStripPress: ButtonStyle {
    var shape: AnyShape = AnyShape(RoundedRectangle(cornerRadius: Theme.Radius.md))
    var resting: Color = .clear

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? Theme.hairline : resting, in: shape)
            .contentShape(shape)
    }
}

private struct BotStripFace: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulse = 0
    let bot: Bot
    let attention: BotAttention
    let slot: CGFloat
    let active: Bool

    var body: some View {
        BotFace(bot: bot, size: 44)
            .overlay(alignment: .bottomTrailing) { attention.badge }
            .frame(width: slot, height: slot)
            .background {
                if active { BotWorkingBar(working: attention.working) }
            }
            .background {
                if !reduceMotion {
                    RoundedRectangle(cornerRadius: Theme.Radius.md)
                        .fill(Theme.hairline)
                        .keyframeAnimator(initialValue: 0.0, trigger: pulse) { view, opacity in
                            view.opacity(opacity)
                        } keyframes: { _ in
                            MoveKeyframe(1.0)
                            LinearKeyframe(0.0, duration: 0.16)
                        }
                }
            }
            .onChange(of: attention.asking || !attention.unread ? 0 : max(1, attention.replies)) { old, new in
                if new > old && !reduceMotion { pulse += 1 }
            }
    }
}

/// Keeps the same avatar-relative position in either roster layout.
struct BotWorkingBar: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @State private var phase = Phase.idle
    let working: Bool

    private enum Phase {
        case idle, steady
        case orbit(since: TimeInterval, opacity: Double, angle: Double)
        case fade(since: TimeInterval, opacity: Double, angle: Double)

        var animates: Bool {
            switch self {
            case .idle, .steady: false
            case .orbit, .fade: true
            }
        }
    }

    var body: some View {
        TimelineView(.animation(paused: reduceMotion || !phase.animates)) { _ in
            let marker = reduceMotion ? (opacity: working ? 1.0 : 0.0, angle: 0.0) : sample(at: ProcessInfo.processInfo.systemUptime)
            Capsule()
                .fill(colorScheme == .dark ? Color(red: 208 / 255, green: 215 / 255, blue: 222 / 255)
                      : Color(red: 65 / 255, green: 73 / 255, blue: 82 / 255))
                .frame(width: 10, height: 2)
                .offset(y: -25)
                .rotationEffect(.degrees(marker.angle))
                .opacity(marker.opacity)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .task(id: [working, reduceMotion]) {
            let now = ProcessInfo.processInfo.systemUptime
            let current = sample(at: now)
            if reduceMotion {
                phase = working ? .steady : .idle
            } else if working {
                phase = .orbit(since: now, opacity: current.opacity, angle: current.angle)
            } else if current.opacity > 0 {
                phase = .fade(since: now, opacity: current.opacity, angle: current.angle)
                try? await Task.sleep(for: .milliseconds(120))
                if !Task.isCancelled { phase = .idle }
            }
        }
    }

    /// Freeze the marker where it was when the turn ended.
    private func sample(at time: TimeInterval) -> (opacity: Double, angle: Double) {
        switch phase {
        case .idle: return (0, 0)
        case .steady: return (1, 0)
        case let .fade(since, opacity, angle):
            return (opacity * (1 - UnitCurve.easeIn.value(at: min(1, (time - since) / 0.12))), angle)
        case let .orbit(since, opacity, angle):
            let elapsed = time - since
            if elapsed < 0.12 {
                return (opacity + (0.78 - opacity) * UnitCurve.easeOut.value(at: elapsed / 0.12), angle)
            }
            let degrees = angle + (elapsed - 0.12) * 90
            return (0.78, degrees.truncatingRemainder(dividingBy: 360))
        }
    }
}

/// An iPad sidebar's bot: its chat as the tab's root, or its first page before it has one.
struct BotTabRoot: View {
    @Environment(Store.self) private var store
    @Environment(Nav.self) private var nav
    let ref: String

    var body: some View {
        if let b = store.botRef(ref) {
            if let chat = store.botChat(b.server, b.bot).last {
                TranscriptView(key: chat).id(chat)
            } else {
                // The start lists the new chat at once, so the branch above takes over: pushing it too stacked it twice.
                BotStartView(server: b.server, bot: b.bot) { _ in }
            }
        } else {
            EmptyState(title: "Bot not found", message: "Its machine may be off or out of reach.") {
                Image(systemName: "questionmark.circle").font(.largeTitle).foregroundStyle(Theme.tertiary)
            }
            .page()
        }
    }
}
