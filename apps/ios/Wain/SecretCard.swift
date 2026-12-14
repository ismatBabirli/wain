import SwiftUI

// Agents ask for tokens and passwords with `wain secret request`, never in chat
// (desktop `SecretRequest.tsx` and `SecretsSettings.tsx`, docs/secrets.md). The value
// goes from the card to the session's own server, which writes it to an owner-only
// file and tells the agent the path; nothing here keeps it past the send.

/// Who a secret card or line names: a task, with its machine where it runs elsewhere.
struct SecretParty {
    let id: String
    let title: String
    var machine: String?
    /// Where the phone can open it; nil where it cannot reach the task.
    var key: SessionKey?
}

extension Store {
    /// The task on another machine a bot's card answers, openable where the chat's server shares that machine.
    func secretParty(_ task: SecretTask, chat server: UUID) -> SecretParty {
        let shared = servers.first { s in
            s.via?.parent == server && (s.via?.machine == task.machineId || s.name == task.machine)
        }
        return SecretParty(id: task.sessionId, title: task.title, machine: task.machine,
                           key: shared.map { SessionKey(server: $0.id, id: task.sessionId) })
    }
}

/// More saved secrets than this and the picker opens with a search. The desktop's
/// `SECRET_SEARCH_AFTER` and Android's, the same number.
let secretSearchAfter = 6

/// The saved names a search keeps, in their order: every word must appear in the name,
/// case aside, and `_` counts as a space, so "github token" finds GITHUB_TOKEN. The desktop's `matchSecrets`.
func matchSecrets(_ names: [String], _ query: String) -> [String] {
    let words = query.lowercased().split(whereSeparator: { $0.isWhitespace || $0 == "_" })
    guard !words.isEmpty else { return names }
    return names.filter { n in
        let name = n.lowercased()
        return words.allSatisfy { name.contains($0) }
    }
}

// MARK: The card

/// The card itself. Where the answering machine holds a saved one — by this
/// name, picked for it before, or near it — it offers that in one tap, every
/// other saved one a pick away; the agent gets it under the name it asked for.
struct SecretCard: View {
    @Environment(Store.self) private var store
    let key: SessionKey
    let request: SecretRequest
    /// Named only where the card sits in someone else's chat: in its own, the chat is the asker.
    let asker: SecretParty?
    /// Drawn inside a card of its own, Home's, which carries the fill.
    let bare: Bool

    private enum Answer { case paste, saved, decline }

    @State private var pasting: Bool
    @State private var pick: String
    @State private var value = ""
    @State private var keep = false
    @State private var auto = false
    @State private var sending: Answer?
    @State private var error: String?
    /// The saved-secret sheet, open from ⌄: a menu of ten names is a bad read.
    @State private var choosing = false

    init(key: SessionKey, request: SecretRequest, asker: SecretParty? = nil, bare: Bool = false) {
        self.key = key
        self.request = request
        self.asker = asker
        self.bare = bare
        _pasting = State(initialValue: request.closest == nil)
        _pick = State(initialValue: request.closest ?? request.savedNames?.first ?? request.name)
    }

    private var who: SecretParty? { asker ?? request.task.map { store.secretParty($0, chat: key.server) } }
    private var saved: [String] { request.savedNames ?? [] }
    /// Using it without asking keeps a pasted one, so Save reads as on while that is.
    private var keeps: Bool { keep || auto }
    private var busy: Bool { sending != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            VStack(alignment: .leading, spacing: 18) {
                SecretHead(who: who, title: request.label ?? request.name, reason: request.reason, url: request.url) { send(.decline) }
                VStack(alignment: .leading, spacing: Theme.Space.m) {
                    if pasting { pasteRow } else { savedRow }
                    VStack(spacing: Theme.Space.s) {
                        if pasting {
                            option("Save to Vault", Binding(get: { keeps }, set: { keep = $0 }))
                                .disabled(auto).opacity(auto ? 0.5 : 1)
                        }
                        option("Let agents use it without asking you", $auto)
                    }
                    if let error {
                        Text(error).font(Theme.Font.footnote).foregroundStyle(Theme.destructive)
                    }
                }
            }
            .padding(.top, bare ? 0 : 14)
            .padding([.horizontal, .bottom], bare ? 0 : Theme.Space.l)
            .background(bare ? .clear : Theme.well, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.group, style: .continuous).strokeBorder(bare ? .clear : Theme.hairline))
            if pasting {
                Text(secretLifeLine(keeps: keeps, task: request.task)).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).padding(.horizontal, bare ? 0 : Theme.Space.l)
            }
        }
        .disabled(busy)
        .frame(maxWidth: .infinity, alignment: .leading)
        .sheet(isPresented: $choosing) {
            NavigationStack { SecretPicker(names: saved, machine: store.name(of: key.server), pick: $pick) }
                .presentationDetents([.medium, .large])
        }
    }

    private var pasteRow: some View {
        HStack(spacing: Theme.Space.s) {
            if request.closest != nil {
                Button { withAnimation(Theme.motion) { pasting = false } } label: { Image(systemName: "arrow.left") }
                    .buttonStyle(IconButtonStyle())
                    .padding(.leading, -Theme.Space.s)
                    .accessibilityLabel("Use saved")
            }
            // Not a password field's content type: no password manager offers to fill or save it.
            SecureField("", text: $value, prompt: Text("Paste the value").foregroundStyle(Theme.tertiary))
                .textContentType(.oneTimeCode)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.send)
                .onSubmit { send(.paste) }
                .font(Theme.Font.body)
                .foregroundStyle(Theme.text)
                .padding(.horizontal, Theme.Space.m)
                .frame(height: 40)
                .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.md, style: .continuous))
                .accessibilityLabel(request.label ?? request.name)
            Button { send(.paste) } label: {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark.shield.fill")
                    Text(sending == .paste ? "Sharing…" : "Share")
                }
            }
            .buttonStyle(FilledStyle())
            .disabled(busy || value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    private var savedRow: some View {
        // Side by side where it fits; a long name puts Paste a new one under it.
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Theme.Space.s) { useSaved; pasteNew }
            VStack(alignment: .leading, spacing: Theme.Space.s) { useSaved; pasteNew }
        }
    }

    private var useSaved: some View {
        let picker = saved.count > 1
        return HStack(spacing: 2) {
            Button { send(.saved) } label: {
                HStack(spacing: 6) {
                    Image(systemName: "key.fill")
                    (Text("Use saved ") + Text(pick).monospaced()).lineLimit(1)
                }
            }
            .buttonStyle(FilledStyle(trailing: picker ? 0 : Theme.Radius.md))
            if picker {
                Button { choosing = true } label: { Image(systemName: "chevron.down") }
                    .buttonStyle(FilledStyle(leading: 0, width: 36))
                    .accessibilityLabel("Pick another saved secret")
            }
        }
    }

    private var pasteNew: some View {
        Button("Paste a new one") { withAnimation(Theme.motion) { pasting = true } }
            .font(Theme.Font.subhead)
            .foregroundStyle(Theme.secondary)
            .buttonStyle(RowButtonStyle())
            .frame(height: 40)
            .padding(.horizontal, Theme.Space.s)
    }

    private func option(_ label: String, _ on: Binding<Bool>) -> some View {
        Toggle(isOn: on) { Text(label).font(Theme.Font.subhead).foregroundStyle(Theme.secondary) }
            .toggleStyle(SwitchStyle())
    }

    private func send(_ answer: Answer) {
        let pasted = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard sending == nil, answer != .paste || !pasted.isEmpty else { return }
        sending = answer
        error = nil
        Task {
            do {
                try await store.answerSecret(key, requestId: request.requestId,
                                             value: answer == .paste ? pasted : nil,
                                             keep: answer == .paste && keeps, useSaved: answer == .saved,
                                             always: answer != .decline && auto, from: answer == .saved ? pick : nil)
                value = ""
                answer == .decline ? Haptic.tap() : Haptic.success()
            } catch let e {
                error = sentence(e.localizedDescription)
                sending = nil
            }
        }
    }
}

