import SwiftUI

// MARK: Wire

/// `cloud_orgs` (#254): whether the server holds a Wain sign-in, the reader's orgs, and
/// the pages Create organization and Link GitHub open. The phone holds no Wain account,
/// so every Cloud read goes through a server's.
struct CloudOrgs: Decodable {
    var signedIn: Bool?
    /// False while the site keeps Wain Cloud closed to this account; a server older than that
    /// sends none, which reads as open.
    var open: Bool?
    var orgs: [CloudOrg]?
    var createOrgUrl: String?
    var linkGithubUrl: String?
    /// The site the server signs in to, whose Billing page Manage on wainhq.com opens.
    var siteUrl: String?

    /// Signed in, and the site lets this account use Cloud: the only case Settings shows Cloud in.
    var available: Bool { signedIn == true && open != false }
}

/// Which servers can speak for Cloud (#254). The phone holds no Wain account of its own.
enum Cloud {
    @MainActor static func servers(_ store: Store) -> [UUID] {
        store.live.filter { store.serverState[$0.id] == .connected }.map(\.id)
    }

    /// Every connected server's `cloud_orgs`, in order; one that didn't answer is left out, so an
    /// empty list means "no answer yet", never "closed".
    @MainActor static func answers(_ store: Store) async -> [(server: UUID, orgs: CloudOrgs)] {
        var all: [(server: UUID, orgs: CloudOrgs)] = []
        for id in servers(store) {
            if let got = try? await store.call(id, "cloud_orgs", as: CloudOrgs.self) { all.append((id, got)) }
        }
        return all
    }
}

/// `cloud_github {org}`: the reader's own GitHub account and every owner the org holds.
struct GitHubCard: Decodable {
    var account: Account?
    var canManage: Bool?
    var owners: [GitHubOwner]?

    struct Account: Decodable { let login: String? }
}

struct GitHubOwner: Decodable, Hashable, Identifiable {
    let id: Int
    let login: String
    /// `User` or `Organization`; absent while the app isn't installed there.
    var type: String?
    var avatar: String?
    /// `connected`, `not_installed` or `suspended`.
    var state: String?
    /// `"all"`, a count of the chosen repos, or null while the app isn't reaching it.
    var repos: JSON?
    var manageUrl: String?

    var connected: Bool { state == "connected" }
}

/// `cloud_github_repos {org, owner}`.
struct GitHubRepos: Decodable {
    var repos: [Repo]?
    struct Repo: Decodable, Identifiable { let id: Int; let fullName: String }
}

/// What Show repositories opens: the repos of one owner, as one org sees them.
struct CloudReposPage: Hashable {
    let server: UUID
    let org: CloudOrg
    let owner: GitHubOwner
}

// MARK: Words

/// Settings → Cloud's lines, apart so a test can read them. The same words as the desktop.
extension CloudText {
    static let note = "Cloud machines use this to reach your repos, one repo at a time. They can't change GitHub Actions workflows."
    static let noOrg = "Cloud belongs to an organization."
    static let linkFirst = "Link your GitHub account first."
    static let disconnectMessage = "Cloud machines lose access to its repos. The Wain GitHub App stays installed on GitHub; remove it there if you want."

    static func account(_ account: GitHubCard.Account?) -> String {
        guard let account else { return "Not linked" }
        return account.login.map { "Linked as \($0)" } ?? "Linked"
    }

    /// "GitHub organization · All repositories", or Not connected once the app stops reaching it.
    static func owner(_ o: GitHubOwner) -> String {
        guard o.connected else { return "Not connected" }
        let kind = o.type == "Organization" ? "GitHub organization" : "GitHub account"
        switch o.repos {
        case .string("all"): return "\(kind) · All repositories"
        case .number(let n): return "\(kind) · \(Int(n)) \(Int(n) == 1 ? "repository" : "repositories")"
        default: return kind
        }
    }

    static func disconnect(_ owner: String, from org: String) -> String { "Disconnect \(owner) from \(org)?" }

    static let boatKeyNote = "It's kept in your Vault. Tasks you run on your Boat use it, and Boat bills you for them."

    /// Under Your accounts: the Boat is the reader's, whichever org's page is open.
    static func yours(_ org: String) -> String { "These are yours, not \(org)'s. Boat bills you for tasks on your Boat." }

