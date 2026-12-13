import SwiftUI
import ThinkingOrbs
import UIKit

/// One dev server the desktop's Browser tab lists; `local_servers.rs`'s `LocalServer`.
struct LocalServer: Decodable, Hashable {
    let port: Int
    let process: String
    /// Started under the session's agent, as against by hand in its checkout.
    let mine: Bool
    /// Its public link, where somebody shared it.
    let share: String?
}

extension ServerBrowsers.Metrics {
    /// The screen less the page's chrome: what a take starts at before the page measures its stage.
    @MainActor static var screen: Self {
        let size = (UIApplication.shared.connectedScenes.first as? UIWindowScene)?.screen.bounds.size ?? CGSize(width: 390, height: 844)
        let scale = Int(UITraitCollection.current.displayScale.rounded())
        return Self(width: Int(size.width), height: Int(size.height) - 220, scale: min(3, max(1, scale)))
    }
}

/// The session view's way in: a toolbar button opening the server list.
struct LocalServersButton: ViewModifier {
    let key: SessionKey
    /// Off in a bot's chat, whose folder runs no dev server.
    var shown = true
    @State private var open = false

    func body(content: Content) -> some View {
        content
            .toolbar { if shown { Button("Local servers", systemImage: "globe") { open = true } } }
            .sheet(isPresented: $open) { LocalServersView(key: key) }
    }
}