/// A secret card's head: who asked, where it sits in someone else's chat, the
/// title with the card's own decline, the reason and the page the value comes from.
private struct SecretHead: View {
    @Environment(\.openTask) private var openTask
    let who: SecretParty?
    let title: String
    let reason: String
    let url: String?
    let decline: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.m) {
            if let who {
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
                    declineButton
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: Theme.Space.m) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: "key.fill").imageScale(.small)
                        Text(title).fontWeight(.semibold)
                    }
                    .font(Theme.Font.subhead)
                    .foregroundStyle(Theme.text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if who == nil { declineButton }
                }
                Text(reason).font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
                // The system browser: the session's own could be driven by the agent.
                if let url = url.flatMap(URL.init(string:)) {
                    Link(destination: url) {
                        HStack(spacing: Theme.Space.xs) {
                            Image(systemName: "arrow.up.right").imageScale(.small)
                            Text(host(url)).lineLimit(1).truncationMode(.middle)
                        }
                        .font(Theme.Font.subhead)
                        .foregroundStyle(Theme.text)
                    }
                }
            }
        }
    }

    private var declineButton: some View {
        Button(action: decline) {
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

    private func host(_ url: URL) -> String {
        guard let h = url.host() else { return url.absoluteString }
        return url.path() == "/" || url.path().isEmpty ? h : h + url.path()
    }
}

/// What happens to pasted values, as the server does it: deleted after a day unless
/// saved, and a relayed task always gets that day-long copy on its own machine. `keeps`
/// nil is a card saving some and not others. "Out of chat and logs" and no more: the
/// agent can read the file, so it could print it.
func secretLifeLine(keeps: Bool?, task: SecretTask?) -> String {
    let out = "Kept out of chat and logs."
    if let task { return "\(out) On \(task.machine) for 24 hours." }
    guard let keeps else { return "\(out) Unsaved ones deleted in 24 hours." }
    return keeps ? "\(out) Saved on this machine." : "\(out) Deleted in 24 hours."
}

// MARK: Several at once

extension Store {
    /// Answers a grouped card whole: the server checks every answer before writing any
    /// file, then tells the agent of them all in one prompt. A decline is held while
    /// the task's server is down, like the single card's; a value wakes first.
    func answerSecrets(_ key: SessionKey, _ answers: [[String: JSON]]) async throws {
        let ids = answers.compactMap { a -> String? in if case .string(let id)? = a["requestId"] { id } else { nil } }
        try await answerSecretCard(key, "answer_secret_requests", [
            "sessionId": .string(key.id), "answers": .array(answers.map(JSON.object)),
        ], ids, declined: answers.allSatisfy { $0.count == 1 })
    }

    /// The open asks the card at `request` draws (`secretGroup`).
    func secretCard(_ key: SessionKey, _ request: SecretRequest) -> [SecretRequest] {
        secretGroup(secretAsks[key] ?? [], request)
    }
}

/// The asks a card at `request` draws, from a session's open cards: its whole group, in
/// the order asked, where it is the group's first still open; none where another leads;
/// itself where it was asked alone.
func secretGroup(_ open: [AgentEvent], _ request: SecretRequest) -> [SecretRequest] {
    guard let group = request.group else { return [request] }
    let asks = open.compactMap { e -> SecretRequest? in
        if case .secretRequested(let r) = e.payload, r.group == group { r } else { nil }
    }
    return asks.first?.requestId == request.requestId ? asks : []
}

/// One row of a grouped card as the reader left it. A saved one starts on Use saved.
struct SecretField: Equatable {
    var pasting: Bool
    var pick: String
    var value = ""
    var keep = false
    var auto = false
    var declined = false

    init(_ ask: SecretRequest) {
        pasting = ask.closest == nil
        pick = ask.closest ?? ask.savedNames?.first ?? ask.name
    }

    /// Using it without asking keeps a pasted one, so Save reads as on while that is.
    var keeps: Bool { keep || auto }
    var filled: Bool { !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}

/// `answer_secret_requests`' answers, one per ask: a declined row, or every row where
/// the card itself was declined, is its request id alone.
func secretAnswers(_ asks: [SecretRequest], _ fields: [String: SecretField], declineAll: Bool) -> [[String: JSON]] {
    asks.map { ask in
        let f = fields[ask.requestId] ?? SecretField(ask)
        let id = JSON.string(ask.requestId)
        if declineAll || f.declined { return ["requestId": id] }
        if !f.pasting { return ["requestId": id, "useSaved": .bool(true), "always": .bool(f.auto), "from": .string(f.pick)] }
        return ["requestId": id, "value": .string(f.value.trimmingCharacters(in: .whitespacesAndNewlines)),
                "keep": .bool(f.keeps), "always": .bool(f.auto)]
    }
}

/// The names one `wain secret request` asked together, one row each and one Share.
/// A row declined folds to its name with Undo; nothing goes out until Share, which
/// answers every row in one call. Its × declines them all.
struct SecretGroupCard: View {
    @Environment(Store.self) private var store
    let key: SessionKey
    /// The group's open asks, in the order asked.
    let asks: [SecretRequest]
    let asker: SecretParty?
    let bare: Bool

    /// Keyed by request id: a row answered elsewhere leaves, a late one arrives.
    @State private var fields: [String: SecretField] = [:]
    /// True while declining the card, false while sharing.
    @State private var sending: Bool?
    @State private var error: String?
    /// The request id whose saved-secret sheet is open.
    @State private var choosing: String?
    @FocusState private var focus: String?
    /// The toggles' square, grown with the text up to the boards' 48.
    @ScaledMetric(relativeTo: .subheadline) private var scaled: CGFloat = 40
    private var box: CGFloat { min(max(scaled, 40), 48) }

    private var first: SecretRequest { asks[0] }
    private var who: SecretParty? { asker ?? first.task.map { store.secretParty($0, chat: key.server) } }
    private var busy: Bool { sending != nil }
    private var open: [SecretRequest] { asks.filter { !field($0).declined } }
    private var pasted: [SecretRequest] { open.filter { field($0).pasting } }
    /// A declined row goes out with Share, so every row declined leaves nothing to share.
    private var ready: Bool { !open.isEmpty && pasted.allSatisfy { field($0).filled } }

    private func field(_ ask: SecretRequest) -> SecretField { fields[ask.requestId] ?? SecretField(ask) }

    private func binding(_ ask: SecretRequest) -> Binding<SecretField> {
        Binding(get: { field(ask) }, set: { fields[ask.requestId] = $0 })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            VStack(alignment: .leading, spacing: 14) {
                Group {
                    SecretHead(who: who, title: first.label ?? "\(asks.count) secrets", reason: first.reason, url: first.url) {
                        send(decline: true)
                    }
                    VStack(spacing: 0) {
                        ForEach(Array(asks.enumerated()), id: \.element.requestId) { i, ask in
                            row(ask).overlay(alignment: .top) { if i > 0 { Theme.hairline.frame(height: 1) } }
                        }
                    }
                }
                // While it shares, all but Share fades.
                .opacity(busy ? 0.5 : 1)
                share
                if let error {
                    Text(error).font(Theme.Font.footnote).foregroundStyle(Theme.destructive)
                }
            }
            .padding(.top, bare ? 0 : 14)
            .padding([.horizontal, .bottom], bare ? 0 : Theme.Space.l)
            .background(bare ? .clear : Theme.well, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.group, style: .continuous).strokeBorder(bare ? .clear : Theme.hairline))
            if !pasted.isEmpty {
                let kept = pasted.filter { field($0).keeps }.count
                Text(secretLifeLine(keeps: kept == 0 ? false : kept == pasted.count ? true : nil, task: first.task))
                    .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).padding(.horizontal, bare ? 0 : Theme.Space.l)
            }
        }
        .disabled(busy)
        .frame(maxWidth: .infinity, alignment: .leading)
        .sheet(isPresented: Binding(get: { choosing != nil }, set: { if !$0 { choosing = nil } })) {
            if let ask = asks.first(where: { $0.requestId == choosing }) {
                NavigationStack {
                    SecretPicker(names: ask.savedNames ?? [], machine: store.name(of: key.server), pick: binding(ask).pick)
                }
                .presentationDetents([.medium, .large])
            }
        }
    }

    private var share: some View {
        Button { send(decline: false) } label: {
            HStack(spacing: 6) {
                Image(systemName: "checkmark.shield.fill")
                Text(sending == false ? "Sharing…" : "Share")
            }
            // Idiom, not size class: the iPad's detail column can report compact.
            .frame(maxWidth: UIDevice.current.userInterfaceIdiom == .phone ? .infinity : nil)
        }
        .buttonStyle(FilledStyle())
        .opacity(ready || busy ? 1 : 0.5)
        .disabled(busy || !ready)
    }

    /// One secret: its name with a way between a saved one and pasting, and its own
    /// decline; then what it sends, with Save to Vault on a pasted one and Auto.
    private func row(_ ask: SecretRequest) -> some View {
        let f = binding(ask)
        let v = f.wrappedValue
        return VStack(alignment: .leading, spacing: Theme.Space.xs) {
            if v.declined || ask.closest == nil {
                HStack(spacing: Theme.Space.xs) { name(ask, v); trailing(ask, f) }
            } else {
                // "Paste a new one" wraps under a name too long to sit beside it.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: Theme.Space.xs) { name(ask, v); trailing(ask, f) }
                    VStack(alignment: .trailing, spacing: 0) { name(ask, v); trailing(ask, f) }
                }
            }
            if !v.declined {
                HStack(spacing: Theme.Space.s) {
                    if v.pasting { paste(ask, f) } else { useSaved(ask, v) }
                    if v.pasting {
                        IconToggle(on: v.keeps, label: "Save to Vault, \(ask.name)", box: box) { f.wrappedValue.keep.toggle() } icon: {
                            Image(systemName: "lock.fill").font(.system(size: 14))
                        }
                        .disabled(v.auto)
                    }
                    IconToggle(on: v.auto, label: "Let agents use it without asking you, \(ask.name)", box: box) {
                        f.wrappedValue.auto.toggle()
                    } icon: {
                        NewBotGlyph().fill(style: FillStyle(eoFill: true)).frame(width: 18, height: 18)
                    }
                }
            }
        }
        .padding(.top, Theme.Space.s)
        .padding(.bottom, Theme.Space.m)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func name(_ ask: SecretRequest, _ v: SecretField) -> some View {
        Text(ask.name)
            .font(Theme.Font.subhead).monospaced().fontWeight(.medium)
            .foregroundStyle(v.declined ? Theme.tertiary : Theme.text)
            .strikethrough(v.declined, color: Theme.tertiary)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func trailing(_ ask: SecretRequest, _ f: Binding<SecretField>) -> some View {
        if f.wrappedValue.declined {
            textButton("Undo", strong: true) { f.wrappedValue.declined = false }
                .accessibilityLabel("Undo, share \(ask.name)")
        } else {
            HStack(spacing: 2) {
                if ask.closest != nil {
                    textButton(f.wrappedValue.pasting ? "Use saved" : "Paste a new one") {
                        f.wrappedValue.pasting.toggle()
                        f.wrappedValue.value = ""
                    }
                }
                Button {
                    // Its value goes with it.
                    withAnimation(Theme.motion) {
                        f.wrappedValue.declined = true
                        f.wrappedValue.value = ""
                    }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Theme.tertiary)
                        .frame(width: 28, height: 28)
                }
                .buttonStyle(RowButtonStyle())
                .accessibilityLabel("Decline \(ask.name)")
            }
            .fixedSize()
        }
    }

    private func paste(_ ask: SecretRequest, _ f: Binding<SecretField>) -> some View {
        // Not a password field's content type: no password manager offers to fill or save it.
        SecureField("", text: f.value, prompt: Text("Paste the value").foregroundStyle(Theme.tertiary))
            .textContentType(.oneTimeCode)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.next)
            .focused($focus, equals: ask.requestId)
            .onSubmit { send(decline: false) }
            .font(Theme.Font.body)
            .foregroundStyle(Theme.text)
            .padding(.horizontal, Theme.Space.m)
            .frame(minHeight: box)
            .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.md, style: .continuous))
            .accessibilityLabel(ask.name)
    }

    /// What this row sends, filled like a button; ⌄ opens the other saved ones. Names
    /// the saved one only where it is not the asked name the row already shows.
    private func useSaved(_ ask: SecretRequest, _ v: SecretField) -> some View {
        let picker = (ask.savedNames ?? []).count > 1
        let named = v.pick == ask.name ? Text("Use saved") : Text("Use saved ") + Text(v.pick).monospaced()
        return Button { choosing = ask.requestId } label: {
            HStack(spacing: 2) {
                HStack(spacing: 6) {
                    Image(systemName: "key.fill")
                    named.lineLimit(1).truncationMode(.middle)
                }
                .padding(.horizontal, 14)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                .background(Theme.primary, in: UnevenRoundedRectangle(
                    topLeadingRadius: Theme.Radius.md, bottomLeadingRadius: Theme.Radius.md,
                    bottomTrailingRadius: picker ? 0 : Theme.Radius.md, topTrailingRadius: picker ? 0 : Theme.Radius.md,
                    style: .continuous))
                if picker {
                    Image(systemName: "chevron.down")
                        .frame(width: 40)
                        .frame(maxHeight: .infinity)
                        .background(Theme.primary, in: UnevenRoundedRectangle(
                            topLeadingRadius: 0, bottomLeadingRadius: 0,
                            bottomTrailingRadius: Theme.Radius.md, topTrailingRadius: Theme.Radius.md, style: .continuous))
                }
            }
            .font(Theme.Font.pill)
            .foregroundStyle(Theme.onPrimary)
            .frame(minHeight: box)
            .fixedSize(horizontal: false, vertical: true)
        }
        .buttonStyle(PressedStyle())
        .allowsHitTesting(picker)
        .accessibilityLabel(picker ? "Use saved \(v.pick), or pick another" : "Use saved \(v.pick)")
    }

    private func textButton(_ title: String, strong: Bool = false, _ action: @escaping () -> Void) -> some View {
        Button { withAnimation(Theme.motion, action) } label: {
            Text(title)
                .font(Theme.Font.subhead)
                .fontWeight(strong ? .semibold : nil)
                .foregroundStyle(strong ? Theme.text : Theme.secondary)
                .padding(.horizontal, Theme.Space.s)
                .frame(minHeight: 44)
        }
        .buttonStyle(RowButtonStyle())
        .padding(.vertical, -8)
    }

    private func send(decline: Bool) {
        guard sending == nil else { return }
        // Return in a field with another still empty goes on to that one.
        if !decline, let empty = pasted.first(where: { !field($0).filled }) {
            focus = empty.requestId
            return
        }
        guard decline || ready else { return }
        sending = decline
        error = nil
        let answers = secretAnswers(asks, fields, declineAll: decline)
        Task {
            do {
                try await store.answerSecrets(key, answers)
                for id in fields.keys { fields[id]?.value = "" }
                decline ? Haptic.tap() : Haptic.success()
            } catch let e {
                error = sentence(e.localizedDescription)
                sending = nil
            }
        }
    }
}

