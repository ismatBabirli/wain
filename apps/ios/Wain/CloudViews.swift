import SwiftUI

// Wain Cloud's screens on the phone (#256): a task's start in steps, the header's machine
// line and its sheet, and the notice a saved or deleted task carries. Paper's "Cloud 3 ·
// Cloud machines" group on "iPhone — tabs".

/// A Cloud task from Start until it lands on its machine: the reader's words waiting,
/// the steps, and why a failed one failed with Retry. Swapped for the task's chat once there.
struct CloudStartView: View {
    @Environment(Store.self) private var store
    @Environment(\.openURL) private var openURL
    let id: String
    let landed: (SessionKey) -> Void
    @State private var machine = false
    /// Use an API key's paste sheet, for the agent the card asks about.
    @State private var adding: CloudAccount?

    var body: some View {
        if let start = store.cloud.starts[id] {
            content(start)
                .onChange(of: start.landed) {
                    guard let key = start.landed else { return }
                    // Words typed while it started go with it, into the chat's own composer.
                    let held = SessionKey(server: start.server, id: id)
                    if let words = store.drafts[held] {
                        store.drafts[key] = words
                        store.drafts[held] = nil
                    }
                    landed(key)
                }
                .onChange(of: start.failure != nil) { _, failed in if failed { Haptic.error() } }
        } else {
            EmptyState(title: "This start has gone", message: "Open the task from Tasks.") {
                Image(systemName: "cloud").font(.largeTitle).foregroundStyle(Theme.tertiary)
            }
        }
    }

    private func content(_ start: CloudStart) -> some View {
        let agent = Picks.agentLabels[start.harness] ?? start.harness
        return ScrollViewReader { proxy in ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.l) {
                VStack(alignment: .trailing, spacing: Theme.Space.s) {
                    UserBubble(text: start.prompt, from: nil)
                    Label(start.signIn == nil ? "Sends once \(agent) starts"
                          : "Sends once you sign in to \(CloudText.signInName(start.harness) ?? agent)", systemImage: "clock")
                        .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                }
                .frame(maxWidth: .infinity, alignment: .trailing)
                CloudSteps(start: start)
                switch start.signIn {
                case .declined?: NotSignedIn(name: CloudText.signInName(start.harness) ?? agent)
                case .needed?, .signingIn?: SignInCard(start: start, signIn: signIn, useKey: useKey).id("signIn")
                case nil: EmptyView()
                }
                if let failure = start.failure {
                    VStack(alignment: .leading, spacing: Theme.Space.m) {
                        HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s) {
                            Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Theme.destructive)
                            Text("Couldn't start: \(sentence(failure))").foregroundStyle(Theme.text)
                        }
                        .font(Theme.Font.subhead)
                        Button { Task { await store.runCloudStart(start) } } label: { Text("Retry").padding(.horizontal, 18) }
                            .buttonStyle(CapsuleButtonStyle(height: 36))
                            .fixedSize()
                            .padding(.leading, 26)
                            .accessibilityIdentifier("cloudRetry")
                    }
                }
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.top, Theme.Space.m)
            .frame(maxWidth: 760)
            .frame(maxWidth: .infinity)
        }
        // At large text the card lands below the steps, out of sight; it is what the reader must act on.
        .onChange(of: start.signIn == .needed, initial: true) { _, needed in
            if needed { withAnimation { proxy.scrollTo("signIn", anchor: .bottom) } }
        } }
        .page()
        .fullScreenCover(item: Binding(get: { start.signInTerminal.map(TerminalsButton.Shown.init) },
                                       set: { if $0 == nil { start.signInTerminal = nil } })) { shown in
            if let machine = store.cloudTarget(start) { TerminalScreen(key: SessionKey(server: machine, id: id), id: shown.id) }
        }
        .sheet(item: $adding) { account in
            CloudKeySheet(account: account, server: start.server) { Task { await store.runCloudStart(start) } }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            Composer(draft: SessionKey(server: start.server, id: id), placeholder: "Queue a message", canSend: false)
                .padding(.horizontal, Theme.Space.m)
                .padding(.vertical, Theme.Space.s)
                .frame(maxWidth: 760)
                .frame(maxWidth: .infinity)
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    Text(start.title.isEmpty ? "Untitled" : start.title)
                        .font(Theme.Font.headline).foregroundStyle(Theme.text).lineLimit(1)
                    CloudLine(word: start.failure == nil ? "Starting" : "Couldn't start", failed: start.failure != nil, boat: start.host == "boat")
                }
            }
        }
    }

    private func signIn(_ start: CloudStart) {
        Task { if let url = await store.startCloudSignIn(start) { openURL(url) } }
    }

    /// Use an API key: the account behind the task's agent, read through the server that placed it.
    private func useKey(_ start: CloudStart) {
        Task {
            do {
                try await store.cloud.loadAccounts(store, via: start.server)
                adding = store.cloud.accounts?.first { $0.agent == start.harness }
            } catch {
                start.signInError = error.localizedDescription
            }
        }
    }
}

