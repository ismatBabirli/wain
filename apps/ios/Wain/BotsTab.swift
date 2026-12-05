import SwiftUI

/// Every bot on the shown machines, one row each, its state on its face. With no
/// groups: waiting, then unread, then working, then the rest; within each the desktop's
/// order, then newest activity first. With groups (#196): the desktop's sidebar, the
/// ungrouped bots first, then each group under a header that collapses on this phone
/// and stays pinned while its bots scroll by, all in the desktop's order.
struct BotsView: View {
    @Environment(Store.self) private var store
    @Environment(Nav.self) private var nav
    @AppStorage(BotFolds.key) private var foldsRaw = ""
    @State private var editing: BotStart?
    /// The bot whose Delete is waiting on its confirm.
    @State private var deleting: BotStart?

    var body: some View {
        let shown = nav.shownIds(store)
        let bots = store.allBots.filter { shown.contains($0.server) }
        let list = bots.map(fact)
        let facts = Dictionary(list.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let sections = botSections(bots) { $0.bot.group }
        let grouped = sections.contains { $0.key != nil }
        let folds = BotFolds.parse(foldsRaw)
        List {
            if grouped {
                ForEach(sections, id: \.key) { section in
                    if let key = section.key, let name = section.name {
                        let collapsed = folds.contains(key)
                        Section {
                            if !collapsed {
                                let names = shortNames(section.items.map(\.bot.name), group: name)
                                ForEach(Array(section.items.enumerated()), id: \.element.bot.id) { i, b in row(b, label: names[i]) }
                            }
                        } header: {
                            BotGroupHeader(name: name, collapsed: collapsed,
                                           rollUp: BotRollUp(section.items.compactMap { facts[ref($0)] }),
                                           toggle: { fold(key, !collapsed) },
                                           rename: { rename(section) }, ungroup: { ungroup(section) })
                                .listRowInsets(EdgeInsets())
                        }
                    } else {
                        Section { ForEach(section.items, id: \.bot.id) { row($0) } }
                    }
                }
            } else {
                let byRef = Dictionary(bots.map { (ref($0), $0) }, uniquingKeysWith: { a, _ in a })
                ForEach(botOrder(list).compactMap { byRef[$0] }, id: \.bot.id) { row($0) }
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
                EmptyScreen(art: RingsArt(symbol: "face.smiling"), title: "No bots yet",
                            message: "A bot keeps a chat, hands work out as tasks and checks things on a schedule.") {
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
                // On with no machine up too: the sheet shows the templates and says what Add needs.
                Button { nav.sheet = .newBot } label: { Image(systemName: "plus") }
                    .accessibilityLabel("New bot")
            }
        }
    }

    /// One bot's row; `label` is its short name inside a group.
    private func row(_ b: (server: UUID, bot: Bot), label: String? = nil) -> some View {
        Button { nav.openBot(b.server, b.bot, in: store) } label: {
            BotListRow(server: b.server, bot: b.bot, chat: store.botChat(b.server, b.bot).last, label: label)
                .opacity(store.offline(b.server) ? 0.45 : 1)
        }
        .buttonStyle(RowButtonStyle())
        .notifyMenu(store.chatSetting(b.server, store.botChat(b.server, b.bot).last?.id, bot: b.bot.id)) {
            MoveToGroupMenu(server: b.server, bot: b.bot)
            // The desktop sidebar's Edit… and Delete bot….
            Divider()
            Button("Edit…", systemImage: "pencil") { editing = BotStart(server: b.server, bot: b.bot) }
            Button("Delete bot…", systemImage: "trash", role: .destructive) { deleting = BotStart(server: b.server, bot: b.bot) }
        } row: {
            BotListRow(server: b.server, bot: b.bot, chat: store.botChat(b.server, b.bot).last, label: label).environment(store)
        }
        .moveToGroupActions(store, nav, server: b.server, bot: b.bot)
        .sessionRow(selected: false)
        .accessibilityIdentifier("bot.\(b.bot.name)")
    }

    private func fact(_ b: (server: UUID, bot: Bot)) -> BotFact {
        let chat = store.botChat(b.server, b.bot).last
        let item = chat.flatMap { store.items[$0] }
        let waiting = (chat.map(store.isAsking) ?? false) || !store.hiddenAsks(store.botTasks(store.botChat(b.server, b.bot))).isEmpty
        return BotFact(id: ref(b), waiting: waiting, unread: item?.status == "completed", working: item?.busy == true,
                       active: item.flatMap { parseDate($0.modified) }, order: b.bot.order)
    }

    private func fold(_ key: String, _ collapsed: Bool) {
        withAnimation(Theme.motion) { foldsRaw = BotFolds.with(foldsRaw, key, collapsed: collapsed) }
    }

    /// Every live bot in the group, on every machine, as the desktop's rename names them.
    private func members(_ key: String) -> [(server: UUID, bot: Bot)] { store.allBots.filter { groupKey($0.bot.group) == key } }

    private func rename(_ section: BotSection<(server: UUID, bot: Bot)>) {
        guard let key = section.key, let name = section.name else { return }
        nav.groupPrompt = GroupPrompt(title: "Rename group", action: "Save", name: name, groups: store.botGroupNames, own: key) { next in
            // The collapse rides the new name, as the group does.
            if let to = groupKey(next), to != key, BotFolds.parse(foldsRaw).contains(key) {
                foldsRaw = BotFolds.with(BotFolds.with(foldsRaw, key, collapsed: false), to, collapsed: true)
            }
            Task { await store.setBotGroup(members(key), next) }
        }
    }

    private func ungroup(_ section: BotSection<(server: UUID, bot: Bot)>) {
        guard let key = section.key else { return }
        foldsRaw = BotFolds.with(foldsRaw, key, collapsed: false)
        Task { await store.setBotGroup(members(key), nil) }
    }

    private func ref(_ b: (server: UUID, bot: Bot)) -> String { "\(b.server.uuidString)/\(b.bot.id)" }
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