/// A square on or off: Save to Vault and Auto on a grouped card's row. Off sits on
/// the raised fill, on takes the filled button's.
private struct IconToggle<Icon: View>: View {
    let on: Bool
    let label: String
    let box: CGFloat
    let action: () -> Void
    @ViewBuilder let icon: Icon
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        Button {
            Haptic.select()
            withAnimation(Theme.motion, action)
        } label: {
            icon
                .foregroundStyle(on ? Theme.onPrimary : Theme.secondary)
                .frame(width: box, height: box)
                .background(on ? Theme.primary : Theme.raised, in: .rect(cornerRadius: Theme.Radius.md, style: .continuous))
                .opacity(enabled ? 1 : 0.5)
        }
        .buttonStyle(PressedStyle())
        .accessibilityLabel(label)
        .accessibilityValue(on ? "On" : "Off")
        .accessibilityAddTraits(.isToggle)
    }
}

private struct PressedStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.contentShape(.rect).pressed(configuration.isPressed)
    }
}

/// The desktop's new-bot glyph, a face with two eyes: Auto, "use it without asking".
struct NewBotGlyph: Shape {
    func path(in r: CGRect) -> Path {
        let s = r.width / 16
        func box(_ x: Double, _ y: Double, _ w: Double, _ h: Double) -> CGRect {
            CGRect(x: r.minX + x * s, y: r.minY + y * s, width: w * s, height: h * s)
        }
        var p = Path()
        p.addRoundedRect(in: box(1.75, 2.25, 12.5, 11.5), cornerSize: CGSize(width: 5 * s, height: 5 * s), style: .continuous)
        for x in [6.25, 9.75] {
            p.addRoundedRect(in: box(x - 0.9, 6, 1.8, 3.8), cornerSize: CGSize(width: 0.9 * s, height: 0.9 * s))
        }
        return p
    }
}