/// A session's dev servers on its machine, each shareable by public link.
/// Nothing on the wire announces a server or a share, so the list is re-read
/// every 5s while on screen, the desktop's own rhythm.
struct LocalServersView: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    let key: SessionKey
    /// The port a terminal's `localhost` link named: its row is ringed (#271).
    var focus: Int? = nil

    @State private var servers: [LocalServer]?
    @State private var readError: String?
    @State private var sharing: (port: Int, since: Date)?
    /// A new link waits on its own certificate, about half a minute.
    @State private var settingUp = false
    @State private var failures: [Int: String] = [:]
    @State private var copied: URL?

    var body: some View {
        NavigationStack {
            content
                .navigationTitle("Local servers")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("Done") { dismiss() } }
                .background(Theme.card.ignoresSafeArea())
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(Theme.card)
        .task {
            while !Task.isCancelled {
                await read()
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    /// A server session's own browser gets a section of its own (#168). A
    /// Mac's sessions browse in its app's browser while it is open, which the
    /// section says (#210); with the app closed it shows once it holds tabs.
    private var browserShown: Bool {
        guard let welcome = store.connection(key.server)?.welcome else { return false }
        return !welcome.isApp || store.browsers.appHosted.contains(key.server) || store.browsers.list(key)?.tabs.isEmpty == false
    }

    @ViewBuilder private var content: some View {
        if servers?.isEmpty == false || browserShown {
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    if let servers, !servers.isEmpty {
                        if browserShown { SectionLabel(text: "Running on \(store.name(of: key.server))") }
                        ForEach(servers, id: \.port) { row($0) }
                    }
                    if browserShown {
                        ServerBrowserSection(key: key).padding(.top, servers?.isEmpty == false ? Theme.Space.m : 0)
                    }
                    if servers?.isEmpty == false {
                        Text("A public link is one anyone can open, until you stop it.")
                            .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                            .padding(.horizontal, Theme.Space.l)
                            .padding(.top, Theme.Space.xs)
                    }
                }
                .padding(.horizontal, Theme.Space.l)
                // The side inset again, so the first row clears the header's border.
                .padding(.top, Theme.Space.l)
            }
        } else if servers != nil {
            empty("globe", title: "No servers running",
                  message: "Dev servers this task starts, or ones started in its checkout, show here.")
        } else if let readError {
            empty("exclamationmark.triangle", title: "Couldn't list servers", message: readError) {
                Button("Try again") { Task { await read() } }
                    .buttonStyle(PillButtonStyle())
                    .padding(.top, 14)
            }
        } else {
            Orb(.loading, size: 32, label: "Loading").frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    /// The sheet's own empty state: smaller than `EmptyState`, since the
    /// sheet's title is already a Headline and a full-width button is heavy here.
    private func empty(_ symbol: String, title: String, message: String,
                       @ViewBuilder action: () -> some View = { EmptyView() }) -> some View {
        VStack(spacing: 6) {
            Image(systemName: symbol).font(.largeTitle).foregroundStyle(Theme.tertiary)
            Text(title).font(Theme.Font.headline).foregroundStyle(Theme.text).padding(.top, Theme.Space.s)
            Text(message).font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
                .multilineTextAlignment(.center).frame(maxWidth: 280)
            action()
        }
        .padding(.bottom, 60)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func row(_ s: LocalServer) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.m) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: "localhost:\(s.port)").font(Theme.Font.body).foregroundStyle(Theme.text)
                Text(s.mine ? "\(s.process) · started by this task" : s.process)
                    .font(Theme.Font.footnote).foregroundStyle(Theme.secondary).lineLimit(1)
            }
            if let link = s.share.flatMap(URL.init(string:)) {
                shared(link, port: s.port)
            } else if let sharing, sharing.port == s.port {
                waiting(since: sharing.since)
            } else {
                Button { share(s.port) } label: {
                    Label("Get public link", systemImage: "link").labelStyle(GapLabel())
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(PillButtonStyle(fill: Theme.tile, height: 40))
                .disabled(sharing != nil)
            }
            if let failure = failures[s.port] {
                Text(failure).font(Theme.Font.subhead).foregroundStyle(Theme.destructive).textSelection(.enabled)
            }
        }
        .padding(.vertical, 14)
        .padding(.horizontal, Theme.Space.l)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.lg, style: .continuous))
        .overlay {
            if s.port == focus {
                RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous).strokeBorder(Theme.secondary, lineWidth: 1)
            }
        }
    }

    /// The share's wait, and past half a minute what it is waiting on, so a
    /// stalled relay reads as one rather than as a spinner.
    private func waiting(since: Date) -> some View {
        TimelineView(.periodic(from: since, by: 5)) { context in
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: Theme.Space.s) {
                    Orb(.working, size: 18)
                    Text(settingUp ? "Getting a certificate…" : "Creating link…")
                        .font(Theme.Font.subhead).foregroundStyle(Theme.secondary).shimmer()
                }
                if context.date.timeIntervalSince(since) >= 30 {
                    Text(settingUp
                        ? "A new link gets a certificate of its own, which can take a minute or two. It shows here once it's up, or why it failed."
                        : "Still waiting on the relay. The link shows here once it's up, or why it failed.")
                        .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                }
            }
        }
    }

    private func shared(_ link: URL, port: Int) -> some View {
        HStack(spacing: Theme.Space.s) {
            Link(destination: link) {
                HStack(spacing: Theme.Space.s) {
                    Image(systemName: "link").font(Theme.Font.body.font).foregroundStyle(Theme.secondary)
                    Text(link.host() ?? link.absoluteString)
                        .font(Theme.Font.subhead).foregroundStyle(Theme.text)
                        .lineLimit(1).truncationMode(.middle)
                }
            }
            .buttonStyle(.plain)
            Spacer(minLength: 0)
            Button {
                UIPasteboard.general.url = link
                Haptic.tap()
                copied = link
                Task {
                    try? await Task.sleep(for: .seconds(2))
                    if copied == link { copied = nil }
                }
            } label: {
                Image(systemName: copied == link ? "checkmark" : "doc.on.doc")
            }
            .accessibilityLabel(copied == link ? "Copied" : "Copy link")
            ShareLink(item: link) { Image(systemName: "square.and.arrow.up") }
                .accessibilityLabel("Share link")
            Button { stop(port) } label: { Image(systemName: "xmark") }
                .accessibilityLabel("Stop sharing")
        }
        .buttonStyle(CircleButtonStyle())
    }

    private func read() async {
        do {
            let list: [LocalServer] = try await call("list_local_servers", ["sessionId": .string(key.id)])
            servers = list
            readError = nil
            // A share whose answer was lost with the socket can still land.
            for s in list where s.share != nil { failures[s.port] = nil }
        } catch {
            // A failed poll keeps the last list; only an empty sheet says why.
            readError = sentence(error)
        }
    }

    private func share(_ port: Int) {
        failures[port] = nil
        sharing = (port, Date())
        settingUp = false
        Task {
            if let ready: Bool = try? await call("share_ready", ["sessionId": .string(key.id), "port": JSON(port)]) {
                settingUp = !ready
            }
        }
        Task {
            do {
                // Past the server's own bounds (2 min to attach and certify),
                // so its sentence arrives rather than this side's timeout.
                let _: String = try await call("share_port", ["sessionId": .string(key.id), "port": JSON(port)],
                    timeout: .seconds(420))
            } catch {
                failures[port] = sentence(error)
            }
            sharing = nil
            await read()
        }
    }

    private func stop(_ port: Int) {
        Task {
            do {
                let _: JSON = try await call("stop_share", ["sessionId": .string(key.id), "port": JSON(port)])
            } catch {
                failures[port] = sentence(error)
            }
            await read()
        }
    }

    private func call<T: Decodable>(_ cmd: String, _ args: [String: JSON] = [:], timeout: Duration = .seconds(60)) async throws -> T {
        guard let c = store.connection(key.server) else { throw WainError("Not connected") }
        return try await c.call(cmd, args, timeout: timeout)
    }
}

