import SwiftUI

// Agents ask for a login with `wain browser ask` (#168; desktop `LoginRequest.tsx`).
// Log in hands the reader the session's own browser on its server; what they type
// goes to the page there, never through the chat. Done on that page answers the card.

/// Opens a server session's browser for a login card: the tab already on `site`, else
/// `url` in a new one, taken for this phone, then shown. Set by the stack that presents
/// the live page (`TabStack`); nil elsewhere, and the card says so.
typealias OpenServerBrowser = @MainActor (_ key: SessionKey, _ site: String, _ url: String) async throws -> Void

struct OpenServerBrowserKey: EnvironmentKey {
    static let defaultValue: OpenServerBrowser? = nil
}

extension EnvironmentValues {
    var openServerBrowser: OpenServerBrowser? {
        get { self[OpenServerBrowserKey.self] }
        set { self[OpenServerBrowserKey.self] = newValue }
    }
}

/// The card: what to log in to and why, whose browser, Log in, and Decline.
struct LoginCard: View {
    @Environment(Store.self) private var store
    @Environment(\.openTask) private var openTask
    @Environment(\.openServerBrowser) private var openServerBrowser
    let key: SessionKey
    let request: LoginRequest
    /// Named only where the card sits in someone else's chat: in its own, the chat is the asker.
    var asker: SecretParty?
    /// Drawn inside a card of its own, Home's, which carries the fill.
    var bare = false

    @State private var declining = false
    @State private var opening = false
    @State private var error: String?

    private var who: SecretParty? { asker ?? request.task.map { store.secretParty($0, chat: key.server) } }
    /// The session whose browser to drive: the task's, where a bot's chat relays its card.
    private var target: SessionKey? { request.task == nil ? key : who?.key }
    private var machine: String { request.task?.machine ?? store.name(of: key.server) }
    /// The browser is the Wain app's on the asker's machine (#210), which no
    /// phone can show: the card says where to log in instead.
    private var inApp: Bool { request.app == true || target.map { store.browsers.appHosted.contains($0.server) } == true }
    private var canLogIn: Bool { openServerBrowser != nil && target != nil && !inApp }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            VStack(alignment: .leading, spacing: 18) {
                head
                VStack(alignment: .leading, spacing: Theme.Space.m) {
                    Button(action: logIn) {
                        HStack(spacing: 6) {
                            Image(systemName: "rectangle.portrait.and.arrow.right")
                            Text("Log in")
                        }
                    }
                    .buttonStyle(FilledStyle())
                    .disabled(!canLogIn)
                    .opacity(canLogIn ? 1 : 0.5)
                    if let error {
                        Text(error).font(Theme.Font.footnote).foregroundStyle(Theme.destructive)
                    }
                }
            }
            .padding(.top, bare ? 0 : 14)
            .padding([.horizontal, .bottom], bare ? 0 : Theme.Space.l)
            .background(bare ? .clear : Theme.well, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.group, style: .continuous).strokeBorder(bare ? .clear : Theme.hairline))
            Text(lifeLine).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).padding(.horizontal, bare ? 0 : Theme.Space.l)
        }
        .disabled(declining || opening)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var head: some View {
        VStack(alignment: .leading, spacing: Theme.Space.m) {
            if let who, !inApp {
                HStack(spacing: Theme.Space.m) {
                    Button { who.key.map { openTask?($0) } } label: {
                        HStack(spacing: 6) {
                            BotFace(seed: who.id, size: 16)
                            Text(who.title).lineLimit(1)
                            if let machine = who.machine { MachineMark(machine: machine) }
                        }
                        .font(Theme.Font.subhead)
                        .foregroundStyle(Theme.secondary)
                    }
                    .buttonStyle(RowButtonStyle())
                    .disabled(who.key == nil || openTask == nil)
                    Spacer(minLength: 0)
                    decline
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: Theme.Space.m) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: "lock.fill").imageScale(.small)
                        Text(request.what).fontWeight(.semibold)
                    }
                    .font(Theme.Font.subhead)
                    .foregroundStyle(Theme.text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if who == nil || inApp { decline }
                }
                if inApp, let who {
                    Text("Requested by \(who.title)").font(Theme.Font.subhead).foregroundStyle(Theme.secondary).lineLimit(1)
                } else if !inApp, let reason = request.reason {
                    Text(reason).font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
                }
                HStack(spacing: 6) {
                    ServerGlyph().fill(Theme.secondary, style: FillStyle(eoFill: true)).frame(width: 13, height: 13)
                    Text("in \(machine)'s browser").lineLimit(1)
                }
                .font(Theme.Font.subhead)
                .foregroundStyle(Theme.secondary)
                if inApp {
                    Text("Open this request in Wain on \(machine). Sign in, then click Done.")
                        .font(Theme.Font.subhead)
                        .foregroundStyle(Theme.text)
                }
            }
        }
    }

    private var decline: some View {
        Button(action: sendDecline) {
            Image(systemName: "xmark")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Theme.tertiary)
                .frame(width: 28, height: 28)
        }
        .buttonStyle(RowButtonStyle())
        // Its 28pt box rides the title's 20pt line, centred on it.
        .padding(.vertical, -4)
        .accessibilityLabel("Decline")
    }

    private var lifeLine: String {
        if openServerBrowser == nil && !inApp { return "Log in from Wain on your computer: this build can't drive \(machine)'s browser yet." }
        return "You type into \(machine)'s browser. Your password stays out of chat. Every session on \(machine) can use the login once you're done."
    }

    private func logIn() {
        guard let target, let openServerBrowser, !inApp, !opening else { return }
        opening = true
        error = nil
        Task {
            defer { opening = false }
            do {
                try await openServerBrowser(target, request.site, request.url)
                Analytics.send("feature_used", ["feature": "browser_takeover", "via": "ask"])
            } catch let e {
                error = sentence(e.localizedDescription)
            }
        }
    }

    private func sendDecline() {
        guard !declining else { return }
        declining = true
        error = nil
        Task {
            do {
                try await store.declineLogin(key, requestId: request.requestId)
                Haptic.tap()
            } catch let e {
                error = sentence(e.localizedDescription)
                declining = false
            }
        }
    }
}