/// Every secret saved on the answering machine, as a list rather than a menu: a
/// vault of ten names reads badly in one. A tap picks it for Use saved and closes.
private struct SecretPicker: View {
    let names: [String]
    let machine: String
    @Binding var pick: String
    @State private var query = ""
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let shown = matchSecrets(names, query)
        let list = List {
            Section("Saved on \(machine)") {
                ForEach(shown, id: \.self) { name in
                    Button {
                        pick = name
                        Haptic.select()
                        dismiss()
                    } label: {
                        HStack {
                            Text(name).monospaced().foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                            Spacer()
                            if name == pick {
                                Image(systemName: "checkmark").font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text)
                            }
                        }
                        .font(Theme.Font.body)
                    }
                    .accessibilityAddTraits(name == pick ? .isSelected : [])
                }
                if shown.isEmpty { Text("No secret matches").foregroundStyle(Theme.secondary) }
            }
        }
        .themedList()
        .navigationTitle("Saved secrets")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        if names.count > secretSearchAfter {
            list.searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search secrets")
        } else {
            list
        }
    }
}

/// The card's answer buttons: the filled near-white, 40pt, at full strength even
/// while it waits on a value. `leading`/`trailing` square the corners where two meet.
struct FilledStyle: ButtonStyle {
    var leading = Theme.Radius.md
    var trailing = Theme.Radius.md
    var width: CGFloat?

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.Font.pill)
            .foregroundStyle(Theme.onPrimary)
            .padding(.horizontal, width == nil ? 14 : 0)
            .padding(.vertical, 6)
            .frame(width: width)
            .frame(minHeight: 40)
            .background(Theme.primary, in: UnevenRoundedRectangle(
                topLeadingRadius: leading, bottomLeadingRadius: leading,
                bottomTrailingRadius: trailing, topTrailingRadius: trailing, style: .continuous))
            .contentShape(.rect)
            .pressed(configuration.isPressed)
    }
}

