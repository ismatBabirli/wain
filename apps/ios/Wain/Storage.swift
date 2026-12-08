import SwiftUI

// MARK: Wire

/// The cleanup policy, `cleanup_settings`' answer. Lenient like every type here:
/// a renamed field reads as its default, never as an error.
struct CleanupSettings: Decodable {
    var auto = false
    var retentionDays = 30

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        auto = (try? c.decodeIfPresent(Bool.self, forKey: .auto)) ?? false
        retentionDays = (try? c.decodeIfPresent(Int.self, forKey: .retentionDays)) ?? 30
    }

    init() {}

    enum CodingKeys: String, CodingKey { case auto, retentionDays }
}

/// One preview row. `kind` is the server's word, kept as a string so a kind
/// this build has never heard of still draws its row.
struct CleanupItem: Decodable, Identifiable {
    var id = ""
    var kind = ""
    var project = ""
    var name = ""
    var path = ""
    var sizeBytes = 0
    var lastUsed: String?
    var removable = false
    var expired = false
    var reason = ""

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? ""
        project = (try? c.decodeIfPresent(String.self, forKey: .project)) ?? ""
        name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        path = (try? c.decodeIfPresent(String.self, forKey: .path)) ?? ""
        sizeBytes = (try? c.decodeIfPresent(Int.self, forKey: .sizeBytes)) ?? 0
        lastUsed = try? c.decodeIfPresent(String.self, forKey: .lastUsed)
        removable = (try? c.decodeIfPresent(Bool.self, forKey: .removable)) ?? false
        expired = (try? c.decodeIfPresent(Bool.self, forKey: .expired)) ?? false
        reason = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? ""
    }

    enum CodingKeys: String, CodingKey { case id, kind, project, name, path, sizeBytes, lastUsed, removable, expired, reason }
}

/// A scan of one machine.
struct CleanupPreview: Decodable {
    var machine = ""
    var scannedAt = ""
    var settings = CleanupSettings()
    var items: [CleanupItem] = []
    var reclaimableBytes = 0
    var totalBytes = 0

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        machine = (try? c.decodeIfPresent(String.self, forKey: .machine)) ?? ""
        scannedAt = (try? c.decodeIfPresent(String.self, forKey: .scannedAt)) ?? ""
        settings = (try? c.decodeIfPresent(CleanupSettings.self, forKey: .settings)) ?? CleanupSettings()
        items = (try? c.decodeIfPresent([CleanupItem].self, forKey: .items)) ?? []
        reclaimableBytes = (try? c.decodeIfPresent(Int.self, forKey: .reclaimableBytes)) ?? 0
        totalBytes = (try? c.decodeIfPresent(Int.self, forKey: .totalBytes)) ?? 0
    }

    enum CodingKeys: String, CodingKey { case machine, scannedAt, settings, items, reclaimableBytes, totalBytes }
}

struct CleanupRemoved: Decodable, Identifiable {
    var id = ""
    var name = ""
    var sizeBytes = 0

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        sizeBytes = (try? c.decodeIfPresent(Int.self, forKey: .sizeBytes)) ?? 0
    }

    enum CodingKeys: String, CodingKey { case id, name, sizeBytes }
}

struct CleanupSkipped: Decodable, Identifiable {
    var id = ""
    var name = ""
    var reason = ""

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        reason = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? ""
    }

    enum CodingKeys: String, CodingKey { case id, name, reason }
}

struct CleanupReport: Decodable {
    var removed: [CleanupRemoved] = []
    var skipped: [CleanupSkipped] = []
    var freedBytes = 0

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        removed = (try? c.decodeIfPresent([CleanupRemoved].self, forKey: .removed)) ?? []
        skipped = (try? c.decodeIfPresent([CleanupSkipped].self, forKey: .skipped)) ?? []
        freedBytes = (try? c.decodeIfPresent(Int.self, forKey: .freedBytes)) ?? 0
    }

    enum CodingKeys: String, CodingKey { case removed, skipped, freedBytes }
}

// MARK: Screen

