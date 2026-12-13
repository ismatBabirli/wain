import AVFoundation
import SwiftUI
import UIKit
import UserNotifications

/// Where Settings can go: a server's page, every server, Cloud and an owner's repos,
/// Dictation, Notifications, Terminal, Privacy, Vault, the licences.
enum SettingsPage: Hashable {
    case server(UUID)
    case servers
    case cloud
    case cloudRepos(CloudReposPage)
    case cloudSpenders(CloudSpendersPage)
    case dictation
    case notifications
    case terminal
    case privacy
    case storage
    case vault
    case licences
    case licence(Licences.Component)
}

/// The one Settings screen: a card per server, then Add server, Cloud, Dictation, Notifications,
/// Terminal, Privacy, Vault and about. Opened on one server's page when a banner's Fix asks,
/// or on Cloud when the machine menu's Your Boat row asks.
struct SettingsView: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var path: [SettingsPage]
    @AppStorage(Dictations.serverKey) private var dictationPick = ""
    @AppStorage(Push.allowKey) private var notify = true
    @AppStorage(LaunchBot.key) private var launchBot = ""
    /// Shown only once a server says Cloud is open to its account (#254); closed, signed out or
    /// not answered yet, Settings has no Cloud at all.
    @State private var cloud = false

    init(focus: UUID?, page: SettingsPage? = nil) {
        _path = State(initialValue: page.map { [$0] } ?? focus.map { [.server($0)] } ?? [])
    }

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                VStack(spacing: 28) {
                    ServerCards(limit: 3)

                    RowGroup {
                        if cloud {
                            NavigationLink(value: SettingsPage.cloud) { SettingsRow("Cloud", icon: "cloud") }
                            RowDivider(inset: 48)
                        }
                        NavigationLink(value: SettingsPage.dictation) {
                            SettingsRow("Dictation", icon: "mic",
                                        value: store.dictationEngine(dictationPick).map { store.name(of: $0) } ?? "None")
                        }
                        RowDivider(inset: 48)
                        NavigationLink(value: SettingsPage.notifications) {
                            SettingsRow("Notifications", icon: "bell", value: notify ? "On" : "Off")
                        }
                        RowDivider(inset: 48)
                        NavigationLink(value: SettingsPage.terminal) { SettingsRow("Terminal", icon: "apple.terminal") }
                        RowDivider(inset: 48)
                        NavigationLink(value: SettingsPage.privacy) { SettingsRow("Privacy", icon: "hand.raised") }
                        RowDivider(inset: 48)
                        NavigationLink(value: SettingsPage.storage) {
                            SettingsRow("Storage", icon: "externaldrive")
                        }
                        RowDivider(inset: 48)
                        NavigationLink(value: SettingsPage.vault) {
                            SettingsRow("Vault", icon: "lock")
                        }
                        if !store.allBots.isEmpty || !launchBot.isEmpty {
                            RowDivider(inset: 48)
                            launchBotRow
                        }
                    }
                    .buttonStyle(RowButtonStyle())

                    autoMerge

                    IdleCompactionGroup()

                    RowGroup {
                        SettingsRow("Version", value: version, trailing: nil)
                        RowDivider()
                        Link(destination: URL(string: "https://wainhq.com")!) { SettingsRow("Website", trailing: "arrow.up.right") }
                        RowDivider()
                        Link(destination: URL(string: "https://wainhq.com/docs")!) { SettingsRow("Docs", trailing: "arrow.up.right") }
                        RowDivider()
                        Link(destination: URL(string: "https://wainhq.com/docs/reference/privacy")!) { SettingsRow("Privacy Policy", trailing: "arrow.up.right") }
                        RowDivider()
                        Link(destination: URL(string: "https://wainhq.com/terms")!) { SettingsRow("Terms of Service", trailing: "arrow.up.right") }
                        RowDivider()
                        NavigationLink(value: SettingsPage.licences) { SettingsRow("Open source licences") }
                    }
                    .buttonStyle(RowButtonStyle())
                }
                .padding(.horizontal, Theme.Space.l)
                .padding(.top, Theme.Space.m)
                .padding(.bottom, Theme.Space.xl)
            }
            .background(Theme.card.ignoresSafeArea())
            .foregroundStyle(Theme.text)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() }.fontWeight(.semibold) }
            // Again on every return to this screen, so a page closed by Cloud closing takes the row too.
            .task(id: Cloud.servers(store)) {
                let answers = await Cloud.answers(store)
                if !answers.isEmpty { cloud = answers.contains { $0.orgs.available } }
            }
            .navigationDestination(for: SettingsPage.self) { page in
                switch page {
                case .server(let id): ServerDetail(id: id)
                case .servers:
                    ScrollView { ServerCards(limit: nil).padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m) }
                        .background(Theme.card.ignoresSafeArea())
                        .navigationTitle("Servers")
                        .navigationBarTitleDisplayMode(.inline)
                case .cloud: CloudSettings()
                case .cloudRepos(let page): CloudRepos(page: page)
                case .cloudSpenders(let page): CloudSpenders(page: page)
                case .dictation: DictationSettings()
                case .notifications: NotificationSettings()
                case .terminal: TerminalSettings()
                case .privacy: PrivacySettings()
                case .storage: StorageSettings()
                case .vault: SecretsSettings()
                case .licences: LicencesView()
                case .licence(let c): LicenceView(component: c)
                }
            }
            .task { await Releases.shared.refresh() }
        }
    }

    /// Each bot's Auto merge switch, the same one under its chat's merge cards. Only bots whose
    /// agent takes the permission. Drawn to "Settings with Auto merge group" in Paper
    /// ("Wain — Design System" › iPhone — tabs).
    @ViewBuilder private var autoMerge: some View {
        let bots = store.allBots.filter { $0.bot.autoMerge != nil }
        if !bots.isEmpty {
            VStack(alignment: .leading, spacing: Theme.Space.s) {
                GroupLabel("Auto merge")
                RowGroup {
                    ForEach(Array(bots.enumerated()), id: \.element.bot.id) { i, b in
                        if i > 0 { RowDivider(inset: 56) }
                        AutoMergeSwitch(server: b.server, bot: b.bot, machine: store.live.count > 1 ? store.name(of: b.server) : nil)
                    }
                }
                GroupLabel("Lets a bot merge work you approve with 👍.")
            }
        }
    }

    /// Off, or the bot whose chat a launch opens; Back is the list as ever.
    private var launchBotRow: some View {
        let bots = store.allBots
        let picked = bots.first { LaunchBot.id($0.server, $0.bot) == launchBot }
        return Menu {
            Picker("Open bot at launch", selection: $launchBot) {
                Text("Off").tag("")
                ForEach(bots, id: \.bot.id) { b in
                    Text(store.live.count > 1 ? "\(b.bot.name) · \(store.name(of: b.server))" : b.bot.name)
                        .tag(LaunchBot.id(b.server, b.bot))
                }
            }
        } label: {
            SettingsRow("Open bot at launch", icon: "bubble.left", value: picked?.bot.name ?? "Off", trailing: "chevron.up.chevron.down")
        }
    }

    private var version: String {
        let info = Bundle.main.infoDictionary
        return "\(info?["CFBundleShortVersionString"] as? String ?? "?") (\(info?["CFBundleVersion"] as? String ?? "?"))"
    }
}

