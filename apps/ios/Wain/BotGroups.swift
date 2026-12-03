import SwiftUI

// Bot groups on the iPhone (#196): the desktop's groups (#183), read and written on each
// bot's own server. "Wain — Design System" › iPhone, the boards labelled "iPhone · Bot groups".

/// A group's header on the Bots tab: its name and an always-shown chevron, and while
/// collapsed what it hides, "Needs you" in yellow and "Unread" in green. A tap collapses
/// or opens it; a long press renames, collapses or expands, or ungroups it.
struct BotGroupHeader: View {
    let name: String
    let collapsed: Bool
    let rollUp: BotRollUp
    let toggle: () -> Void
    let rename: () -> Void
    let ungroup: () -> Void

    var body: some View {
        // A menu whose tap is the toggle, as the board anchors it under the header: a context
        // menu never attaches to a List's section header.
        Menu {
            Button("Rename group…", systemImage: "pencil", action: rename)
            Button(collapsed ? "Expand" : "Collapse", systemImage: collapsed ? "chevron.right" : "chevron.down", action: toggle)
            Button("Ungroup", systemImage: "minus", action: ungroup)
        } label: {
            row
        } primaryAction: {
            toggle()
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityLabel(name)
        .accessibilityValue(spoken)
        .accessibilityAddTraits(.isHeader)
        .accessibilityHint(collapsed ? "Expands the group" : "Collapses the group")
        .accessibilityIdentifier("botGroup.\(name)")
    }

    /// "collapsed, needs you, unread", or "expanded".
    private var spoken: String {
        guard collapsed else { return "expanded" }
        return rollUp.spoken.isEmpty ? "collapsed" : "collapsed, \(rollUp.spoken)"
    }

    private var row: some View {
        HStack(spacing: 6) {
            Text(name).font(Theme.Font.footnote).foregroundStyle(Theme.secondary).lineLimit(1)
            Image(systemName: "chevron.right")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(Theme.secondary)
                .rotationEffect(.degrees(collapsed ? 0 : 90))
                .frame(width: 14, height: 14)
            Spacer(minLength: Theme.Space.m)
            if collapsed {
                HStack(spacing: Theme.Space.m) {
                    if rollUp.asking { Text("Needs you").foregroundStyle(Theme.accent) }
                    if rollUp.unread { Text("Unread").foregroundStyle(Theme.add) }
                }
                .font(Theme.Font.footnoteStrong)
            }
        }
        // The rows' face lane: their 6pt inset and 14pt padding.
        .padding(.horizontal, 20)
        .frame(minHeight: 24)
        .padding(.top, Theme.Space.m)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Pinned at the top while its bots scroll under it, so it carries the page.
        .background(Theme.page)
        .contentShape(.rect)
    }
}

/// A bot's Move to group ▸ (each group, the current one ticked, then New group…) and
/// Remove from group while it is in one: its row's long press and, without Remove, its
/// chat's ··· menu. On a server too old to store a group, the submenu holds only why (the
/// desktop's words).
struct MoveToGroupMenu: View {
    @Environment(Store.self) private var store
    @Environment(Nav.self) private var nav
    let server: UUID
    let bot: Bot
    var removable = true

    var body: some View {
        if !store.groupsOn(server) {
            Menu("Move to group") { Text("Update \(store.name(of: server)) to group its bots") }
        } else {
            let own = groupKey(bot.group)
            Menu("Move to group") {
                ForEach(store.botGroupNames, id: \.self) { g in
                    Button { if groupKey(g) != own { move(g) } } label: {
                        if groupKey(g) == own { Label(g, systemImage: "checkmark") } else { Text(g) }
                    }
                }
                Button("New group…", systemImage: "plus") {
                    nav.groupPrompt = GroupPrompt(title: "New group", action: "Create", groups: store.botGroupNames) { name in
                        move(name)
                    }
                }
            }
            if removable, own != nil {
                Button("Remove from group", systemImage: "minus") { move(nil) }
            }
        }
    }