    /// The Remove confirm's message: how many tasks, each by name, and what Remove only means.
    static func removeBoat(_ tasks: [BoatTask]) -> String {
        ([boatTasks(tasks.count)] + tasks.map { $0.title ?? $0.repo } + ["", removeOnly]).joined(separator: "\n")
    }

    static func reposNote(org: String, count: Int) -> String {
        count == 1 ? "\(org)'s Cloud machines can reach this one. Each task gets one of them."
            : "\(org)'s Cloud machines can reach these \(count). Each task gets one of them."
    }

    /// A repo under its owner's heading, without the owner.
    static func repoName(_ fullName: String, owner: String) -> String {
        fullName.lowercased().hasPrefix(owner.lowercased() + "/") ? String(fullName.dropFirst(owner.count + 1)) : fullName
    }

    /// Which of the badge colours an org wears: the desktop's hash of its id, so one org
    /// is one colour everywhere and stays it as orgs come and go.
    static func badge(_ id: String) -> Int {
        var hash: Int32 = 0
        for c in id.utf16 { hash = hash &* 31 &+ Int32(c) }
        return Int(abs(Int64(hash)) % 6)
    }
}

/// The desktop's six org badge colours, in its order.
private let badgeColours: [Color] = [
    Color(dark: 0x5AD3FF, light: 0x0077C7), Theme.accent, Theme.add,
    Color(hex: 0x8E51FF), Color(hex: 0xF6339A), Color(hex: 0x0092B8),
]

/// An org's initial on its own colour, as Settings → Servers shows it on the desktop.
struct OrgBadge: View {
    let id: String
    let name: String
    var side: CGFloat = 20

    init(org: CloudOrg, side: CGFloat = 20) { id = org.id; name = org.name; self.side = side }
    init(id: String, name: String, side: CGFloat = 20) { self.id = id; self.name = name; self.side = side }

    var body: some View {
        Text(name.trimmingCharacters(in: .whitespaces).prefix(1).uppercased())
            // 12pt at Settings' 20pt, half the side above that.
            .font(.system(size: side < 20 ? side * 0.6 : max(12, side / 2), weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: side, height: side)
            .background(badgeColours[CloudText.badge(id)], in: .rect(cornerRadius: side / 4, style: .continuous))
            .accessibilityHidden(true)
    }
}

// MARK: Screen

/// Settings → Cloud (#254): which Wain org, its plan, usage and biggest spenders (#255), and
/// its GitHub card. Read through the first connected server signed in to Wain; read again on
/// coming back to the app, so a connect finished in the browser shows by itself, and every
/// minute while open.
struct CloudSettings: View {
    @Environment(Store.self) private var store
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss
    @AppStorage("cloud.org") private var pickedOrg = ""
    @State private var server: UUID?
    @State private var orgs: CloudOrgs?
    @State private var card: GitHubCard?
    @State private var billing: CloudBilling?
    @State private var linksOut = false
    @State private var error: String?
    @State private var busy = false
    @State private var disconnecting: GitHubOwner?
    @State private var askingKey = false
    @State private var boatKey = ""
    /// Remove's keep-or-delete question, with the tasks whose machines are on the Boat.
    @State private var removing: [BoatTask]?

