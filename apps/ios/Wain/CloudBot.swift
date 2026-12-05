import SwiftUI

/// What a bot on its own Wain Cloud machine draws (#258): the glyph, its machine's lines and
/// routine prompts in its chat, and Settings → Cloud's Bots section. The rules behind them are
/// `CloudBotText`, in CloudTask.swift, where Wain Island compiles them too.

/// Wain Cloud's outline cloud, after a bot's name wherever it runs on its own machine.
struct CloudGlyph: View {
    var size: CGFloat = 16
    var body: some View {
        Image(systemName: "cloud")
            .font(.system(size: size * 0.8, weight: .semibold))
            .foregroundStyle(Theme.secondary)
            .accessibilityLabel("On Cloud")
    }
}

/// One of the lines a bot's Cloud machine posts in its chat: an icon and the site's words,
/// or the yellow card a coming deletion gets.
struct CloudBotLineRow: View {
    let kind: String
    let text: String
    /// Settings' rows draw it in a smaller box.
    var compact = false

    var body: some View {
        if kind == "deletes" {
            HStack(alignment: .top, spacing: compact ? 8 : 10) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.system(size: compact ? 13 : 14, weight: .semibold))
                    .foregroundStyle(Theme.accent)
                    .padding(.top, 1)
                Text(text).font(Theme.Font.footnote).foregroundStyle(Theme.text)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, compact ? 8 : 10)
            .padding(.horizontal, compact ? 10 : 12)
            .background(Theme.accent.opacity(0.18), in: .rect(cornerRadius: compact ? 10 : 14, style: .continuous))
            .accessibilityElement(children: .combine)
        } else if compact {
            HStack(alignment: .top, spacing: 8) {
                icon
                Text(text).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 8)
            .padding(.horizontal, 10)
            .background(Theme.card, in: .rect(cornerRadius: 10, style: .continuous))
            .accessibilityElement(children: .combine)
        } else {
            HStack(alignment: .top, spacing: 8) {
                icon
                Text(text).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 2)
            .padding(.leading, 6)
            .padding(.trailing, 4)
            .accessibilityElement(children: .combine)
        }
    }

    private var icon: some View {
        Image(systemName: symbol)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(Theme.tertiary)
            .frame(width: 14, height: 18)
            .accessibilityHidden(true)
    }

    private var symbol: String {
        switch kind {
        case "waiting": "clock"
        case "skipped": "pause.circle"
        case "deleted": "trash"
        default: "info.circle"
        }
    }
}

/// A routine's prompt in its bot's chat, as the reader's own message would sit, named above.
struct RoutinePromptRow: View {
    let name: String
    let prompt: String

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            Text("\(name) · routine").font(.system(size: 12)).foregroundStyle(Theme.tertiary)
                .padding(.trailing, 6)
            Text(prompt).font(Theme.Font.body).foregroundStyle(Theme.onSent)
                .padding(.vertical, 10)
                .padding(.horizontal, 14)
                .background(Theme.sent, in: .rect(cornerRadius: 20, style: .continuous))
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 56)
        .accessibilityElement(children: .combine)
    }
}

/// Settings → Cloud's Bots section (#258) for one org: the size new bots start at, which owners
/// and admins change, and every bot on Cloud in the org with its machine's state and this
/// period's hours and cost. Hidden for an org that can make no bot here and has none.
struct CloudBotsSection: View {
    @Environment(Store.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.dynamicTypeSize) private var typeSize
    let org: CloudOrg
    /// The server holding the Wain sign-in, which answers for the org.
    let server: UUID
    @State private var card: OrgBots?
    @State private var cardOrg: String?
    @State private var error: String?
    @State private var removing: OrgBot?

