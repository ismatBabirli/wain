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
    var inclusiveSizeBytes: Int?
    var sizeUnavailable: Bool?
    var identityToken: String?
    var tool: String?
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
        inclusiveSizeBytes = try? c.decodeIfPresent(Int.self, forKey: .inclusiveSizeBytes)
        sizeUnavailable = try? c.decodeIfPresent(Bool.self, forKey: .sizeUnavailable)
        identityToken = try? c.decodeIfPresent(String.self, forKey: .identityToken)
        tool = try? c.decodeIfPresent(String.self, forKey: .tool)
        lastUsed = try? c.decodeIfPresent(String.self, forKey: .lastUsed)
        removable = (try? c.decodeIfPresent(Bool.self, forKey: .removable)) ?? false
        expired = (try? c.decodeIfPresent(Bool.self, forKey: .expired)) ?? false
        reason = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? ""
    }

    enum CodingKeys: String, CodingKey { case id, kind, project, name, path, sizeBytes, inclusiveSizeBytes, sizeUnavailable, identityToken, tool, lastUsed, removable, expired, reason }
}

/// A scan of one machine.
struct CleanupPreview: Decodable {
    var machine = ""
    var scannedAt = ""
    var generation: String?
    var note: String?
    var settings = CleanupSettings()
    var items: [CleanupItem] = []
    var reclaimableBytes = 0
    var totalBytes = 0

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        machine = (try? c.decodeIfPresent(String.self, forKey: .machine)) ?? ""
        scannedAt = (try? c.decodeIfPresent(String.self, forKey: .scannedAt)) ?? ""
        generation = try? c.decodeIfPresent(String.self, forKey: .generation)
        note = try? c.decodeIfPresent(String.self, forKey: .note)
        settings = (try? c.decodeIfPresent(CleanupSettings.self, forKey: .settings)) ?? CleanupSettings()
        items = (try? c.decodeIfPresent([CleanupItem].self, forKey: .items)) ?? []
        reclaimableBytes = (try? c.decodeIfPresent(Int.self, forKey: .reclaimableBytes)) ?? 0
        totalBytes = (try? c.decodeIfPresent(Int.self, forKey: .totalBytes)) ?? 0
    }

    enum CodingKeys: String, CodingKey { case machine, scannedAt, generation, note, settings, items, reclaimableBytes, totalBytes }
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

private struct CleanupScanStatus: Decodable {
    var settings: CleanupSettings
    var scanning: Bool
    var reviewAvailable: Bool?
    var error: String?
    var preview: CleanupPreview?
}

private enum CleanupFilter: String, CaseIterable {
    case all = "All", worktrees = "Worktrees", caches = "Build caches"

    func includes(_ item: CleanupItem) -> Bool {
        self == .all || item.kind == (self == .worktrees ? "worktree" : "buildCache")
    }

    var emptyTitle: String {
        switch self {
        case .all: "Nothing to clean up"
        case .worktrees: "No worktrees found"
        case .caches: "No build caches found"
        }
    }
}

private struct CleanupReview {
    let machine: String
    let generation: String
    let filter: CleanupFilter
    let items: [CleanupItem]
    let rows: [CleanupItem]
    let bytes: Int
}

/// Storage keeps the picker on the selected host while it reconnects.
struct StorageSettings: View {
    @Environment(Store.self) private var store
    @State private var picked: UUID?
    @State private var scans: [UUID: CleanupScanStatus] = [:]

    private var machines: [Server] { store.live }
    private var server: UUID? {
        machines.first(where: { $0.id == picked })?.id ?? machines.first?.id
    }