/// The desktop's server mark beside a task on another machine, with the machine's name.
struct MachineMark: View {
    let machine: String

    var body: some View {
        HStack(spacing: 3) {
            ServerGlyph().fill(Theme.tertiary, style: FillStyle(eoFill: true)).frame(width: 11, height: 11)
            Text(machine).foregroundStyle(Theme.tertiary).lineLimit(1)
        }
    }
}

// MARK: Lines

/// A closed secret card, in the words and size of "Started a new task": what happened
/// and who to, never the value or where it went. Also a task's note that it asked its bot,
/// a restart's line, and a bot's change to a chat's notifications.
struct SecretLine: View {
    @Environment(Store.self) private var store
    @Environment(\.openTask) private var openTask
    @Environment(\.openSession) private var openSession
    /// The session it was logged in.
    let key: SessionKey
    let event: AgentEvent

    var body: some View {
        if case .notice(let text) = event.payload {
            Text(text)
                .font(Theme.Font.subhead)
                .foregroundStyle(Theme.tertiary)
                .frame(maxWidth: .infinity, alignment: .leading)
        } else if case .notifySet(let set) = event.payload {
            NotifySetLine(server: key.server, set: set)
        } else if case .cloudGitHubLost(let lost) = event.payload {
            CloudLostLine(lost: lost)
        } else if case .agentSignedIn(let harness) = event.payload {
            SignedInLine(harness: harness)
        } else if case .restartCut(let cut) = event.payload, let line = cut.line() {
            // A restart's line in this shape, with no glyph (#165). Only a resume is
            // short enough to hold to one line; a reason not to wraps.
            line.split(separator: "`", omittingEmptySubsequences: false).enumerated()
                .reduce(Text("")) { $0 + ($1.offset % 2 == 1 ? Text($1.element).monospaced() : Text($1.element)) }
                .font(Theme.Font.subhead)
                .foregroundStyle(Theme.tertiary)
                .lineLimit(cut.outcome == "resumed" ? 1 : nil)
                .frame(maxWidth: .infinity, alignment: .leading)
        } else if case .contextCompacted(let pre, let post, let saved, let reason, let error) = event.payload {
            CompactionLine(preTokens: pre, postTokens: post, saved: saved, reason: reason, error: error)
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: login ? "rectangle.portrait.and.arrow.right" : "key.fill").imageScale(.small)
                // A card asking for several leaves a line each: wrapped, never a name cut short.
                Flow(spacing: 5) { words }
            }
            .font(Theme.Font.subhead)
            .foregroundStyle(Theme.tertiary)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var login: Bool {
        switch event.payload {
        case .loginAnswered, .loginRequested: true
        default: false
        }
    }