// MARK: Pieces

/// A card per server and Add server. Past `limit`, the rest sit behind an All servers row.
private struct ServerCards: View {
    @Environment(Store.self) private var store
    let limit: Int?
    @State private var adding = false

    var body: some View {
        // The full page leads with Add server; Settings keeps it under its few.
        let addCard = Button { adding = true } label: { AddServerCard(first: store.listedServers.isEmpty) }
        VStack(spacing: Theme.Space.s) {
            if limit == nil { addCard }
            ForEach(store.listedServers.prefix(limit ?? .max)) { s in
                NavigationLink(value: SettingsPage.server(s.id)) { ServerCard(server: s) }
            }
            if let limit, store.listedServers.count > limit {
                RowGroup {
                    NavigationLink(value: SettingsPage.servers) {
                        SettingsRow("All servers", value: "\(store.listedServers.count)")
                    }
                }
                .accessibilityIdentifier("settings.allServers")
            }
            if limit != nil { addCard }
        }
        .buttonStyle(RowButtonStyle())
        .sheet(isPresented: $adding) { AddServerView(link: nil) }
    }
}

/// A server: two stacked units, each with its light. The holes are cut, so
/// whatever the glyph sits on shows through.
struct ServerGlyph: Shape {
    func path(in r: CGRect) -> Path {
        let s = r.width / 24
        var p = Path()
        for top in [2.0, 12.5] {
            p.addRoundedRect(in: CGRect(x: r.minX + s, y: r.minY + top * s, width: 22 * s, height: 8.5 * s),
                             cornerSize: CGSize(width: 2.5 * s, height: 2.5 * s), style: .continuous)
            p.addEllipse(in: CGRect(x: r.minX + 4.5 * s, y: r.minY + (top + 2.75) * s, width: 3 * s, height: 3 * s))
        }
        return p
    }
}

/// A 40pt icon tile on a raised card.
private struct Tile<Content: View>: View {
    var size: CGFloat = 40
    @ViewBuilder let content: Content

    var body: some View {
        content
            .frame(width: size, height: size)
            .background(Theme.tile, in: .rect(cornerRadius: Theme.Radius.tile, style: .continuous))
    }
}

/// Rows sharing one raised card, as a grouped list draws them.
struct RowGroup<Content: View>: View {
    var fill = Theme.raised
    var radius = Theme.Radius.lg
    @ViewBuilder let content: Content

    var body: some View {
        VStack(spacing: 0) { content }
            .background(fill, in: .rect(cornerRadius: radius, style: .continuous))
    }
}

struct RowDivider: View {
    var inset: CGFloat = Theme.Space.l

    var body: some View {
        Rectangle().fill(Theme.hairline).frame(height: 1).padding(.leading, inset)
    }
}

/// One 52pt row: an icon, a label, its value on the same line and size, and
/// where it goes.
struct SettingsRow: View {
    let label: String
    var icon: String?
    var value: String?
    var trailing: String?

    init(_ label: String, icon: String? = nil, value: String? = nil, trailing: String? = "chevron.right") {
        self.label = label
        self.icon = icon
        self.value = value
        self.trailing = trailing
    }