    var body: some View {
        Group {
            if let server {
                StorageMachine(server: server, machines: machines, picked: $picked, scans: $scans)
                    .id(server)
            } else {
                ContentUnavailableView("No machines connected", systemImage: "externaldrive")
            }
        }
        .navigationTitle("Storage")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct StorageMachine: View {
    @Environment(Store.self) private var store
    @Environment(\.dynamicTypeSize) private var textSize
    @AccessibilityFocusState private var reviewFocused: Bool
    let server: UUID
    let machines: [Server]
    @Binding var picked: UUID?
    @Binding var scans: [UUID: CleanupScanStatus]
    @State private var filter = CleanupFilter.all
    @State private var selected = Set<String>()
    @State private var report: CleanupReport?
    @State private var error: String?
    @State private var days: String?
    @State private var review: CleanupReview?
    @State private var working = false
    @State private var legacy = false
    @State private var request = 0
    @State private var refreshRequested = false

    private var connected: Bool { store.serverState[server] == .connected }
    private var status: CleanupScanStatus? { scans[server] }
    private var settings: CleanupSettings? { status?.settings }
    private var preview: CleanupPreview? { status?.preview }
    private var machine: String { store.name(of: server) }
    private var selectedItems: [CleanupItem] { preview?.items.filter { $0.selectable && selected.contains($0.id) } ?? [] }
    private var hidden: Int { selectedItems.filter { !filter.includes($0) }.count }
    private var canReview: Bool {
        connected && !working && status?.reviewAvailable == true && preview?.generation?.isEmpty == false
    }
    private var scanning: Bool { connected && (status?.scanning ?? true) }
    private var scanTitle: String {
        if let preview { return "Last scan · \(scanTime(preview.scannedAt))" }
        if !connected { return "Disconnected" }
        return status?.error == nil ? "First scan in progress" : "Couldn’t scan this machine"
    }
    private var scanDetail: String? {
        if !connected { return preview == nil ? nil : "Disconnected. Showing the last completed results." }
        if let failure = status?.error { return preview == nil ? failure : "Couldn’t refresh. Showing the last completed results." }
        if scanning {
            return preview == nil ? "Results will appear here when the scan finishes." : "Refreshing… Showing the last completed results."
        }
        return preview.map { "About \(storageBytes($0.reclaimableBytes)) reclaimable" }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.s) {
                machinePicker
                statusCard
                if let error { Text(error).foregroundStyle(Theme.destructive).font(.footnote) }
                if textSize.isAccessibilitySize {
                    DisclosureGroup("Cleanup policy") { policy }.padding(Theme.Space.m).background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.md))
                } else {
                    policy
                }
                if let preview {
                    cleanup(preview)
                } else {
                    RowGroup {
                        VStack(spacing: 6) {
                            Image(systemName: "externaldrive").accessibilityHidden(true)
                            Text("No scan results yet").font(.headline)
                            if scanning { Text("Wain is reading storage on \(machine).").font(.footnote) }
                        }
                        .foregroundStyle(Theme.secondary)
                        .frame(maxWidth: .infinity).padding(Theme.Space.l)
                    }
                }
                if let report { lastReport(report) }
            }
            .padding(.horizontal, Theme.Space.m)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let preview { footer(preview) }
        }
        .accessibilityHidden(review != nil)
        .background(Theme.page)
        .overlay {
            if let review { confirmation(review) }
        }
        .task(id: ScanRequest(connected: connected, number: request)) {
            guard connected else {
                legacy = false
                review = nil
                return
            }
            let start = refreshRequested
            refreshRequested = false
            if start { legacy = false }
            await read(start: start)
        }
        .onChange(of: scanDetail) { _, detail in
            if let detail { AccessibilityNotification.Announcement(detail).post() }
        }
    }

    private struct ScanRequest: Equatable { let connected: Bool; let number: Int }

    private var machinePicker: some View {
        RowGroup {
            Menu {
                Picker("Machine", selection: Binding(get: { server }, set: { picked = $0 })) {
                    ForEach(machines) { Text($0.name).tag($0.id) }
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "desktopcomputer").accessibilityHidden(true)
                    ViewThatFits(in: .horizontal) {
                        HStack { Text(machine).font(.body.weight(.semibold)); Spacer(minLength: 8); connectionLabel }
                        VStack(alignment: .leading) { Text(machine).font(.body.weight(.semibold)); connectionLabel }
                    }
                    Image(systemName: "chevron.down").font(.footnote).accessibilityHidden(true)
                }
                .foregroundStyle(Theme.text)
                .padding(.horizontal, Theme.Space.m).frame(minHeight: 44)
            }
            .accessibilityLabel("Machine, \(machine), \(connected ? "Connected" : "Disconnected")")
        }
    }

    private var connectionLabel: some View {
        Label(connected ? "Connected" : "Disconnected", systemImage: "circle.fill")
            .font(.footnote).foregroundStyle(connected ? Theme.add : Theme.secondary)
    }

    private var statusCard: some View {
        RowGroup {
            HStack(alignment: .center, spacing: 8) {
                if scanning {
                    ProgressView().controlSize(.small).accessibilityHidden(true)
                } else {
                    Image(systemName: "clock").foregroundStyle(Theme.secondary).accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text(scanTitle).font(.subheadline.weight(.semibold))
                    if let detail = scanDetail {
                        Text(detail).font(.footnote).foregroundStyle(status?.error == nil ? Theme.secondary : Theme.destructive)
                    }
                }
                .accessibilityElement(children: .combine)
                .frame(maxWidth: .infinity, alignment: .leading)
                if connected && !scanning {
                    Button(status?.error == nil ? "Refresh" : "Retry") { reload(start: true) }
                        .font(.subheadline.weight(.semibold)).frame(minHeight: 44)
                }
            }
            .padding(.horizontal, Theme.Space.m).padding(.vertical, Theme.Space.s)
        }
    }

    private var policy: some View {
        RowGroup {
            Toggle(isOn: Binding(get: { settings?.auto ?? false }, set: { on in
                guard let settings else { return }
                save(auto: on, retention: settings.retentionDays)
            })) {
                VStack(alignment: .leading) {
                    Text("Automatic cleanup").font(.body)
                    Text("Removes eligible unused Wain worktrees.").font(.footnote).foregroundStyle(Theme.secondary)
                }
            }
            .toggleStyle(.switch)
            .padding(.horizontal, Theme.Space.m).padding(.vertical, Theme.Space.s).frame(minHeight: 44)
            RowDivider()
            ViewThatFits(in: .horizontal) {
                HStack { retentionLabel; Spacer(minLength: 8); retentionEntry }.fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading) { retentionLabel; retentionEntry }
            }
            .padding(.horizontal, Theme.Space.m).frame(maxWidth: .infinity, alignment: .leading)
        }
        .disabled(!connected || settings == nil || working)
    }

    private var retentionLabel: some View {
        VStack(alignment: .leading) {
            Text("Keep for").font(.body)
            Text("Days since last use").font(.footnote).foregroundStyle(Theme.secondary)
        }
    }

    private var retentionEntry: some View {
        HStack(spacing: 8) {
            TextField("30", text: Binding(get: { days ?? String(settings?.retentionDays ?? 30) }, set: { days = $0 }))
                .accessibilityLabel("Keep for, days")
                .keyboardType(.numberPad).multilineTextAlignment(.trailing).frame(minWidth: 44, minHeight: 44)
                .fixedSize(horizontal: true, vertical: false)
            Text("days").font(.footnote).foregroundStyle(Theme.secondary)
            Button("Save") {
                guard let settings, let days, let value = Int(days), value > 0, value <= Int(UInt32.max) else {
                    days = nil
                    return
                }
                save(auto: settings.auto, retention: value)
            }
            .frame(minWidth: 44, minHeight: 44)
            .disabled(days == nil || days == settings.map { String($0.retentionDays) })
        }
    }

    private func cleanup(_ preview: CleanupPreview) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            Text("Cleanup preview").font(.headline).accessibilityAddTraits(.isHeader)
            VStack(spacing: 4) {
                if textSize.isAccessibilitySize {
                    HStack(spacing: 4) { filterButton(.all); filterButton(.worktrees) }
                    filterButton(.caches)
                } else {
                    HStack(spacing: 4) { ForEach(CleanupFilter.allCases, id: \.self) { filterButton($0) } }
                }
            }
            .padding(4).background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.md))
            if filter == .caches {
                Text("Build caches are files that tools recreate. Removing them can slow the next build.")
                    .font(.footnote).foregroundStyle(Theme.secondary)
            }

            let rows = preview.items.filter { filter.includes($0) }
            if rows.isEmpty {
                RowGroup {
                    VStack(spacing: 6) {
                        Text(filter.emptyTitle).font(.headline)
                        if filter != .all {
                            Text("Other items may appear under All.").font(.footnote).foregroundStyle(Theme.secondary)
                            Button("Show all") { filter = .all }.frame(minHeight: 44)
                        }
                    }
                    .frame(maxWidth: .infinity).padding(Theme.Space.m)
                }
            } else {
                LazyVStack(spacing: 0) {
                    ForEach(rows) { item in
                        if item.id != rows.first?.id { RowDivider() }
                        row(item, in: preview.items)
                    }
                }
                .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.md))
            }
        }
    }

    private func filterButton(_ choice: CleanupFilter) -> some View {
        Button { filter = choice } label: {
            Text(choice.rawValue)
                .font(.subheadline.weight(choice == filter ? .semibold : .regular))
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(choice == filter ? Theme.selected : .clear, in: .rect(cornerRadius: Theme.Radius.sm))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(choice == filter ? .isSelected : [])
    }

    @ViewBuilder private func row(_ item: CleanupItem, in items: [CleanupItem]) -> some View {
        let checked = selected.contains(item.id)
        let content = HStack(alignment: .top, spacing: 8) {
            Image(systemName: item.selectable ? checked ? "checkmark.square.fill" : "square" : "lock")
                .foregroundStyle(item.selectable ? Theme.text : Theme.accent).accessibilityHidden(true)
            itemDetail(item, items: items, subtitle: item.reason, exact: false)
        }
        .padding(.horizontal, Theme.Space.m).padding(.vertical, Theme.Space.s)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
        if item.selectable && connected && !working {
            Button {
                Haptic.select()
                if checked { selected.remove(item.id) } else { selected.insert(item.id) }
            } label: { content }
            .buttonStyle(.plain)
            .accessibilityAddTraits(checked ? .isSelected : [])
        } else {
            content.accessibilityElement(children: .combine)
        }
    }

    private func itemDetail(_ item: CleanupItem, items: [CleanupItem], subtitle: String, exact: Bool) -> some View {
        let bytes = item.sizeUnavailable == true ? "Size unavailable" : "Est. \(storageBytes(storageEstimate([item], all: items)))"
        let ambiguous = exact && items.contains { $0.id != item.id && $0.title == item.title && $0.detail == item.detail }
        return VStack(alignment: .leading, spacing: 3) {
            if textSize.isAccessibilitySize {
                Text(item.title).font(.body.weight(.semibold))
            } else {
                HStack(alignment: .top) {
                    Text(item.title).font(.body.weight(.semibold))
                    Spacer(minLength: 8)
                    Text(bytes).font(.footnote).foregroundStyle(Theme.secondary)
                }
            }
            Text(item.detail).font(.footnote).foregroundStyle(Theme.secondary)
            Text(subtitle).font(.footnote).foregroundStyle(exact ? Theme.secondary : item.selectable ? Theme.add : Theme.accent)
            if ambiguous { Text(item.path).font(.footnote).foregroundStyle(Theme.secondary) }
            if textSize.isAccessibilitySize { Text(bytes).font(.footnote).foregroundStyle(Theme.secondary) }
        }
    }

    private func footer(_ preview: CleanupPreview) -> some View {
        let items = selectedItems
        let bytes = storageEstimate(items, all: preview.items)
        return ViewThatFits(in: .horizontal) {
            HStack { selectionScope(bytes); Spacer(minLength: 12); reviewButton(items, bytes: bytes) }
                .fixedSize(horizontal: true, vertical: false)
            VStack(alignment: .leading, spacing: 6) {
                selectionScope(bytes)
                reviewButton(items, bytes: bytes, wide: true)
            }
        }
        .padding(.horizontal, Theme.Space.m).padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.raised)
    }

    private func selectionScope(_ bytes: Int) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text("\(selectedItems.count) selected" + (hidden == 0 ? "" : " · \(hidden) hidden")).font(.subheadline.weight(.semibold))
            Text(machine + (selected.isEmpty ? "" : " · About \(storageBytes(bytes))")).font(.footnote).foregroundStyle(Theme.secondary)
            if legacy {
                Text("Update Wain on this machine to review cleanup.").font(.footnote).foregroundStyle(Theme.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func reviewButton(_ items: [CleanupItem], bytes: Int, wide: Bool = false) -> some View {
        Button {
            guard let preview, let generation = preview.generation, canReview else { return }
            review = CleanupReview(machine: machine, generation: generation, filter: filter,
                                   items: items, rows: preview.items, bytes: bytes)
        } label: {
            Text("Review cleanup")
                .font(.subheadline.weight(.semibold))
                .frame(maxWidth: wide ? .infinity : nil, minHeight: 44).padding(.horizontal, 8)
                .foregroundStyle(Theme.onPrimary)
                .background(Theme.primary, in: .rect(cornerRadius: Theme.Radius.md))
        }
        .buttonStyle(.plain)
        .disabled(items.isEmpty || !canReview)
        .opacity(items.isEmpty || !canReview ? 0.4 : 1)
    }

    private func confirmation(_ target: CleanupReview) -> some View {
        ZStack {
            Color.black.opacity(0.48).ignoresSafeArea().onTapGesture { review = nil }.accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 10) {
                Text("Remove \(storageItemCount(target.items.count))?")
                    .font(.headline).accessibilityAddTraits(.isHeader).accessibilityFocused($reviewFocused)
                Text("\(target.machine) · About \(storageBytes(target.bytes))").font(.subheadline).foregroundStyle(Theme.secondary)
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(target.items.filter { !$0.covered(by: target.items) }) { item in
                            itemDetail(item, items: target.rows, subtitle: visibility(item, target.filter), exact: true)
                            ForEach(target.items.filter { $0.covered(by: [item]) }) { cache in
                                itemDetail(cache, items: target.rows, subtitle: "Included with worktree · \(visibility(cache, target.filter))", exact: true)
                                    .padding(.leading, 12)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading).padding(10)
                }
                .defaultScrollAnchor(.top)
                .frame(maxHeight: textSize.isAccessibilitySize ? 310 : 220)
                .background(Theme.card, in: .rect(cornerRadius: Theme.Radius.sm))
                Text("This can’t be undone. Items that fail a final safety check are kept.")
                    .font(.footnote).foregroundStyle(Theme.secondary)
                ViewThatFits(in: .horizontal) {
                    HStack { Spacer(minLength: 0); cancelButton(); removeButton(target) }
                    VStack { removeButton(target, wide: true); cancelButton(wide: true) }
                }
            }
            .padding(16).background(Theme.menu, in: .rect(cornerRadius: Theme.Radius.lg))
            .padding(16)
            .accessibilityAction(.escape) { review = nil }
            .task { reviewFocused = true }
        }
    }

    private func cancelButton(wide: Bool = false) -> some View {
        Button { review = nil } label: {
            Text("Cancel").frame(maxWidth: wide ? .infinity : nil, minHeight: 44).padding(.horizontal, 8)
                .foregroundStyle(Theme.text).background(Theme.tile, in: .rect(cornerRadius: Theme.Radius.md))
        }
        .buttonStyle(.plain)
    }

    private func removeButton(_ target: CleanupReview, wide: Bool = false) -> some View {
        Button(role: .destructive) { clean(target) } label: {
            Text("Remove \(storageItemCount(target.items.count))")
                .frame(maxWidth: wide ? .infinity : nil, minHeight: 44).padding(.horizontal, 8)
                .foregroundStyle(.white).background(Theme.unread, in: .rect(cornerRadius: Theme.Radius.md))
        }
        .buttonStyle(.plain)
        .disabled(!canReview)
    }

    private func lastReport(_ report: CleanupReport) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            GroupLabel("Last cleanup · \(storageBytes(report.freedBytes)) freed")
            RowGroup {
                ForEach(report.removed) { row in
                    SettingsRow("Removed \(row.name)", value: row.sizeBytes > 0 ? storageBytes(row.sizeBytes) : nil)
                }
                ForEach(report.skipped) { row in SettingsRow("Kept \(row.name)", value: row.reason) }
            }
        }
    }

    private func reload(start: Bool) {
        refreshRequested = start
        request += 1
    }

    private func apply(_ next: CleanupScanStatus) {
        let previous = scans[server]
        if let preview = next.preview, preview.scannedAt != previous?.preview?.scannedAt {
            let before = Dictionary(previous?.preview?.items.map { ($0.id, $0.identityToken) } ?? [], uniquingKeysWith: { first, _ in first })
            let eligible = Set(preview.items.filter { $0.selectable && before[$0.id] == .some($0.identityToken) }.map(\.id))
            let count = selected.count
            selected.formIntersection(eligible)
            if selected.count < count { AccessibilityNotification.Announcement("\(selected.count) selected").post() }
        }
        if next.preview?.generation != previous?.preview?.generation || next.preview == nil { review = nil }
        scans[server] = next
    }

    private func read(start: Bool) async {
        var refresh = start
        while !Task.isCancelled {
            do {
                if !legacy {
                    do {
                        let next = try await store.call(server, "cleanup_scan_status", ["refresh": .bool(refresh)], as: CleanupScanStatus.self, timeout: .seconds(15))
                        try Task.checkCancellation()
                        apply(next)
                        refresh = false
                        try await Task.sleep(for: .milliseconds(next.scanning ? 1500 : 8000))
                        continue
                    } catch where error.localizedDescription.contains("unknown command cleanup_scan_status") {
                        legacy = true
                    }
                }
                let previous = scans[server]
                let policy = (try? await store.call(server, "cleanup_settings", as: CleanupSettings.self, timeout: .seconds(15))) ?? previous?.settings ?? CleanupSettings()
                try Task.checkCancellation()
                apply(CleanupScanStatus(settings: policy, scanning: true, preview: previous?.preview))
                let result = try await store.call(server, "scan_cleanup", as: CleanupPreview.self, timeout: .seconds(120))
                try Task.checkCancellation()
                apply(CleanupScanStatus(settings: result.settings, scanning: false, error: result.note,
                                        preview: result.note == nil ? result : previous?.preview))
                return
            } catch let failure {
                guard !Task.isCancelled else { return }
                apply(CleanupScanStatus(settings: settings ?? CleanupSettings(), scanning: false,
                                        error: failure.localizedDescription, preview: preview))
                if legacy { return }
                refresh = false
                try? await Task.sleep(for: .seconds(8))
            }
        }
    }

    private func save(auto: Bool, retention: Int) {
        working = true
        error = nil
        Task {
            defer { working = false }
            do {
                let saved = try await store.call(server, "set_cleanup_settings",
                    ["auto": .bool(auto), "retentionDays": .number(Double(retention))], as: CleanupSettings.self)
                if var current = scans[server] {
                    current.settings = saved
                    scans[server] = current
                }
                days = nil
                reload(start: false)
            } catch let failure { error = sentence(failure.localizedDescription) }
        }
    }

    private func clean(_ target: CleanupReview) {
        guard canReview else { return }
        review = nil
        working = true
        error = nil
        let args: [String: JSON] = [
            "ids": .array(target.items.map { .string($0.id) }),
            "generation": .string(target.generation),
        ]
        Task {
            defer { working = false; reload(start: false) }
            do {
                report = try await store.call(server, "confirm_cleanup", args, as: CleanupReport.self)
                selected.removeAll()
            } catch let failure { error = sentence(failure.localizedDescription) }
        }
    }

    private func visibility(_ item: CleanupItem, _ filter: CleanupFilter) -> String {
        "\(filter.includes(item) ? "Shown in" : "Hidden by") \(filter.rawValue)"
    }
}

