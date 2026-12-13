import SwiftTerm
import SwiftUI
import UIKit

// The built-in terminal on the phone (#271). Paper's "Wain — Design System" ›
// "iPhone — tabs" › "Built-in terminal" (4EK4-1), boards 16 to 26. The model and
// the wire are `Terminals.swift`; this file draws.

extension EnvironmentValues {
    /// Opens a terminal of the session on screen, full screen: a transcript row's Open.
    @Entry var openTerminal: ((String) -> Void)?
}

/// The terminal's own colours (Paper's 34 `--color-term-*` tokens), on the phone's page and ink.
enum TerminalTheme {
    static let light: [UInt32] = [0x1B1B1B, 0xBE2323, 0x007535, 0x8E5A00, 0x0062BF, 0x90349E, 0x006F80, 0x656565,
                                  0x606060, 0xB70002, 0x006E28, 0x874E00, 0x004CBB, 0x881998, 0x006A7D, 0x484848]
    static let dark: [UInt32] = [0x9B9B9B, 0xFD736D, 0x52CD86, 0xEEC55E, 0x67B0F9, 0xD689E3, 0x56D2DF, 0xD1D1D1,
                                 0xA6A6A6, 0xFF948C, 0x6FE79F, 0xF9DD73, 0x8CCAFF, 0xECA7F6, 0x80EBF7, 0xFAFAFA]
    static let selectionLight = UIColor(red: 0, green: 0x62 / 255, blue: 0xBF / 255, alpha: 0x29 / 255)
    static let selectionDark = UIColor(red: 0x67 / 255, green: 0xB0 / 255, blue: 0xF9 / 255, alpha: 0x2E / 255)
    /// The key row and its keys (board 18): white keys on the selected grey, grey keys on the dark card.
    static let row = Color(dark: 0x1A1A1A, light: 0xEBEBEB)
    static let key = Color(dark: 0x404040, light: 0xFFFFFF)
}

// MARK: The way in (board 16)

/// The session toolbar's terminal button beside Local servers, with the count;
/// the list it opens; and the terminal itself, full screen.
struct TerminalsButton: ViewModifier {
    @Environment(Store.self) private var store
    let key: SessionKey
    /// Off in a bot's chat, which opens no terminal.
    var shown = true
    @State private var listing = false
    @State private var picked: String?
    @State private var open: Shown?
    /// Needs-you terminals already raised on their own, so closing one keeps it closed.
    @State private var raised: Set<String> = []

    struct Shown: Identifiable, Equatable { let id: String }

    func body(content: Content) -> some View {
        let list = store.terminals.list(key)
        // The count covers the reader's own terminals only (#425): background
        // runs never add one, and a background run needing the reader is the
        // chat card's to raise, not this button's.
        let own = ownTerminals(list)
        let served = store.connection(key.server)?.welcome?.terminals != nil || !list.isEmpty
        let needsYou = own.first { $0.needsYou }
        content
            .toolbar {
                if shown && served {
                    Button { listing = true } label: {
                        HStack(spacing: 4) {
                            Image(systemName: needsYou == nil ? "apple.terminal" : "apple.terminal.fill")
                            if !own.isEmpty { Text("\(own.count)").font(Theme.Font.headline.font.monospacedDigit()) }
                        }
                        .foregroundStyle(needsYou == nil ? Theme.text : Theme.accent)
                    }
                    .accessibilityLabel("Terminals")
                    .accessibilityValue(needsYou.map { "\($0.title), needs you" } ?? (own.isEmpty ? "" : "\(own.count) open"))
                }
            }
            .sheet(isPresented: $listing, onDismiss: {
                if let picked { open = Shown(id: picked) }
                picked = nil
            }) {
                TerminalList(key: key) { id in
                    picked = id
                    listing = false
                }
            }
            .fullScreenCover(item: $open) { shown in TerminalScreen(key: key, id: shown.id) }
            .environment(\.openTerminal) { id in open = Shown(id: id) }
            // A password the agent's command asks for opens its terminal once
            // (board 24) — the reader's own terminals only; a background run's
            // needs-you is raised by its chat card instead (#425).
            .task(id: needsYou?.id) {
                guard shown, let t = needsYou, open == nil, !listing, !raised.contains(t.id) else { return }
                raised.insert(t.id)
                open = Shown(id: t.id)
            }
    }
}

/// A card over the dock for each background run that needs the reader
/// (#425): Open terminal lands on that run full screen, where a password can
/// be typed without it entering the chat. Raising it is the card's job — a
/// background run never raises its own screen.
struct TerminalNeedsYouCards: View {
    @Environment(Store.self) private var store
    @Environment(\.openTerminal) private var openTerminal
    let key: SessionKey

    var body: some View {
        ForEach(store.terminals.list(key).filter { $0.background && $0.needsYou }) { t in
            card(t)
        }
    }