    var body: some View {
        HStack(spacing: Theme.Space.m) {
            if let icon {
                Image(systemName: icon).font(Theme.Font.body.font).foregroundStyle(Theme.secondary).frame(width: 20)
            }
            Text(label).foregroundStyle(Theme.text).frame(maxWidth: .infinity, alignment: .leading)
            if let value { Text(value).foregroundStyle(Theme.secondary).lineLimit(1) }
            if let trailing {
                Image(systemName: trailing).font(Theme.Font.footnoteStrong.font).foregroundStyle(Theme.tertiary).frame(width: 16)
            }
        }
        .font(Theme.Font.body)
        .padding(.leading, Theme.Space.l)
        .padding(.trailing, 14)
        .frame(minHeight: 52)
        .contentShape(.rect)
    }
}

/// A server's dot: green working, yellow needs the reader, dim on its way, grey when switched off.
struct StatusDot: View {
    @Environment(Store.self) private var store
    let server: UUID
    var size: CGFloat = 8

    var body: some View {
        Circle().fill(tone).frame(width: size, height: size)
    }

    private var tone: Color {
        if store.servers.first(where: { $0.id == server })?.on == false { return Theme.tertiary }
        return switch store.serverState[server] {
        case .connected?: store.loadErrors[server] == nil ? Theme.add : Theme.accent
        case .failed(let p)? where !p.retries: Theme.accent
        default: Theme.dim
        }
    }
}

private struct ServerCard: View {
    @Environment(Store.self) private var store
    let server: Server

