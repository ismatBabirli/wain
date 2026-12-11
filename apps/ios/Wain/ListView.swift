import SwiftUI
import ThinkingOrbs

/// Which sessions the list shows: the live ones, saved drafts, or settled ones.
enum ListMode { case live, drafts, settled }

/// A page opened over the list from its top bar.
enum ListPage: Identifiable { case pulls, issues; var id: Self { self } }

/// A task saved for later, as `drafts.json` holds it. Only what a row draws.
struct DraftItem: Decodable, Identifiable {
    let id: String
    let prompt: String
    let projectPath: String?
    let created: String?
    let harness: String?
    let model: String?
    let effort: String?
    let permissionMode: String?
    let fast: Bool?
    let useWorktree: Bool?
    /// Where the worktree starts: a picked branch, or `wain draft new --base`'s.
    let base: String?

    var title: String { prompt.split(whereSeparator: \.isNewline).first.map(String.init) ?? prompt }
    var project: String? { projectPath.map { ($0 as NSString).lastPathComponent } }
}

struct SessionList: View {
    @Environment(Store.self) private var store
    @Environment(NewTask.self) private var task
    @Environment(Nav.self) private var nav
    /// An iPad sidebar's project: the list held to it, with no strip.
    var only: String? = nil
    @State private var project: String?
    @State private var mode = ListMode.live
    @State private var drafts: [(server: UUID, draft: DraftItem)] = []
    @State private var shown = Self.pageSize
    /// The pull requests or issues page, opened over the list.
    @State private var listPage: ListPage?
    /// The row whose Delete is waiting on its confirm.
    @State private var deleting: ListRow?
    /// Project headers' frames, for judging where a dragged header lands (#453).
    @State private var headerFrames: [String: CGRect] = [:]
    @State private var dragKey: String?
    @State private var dragDy: CGFloat = 0
    @State private var dragTargetKey: String?
    @State private var dragAfter = false
    /// The group being renamed, and the name in the field.
    @State private var renaming: SessionGroupRun?
    @State private var renameText = ""

    private static let pageSize = 40

    /// The row on top of this tab's stack, which the list draws as the open one.
    private var selection: Binding<SessionKey?> {
        Binding(get: { if case .session(let k)? = nav.paths[nav.tab]?.first { k } else { nil } },
                set: { key in if let key { nav.open(.session(key)) } })
    }

    /// The groups cut to their first `limit` visible rows, a nest never split
    /// across the cut. A collapsed group's rows are not visible, so they do
    /// not spend the page.
    private func page(_ groups: [SessionGroupRun], _ limit: Int, relaxed: Bool) -> [SessionGroupRun] {
        var left = limit
        var out: [SessionGroupRun] = []
        for group in groups {
            var g = group
            let visible = relaxed || !group.collapsed
            if visible {
                if left <= 0 { break }
                var end = min(left, group.rows.count)
                while end < group.rows.count && group.rows[end].depth > 0 { end += 1 }
                g.rows = Array(group.rows[..<end])
                left -= end
            }
            out.append(g)
        }
        return out
    }

    /// Where a dragged header (#453) would land: beside the header its middle
    /// has crossed, judged on the frames measured at rest.
    private func dragPlace(_ key: String, translation: CGFloat, movable: [String]) {
        guard let mine = headerFrames[key] else { return }
        let mid = mine.midY + translation
        // Only currently visible movable headers are destinations: a frame
        // measured under another filter must not receive the drop.
        let others = headerFrames.filter { $0.key != key && movable.contains($0.key) }.sorted { $0.value.midY < $1.value.midY }
        let past = others.filter { mid > $0.value.midY }
        if past.count >= others.count, let last = others.last {
            dragTargetKey = last.key; dragAfter = true
        } else if past.count < others.count {
            dragTargetKey = others[past.count].key; dragAfter = false
        }
    }