/// Settings → Storage on the iPhone (#374). The policy and the files live on the
/// machine picked at the top; every command goes there over the serve wire, so
/// this page manages a Mac or a build box the same way the desktop does.
struct StorageSettings: View {
    @Environment(Store.self) private var store
    @State private var picked: UUID?
    @State private var preview: CleanupPreview?
    @State private var settings = CleanupSettings()
    @State private var selected = Set<String>()
    @State private var report: CleanupReport?
    @State private var error: String?
    @State private var days = "30"
    @State private var confirming = false
    /// The server and ids the confirmation was opened for. Remove sends these,
    /// never the picker's current state, which may have moved on.
    @State private var pendingServer: UUID?
    @State private var pendingIds: [String] = []

    private var machines: [Server] { store.live.filter { store.serverState[$0.id] == .connected } }
    /// A machine that went away takes the pick back to the first.
    private var server: UUID? { machines.first { $0.id == picked }?.id ?? machines.first?.id }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                policy
                cleanup
                if let report { lastReport(report) }
                GroupLabel("Cleanup runs on the machine that owns the files. Protected worktrees are always kept.")
                    .padding(.horizontal, Theme.Space.m)
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.top, Theme.Space.m)
            .padding(.bottom, Theme.Space.xl)
        }
        .background(Theme.card.ignoresSafeArea())
        .foregroundStyle(Theme.text)
        .navigationTitle("Storage")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            Button { Task { await scan() } } label: { Image(systemName: "arrow.clockwise") }
                .disabled(server == nil)
                .accessibilityLabel("Rescan")
        }
        .task(id: server) { await read() }
        .confirmationDialog("Clean up \(selected.count) item\(selected.count == 1 ? "" : "s")?",
                            isPresented: $confirming, titleVisibility: .visible) {
            Button("Remove", role: .destructive) { Task { await clean(pendingServer, pendingIds) } }
        } message: {
            Text("This deletes Wain worktrees and rebuildable caches on this machine. Uncommitted or unpushed work is never among them. It cannot be undone.")
        }
    }

    private var policy: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            RowGroup {
                Menu {
                    Picker("Machine", selection: Binding(get: { server }, set: { picked = $0 })) {
                        ForEach(machines) { Text($0.name).tag(Optional($0.id)) }
                    }
                } label: {
                    SettingsRow("Machine", value: server.map { store.name(of: $0) } ?? "None connected",
                                trailing: "chevron.up.chevron.down")
                }
                .disabled(machines.isEmpty)
                RowDivider()
                Toggle(isOn: Binding(get: { settings.auto }, set: { on in
                    Haptic.select()
                    Task { await save(auto: on, days: settings.retentionDays) }
                })) {
                    Text("Automatic cleanup").font(Theme.Font.body)
                }
                .toggleStyle(SwitchStyle())
                .padding(.horizontal, Theme.Space.l)
                .frame(minHeight: 52)
                RowDivider()
                HStack {
                    Text("Keep for").font(Theme.Font.body)
                    Spacer()
                    TextField("30", text: $days)
                        .keyboardType(.numberPad)
                        .multilineTextAlignment(.trailing)
                        .frame(width: 48)
                    Text("days").font(Theme.Font.body).foregroundStyle(Theme.secondary)
                    // The number pad has no Return, so saving needs a control.
                    Button("Save") { commitDays() }
                        .font(Theme.Font.footnote)
                        .disabled(days == String(settings.retentionDays))
                }
                .padding(.horizontal, Theme.Space.l)
                .frame(minHeight: 52)
            }
            GroupLabel("Any whole number of days, 1 or more. Time since last use.").padding(.horizontal, Theme.Space.m)
        }
    }

    @ViewBuilder private var cleanup: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            HStack {
                if let preview {
                    Text("\(preview.machine) · \(bytes(preview.reclaimableBytes)) reclaimable")
                        .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                }
                Spacer()
                if let error { Text(error).font(Theme.Font.footnote).foregroundStyle(Theme.destructive).lineLimit(2) }
            }
            .padding(.horizontal, Theme.Space.m)
            if let preview, preview.items.isEmpty {
                GroupLabel("Nothing left behind on this machine.")
            } else if let preview {
                RowGroup {
                    ForEach(Array(preview.items.enumerated()), id: \.element.id) { i, item in
                        if i > 0 { RowDivider() }
                        row(item)
                    }
                }
                HStack {
                    Text("\(selected.count) selected").font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                    Spacer()
                    Button("Clean up") {
                        pendingServer = server
                        pendingIds = Array(selected)
                        confirming = true
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(selected.isEmpty)
                }
                .padding(.horizontal, Theme.Space.m)
            }
        }
    }

    private func row(_ item: CleanupItem) -> some View {
        // The same rule the server enforces: a worktree needs age and safety,
        // a cache only safety.
        let canPick = item.kind == "worktree" ? item.expired : item.removable
        return Button {
            guard canPick else { return }
            Haptic.select()
            if selected.contains(item.id) { selected.remove(item.id) } else { selected.insert(item.id) }
        } label: {
            HStack(spacing: Theme.Space.m) {
                Image(systemName: selected.contains(item.id) ? "checkmark.square.fill" : "square")
                    .foregroundStyle(canPick ? Theme.text : Theme.tertiary)
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Text("\(item.kind == "worktree" ? "Worktree" : "Cache") · \(item.name)")
                            .font(Theme.Font.body).lineLimit(1)
                        Spacer()
                        Text(bytes(item.sizeBytes)).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                    }
                    Text(item.reason)
                        .font(Theme.Font.footnote)
                        .foregroundStyle(item.removable ? Theme.add : Theme.accent)
                        .lineLimit(2)
                }
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.vertical, Theme.Space.s)
            .opacity(canPick ? 1 : 0.6)
        }
        .buttonStyle(.plain)
        .disabled(!canPick)
    }

    private func lastReport(_ report: CleanupReport) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            GroupLabel("Last cleanup · \(bytes(report.freedBytes)) freed")
            RowGroup {
                ForEach(Array(report.removed.enumerated()), id: \.element.id) { i, r in
                    if i > 0 { RowDivider() }
                    SettingsRow("Removed \(r.name)", value: bytes(r.sizeBytes))
                }
                ForEach(Array(report.skipped.enumerated()), id: \.element.id) { i, s in
                    if i > 0 || !report.removed.isEmpty { RowDivider() }
                    SettingsRow("Kept \(s.name)", value: s.reason)
                }
            }
        }
    }

    private func read() async {
        guard let server else { return }
        // Nothing from the old machine may stay selectable while this one
        // answers: the ids are path-based and two machines can share a path.
        preview = nil
        selected = []
        report = nil
        do {
            let scanned = try await store.call(server, "scan_cleanup", as: CleanupPreview.self)
            guard server == self.server else { return }
            preview = scanned
            settings = scanned.settings
            days = String(scanned.settings.retentionDays)
            error = nil
        } catch let e {
            guard server == self.server else { return }
            error = sentence(e.localizedDescription)
        }
    }

    private func scan() async {
        await read()
    }

    private func save(auto: Bool, days n: Int) async {
        guard let server, n >= 1 else { return }
        do {
            settings = try await store.call(server, "set_cleanup_settings",
                                            ["auto": .bool(auto), "retentionDays": .number(Double(n))],
                                            as: CleanupSettings.self)
            error = nil
        } catch let e {
            error = sentence(e.localizedDescription)
        }
    }

    private func commitDays() {
        guard let n = Int(days), n >= 1 else {
            days = String(settings.retentionDays)
            return
        }
        Task { await save(auto: settings.auto, days: n) }
    }

    /// Removes exactly what the confirmation named, on the machine it named.
    private func clean(_ target: UUID?, _ ids: [String]) async {
        guard let target, !ids.isEmpty else { return }
        do {
            let result = try await store.call(target, "clean_cleanup",
                                             ["ids": .array(ids.map { .string($0) })],
                                             as: CleanupReport.self)
            // A report from a machine no longer shown would read as this one's.
            if target == server { report = result }
            if target == server { await read() }
        } catch let e {
            error = sentence(e.localizedDescription)
        }
    }

    private func bytes(_ n: Int) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(n), countStyle: .file)
    }
}