/// Sign in to Claude (or Codex), under a Cloud task's held message (#257): its agent on the
/// machine has no key and isn't signed in. Sign in runs the agent's own login in the task's
/// terminal, full screen; Use an API key adds one to the Vault; × leaves the message
/// waiting. The secret card's shape: Paper's "Cloud 4 · Agent sign-in", board 3.
struct SignInCard: View {
    let start: CloudStart
    let signIn: (CloudStart) -> Void
    let useKey: (CloudStart) -> Void
    @Environment(Store.self) private var store

    var body: some View {
        let name = CloudText.signInName(start.harness) ?? start.harness
        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        SignInMark(size: 14).foregroundStyle(Theme.text)
                        Text("Sign in to \(name)").font(Theme.Font.pill).foregroundStyle(Theme.text)
                            .accessibilityAddTraits(.isHeader)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    Button { store.declineCloudSignIn(start) } label: {
                        Image(systemName: "xmark").font(.system(size: 13, weight: .bold)).foregroundStyle(Theme.tertiary)
                            .frame(width: 28, height: 28).contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .padding(.vertical, -4)
                    .accessibilityLabel("Don't sign in")
                }
                Text(CloudText.signInBody(start.harness)).font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
                if start.harness == "codex" {
                    Label(CloudText.deviceCode, systemImage: "info.circle")
                        .font(Theme.Font.footnote).foregroundStyle(Theme.text)
                        .padding(.horizontal, 10).padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.card, in: .rect(cornerRadius: Theme.Radius.sm, style: .continuous))
                        .padding(.top, 2)
                }
                if let error = start.signInError {
                    Text(sentence(error)).font(Theme.Font.footnote).foregroundStyle(Theme.destructive)
                }
            }
            VStack(spacing: 8) {
                Button { signIn(start) } label: {
                    HStack(spacing: 6) {
                        SignInMark(size: 15)
                        Text("Sign in with \(start.harness == "codex" ? "ChatGPT" : name)")
                    }
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .foregroundStyle(Theme.page)
                    .background(Theme.text, in: .rect(cornerRadius: Theme.Radius.md, style: .continuous))
                }
                .accessibilityIdentifier("cloudSignIn")
                Button { useKey(start) } label: {
                    Text("Use an API key")
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .foregroundStyle(Theme.text)
                        .background(Theme.card, in: .rect(cornerRadius: Theme.Radius.md, style: .continuous))
                }
                .accessibilityIdentifier("cloudUseKey")
            }
            .font(Theme.Font.pill)
            .buttonStyle(.plain)
        }
        .padding(.horizontal, Theme.Space.l)
        .padding(.top, 14)
        .padding(.bottom, Theme.Space.l)
        .background(Theme.page, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.group, style: .continuous).strokeBorder(Theme.hairline))
        .accessibilityElement(children: .contain)
    }
}

/// What a declined card leaves: the message still waits, and says so above.
struct NotSignedIn: View {
    let name: String

    var body: some View {
        Label("Not signed in to \(name)", systemImage: "xmark.circle")
            .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// "Signed in to Claude · kept on this machine", where a Cloud task's agent was signed in
/// for its first message (#257), centred under it as board 5 draws it.
struct SignedInLine: View {
    let harness: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            SignInMark(size: 13).foregroundStyle(Theme.tertiary)
            Text("Signed in to \(CloudText.signInName(harness) ?? Picks.agentLabels[harness] ?? harness) · kept on this machine")
        }
        .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }
}

/// The sign-in mark, Paper's arrow into a door, drawn at the board's own stroke for `size`.
struct SignInMark: View {
    let size: CGFloat
    var weight: CGFloat = 2.4