    var body: some View {
        let state = store.cloud.state
        let allowed = state?.orgs?.first { $0.id == org.id }
        // A real stack, so the read below runs while nothing is drawn yet.
        VStack(alignment: .leading, spacing: 0) {
            if let card, cardOrg == org.id, allowed?.bots == true || !card.bots.isEmpty {
                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    HStack {
                        Text("Bots").foregroundStyle(Theme.secondary)
                        Spacer()
                        if let month = CloudBotText.month(card.since) { Text(month).foregroundStyle(Theme.tertiary) }
                    }
                    .font(Theme.Font.footnote)
                    .padding(.horizontal, 12)
                    RowGroup {
                        sizeRow(card, state: state, org: allowed)
                        ForEach(card.bots) { bot in
                            RowDivider(inset: 0)
                            botRow(bot)
                        }
                    }
                    if let error {
                        Text(error).font(Theme.Font.footnote).foregroundStyle(Theme.destructive).padding(.horizontal, 12)
                    }
                }
                .padding(.top, 18)
            }
        }
        .task(id: "\(server)|\(org.id)") {
            if store.cloud.state == nil { await store.cloud.refresh(store, repo: nil) }
            // Every minute while open, as the page's other reads: hours move while a bot is awake.
            while !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(60))
            }
        }
        .confirmationDialog("Remove \(removing?.name ?? "this bot")?", isPresented: Binding(
            get: { removing != nil }, set: { if !$0 { removing = nil } }
        ), titleVisibility: .visible, presenting: removing) { bot in
            Button("Remove", role: .destructive) { Task { await remove(bot) } }
        }
    }

    private func sizeRow(_ card: OrgBots, state: CloudState?, org: CloudOrg?) -> some View {
        let sizes = state?.sizes ?? []
        let value = CloudText.sizeName(card.defaultSize, sizes) ?? card.defaultSize
        let big = typeSize.isAccessibilitySize
        let words = VStack(alignment: .leading, spacing: 2) {
            Text("Default size for bots").font(Theme.Font.body).foregroundStyle(Theme.text)
            Text("New bots on Cloud start at this size").font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
        }
        let pick = Menu {
            ForEach(sizes) { size in
                if let why = org?.blocked?[size.id] {
                    Button {} label: { Text(size.name); Text(why) }.disabled(true)
                } else {
                    Button { Task { await setSize(size.id) } } label: {
                        if size.id == card.defaultSize { Label(size.name, systemImage: "checkmark") } else { Text(size.name) }
                    }
                }
            }
        } label: {
            HStack(spacing: 5) {
                Text(value).font(Theme.Font.body.font.monospacedDigit()).foregroundStyle(Theme.secondary)
                if card.manage {
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.secondary)
                }
            }
        }
        .disabled(!card.manage || sizes.isEmpty)
        .accessibilityLabel("Default size for bots")
        .accessibilityValue(value)
        return Group {
            if big {
                VStack(alignment: .leading, spacing: Theme.Space.s) { words; pick }
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                HStack(spacing: Theme.Space.m) { words.frame(maxWidth: .infinity, alignment: .leading); pick }
            }
        }
        .padding(.leading, Theme.Space.l)
        .padding(.trailing, 14)
        .padding(.vertical, 10)
        .frame(minHeight: 60)
    }

    private func botRow(_ bot: OrgBot) -> some View {
        let phase = CloudBotText.phase(bot)
        let server = bot.mine ? store.serverOfCloudBot(bot.id) : nil
        let held = server.flatMap { s in store.bots[s]?.first.map { (s, $0) } }
        let shownLine = bot.line.flatMap { ["deletes", "deleted"].contains($0.kind) ? $0 : nil }
        let big = typeSize.isAccessibilitySize
        let name = bot.name ?? "Bot"
        return Button {
            if phase == nil, server != nil {
                removing = bot
            } else if let held {
                nav.sheet = nil
                nav.tab = .bots
                nav.openBot(held.0, held.1, in: store)
            }
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: big ? .top : .center, spacing: 12) {
                    BotFace(seed: bot.id, avatar: bot.avatar, size: 32).opacity(phase == nil ? 0.45 : 1)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(name).font(Theme.Font.body).foregroundStyle(Theme.text)
                        if let phase {
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                // On the first line's baseline, so wrapped text leaves it beside the state.
                                Circle().fill(bot.phase == "awake" ? Theme.add : Theme.tertiary).frame(width: 7, height: 7)
                                    .alignmentGuide(.firstTextBaseline) { $0[.bottom] }
                                Text([phase, CloudText.sizeName(bot.size, store.cloud.state?.sizes ?? [])].compactMap { $0 }
                                    .joined(separator: " · "))
                            }
                            .font(Theme.Font.footnote.font.monospacedDigit()).foregroundStyle(Theme.tertiary)
                        } else {
                            Text("No Cloud machine").font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                        }
                        if big, phase != nil {
                            Text(CloudBotText.spend(bot)).font(Theme.Font.footnote.font.monospacedDigit()).foregroundStyle(Theme.secondary)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if !big, phase != nil {
                        Text(CloudBotText.spend(bot)).font(Theme.Font.footnote.font.monospacedDigit()).foregroundStyle(Theme.secondary)
                    }
                    if held != nil || (phase == nil && server != nil) {
                        Image(systemName: "chevron.right").font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.tertiary)
                    }
                }
                if let shownLine { CloudBotLineRow(kind: shownLine.kind, text: shownLine.text, compact: true) }
            }
            .padding(.top, 10)
            .padding(.bottom, 10)
            .padding(.leading, Theme.Space.l)
            .padding(.trailing, 14)
            .frame(minHeight: 60)
        }
        .buttonStyle(RowButtonStyle())
        .disabled(held == nil && !(phase == nil && server != nil))
        .accessibilityElement(children: .combine)
        .accessibilityHint(bot.mine ? "" : "Started by someone else")
    }

    private func load() async {
        do {
            card = try await store.call(server, "cloud_org_bots", ["org": .string(org.id)], as: OrgBots.self, timeout: .seconds(30))
            cardOrg = org.id
            // Each mine is named by its machine's listing; reading it keeps the phone's view of it fresh.
            if card?.bots.contains(where: \.mine) == true { await store.cloud.loadMachines(store) }
        } catch {
            // A site without bots on Cloud answers nothing: the section isn't drawn.
            card = nil
        }
    }

    private func setSize(_ size: String) async {
        do {
            let _: JSON = try await store.call(server, "set_cloud_bot_size", ["org": .string(org.id), "size": .string(size)])
            error = nil
            await load()
            await store.cloud.refresh(store, repo: nil)
        } catch {
            self.error = sentence(error.localizedDescription)
        }
    }

    private func remove(_ bot: OrgBot) async {
        guard let server = store.serverOfCloudBot(bot.id) else { return }
        do {
            try await store.removeCloudBot(server)
            await load()
        } catch {
            self.error = sentence(error.localizedDescription)
        }
    }
}