    var body: some View {
        let connected = store.serverState[server.id] == .connected
        let update = connected && Releases.shared.newer(store.connection(server.id)?.welcome) != nil
        HStack(spacing: Theme.Space.m) {
            Tile { ServerGlyph().fill(connected ? Theme.text : Theme.secondary, style: FillStyle(eoFill: true)).frame(width: 20, height: 20) }
            VStack(alignment: .leading, spacing: 2) {
                Text(server.name).font(Theme.Font.body).foregroundStyle(Theme.text).lineLimit(1)
                HStack(spacing: 6) {
                    StatusDot(server: server.id, size: 7)
                    (Text("\(store.stateLabel(server.id)) · ").foregroundStyle(Theme.secondary)
                        + Text(update ? "Update available" : place)
                        .foregroundStyle(update ? Theme.accent : Theme.tertiary))
                        .font(Theme.Font.footnote)
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Chevron(open: false)
        }
        .padding(.vertical, Theme.Space.m)
        .padding(.horizontal, 14)
        .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
        .contentShape(.rect)
    }

    /// Its host, or the paired server a relayed one is reached through.
    private var place: String {
        if let via = server.via { return "via \(store.name(of: via.parent))" }
        return socketURL(server.url)?.host() ?? server.url
    }
}

private struct AddServerCard: View {
    /// No server yet: the card says what a server is.
    let first: Bool

    var body: some View {
        HStack(spacing: Theme.Space.m) {
            Tile { Image(systemName: "plus").font(Theme.Font.headline.font).foregroundStyle(Theme.text) }
            VStack(alignment: .leading, spacing: 2) {
                Text("Add server").font(Theme.Font.body).foregroundStyle(Theme.text)
                if first {
                    Text("Pair with a machine running Wain.").font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Chevron(open: false)
        }
        .padding(.vertical, Theme.Space.m)
        .padding(.horizontal, 14)
        .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
        .contentShape(.rect)
    }
}

/// A labelled field, 52pt: the label in a 72pt lane, the value beside it at
/// the same size. A long value shows its middle elided until edited.
private struct FieldRow: View {
    let label: String
    @Binding var text: String
    let prompt: String
    @FocusState private var focused: Bool

    var body: some View {
        let elide = !focused && !text.isEmpty
        HStack(spacing: Theme.Space.m) {
            Text(label).foregroundStyle(Theme.secondary).frame(width: 72, alignment: .leading)
            ZStack(alignment: .leading) {
                // Not a SecureField: iOS would offer to save a pasted server token as a password.
                TextField(label, text: $text, prompt: Text(prompt).foregroundStyle(Theme.tertiary))
                    .focused($focused)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .opacity(elide ? 0 : 1)
                    .accessibilityLabel(label)
                if elide {
                    Text(text).lineLimit(1).truncationMode(.middle).allowsHitTesting(false).accessibilityHidden(true)
                }
            }
            .foregroundStyle(Theme.text)
        }
        .font(Theme.Font.body)
        .padding(.horizontal, Theme.Space.l)
        .frame(minHeight: 52)
        .contentShape(.rect)
        .onTapGesture { focused = true }
    }
}

// MARK: A server

/// One server: its state and the cure, its name, address and token, and removing it.
struct ServerDetail: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    let id: UUID
    @State private var name = ""
    @State private var token = ""
    @State private var removing = false
    @State private var copied = false
    @State private var scanning = false
    @State private var updating = false
    /// Why the last Update failed, said in the card: the app's toast sits behind this sheet.
    @State private var updateError: String?

    private var server: Server? { store.servers.first { $0.id == id } }

    var body: some View {
        ScrollView {
            if let server {
                VStack(spacing: Theme.Space.xl) {
                    if let via = server.via {
                        VStack(alignment: .leading, spacing: Theme.Space.s) {
                            stateRow(server)
                            Text("Reached through \(store.name(of: via.parent)), which shares it. It goes when \(store.name(of: via.parent)) stops sharing.")
                                .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.horizontal, Theme.Space.xs)
                        }
                        statusCard
                    } else {
                        VStack(alignment: .leading, spacing: Theme.Space.s) {
                            onRow(server)
                            Text(server.on ? "Off stops this phone connecting and hides its tasks. Nothing stops on the server."
                                           : "Its tasks are hidden until you turn it back on. They keep running on \(server.name).")
                                .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.horizontal, Theme.Space.xs)
                        }
                        statusCard
                        VStack(alignment: .leading, spacing: Theme.Space.s) {
                            RowGroup(fill: Theme.card, radius: Theme.Radius.group) {
                                FieldRow(label: "Name", text: $name, prompt: server.name)
                                    .submitLabel(.done)
                                    .onSubmit(rename)
                                RowDivider()
                                address(server.url)
                                RowDivider()
                                FieldRow(label: "Token", text: $token, prompt: "Paste a new token")
                                    .onChange(of: token) { _, _ in
                                        guard let fresh = newToken else { return }
                                        store.updateToken(id, fresh)
                                        token = ""
                                        Haptic.success()
                                    }
                            }
                            Text("A whole connect line works too.")
                                .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                                .padding(.horizontal, Theme.Space.xs)
                        }
                        Button { removing = true } label: {
                            Text("Remove server").font(Theme.Font.body).foregroundStyle(Theme.destructive)
                                .padding(.horizontal, Theme.Space.l)
                                .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
                                .background(Theme.card, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
                        }
                        .buttonStyle(RowButtonStyle())
                    }
                }
                .padding(.horizontal, Theme.Space.l)
                .padding(.top, Theme.Space.m)
            }
        }
        .background(Theme.page.ignoresSafeArea())
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle(server?.name ?? "Server")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { name = server?.name ?? "" }
        .onDisappear(perform: rename)
        .sheet(isPresented: $scanning) {
            PairScanner { link in
                store.updateToken(id, link.token)
                scanning = false
                Haptic.success()
            }
        }
        .confirmationDialog("Remove \(server?.name ?? "this server")?", isPresented: $removing, titleVisibility: .visible) {
            Button("Remove", role: .destructive) {
                if let server { store.removeServer(server) }
                dismiss()
            }
        } message: {
            Text("Its sessions keep running there. This phone stops showing them.")
        }
    }

    private var welcome: Welcome? { store.connection(id)?.welcome }
    private var connected: Bool { store.serverState[id] == .connected }

    /// The phone's switch for this server, carrying its live state beside it.
    private func onRow(_ server: Server) -> some View {
        Toggle(isOn: Binding(get: { server.on }, set: { Haptic.select(); store.setServerOn(id, $0) })) {
            state(server)
        }
        .toggleStyle(SwitchStyle())
        .font(Theme.Font.body)
        .padding(.leading, Theme.Space.l)
        .padding(.trailing, 14)
        .frame(height: 52)
        .background(Theme.card, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
        .accessibilityIdentifier("server.on")
    }

    /// A relayed server's row: its state alone, since it follows the server it
    /// goes through and has no switch of its own.
    private func stateRow(_ server: Server) -> some View {
        state(server)
            .font(Theme.Font.body)
            .padding(.horizontal, Theme.Space.l)
            .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
            .background(Theme.card, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
    }

    private func state(_ server: Server) -> some View {
        HStack(spacing: Theme.Space.s) {
            StatusDot(server: id)
            Text(store.stateLabel(id)).foregroundStyle(Theme.text)
            if server.on, connected, let w = welcome {
                Text(w.macApp ? "Wain \(w.version ?? "")" : "wain \(w.release ?? w.version ?? "")")
                    .foregroundStyle(Theme.tertiary).lineLimit(1)
            }
        }
    }

    /// What is wrong and its cure, else an update and its button; nothing when neither.
    @ViewBuilder private var statusCard: some View {
        if let health = store.health(id) {
            card(title: health.title, needsYou: health.needsYou) {
                if let detail = health.detail { Text(detail) }
                if let until = health.until { Countdown(until: until) }
            } button: {
                switch health.action {
                case .fix? where store.serverState[id] == .failed(.auth):
                    Button("Scan QR code") { scanning = true }
                case .retry?:
                    Button("Retry") { Haptic.tap(); Task { await store.retry(id) } }
                default: EmptyView()
                }
            }
        } else if connected, let w = welcome, let newer = Releases.shared.newer(w) {
            card(title: "Update available", needsYou: true) {
                if w.macApp {
                    Text("\(newer) is out. Update Wain on that Mac.")
                } else {
                    Text(updating ? "Updating. It restarts once no turn is running." : "\(newer) is out. It restarts once no turn is running.")
                    if let updateError { Text(sentence(updateError)).foregroundStyle(Theme.destructive) }
                }
            } button: {
                if !w.macApp { Button("Update", action: update).disabled(updating) }
            }
        }
    }

    private func card<Detail: View, Action: View>(title: String, needsYou: Bool, @ViewBuilder detail: () -> Detail,
                                                  @ViewBuilder button: () -> Action) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.m) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(Theme.Font.subhead).foregroundStyle(needsYou ? Theme.accent : Theme.text)
                Group { detail() }
                    .font(Theme.Font.footnote)
                    .foregroundStyle(Theme.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            button().buttonStyle(CapsuleButtonStyle())
        }
        .padding(Theme.Space.l)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.card, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
    }

    private func address(_ url: String) -> some View {
        Button {
            UIPasteboard.general.string = url
            Haptic.tap()
            copied = true
        } label: {
            HStack(spacing: Theme.Space.m) {
                Text("Address").foregroundStyle(Theme.secondary).frame(width: 72, alignment: .leading)
                Text(url).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: copied ? "checkmark" : "doc.on.doc").foregroundStyle(Theme.tertiary).frame(width: 18)
            }
            .font(Theme.Font.body)
            .padding(.horizontal, Theme.Space.l)
            .frame(minHeight: 52)
            .contentShape(.rect)
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityLabel("Copy address")
        .accessibilityValue(url)
    }

    /// `update_server` on the server's own channel; it answers once the new
    /// binary is in, and restarts onto it when idle.
    private func update() {
        updating = true
        updateError = nil
        let beta = welcome?.release?.contains("-") == true
        Task {
            do {
                let said: String = try await store.call(id, "update_server", ["channel": .string(beta ? "beta" : "stable")],
                                                        timeout: .seconds(320))
                if said == "current" { updating = false }
            } catch {
                updating = false
                updateError = error.localizedDescription
            }
        }
    }

    /// A bare token, or the token out of a pasted connect line.
    private var newToken: String? {
        let t = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.count == 64, t.allSatisfy(\.isHexDigit) { return t }
        return parseConnectLine(t)?.token
    }

    private func rename() {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        if !trimmed.isEmpty, trimmed != server?.name { store.renameServer(id, to: trimmed) }
    }
}

/// The newest stable releases, read as the desktop's `servers.rs` reads them:
/// the CLI's for a `wain-serve`, the app's for Wain on a Mac.
@MainActor @Observable
final class Releases {
    static let shared = Releases()
    private(set) var cli: String?
    private(set) var app: String?
    @ObservationIgnored private var read: Date?

    /// R2's channel file and update feed, which release-cli.yml and release.yml write.
    nonisolated static let cliFile = URL(string: "https://downloads.wainhq.com/cli/stable.json")!
    nonisolated static let appFile = URL(string: "https://downloads.wainhq.com/updates/stable.json")!
    /// The fallback until the repo goes private (#268): every release tag.
    nonisolated static let github = URL(string: "https://api.github.com/repos/ismatbabirli/wain/releases?per_page=100")!

    /// At most hourly: GitHub, the fallback, allows 60 unauthenticated reads an hour per address.
    func refresh() async {
        if let read, read.timeIntervalSinceNow > -3600 { return }
        guard let found = await Self.read({ url in
            guard let (data, response) = try? await URLSession.shared.data(from: url),
                  (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
            return data
        }) else { return }
        read = .now
        (cli, app) = found
    }

    /// The newest stable CLI and app versions: R2's two files, or GitHub's tags
    /// where either cannot be read. `get` fetches a URL's body, nil on any failure.
    nonisolated static func read(_ get: (URL) async -> Data?) async -> (cli: String?, app: String?)? {
        struct File: Decodable { let version: String }
        func version(_ url: URL) async -> String? {
            guard let data = await get(url) else { return nil }
            return try? JSONDecoder().decode(File.self, from: data).version
        }
        if let cli = await version(cliFile), let app = await version(appFile) { return (cli, app) }
        struct Release: Decodable { let tag_name: String }
        guard let data = await get(github), let list = try? JSONDecoder().decode([Release].self, from: data) else { return nil }
        func newest(_ prefix: String) -> String? {
            list.map(\.tag_name).filter { $0.hasPrefix(prefix) && !$0.contains("-", after: prefix) }
                .map { String($0.dropFirst(prefix.count)) }
                .max { $0.compare($1, options: .numeric) == .orderedAscending }
        }
        return (newest("cli-v"), newest("v"))
    }

    /// The release a server is behind, or nil: a local or dev build is never offered one.
    func newer(_ w: Welcome?) -> String? {
        guard let w else { return nil }
        let (running, newest) = w.macApp ? (w.version, app) : (w.release, cli)
        guard let running, let newest, Self.behind(running, newest) else { return nil }
        return newest
    }

    /// Whether `running` is older than the stable `newest`. A beta sorts below its own release.
    nonisolated static func behind(_ running: String, _ newest: String) -> Bool {
        let base = running.split(separator: "-").first.map(String.init) ?? running
        switch newest.compare(base, options: .numeric) {
        case .orderedDescending: return true
        case .orderedSame: return base != running
        default: return false
        }
    }
}

private extension String {
    /// Whether `char` appears past a prefix: a prerelease's `-`, not `cli-v`'s.
    func contains(_ char: Character, after prefix: String) -> Bool { dropFirst(prefix.count).contains(char) }
}

// MARK: Adding one

/// Adds a server by its QR code, or by address and token typed or pasted.
struct AddServerView: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    var link: PairLink?
    var scanFirst = false
    @State private var address = ""
    @State private var token = ""
    @State private var name = ""
    @State private var scanning = false
    /// Filled from a connect line or a link, which the footer says.
    @State private var filled = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.xl) {
                    Button { scanning = true } label: {
                        HStack(spacing: 14) {
                            Tile(size: 44) {
                                Image(systemName: "qrcode.viewfinder").font(Theme.Font.title.font).foregroundStyle(Theme.text)
                            }
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Scan QR code").font(Theme.Font.headline).foregroundStyle(Theme.text)
                                Text("From wain server pair or Remote access.")
                                    .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                                    .multilineTextAlignment(.leading)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            Chevron(open: false)
                        }
                        .padding(14)
                        .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
                        .contentShape(.rect)
                    }
                    .buttonStyle(RowButtonStyle())
                    .accessibilityLabel("Scan QR code")

                    VStack(alignment: .leading, spacing: Theme.Space.s) {
                        GroupLabel("Or paste it")
                        RowGroup(radius: Theme.Radius.group) {
                            FieldRow(label: "Address", text: $address, prompt: "wss:// or ws://host:port")
                                .onChange(of: address) { _, text in
                                    // A pasted connect line carries both halves.
                                    if let line = parseConnectLine(text), line.url != text {
                                        address = line.url
                                        token = line.token
                                        filled = true
                                    }
                                }
                            RowDivider(inset: 0)
                            FieldRow(label: "Token", text: $token, prompt: "64 characters")
                            RowDivider(inset: 0)
                            FieldRow(label: "Name", text: $name, prompt: "Optional")
                        }
                        Group {
                            if let existing {
                                Text("This server is already added as \(existing.name).")
                                    .foregroundStyle(Theme.secondary)
                            } else {
                                Text(filled ? "Filled from the pasted connect line." : "A whole connect line fills both at once.")
                                    .foregroundStyle(Theme.tertiary)
                            }
                        }
                        .font(Theme.Font.footnote)
                            .padding(.horizontal, Theme.Space.xs)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 14)
            }
            .background(Theme.card.ignoresSafeArea())
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Add server")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(existing == nil ? "Add" : "Update") {
                        guard let parsed else { return }
                        let trimmed = name.trimmingCharacters(in: .whitespaces)
                        store.addServer(name: trimmed.isEmpty ? (host ?? "Server") : trimmed, url: parsed.url, token: parsed.token)
                        Haptic.success()
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(parsed == nil)
                }
            }
            .sheet(isPresented: $scanning) {
                PairScanner { fill($0); scanning = false }
            }
            .onAppear {
                link.map(fill)
                if scanFirst { scanning = true }
            }
        }
    }

    private func fill(_ link: PairLink) {
        address = link.url
        token = link.token
        name = link.name ?? ""
        filled = true
    }

    private var parsed: (url: String, token: String)? {
        parseConnectLine("\(address) \(token.trimmingCharacters(in: .whitespacesAndNewlines))")
    }
    private var host: String? { parsed.flatMap { socketURL($0.url)?.host } }
    /// Already saved: Add would draw its bots and sessions twice.
    private var existing: Server? { parsed.flatMap { store.saved(url: $0.url, token: $0.token) } }
}

