import SwiftUI
import ThinkingOrbs

/// Browses one machine's folders for Attach a folder, starting at its user home.
/// The selected machine stays named at every level, and Up is offered only where
/// the server could read the parent back.
///
/// Its attach is `add_project`, the same call the typed path made, so a folder
/// already attached is selected rather than duplicated. A failed attach rechecks
/// the exact path first: the call may have landed with its answer lost.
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
    /// The last failure was the attach itself, so Try again sends it again
    /// rather than re-reading the folder.
    @State private var failedAttach = false
    @State private var loading = false
    @State private var attaching = false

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
                if let failure {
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
        .task { await read(nil) }
    }

    private var canAttach: Bool {
        listing != nil && failure == nil && !loading && !attaching && !offline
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
            }
        }
    }

    /// What a refused folder leaves: the attempted path above, then the ways out.
    private func recovery(_ failure: String) -> some View {
        PickSection("Folders") {
            PickCard {
                VStack(alignment: .leading, spacing: Theme.Space.xs) {
                    Text(offline ? "\(machine) isn’t connected." : sentence(failure))
                        .font(Theme.Font.body).foregroundStyle(Theme.destructive)
                    if !offline {
                        Text("Nothing was attached. Try again, or go up to a folder that opens.")
                            .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                    }
                }
                .padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)

                PickDivider()
                Button { Task { await read(asked) } } label: {
                    recoverRow("Try again", icon: "arrow.clockwise")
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
        loading = true
        defer { loading = false }
        failure = nil
        asked = path
        do {
            var args: [String: JSON] = [:]
            if let path { args["path"] = .string(path) }
            let read: FolderListing = try await store.call(server, "browse_folders", args)
            listing = read
            asked = read.path
            if home == nil { home = read.path }
        } catch {
            failure = readable(error)
        }
    }

    private func attach() async {
        guard let target = listing?.path, canAttach else { return }
        attaching = true
        defer { attaching = false }
        failure = nil
        do {
            let list: [Project] = try await store.call(server, "add_project", ["path": .string(target)])
            attached(list, target)
        } catch {
            // The attach may have landed with its answer lost: the server's own
            // list is the only way to know, and the exact path is what to look for.
            if let list: [Project] = try? await store.call(server, "list_projects"),
               list.contains(where: { $0.path == target }) {
                attached(list, target)
                return
            }
            failure = readable(error)
        }
    }

    /// A server that is gone and one too old to browse each say what the reader
    /// can do, rather than the wire's own words.
    private func readable(_ error: Error) -> String {
        if let wain = error as? WainError {
            if wain.message == "Not connected" { return "\(machine) isn’t connected." }
            if wain.message.hasPrefix("unknown command") { return "Update Wain on \(machine) to browse folders." }
        }
        return error.localizedDescription
    }
}