    private func card(_ t: TerminalInfo) -> some View {
        let command = t.command?.text ?? t.agent?.command
        let first = command?.split(separator: " ").first.map(String.init) ?? t.title
        let title = t.waiting == "password" ? "\(first) needs your password" : "\(first) needs you"
        let machine = store.name(of: key.server)
        return VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "apple.terminal.fill").font(.system(size: 13))
                    Text(title).font(Theme.Font.subhead.font.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(2)
                }
                Text(command.map { "\($0) asks for your password." } ?? "A command asks for your password.")
                    .font(Theme.Font.body).foregroundStyle(Theme.text)
                HStack(spacing: 6) {
                    Image(systemName: "server.rack").font(.system(size: 12))
                    Text("in a background terminal on \(machine)").font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                }
                Button { openTerminal?(t.id) } label: {
                    HStack(spacing: 7) {
                        Image(systemName: "apple.terminal.fill").font(.system(size: 14))
                        Text("Open terminal")
                    }
                    .font(Theme.Font.subhead.font.weight(.semibold))
                    .foregroundStyle(Theme.onPrimary)
                    .padding(.horizontal, 16)
                    .frame(minHeight: 40)
                    .background(Theme.primary, in: .rect(cornerRadius: Theme.Radius.md, style: .continuous))
                    .fixedSize()
                }
                .buttonStyle(.plain)
                .padding(.top, 4)
            }
            .padding(16)
            .background(Theme.card, in: .rect(cornerRadius: Theme.Radius.lg, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous).strokeBorder(Theme.hairline, lineWidth: 0.5)
            }
            Text("Open terminal goes straight to this run in Background terminals. You type there; your password stays out of chat.")
                .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                .padding(.horizontal, 4).padding(.top, 8)
        }
        .padding(.horizontal, Theme.Space.l)
        .accessibilityElement(children: .contain)
    }
}