private extension CleanupItem {
    var selectable: Bool { kind == "worktree" ? expired : kind == "buildCache" && removable }
    var title: String { kind == "buildCache" ? name + "/" : name }
    var parent: String { path.replacingOccurrences(of: "\\", with: "/").split(separator: "/").dropLast().joined(separator: "/") }
    var detail: String {
        let projectName = project.replacingOccurrences(of: "\\", with: "/").split(separator: "/").last.map(String.init) ?? project
        if kind == "worktree" { return "Worktree · \(projectName)" }
        return [tool, projectName, parent.split(separator: "/").last.map(String.init)].compactMap { $0 }.joined(separator: " · ")
    }
    func covered(by items: [CleanupItem]) -> Bool {
        kind == "buildCache" && items.contains {
            $0.kind == "worktree" && $0.path.replacingOccurrences(of: "\\", with: "/").split(separator: "/").joined(separator: "/") == parent
        }
    }
}

private func storageEstimate(_ items: [CleanupItem], all: [CleanupItem]) -> Int {
    items.filter { !$0.covered(by: items) }.reduce(0) { sum, item in
        sum + (item.inclusiveSizeBytes ?? item.sizeBytes + all.filter { $0.covered(by: [item]) }.reduce(0) { $0 + $1.sizeBytes })
    }
}

private func storageBytes(_ n: Int) -> String {
    ByteCountFormatter.string(fromByteCount: Int64(n), countStyle: .file)
}

private func storageItemCount(_ n: Int) -> String { "\(n) \(n == 1 ? "item" : "items")" }

private func scanTime(_ timestamp: String) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions.insert(.withFractionalSeconds)
    guard let date = formatter.date(from: timestamp) ?? ISO8601DateFormatter().date(from: timestamp) else { return "Time unavailable" }
    return date.formatted(date: Calendar.current.isDateInToday(date) ? .omitted : .abbreviated, time: .shortened)
}