    var body: some View {
        SignInGlyph()
            .stroke(style: StrokeStyle(lineWidth: weight * size / 24, lineCap: .round, lineJoin: .round))
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// The start's three steps: done with how long it took, the one running, the ones to come.
struct CloudSteps: View {
    let start: CloudStart

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.m) {
            ForEach(CloudStart.Step.allCases, id: \.self) { step in
                let state = start.state(step)
                HStack(spacing: 10) {
                    mark(state).frame(width: 16, height: 16)
                    Text(start.label(step))
                        .font(state == .running || state == .failed ? Theme.Font.pill : Theme.Font.subhead)
                        .foregroundStyle(state == .done ? Theme.secondary : state == .waiting ? Theme.tertiary : Theme.text)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if state == .done, let took = start.took[step] {
                        Text(CloudText.duration(took)).font(Theme.Font.footnote.font.monospacedDigit()).foregroundStyle(Theme.tertiary)
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityValue(state == .done ? "Done" : state == .running ? "In progress" : state == .failed ? "Failed" : "Waiting")
            }
        }
        .padding(.vertical, 14)
        .padding(.horizontal, Theme.Space.l)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.card, in: .rect(cornerRadius: Theme.Radius.tile, style: .continuous))
    }

    @ViewBuilder private func mark(_ state: CloudStart.StepState) -> some View {
        switch state {
        case .done: Image(systemName: "checkmark").font(.system(size: 13, weight: .bold)).foregroundStyle(Theme.add)
        case .running: ProgressView().controlSize(.small)
        case .failed: Image(systemName: "xmark").font(.system(size: 13, weight: .bold)).foregroundStyle(Theme.destructive)
        case .waiting: Circle().strokeBorder(Theme.tertiary, lineWidth: 1.4).padding(2)
        }
    }
}

/// "Cloud · Awake" under a task's title, or "Your Boat · Awake" on the reader's Boat (#260),
/// with the chevron that says it opens.
struct CloudLine: View {
    let word: String
    var failed = false
    var boat = false

    var body: some View {
        let name = boat ? "Your Boat" : "Cloud"
        HStack(spacing: 4) {
            if boat {
                BoatGlyph().frame(width: 11, height: 11)
            } else {
                Image(systemName: "cloud").font(.system(size: 10, weight: .semibold))
            }
            Text("\(name) · \(word)")
            Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold))
        }
        .font(Theme.Font.footnote)
        .foregroundStyle(failed ? Theme.destructive : Theme.tertiary)
        .lineLimit(1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(name), \(word)")
    }
}

/// Boat's sail on a 24-unit grid, as the "Cloud 7 · Your own Boat" boards draw it.
struct BoatGlyph: Shape {
    func path(in r: CGRect) -> Path {
        let s = r.width / 24
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: r.minX + x * s, y: r.minY + y * s) }
        var p = Path()
        p.addLines([pt(11.2, 2.8), pt(11.2, 14.8), pt(4.6, 14.8)])
        p.closeSubpath()
        p.addLines([pt(12.8, 5.6), pt(12.8, 14.8), pt(18.4, 14.8)])
        p.closeSubpath()
        p.addLines([pt(2.6, 16.6), pt(21.4, 16.6), pt(19.1, 20.2)])
        p.addQuadCurve(to: pt(17.75, 20.95), control: pt(18.6, 20.95))
        p.addLine(to: pt(6.25, 20.95))
        p.addQuadCurve(to: pt(4.9, 20.2), control: pt(5.4, 20.95))
        p.closeSubpath()
        return p
    }

    /// A menu's icon is an image, so the sail is drawn into one the menu tints.
    @MainActor static let menuImage: UIImage = {
        let renderer = ImageRenderer(content: BoatGlyph().frame(width: 22, height: 22))
        renderer.scale = 3
        return renderer.uiImage?.withRenderingMode(.alwaysTemplate) ?? UIImage()
    }()
}