    private func move(_ group: String?) {
        // Into a collapsed group, which opens so the bot is seen arriving.
        BotFolds.open(group)
        Task { await store.setBotGroup([(server, bot)], group) }
    }
}

extension View {
    /// The row's group items as VoiceOver actions, beside the long-press menu.
    func moveToGroupActions(_ store: Store, _ nav: Nav, server: UUID, bot: Bot) -> some View {
        accessibilityActions {
            if store.groupsOn(server) {
                let own = groupKey(bot.group)
                ForEach(store.botGroupNames.filter { groupKey($0) != own }, id: \.self) { g in
                    Button("Move to \(g)") {
                        BotFolds.open(g)
                        Task { await store.setBotGroup([(server, bot)], g) }
                    }
                }
                Button("Move to new group") {
                    nav.groupPrompt = GroupPrompt(title: "New group", action: "Create", groups: store.botGroupNames) { name in
                        Task { await store.setBotGroup([(server, bot)], name) }
                    }
                }
                if own != nil {
                    Button("Remove from group") { Task { await store.setBotGroup([(server, bot)], nil) } }
                }
            }
        }
    }
}

extension Store {
    /// Every group among the live bots, in the order the Bots tab draws them.
    var botGroupNames: [String] { botSections(allBots) { $0.bot.group }.compactMap(\.name) }
}

/// New group… and Rename group…: a name, refused while blank or another group's.
struct GroupPrompt: Identifiable {
    let id = UUID()
    let title: String
    let action: String
    var name = ""
    let groups: [String]
    /// The group being renamed, which may keep its own name in another case.
    var own: String? = nil
    let submit: (String) -> Void
}

/// The name prompt over the whole screen, tab bar included: a card on a dimmed page.
struct GroupNamePrompt: View {
    let prompt: GroupPrompt
    let close: () -> Void
    @State private var name: String
    @State private var edited = false
    @FocusState private var focused: Bool

    init(prompt: GroupPrompt, close: @escaping () -> Void) {
        self.prompt = prompt
        self.close = close
        _name = State(initialValue: prompt.name)
    }

    var body: some View {
        let problem = groupNameProblem(name, groups: prompt.groups, own: prompt.own)
        // Says nothing until the reader has typed: an empty field is where New group starts.
        let shown = edited ? problem : nil
        ZStack {
            Color.black.opacity(0.45).ignoresSafeArea().onTapGesture(perform: close)
            VStack(alignment: .leading, spacing: Theme.Space.m) {
                Text(prompt.title).font(Theme.Font.title).foregroundStyle(Theme.text)
                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    Text("Group name").font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                    TextField("", text: $name)
                        .font(Theme.Font.body)
                        .foregroundStyle(Theme.text)
                        .focused($focused)
                        .submitLabel(.done)
                        .onSubmit { if problem == nil { submit() } }
                        .padding(.horizontal, Theme.Space.m)
                        .frame(height: 44)
                        .background(Theme.well, in: .rect(cornerRadius: Theme.Radius.sm, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: Theme.Radius.sm, style: .continuous)
                                .stroke(shown == nil ? Theme.tertiary : Theme.destructive, lineWidth: 1)
                        }
                        .accessibilityLabel("Group name")
                        .accessibilityIdentifier("groupName")
                    if let shown {
                        Text(shown).font(Theme.Font.footnote).foregroundStyle(Theme.destructive)
                    }
                }
                HStack(spacing: Theme.Space.s) {
                    Spacer()
                    Button(action: close) {
                        Text("Cancel").font(Theme.Font.body.font.weight(.semibold)).foregroundStyle(Theme.text)
                            .padding(.horizontal, Theme.Space.m).frame(minWidth: 76, minHeight: 44)
                    }
                    Button(action: submit) {
                        Text(prompt.action).font(Theme.Font.body.font.weight(.semibold))
                            .foregroundStyle(problem == nil ? Theme.onPrimary : Theme.tertiary)
                            .padding(.horizontal, Theme.Space.m).frame(minWidth: 76, minHeight: 44)
                            .background(problem == nil ? Theme.primary : .clear, in: .rect(cornerRadius: Theme.Radius.md, style: .continuous))
                    }
                    .disabled(problem != nil)
                }
                .buttonStyle(.plain)
            }
            .padding(Theme.Space.l)
            .frame(width: 310)
            .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.xl, style: .continuous))
            .shadow(color: .black.opacity(0.35), radius: 12, y: 8)
            .accessibilityAddTraits(.isModal)
        }
        .onChange(of: name) { edited = true }
        .onAppear { focused = true }
    }

    private func submit() {
        guard groupNameProblem(name, groups: prompt.groups, own: prompt.own) == nil else { return }
        prompt.submit(name.trimmingCharacters(in: .whitespacesAndNewlines))
        close()
    }
}