    @ViewBuilder private var words: some View {
        switch event.payload {
        case .loginAnswered(let a):
            let chip = a.task.map { store.secretParty($0, chat: key.server) }
            let machine = a.task?.machine ?? store.name(of: key.server)
            if a.outcome == "declined" {
                Text(chip == nil ? "Declined the login" : "Declined the login for")
            } else {
                Text("Logged in to \(a.site)" + (chip == nil ? " · kept on \(machine)" : " for"))
            }
            if let chip {
                Button { chip.key.map { openTask?($0) } } label: { Chip(seed: chip.id, title: chip.title) }
                    .buttonStyle(.plain)
                    .disabled(chip.key == nil)
                if a.outcome != "declined" { Text("· kept on \(machine)") }
            }
        case .loginRequested(let r):
            let bot = store.botOf(key)
            let chat = bot.flatMap { b in store.servers.lazy.compactMap { s in store.botChat(s.id, b).last }.first }
            Text("Asked")
            if let bot {
                Button { chat.map { openSession?($0) } } label: { Chip(seed: bot.id, avatar: bot.avatar, title: bot.name) }
                    .buttonStyle(.plain)
                    .disabled(chat == nil)
            } else {
                Text("its bot")
            }
            Text("to log in to \(r.site)")
        case .secretAnswered(let a):
            let chip = a.task.map { store.secretParty($0, chat: key.server) }
            if a.outcome == "declined" {
                Text("Declined ") + Text(a.name).monospaced() + Text(chip == nil ? "" : " for")
            } else if chip != nil {
                Text("Sent ") + Text(a.name).monospaced() + Text(" to")
            } else if a.outcome == "used" {
                Text("Used saved ") + Text(a.name).monospaced() + Text(a.auto == true ? " without asking" : "")
            } else {
                Text("Saved ") + Text(a.name).monospaced() + Text(a.kept == true ? " on this machine" : " for 24 hours")
            }
            if let chip {
                Button { chip.key.map { openTask?($0) } } label: { Chip(seed: chip.id, title: chip.title) }
                    .buttonStyle(.plain)
                    .disabled(chip.key == nil)
                if let machine = chip.machine { MachineMark(machine: machine) }
            }
        case .secretRequested(let r):
            let bot = store.botOf(key)
            let chat = bot.flatMap { b in store.servers.lazy.compactMap { s in store.botChat(s.id, b).last }.first }
            Text("Asked")
            if let bot {
                Button { chat.map { openSession?($0) } } label: { Chip(seed: bot.id, avatar: bot.avatar, title: bot.name) }
                    .buttonStyle(.plain)
                    .disabled(chat == nil)
            } else {
                Text("its bot")
            }
            Text("for ") + Text(r.name).monospaced()
        default:
            EmptyView()
        }
    }

    private struct Chip: View {
        let seed: String
        var avatar: BotAvatar?
        let title: String

        var body: some View {
            HStack(spacing: 5) {
                BotFace(seed: seed, avatar: avatar, size: 18)
                Text(title).foregroundStyle(Theme.text)
            }
        }
    }
}

/// A settled compaction (#515): why Wain compacted, and the counts it took
/// the chat from and to, where the harness reported both. A manual
/// `/compact` keeps the plainer line the desktop draws.
struct CompactionLine: View {
    let preTokens: Int64?
    let postTokens: Int64?
    let saved: Int64?
    let reason: String?
    /// A compaction that produced nothing (#532), in the harness's sentence.
    /// Present, the line is a failure and the counts are absent — drawn off
    /// them alone, failures read as the successes they were not.
    var error: String? = nil

    private var label: String {
        switch reason {
        case "idle": "Compacted while idle"
        case "before_sending": "Compacted before sending"
        default: "Compacted"
        }
    }

    private var counts: String? {
        if reason != nil, let pre = preTokens, let post = postTokens {
            return "\(compactTokens(pre)) → \(compactTokens(post))"
        }
        if reason == nil, let saved, saved > 0 {
            return "Saved \(compactTokens(saved)) tokens"
        }
        return nil
    }

    var body: some View {
        if let error {
            Text(error)
                .font(Theme.Font.footnote)
                .foregroundStyle(Theme.destructive)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityLabel(error)
        } else {
            settled
        }
    }

    private var settled: some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s) {
            Text(label)
                .font(Theme.Font.footnoteMedium)
                .foregroundStyle(Theme.text)
            if let counts {
                if reason != nil {
                    Text("·").font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                }
                Text(counts).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityLabel(accessibilityText)
    }

    /// The counts as full numbers, where both are drawn.
    private var accessibilityText: String {
        if reason != nil, let pre = preTokens, let post = postTokens {
            return "\(label). \(pre.formatted()) tokens to \(post.formatted()) tokens."
        }
        return label
    }
}

/// `152K`, the board's shorthand; the full counts ride the accessibility label.
func compactTokens(_ n: Int64) -> String {
    if n < 1_000 { return "\(n)" }
    if n < 1_000_000 {
        let v = Double(n) / 1_000
        return (v.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(v))K" : String(format: "%.1fK", v))
    }
    let v = Double(n) / 1_000_000
    return (v.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(v))M" : String(format: "%.1fM", v))
}

// MARK: Settings

/// One saved secret as `list_secrets` names it: never its value.
struct SecretSummary: Decodable, Hashable, Identifiable {
    let name: String
    let modified: String
    let always: Bool?
    var id: String { name }
}

/// Saved secrets on one machine at a time, picked at the top. A value is written
/// here and never read back: the server answers names alone.
struct SecretsSettings: View {
    @Environment(Store.self) private var store
    @State private var picked: UUID?
    @State private var secrets: [SecretSummary]?
    @State private var error: String?
    /// The sheet open: no secret adds, a secret replaces that one.
    @State private var editing: Editing?
    @State private var deleting: SecretSummary?
    /// The first connected server Cloud is open to, which Cloud keys read through; none hides them.
    @State private var cloudServer: UUID?

    struct Editing: Identifiable {
        var secret: SecretSummary?
        var id: String { secret?.name ?? "" }
    }