// MARK: Dictation

/// What turns the phone's voice into text — Apple's model on the phone or a
/// server — the record tones, and the microphone's permission.
struct DictationSettings: View {
    @Environment(Store.self) private var store
    @AppStorage(Dictations.serverKey) private var pick = ""
    @AppStorage(Dictations.soundsKey) private var sounds = true
    @Environment(\.scenePhase) private var phase
    @State private var mic = AVAudioApplication.shared.recordPermission
    private var apple: AppleSpeech { .shared }

    var body: some View {
        ScrollView {
            VStack(spacing: 28) {
                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    GroupLabel("Transcribe on").padding(.horizontal, Theme.Space.m)
                    RowGroup {
                        appleRow
                        ForEach(store.listedServers, id: \.id) { s in
                            RowDivider(inset: 48)
                            serverRow(s)
                        }
                    }
                    if let footer { GroupLabel(footer).padding(.horizontal, Theme.Space.m) }
                }
                RowGroup {
                    Toggle("Start and stop sounds", isOn: $sounds)
                        .toggleStyle(SwitchStyle())
                        .font(Theme.Font.body)
                        .padding(.leading, Theme.Space.l).padding(.trailing, 14)
                        .frame(minHeight: 52)
                    RowDivider()
                    Button { UIApplication.shared.open(URL(string: UIApplication.openSettingsURLString)!) } label: {
                        SettingsRow("Microphone", value: micLabel, trailing: "arrow.up.right")
                    }
                    .buttonStyle(RowButtonStyle())
                }
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.top, Theme.Space.m)
        }
        .background(Theme.card.ignoresSafeArea())
        .foregroundStyle(Theme.text)
        .navigationTitle("Dictation")
        .navigationBarTitleDisplayMode(.inline)
        .task { await apple.refresh() }
        // Back from the system's Settings, where it may have changed.
        .onChange(of: phase) { _, now in if now == .active { mic = AVAudioApplication.shared.recordPermission } }
    }

    private var footer: String? {
        switch store.dictationEngine(pick) {
        case .apple: "Your voice is turned into text on this \(AppleSpeech.device) and never leaves it."
        case .server: "Your voice is turned into text on this server."
        case nil: nil
        }
    }

    /// Shown on every iOS, so an older phone learns what it is missing.
    private var appleRow: some View {
        let detail: String? = switch apple.status {
        case .needsNewerOS: "Needs iOS 26 and above"
        case .unsupported: "Not available in your language"
        case .checking, .needsDownload, .ready: "On device, private"
        case .downloading(let done): "Downloading model, \(Int(done * 100))%"
        }
        return row(able: apple.usable, chosen: store.dictationEngine(pick) == .apple, name: AppleSpeech.device, detail: detail) {
            Image(systemName: AppleSpeech.device == "iPad" ? "ipad" : "iphone").font(.system(size: 17)).foregroundStyle(Theme.secondary)
        } pick: {
            pick = AppleSpeech.pick
            apple.download()
        }
    }

    private func serverRow(_ s: Server) -> some View {
        row(able: store.canDictate(s.id), chosen: store.dictationEngine(pick) == .server(s.id), name: s.name, detail: nil) {
            ServerGlyph().fill(Theme.secondary, style: FillStyle(eoFill: true))
        } pick: {
            pick = s.id.uuidString
        }
    }

    private func row(able: Bool, chosen: Bool, name: String, detail: String?,
                     @ViewBuilder icon: () -> some View, pick: @escaping () -> Void) -> some View {
        Button(action: pick) {
            HStack(spacing: Theme.Space.m) {
                icon().frame(width: 20, height: 20).opacity(able ? 1 : 0.45)
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).foregroundStyle(able ? Theme.text : Theme.tertiary).lineLimit(1)
                    if let detail { Text(detail).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if !able && detail == nil {
                    Text("Unavailable").foregroundStyle(Theme.tertiary)
                } else if chosen {
                    Image(systemName: "checkmark").font(Theme.Font.headline.font).foregroundStyle(Theme.text)
                }
            }
            .font(Theme.Font.body)
            .padding(.leading, Theme.Space.l).padding(.trailing, 14)
            .padding(.vertical, detail == nil ? 0 : Theme.Space.s)
            .frame(minHeight: 52)
            .contentShape(.rect)
        }
        .buttonStyle(RowButtonStyle())
        .disabled(!able)
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }

    private var micLabel: String {
        switch mic {
        case .granted: "Allowed"
        case .denied: "Not allowed"
        default: "Not asked yet"
        }
    }
}

