import SwiftUI
import ThinkingOrbs

/// Browses one machine's folders for Attach a folder, starting at its user home.
/// The selected machine stays named at every level, and Up is offered only where
/// the server could read the parent back.
///
/// Its attach is `add_project`, the same call the typed path made, so a folder
/// already attached is selected rather than duplicated. Typing a path stays as a
/// fallback for an older server, and for a drive or share the tree cannot reach.
struct FolderPicker: View {
    @Environment(Store.self) private var store
    let server: UUID
    let machine: String
    /// Back to the project list, leaving the draft as it was.
    let back: () -> Void
    /// The server's whole project list, and the exact path that was attached.
    let attached: ([Project], String) -> Void

    @State private var listing: FolderListing?
    /// The path last asked for, kept on screen when it could not be opened.
    @State private var asked: String?
    /// The machine's home, read off the first answer, for the way back from a lost folder.
    @State private var home: String?
    @State private var failure: String?
    /// The target whose attach failed, so Try again sends that path again
    /// rather than whatever folder is on screen now.
    @State private var failedTarget: String?
    /// An attach whose answer was lost with the socket: checked, never assumed,
    /// once the machine is back.
    @State private var pendingAttach: String?
    @State private var loading = false
    @State private var attaching = false
    /// The newest read, so a slow child's answer cannot replace the folder the
    /// reader has since moved to.
    @State private var readId = 0
    @State private var typing = false
    @State private var typed = ""

    private var offline: Bool { store.serverState[server] != .connected }

    private var shownPath: String {
        if failure != nil, let asked { return asked }
        return listing?.path ?? asked ?? "Home"
    }