    private var org: CloudOrg? {
        let all = orgs?.orgs ?? []
        return all.first { $0.id == pickedOrg } ?? all.first
    }
    private var canManage: Bool { card?.canManage == true }
    private var connectedServers: [UUID] { Cloud.servers(store) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if let orgs, org == nil {
                    noOrg(orgs)
                } else if let org {
                    RowGroup(fill: Theme.groupFill, radius: Theme.Radius.group) { picker(org) }
                    if let billing, billing.organization.id == org.id {
                        CloudPlanCard(billing: billing, manage: manageUrl(org, billing))
                        if let usage = billing.usage, usage.totalCents > 0 { CloudUsageCard(usage: usage) }
                        if let usage = billing.usage, !usage.spenders.isEmpty { CloudSpendersCard(org: org.name, usage: usage) }
                    }
                    github(org)
                    boat(org)
                    if let server { CloudProjectsGroup(server: server, org: org) }
                }
                if let error {
                    Text(error).font(Theme.Font.footnote).foregroundStyle(Theme.destructive).padding(.horizontal, Theme.Space.m)
                }
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.top, Theme.Space.m)
            .padding(.bottom, Theme.Space.xl)
        }
        .background(Theme.card.ignoresSafeArea())
        .foregroundStyle(Theme.text)
        .navigationTitle("Cloud")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: connectedServers) { await loadOrgs() }
        .task {
            Analytics.send("feature_used", ["feature": "cloud_settings_opened",
                                            "device": UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone"])
            linksOut = await Storefronts.linksOut()
        }
        .task(id: server) { await store.cloud.loadBoat(store, on: server, fresh: true) }
        .task(id: "\(server?.uuidString ?? "")|\(org?.id ?? "")") {
            // Every minute while open: a repo added on GitHub shows without a reopen.
            while !Task.isCancelled {
                await loadCard()
                await loadBilling()
                try? await Task.sleep(for: .seconds(60))
            }
        }
        .onChange(of: phase) { _, now in
            // Sign in with Boat ends in the browser too.
            if now == .active { Task { await loadOrgs(); await loadCard(); await loadBilling(); await store.cloud.loadBoat(store, on: server, fresh: true) } }
        }
        .alert("Add a Boat API key", isPresented: $askingKey) {
            SecureField("API key", text: $boatKey)
            Button("Cancel", role: .cancel) { boatKey = "" }
            Button("Save") { Task { await saveBoatKey() } }
        } message: {
            Text(CloudText.boatKeyNote)
        }
        .confirmationDialog("Remove your Boat?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                            titleVisibility: .visible, presenting: removing) { _ in
            Button("Delete their machines and remove", role: .destructive) { Task { await removeBoat("delete") } }
            Button("Remove only") { Task { await removeBoat("keep") } }
            Button("Cancel", role: .cancel) {}
        } message: { tasks in
            Text(CloudText.removeBoat(tasks))
        }
        .confirmationDialog(CloudText.disconnect(disconnecting?.login ?? "", from: org?.name ?? ""),
                            isPresented: Binding(get: { disconnecting != nil }, set: { if !$0 { disconnecting = nil } }),
                            titleVisibility: .visible, presenting: disconnecting) { owner in
            Button("Disconnect", role: .destructive) { Task { await disconnect(owner) } }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text(CloudText.disconnectMessage)
        }
    }

    // MARK: Pieces

    /// In no org: one card and the way on.
    private func noOrg(_ orgs: CloudOrgs) -> some View {
        VStack(spacing: Theme.Space.m) {
            Text(CloudText.noOrg)
                .font(Theme.Font.body)
                .multilineTextAlignment(.center)
            if let url = orgs.createOrgUrl.flatMap(URL.init(string:)) {
                Button("Create organization") { openURL(url) }.buttonStyle(RowPillStyle(height: 36))
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, Theme.Space.l)
        .padding(.horizontal, Theme.Space.l)
        .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
    }

    private func picker(_ org: CloudOrg) -> some View {
        Menu {
            Picker("Organization", selection: Binding(get: { org.id }, set: { pickedOrg = $0; card = nil; billing = nil; error = nil })) {
                ForEach(orgs?.orgs ?? []) { o in
                    Label { Text(o.name) } icon: { Image(uiImage: badgeImage(o)) }.tag(o.id)
                }
            }
        } label: {
            let picked = HStack(spacing: 6) {
                OrgBadge(org: org)
                Text(org.name).foregroundStyle(Theme.secondary).lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                // Fixed, as the AX3 board keeps it: it marks a menu, it isn't text.
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.secondary)
            }
            Group {
                if typeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: Theme.Space.xs) { Text("Organization"); picked }
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    HStack(spacing: Theme.Space.m) { Text("Organization").frame(maxWidth: .infinity, alignment: .leading); picked }
                }
            }
            .font(Theme.Font.body)
            .foregroundStyle(Theme.text)
            .padding(.leading, Theme.Space.l)
            .padding(.trailing, 14)
            .padding(.vertical, Theme.Space.m)
            .frame(minHeight: 52)
            .contentShape(.rect)
        }
        .accessibilityLabel("Organization, \(org.name)")
    }

    @ViewBuilder private func github(_ org: CloudOrg) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            Text("GitHub").font(Theme.Font.footnote).foregroundStyle(Theme.secondary).padding(.horizontal, Theme.Space.m)
            if let card {
                RowGroup(fill: Theme.groupFill, radius: Theme.Radius.group) {
                    accountRow(card.account)
                    ForEach(card.owners ?? []) { owner in
                        RowDivider(inset: 0)
                        ownerRow(owner, org: org)
                    }
                    if canManage {
                        RowDivider(inset: 0)
                        connectRow(linked: card.account != nil)
                    }
                }
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity, minHeight: 52)
            }
            Text(CloudText.note).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).padding(.horizontal, Theme.Space.m)
        }
    }

    /// Your accounts (#260): the reader's own Boat, drawn to "Cloud 7 · Your own Boat" on
    /// "iPhone — tabs". Nothing until the server answers, and nothing where it won't (an older
    /// server, Cloud not open to the account).
    @ViewBuilder private func boat(_ org: CloudOrg) -> some View {
        if let state = store.cloud.boat {
            let account = state.boat
            VStack(alignment: .leading, spacing: Theme.Space.s) {
                Text("Your accounts").font(Theme.Font.footnote).foregroundStyle(Theme.secondary).padding(.horizontal, Theme.Space.m)
                RowGroup {
                    row(title: "Boat", detail: CloudText.boatDetail(account), alarm: account?.broken != nil) {
                        BoatGlyph().fill(Theme.secondary).frame(width: 22, height: 22)
                    } trailing: {
                        if account != nil {
                            Menu {
                                Button { Task { await testBoat() } } label: { Label("Test", systemImage: "checkmark.circle") }
                                Button(role: .destructive) { Task { await askRemove() } } label: { Label("Remove", systemImage: "trash") }
                            } label: { moreGlyph }
                            .accessibilityLabel("Boat options")
                            .disabled(busy)
                        }
                    }
                    if account == nil {
                        if state.signIn == true {
                            RowDivider(inset: 0)
                            boatAction("Sign in with Boat") { SignInGlyph().stroke(Theme.text, style: StrokeStyle(lineWidth: 1.8, lineCap: .round, lineJoin: .round)) } do: {
                                Task { await signInBoat() }
                            }
                        }
                        RowDivider(inset: 0)
                        boatAction("Use an API key") { Image(systemName: "plus").font(.system(size: 18)) } do: { askKey() }
                    } else if account?.broken != nil {
                        RowDivider(inset: 0)
                        boatAction("Connect again") { Image(systemName: "arrow.clockwise").font(.system(size: 17, weight: .medium)) } do: {
                            if account?.way == "sign_in" { Task { await signInBoat() } } else { askKey() }
                        }
                    }
                }
                Text(CloudText.yours(org.name)).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).padding(.horizontal, Theme.Space.m)
            }
        }
    }

    /// A row that is one action: its 22pt mark and its words, 44pt as the board draws it.
    private func boatAction<Mark: View>(_ title: String, @ViewBuilder mark: () -> Mark, do action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: Theme.Space.m) {
                mark().foregroundStyle(Theme.text).frame(width: 22, height: 22)
                Text(title).font(Theme.Font.body).foregroundStyle(Theme.text).frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, Theme.Space.l)
            .padding(.trailing, 14)
            .padding(.vertical, 11)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(RowButtonStyle())
        .disabled(busy)
    }

    private func accountRow(_ account: GitHubCard.Account?) -> some View {
        row(title: "Your GitHub account", detail: CloudText.account(account)) {
            Image(systemName: "person").font(.system(size: 18)).foregroundStyle(Theme.secondary).frame(width: 22)
        } trailing: {
            // One link per Wain account: the site reads the first, so there is no "link another".
            if account == nil {
                Button("Link GitHub") { link() }.buttonStyle(RowPillStyle())
            } else if let login = account?.login, let url = URL(string: "https://github.com/\(login)") {
                Menu {
                    Button { openURL(url) } label: { Label("Open on GitHub", systemImage: "arrow.up.right") }
                } label: { moreGlyph }
                .accessibilityLabel("Your GitHub account options")
            }
        }
    }

    private func ownerRow(_ owner: GitHubOwner, org: CloudOrg) -> some View {
        row(title: owner.login, detail: CloudText.owner(owner), alarm: !owner.connected) {
            OwnerAvatar(owner: owner)
        } trailing: {
            if owner.connected {
                Menu {
                    if let url = owner.manageUrl.flatMap(URL.init(string:)) {
                        Button { openURL(url) } label: { Label("Manage on GitHub", systemImage: "arrow.up.right") }
                    }
                    if let server {
                        NavigationLink(value: SettingsPage.cloudRepos(CloudReposPage(server: server, org: org, owner: owner))) {
                            Text("Show repositories")
                        }
                    }
                    if canManage {
                        Divider()
                        Button("Disconnect", role: .destructive) { disconnecting = owner }
                    }
                } label: { moreGlyph }
                .accessibilityLabel("\(owner.login) options")
            } else if canManage {
                Button("Connect again") { Task { await connect() } }.buttonStyle(RowPillStyle()).disabled(busy)
            }
        }
    }

    private func connectRow(linked: Bool) -> some View {
        Button { Task { await connect() } } label: {
            row(title: "Connect GitHub", detail: linked ? nil : CloudText.linkFirst) {
                Image(systemName: "plus").font(.system(size: 18)).foregroundStyle(Theme.text).frame(width: 22)
            } trailing: { EmptyView() }
        }
        .buttonStyle(RowButtonStyle())
        .disabled(!linked || busy)
        .opacity(linked ? 1 : 0.4)
    }

    /// One GitHub row: a 22pt mark, a title over its state, and what it offers. At the
    /// accessibility sizes the mark and the menu sit by the first line, as the AX3 board draws.
    private func row<Lead: View, Trail: View>(title: String, detail: String?, alarm: Bool = false,
                                              @ViewBuilder lead: () -> Lead, @ViewBuilder trailing: () -> Trail) -> some View {
        let big = typeSize.isAccessibilitySize
        return HStack(alignment: big ? .top : .center, spacing: Theme.Space.m) {
            lead().padding(.top, big ? 12 : 0)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(Theme.Font.body).foregroundStyle(Theme.text)
                if let detail {
                    Text(detail).font(Theme.Font.footnote).foregroundStyle(alarm ? Theme.destructive : Theme.tertiary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            trailing().padding(.top, big ? 4 : 0)
        }
        .padding(.leading, Theme.Space.l)
        .padding(.trailing, 14)
        .padding(.vertical, Theme.Space.m)
        .frame(minHeight: 52)
    }

    private var moreGlyph: some View {
        Image(systemName: "ellipsis.circle").font(.system(size: 20)).foregroundStyle(Theme.secondary)
            .frame(width: 32, height: 44).contentShape(.rect)
    }

    // MARK: Reads and actions

    /// The first connected server Cloud is open to, and its orgs. Servers that answer with none
    /// (signed out, or closed to the account) close the page, as Settings then shows no Cloud;
    /// no answer, as while sockets come back from the browser, keeps what is shown.
    private func loadOrgs() async {
        let answers = await Cloud.answers(store)
        if let hit = answers.first(where: { $0.orgs.available }) {
            server = hit.server
            orgs = hit.orgs
        } else if !answers.isEmpty {
            dismiss()
        }
    }

    private func loadCard() async {
        guard let server, let org else { return }
        do {
            card = try await store.call(server, "cloud_github", ["org": .string(org.id)], as: GitHubCard.self)
            error = nil
        } catch let e {
            error = sentence(e.localizedDescription)
        }
    }

    /// The plan and usage. A server from before #255 answers `unknown command`, which leaves
    /// the page as it was: no cards, and no error line.
    private func loadBilling() async {
        guard let server, let org else { return }
        if let read = try? await store.call(server, "cloud_billing", ["org": .string(org.id)], as: CloudBilling.self) {
            billing = read
        }
    }

    /// Manage on wainhq.com: a manager's, on the US storefront alone, as App Store rules allow.
    private func manageUrl(_ org: CloudOrg, _ billing: CloudBilling) -> URL? {
        guard linksOut, billing.manage == true || org.manage == true, let slug = org.slug else { return nil }
        return CloudText.billingUrl(site: orgs?.siteUrl ?? "https://wainhq.com", slug: slug)
    }

    private func link() {
        guard let url = orgs?.linkGithubUrl.flatMap(URL.init(string:)) else { return }
        openURL(url)
    }

    /// GitHub's install page in the browser; coming back reads the card again.
    private func connect() async {
        guard let server, let org else { return }
        busy = true
        defer { busy = false }
        struct Started: Decodable { let url: String }
        do {
            let started = try await store.call(server, "cloud_github_connect", ["org": .string(org.id)], as: Started.self)
            if let url = URL(string: started.url) { openURL(url) }
            error = nil
        } catch let e {
            Haptic.error()
            error = sentence(e.localizedDescription)
        }
    }

    private func disconnect(_ owner: GitHubOwner) async {
        guard let server, let org else { return }
        do {
            _ = try await store.call(server, "cloud_github_disconnect",
                                     ["org": .string(org.id), "owner": .number(Double(owner.id))], as: JSON.self)
            await loadCard()
        } catch let e {
            Haptic.error()
            error = sentence(e.localizedDescription)
        }
    }

    // MARK: Your Boat

    /// Connecting needs the Cloud terms accepted first (#260); a site from before them sends none.
    private func termsAccepted() -> Bool {
        guard store.cloud.boat?.terms?.accepted == false else { return true }
        // TODO(#260): the terms step goes here once its boards are drawn (see CloudText.termsFirst).
        error = CloudText.termsFirst
        Haptic.error()
        return false
    }

    private func askKey() {
        guard termsAccepted() else { return }
        boatKey = ""
        askingKey = true
    }

    /// The key goes to the site's Vault through the server and is never kept here. Boat refusing
    /// it saves nothing, and the site's line says why.
    private func saveBoatKey() async {
        let key = boatKey.trimmingCharacters(in: .whitespacesAndNewlines)
        boatKey = ""
        guard let server, !key.isEmpty else { return }
        await boatCall { store.cloud.setBoat(try await store.call(server, "cloud_boat_key", ["key": .string(key)], as: BoatState.self)) }
    }

    /// Boat's sign-in in the browser; coming back reads the Boat again.
    private func signInBoat() async {
        guard termsAccepted(), let server else { return }
        struct Started: Decodable { let url: String }
        await boatCall {
            let started = try await store.call(server, "cloud_boat_connect", as: Started.self)
            if let url = URL(string: started.url) { openURL(url) }
        }
    }

    private func testBoat() async {
        guard let server else { return }
        await boatCall { store.cloud.setBoat(try await store.call(server, "cloud_boat_test", as: BoatState.self)) }
    }

    /// With tasks on the Boat, asks whether to keep their machines. The held list can be 30
    /// seconds old, so a refusal reads the Boat again and asks where tasks turned up.
    private func askRemove() async {
        if let tasks = store.cloud.boat?.boat?.tasks, !tasks.isEmpty {
            removing = tasks
            return
        }
        await removeBoat(nil)
        if error != nil, let tasks = store.cloud.boat?.boat?.tasks, !tasks.isEmpty {
            error = nil
            removing = tasks
        }
    }

    private func removeBoat(_ machines: String?) async {
        guard let server else { return }
        await boatCall { _ = try await store.call(server, "cloud_boat_remove", ["machines": JSON(machines)], as: JSON.self) }
        await store.cloud.loadBoat(store, on: server, fresh: true)
    }

    private func boatCall(_ work: () async throws -> Void) async {
        busy = true
        defer { busy = false }
        do {
            try await work()
            error = nil
        } catch let e {
            Haptic.error()
            error = sentence(e.localizedDescription)
        }
    }

    /// A menu's icon is an image, so the badge is drawn into one.
    @MainActor private func badgeImage(_ org: CloudOrg) -> UIImage {
        let renderer = ImageRenderer(content: OrgBadge(org: org).environment(\.colorScheme, scheme))
        renderer.scale = 3
        return renderer.uiImage?.withRenderingMode(.alwaysOriginal) ?? UIImage()
    }
}

/// Sign in with Boat's mark: an arrow into a door, on a 24-unit grid, stroked by the caller.
struct SignInGlyph: Shape {
    func path(in r: CGRect) -> Path {
        let s = r.width / 24
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: r.minX + x * s, y: r.minY + y * s) }
        var p = Path()
        p.move(to: pt(14, 4))
        p.addLine(to: pt(17.5, 4))
        p.addQuadCurve(to: pt(20, 6.5), control: pt(20, 4))
        p.addLine(to: pt(20, 17.5))
        p.addQuadCurve(to: pt(17.5, 20), control: pt(20, 20))
        p.addLine(to: pt(14, 20))
        p.move(to: pt(4, 12))
        p.addLine(to: pt(14.5, 12))
        p.move(to: pt(10.5, 8))
        p.addLine(to: pt(14.5, 12))
        p.addLine(to: pt(10.5, 16))
        return p
    }
}