// MARK: Notifications

/// Allow notifications, this phone's alone, then the reader's four switches (#224), which every
/// server that decides alerts holds and every device follows, and the chats with a setting of
/// their own. A server from before then shows no switches: it keeps the old per-kind ones.
struct NotificationSettings: View {
    @Environment(Store.self) private var store
    @AppStorage(Push.allowKey) private var on = true
    @State private var blocked = false
    @Environment(\.scenePhase) private var phase

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    RowGroup {
                        switchRow("Allow notifications", Binding(get: { on }, set: { v in Task { await Push.shared.set(v); await check() } }))
                    }
                    if blocked {
                        Link(destination: URL(string: UIApplication.openNotificationSettingsURLString)!) {
                            (Text("iOS has notifications off for Wain. ")
                                + Text("Turn them on in Settings.").foregroundStyle(Theme.text).underline())
                                .multilineTextAlignment(.leading)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                        .padding(.horizontal, Theme.Space.m)
                    }
                }
                if store.live.contains(where: { store.alertsOn($0.id) }) {
                    switches
                    NotifyChats()
                }
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.vertical, Theme.Space.m)
        }
        .background(Theme.card.ignoresSafeArea())
        .foregroundStyle(Theme.text)
        .navigationTitle("Notifications")
        .navigationBarTitleDisplayMode(.inline)
        // Back from iOS Settings is where the answer changes.
        .task(id: phase) { await check() }
    }

    private var switches: some View {
        let t = store.toggles
        return VStack(alignment: .leading, spacing: Theme.Space.s) {
            GroupLabel("Notify me about").padding(.horizontal, Theme.Space.s)
            RowGroup {
                KindSwitch(label: "Questions and approvals", detail: "Permission requests, questions, secrets and logins a task needs from you.",
                           on: t.asks) { var n = t; n.asks = $0; store.setToggles(n) }
                RowDivider()
                KindSwitch(label: "Messages to me", detail: "A bot or session writes to you: a finished job, a result, a problem it can't fix.",
                           on: t.messages) { var n = t; n.messages = $0; store.setToggles(n) }
                RowDivider()
                KindSwitch(label: "Ready to merge", detail: "A pull request is ready to land.",
                           on: t.ready) { var n = t; n.ready = $0; store.setToggles(n) }
                RowDivider()
                KindSwitch(label: "Failures", detail: "A session crashed, lost its connection or got stuck, and no bot is handling it.",
                           on: t.failures) { var n = t; n.failures = $0; store.setToggles(n) }
            }
            VStack(alignment: .leading, spacing: Theme.Space.s) {
                GroupLabel("Off stops that kind's banners, sounds and pushes. Unread marks and Waiting on you stay.")
                GroupLabel("Messages between bots, tasks and routines never notify you. To change this for one chat, ask a bot.")
                GroupLabel("Changes apply to all your devices. Allow notifications is for this iPhone only.")
            }
            .padding(.horizontal, Theme.Space.s)
        }
    }

    private func check() async {
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        blocked = on && status == .denied
    }
}