    private var machines: [Server] { store.live.filter { store.serverState[$0.id] == .connected } }
    /// A machine that went away takes the pick back to the first.
    private var server: UUID? { machines.first { $0.id == picked }?.id ?? machines.first?.id }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    RowGroup { machinePicker }
                    GroupLabel("Saved on each machine. Values can't be read back.").padding(.horizontal, Theme.Space.m)
                }
                list
                if let cloudServer { VaultCloudKeys(server: cloudServer) }
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.top, Theme.Space.m)
            .padding(.bottom, Theme.Space.xl)
        }
        .background(Theme.card.ignoresSafeArea())
        .foregroundStyle(Theme.text)
        .navigationTitle("Vault")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            Button { editing = Editing() } label: { Image(systemName: "plus") }
                .disabled(server == nil)
                .accessibilityLabel("Add secret")
        }
        .task(id: "\(server?.uuidString ?? "")|\(store.secretsRevision)") { await read() }
        .task(id: Cloud.servers(store)) {
            // As Settings → Cloud picks its server. No answer yet keeps what is shown.
            let answers = await Cloud.answers(store)
            guard !answers.isEmpty else { return }
            cloudServer = answers.first { $0.orgs.available }?.server
            if let cloudServer { try? await store.cloud.loadAccounts(store, via: cloudServer) }
        }
        .sheet(item: $editing) { e in
            if let server { SecretSheet(server: server, secret: e.secret, saved: secrets ?? []) }
        }
        .confirmationDialog("Delete \(deleting?.name ?? "")?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            titleVisibility: .visible, presenting: deleting) { s in
            Button("Delete", role: .destructive) { Task { await call("delete_secret", ["name": .string(s.name)]) } }
        } message: { _ in
            Text("Agents will have to ask for it again.")
        }
    }

    private var machinePicker: some View {
        Menu {
            Picker("Machine", selection: Binding(get: { server }, set: { picked = $0 })) {
                ForEach(machines) { Text($0.name).tag(Optional($0.id)) }
            }
        } label: {
            SettingsRow("Machine", value: server.map { store.name(of: $0) } ?? "None connected", trailing: "chevron.up.chevron.down")
        }
        .disabled(machines.isEmpty)
    }

    @ViewBuilder private var list: some View {
        if let error {
            Text(error).font(Theme.Font.footnote).foregroundStyle(Theme.destructive).padding(.horizontal, Theme.Space.xs)
        } else if let secrets, secrets.isEmpty {
            GroupLabel("None saved yet.")
        } else if let secrets {
            RowGroup {
                ForEach(Array(secrets.enumerated()), id: \.element.id) { i, s in
                    if i > 0 { RowDivider() }
                    row(s)
                }
            }
        }
    }

    private func row(_ s: SecretSummary) -> some View {
        HStack(spacing: Theme.Space.m) {
            VStack(alignment: .leading, spacing: 2) {
                Text(s.name).font(Theme.Font.body).monospaced().lineLimit(1)
                Text("Saved \(day(s.modified))").font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Toggle(isOn: Binding(get: { s.always == true }, set: { on in
                Haptic.select()
                Task { await call("set_secret_always", ["name": .string(s.name), "on": .bool(on)]) }
            })) {
                Text("Auto").font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
            }
            .toggleStyle(SwitchStyle())
            .fixedSize()
            .accessibilityLabel("Let agents use \(s.name) without asking")
            Menu {
                Button("Replace") { editing = Editing(secret: s) }
                Button("Delete", role: .destructive) { deleting = s }
            } label: {
                Image(systemName: "ellipsis").font(Theme.Font.body.font).foregroundStyle(Theme.secondary)
                    .frame(width: 32, height: 44).contentShape(.rect)
            }
            .accessibilityLabel("\(s.name) options")
        }
        .padding(.leading, Theme.Space.l)
        .padding(.trailing, Theme.Space.s)
        .frame(minHeight: 60)
    }

    private func read() async {
        guard let server else { secrets = nil; return }
        do {
            secrets = try await store.call(server, "list_secrets", as: [SecretSummary].self)
            error = nil
        } catch let e {
            error = sentence(e.localizedDescription)
        }
    }

    /// A change lands as `secrets_changed`, which reads the list again.
    private func call(_ cmd: String, _ args: [String: JSON]) async {
        guard let server else { return }
        do { _ = try await store.call(server, cmd, args, as: JSON.self) } catch let e { error = sentence(e.localizedDescription) }
    }

    private func day(_ iso: String) -> String {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        f.locale = Locale(identifier: "en_US_POSIX")
        return f.date(from: String(iso.prefix(10)))?.formatted(date: .abbreviated, time: .omitted) ?? ""
    }
}

/// Cloud keys under the machine's secrets (#257): the API keys Settings → Cloud → Your accounts
/// keeps sealed on the site, by their last four alone, the same whichever machine is picked.
/// Auto is Your accounts' "Cloud tasks use", one `way` in the one `store.cloud.accounts`, so
/// either page shows the other's change.
private struct VaultCloudKeys: View {
    @Environment(Store.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    let server: UUID
    @State private var replacing: CloudAccount?
    @State private var removing: CloudAccount?
    @State private var error: String?

    var body: some View {
        let kept = (store.cloud.accounts ?? []).filter { $0.key != nil }
        if !kept.isEmpty {
            VStack(alignment: .leading, spacing: Theme.Space.s) {
                header
                RowGroup {
                    ForEach(Array(kept.enumerated()), id: \.element.id) { i, a in
                        if i > 0 { RowDivider() }
                        row(a)
                    }
                }
                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    if let error { Text(error).foregroundStyle(Theme.destructive) }
                    Text("Your API keys for Cloud tasks, from Settings → Cloud. Only the last four characters are shown.")
                    Text("Auto lets Cloud tasks use a key without asking. With it off, each new machine asks you to sign in.")
                }
                .font(Theme.Font.footnote)
                .foregroundStyle(Theme.tertiary)
                .padding(.horizontal, Theme.Space.m)
            }
            .sheet(item: $replacing) { CloudKeySheet(account: $0, server: server) }
        }
    }