/// The session's terminals, the one that needs the reader first; New opens one in its folder.
struct TerminalList: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    let key: SessionKey
    /// Shows this terminal: the screen's own switcher passes the one it draws.
    var current: String?
    let pick: (String) -> Void
    @State private var opening = false
    @State private var error: String?
    /// The Background terminals tile (#425): collapsed until opened.
    @State private var expandedBackground = false
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let all = store.terminals.list(key)
        let list = ownTerminals(all)
        let backgrounds = sortedTerminals(backgroundTerminals(all))
        let stacked = typeSize.isAccessibilitySize
        VStack(alignment: .leading, spacing: 0) {
            (stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: Theme.Space.m)) : AnyLayout(HStackLayout(alignment: .center, spacing: Theme.Space.m))) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Terminals").font(Theme.Font.headline).foregroundStyle(Theme.text)
                    Text(store.terminalPlace(key)).font(Theme.Font.footnote).foregroundStyle(Theme.secondary).lineLimit(stacked ? 3 : 1)
                }
                if !stacked { Spacer(minLength: 0) }
                Button { newTerminal() } label: {
                    Label("New", systemImage: "plus").labelStyle(.titleAndIcon)
                }
                .buttonStyle(PillButtonStyle(height: 36))
                .fixedSize()
                .disabled(opening || store.serverState[key.server] != .connected)
                .accessibilityLabel("New terminal")
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.top, Theme.Space.xl)
            .padding(.bottom, Theme.Space.m)
            if all.isEmpty {
                VStack(spacing: 6) {
                    Image(systemName: "apple.terminal").font(.largeTitle).foregroundStyle(Theme.tertiary)
                    Text("No terminals yet").font(Theme.Font.headline).foregroundStyle(Theme.text).padding(.top, Theme.Space.s)
                    Text("New opens one on \(store.name(of: key.server)). When the agent runs something in the background, it shows up here under Background terminals.")
                        .font(Theme.Font.subhead).foregroundStyle(Theme.secondary).multilineTextAlignment(.center).frame(maxWidth: 280)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    if list.isEmpty {
                        Section {
                            Text("No terminals of yours. New opens one on \(store.name(of: key.server)).")
                                .font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
                                .padding(.vertical, Theme.Space.s)
                        }
                        .listRowBackground(Theme.raised)
                        .listRowSeparatorTint(Theme.hairline)
                        .listRowInsets(EdgeInsets(top: 0, leading: 14, bottom: 0, trailing: 14))
                    } else {
                        Section {
                            ForEach(list) { t in row(t) }
                        } footer: {
                            Text("Swipe a row left to end it.").font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                        }
                        .listRowBackground(Theme.raised)
                        .listRowSeparatorTint(Theme.hairline)
                        .listRowInsets(EdgeInsets(top: 0, leading: 14, bottom: 0, trailing: 14))
                    }
                    if !backgrounds.isEmpty {
                        Section {
                            backgroundTile(backgrounds)
                            if expandedBackground {
                                ForEach(backgrounds) { t in row(t, background: true) }
                            }
                        } footer: {
                            Text("The agent's runs live under Background terminals. They never add a terminal or a count; open one to read along.")
                                .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                        }
                        .listRowBackground(Theme.raised)
                        .listRowSeparatorTint(Theme.hairline)
                        .listRowInsets(EdgeInsets(top: 0, leading: 14, bottom: 0, trailing: 14))
                    }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
                .contentMargins(.top, 0, for: .scrollContent)
            }
            if let error {
                Text(error).font(Theme.Font.footnote).foregroundStyle(Theme.destructive).padding(Theme.Space.l)
            }
        }
        .background(Theme.card.ignoresSafeArea())
        .presentationDetents(all.count > 3 ? [.medium, .large] : [.medium])
        .presentationBackground(Theme.card)
        .presentationDragIndicator(.visible)
    }

    /// The Background terminals tile (#425): VoiceOver reads the title with
    /// the summary as its value — "1 needs you, sudo apt install ffmpeg".
    private func backgroundTile(_ runs: [TerminalInfo]) -> some View {
        let needs = runs.contains(where: \.needsYou)
        return Button { withAnimation { expandedBackground.toggle() } } label: {
            HStack(spacing: Theme.Space.m) {
                Group {
                    if needs {
                        Circle().fill(Theme.accent).frame(width: 8, height: 8)
                    } else {
                        Image(systemName: "apple.terminal").font(.system(size: 16)).foregroundStyle(Theme.secondary)
                    }
                }
                .frame(width: 22)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Background terminals").font(Theme.Font.body).foregroundStyle(Theme.text).lineLimit(1)
                    Text(backgroundSummary(runs))
                        .font(Theme.Font.footnote).foregroundStyle(needs ? Theme.accent : Theme.secondary).lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: expandedBackground ? "chevron.down" : "chevron.right")
                    .font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.tertiary)
            }
            .padding(.vertical, Theme.Space.m)
            .contentShape(.rect)
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityLabel("Background terminals")
        .accessibilityValue(backgroundSummary(runs, separator: ","))
        .accessibilityAddTraits(.isButton)
    }

    /// Swipe-to-end for the reader's own rows; a background run's row has none.
    private struct EndRowActions: ViewModifier {
        let background: Bool
        let isEnded: Bool
        let end: () -> Void
        func body(content: Content) -> some View {
            if background {
                content
            } else {
                content.swipeActions(edge: .trailing) {
                    Button(role: .destructive) { end() } label: { Text(isEnded ? "Close" : "End") }
                }
            }
        }
    }

    private func row(_ t: TerminalInfo, background: Bool = false) -> some View {
        let agent = store.agentName(key)
        let failed = t.ended == nil && t.command == nil && (t.lastExit ?? 0) != 0
        return Button { pick(t.id) } label: {
            HStack(spacing: Theme.Space.m) {
                Image(systemName: t.needsYou ? "apple.terminal.fill" : "apple.terminal")
                    .font(.system(size: 16)).foregroundStyle(t.needsYou ? Theme.accent : Theme.secondary).frame(width: 22)
                VStack(alignment: .leading, spacing: 0) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(t.title).font(Theme.Font.body).foregroundStyle(Theme.text).lineLimit(1)
                        if let port = t.ports.first {
                            Text(verbatim: ":\(port)").font(.system(size: 13, design: .monospaced)).foregroundStyle(Theme.secondary)
                        }
                    }
                    HStack(spacing: 4) {
                        Text(background ? t.backgroundSubtitle : t.subtitle(agentName: agent))
                            .foregroundStyle(t.needsYou ? Theme.accent : failed ? Theme.destructive : Theme.secondary)
                            .fontWeight(t.needsYou ? .semibold : .regular)
                        if t.needsYou, let c = t.command?.text {
                            Text(c).font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.secondary)
                        }
                    }
                    .font(Theme.Font.footnote).lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if t.byAgent || t.agent != nil { AgentStar(size: 13).foregroundStyle(Theme.secondary) }
                if t.command != nil && t.ended == nil { RunningRing() }
                else if failed { Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Theme.destructive) }
                if t.id == current { Image(systemName: "checkmark").font(Theme.Font.footnoteStrong.font).foregroundStyle(Theme.secondary) }
            }
            .padding(.vertical, Theme.Space.m)
            .contentShape(.rect)
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(t.spoken(agentName: agent))
        .modifier(EndRowActions(background: background, isEnded: t.isEnded) { end(t) })
        .contextMenu {
            if !background {
                Button(t.isEnded ? "Close" : "End", systemImage: "xmark", role: .destructive) { end(t) }
            }
        }
    }

    private func newTerminal() {
        opening = true
        error = nil
        Task {
            defer { opening = false }
            do {
                let size = TerminalGrid.estimate()
                let t = try await store.terminals.open(key, cols: size.cols, rows: size.rows)
                pick(t.id)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func end(_ t: TerminalInfo) {
        Task {
            do { try await store.terminals.end(key.server, t.id) } catch { self.error = error.localizedDescription }
        }
    }
}

extension Store {
    /// "Fix the login redirect loop · This Mac": the session and its machine.
    func terminalPlace(_ key: SessionKey) -> String {
        "\(items[key]?.title ?? "Task") · \(name(of: key.server))"
    }

    /// Who the agent is, as the strip names it: "Claude Code".
    func agentName(_ key: SessionKey) -> String {
        items[key].flatMap { Picks.agentLabels[$0.harness] } ?? "The agent"
    }
}

/// The agent's mark: an eight-spoked star, Paper's, never colour alone.
struct AgentStar: View {
    var size: CGFloat = 16
    var body: some View {
        Path { p in
            let s = size / 24
            for (a, b) in [((12, 3), (12, 21)), ((3, 12), (21, 12)), ((5.6, 5.6), (18.4, 18.4)), ((18.4, 5.6), (5.6, 18.4))] {
                p.move(to: CGPoint(x: a.0 * s, y: a.1 * s))
                p.addLine(to: CGPoint(x: b.0 * s, y: b.1 * s))
            }
        }
        .stroke(style: StrokeStyle(lineWidth: max(1.6, 2.6 * size / 24 * 1.6), lineCap: .round))
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// A command running: a ring with a turning arc, still under Reduce Motion.
struct RunningRing: View {
    var size: CGFloat = 14
    @Environment(\.accessibilityReduceMotion) private var still
    @State private var turn = false

    var body: some View {
        ZStack {
            Circle().stroke(Theme.dim, lineWidth: 2)
            Circle().trim(from: 0, to: 0.25).stroke(Theme.secondary, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                .rotationEffect(.degrees(turn ? 360 : 0))
        }
        .frame(width: size, height: size)
        .onAppear {
            guard !still else { return }
            withAnimation(.linear(duration: 1).repeatForever(autoreverses: false)) { turn = true }
        }
        .accessibilityHidden(true)
    }
}

// MARK: The terminal, full screen (boards 17 to 24)

struct TerminalScreen: View {
    @Environment(Store.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss
    @Environment(\.verticalSizeClass) private var vertical
    @Environment(\.dynamicTypeSize) private var typeSize
    let key: SessionKey
    @State var id: String
    @State private var host = TerminalHostModel()
    @State private var switching = false
    @State private var switchTo: String?
    @State private var servers: Int?
    @State private var pasting: String?
    @State private var readAsText: String?
    @State private var stopError: String?
    @AppStorage(TerminalPrefs.keysKey) private var savedKeys = ""

    init(key: SessionKey, id: String) {
        self.key = key
        _id = State(initialValue: id)
    }

    private var info: TerminalInfo? { store.terminals.info(key.server, id) }
    /// The Cloud task whose agent signs in here, where this is that private terminal (#257).
    private var signIn: CloudStart? { info?.isPrivate == true ? store.cloud.starts[key.id] : nil }
    private var place: String {
        if let signIn { return "\(signIn.title) · Cloud" }
        // A background run's subtitle names only its machine (#425).
        return info?.background == true ? "Background terminal · \(store.name(of: key.server))" : store.terminalPlace(key)
    }
    private var agentName: String { store.agentName(key) }
    private var link: LinkState {
        switch store.serverState[key.server] {
        case .connected?: .up
        case .failed?: .offline
        default: store.offline(key.server) ? .offline : .reconnecting
        }
    }
    private var landscape: Bool { vertical == .compact }

    enum LinkState { case up, reconnecting, offline }

    var body: some View {
        VStack(spacing: 0) {
            topBar
            if link != .up { linkBanner }
            TerminalHost(model: host, key: key, id: id, live: link == .up && info?.isEnded == false && !(info?.background == true && info?.needsYou != true),
                         show: info?.background != true,
                         driving: info.map(drivesHere) ?? true, size: info.map { ($0.cols, $0.rows) },
                         openLink: openLink, paste: paste, addToChat: info?.isPrivate == true ? nil : addToChat)
                .id(id)
                .accessibilityIdentifier("terminal")
                .opacity(link == .up ? 1 : 0.45)
                .accessibilityAction(named: "Read as text") { readAsText = host.text() }
                .overlay(alignment: .bottomTrailing) {
                    if host.behind {
                        Button { host.jumpToBottom() } label: {
                            Label("Jump to bottom", systemImage: "arrow.down").labelStyle(.titleAndIcon)
                        }
                        .buttonStyle(PillButtonStyle(height: 36))
                        .shadow(color: Theme.shadow, radius: 8, y: 2)
                        .padding(Theme.Space.m)
                    }
                }
            if host.keyRow {
                if let info, showsAgentStrip(info) { agentStrip(info) }
                KeyRow(keys: ExtraKey.parse(savedKeys), host: host, paste: { paste(UIPasteboard.general.string ?? "") })
            } else {
                bottomBar
            }
        }
        .background(Theme.page.ignoresSafeArea())
        .statusBarHidden(landscape)
        .sheet(isPresented: $switching, onDismiss: {
            if let switchTo, switchTo != id {
                id = switchTo
                Analytics.terminalOpened()
            }
            switchTo = nil
        }) {
            TerminalList(key: key, current: id) { picked in
                switchTo = picked
                switching = false
            }
        }
        .sheet(item: Binding(get: { servers.map(PortPick.init) }, set: { servers = $0?.port })) { pick in
            LocalServersView(key: key, focus: pick.port)
        }
        .sheet(item: Binding(get: { readAsText.map(TextPage.init) }, set: { readAsText = $0?.text })) { page in
            ReadAsText(title: info?.title ?? "Terminal", text: page.text)
        }
        .alert("Paste \(pasting.map(pasteSummary) ?? "")?", isPresented: Binding(get: { pasting != nil }, set: { if !$0 { pasting = nil } })) {
            Button("Paste") { if let text = pasting { host.paste(text) }; pasting = nil }
            Button("Cancel", role: .cancel) { pasting = nil }
        } message: {
            Text("Lines run as you paste them, the way they would typed.")
        }
        .onAppear { Analytics.terminalOpened() }
        .onDisappear { Analytics.terminalUsed(host.usage) }
        .onChange(of: info) { old, new in announce(old, new) }
        .onChange(of: link) { old, new in if old != .up && new == .up { host.usage.reconnects += 1 } }
        .onChange(of: info == nil) { _, gone in if gone { dismiss() } }
    }

    // MARK: Bars

    private var topBar: some View {
        HStack(spacing: 10) {
            Button { dismiss() } label: { Image(systemName: "xmark").font(.system(size: 16, weight: .semibold)) }
                .buttonStyle(RoundChrome())
                .accessibilityLabel("Close terminal")
            if landscape {
                HStack(spacing: 8) {
                    titleLine
                    Text(place).font(Theme.Font.footnote).foregroundStyle(Theme.secondary).lineLimit(1)
                }
                .frame(maxWidth: .infinity)
                keyboardButton
            } else {
                VStack(spacing: 0) {
                    titleLine
                    HStack(spacing: 4) {
                        if signIn == nil, store.connection(key.server)?.welcome?.isApp != true {
                            ServerGlyph().fill(Theme.secondary, style: FillStyle(eoFill: true)).frame(width: 11, height: 11)
                        }
                        Text(place).lineLimit(1).truncationMode(.head)
                    }
                    .font(.system(size: 12)).foregroundStyle(Theme.secondary)
                }
                .frame(maxWidth: .infinity)
            }
            Button { switching = true } label: {
                // Count-free when only background runs exist (#425).
                let own = ownTerminals(store.terminals.list(key))
                if own.isEmpty {
                    Image(systemName: "apple.terminal").font(.system(size: 15, weight: .semibold))
                } else {
                    Text("\(own.count)").font(.system(size: 15, weight: .semibold).monospacedDigit())
                }
            }
            .buttonStyle(RoundChrome())
            .accessibilityLabel("Terminals")
            .accessibilityValue(ownTerminals(store.terminals.list(key)).isEmpty ? "" : "\(ownTerminals(store.terminals.list(key)).count) open")
        }
        .padding(.horizontal, Theme.Space.l)
        .padding(.top, landscape ? 6 : 4)
        .padding(.bottom, landscape ? 6 : 10)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.hairline).frame(height: 0.5) }
    }

    private var titleLine: some View {
        HStack(spacing: 6) {
            Image(systemName: "apple.terminal.fill").font(.system(size: 13))
                .foregroundStyle(info?.needsYou == true ? Theme.accent : Theme.secondary)
            Text(signIn.map { CloudText.program($0.harness) } ?? info?.title ?? "Terminal")
                .font(Theme.Font.headline).foregroundStyle(Theme.text).lineLimit(1)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private var linkBanner: some View {
        let name = store.name(of: key.server)
        return HStack(alignment: link == .offline ? .center : .top, spacing: 10) {
            if link == .offline {
                Image(systemName: "wifi.slash").foregroundStyle(Theme.secondary)
                Text("\(name) is offline").font(Theme.Font.subhead.font.weight(.semibold)).foregroundStyle(Theme.text)
                Spacer(minLength: 0)
                Button("Try again") { Task { await store.retry(key.server) } }
                    .buttonStyle(PrimaryButtonStyle(height: 36))
            } else {
                ProgressView().controlSize(.small).padding(.top, 2)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Reconnecting to \(name)…").font(Theme.Font.subhead.font.weight(.semibold)).foregroundStyle(Theme.text)
                    Text("Your typing is paused. The terminal keeps running on \(name).")
                        .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                }
                Spacer(minLength: 0)
            }
        }
        .padding(.horizontal, Theme.Space.l)
        .padding(.vertical, 10)
        .background(Theme.card)
        .accessibilityElement(children: .combine)
    }

    private func showsAgentStrip(_ t: TerminalInfo) -> Bool { t.agent != nil || t.needsYou }

    /// Above the key row while typing (board 19): who runs what, and Stop.
    private func agentStrip(_ t: TerminalInfo) -> some View {
        let s = t.status(agentName: agentName)
        return HStack(spacing: 10) {
            AgentStar(size: 14).foregroundStyle(Theme.secondary)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(s.title).font(Theme.Font.subhead.font.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(2)
                if let d = s.detail { Text(d).font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.secondary).lineLimit(1) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if t.background { takeoverButton(t, height: 36) }
            if t.command != nil { stopButton(t, height: 36) }
        }
        .padding(.leading, Theme.Space.l).padding(.trailing, 8).padding(.vertical, 6)
        .background(Theme.page)
        .overlay(alignment: .top) { Rectangle().fill(Theme.hairline).frame(height: 0.5) }
    }

    /// Under the terminal with the keyboard down (boards 17, 20, 21, 23, 24).
    @ViewBuilder private var bottomBar: some View {
        if let signIn {
            // A failed login's terminal stays to be read, with nothing left to paste into.
            if signIn.signIn == .signingIn { signInBar(signIn) }
        } else if let t = info {
            let s = t.status(agentName: agentName)
            VStack(alignment: .leading, spacing: 8) {
                if t.needsYou {
                    HStack(spacing: 6) {
                        Circle().fill(Theme.accent).frame(width: 7, height: 7)
                        if t.background {
                            // The board's bar for a background run (#425): a polite
                            // live region for VoiceOver, words first.
                            Text(t.waiting == "password" ? "Needs your password" : "Needs your input")
                                .font(Theme.Font.footnoteStrong).foregroundStyle(Theme.text)
                            Text(t.waiting == "password" ? "Type it, then tap Return" : "Type it below.")
                                .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                        } else {
                            Text("Needs you").font(Theme.Font.footnoteStrong).foregroundStyle(Theme.accent)
                            Text(t.waiting == "password" ? "It asks for your password." : "It is waiting for your input.")
                                .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
                let label = HStack(spacing: 10) {
                    statusIcon(s, t)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(link == .offline ? "Can't reach \(store.name(of: key.server))" : s.title)
                            .font(Theme.Font.subhead.font.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(2)
                        if let d = s.detail { Text(d).font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.secondary).lineLimit(1) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .combine)
                }
                let buttons = HStack(spacing: 10) {
                    if !landscape { keyboardButton }
                    if t.background && link == .up && !t.isEnded { takeoverButton(t, height: 44) }
                    if t.command != nil && link == .up && !t.isEnded { stopButton(t, height: 44) }
                }
                // At the accessibility sizes the buttons go under the words, which would break mid-word beside them.
                if typeSize.isAccessibilitySize {
                    VStack(alignment: .trailing, spacing: 8) { label; buttons }
                } else {
                    HStack(spacing: 10) { label; buttons }
                }
                if let stopError {
                    Text(stopError).font(Theme.Font.footnote).foregroundStyle(Theme.destructive)
                }
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.top, 10)
            .padding(.bottom, 8)
            .background(Theme.page)
            .overlay(alignment: .top) { Rectangle().fill(Theme.hairline).frame(height: 0.5) }
        }
    }

    /// A Cloud agent's sign-in (#257, "Cloud 4 · Agent sign-in" board 4): what waits, the
    /// keyboard, and Paste for the code the provider's page gives.
    private func signInBar(_ start: CloudStart) -> some View {
        let label = HStack(spacing: 10) {
            SignInMark(size: 16, weight: 2.2).foregroundStyle(Theme.secondary)
            VStack(alignment: .leading, spacing: 0) {
                Text(link == .offline ? "Can't reach \(store.name(of: key.server))" : "Signing in to \(CloudText.signInName(start.harness) ?? agentName)")
                    .font(Theme.Font.subhead.font.weight(.semibold)).foregroundStyle(Theme.text)
                Text("Finish in your browser").font(.system(size: 12)).foregroundStyle(Theme.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
        }
        let buttons = HStack(spacing: 10) {
            if !landscape { keyboardButton }
            Button { paste(UIPasteboard.general.string ?? "") } label: {
                HStack(spacing: 8) {
                    Image(systemName: "clipboard").font(.system(size: 15, weight: .semibold))
                    Text("Paste")
                }
                .font(Theme.Font.pill)
                .foregroundStyle(Theme.page)
                .padding(.horizontal, 16)
                .frame(minHeight: 44)
                .background(Theme.text, in: .rect(cornerRadius: Theme.Radius.md, style: .continuous))
                .fixedSize()
            }
            .buttonStyle(.plain)
            .disabled(link != .up)
        }
        return Group {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .trailing, spacing: 8) { label; buttons }
            } else {
                HStack(spacing: 10) { label; buttons }
            }
        }
        .padding(.horizontal, Theme.Space.l)
        .padding(.top, 10)
        .padding(.bottom, 8)
        .background(Theme.page)
        .overlay(alignment: .top) { Rectangle().fill(Theme.hairline).frame(height: 0.5) }
    }

    @ViewBuilder private func statusIcon(_ s: TerminalStatus, _ t: TerminalInfo) -> some View {
        Group {
            if link == .offline { Image(systemName: "wifi.slash").foregroundStyle(Theme.secondary) }
            else {
                switch s.kind {
                case .agent: AgentStar(size: 16).foregroundStyle(Theme.secondary)
                case .running: RunningRing(size: 16)
                case .failed: Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Theme.destructive)
                case .ended: Image(systemName: "stop.circle").foregroundStyle(Theme.secondary)
                case .idle: Image(systemName: "apple.terminal").foregroundStyle(Theme.secondary)
                }
            }
        }
        .frame(width: 18)
    }

    private var keyboardButton: some View {
        Button { host.toggleKeyboard() } label: { Image(systemName: "keyboard").font(.system(size: 17)) }
            .buttonStyle(RoundChrome())
            .disabled(link != .up || info?.isEnded != false || (info?.background == true && info?.needsYou != true))
            .accessibilityLabel(host.focused ? "Hide keyboard" : "Show keyboard")
    }

    /// Take over a background run (#425): it becomes one of the reader's own
    /// terminals, in this list and count from here on.
    private func takeoverButton(_ t: TerminalInfo, height: CGFloat) -> some View {
        Button {
            Task {
                do { try await store.terminals.takeover(key.server, t.id); stopError = nil }
                catch { stopError = error.localizedDescription }
            }
        } label: {
            Text("Take over")
                .font(Theme.Font.subhead.font.weight(.semibold))
                .foregroundStyle(Theme.onPrimary)
                .padding(.horizontal, height > 40 ? 16 : 14)
                .frame(minHeight: height)
                .background(Theme.primary, in: .rect(cornerRadius: Theme.Radius.lg, style: .continuous))
                .fixedSize()
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Take over")
        .accessibilityHint("Moves this run to your terminals")
    }

    private func stopButton(_ t: TerminalInfo, height: CGFloat) -> some View {
        Button {
            host.usage.stops += 1
            Analytics.terminalStopped()
            Task {
                do { try await store.terminals.stop(key.server, t.id); stopError = nil }
                catch { stopError = error.localizedDescription }
            }
        } label: {
            HStack(spacing: 7) {
                RoundedRectangle(cornerRadius: 2).frame(width: 10, height: 10)
                Text(t.stopPending ? "Kill" : "Stop")
            }
            .font(Theme.Font.subhead.font.weight(.semibold))
            .foregroundStyle(Theme.onPrimary)
            .padding(.horizontal, height > 40 ? 16 : 14)
            .frame(minHeight: height)
            .background(Theme.primary, in: .rect(cornerRadius: Theme.Radius.lg, style: .continuous))
            // Whole at every text size: the title beside it wraps instead.
            .fixedSize()
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(t.stopPending ? "Kill" : "Stop") \(t.command?.text ?? "")")
    }

    // MARK: Behaviour

    /// This phone sets the size unless another device opened or typed in it since.
    private func drivesHere(_ t: TerminalInfo) -> Bool {
        t.driver == nil || t.driver?.client == TerminalHub.client
    }

    /// A `localhost` link is the session's machine, not the phone: Local servers on that port (board 21).
    private func openLink(_ link: String) {
        guard let url = URL(string: link) else { return }
        if let host = url.host(), ["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::1"].contains(host) {
            servers = url.port ?? 80
        } else if ["http", "https"].contains(url.scheme ?? "") {
            UIApplication.shared.open(url)
        }
    }

    private func paste(_ text: String) {
        guard !text.isEmpty else { return }
        if pasteNeedsAsk(text) { pasting = text } else { host.paste(text) }
    }

    /// Add to chat (board 20): the lines go under the task's draft as a quote, and the chat comes back to type in.
    private func addToChat(_ text: String) {
        store.drafts[key] = addingQuote(to: store.drafts[key], from: info?.title ?? "Terminal", text)
        nav.focus = key
        dismiss()
    }

    private func pasteSummary(_ text: String) -> String {
        let lines = text.trimmingCharacters(in: .newlines).split(separator: "\n", omittingEmptySubsequences: false).count
        let into = info?.title ?? "the terminal"
        return lines > 1 ? "\(lines) lines into \(into)" : "\(text.count) characters into \(into)"
    }

    /// What VoiceOver hears without asking: the agent's commands and a command finishing (board 25).
    private func announce(_ old: TerminalInfo?, _ new: TerminalInfo?) {
        guard UIAccessibility.isVoiceOverRunning, let new else { return }
        var said: String?
        if let c = new.agent?.command, c != old?.agent?.command {
            said = new.agent?.state == "typing" ? "\(agentName) typed \(c)" : "\(agentName) ran \(c)"
        } else if let ran = old?.command?.text, new.command == nil {
            said = new.lastExit.map { "\(ran) finished, exit code \($0)" } ?? "\(ran) finished"
        } else if new.waiting == "password", old?.waiting != "password" {
            said = "Password prompt. Typing is hidden."
        }
        if let said { UIAccessibility.post(notification: .announcement, argument: said) }
    }

    private struct PortPick: Identifiable { let port: Int; var id: Int { port } }
    private struct TextPage: Identifiable { let text: String; var id: Int { text.hashValue } }
}

/// The top bar's round 44pt chrome: close, the keyboard, the count.
struct RoundChrome: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(enabled ? Theme.text : Theme.tertiary)
            .frame(width: 44, height: 44)
            .background(Theme.card, in: Circle())
            .overlay(Circle().strokeBorder(Theme.hairline, lineWidth: 0.5))
            .contentShape(Circle())
            .opacity(enabled ? 1 : 0.6)
            .pressed(configuration.isPressed)
    }
}

/// The scrollback as a plain page, a line per row, for a screen reader to move through.
private struct ReadAsText: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    let text: String

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(text.split(separator: "\n", omittingEmptySubsequences: false).enumerated()), id: \.offset) { _, line in
                        Text(String(line).isEmpty ? " " : String(line))
                            .font(.system(.footnote, design: .monospaced))
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .textSelection(.enabled)
                .padding(Theme.Space.l)
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
        }
    }
}

// MARK: The key row (board 18)

/// The keys a phone keyboard lacks, one row that scrolls sideways (F1). Ctrl and
/// Alt stay down for the next key, drawn filled; the arrows repeat while held.
struct KeyRow: View {
    let keys: [ExtraKey]
    let host: TerminalHostModel
    let paste: () -> Void
    @ScaledMetric(relativeTo: .footnote) private var keyHeight: CGFloat = 36
    @ScaledMetric(relativeTo: .footnote) private var wordSize: CGFloat = 13
    @ScaledMetric(relativeTo: .footnote) private var charSize: CGFloat = 15
    @Environment(\.dynamicTypeSize) private var typeSize

    /// Past the largest standard size the row becomes two rows of five (board 25).
    private var big: Bool { typeSize.isAccessibilitySize }
    private var height: CGFloat { big ? min(max(44, keyHeight), 60) : max(36, keyHeight) }

    var body: some View {
        GeometryReader { g in
            // Ten keys fill the width, or two rows of five; the rest wait past the edge.
            let perRow: CGFloat = big ? 5 : 10
            let width = max(33, (g.size.width - 12 - 5 * (perRow - 1)) / perRow)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 5) {
                    if big {
                        ForEach(Array(stride(from: 0, to: keys.count, by: 10)), id: \.self) { at in
                            VStack(alignment: .leading, spacing: 5) {
                                ForEach(Array(stride(from: at, to: min(at + 10, keys.count), by: 5)), id: \.self) { row in
                                    HStack(spacing: 5) {
                                        ForEach(keys[row..<min(row + 5, keys.count)]) { k in key(k, width: width) }
                                    }
                                }
                            }
                        }
                    } else {
                        ForEach(keys) { k in key(k, width: k == .paste ? max(width * 1.6, 52) : width) }
                    }
                }
                .padding(.horizontal, 6)
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        }
        .frame(height: (big ? height * 2 + 5 : height) + 14)
        .padding(.top, 2)
        .background(TerminalTheme.row)
        .overlay(alignment: .top) { Rectangle().fill(Theme.hairline).frame(height: 0.5) }
    }

    private func key(_ k: ExtraKey, width: CGFloat) -> some View {
        let held = (k == .ctrl && host.ctrl) || (k == .alt && host.alt)
        return Button {
            if k == .paste { paste(); host.count(k) } else if !k.repeats { host.press(k) }
        } label: {
            Text(k.label)
                .font(.system(size: k.label.count > 1 && k.label.unicodeScalars.allSatisfy(\.isASCII) ? min(wordSize, 22) : min(charSize, 26)))
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .foregroundStyle(held ? Theme.page : Theme.text)
                .frame(width: width, height: height)
                .background(held ? Theme.text : TerminalTheme.key, in: .rect(cornerRadius: Theme.Radius.sm, style: .continuous))
                .shadow(color: .black.opacity(0.15), radius: 0, y: 1)
        }
        .buttonStyle(RepeatKey(repeats: k.repeats) { host.press(k) })
        .accessibilityLabel(k.spoken)
        .accessibilityValue(held ? "held" : "")
        .accessibilityAddTraits(k.isModifier ? .isToggle : [])
    }
}

/// A key that sends on touch and again every 60 ms past a 400 ms hold; a scroll cancels it.
private struct RepeatKey: ButtonStyle {
    let repeats: Bool
    let fire: () -> Void
    @State private var timer: Task<Void, Never>?

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.6 : 1)
            .onChange(of: configuration.isPressed) { _, down in
                guard repeats else { return }
                timer?.cancel()
                guard down else { return }
                fire()
                timer = Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(400))
                    while !Task.isCancelled {
                        fire()
                        try? await Task.sleep(for: .milliseconds(60))
                    }
                }
            }
    }
}

