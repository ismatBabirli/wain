import SwiftUI

// What the phone draws of the server's notification rules (#224): the bell after
// a chat with its own setting, what a long press on it says, the line a bot's
// change leaves, and Settings' list of those chats. The server decides every
// alert; the switches and settings live there (`Store.notify`).

/// The desktop's `notifyWords.ts`, word for word.
enum NotifyWords {
    static let names = ["everything": "Everything", "muted": "Muted", "mutedCompletely": "Muted completely"]

    static func clock(_ iso: String) -> String {
        parseDate(iso).map { $0.formatted(Date.FormatStyle().hour(.twoDigits(amPM: .omitted)).minute(.twoDigits)) } ?? ""
    }

    static func day(_ iso: String) -> String {
        parseDate(iso).map { $0.formatted(Date.FormatStyle(locale: Locale(identifier: "en_GB")).day().month(.abbreviated)) } ?? ""
    }

    /// A chat's setting in a few words: "Muted", "Muted until 15:40".
    static func label(_ s: ChatSetting) -> String {
        let name = names[s.mode] ?? s.mode
        return s.until.map { "\(name) until \(clock($0))" } ?? name
    }

    /// What a long press on the bell says (#224, B1): the state and since when, what it lets
    /// through, who set it, and that any bot can change it.
    static func explained(_ s: ChatSetting) -> (title: String, body: String) {
        let title = s.until == nil ? "\(names[s.mode] ?? s.mode) since \(day(s.since))" : label(s)
        let what = switch s.mode {
        case "everything": "Every reply and every message here notifies you."
        case "mutedCompletely": "Nothing notifies you, not even questions and approvals."
        default: "Questions and approvals still come through."
        }
        let who = s.by.map { " You asked \($0)\(s.until == nil ? "" : " at \(clock(s.since))")." } ?? ""
        return (title, "\(what)\(who) Ask any bot to change it.")
    }

    /// The chat line a bot's change leaves (#224, C1): "Muted Designer".
    static func line(_ set: NotifySet) -> String {
        guard let mode = set.mode else { return "Back to your settings for \(set.name)" }
        let verb = ["everything": "Everything for", "muted": "Muted", "mutedCompletely": "Muted completely"][mode] ?? mode
        return "\(verb) \(set.name)\(set.until.map { " until \(clock($0))" } ?? "")"
    }
}

/// The bell after a chat's name (#224, A1): crossed out for Muted, with rays for Everything.
/// Read with the name, "Designer, muted", as the row combines it.
struct ChatBell: View {
    let setting: ChatSetting
    var tint = Theme.secondary

    var body: some View {
        Image(systemName: setting.mode == "everything" ? "bell.and.waves.left.and.right" : "bell.slash")
            .font(Theme.Font.footnote.font)
            .foregroundStyle(tint)
            .accessibilityLabel(NotifyWords.label(setting).lowercased())
    }
}

/// What a long press on a row with a bell shows over it: the row, and under it what the bell means.
private struct BellExplained<Row: View>: View {
    let setting: ChatSetting
    let row: Row

    var body: some View {
        let words = NotifyWords.explained(setting)
        VStack(alignment: .leading, spacing: 0) {
            row
            Rectangle().fill(Theme.hairline).frame(height: 1)
            VStack(alignment: .leading, spacing: 2) {
                Text(words.title).font(Theme.Font.pill).foregroundStyle(Theme.text)
                Text(words.body).font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(Theme.Space.l)
        }
        .frame(width: 340)
        .background(Theme.page)
    }
}

extension View {
    /// A row's long-press menu, whose preview says what its bell means where the chat has
    /// its own setting (#224, B1). Not a control: the menu holds what it held before.
    @ViewBuilder func notifyMenu<Items: View, Row: View>(_ setting: ChatSetting?, @ViewBuilder items: @escaping () -> Items,
                                                         @ViewBuilder row: @escaping () -> Row) -> some View {
        if let setting {
            contextMenu(menuItems: items) { BellExplained(setting: setting, row: row()) }
        } else {
            contextMenu(menuItems: items)
        }
    }
}

/// The line a bot's `wain notify set` leaves where the reader asked: "Notifications · Muted
/// Designer" and Undo, which shows only while the chat still holds this change.
struct NotifySetLine: View {
    @Environment(Store.self) private var store
    let server: UUID
    let set: NotifySet
    @State private var busy = false
    @State private var failed = false