    /// The row with its Remove confirm, which iOS 26 draws as a popover pointing at what it hangs off.
    private func row(_ a: CloudAccount) -> some View {
        rowBody(a).confirmationDialog("Remove your \(a.name) API key?",
                                      isPresented: Binding(get: { removing?.id == a.id }, set: { if !$0 { removing = nil } }),
                                      titleVisibility: .visible) {
            Button("Remove", role: .destructive) { act { try await store.cloud.removeKey(store, via: server, provider: a.provider) } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("It goes from Settings → Cloud as well. Your next Cloud task signs in on its machine.")
        }
    }

    @ViewBuilder private var header: some View {
        let title = Text("Cloud keys").foregroundStyle(Theme.secondary)
        let note = Text("On every Cloud machine you start").foregroundStyle(Theme.tertiary)
        Group {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 0) { title; note }
            } else {
                HStack(alignment: .firstTextBaseline, spacing: Theme.Space.m) {
                    title
                    Spacer(minLength: 0)
                    note.multilineTextAlignment(.trailing)
                }
            }
        }
        .font(Theme.Font.footnote)
        .padding(.horizontal, Theme.Space.m)
    }

    /// Name and detail, Auto, ⋯; stacked under them at the accessibility sizes, as the AX3 board draws it.
    @ViewBuilder private func rowBody(_ a: CloudAccount) -> some View {
        let title = "\(a.name) API key"
        let words = VStack(alignment: .leading, spacing: 2) {
            Text(title).font(Theme.Font.body)
            Text(CloudText.keyDetail(a)).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
        }
        let auto = Toggle(isOn: Binding(get: { a.way == "key" }, set: { on in
            Haptic.select()
            act { try await store.cloud.setWay(store, via: server, provider: a.provider, way: on ? "key" : "machine") }
        })) {
            Text("Auto").font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
        }
        .toggleStyle(SwitchStyle())
        .fixedSize()
        .accessibilityLabel("Let Cloud tasks use your \(title) without asking")
        let more = Menu {
            Button("Replace") { replacing = a }
            Button("Remove", role: .destructive) { removing = a }
        } label: {
            Image(systemName: "ellipsis").font(Theme.Font.body.font).foregroundStyle(Theme.secondary)
                .frame(width: typeSize.isAccessibilitySize ? 44 : 32, height: 44).contentShape(.rect)
        }
        .accessibilityLabel("\(title) options")
        if typeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 10) {
                words
                HStack { auto; Spacer(minLength: 0); more }
            }
            .padding(.leading, Theme.Space.l)
            .padding(.trailing, Theme.Space.s)
            .padding(.top, Theme.Space.m)
            .padding(.bottom, 10)
        } else {
            HStack(spacing: Theme.Space.m) {
                words.frame(maxWidth: .infinity, alignment: .leading)
                auto
                more
            }
            .padding(.leading, Theme.Space.l)
            .padding(.trailing, Theme.Space.s)
            .padding(.vertical, Theme.Space.s)
            .frame(minHeight: 60)
        }
    }

    /// A change through the account's server; a refusal says why under the keys.
    private func act(_ run: @escaping () async throws -> Void) {
        Task {
            do {
                try await run()
                error = nil
            } catch let e {
                Haptic.error()
                error = sentence(e.localizedDescription)
            }
        }
    }
}

/// Adds a secret, or replaces `secret`'s value with its name fixed. Auto is set after
/// the value lands, since the server only takes it for a saved name.
private struct SecretSheet: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    let server: UUID
    let secret: SecretSummary?
    let saved: [SecretSummary]
    @State private var newName = ""
    @State private var value = ""
    @State private var auto: Bool
    @State private var busy = false
    @State private var error: String?
    @FocusState private var focus: Field?

    private enum Field { case name, value }

    init(server: UUID, secret: SecretSummary?, saved: [SecretSummary]) {
        self.server = server
        self.secret = secret
        self.saved = saved
        _auto = State(initialValue: secret?.always == true)
    }

    private var replacing: Bool { secret != nil }
    private var name: String { secret?.name ?? newName.trimmingCharacters(in: .whitespaces) }
    /// The server's own `valid_name`.
    private var nameOk: Bool { name.wholeMatch(of: /[A-Za-z_][A-Za-z0-9_]{0,63}/) != nil }
    /// Adding under a saved name overwrites it, which the reader should know.
    private var existing: SecretSummary? { saved.first { $0.name == name } }
    private var filled: Bool { !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.xl) {
                    VStack(alignment: .leading, spacing: Theme.Space.s) {
                        RowGroup(radius: Theme.Radius.group) {
                            field("Name") {
                                TextField("Name", text: replacing ? .constant(secret?.name ?? "") : $newName,
                                          prompt: Text("GITHUB_TOKEN").foregroundStyle(Theme.tertiary))
                                    .monospaced()
                                    .foregroundStyle(replacing ? Theme.secondary : Theme.text)
                                    .disabled(replacing)
                                    .focused($focus, equals: .name)
                            }
                            RowDivider(inset: 0)
                            field("Value") {
                                // Not a password's content type: no password manager offers to fill or save it.
                                SecureField("Value", text: $value, prompt: Text("Paste the value").foregroundStyle(Theme.tertiary))
                                    .textContentType(.oneTimeCode)
                                    .focused($focus, equals: .value)
                            }
                        }
                        Group {
                            if let error {
                                Text(error).foregroundStyle(Theme.destructive)
                            } else if !replacing, !newName.trimmingCharacters(in: .whitespaces).isEmpty, !nameOk {
                                Text("Letters, digits and _, like GITHUB_TOKEN.").foregroundStyle(Theme.secondary)
                            } else if !replacing, existing != nil {
                                Text("\(name) is saved already; this replaces it.").foregroundStyle(Theme.secondary)
                            } else {
                                Text("Saved on \(store.name(of: server)). Its value can't be read back.").foregroundStyle(Theme.tertiary)
                            }
                        }
                        .font(Theme.Font.footnote)
                        .padding(.horizontal, Theme.Space.xs)
                    }
                    RowGroup(radius: Theme.Radius.group) {
                        switchRow("Let agents use it without asking you", $auto)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 14)
            }
            .background(Theme.card.ignoresSafeArea())
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(replacing ? "Replace secret" : "Add secret")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(busy ? "Saving…" : replacing ? "Replace" : "Save") { Task { await save() } }
                        .fontWeight(.semibold)
                        .disabled(busy || !filled || !nameOk)
                }
            }
            .onAppear { focus = replacing ? .value : .name }
        }
        .interactiveDismissDisabled(busy)
    }

    private func field(_ label: String, @ViewBuilder _ input: () -> some View) -> some View {
        HStack(spacing: Theme.Space.m) {
            Text(label).foregroundStyle(Theme.secondary).frame(width: 72, alignment: .leading)
            input()
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityLabel(label)
        }
        .font(Theme.Font.body)
        .padding(.horizontal, Theme.Space.l)
        .frame(minHeight: 52)
    }

    private func save() async {
        busy = true
        error = nil
        do {
            _ = try await store.call(server, "save_secret", ["name": .string(name),
                                                              "value": .string(value.trimmingCharacters(in: .whitespacesAndNewlines))], as: JSON.self)
            value = ""
            if auto != (existing?.always == true) {
                _ = try await store.call(server, "set_secret_always", ["name": .string(name), "on": .bool(auto)], as: JSON.self)
            }
            Haptic.success()
            dismiss()
        } catch let e {
            error = sentence(e.localizedDescription)
            busy = false
        }
    }
}
