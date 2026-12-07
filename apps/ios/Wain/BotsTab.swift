import SwiftUI

/// The flat roster, scoped to the selected space.
struct BotsView: View {
    @Environment(Store.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.dynamicTypeSize) private var typeSize
    @AppStorage("bots.collapsed") private var collapsed = false
    @ScaledMetric(relativeTo: .caption) private var iconSlot = 48.0
    @AppStorage("bots.activeSpace") private var storedSpace = ""
    @State private var editing: BotStart?
    /// The bot whose Delete is waiting on its confirm.
    @State private var deleting: BotStart?

    var body: some View {
        let shown = nav.shownIds(store)
        let spaces = store.botSpaceNames
        let space = spaces.contains(storedSpace) ? storedSpace : ""
        let bots = store.allBots.filter { shown.contains($0.server) && $0.bot.isInSpace(space) }
        List {
            if collapsed && !bots.isEmpty {
                iconStrip(bots)
            } else {
                ForEach(bots, id: \.bot.id) { row($0) }
            }
        }
        .listStyle(.plain)
        .listSectionSpacing(0)
        .contentMargins(.top, Theme.Space.s, for: .scrollContent)
        .themedList()
        .refreshable { await store.refresh() }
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

    /// The row measures the list's content width after its insets.
    private func iconStrip(_ bots: [(server: UUID, bot: Bot)]) -> some View {
        let slot = max(48, iconSlot)
        let gap = Theme.Space.s
        let ranked = bots.enumerated().map { index, row in
            let attention = BotAttention(store, server: row.server, bot: row.bot, chat: store.botChat(row.server, row.bot).last)
            return (index: index, row: row, attention: attention)
        }.sorted { ($0.attention.priority, $0.index) < ($1.attention.priority, $1.index) }
        return GeometryReader { geometry in
            let count = max(0, Int((geometry.size.width + gap) / (slot + gap)))
            HStack(spacing: gap) {
                ForEach(Array(ranked.prefix(count)), id: \.row.bot.id) { entry in
                    Button { nav.openBot(entry.row.server, entry.row.bot, in: store) } label: {
                        BotFace(bot: entry.row.bot, size: 44)
                            .overlay(alignment: .bottomTrailing) { entry.attention.badge }
                            .frame(width: slot, height: slot)
                            .contentShape(.rect)
                            .opacity(store.offline(entry.row.server) ? 0.45 : 1)
                    }
                    .buttonStyle(RowButtonStyle())
                    .accessibilityLabel(entry.row.bot.name)
                    .accessibilityValue(entry.attention.accessibilityStatus)
                    .accessibilityIdentifier("bot.icon.\(entry.row.bot.name)")
                }
            }
        }
        .frame(height: slot)
        .padding(.horizontal, 14)
        .sessionRow(selected: false)
    }

    /// A bot keeps its full name in every space.
    private func row(_ b: (server: UUID, bot: Bot)) -> some View {
        Button { nav.openBot(b.server, b.bot, in: store) } label: {
            BotListRow(server: b.server, bot: b.bot, chat: store.botChat(b.server, b.bot).last)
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