    var body: some View {
        let now = store.notify[server]?.chats.first { $0.chat == set.chat && $0.live() }
        let current = set.mode.map { now?.mode == $0 && now?.until == set.until } ?? (now == nil)
        HStack(spacing: Theme.Space.s) {
            Image(systemName: set.mode == "everything" ? "bell.and.waves.left.and.right" : "bell.slash")
                .font(Theme.Font.footnote.font).foregroundStyle(Theme.tertiary)
            (Text("Notifications · ").foregroundStyle(Theme.secondary)
                + Text(NotifyWords.line(set)).fontWeight(.semibold).foregroundStyle(Theme.text))
                .font(Theme.Font.footnote)
                .frame(maxWidth: .infinity, alignment: .leading)
            if current && store.alertsOn(server) {
                Button(action: undo) {
                    HStack(spacing: Theme.Space.xs) {
                        Image(systemName: "arrow.uturn.backward")
                        Text(failed ? "Try again" : "Undo")
                    }
                    .font(Theme.Font.footnote)
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 10)
                    .frame(height: 28)
                    .background(Theme.veil, in: Capsule())
                    .overlay(Capsule().strokeBorder(Theme.glassEdge, lineWidth: 0.5))
                }
                .buttonStyle(.plain)
                .disabled(busy)
                .accessibilityLabel("Undo")
            }
        }
        .padding(.leading, 6)
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    private func undo() {
        busy = true
        Task {
            do {
                try await store.setChat(server, set.chat, set.previous)
                failed = false
            } catch {
                failed = true
            }
            busy = false
        }
    }
}

/// Settings' "Chats with their own setting" (#224, D1): each chat on every server that decides
/// alerts, its setting, and Reset. Hidden while there is none.
struct NotifyChats: View {
    @Environment(Store.self) private var store
    @State private var resetting: Set<String> = []

    var body: some View {
        let chats = store.live.flatMap { s in (store.notify[s.id]?.chats ?? []).filter { $0.live() }.map { (server: s.id, setting: $0) } }
        if !chats.isEmpty {
            VStack(alignment: .leading, spacing: Theme.Space.s) {
                GroupLabel("Chats with their own setting").padding(.horizontal, Theme.Space.s)
                RowGroup {
                    ForEach(Array(chats.enumerated()), id: \.element.setting.chat) { i, c in
                        if i > 0 { RowDivider() }
                        row(c.server, c.setting)
                    }
                }
                GroupLabel("Set by a bot when you asked. Muted still lets questions and approvals through. Reset puts a chat back on the switches above.")
                    .padding(.horizontal, Theme.Space.s)
            }
        }
    }

    private func row(_ server: UUID, _ s: ChatSetting) -> some View {
        let botId = s.chat.hasPrefix("bot:") ? String(s.chat.dropFirst(4)) : nil
        let bot = botId.flatMap { id in store.bots[server]?.first { $0.id == id } }
        let key = SessionKey(server: server, id: s.chat)
        let item = store.items[key]
        // A bot's task names its bot after the setting, as the board's third row does.
        let owner = botId == nil ? store.botOf(key) : nil
        let name = bot?.name ?? item.map { $0.title.isEmpty ? "Untitled" : $0.title } ?? "A chat"
        return HStack(spacing: Theme.Space.m) {
            Group {
                if let bot { BotFace(bot: bot, size: 32) }
                else {
                    Image(systemName: "arrow.triangle.branch")
                        .font(Theme.Font.footnote.font).foregroundStyle(Theme.secondary)
                        .frame(width: 32, height: 32)
                        .background(Theme.card, in: .rect(cornerRadius: Theme.Radius.md, style: .continuous))
                }
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(Theme.Font.body).foregroundStyle(Theme.text).lineLimit(1)
                HStack(spacing: Theme.Space.xs) {
                    ChatBell(setting: s).accessibilityHidden(true)
                    Text(NotifyWords.label(s) + (owner.map { " · \($0.name)'s task" } ?? ""))
                        .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                resetting.insert(s.chat)
                Task {
                    try? await store.setChat(server, s.chat)
                    resetting.remove(s.chat)
                }
            } label: {
                Text("Reset").font(Theme.Font.subhead).foregroundStyle(Theme.text)
                    .padding(.horizontal, Theme.Space.m).frame(height: 30)
                    .background(Theme.card, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(resetting.contains(s.chat))
            .accessibilityLabel("Reset \(name)")
        }
        .padding(.leading, Theme.Space.l).padding(.trailing, 14).padding(.vertical, 10)
        .frame(minHeight: 60)
    }
}