/// One of the four switches, its line under the label. At the accessibility sizes the switch
/// goes under the words, as iOS's own settings put it (the AX3 board).
private struct KindSwitch: View {
    let label: String
    let detail: String
    let on: Bool
    let set: (Bool) -> Void
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        let words = VStack(alignment: .leading, spacing: 2) {
            Text(label).font(Theme.Font.body).foregroundStyle(Theme.text)
            Text(detail).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).fixedSize(horizontal: false, vertical: true)
        }
        Group {
            if size.isAccessibilitySize {
                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    words
                    Toggle("", isOn: Binding(get: { on }, set: set)).toggleStyle(SwitchStyle()).labelsHidden().fixedSize()
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
            } else {
                Toggle(isOn: Binding(get: { on }, set: set)) { words }.toggleStyle(SwitchStyle())
            }
        }
        .padding(.leading, Theme.Space.l).padding(.trailing, 14).padding(.vertical, Theme.Space.m)
        .accessibilityIdentifier("notify.\(label)")
    }
}

// MARK: Chats

/// Automatic idle compaction (#515), on by default: the server's stored
/// switch, read and written on the first connected server — the machine
/// running the chats decides, so this phone only flips it there. Drawn from
/// what the server answers, never optimistically; hidden until a server can
/// be asked, rather than drawn guessing either way.
private struct IdleCompactionGroup: View {
    @Environment(Store.self) private var store
    @State private var on: Bool?
    /// A server from before the switch refuses the read: no row there,
    /// rather than a dead one.
    @State private var failed = false

