import SwiftUI
import ThinkingOrbs
import UIKit

/// The foot of a session: the composer, and under it the session's model and
/// stance, both opening This task. While a turn runs Stop sits beside the field
/// and a send queues.
struct ReplyDock: View {
    @Environment(Store.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.openSession) private var openSession
    let key: SessionKey
    @State private var models: [Model] = []
    /// The machine's agents, read when This task opens.
    @State private var agents: [AgentAvailability] = []
    /// Picks for the next reply; nil is the session's own.
    @State private var model: String?
    @State private var effort: String?
    @State private var stance: String?
    @State private var codexOptions: CodexApprovalOptions?
    @State private var fast: Bool?
    @State private var picking = false
    @State private var sending = false
    /// Why the last send failed; the words stay to send again.
    @State private var failed: String?

    private var item: SessionItem? { store.items[key] }
    private var busy: Bool { item?.busy ?? false }
    private var dispatching: Bool { store.cloud.replies[key]?.phase == .dispatching }
    private var sendingReply: Bool {
        let phase = store.cloud.replies[key]?.phase
        return sending || phase == .sending || phase == .waking || phase == .dispatching
    }
    private var dictation: Dictation { Dictations.shared.state(key) }
    private var text: String { (store.drafts[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
    private var connected: Bool { store.serverState[key.server] == .connected }
    /// Down long enough that its session says so; a quick reconnect dims nothing.
    private var away: Bool { store.offline(key.server) }
    /// A Cloud task's machine: a send wakes it, so its being down never holds the send.
    private var cloud: String? { store.cloudMachine(of: key.server) }
    private var notice: (line: String, deleted: Bool)? { cloud.flatMap { CloudText.notice(store.cloud.machines[$0]) } }
    /// A Cloud machine that isn't awake: a send wakes it, and the message waits for it.
    private var asleep: Bool { cloud.flatMap { store.cloud.machines[$0] }.map { $0.phase != "awake" } ?? false }
    private var cloudMachine: CloudMachine? { cloud.flatMap { store.cloud.machines[$0] }.flatMap { $0.host == "cloud" ? $0 : nil } }
    private var recovery: CloudReply? { store.cloud.recoveryReply(key) }
    private var savedReplies: [CloudReply] { store.cloud.recoveryReplies(key) }
    private var cloudReply: CloudReply? {
        let active = store.cloud.replies[key]
        return active?.phase == .waking ? active : recovery ?? active
    }
    /// An agent and model picked here or in the bot sheet, waiting for this reply.
    private var pick: AgentPick? { store.unsent[key] }
    /// The reply moves the session to another agent (#1414).
    private var moving: Bool { pick.map { $0.harness != item?.harness } ?? false }
    private var harness: String { pick?.harness ?? item?.harness ?? "" }
    private var modelId: String { model ?? pick?.model ?? item?.model ?? "" }
    private var current: Model? { models.first { $0.id == modelId } }
    private var effortNow: String? { effort ?? (moving ? nil : item?.effort) }
    private var stanceNow: String { stance ?? item?.permissionMode ?? "" }
    private var permissionLabel: String {
        if harness == "codex", stance == nil, let approval = item?.codexApproval {
            if approval.reviewing { return "Approve for me" }
            return Picks.stanceLabel(approval.effective ?? stanceNow)
        }
        return Picks.stanceLabel(stanceNow)
    }

    private var permissionSelection: String {
        if harness == "codex", stance == nil, let approval = item?.codexApproval {
            return approval.reviewing ? "approveForMe" : approval.effective ?? stanceNow
        }
        return stanceNow
    }

    private func chooseCodexPermission(_ mode: String) {
        guard !moving, mode == "auto" || mode == "approveForMe" else {
            stance = mode
            return
        }
        updateCodexApproval(mode == "approveForMe")
    }

    private func updateCodexApproval(_ choice: Bool?) {
        Task {
            do {
                try await store.setCodexApproval(key, choice: choice)
                if choice != nil { stance = nil }
            } catch {
                failed = error.localizedDescription
            }
        }
    }

    private var fastNow: Bool { fast ?? item?.fast ?? false }
    /// Where `/` and `@` look: the agent the next reply goes to, in the session's own folder.
    private var assist: AssistScope? {
        item.map { AssistScope(server: key.server, cwd: $0.cwd, harness: harness, files: store.bot(key) == nil) }
    }
    /// This machine's reading for the agent, which the model chip's ring draws.
    private var reading: UsageReading? { store.usage[key.server]?.first { $0.harness == harness } }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if harness == "codex", item?.codexApproval?.notice == true {
                VStack(alignment: .leading, spacing: Theme.Space.xs) {
                    Text("This session switched from Auto to Approve for me.")
                        .font(.footnote)
                        .accessibilityAddTraits(.isHeader)
                    ViewThatFits(in: .horizontal) {
                        HStack { switchToAuto; dismissPermissionNotice }
                        VStack(alignment: .leading) { switchToAuto; dismissPermissionNotice }
                    }
                }
                .padding(Theme.Space.s)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
            }
            if let notice { CloudNotice(line: notice.line, deleted: notice.deleted) }
            // A deleted task's machine is gone with everything on it: nothing left to send to.
            if notice?.deleted != true { dock }
        }
        .padding(.horizontal, Theme.Space.m)
        .padding(.top, Theme.Space.s)
        .padding(.bottom, Theme.Space.s)
        .frame(maxWidth: 760)
        .frame(maxWidth: .infinity)
        // The chat fades out under the composer rather than stopping at a line.
        .background {
            LinearGradient(stops: [.init(color: Theme.page.opacity(0), location: 0), .init(color: Theme.page, location: 0.35)],
                           startPoint: .top, endPoint: .bottom)
                .padding(.top, -24)
                .ignoresSafeArea()
        }
        .animation(Theme.motion, value: connected)
        .animation(Theme.motion, value: failed)
        .animation(Theme.motion, value: item?.continueOff)
        .onChange(of: text) { if !text.isEmpty { failed = nil } }
        // The bot sheet's pick is the newer word on model and effort; the dock's own would override it.
        .onChange(of: pick) {
            model = nil
            effort = nil
        }
        // A switch made elsewhere: the old agent's picks would go to the new one, which may not run them.
        .onChange(of: item?.harness) {
            model = nil
            effort = nil
            stance = nil
            fast = nil
        }
        // Never the old agent's models under the new one's name while its list is read.
        .onChange(of: harness) { models = [] }
        .task(id: key) {
            if let pending = store.cloud.restoreReply(key), store.drafts[key]?.isEmpty != false {
                store.drafts[key] = pending.text
            }
        }
        .onChange(of: recovery?.id) { restoreRecoveryDraft() }
        .onChange(of: sendingReply) { restoreRecoveryDraft() }
        .task(id: connected) {
            guard connected else { return }
            while !Task.isCancelled {
                await store.reconcileCloudReplies(key)
                try? await Task.sleep(for: .seconds(2))
            }
        }
        .task(id: "\(harness)|\(connected)") {
            guard connected, !harness.isEmpty else { return }
            let read: [Model]? = try? await store.call(key.server, "list_models", ["harness": .string(harness)])
            guard let read, !Task.isCancelled else { return }
            models = read
            // An agent picked onto a model its list lacks takes its default, never the old agent's model.
            if let pick, moving {
                let usable = Picks.usableModel(read, pick.model, pick.harness)
                if usable != pick.model { store.unsent[key] = AgentPick(harness: pick.harness, model: usable) }
            }
        }
        .sheet(isPresented: $picking) { thisTask }
        // Leaving mid-recording sends what was said into this session's draft, the desktop's rule.
        .onDisappear {
            if Dictations.shared.state(key) == .recording { Task { await Dictations.shared.stop(store, draft: key) } }
        }
    }

    private var switchToAuto: some View {
        Button("Switch to Auto") { updateCodexApproval(false) }
            .disabled(busy || codexOptions?.allows("auto") == false)
    }

    private var dismissPermissionNotice: some View {
        Button("Close") { updateCodexApproval(nil) }
            .accessibilityLabel("Close permission notice")
    }

    /// The model with its effort, and the stance: each opens This task. The model's chip
    /// carries this machine's five-hour reading for the agent as a ring, once there is one.
    /// The composer and the picks under it, with what the next send will do.
    private var dock: some View {
        VStack(alignment: .leading, spacing: 10) {
            if moving {
                HStack(spacing: 6) {
                    AgentMark(harness: harness).frame(width: 13, height: 13)
                    Text("Your next message goes to \(Picks.agentLabels[harness] ?? harness)")
                        .font(Theme.Font.footnoteMedium).foregroundStyle(Theme.text).lineLimit(1)
                }
                .padding(.leading, Theme.Space.xs)
            } else if let item, let at = item.continueAt {
                AutoContinueNotice(at: at, off: item.continueOff == true, cut: item.cut != nil) { on in
                    Haptic.tap()
                    Task { await store.setAutoContinue(key, on: on) }
                }
            }
            if let failed, cloudMachine == nil {
                Text("Couldn't send. \(sentence(failed))").font(Theme.Font.footnote).foregroundStyle(Theme.destructive)
                    .padding(.leading, Theme.Space.xs)
            }
            if cloudMachine != nil || !savedReplies.isEmpty { cloudNotice }
            if let phase = store.compactPhases[key] {
                HStack(alignment: .center, spacing: Theme.Space.s) {
                    Orb(.working, size: 16)
                    Text(phase.text)
                        .font(Theme.Font.footnote)
                        .foregroundStyle(Theme.secondary)
                        .lineLimit(1)
                }
                .padding(.leading, Theme.Space.xs)
                .accessibilityHidden(true)
            }
            Composer(draft: key, placeholder: busy ? "Queue a message" : asleep ? "Reply…" : store.bot(key).map { "Message \($0.name)" } ?? "Message",
                     busy: busy || dispatching, sending: sendingReply, wakeOnSend: asleep && cloudMachine != nil,
                     canSend: (connected || cloud != nil) && dictation == .idle, send: { send() },
                     stop: { Task { await store.interrupt(key) } }, assist: assist)
            .opacity(away ? 0.6 : 1)
            picks.opacity(away ? 0.4 : 1)
        }
    }

    private var cloudStatus: (title: String, detail: String?, icon: String, action: String?)? {
        switch cloudReply?.phase {
        case .waking:
            return (cloudMachine?.phase == "saved" ? "Restoring Cloud machine…" : "Waking Cloud machine…",
                    "Your message will send when the machine is ready.", "clock", nil)
        case .wakeFailed: return ("Couldn’t wake the Cloud machine", "Your draft is still here.", "exclamationmark.circle", "Retry")
        case .sendFailed: return ("Couldn’t send your message", "Your draft is still here.", "exclamationmark.circle", "Retry")
        default: break
        }
        switch store.cloud.pauses[key.server] {
        case "scheduled": return ("Pause scheduled", "This reply will finish before the machine pauses. Queued messages will wait.", "clock", "Cancel scheduled pause")
        case "pausing": return ("Pausing…", nil, "clock", nil)
        default: break
        }
        if cloudMachine?.phase == "paused", cloudMachine?.pausedFor != "no_credit" {
            return ("Cloud machine paused", "Your conversation and machine are kept. Send a message to wake it.", "pause", nil)
        }
        if cloudReply?.phase == .sent || store.cloud.confirmedReplies[key] != nil { return ("Sent", nil, "checkmark", nil) }
        return nil
    }

    private var cloudNotice: some View {
        Group {
            CloudSavedReplyCard(replies: recovery == nil ? savedReplies : [], confirmation: store.cloud.confirmedReplies[key],
                                sending: sendingReply, sendingId: store.cloud.replies[key]?.id, retry: { send(retry: $0) },
                                check: { try await store.checkCloudReply(key, $0) },
                                focusComposer: { nav.focus = key })
            if (savedReplies.isEmpty || recovery != nil), let status = cloudStatus {
                HStack(alignment: .top, spacing: 10) {
                    if status.title == "Pausing…" || cloudReply?.phase == .waking {
                        ProgressView().controlSize(.small).accessibilityHidden(true)
                    } else {
                        Image(systemName: status.icon).foregroundStyle(Theme.secondary).accessibilityHidden(true)
                    }
                    VStack(alignment: .leading, spacing: 3) {
                        Text(status.title).font(Theme.Font.headline)
                        if let detail = status.detail { Text(detail).font(Theme.Font.body).foregroundStyle(Theme.secondary) }
                        if let action = status.action {
                            Button(action) {
                                if action == "Retry", let recovery { send(retry: recovery) }
                                else {
                                    Task {
                                        do { try await store.pauseCloudTask(key, action: "cancel") }
                                        catch { AccessibilityNotification.Announcement(error.localizedDescription).post() }
                                    }
                                }
                            }
                            .frame(minHeight: 44)
                            .disabled(action == "Retry" && sendingReply)
                            .accessibilityLabel(action == "Retry" ? "Retry sending message" : action)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, 11).padding(.horizontal, 13)
                .background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
            }
        }
        .onChange(of: cloudStatus?.title) { _, title in
            if let title { AccessibilityNotification.Announcement(title).post() }
        }
    }

    private var picks: some View {
        HStack(spacing: Theme.Space.s) {
            PickChipButton(action: { picking = true }) {
                HStack(spacing: 5) {
                    if let reading, reading.headline != nil {
                        UsageRing(percent: reading.atLimit ? 100 : reading.percent, size: 13,
                                  tone: reading.atLimit ? Theme.destructive : Theme.text)
                    } else {
                        AgentMark(harness: harness).frame(width: 13, height: 13)
                    }
                    Text(current?.label ?? item?.model ?? "Model").font(Theme.Font.footnoteStrong).foregroundStyle(Theme.text)
                    if let effortNow, current?.efforts.isEmpty == false {
                        Text(Picks.effortLabels[effortNow] ?? effortNow).foregroundStyle(Theme.tertiary)
                    }
                }
            }
            .accessibilityLabel("Model")
            .accessibilityValue(current?.label ?? item?.model ?? "")
            if Picks.offersStances(harness) {
                PickChipButton(action: { picking = true }) {
                    Text(permissionLabel)
                        .font(Theme.Font.footnoteStrong).foregroundStyle(Theme.text)
                }
                .accessibilityLabel("Permissions")
                .accessibilityValue(permissionLabel)
            }
        }
        .padding(.leading, Theme.Space.xs)
    }

    /// The session's picks for the next reply, each locked mid-turn where the harness can't carry it
    /// onto a queued prompt (`liveControls.ts`).
    private var thisTask: some View {
        let locked = { (control: String) in Picks.lockedMidTurn(harness, control, busy) }
        let efforts = current?.efforts ?? []
        let offersFast = Picks.offersFast(harness, current)
        let offersStance = Picks.offersStances(harness)
        let effortLabel = current.flatMap { Picks.usableEffort($0, effortNow) }.map { Picks.effortLabels[$0] ?? $0 } ?? ""
        let stanceLabel = permissionLabel
        let choices = agentChoices
        return PickSheet(title: "This task") {
            // Another agent takes the session over at the next send, with the conversation.
            if choices.count > 1 {
                PickSection("Agent") {
                    ChipRow(focus: harness) {
                        ForEach(choices, id: \.harness) { a in
                            // Mid-turn the session's own agent stays open, so a pick made before the turn can be undone.
                            let held = locked("agent") && a.harness != item?.harness
                            PickChip(label: a.label, selected: a.harness == harness, harness: a.harness) { pickAgent(a.harness) }
                                .allowsHitTesting(!held)
                                .opacity(held ? 0.35 : 1)
                                .id(a.harness)
                        }
                    }
                }
            }
            PickSection("Model") {
                ModelChips(models: models, harness: harness, selected: modelId) { model = $0; effort = nil }
                    .allowsHitTesting(!locked("model"))
                    .opacity(locked("model") ? 0.35 : 1)
            }
            if !efforts.isEmpty || offersFast || offersStance {
                PickSection(nil, footer: lockNote) {
                    PickCard {
                        if let current, !efforts.isEmpty {
                            if locked("effort") {
                                PickRow("Effort") { MenuValue(effortLabel, locked: true) }
                            } else {
                                PickMenu("Effort", value: effortLabel) {
                                    Picker("Effort", selection: Binding(get: { Picks.usableEffort(current, effortNow) ?? "" }, set: { effort = $0 })) {
                                        ForEach(efforts, id: \.self) { Text(Picks.effortLabels[$0] ?? $0).tag($0) }
                                    }
                                }
                            }
                        }
                        if offersFast {
                            if !efforts.isEmpty { PickDivider() }
                            PickRow("Fast mode") {
                                PickSwitch(label: "Fast mode", isOn: Binding(get: { fastNow }, set: { fast = $0 }))
                                    .disabled(locked("fast"))
                            }
                        }
                        if offersStance {
                            if !efforts.isEmpty || offersFast { PickDivider() }
                            if locked("stance") {
                                PickRow("Permissions") { MenuValue(stanceLabel, locked: true) }
                            } else if harness == "codex" {
                                CodexPermissionRows(mode: permissionSelection, options: codexOptions, select: chooseCodexPermission)
                            } else {
                                PickMenu("Permissions", value: stanceLabel) {
                                    Picker("Permissions", selection: Binding(get: { Picks.stanceFor(harness, stanceNow) }, set: { stance = $0 })) {
                                        ForEach(Picks.stances.filter { Picks.honours(harness, $0.0) }, id: \.0) { Text($0.1).tag($0.0) }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        .task {
            if let read: [AgentAvailability] = try? await store.call(key.server, "agent_availability") { agents = read }
        }
        .task(id: harness) {
            guard harness == "codex", let item else { return }
            let options = await store.codexApprovalOptions(key.server, cwd: item.cwd)
            if !Task.isCancelled { codexOptions = options }
        }
        .presentationDetents([.height(444), .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(38)
        .presentationBackground(Theme.card)
    }

    /// What waits for the turn to end, said once under the card. Picks go out with the next reply,
    /// so "the rest" are the ones that reply carries into the running turn.
    private var lockNote: String? {
        let shown: [(String, String)] = (agentChoices.count > 1 ? [("agent", "agent")] : []) + [("model", "model")]
            + ((current?.efforts.isEmpty ?? true) ? [] : [("effort", "effort")])
            + (Picks.offersFast(harness, current) ? [("fast", "fast mode")] : [])
            + (Picks.offersStances(harness) ? [("stance", "permissions")] : [])
        let held = shown.filter { Picks.lockedMidTurn(harness, $0.0, busy) }.map(\.1)
        guard !held.isEmpty else { return nil }
        if held.count == shown.count { return "These can change once this turn ends." }
        let names = ListFormatter.localizedString(byJoining: held)
        return names.prefix(1).uppercased() + names.dropFirst() + " can change once this turn ends. The rest go with your next message."
    }

    /// The agents up on the machine, and always the session's own, so a pick can be taken back.
    private var agentChoices: [(harness: String, label: String)] {
        var list = agents.filter(\.available).map { (harness: $0.harness, label: $0.label) }
        if let own = item?.harness, !list.contains(where: { $0.harness == own }) {
            list.insert((harness: own, label: Picks.agentLabels[own] ?? own), at: 0)
        }
        return list
    }

    /// Another agent's pick waits for the next send; the session's own takes the pick back.
    /// Its model is the one last started a task on here, until its list says otherwise.
    private func pickAgent(_ agent: String) {
        guard let item, agent != harness else { return }
        store.unsent[key] = agent == item.harness ? nil
            : AgentPick(harness: agent, model: Prefs.map("models")[agent] ?? Picks.defaultModel[agent] ?? "")
    }

    private func restoreRecoveryDraft() {
        if !sendingReply, let recovery, store.drafts[key]?.isEmpty != false { store.drafts[key] = recovery.text }
    }

    private func send(retry: CloudReply? = nil) {
        let original = retry.flatMap { entry in
            savedReplies.first { $0.id == entry.id && $0.phase != .unconfirmed }
        } ?? (retry == nil ? recovery.flatMap { $0.text == text ? $0 : nil } : nil)
        if retry != nil, original == nil { return }
        let keepsComposer = retry != nil && retry?.id != recovery?.id
        let words = original?.text ?? text
        // An edited send supersedes the ordinary failure it no longer matches.
        if retry == nil, original == nil, let recovery {
            if recovery.attempted != true { store.cloud.resolveFailure(key, id: recovery.id) }
            else { var replaced = recovery; replaced.detached = true; store.cloud.recordFailure(key, replaced) }
        }
        // Spoken words still on their way would land after this send, as a reply of their own.
        guard !words.isEmpty, !sendingReply, dictation == .idle else { return }
        sending = true
        failed = nil
        let reply = original ?? ((cloudMachine != nil || !savedReplies.isEmpty)
            ? CloudReply(id: UUID().uuidString.lowercased(), text: words, phase: .sending, createdAt: .now, attempted: false) : nil)
        if var reply {
            reply.phase = .sending
            store.cloud.saveReply(key, reply)
        }
        Haptic.tap()
        // Only what the reader moved; a new model takes an effort it offers.
        let level = model != nil || effort != nil || pick != nil ? current.flatMap { Picks.usableEffort($0, effortNow) } ?? effortNow : nil
        Task {
            let to = await store.send(key, words, attachments: original?.attachments ?? [], harness: pick?.harness, model: model ?? pick?.model,
                                      effort: level, stance: stance, fast: moving ? fastNow && Picks.offersFast(harness, current) : fast,
                                      messageId: reply?.id, needsRetryProof: original?.attempted == true)
            if let to {
                // Only if untouched meanwhile: words added while the send was out were never sent.
                if !keepsComposer, store.drafts[key]?.trimmingCharacters(in: .whitespacesAndNewlines) == words { store.drafts[key] = nil }
                if let reply {
                    let held = store.cloud.queuedReplies(key).first { $0.id == reply.id }
                    if var held, original != nil {
                        held.detached = true
                        store.cloud.updateQueuedReply(key, id: held.id, reply: held)
                    } else if held == nil {
                        store.cloud.confirmFailure(key, id: reply.id)
                    }
                    if var current = store.cloud.replies[key], current.didWake && held == nil {
                        current.phase = .sent
                        store.cloud.saveReply(key, current)
                    } else { store.cloud.saveReply(key, nil) }
                }
                model = nil
                effort = nil
                stance = nil
                fast = nil
                // A switch is a new session: the chat follows it.
                if to != key { openSession?(to) }
            } else {
                if !keepsComposer, let reply,
                   store.cloud.recoveryReplies(key).contains(where: { $0.id == reply.id && $0.phase == .unconfirmed }),
                   store.drafts[key]?.trimmingCharacters(in: .whitespacesAndNewlines) == words {
                    store.drafts[key] = nil
                }
                failed = store.lastError ?? "The server didn't answer."
                store.lastError = nil
                Haptic.error()
            }
            sending = false
        }
    }
}

private struct CloudSavedReplyCard: View {
    let replies: [CloudReply]
    let confirmation: CloudReply?
    let sending: Bool
    let sendingId: String?
    let retry: (CloudReply) -> Void
    let check: (String) async throws -> CloudRecoveryStatus
    let focusComposer: () -> Void
    private enum Control: Hashable { case older, newer, heading, action }
    @FocusState private var keyboardFocus: Control?
    @AccessibilityFocusState private var voiceFocus: Control?
    @State private var selected: String?
    @State private var checking: String?
    @State private var feedback: (id: String, message: String)?

    private var ids: [String] { replies.map(\.id) }

    var body: some View {
        let position = ids.firstIndex(of: selected ?? "") ?? 0
        Group {
            if let reply = replies.first(where: { $0.id == selected }) ?? replies.first {
                VStack(alignment: .leading, spacing: 8) {
                    if let confirmation {
                        Label {
                            Text("\(confirmation.timeLabel) sent.").foregroundStyle(Theme.secondary)
                        } icon: {
                            Image(systemName: "checkmark").foregroundStyle(Theme.add).accessibilityHidden(true)
                        }
                        .font(Theme.Font.footnote)
                    }
                    contents(reply, position)
                }
            }
        }
        .onChange(of: ids, initial: true) { old, new in
            if new.isEmpty {
                if !old.isEmpty, keyboardFocus != nil || voiceFocus != nil { focusComposer() }
                selected = nil
                return
            }
            guard let selected, !new.contains(selected) else {
                if selected == nil { selected = new.first }
                if old.count > 1, new.count == 1 { focusHeading(navigationRemoved: true, selectionRemoved: false) }
                return
            }
            self.selected = new[min(old.firstIndex(of: selected) ?? 0, new.count - 1)]
            focusHeading(navigationRemoved: old.count > 1 && new.count == 1, selectionRemoved: true)
        }
        .onChange(of: confirmation?.id) {
            guard let confirmation, !replies.isEmpty else { return }
            AccessibilityNotification.Announcement("\(confirmation.timeLabel) sent.").post()
        }
    }

    private func contents(_ reply: CloudReply, _ position: Int) -> some View {
        let uncertain = reply.phase == .unconfirmed
        return VStack(alignment: .leading, spacing: 8) {
            if replies.count > 1 {
                ViewThatFits(in: .horizontal) {
                    HStack { count(position); Spacer(minLength: 8); navigation(position) }
                    VStack(alignment: .leading, spacing: 0) { count(position); navigation(position) }
                }
            }
            Label {
                Text(title(reply))
            } icon: {
                Image(systemName: uncertain ? "clock" : "exclamationmark.circle")
                    .foregroundStyle(uncertain ? Theme.accent : Theme.destructive).accessibilityHidden(true)
            }
            .font(Theme.Font.headline).accessibilityAddTraits(.isHeader)
            .focusable().focused($keyboardFocus, equals: .heading).accessibilityFocused($voiceFocus, equals: .heading)
            Text(reply.timeLabel).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
            status(uncertain)
            ViewThatFits(in: .vertical) {
                detail(reply).fixedSize(horizontal: false, vertical: true)
                ScrollView { detail(reply) }.frame(maxHeight: 112)
            }.frame(maxHeight: 112)
            action(reply, uncertain)
            if let feedback, feedback.id == reply.id {
                Text(feedback.message).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
            }
        }
        .padding(11).frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 13))
        .overlay(RoundedRectangle(cornerRadius: 13).strokeBorder(Theme.border))
    }

    private func focusHeading(navigationRemoved: Bool, selectionRemoved: Bool) {
        func needsFocus(_ control: Control?) -> Bool {
            switch control {
            case .older, .newer: return navigationRemoved
            case .action, .heading: return selectionRemoved
            case nil: return false
            }
        }
        if needsFocus(keyboardFocus) { keyboardFocus = .heading }
        if needsFocus(voiceFocus) { voiceFocus = .heading }
    }

    private func title(_ reply: CloudReply) -> String {
        if reply.phase == .unconfirmed { return "Delivery unconfirmed" }
        return reply.phase == .wakeFailed ? "Couldn’t wake the Cloud machine" : "Couldn’t send your message"
    }

    private func count(_ position: Int) -> some View {
        Text("Saved message \(position + 1) of \(replies.count)").font(Theme.Font.footnote).fontWeight(.semibold)
    }

    private func navigation(_ position: Int) -> some View {
        HStack(spacing: 6) {
            direction("Older", "chevron.left", .older, position - 1)
            direction("Newer", "chevron.right", .newer, position + 1)
        }
    }

    private func direction(_ label: String, _ icon: String, _ control: Control, _ next: Int) -> some View {
        let available = replies.indices.contains(next)
        return Button {
            guard available else { return }
            selected = replies[next].id
            let reply = replies[next]
            AccessibilityNotification.Announcement("Saved message \(next + 1) of \(replies.count). \(title(reply)). \(reply.timeLabel)").post()
        } label: {
            controlLabel {
                HStack(spacing: 5) {
                    if control == .older { Image(systemName: icon).accessibilityHidden(true) }
                    Text(label)
                    if control == .newer { Image(systemName: icon).accessibilityHidden(true) }
                }
            }
        }
        .buttonStyle(.plain).opacity(available ? 1 : 0.5)
        .accessibilityLabel("\(label) saved message").accessibilityValue(available ? "" : "Unavailable")
        .focused($keyboardFocus, equals: control).accessibilityFocused($voiceFocus, equals: control)
    }

    private func detail(_ reply: CloudReply) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(reply.text).font(Theme.Font.body)
            ForEach(reply.attachments ?? [], id: \.self) { path in
                Label(URL(fileURLWithPath: path).lastPathComponent, systemImage: "paperclip").font(Theme.Font.footnote)
            }
        }
        .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
        .padding(8).background(Theme.well, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.border))
    }

    private func status(_ uncertain: Bool) -> some View {
        Text(uncertain ? "We couldn’t confirm whether this message was sent." : "Your message is saved.")
            .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
    }

    private func action(_ reply: CloudReply, _ uncertain: Bool) -> some View {
        let label = uncertain ? (checking == reply.id ? "Checking status…" : "Check status") :
            (sending && sendingId == reply.id ? "Retrying…" : "Retry")
        return Button {
            guard checking == nil, uncertain || !sending else { return }
            if !uncertain {
                retry(reply)
                return
            }
            checking = reply.id
            feedback = nil
            Task {
                defer { checking = nil }
                let line: String
                do {
                    let result = try await check(reply.id)
                    guard result == .unconfirmed || result == .queued else { return }
                    line = "Delivery still unconfirmed. Your message is saved."
                } catch {
                    line = "Couldn’t check delivery. Try again."
                }
                feedback = (reply.id, line)
                if selected == reply.id { AccessibilityNotification.Announcement(line).post() }
            }
        } label: {
            controlLabel {
                if uncertain { Text(label) }
                else { Label(label, systemImage: "arrow.clockwise") }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel((uncertain ? "Check delivery status for " : "Retry ") + reply.timeLabel.lowercased())
        .accessibilityValue(checking == reply.id || (sending && sendingId == reply.id) ? label : "")
        .focused($keyboardFocus, equals: .action).accessibilityFocused($voiceFocus, equals: .action)
    }

    private func controlLabel<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content().font(Theme.Font.footnote).fontWeight(.semibold).foregroundStyle(Theme.text)
            .padding(.horizontal, 11).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            .background(Theme.raised, in: RoundedRectangle(cornerRadius: Theme.Radius.sm))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.sm).strokeBorder(Theme.border))
    }
}

/// Where the dock stands for a sleeping session (#396): its history reads as
/// usual, and waking is the one control that changes that.
struct AsleepBar: View {
    @Environment(Store.self) private var store
    let key: SessionKey

    var body: some View {
        HStack(spacing: Theme.Space.s) {
            Image(systemName: "moon.zzz.fill").font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.tertiary)
            Text("This session is asleep. Wake it to send a follow-up.")
                .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
            Spacer()
            Button("Wake session") { Task { await store.wake(key) } }
                .font(Theme.Font.footnoteStrong).foregroundStyle(Theme.accent)
        }
        .padding(.horizontal, Theme.Space.m)
        .padding(.vertical, Theme.Space.s)
        .background(Theme.card)
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.hairline, lineWidth: 1))
        .padding(.horizontal, Theme.Space.m)
        .padding(.vertical, Theme.Space.s)
    }
}

/// The end of a long reply, cut at a word with "…" before it: about three lines of the bubble.
/// Cut here rather than by `truncationMode(.head)`, which a multi-line `Text` ignores.
func spokenTail(_ text: String, limit: Int = 100) -> String {
    guard text.count > limit else { return text }
    let cut = text.suffix(limit)
    let word = cut.firstIndex(where: \.isWhitespace).map { cut.index(after: $0) } ?? cut.startIndex
    return "…" + cut[word...]
}