// MARK: Settings → Terminal (board 26)

struct TerminalSettings: View {
    @AppStorage(TerminalPrefs.fontKey) private var font: Double = 0
    @AppStorage(TerminalPrefs.cursorKey) private var cursor = "block"
    @AppStorage(TerminalPrefs.blinkKey) private var blink = false
    @AppStorage(TerminalPrefs.keysKey) private var savedKeys = ""

    var body: some View {
        let size = font == 0 ? TerminalGrid.systemSize : font
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.s) {
                RowGroup {
                    HStack(spacing: Theme.Space.m) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Text size").font(Theme.Font.body)
                            Text("\(Int(size.rounded())) pt. \(font == 0 ? "Starts at your iPhone's text size. " : "")Pinch the terminal to change it.")
                                .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).fixedSize(horizontal: false, vertical: true)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        Stepper("Text size", value: Binding(get: { size.rounded() }, set: { font = min(max($0, TerminalPrefs.range.lowerBound), TerminalPrefs.range.upperBound) }),
                                in: TerminalPrefs.range, step: 1)
                            .labelsHidden()
                            .accessibilityValue("\(Int(size.rounded())) points")
                    }
                    .padding(.leading, Theme.Space.l).padding(.trailing, 14).padding(.vertical, Theme.Space.m)
                    if font != 0 {
                        RowDivider()
                        Button("Follow my iPhone's text size") { font = 0 }
                            .font(Theme.Font.body).foregroundStyle(Theme.link)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .padding(.leading, Theme.Space.l)
                    }
                }
                GroupLabel("Cursor and keys").padding(.top, Theme.Space.l).padding(.horizontal, Theme.Space.s)
                RowGroup {
                    VStack(alignment: .leading, spacing: Theme.Space.s) {
                        Text("Cursor").font(Theme.Font.body)
                        Picker("Cursor", selection: $cursor) {
                            Text("Block").tag("block")
                            Text("Bar").tag("bar")
                            Text("Underline").tag("underline")
                        }
                        .pickerStyle(.segmented)
                        .padding(.top, 4)
                    }
                    .padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)
                    RowDivider()
                    Toggle(isOn: $blink) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Blink")
                            Text(blink ? "On. Reduce Motion keeps it still." : "Off. A still cursor is easier to find.")
                                .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                        }
                    }
                    .toggleStyle(SwitchStyle())
                    .font(Theme.Font.body)
                    .padding(.leading, Theme.Space.l).padding(.trailing, 14).padding(.vertical, Theme.Space.m)
                    RowDivider()
                    NavigationLink {
                        ExtraKeysSettings()
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Extra keys").font(Theme.Font.body).foregroundStyle(Theme.text)
                                Text(ExtraKey.parse(savedKeys).map(\.label).joined(separator: " "))
                                    .font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.tertiary).lineLimit(1)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            Image(systemName: "chevron.right").font(Theme.Font.footnoteStrong.font).foregroundStyle(Theme.tertiary)
                        }
                        .padding(.leading, Theme.Space.l).padding(.trailing, 14).padding(.vertical, Theme.Space.m)
                        .contentShape(.rect)
                    }
                    .buttonStyle(RowButtonStyle())
                }
                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    GroupLabel("Extra keys picks the keys above the keyboard and their order.")
                    GroupLabel("These apply to this iPhone only.")
                }
                .padding(.horizontal, Theme.Space.s)
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.vertical, Theme.Space.m)
        }
        .background(Theme.card.ignoresSafeArea())
        .foregroundStyle(Theme.text)
        .navigationTitle("Terminal")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// Settings → Terminal → Extra keys: show or hide each key, drag to reorder.