/// Icon and title 6pt apart, the share pill's spacing.
private struct GapLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 6) { configuration.icon; configuration.title }
    }
}

/// A section's small heading, with the server mark where it names the browser.
private struct SectionLabel: View {
    let text: String
    var glyph = false

    var body: some View {
        HStack(spacing: 6) {
            if glyph { ServerGlyph().fill(Theme.secondary, style: FillStyle(eoFill: true)).frame(width: 14, height: 14) }
            Text(text).font(Theme.Font.footnoteStrong).foregroundStyle(Theme.secondary)
        }
        .padding(.horizontal, Theme.Space.xs)
    }
}

/// The session's own browser on its server (#168): a row per tab, each opening
/// it live, and the way to log in to a site before any agent asks. While the
/// server still fetches its browser (#169) that says so instead, and a site
/// asked for meanwhile opens once it is ready.
private struct ServerBrowserSection: View {
    @Environment(Store.self) private var store
    let key: SessionKey

    @State private var showing: Shown?
    @State private var logging = false
    @State private var site = ""
    @State private var opening = false
    /// A site asked for while the browser was not there yet.
    @State private var waiting: String?
    @State private var error: String?
    @State private var setup: BrowserSetup?
    @State private var round = 0
    @FocusState private var focused: Bool

    struct Shown: Identifiable {
        let tab: Int
        var id: Int { tab }
    }