/// An owner's GitHub picture in a 22pt tile, its initial while it loads or offline.
private struct OwnerAvatar: View {
    let owner: GitHubOwner

    var body: some View {
        AsyncImage(url: owner.avatar.flatMap { URL(string: "\($0)?s=66") }) { image in
            image.resizable().scaledToFill()
        } placeholder: {
            Text(owner.login.prefix(1).lowercased()).font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text)
        }
        .frame(width: 22, height: 22)
        .background(Theme.well)
        .clipShape(.rect(cornerRadius: 6, style: .continuous))
        .accessibilityHidden(true)
    }
}

/// The near-white pill inside a row: Link GitHub, Connect again, Create organization.
struct RowPillStyle: ButtonStyle {
    var height: CGFloat = 30
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.Font.pill)
            .foregroundStyle(Theme.onPrimary)
            .padding(.horizontal, 14)
            .frame(minHeight: height)
            .background(Theme.primary, in: Capsule())
            .opacity(enabled ? 1 : 0.4)
            .pressed(configuration.isPressed)
    }
}

// MARK: Repositories

/// Show repositories: what the Wain GitHub App reaches on one owner, and GitHub's page
/// for changing it.
struct CloudRepos: View {
    @Environment(Store.self) private var store
    @Environment(\.openURL) private var openURL
    let page: CloudReposPage
    @State private var repos: [GitHubRepos.Repo]?
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    Text(page.owner.login).font(Theme.Font.footnote).foregroundStyle(Theme.secondary).padding(.horizontal, Theme.Space.m)
                    if let repos {
                        if !repos.isEmpty {
                            RowGroup {
                                ForEach(Array(repos.enumerated()), id: \.element.id) { i, repo in
                                    if i > 0 { RowDivider(inset: 0) }
                                    HStack(spacing: Theme.Space.m) {
                                        Image(systemName: "folder").foregroundStyle(Theme.secondary).frame(width: 22)
                                        Text(CloudText.repoName(repo.fullName, owner: page.owner.login)).monospaced()
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                    }
                                    .font(Theme.Font.body)
                                    .padding(.horizontal, Theme.Space.l)
                                    .padding(.vertical, Theme.Space.m)
                                    .frame(minHeight: 52)
                                }
                            }
                        }
                        Text(CloudText.reposNote(org: page.org.name, count: repos.count))
                            .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).padding(.horizontal, Theme.Space.m)
                    } else if let error {
                        Text(error).font(Theme.Font.footnote).foregroundStyle(Theme.destructive).padding(.horizontal, Theme.Space.m)
                    } else {
                        ProgressView().frame(maxWidth: .infinity, minHeight: 52)
                    }
                }
                if let url = page.owner.manageUrl.flatMap(URL.init(string:)) {
                    RowGroup {
                        Button { openURL(url) } label: { SettingsRow("Change on GitHub", trailing: "arrow.up.right") }
                            .buttonStyle(RowButtonStyle())
                    }
                }
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.top, Theme.Space.m)
            .padding(.bottom, Theme.Space.xl)
        }
        .background(Theme.card.ignoresSafeArea())
        .foregroundStyle(Theme.text)
        .navigationTitle("Repositories")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            do {
                repos = try await store.call(page.server, "cloud_github_repos",
                                             ["org": .string(page.org.id), "owner": .number(Double(page.owner.id))],
                                             as: GitHubRepos.self).repos ?? []
            } catch let e {
                error = sentence(e.localizedDescription)
            }
        }
    }
}

// MARK: A task's lost access

/// The task's one line saying why GitHub stopped: the repo in mono, and Link GitHub after
/// the sentence where unlinking was why.
struct CloudLostLine: View {
    let lost: CloudGitHubLost

    /// The phone knows no site of its own; this is the page every server's `cloud_orgs` names.
    static let linkGithub = URL(string: "https://wainhq.com/app/link-github")!

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s) {
            Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Theme.destructive)
            Text(Self.words(lost)).foregroundStyle(Theme.tertiary).tint(Theme.text)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .font(Theme.Font.subhead)
    }

    /// The message as the server wrote it, its repo in mono, and a Link GitHub link the
    /// environment's `openURL` opens.
    static func words(_ lost: CloudGitHubLost) -> AttributedString {
        var text = AttributedString(lost.message)
        if !lost.repo.isEmpty, let at = text.range(of: lost.repo) {
            text[at].font = Theme.Font.subhead.font.monospaced()
        }
        if lost.reason == "unlinked" {
            var link = AttributedString("Link GitHub")
            link.link = linkGithub
            link.underlineStyle = .single
            link.font = Theme.Font.subhead.font.weight(.semibold)
            link.foregroundColor = Theme.text
            text += AttributedString(" ") + link
        }
        return text
    }
}