private struct ExtraKeysSettings: View {
    @AppStorage(TerminalPrefs.keysKey) private var savedKeys = ""
    @Environment(\.dynamicTypeSize) private var typeSize

    /// The key beside its name, or above it where the name would break mid-word.
    private func name(_ k: ExtraKey) -> some View {
        (typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout())) {
            Text(k.label).font(.system(.body, design: .monospaced)).frame(minWidth: 56, alignment: .leading).fixedSize()
            Text(k.spoken).foregroundStyle(Theme.secondary)
        }
    }

    var body: some View {
        let shown = ExtraKey.parse(savedKeys)
        let hidden = ExtraKey.allCases.filter { !shown.contains($0) }
        List {
            Section {
                ForEach(shown) { k in
                    name(k).accessibilityElement(children: .combine)
                }
                .onMove { from, to in
                    var keys = shown
                    keys.move(fromOffsets: from, toOffset: to)
                    savedKeys = ExtraKey.save(keys)
                }
                .onDelete { at in
                    var keys = shown
                    keys.remove(atOffsets: at)
                    savedKeys = ExtraKey.save(keys.isEmpty ? [.esc] : keys)
                }
            } header: { Text("In the row") } footer: { Text("Drag to reorder. Swipe left to hide a key.") }
            if !hidden.isEmpty {
                Section("Hidden") {
                    ForEach(hidden) { k in
                        Button { savedKeys = ExtraKey.save(shown + [k]) } label: {
                            HStack {
                                name(k)
                                Spacer()
                                Image(systemName: "plus.circle.fill").foregroundStyle(Theme.add)
                            }
                        }
                        .foregroundStyle(Theme.text)
                        .accessibilityLabel("Show \(k.spoken)")
                    }
                }
            }
            Section {
                Button("Reset to the default keys") { savedKeys = "" }
            }
        }
        .environment(\.editMode, .constant(.active))
        .scrollContentBackground(.hidden)
        .background(Theme.card.ignoresSafeArea())
        .navigationTitle("Extra keys")
        .navigationBarTitleDisplayMode(.inline)
    }
}
