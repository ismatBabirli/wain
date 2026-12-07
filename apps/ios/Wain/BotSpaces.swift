import SwiftUI

/// Space selection in both bot creation paths.
struct BotSpacePicker: View {
    @Environment(Store.self) private var store
    @Binding var selection: String
    let allowed: Bool

    var body: some View {
        if !store.botSpaceNames.isEmpty || !selection.isEmpty {
            Picker("Space", selection: $selection) {
                Text("No space").tag("")
                ForEach(allowed ? store.botSpaceNames : [], id: \.self) { Text($0).tag($0) }
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("newBotSpace")
        }
    }
}

/// The row's long-press menu and the same action in the bot's chat.
struct MoveToSpaceMenu: View {
    @Environment(Store.self) private var store
    let server: UUID
    let bot: Bot

    var body: some View {
        Menu("Move to space") {
            if store.botSpacesOn(server) {
                choice(nil)
                ForEach(store.botSpaceNames, id: \.self) { choice($0) }
            } else {
                Text("Update \(store.name(of: server)) to move its bots")
            }
        }
    }

    private func choice(_ space: String?) -> some View {
        let name = space ?? "No space"
        return Button {
            Task { await store.moveBot(server, bot, to: space) }
        } label: {
            if space == bot.space { Label(name, systemImage: "checkmark") }
            else { Text(name) }
        }
    }
}

extension View {
    /// VoiceOver can move a bot with the same choices as the context menu.
    func moveToSpaceActions(_ store: Store, server: UUID, bot: Bot) -> some View {
        accessibilityActions {
            if store.botSpacesOn(server) {
                ForEach(store.botSpaceNames.filter { $0 != bot.space }, id: \.self) { space in
                    Button("Move to \(space)") { Task { await store.moveBot(server, bot, to: space) } }
                }
                if bot.space != nil {
                    Button("Move to No space") { Task { await store.moveBot(server, bot, to: nil) } }
                }
            }
        }
    }
}