    /// Where Up goes after a failure: the last folder that read, else the attempted path's parent.
    private var upTarget: String? {
        if let listing, let asked, asked != listing.path { return listing.path }
        guard let asked else { return nil }
        return parent(of: asked)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.xl) {
                location
                if offline, failure == nil {
                    disconnected
                } else if let failure {
                    recovery(failure)
                } else {
                    folders
                }
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.vertical, Theme.Space.m)
        }
        .scrollIndicators(.hidden)
        .background(Theme.card)
        .navigationTitle("Folders")
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(true)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button(action: back) {
                    HStack(spacing: 3) {
                        Image(systemName: "chevron.left").font(.system(size: 17, weight: .semibold))
                        Text("Project")
                    }
                }
                .disabled(attaching)
                .accessibilityIdentifier("backToProject")
            }
        }
        .safeAreaInset(edge: .bottom) {
            Button(attaching ? "Attaching…" : "Attach this folder") { Task { await attach() } }
                .buttonStyle(CapsuleButtonStyle(height: 52))
                .disabled(!canAttach)
                .padding(.horizontal, Theme.Space.l)
                .padding(.vertical, Theme.Space.s)
                .accessibilityIdentifier("attachFolder")
        }
        .alert("Folder on \(machine)", isPresented: $typing) {
            TextField("~/code/project", text: $typed)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Cancel", role: .cancel) {}
            Button("Attach") { Task { await sendAttach(typed) } }
                .disabled(typed.isEmpty)
        }
        .onChange(of: offline) { _, now in
            if !now, let pending = pendingAttach { Task { await checkPending(pending) } }
        }
        .task { await read(nil) }
    }

    private var canAttach: Bool {
        listing != nil && failure == nil && !loading && !attaching && !offline && pendingAttach == nil
    }

    private var location: some View {
        PickSection("On \(machine)") {
            PickCard {
                HStack(spacing: Theme.Space.m) {
                    Image(systemName: "folder.fill")
                        .font(.system(size: 15, weight: .medium)).foregroundStyle(Theme.secondary)
                    Text(shownPath)
                        .font(Theme.Font.body).foregroundStyle(Theme.text)
                        .lineLimit(2).truncationMode(.middle)
                        .accessibilityIdentifier("folderPath")
                }
                .rowFrame()

                if failure == nil, let parent = listing?.parent, !attaching {
                    PickDivider()
                    Button { Task { await read(parent) } } label: {
                        HStack(spacing: Theme.Space.m) {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 15, weight: .medium)).foregroundStyle(Theme.secondary)
                            Text("Up one level").font(Theme.Font.body).foregroundStyle(Theme.text)
                            Spacer(minLength: Theme.Space.s)
                            Text(tail(parent))
                                .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).lineLimit(1)
                        }
                        .rowFrame()
                    }
                    .accessibilityIdentifier("upFolder")
                }

                PickDivider()
                Button { typed = ""; typing = true } label: {
                    HStack(spacing: Theme.Space.m) {
                        Image(systemName: "text.cursor")
                            .font(.system(size: 15, weight: .medium)).foregroundStyle(Theme.secondary)
                        Text("Enter a path").font(Theme.Font.body).foregroundStyle(Theme.text)
                        Spacer(minLength: Theme.Space.s)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.tertiary)
                    }
                    .rowFrame()
                }
                .disabled(attaching)
                .accessibilityIdentifier("enterPath")
            }
        }
    }

    /// The machine left while the picker sat idle: the last listing stays, but
    /// nothing can be attached from it until it is back.
    private var disconnected: some View {
        PickSection("Folders") {
            PickCard {
                VStack(alignment: .leading, spacing: Theme.Space.xs) {
                    Text("\(machine) isn’t connected.")
                        .font(Theme.Font.body).foregroundStyle(Theme.destructive)
                    Text("The folders below are the last it read. Attach is off until it reconnects.")
                        .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                }
                .padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)

                PickDivider()
                Button { Task { await read(asked) } } label: {
                    recoverRow("Try again", icon: "arrow.clockwise")
                }
                .disabled(loading)
                .accessibilityIdentifier("retryFolder")
            }
        }
    }

    /// What a refused folder leaves: the attempted path above, then the ways out.
    private func recovery(_ problem: String) -> some View {
        PickSection("Folders") {
            PickCard {
                VStack(alignment: .leading, spacing: Theme.Space.xs) {
                    Text(offline ? "\(machine) isn’t connected." : sentence(problem))
                        .font(Theme.Font.body).foregroundStyle(Theme.destructive)
                    if !offline {
                        Text(pendingAttach == nil
                             ? "Nothing was attached. Try again, or go up to a folder that opens."
                             : "The attach didn’t answer. It is checked when \(machine) reconnects.")
                            .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                    }
                }
                .padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)

                PickDivider()
                Button {
                    Task {
                        if let pending = pendingAttach { await checkPending(pending) }
                        else if let target = failedTarget { await sendAttach(target) }
                        else { await read(asked) }
                    }
                } label: {
                    recoverRow(pendingAttach == nil ? "Try again" : "Check again", icon: "arrow.clockwise")
                }
                .disabled(loading || attaching)
                .accessibilityIdentifier("retryFolder")

                if let upTarget {
                    PickDivider()
                    Button { Task { await read(upTarget) } } label: {
                        recoverRow("Up to \(tail(upTarget))", icon: "arrow.up")
                    }
                    .disabled(loading || attaching)
                    .accessibilityIdentifier("upFolder")
                }

                if let home, home != shownPath, home != upTarget {
                    PickDivider()
                    Button { Task { await read(home) } } label: {
                        recoverRow("Home", icon: "house")
                    }
                    .disabled(loading || attaching)
                    .accessibilityIdentifier("homeFolder")
                }
            }
        }
    }

    private func recoverRow(_ label: String, icon: String) -> some View {
        HStack(spacing: Theme.Space.m) {
            if loading {
                Orb(.loading, size: 16)
            } else {
                Image(systemName: icon)
                    .font(.system(size: 15, weight: .medium)).foregroundStyle(Theme.secondary)
            }
            Text(label).font(Theme.Font.body).foregroundStyle(Theme.text).lineLimit(1)
            Spacer(minLength: Theme.Space.s)
        }
        .rowFrame()
    }

    @ViewBuilder private var folders: some View {
        if listing == nil && loading {
            Label { Text("Reading folders…") } icon: { Orb(.loading) }
                .foregroundStyle(Theme.secondary)
                .padding(.horizontal, Theme.Space.l)
        } else if let folders = listing?.folders {
            PickSection("Folders") {
                PickCard {
                    if folders.isEmpty {
                        VStack(alignment: .leading, spacing: Theme.Space.xs) {
                            Text("No subfolders here.")
                                .font(Theme.Font.body).foregroundStyle(Theme.text)
                            Text("You can still attach this folder if it contains files.")
                                .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                        }
                        .padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)
                    } else {
                        ForEach(Array(folders.enumerated()), id: \.element) { i, folder in
                            if i > 0 { PickDivider() }
                            Button { Task { await read(folder.path) } } label: {
                                HStack(spacing: Theme.Space.m) {
                                    Image(systemName: "folder")
                                        .font(.system(size: 15, weight: .medium)).foregroundStyle(Theme.secondary)
                                    Text(folder.name).font(Theme.Font.body).foregroundStyle(Theme.text).lineLimit(1)
                                    Spacer(minLength: Theme.Space.s)
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.tertiary)
                                }
                                .rowFrame()
                            }
                            .disabled(loading || attaching)
                            .accessibilityIdentifier("folder.\(folder.name)")
                        }
                    }
                }
            }
        }
    }

    /// A path's last part, whichever separator its machine writes.
    private func tail(_ path: String) -> String {
        path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? path
    }

    /// The folder above `path`, in the same spelling: a Windows drive root keeps
    /// its slash so it can still be opened.
    private func parent(of path: String) -> String? {
        var p = path.replacingOccurrences(of: "\\", with: "/")
        while p.count > 1 && p.hasSuffix("/") { p.removeLast() }
        guard let cut = p.lastIndex(of: "/") else { return nil }
        if cut == p.startIndex { return "/" }
        let up = String(p[..<cut])
        return up.count == 2 && up.hasSuffix(":") ? up + "/" : up
    }

    private func read(_ path: String?) async {
        guard !attaching else { return }
        readId += 1
        let mine = readId
        loading = true
        failure = nil
        failedTarget = nil
        asked = path
        do {
            var args: [String: JSON] = [:]
            if let path { args["path"] = .string(path) }
            let read: FolderListing = try await store.call(server, "browse_folders", args)
            guard mine == readId else { return }
            listing = read
            asked = read.path
            if home == nil { home = read.path }
            loading = false
        } catch {
            guard mine == readId else { return }
            loading = false
            failure = readable(error)
        }
    }

    private func attach() async {
        guard let target = listing?.path, canAttach else { return }
        await sendAttach(target)
    }

    private func sendAttach(_ target: String) async {
        guard !attaching, !target.isEmpty else { return }
        attaching = true
        failure = nil
        failedTarget = nil
        defer { attaching = false }
        do {
            let list: [Project] = try await store.call(server, "add_project", ["path": .string(target)])
            attached(list, target)
        } catch {
            // The attach may have landed with its answer lost. The server's own
            // list is the only way to know; if even that cannot answer, the
            // target is kept and checked once the machine reconnects.
            if let list: [Project] = try? await store.call(server, "list_projects") {
                if list.contains(where: { $0.path == target }) { attached(list, target) }
                else { failedTarget = target; failure = readable(error) }
            } else {
                pendingAttach = target
                failure = readable(error)
            }
        }
    }

    /// After a reconnect: the exact path decides whether the lost attach landed,
    /// and only a checked miss sends it again.
    private func checkPending(_ target: String) async {
        guard !attaching else { return }
        attaching = true
        do {
            let list: [Project] = try await store.call(server, "list_projects")
            attaching = false
            pendingAttach = nil
            if list.contains(where: { $0.path == target }) { attached(list, target) }
            else { await sendAttach(target) }
        } catch {
            attaching = false
            pendingAttach = target
            failure = readable(error)
        }
    }

    /// A server that is gone and one too old to browse each say what the reader
    /// can do, rather than the wire's own words.
    private func readable(_ error: Error) -> String {
        if let wain = error as? WainError {
            if wain.message == "Not connected" { return "\(machine) isn’t connected." }
            if wain.message.hasPrefix("unknown command") { return "Update Wain on \(machine) to browse folders. You can still enter a path." }
        }
        return error.localizedDescription
    }
}