    private var server: UUID? {
        store.live.first { store.connection($0.id) != nil }?.id
    }

    var body: some View {
        Group {
            if server != nil, !failed {
                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    GroupLabel("Chats")
                    RowGroup {
                        switchRow("Automatic idle compaction",
                                  detail: "Shortens long idle chats to lower the cost of your next message.",
                                  Binding(get: { on ?? true }, set: { set($0) }))
                            .disabled(on == nil)
                    }
                }
            }
        }
        .task(id: server) {
            guard let server, on == nil else { return }
            do {
                on = try await store.call(server, "idle_compaction_enabled", as: Bool.self)
            } catch {
                failed = true
            }
        }
    }

    private func set(_ value: Bool) {
        guard let server else { return }
        Task {
            if let said: Bool = try? await store.call(server, "set_idle_compaction", ["enabled": .bool(value)]) {
                on = said
            }
        }
    }
}

// MARK: Privacy

/// Usage counts and crash reports, a switch each, both on by default; `Analytics` reads them per event.
struct PrivacySettings: View {
    @AppStorage(Analytics.usageKey) private var usage = true
    @AppStorage(Analytics.crashKey) private var crashes = true

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.s) {
                RowGroup {
                    switchRow("Share usage data", detail: "Which version you run and the days you open it, under a random id.", $usage)
                    RowDivider()
                    switchRow("Send crash reports", detail: "Where Wain broke in its own code. Never the error's text.", $crashes)
                }
                Link(destination: URL(string: "https://wainhq.com/docs/reference/privacy")!) {
                    (Text("The ") + Text("privacy policy").foregroundStyle(Theme.text).underline()
                        + Text(" lists every field Wain sends, and what it never sends."))
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                .padding(.horizontal, Theme.Space.m)
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.top, Theme.Space.m)
        }
        .background(Theme.card.ignoresSafeArea())
        .foregroundStyle(Theme.text)
        .navigationTitle("Privacy")
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: usage || crashes) { _, any in if !any { Analytics.forget() } }
    }
}

/// Settings' Open bot at launch: the bot whose chat a launch opens, empty for off.
enum LaunchBot {
    static let key = "launch.bot"
    /// What the pick is kept as: a bot's id on its own server.
    static func id(_ server: UUID, _ bot: Bot) -> String { "\(server.uuidString)/\(bot.id)" }

    /// The picked bot, from the list as it stands: the cache on a cold launch, before any server answers.
    @MainActor static func bot(_ store: Store) -> (server: UUID, bot: Bot)? {
        let pick = UserDefaults.standard.string(forKey: key) ?? ""
        return pick.isEmpty ? nil : store.allBots.first { id($0.server, $0.bot) == pick }
    }
}

func switchRow(_ label: String, _ on: Binding<Bool>) -> some View {
    Toggle(label, isOn: on)
        .toggleStyle(SwitchStyle())
        .font(Theme.Font.body)
        .padding(.leading, Theme.Space.l).padding(.trailing, 14)
        .frame(minHeight: 52)
}

/// A switch with a line under its label saying what it does.
private func switchRow(_ label: String, detail: String, _ on: Binding<Bool>) -> some View {
    Toggle(isOn: on) {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
            Text(detail).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).fixedSize(horizontal: false, vertical: true)
        }
    }
    .toggleStyle(SwitchStyle())
    .font(Theme.Font.body)
    .padding(.leading, Theme.Space.l).padding(.trailing, 14).padding(.vertical, Theme.Space.m)
}

/// One bot's Auto merge switch: on the moment it moves, as the desktop's is.
private struct AutoMergeSwitch: View {
    @Environment(Store.self) private var store
    let server: UUID
    let bot: Bot
    let machine: String?
    @State private var failed = false

    var body: some View {
        Toggle(isOn: Binding(get: { bot.autoMerge == true }, set: { on in Task { await set(on) } })) {
            HStack(spacing: Theme.Space.m) {
                BotFace(bot: bot, size: 28)
                VStack(alignment: .leading, spacing: 1) {
                    Text(machine.map { "\(bot.name) · \($0)" } ?? bot.name).lineLimit(1)
                    if failed {
                        Text("Couldn't change Auto merge").font(Theme.Font.footnote).foregroundStyle(Theme.destructive)
                    }
                }
            }
        }
        .toggleStyle(SwitchStyle())
        .font(Theme.Font.body)
        .padding(.leading, Theme.Space.l).padding(.trailing, 14)
        .frame(minHeight: 52)
    }

    private func set(_ on: Bool) async {
        failed = false
        do { try await store.setAutoMerge(server, bot, on) } catch {
            failed = true
            Haptic.error()
        }
    }
}