    private var name: String { store.name(of: key.server) }
    private var welcome: Welcome? { store.connection(key.server)?.welcome }
    private var live: Bool { welcome?.liveBrowser != nil }
    private var connected: Bool { store.serverState[key.server] == .connected }
    private var list: ServerBrowserList? { store.browsers.list(key) }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            SectionLabel(text: "\(name)'s browser", glyph: true)
            if store.browsers.appHosted.contains(key.server) {
                // Its pages are in the Wain app on that machine (#210), alone.
                Text("Open Wain on \(name) to see this session's pages.")
                    .font(Theme.Font.subhead).foregroundStyle(Theme.text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.lg, style: .continuous))
            } else if !live {
                Text("Update \(name) to watch and drive its browser here.")
                    .font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
                    .padding(.horizontal, Theme.Space.xs)
            } else if let setup {
                BrowserSetupBlock(name: name, setup: setup, waiting: waiting != nil, retry: retry)
                    .padding(Theme.Space.l)
                    .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.lg, style: .continuous))
            } else {
                rows
            }
            if let error {
                Text(error).font(Theme.Font.subhead).foregroundStyle(Theme.destructive).textSelection(.enabled)
                    .padding(.horizontal, Theme.Space.xs)
            }
        }
        .task(id: "\(round)/\(live && connected)") { await pollSetup() }
        .onChange(of: setup) { was, now in
            if was != nil, now == nil, let waiting, !opening { open(waiting) }
        }
        .fullScreenCover(item: $showing) { ServerBrowserPage(key: key, tab: $0.tab) }
    }

    private var rows: some View {
        VStack(spacing: 0) {
            ForEach(list?.tabs ?? []) { tab in
                if tab.id != list?.tabs.first?.id { divider }
                Button { showing = Shown(tab: tab.id) } label: { row(tab) }
                    .buttonStyle(RowButtonStyle())
            }
            // This Mac's sessions browse in its app while it is open.
            if welcome?.isApp != true {
                if list?.tabs.isEmpty == false { divider }
                login
            }
        }
        .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.lg, style: .continuous))
    }

    private var divider: some View { Theme.hairline.frame(height: 0.5).padding(.leading, 48) }

    private func row(_ tab: ServerBrowserList.Tab) -> some View {
        let agent = store.browsers.doing(key, tab: tab.id) != nil && list?.driver == nil
        let host = URL(string: tab.url)?.host() ?? bareURL(tab.url)
        let who = list?.driver.map { store.browsers.drivingHere(key) ? "you're driving" : "driving on \($0.device)" }
            ?? (agent ? "agent is driving" : nil)
        return HStack(spacing: Theme.Space.m) {
            Image(systemName: "globe").font(.system(size: 12)).foregroundStyle(Theme.secondary)
                .frame(width: 20, height: 20)
                .background(Theme.tile, in: .rect(cornerRadius: 5, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                Text(tab.title.isEmpty ? host : tab.title).font(Theme.Font.body).foregroundStyle(Theme.text).lineLimit(1)
                Text(who.map { "\(host) · \($0)" } ?? bareURL(tab.url))
                    .font(Theme.Font.footnote).foregroundStyle(Theme.secondary).lineLimit(1).truncationMode(.middle)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Circle().fill(Theme.text).frame(width: 7, height: 7).opacity(agent ? 1 : 0)
        }
        .padding(.horizontal, Theme.Space.l)
        .padding(.vertical, 10)
    }

    @ViewBuilder private var login: some View {
        if logging {
            HStack(spacing: Theme.Space.s) {
                TextField("Site", text: $site, prompt: Text("Site, e.g. linear.app").foregroundStyle(Theme.tertiary))
                    .focused($focused)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .submitLabel(.go)
                    .onSubmit(submit)
                    .font(Theme.Font.subhead).foregroundStyle(Theme.text)
                    .padding(.horizontal, Theme.Space.m)
                    .frame(height: 40)
                    .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous).strokeBorder(Theme.border))
                Button("Open", action: submit)
                    .buttonStyle(PrimaryButtonStyle(height: 40))
                    .disabled(site.trimmingCharacters(in: .whitespaces).isEmpty || opening || !connected)
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.vertical, 10)
            .onAppear { focused = true }
        } else {
            Button { logging = true } label: {
                HStack(spacing: Theme.Space.m) {
                    Image(systemName: "rectangle.portrait.and.arrow.right").font(.system(size: 16))
                        .foregroundStyle(Theme.secondary).frame(width: 20)
                    Text("Log in to a site…").font(Theme.Font.body).foregroundStyle(Theme.text)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, Theme.Space.l)
                .frame(minHeight: 52)
            }
            .buttonStyle(RowButtonStyle())
        }
    }

    private func submit() {
        let s = site.trimmingCharacters(in: .whitespaces)
        if !s.isEmpty, !opening { open(s) }
    }

    /// Opens the site on the server with this phone already driving, then shows it.
    private func open(_ url: String) {
        guard let c = store.connection(key.server) else { return }
        opening = true
        error = nil
        waiting = url
        Task {
            defer { opening = false }
            do {
                let tab = try await store.browsers.open(c, key, site: url)
                waiting = nil
                // Sized once the page is up; the take is what matters first.
                try await store.browsers.take(c, key, tab: tab, metrics: .screen, device: UIDevice.current.model)
                logging = false
                site = ""
                showing = Shown(tab: tab)
            } catch {
                // Refused for want of a browser: the setup state says so, and the site waits for it.
                if await readSetup() != nil { return round += 1 }
                waiting = nil
                self.error = sentence(error)
            }
        }
    }

    private struct SetupAnswer: Decodable { let browser: JSON? }

    private func readSetup() async -> BrowserSetup? {
        guard let c = store.connection(key.server),
              let answer: SetupAnswer = try? await c.call("server_browser_setup") else { return nil }
        setup = BrowserSetup(answer.browser)
        return setup
    }

    /// Until the browser is ready; a server older than the command draws no setup state.
    private func pollSetup() async {
        guard live, connected, let c = store.connection(key.server) else { return setup = nil }
        while !Task.isCancelled {
            do {
                let answer: SetupAnswer = try await c.call("server_browser_setup")
                setup = BrowserSetup(answer.browser)
                if answer.browser?["state"]?.string == "ready" { return }
                try? await Task.sleep(for: .seconds(1))
            } catch {
                setup = nil
                if error.localizedDescription.contains("unknown command") { return }
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    private func retry() {
        guard let c = store.connection(key.server) else { return }
        Task {
            let _: JSON? = try? await c.call("server_browser_setup_retry")
            // Drawn at once: the server starts in a task of its own, so a read straight after can still say it failed.
            setup = .settingUp(percent: 0)
            try? await Task.sleep(for: .seconds(1))
            round += 1
        }
    }
}

/// The server's errors open lowercase, written to follow a colon.
private func sentence(_ error: Error) -> String {
    let s = error.localizedDescription
    return s.prefix(1).uppercased() + s.dropFirst()
}