/// The machine behind a Cloud task: its size and who pays, its state, and the time awake
/// and cost so far, counted on each second while it runs.
struct CloudMachineSheet: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    let machine: String
    let key: SessionKey
    @State private var confirm = false
    @State private var failed = false
    @State private var changing = false

    var body: some View {
        let m = store.cloud.machines[machine]
        let word = CloudText.state(m, local: store.cloud.waking[machine])
        let boat = m?.host == "boat"
        ScrollView {
        VStack(spacing: 0) {
            ZStack {
                Text("Machine").font(Theme.Font.headline).foregroundStyle(Theme.text)
                HStack {
                    Spacer()
                    Button("Done") { dismiss() }.font(Theme.Font.headline).foregroundStyle(Theme.text).frame(minHeight: 44)
                }
            }
            .frame(height: 52)
            PickCard {
                HStack(spacing: Theme.Space.m) {
                    Group {
                        if boat { BoatGlyph().frame(width: 19, height: 19) } else { Image(systemName: "cloud").font(.system(size: 17, weight: .regular)) }
                    }
                    .foregroundStyle(Theme.text).frame(width: 22)
                    VStack(alignment: .leading, spacing: 3) {
                        Text([boat ? "Your Boat" : "Cloud", CloudText.sizeName(m?.size, store.cloud.state?.sizes ?? [])].compactMap { $0 }.joined(separator: " · "))
                            .font(Theme.Font.body).foregroundStyle(Theme.text)
                        // Boat bills it, so no org pays.
                        if boat {
                            Text(CloudText.billedByBoat).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                        } else if let org = m?.org {
                            HStack(spacing: 6) {
                                OrgBadge(id: org.id, name: org.name, side: 16)
                                Text("\(org.name) pays").font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, 12)
                .rowFrame()
                PickDivider()
                HStack(spacing: Theme.Space.m) {
                    Circle().fill(dot(m)).frame(width: 9, height: 9).frame(width: 22)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(word).font(Theme.Font.body).foregroundStyle(Theme.text)
                        if let m {
                            TimelineView(.periodic(from: .now, by: 1)) { t in
                                Text(CloudText.spend(m, since: store.cloud.machinesRead, now: t.date))
                                    .font(Theme.Font.footnote.font.monospacedDigit()).foregroundStyle(Theme.secondary)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, 12)
                .rowFrame()
            }
            if m?.host == "cloud", m?.phase == "awake", m?.state != "starting" {
                controls
            } else if m?.host == "cloud", m?.phase == "paused", m?.pausedFor != "no_credit" {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Cloud machine paused").font(Theme.Font.headline)
                    Text("Billing is paused. Send a message to wake it.").font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(Theme.Space.m)
            } else if boat {
                Text("It pauses when idle, and wakes when you send.")
                    .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(Theme.Space.m)
            }
        }
        .padding(.horizontal, Theme.Space.l)
        .padding(.top, 11)
        }
        .background(Theme.card)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(38)
        .presentationBackground(Theme.card)
        .alert("Stop and pause now?", isPresented: $confirm) {
            Button("Keep working", role: .cancel) {}
            Button("Stop and pause now", role: .destructive) { act("stop") }
        } message: {
            Text("This interrupts the current reply. Your conversation and files on the machine are kept.")
        }
    }

    private var controls: some View {
        let phase = store.cloud.pauses[key.server]
        let busy = store.items[key]?.busy == true || store.cloud.replies[key]?.phase == .dispatching
        return VStack(alignment: .leading, spacing: 6) {
            if phase == "pausing" {
                ProgressView("Pausing…").frame(minHeight: 44)
            } else if phase == "scheduled" {
                Button("Cancel scheduled pause") { act("cancel") }.frame(minHeight: 44)
            } else {
                if failed || phase == "failed" {
                    Text("Couldn’t pause the Cloud machine.").foregroundStyle(Theme.destructive)
                }
                Button {
                    act(phase == "failed" ? "retry" : busy ? "after_reply" : "now")
                } label: {
                    Label(phase == "failed" ? "Retry pause" : busy ? "Pause after this reply" : "Pause now",
                          systemImage: busy ? "clock" : "pause.fill")
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .foregroundStyle(Theme.onPrimary)
                        .background(Theme.primary, in: RoundedRectangle(cornerRadius: Theme.Radius.tile))
                }
                .buttonStyle(.plain)
                if busy && phase != "failed" {
                    Text("Finish this reply, then pause before starting another turn.")
                        .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                    Button(role: .destructive) { confirm = true } label: {
                        Label("Stop and pause now", systemImage: "stop.fill").frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    }
                    .tint(Theme.destructive)
                }
            }
            Text("Machines are billed only while awake. They pause after 10 idle minutes.")
                .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
        }
        .disabled(changing)
        .padding(.top, Theme.Space.m)
    }

    private func act(_ action: String) {
        changing = true
        failed = false
        Task {
            defer { changing = false }
            do { try await store.pauseCloudTask(key, action: action) }
            catch {
                failed = true
                AccessibilityNotification.Announcement("Couldn’t pause the Cloud machine.").post()
            }
            if action == "after_reply" || action == "now" || action == "stop" { if !failed { dismiss() } }
        }
    }

    private func dot(_ m: CloudMachine?) -> Color {
        if m?.unreachable != nil, m?.phase != "deleted" { return Theme.destructive }
        return switch m?.phase {
        case "awake": Theme.add
        case "deleted": Theme.destructive
        case "paused" where m?.pausedFor == "no_credit": Theme.accent
        default: Theme.dim
        }
    }
}

/// A saved task's deletion date, yellow, or a deleted one's line, grey, above where the composer was.
struct CloudNotice: View {
    let line: String
    let deleted: Bool

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.circle.fill")
                .font(.system(size: 17))
                .foregroundStyle(deleted ? Theme.tertiary : Theme.accent)
            Text(line).font(Theme.Font.subhead).foregroundStyle(Theme.text)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 12)
        .padding(.horizontal, 14)
        .background(deleted ? Theme.card : Theme.accent.opacity(0.16), in: .rect(cornerRadius: Theme.Radius.tile, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}