    var body: some View {
        let machines = nav.shownIds(store)
        // One entry per name: the same repo on two machines is one project here.
        var seen = Set<String>()
        let names = nav.shown(store).flatMap { store.projects[$0.id] ?? [] }.map(\.name).filter { seen.insert($0).inserted }
        // A picked project that left the list narrows nothing.
        let filter = only ?? (names.contains { $0 == project } ? project : nil)
        let all = mode == .drafts ? [] : store.runs(project: filter, settled: mode == .settled, servers: machines)
        var seenKeys = Set<String>()
        let visibleKeys = all.compactMap { $0.attached && seenKeys.insert($0.key).inserted ? $0.key : nil }
        // A picked filter relaxes every group open, as on the desktop (#453).
        let relaxed = filter != nil
        let visibleCount = { (g: SessionGroupRun) in (relaxed || !g.collapsed) ? g.rows.count : 0 }
        // Paged: only the first `shown` visible rows are drawn, more as the last one comes on screen.
        let runs = page(all, shown, relaxed: relaxed)
        let more = runs.reduce(0) { $0 + visibleCount($1) } < all.reduce(0) { $0 + visibleCount($1) }
        // Nested where its parent is listed anywhere: a pinned child draws at depth 0 still holding the link.
        let listed = Set(all.flatMap { $0.rows.map(\.key) })
        let blank = mode == .live && runs.isEmpty
        // A picked filter keeps its strip, or there would be no way back to All.
        let strip = only == nil && names.count > 1 && (filter != nil || !(mode == .drafts ? drafts.isEmpty : all.isEmpty))
        List(selection: selection) {
            // Quiet about reconnects, never about a read that failed or a server waiting on the reader.
            ForEach(nav.shown(store).filter { s in store.health(s.id).map { store.serverState[s.id] == .connected || $0.needsYou } ?? false }) { s in
                if let health = store.health(s.id) {
                    HealthBanner(health: health,
                                 retry: { Task { await store.retry(s.id) } },
                                 fix: { nav.sheet = .settings(server: s.id) })
                        .bannerRow()
                }
            }
            if strip {
                ProjectStrip(names: names, picked: filter) { project = $0 }
                    .padding(.bottom, Theme.Space.m)
                    .listRowInsets(EdgeInsets())
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                    .selectionDisabled()
            }
            if mode == .drafts {
                draftRows(filter)
            } else if runs.isEmpty && mode == .settled {
                Text("Nothing settled.").font(Theme.Font.subhead).foregroundStyle(Theme.tertiary)
                    .padding(.leading, 14).frame(height: 44, alignment: .leading)
                    .plainRow()
            }
            // One block per project group (#453): the header stays put while
            // its rows hide, and the gap between blocks is the break.
            ForEach(Array(runs.enumerated()), id: \.element.key) { i, run in
                if i > 0 { Color.clear.frame(height: Theme.Space.l).plainRow() }
                let folded = run.collapsed && !relaxed
                let full = all.first { $0.key == run.key } ?? run
                let waiting = full.rows.filter { store.isAsking($0.key) }.count
                let unread = full.rows.filter { $0.item.status == "completed" }.count
                if dragTargetKey == run.key, dragKey != nil, !dragAfter {
                    insertionLine
                }
                if run.key == "pinned" {
                    // In line with the titles: the rows' 6pt inset and 14pt rail, past this row's own 16.
                    Text("Pinned").font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                        .padding(.leading, Theme.Space.xs).padding(.bottom, Theme.Space.xs)
                        .plainRow()
                } else {
                    groupHeader(run, folded: folded, waiting: waiting, unread: unread, machines: machines, visibleKeys: visibleKeys)
                }
                if dragTargetKey == run.key, dragKey != nil, dragAfter {
                    insertionLine
                }
                if !folded {
                ForEach(Array(run.rows.enumerated()), id: \.element.id) { j, row in
                    // Set aside fades as the desktop sidebar's does, back to full once it is the open one.
                    SessionRow(key: row.key, item: row.item, lines: elbows(run.rows, j),
                               muted: row.aside && selection.wrappedValue != row.key)
                        .accessibilityAddTraits(.isButton)
                        .accessibilityAction { nav.open(.session(row.key)) }
                        .tag(row.key)
                        .sessionRow(selected: selection.wrappedValue == row.key)
                        .notifyMenu(store.chatSetting(row.key.server, row.key.id)) {
                            RowMenu(row: row, aside: row.aside || row.item.aside == true,
                                    inheritsPin: run.key == "pinned" && row.depth > 0 && row.item.pinned != true,
                                    nested: row.item.parentSessionId.map { listed.contains(SessionKey(server: row.key.server, id: $0)) } ?? false,
                                    opened: { nav.open(.session($0)) }, delete: { deleting = row })
                        } row: {
                            SessionRow(key: row.key, item: row.item, lines: []).environment(store)
                        }
                    if mode == .live, let ask = store.cards(row.key).first {
                        AskCard(key: row.key, event: ask)
                            .padding(EdgeInsets(top: 2, leading: 14, bottom: Theme.Space.m, trailing: Theme.Space.m))
                            .listRowInsets(EdgeInsets(top: 0, leading: 6, bottom: 0, trailing: 8))
                            .listRowSeparator(.hidden)
                            .listRowBackground(Color.clear)
                            .selectionDisabled()
                    }
                }
                }
            }
            if more {
                // Comes on screen as the reader nears the end, and draws the next page.
                Color.clear.frame(height: 1).plainRow()
                    .onAppear { shown += Self.pageSize }
            }
        }
        .listStyle(.plain)
        // With a hardware keyboard a tap focused the row, and its focus ring drew a white box round it.
        .focusable(false)
        .contentMargins(.top, Theme.Space.m, for: .scrollContent)
        // The breaks between runs are 16pt, under the 44pt a list row otherwise takes.
        .environment(\.defaultMinListRowHeight, 1)
        .themedList()
        .animation(Theme.motion, value: runs.map { $0.rows.map(\.id) })
        .refreshable {
            await store.refresh()
            // Both, whatever the view: a failed read hides a button, and this is the way to retry it.
            await loadDrafts()
            await store.loadSettled()
        }
        .overlay {
            if let blocked = ConnectState(store: store, nav: nav) { blocked } else if blank { empty(filter) }
        }
        // A new view or filter starts on its first page.
        .onChange(of: "\(mode)\(filter ?? "")") { shown = Self.pageSize }
        .page()
        .tabBar(only ?? title) {
            Menu {
                Picker("View", selection: $mode) {
                    Label("Live", systemImage: "circle.fill").tag(ListMode.live)
                    Label("Drafts", systemImage: "circle.dashed").tag(ListMode.drafts)
                    Label("Settled", systemImage: "checkmark").tag(ListMode.settled)
                }
            } label: {
                HStack(spacing: 6) {
                    Text(only ?? title)
                    Image(systemName: "chevron.down").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.secondary)
                }
                .foregroundStyle(Theme.text)
            }
            .accessibilityIdentifier("viewMenu")
        }
        .toolbar { header }
        // Its own stack in a sheet, so a page's own pushes never tangle with the tab's.
        .sheet(item: $listPage) { p in
            NavigationStack {
                switch p {
                case .pulls: PullsView()
                case .issues: IssuesView()
                }
            }
            .presentationBackground(Theme.page)
        }
        // Renaming a group is a display label only (#453); clearing the field
        // restores the folder name.
        .alert("Rename group", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Name", text: $renameText)
            Button("Save") {
                let name = renameText.trimmingCharacters(in: .whitespaces)
                if let g = renaming {
                    Task { await store.renameProjectGroup(g.key, name: name.isEmpty ? nil : name, servers: nav.shownIds(store)) }
                }
                renaming = nil
            }
            Button("Cancel", role: .cancel) { renaming = nil }
        } message: {
            Text("A display label only. Clearing it restores the folder name.")
        }
        // Confirmed apart from the menu, which closes on any pick: the desktop asks in place.
        .confirmationDialog("Delete \u{201C}\(deleting?.item.title ?? "")\u{201D}?", isPresented: Binding(
            get: { deleting != nil }, set: { if !$0 { deleting = nil } }
        ), titleVisibility: .visible, presenting: deleting) { row in
            Button("Delete", role: .destructive) {
                Task {
                    guard await store.delete(row.key) else { return Haptic.error() }
                    // Deleting the open one falls back to the list, never a neighbour: the desktop's rule.
                    if selection.wrappedValue == row.key { nav.paths[nav.tab] = [] }
                }
            }
        } message: { _ in
            Text("Its conversation goes for good.")
        }
        // What a sleep stopped (#396), said once where the reader slept it.
        .alert("Session asleep", isPresented: Binding(
            get: { store.sleepNote != nil }, set: { if !$0 { store.sleepNote = nil } }
        )) {
            Button("OK") { store.sleepNote = nil }
        } message: {
            Text(store.sleepNote ?? "")
        }
        // What sleep would stop, asked before anything is interrupted (#396).
        .alert("Sleep this session?", isPresented: Binding(
            get: { store.sleepAsk != nil }, set: { if !$0 { store.sleepAsk = nil } }
        )) {
            Button("Keep awake", role: .cancel) { store.sleepAsk = nil }
            Button("Sleep anyway", role: .destructive) {
                let ask = store.sleepAsk
                store.sleepAsk = nil
                if let ask { Task { await store.sleep(ask.key, confirmedToken: ask.token) } }
            }
        } message: {
            Text((store.sleepAsk?.blocked ?? []).joined(separator: "\n"))
        }
        // Again once a server comes up: a view opened before it connected read nothing from it.
        // Drafts and settled are read whatever the view, and an empty live list counts what was settled today.
        .task(id: "\(mode) \(store.live.filter { store.serverState[$0.id] == .connected }.count) \(store.draftsRevision)") {
            await loadDrafts()
            await store.loadSettled()
        }
    }

    private var title: String {
        switch mode {
        case .live: "Tasks"
        case .drafts: "Drafts"
        case .settled: "Settled"
        }
    }

    /// The desktop's two pages and New task on the right. The pages show whenever
    /// a machine is on, up or not: both draw their kept lists while one reconnects.
    @ToolbarContentBuilder private var header: some ToolbarContent {
        if !store.machines.isEmpty {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button { listPage = .pulls } label: { Image(systemName: "arrow.triangle.pull") }
                    .accessibilityLabel("Pull requests")
                Button { listPage = .issues } label: { Image(systemName: "smallcircle.circle") }
                    .accessibilityLabel("Issues")
            }
        }
        if #available(iOS 26.0, *) {
            ToolbarSpacer(.fixed, placement: .topBarTrailing)
        }
        ToolbarItem(placement: .topBarTrailing) { ComposeButton() }
    }

    @ViewBuilder private func draftRows(_ filter: String?) -> some View {
        let shown = drafts.filter { (filter == nil || $0.draft.project == filter) && nav.shownIds(store).contains($0.server) }
        if shown.isEmpty {
            Text("No drafts.").font(Theme.Font.subhead).foregroundStyle(Theme.tertiary)
                .padding(.leading, 14).frame(height: 44).plainRow()
        }
        ForEach(shown, id: \.draft.id) { entry in
            Button {
                task.open(entry.draft, on: entry.server)
                nav.sheet = .newTask
            } label: {
                RowLine(title: entry.draft.title, time: entry.draft.created.flatMap(parseDate), draft: true)
            }
            .buttonStyle(RowButtonStyle())
            .sessionRow(selected: false)
        }
    }

    /// Where a dragged header would land (#453).
    private var insertionLine: some View {
        Rectangle().fill(Theme.accent).frame(height: 2)
            .padding(.horizontal, 14).padding(.vertical, 2)
            .plainRow()
    }

    private var gripDots: some View {
        HStack(spacing: 3) {
            ForEach(0..<2) { _ in
                VStack(spacing: 3) {
                    ForEach(0..<3) { _ in Circle().fill(Theme.tertiary).frame(width: 3, height: 3) }
                }
            }
        }
        .frame(width: 20, height: 20)
    }

    private func dragGesture(_ key: String, machines: Set<UUID>, movable: [String]) -> some Gesture {
        DragGesture(minimumDistance: 6)
            .onChanged { v in
                dragKey = key
                dragDy = v.translation.height
                dragPlace(key, translation: v.translation.height, movable: movable)
            }
            .onEnded { _ in
                if let t = dragTargetKey, t != key, dragKey == key {
                    let after = dragAfter
                    Task { await store.moveProjectGroup(key, beside: t, after: after, servers: machines) }
                }
                dragKey = nil; dragDy = 0; dragTargetKey = nil
            }
    }

    /// A project group's header (#453): chevron, label, its waiting work when
    /// shut, and the grip a reorder drags by. An unattached group's header is
    /// a label only — there is no record to write a rename to.
    @ViewBuilder
    private func groupHeader(_ group: SessionGroupRun, folded: Bool, waiting: Int, unread: Int, machines: Set<UUID>, visibleKeys: [String]) -> some View {
        let toggle = {
            if group.attached { Task { await store.setProjectCollapsed(group.key, !group.collapsed, servers: machines) } }
        }
        HStack(spacing: 8) {
            if group.attached {
                Button { toggle() } label: {
                    Image(systemName: folded ? "chevron.right" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .frame(width: 20, height: 20)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(folded ? "Expand \(group.label) group" : "Collapse \(group.label) group")
            }
            if group.attached {
                Button { toggle() } label: {
                    Text(group.label).font(Theme.Font.footnoteStrong).foregroundStyle(Theme.secondary).lineLimit(1)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(folded ? "Expand \(group.label) group" : "Collapse \(group.label) group")
            } else {
                Text(group.label).font(Theme.Font.footnoteStrong).foregroundStyle(Theme.secondary).lineLimit(1)
            }
            if folded && waiting > 0 {
                Circle().fill(Theme.accent).frame(width: 8, height: 8)
                Text("\(waiting) waiting").font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
            }
            if folded && unread > 0 {
                Circle().fill(Theme.add).frame(width: 8, height: 8)
                Text("\(unread) unread").font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
            }
            Spacer(minLength: 0)
            if group.attached {
                gripDots
                    .gesture(dragGesture(group.key, machines: machines, movable: visibleKeys))
                    .accessibilityLabel("Drag to reorder \(group.label) group")
            }
        }
        .padding(.leading, group.attached ? 6 : 14)
        .padding(.trailing, Theme.Space.m)
        .frame(minHeight: 32)
        .frame(maxWidth: .infinity, alignment: .leading)
        .offset(y: dragKey == group.key ? dragDy : 0)
        .zIndex(dragKey == group.key ? 1 : 0)
        .background {
            ZStack {
                if dragKey == group.key { Theme.card }
                if group.attached {
                    GeometryReader { geo in
                        Color.clear
                            .onAppear { headerFrames[group.key] = geo.frame(in: .global) }
                            .onChange(of: geo.frame(in: .global)) { _, f in headerFrames[group.key] = f }
                    }
                }
            }
        }
        .contextMenu {
            if group.attached {
                Button(group.collapsed ? "Expand group" : "Collapse group") { toggle() }
                Button("Rename…") { renameText = group.label; renaming = group }
                let order = visibleKeys
                let at = order.firstIndex(of: group.key)
                Button("Move up") {
                    if let at, at > 0 { Task { await store.moveProjectGroup(group.key, beside: order[at - 1], after: false, servers: machines) } }
                }
                    .disabled(at == nil || at == 0)
                Button("Move down") {
                    if let at, at + 1 < order.count { Task { await store.moveProjectGroup(group.key, beside: order[at + 1], after: true, servers: machines) } }
                }
                    .disabled(at == nil || at == order.count - 1)
            }
        }
        .plainRow()
    }

    /// Every connected server's drafts, newest first. A server whose read fails keeps what it last
    /// said, so a dropped reply never reads as no drafts.
    private func loadDrafts() async {
        var all: [(server: UUID, draft: DraftItem)] = []
        for s in store.live where store.serverState[s.id] == .connected {
            if let list: [DraftItem] = try? await store.call(s.id, "list_drafts") {
                all += list.map { (s.id, $0) }
            } else {
                all += drafts.filter { $0.server == s.id }
            }
        }
        // A newer read replaced this task, and its reply may land before this one.
        if Task.isCancelled { return }
        drafts = all.sorted { ($0.draft.created ?? "") > ($1.draft.created ?? "") }
    }

    /// The live list with nothing in it: all clear with today's settled work, or nothing started yet.
    @ViewBuilder private func empty(_ filter: String?) -> some View {
        let today = store.runs(project: filter, settled: true, servers: nav.shownIds(store)).flatMap(\.rows)
            .compactMap { r in parseDate(r.item.modified).map { (row: r, at: $0) } }
            .filter { Calendar.current.isDateInToday($0.at) }
        Group {
            if let last = today.max(by: { $0.at < $1.at }) {
                EmptyScreen(art: SettledStack(title: last.row.item.title, time: shortAge(last.at)),
                            title: "All clear", message: today.count == 1 ? "1 settled today." : "\(today.count) settled today.")
            } else if let filter {
                EmptyScreen(art: EmptyArt(kind: .project), title: "Nothing in \(filter)", message: "Tap the compose button to start one.")
            } else {
                EmptyScreen(art: EmptyArt(kind: .tasks), title: "No tasks yet", message: "Tap the compose button to start one.")
            }
        }
        .padding(.horizontal, 40)
        .padding(.bottom, 140)
    }
}

/// For row `i` of a run, whether the connector at each of its depths runs on
/// below it: at its own depth that is a sibling still to come, so the elbow
/// keeps its stem; above it, an ancestor's sibling, so a line passes through.
// ponytail: scans forward per row, O(n²) in a run; runs are tens of rows.
func elbows(_ rows: [ListRow], _ i: Int) -> [Bool] {
    let depth = rows[i].depth
    return (0..<depth).map { level in
        for row in rows[(i + 1)...] {
            if row.depth <= level { return false }
            if row.depth == level + 1 { return true }
        }
        return false
    }
}

extension View {
    /// A list row that is not a session: no inset, no separator, no fill.
    func plainRow() -> some View {
        listRowInsets(EdgeInsets(top: 0, leading: Theme.Space.l, bottom: 0, trailing: Theme.Space.l))
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
            .selectionDisabled()
    }

    /// A list banner: the session rows' insets, set in from them as the frames have it.
    func bannerRow() -> some View {
        padding(EdgeInsets(top: 0, leading: 14, bottom: 14, trailing: Theme.Space.xs))
            .listRowInsets(EdgeInsets(top: 0, leading: 6, bottom: 0, trailing: 8))
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
            .selectionDisabled()
    }

    /// A session's or a draft's row: the list's own insets, and a fill only where it is the open one.
    func sessionRow(selected: Bool) -> some View {
        listRowInsets(EdgeInsets(top: 0, leading: 6, bottom: 0, trailing: 8))
            .listRowSeparator(.hidden)
            .listRowBackground(
                RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous)
                    .fill(selected ? Theme.selected : .clear)
                    .padding(.horizontal, Theme.Space.xs))
    }
}

/// Every project by name as a chip, All first, the picked one filled. Fades out
/// at the right edge, where a long list runs off.
struct ProjectStrip: View {
    let names: [String]
    let picked: String?
    let pick: (String?) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Theme.Space.s) {
                chip("All", nil)
                ForEach(names, id: \.self) { chip($0, $0) }
            }
            .padding(.horizontal, Theme.Space.l)
        }
        .mask(LinearGradient(stops: [.init(color: .black, location: 0.82), .init(color: .clear, location: 1)],
                             startPoint: .leading, endPoint: .trailing))
        .padding(.top, Theme.Space.xs)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Project filter")
    }

    private func chip(_ label: String, _ value: String?) -> some View {
        Button {
            Haptic.select()
            pick(value)
        } label: {
            Text(label)
                .font(Theme.Font.footnoteStrong)
                .foregroundStyle(picked == value ? Theme.onPrimary : Theme.text)
                .padding(.horizontal, 14)
                .frame(height: 32)
                .background(picked == value ? Theme.primary : Theme.raised, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(picked == value ? .isSelected : [])
    }
}

/// A task row's long-press menu: the desktop sidebar's `RowMenu`, each item
/// shown where it shows there. Settle lives here, since a phone row has no
/// hover button to carry it.
private struct RowMenu: View {
    @Environment(Store.self) private var store
    @Environment(\.displayScale) private var scale
    let row: ListRow
    /// Drawn in the set-aside run or flagged aside, so the item turns to Bring back.
    let aside: Bool
    /// In Pinned only through an ancestor: a pin here would move nothing and leave a flag behind.
    let inheritsPin: Bool
    /// Its parent is in the list, so there is a link to cut — the desktop's `isNested`.
    let nested: Bool
    let opened: (SessionKey) -> Void
    let delete: () -> Void

    var body: some View {
        let key = row.key, item = row.item
        let settled = item.archived == true
        // Two because they differ in where the copy runs, not what it copies.
        // Off mid-turn: the copy would inherit half a turn, and the server refuses it too.
        Menu {
            Button("Fork in new worktree") { fork(worktree: true) }
            Button("Fork here") { fork(worktree: false) }
        } label: { Label("Fork", systemImage: "arrow.triangle.branch") }
            .disabled(item.busy)
        // A settled list draws no Pinned run and no aside run, so neither verb would move anything there.
        if !settled && !inheritsPin {
            let pinned = item.pinned == true
            Button(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin") {
                // Pinning an aside row brings it back, or it would stay faded below.
                set(item.aside == true && !pinned ? ["pinned": true, "aside": false] : ["pinned": .bool(!pinned)])
            }
        }
        if !settled {
            Button(aside ? "Bring back" : "Set aside", systemImage: aside ? "tray.and.arrow.up" : "archivebox") {
                // Setting aside unpins, or the row would stay up in Pinned.
                set(aside ? ["aside": false] : ["aside": true, "pinned": false])
            }
        }
        // Only a read, finished session; a lazy fork has run nothing to read.
        if item.status == "idle" && !settled && item.forkFrom == nil {
            Button("Mark unread", systemImage: "circle.fill") { Task { await store.markUnread(key) } }
        }
        // Never mid-turn: settling stops the child, and the turn would die with nothing saying so.
        if settled {
            Button("Unsettle", systemImage: "arrow.uturn.backward") { set(["archived": false]) }
        } else if !item.busy {
            Button("Settle", systemImage: "checkmark") {
                Haptic.success()
                set(["archived": true])
            }
        }
        // Sleep stops even a running turn — the reader asked for it, and the
        // outcome says what it stopped. Never on a settled row, already stopped.
        if !settled {
            if item.sleeping == true {
                Button("Wake session", systemImage: "sunrise.fill") { Task { await store.wake(key) } }
            } else {
                Button("Sleep session", systemImage: "moon.zzz.fill") { Task { await store.sleep(key) } }
            }
        }
        if nested {
            Button("Detach from parent", systemImage: "scissors") { Task { await store.detach(key) } }
        }
        // One bot is named on the item itself; a submenu only where there is a choice.
        let bots = store.attachTargets(key, item)
        if bots.count == 1, let bot = bots.first {
            Button { attach(bot) } label: { Label { Text("Attach to \(bot.name)") } icon: { face(bot) } }
        } else if !bots.isEmpty {
            Menu {
                ForEach(bots, id: \.id) { bot in
                    Button { attach(bot) } label: { Label { Text(bot.name) } icon: { face(bot) } }
                }
            } label: { Label("Attach to bot", systemImage: "link") }
        }
        Button("Delete", systemImage: "trash", role: .destructive, action: delete)
    }

    private func set(_ flags: [String: JSON]) { Task { await store.setFlags(row.key, flags) } }

    private func attach(_ bot: Bot) { Task { await store.attach(row.key, to: bot) } }

    private func face(_ bot: Bot) -> Image { faceImage(bot, size: 22, scale: scale) }

    private func fork(worktree: Bool) {
        Task { if let key = await store.fork(row.key, worktree: worktree) { opened(key) } }
    }
}

/// One line of the list: rail, elbows, title, and the trailing slot.
struct SessionRow: View {
    @Environment(Store.self) private var store
    let key: SessionKey
    let item: SessionItem
    /// Per depth, whether the connector runs on below this row (`elbows`).
    let lines: [Bool]
    var muted = false

    var body: some View {
        let pr = store.prMark(key, item)
        RowLine(title: item.title.isEmpty ? "Untitled" : item.title, time: parseDate(item.modified), showsTime: false,
                asking: store.isAsking(key), unread: item.status == "completed",
                finished: item.finished == true && !item.busy,
                lines: lines, pr: pr, bell: store.chatSetting(key.server, key.id),
                checks: pr?.state == "OPEN" && pr?.checksState == "RUNNING", working: item.busy,
                offline: store.offline(key.server), cloud: store.cloudMachine(of: key.server) != nil, muted: muted,
                sleeping: item.sleeping == true)
    }
}

/// The row's drawing, shared by sessions and drafts. The trailing slot holds
/// what outranks the time — running checks, then the orb — since "last
/// activity" is the least useful thing to say of a row with anything in flight.
struct RowLine: View {
    @Environment(\.dynamicTypeSize) private var dynamicType
    let title: String
    let time: Date?
    /// Session rows draw no relative time (#428); drafts still do.
    var showsTime = true
    var draft = false
    var asking = false
    var unread = false
    var finished = false
    var lines: [Bool] = []
    var pr: PrMark? = nil
    /// The chat's own notification setting, drawn as a bell after the title.
    var bell: ChatSetting? = nil
    var checks = false
    var working = false
    /// Its server has been down a while: the row is what it last answered, so nothing on it is live.
    var offline = false
    /// It runs on a Wain Cloud machine of its own: a small cloud after the title.
    var cloud = false
    var muted = false
    /// Asleep (#396): a small moon after the title, beside the cloud's place.
    var sleeping = false

    private var contentOpacity: Double { muted ? 0.3 : 1 }

    var body: some View {
        let expanded = !draft && dynamicType.isAccessibilitySize
        let layout = expanded
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 3))
            : AnyLayout(HStackLayout(spacing: 4))
        HStack(alignment: expanded ? .top : .center, spacing: 0) {
            VStack(spacing: 2) {
                if asking { Capsule().fill(Theme.accent).frame(width: 2.5, height: 12) }
            }
            .frame(width: 14, height: 24)
            .padding(.top, expanded ? 12 : 0)
            .accessibilityHidden(true)
            Color.clear.frame(width: CGFloat(lines.count) * 24)
                .accessibilityHidden(true)
            if let pr { PrGlyph(mark: pr, size: 15).padding(.trailing, 6).opacity(contentOpacity) }
            layout {
                HStack(spacing: 5) {
                    Text(title)
                        .foregroundStyle(Theme.text)
                        .lineLimit(expanded ? 2 : 1)
                        .fixedSize(horizontal: false, vertical: true)
                        .font(draft ? Theme.Font.body : Theme.Font.sessionTitle)
                    if let bell { ChatBell(setting: bell) }
                    if cloud {
                        Image(systemName: "cloud").font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.tertiary)
                            .accessibilityLabel("Cloud")
                    }
                    if sleeping {
                        Image(systemName: "moon.zzz.fill").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.tertiary)
                            .accessibilityLabel("Asleep")
                    }
                }
                .opacity(contentOpacity)
                .frame(maxWidth: .infinity, alignment: .leading)
                details.frame(minWidth: showsTime && !expanded ? 36 : nil, alignment: .trailing)
            }
            .padding(.vertical, expanded ? Theme.Space.s : 0)
        }
        .frame(minHeight: draft ? 44 : 60)
        .fixedSize(horizontal: false, vertical: true)
        .background(alignment: .leading) {
            HStack(spacing: 0) {
                ForEach(Array(lines.enumerated()), id: \.offset) { level, runsOn in
                    Elbow(own: level == lines.count - 1, runsOn: runsOn, anchored: expanded)
                }
            }
            .padding(.leading, 14)
            .opacity(contentOpacity)
        }
        .padding(.trailing, Theme.Space.m)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
        .accessibilityValue([
            asking ? "Needs attention" : nil,
            working && !asking && !offline ? "Running" : nil,
            finished ? "Finished" : nil,
            unread ? "unread replies" : nil,
            sleeping ? "Asleep" : nil,
        ].compactMap { $0 }.joined(separator: ", "))
    }

    private var details: some View {
        HStack(spacing: 6) {
            if finished || unread {
                Image(systemName: "checkmark.circle")
                    .font(.system(size: 17))
                    .foregroundStyle(unread ? Theme.add : Theme.secondary)
                    .accessibilityHidden(true)
            }
            Group {
                if offline {
                    // The desktop's offline mark, never the orb: nobody can say it is still working.
                    Image(systemName: "wifi.slash").font(Theme.Font.footnote.font).foregroundStyle(Theme.tertiary)
                        .accessibilityLabel("Server unreachable")
                } else if checks {
                    ChecksSpinner().frame(width: 15, height: 15)
                } else if working && !asking {
                    Orb(.working, label: "Running").accessibilityHidden(true)
                } else if showsTime, let time {
                    Text(shortAge(time))
                        .monospacedDigit()
                        .foregroundStyle(Theme.secondary)
                        .lineLimit(1)
                        .fixedSize()
                        .font(Theme.Font.footnote)
                }
            }
            .opacity(contentOpacity)
        }
    }
}

/// One depth of a child's connector, solid #404040: the elbow into the row at
/// its own depth, a straight line where an ancestor's sibling is still to come.
private struct Elbow: View {
    /// This row's own depth, which draws the curve into the title.
    let own: Bool
    let runsOn: Bool
    let anchored: Bool

    var body: some View {
        Canvas { ctx, size in
            var p = Path()
            let center = anchored ? 24 : size.height / 2
            let bend = center - 10
            if runsOn {
                p.move(to: CGPoint(x: 6, y: 0))
                p.addLine(to: CGPoint(x: 6, y: size.height))
            }
            if own {
                p.move(to: CGPoint(x: 6, y: runsOn ? bend : 0))
                if !runsOn { p.addLine(to: CGPoint(x: 6, y: bend)) }
                p.addQuadCurve(to: CGPoint(x: 16, y: center), control: CGPoint(x: 6, y: center))
                p.addLine(to: CGPoint(x: 20, y: center))
            }
            ctx.stroke(p, with: .color(Theme.connector), style: StrokeStyle(lineWidth: 1.2, lineCap: .round))
        }
        .frame(width: 24)
        .accessibilityHidden(true)
    }
}
