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
    // `.task` runs again on coming back from a page pushed over Cloud; one open counts once.
    @State private var counted = false
    @State private var error: String?
    @State private var busy = false
    @State private var disconnecting: GitHubOwner?
    @State private var adding: CloudAccount?
    @State private var removingKey: CloudAccount?
    @State private var accountsError: String?
    @State private var askingKey = false
    @State private var boatKey = ""
    /// Remove's keep-or-delete question, with the tasks whose machines are on the Boat.
    @State private var removing: [BoatTask]?
    /// The Cloud terms step (#260), and what its Continue goes on to.
    @State private var termsAsk: TermsAsk?
    /// Set by Continue, so the sheet closing goes on rather than counting as Not now.
    @State private var termsTaken: TermsAsk?
    /// Not now on the terms: the Boat row says so until they're accepted or the page is left.
    @State private var termsDeclined = false
    @State private var askedRenewal = false
    /// The terms version the key goes with, where the reader accepted them on the way to it.
    @State private var keyTerms: String?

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
                    // The Bots section draws its own gap, so a hidden one leaves none.
                    VStack(alignment: .leading, spacing: 0) {
                        VStack(alignment: .leading, spacing: 18) {
                            RowGroup(fill: Theme.groupFill, radius: Theme.Radius.group) { picker(org) }
                            if let billing, billing.organization.id == org.id {
                                CloudPlanCard(billing: billing, manage: manageUrl(org, billing))
                                if let usage = billing.usage, usage.totalCents > 0 { CloudUsageCard(usage: usage) }
                                if let usage = billing.usage, !usage.spenders.isEmpty { CloudSpendersCard(org: org.name, usage: usage) }
                            }
                        }
                        if let server { CloudBotsSection(org: org, server: server) }
                    }
                    github(org)
                    accounts(org)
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
            if !counted {
                counted = true
                Analytics.send("feature_used", ["feature": "cloud_settings_opened",
                                                "device": UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone"])
            }
            linksOut = await Storefronts.linksOut()
        }
        .task(id: server) {
            await store.cloud.loadBoat(store, on: server, fresh: true)
            askRenewal()
        }
        .task(id: "\(server?.uuidString ?? "")|\(org?.id ?? "")") {
            // Every minute while open: a repo added on GitHub shows without a reopen.
            while !Task.isCancelled {
                await loadCard()
                await loadBilling()
                try? await Task.sleep(for: .seconds(60))
            }
        }
        .task(id: server) { await loadAccounts() }
        .onChange(of: phase) { _, now in
            // Sign in with Boat ends in the browser too.
            if now == .active { Task { await loadOrgs(); await loadCard(); await loadBilling(); await store.cloud.loadBoat(store, on: server, fresh: true) } }
        }
        .sheet(item: $termsAsk, onDismiss: termsClosed) { ask in
            if let terms = store.cloud.boat?.terms {
                CloudTermsSheet(terms: terms, title: CloudText.termsTitle(store.cloud.boat), changed: CloudText.renewsTerms(store.cloud.boat),
                                toBoat: ask == .signIn) {
                    termsTaken = ask
                    termsAsk = nil
                }
            }
        }
        .alert("Add a Boat API key", isPresented: $askingKey) {
            SecureField("API key", text: $boatKey)
            Button("Cancel", role: .cancel) { boatKey = ""; keyTerms = nil }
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
        .sheet(item: $adding) { account in
            if let server { CloudKeySheet(account: account, server: server) }
        }
        .confirmationDialog("Remove your \(removingKey?.name ?? "") API key?",
                            isPresented: Binding(get: { removingKey != nil }, set: { if !$0 { removingKey = nil } }),
                            titleVisibility: .visible, presenting: removingKey) { account in
            Button("Remove", role: .destructive) { act { try await store.cloud.removeKey(store, via: $0, provider: account.provider) } }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Your next Cloud task signs in on its machine.")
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

    /// Your accounts (#257, #260): how the agents on the reader's Cloud machines sign in, per
    /// provider, then the reader's own Boat. The reader's own, the same in every org. Paper's
    /// "Cloud 4 · Agent sign-in" and "Cloud 7 · Your own Boat".
    @ViewBuilder private func accounts(_ org: CloudOrg) -> some View {
        let list = store.cloud.accounts ?? []
        let boat = store.cloud.boat
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            Text("Your accounts").font(Theme.Font.footnote).foregroundStyle(Theme.secondary).padding(.horizontal, Theme.Space.m)
            if store.cloud.accounts == nil && accountsError == nil {
                ProgressView().frame(maxWidth: .infinity, minHeight: 52)
            }
            if !list.isEmpty || boat != nil {
                RowGroup {
                    ForEach(Array(list.enumerated()), id: \.element.id) { i, account in
                        if i > 0 { RowDivider(inset: 0) }
                        accountRow(account)
                        RowDivider(inset: 0)
                        if account.key != nil { wayRow(account) } else { addKeyRow(account) }
                    }
                    if let boat {
                        if !list.isEmpty { RowDivider(inset: 0) }
                        boatRows(boat)
                    }
                }
            }
            if let accountsError {
                Text(accountsError).font(Theme.Font.footnote).foregroundStyle(Theme.destructive).padding(.horizontal, Theme.Space.m)
            }
            Text(CloudText.accountsNote(org: org.name, boat: boat != nil)).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                .padding(.horizontal, Theme.Space.m)
        }
    }

    /// The Boat's rows in Your accounts, drawn to "Cloud 7 · Your own Boat" on "iPhone — tabs".
    /// Nothing until the server answers, and nothing where it won't (an older server, Cloud not
    /// open to the account).
    @ViewBuilder private func boatRows(_ state: BoatState) -> some View {
        let account = state.boat
        row(title: "Boat", detail: CloudText.boatDetail(account, declined: termsDeclined), alarm: account?.broken != nil) {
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
                    connect(.signIn)
                }
            }
            RowDivider(inset: 0)
            boatAction("Use an API key") { Image(systemName: "plus").font(.system(size: 18)) } do: { connect(.key) }
        } else if account?.broken != nil {
            RowDivider(inset: 0)
            boatAction("Connect again") { Image(systemName: "arrow.clockwise").font(.system(size: 17, weight: .medium)) } do: {
                connect(account?.way == "sign_in" ? .signIn : .key)
            }
        }
    }

    private func accountRow(_ a: CloudAccount) -> some View {
        row(title: "\(a.agentName) (\(a.name))", detail: CloudText.accountLine(a)) {
            Image(systemName: "apple.terminal.fill").font(.system(size: 18)).foregroundStyle(Theme.secondary).frame(width: 22)
        } trailing: {
            if a.key != nil {
                Menu {
                    Button("Replace") { adding = a }
                    Button("Remove", role: .destructive) { removingKey = a }
                } label: { moreGlyph }
                .accessibilityLabel("\(a.agentName) (\(a.name)) options")
            }
        }
    }

    /// Which way Cloud tasks sign the agent in, under an account with a key.
    private func wayRow(_ a: CloudAccount) -> some View {
        Menu {
            Picker("Cloud tasks use", selection: Binding(get: { a.way }, set: { way in
                guard way != a.way else { return }
                act { try await store.cloud.setWay(store, via: $0, provider: a.provider, way: way) }
            })) {
                Text("API key").tag("key")
                Text("Sign in on each machine").tag("machine")
            }
        } label: {
            let picked = HStack(spacing: 5) {
                Text(a.way == "key" ? "API key" : "Sign in on each machine").foregroundStyle(Theme.secondary)
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.secondary)
            }
            Group {
                if typeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: Theme.Space.xs) { Text("Cloud tasks use"); picked }
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    HStack(spacing: Theme.Space.m) { Text("Cloud tasks use").frame(maxWidth: .infinity, alignment: .leading); picked }
                }
            }
            .font(Theme.Font.body)
            .foregroundStyle(Theme.text)
            .padding(.leading, 50)
            .padding(.trailing, 14)
            .padding(.vertical, 11)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .accessibilityLabel("Cloud tasks use, \(a.way == "key" ? "API key" : "Sign in on each machine")")
    }

    private func addKeyRow(_ a: CloudAccount) -> some View {
        Button { adding = a } label: {
            row(title: "Add an \(a.name) API key", detail: nil) {
                Image(systemName: "plus").font(.system(size: 18)).foregroundStyle(Theme.text).frame(width: 22)
            } trailing: { EmptyView() }
        }
        .buttonStyle(RowButtonStyle())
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

    private func loadAccounts() async {
        guard let server else { return }
        do {
            try await store.cloud.loadAccounts(store, via: server)
            accountsError = nil
        } catch let e {
            accountsError = sentence(e.localizedDescription)
        }
    }

    /// A change to Your accounts through the account's server; a refusal says why under the card.
    private func act(_ run: @escaping (UUID) async throws -> Void) {
        guard let server else { return }
        Task {
            do {
                try await run(server)
                accountsError = nil
            } catch let e {
                Haptic.error()
                accountsError = sentence(e.localizedDescription)
            }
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

    /// Connecting goes through the Cloud terms step first (#260), unless the reader accepted the
    /// version in force, at a checkout say. A site from before the terms sends none.
    private func connect(_ ask: TermsAsk) {
        if store.cloud.boat?.terms?.accepted == false { termsAsk = ask } else { go(ask, terms: nil) }
    }

    /// Connected, but not on the terms in force: asked once each time Settings → Cloud opens.
    private func askRenewal() {
        guard !askedRenewal, termsAsk == nil, CloudText.renewsTerms(store.cloud.boat) else { return }
        askedRenewal = true
        termsAsk = .renew
    }

    /// The sheet is gone: Continue goes on with the version shown, anything else is Not now.
    private func termsClosed() {
        guard let ask = termsTaken else {
            termsDeclined = true
            return
        }
        termsTaken = nil
        termsDeclined = false
        go(ask, terms: store.cloud.boat?.terms?.version)
    }

    private func go(_ ask: TermsAsk, terms: String?) {
        switch ask {
        case .signIn: Task { await signInBoat(terms: terms) }
        case .key:
            keyTerms = terms
            boatKey = ""
            askingKey = true
        case .renew: Task { await acceptTerms(terms) }
        }
    }

    /// The key goes to the site's Vault through the server and is never kept here. Boat refusing
    /// it saves nothing, and the site's line says why.
    private func saveBoatKey() async {
        let key = boatKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let terms = keyTerms
        boatKey = ""
        keyTerms = nil
        guard let server, !key.isEmpty else { return }
        await boatCall {
            store.cloud.setBoat(try await store.call(server, "cloud_boat_key", ["key": .string(key), "terms": JSON(terms)], as: BoatState.self))
        }
    }

    /// Boat's sign-in in the browser; coming back reads the Boat again.
    private func signInBoat(terms: String?) async {
        guard let server else { return }
        struct Started: Decodable { let url: String }
        await boatCall {
            let started = try await store.call(server, "cloud_boat_connect", ["terms": JSON(terms)], as: Started.self)
            if let url = URL(string: started.url) { openURL(url) }
        }
    }

    /// Accepts the terms in force for a Boat already connected, which changes nothing else.
    private func acceptTerms(_ terms: String?) async {
        guard let server, let terms else { return }
        await boatCall { store.cloud.setBoat(try await store.call(server, "cloud_boat_terms", ["terms": .string(terms)], as: BoatState.self)) }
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

/// Add an Anthropic (or OpenAI) API key by paste (#257, board 2): sent once to the site
/// through the account's server, sealed there, and kept nowhere on the phone. `saved` hears
/// it once the site took it.
struct CloudKeySheet: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    let account: CloudAccount
    let server: UUID
    var saved: (() -> Void)?
    @State private var key = ""
    @State private var busy = false
    @State private var error: String?
    @FocusState private var focused: Bool

    private var filled: Bool { !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack {
                Button("Cancel") { dismiss() }.font(Theme.Font.body).foregroundStyle(Theme.text)
                    .frame(width: 72, alignment: .leading)
                Spacer(minLength: 0)
                Text("\(account.name) API key").font(Theme.Font.body.font.weight(.semibold)).foregroundStyle(Theme.text)
                    .lineLimit(1).minimumScaleFactor(0.8)
                Spacer(minLength: 0)
                Button("Save") { Task { await save() } }
                    .font(Theme.Font.body.font.weight(.semibold))
                    .foregroundStyle(filled && !busy ? Theme.text : Theme.tertiary)
                    .disabled(!filled || busy)
                    .frame(width: 72, alignment: .trailing)
            }
            .frame(minHeight: 24)
            VStack(alignment: .leading, spacing: Theme.Space.s) {
                HStack(spacing: 10) {
                    // Masked, and no content type, so no password manager offers to keep it.
                    SecureField("Paste your key", text: $key)
                        .font(Theme.Font.body)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focused)
                        .submitLabel(.done)
                        .onSubmit { Task { await save() } }
                        .disabled(busy)
                        .accessibilityIdentifier("cloudKey")
                    Button {
                        if let pasted = UIPasteboard.general.string { key = pasted.trimmingCharacters(in: .whitespacesAndNewlines) }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "clipboard").font(.system(size: 14, weight: .semibold))
                            Text("Paste").font(Theme.Font.pill)
                        }
                        .foregroundStyle(Theme.page)
                        .padding(.horizontal, 14)
                        .frame(minHeight: 36)
                        .background(Theme.text, in: Capsule())
                        .fixedSize()
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                }
                .padding(.leading, Theme.Space.l)
                .padding(.trailing, Theme.Space.s)
                .padding(.vertical, Theme.Space.s)
                .frame(minHeight: 52)
                .background(Theme.page, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
                if let error {
                    Text(error).font(Theme.Font.footnote).foregroundStyle(Theme.destructive).padding(.horizontal, Theme.Space.m)
                }
                Text("It's kept in your Vault. Your Cloud tasks use it for \(Picks.agentLabels[account.agent] ?? "Claude Code"), and your bots' tasks run without you.")
                    .font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).padding(.horizontal, Theme.Space.m)
            }
            if let page = CloudText.keyPage(account.provider) {
                Button { openURL(page) } label: {
                    HStack(spacing: 5) {
                        Text("Get a key from \(account.name)").underline()
                        Image(systemName: "arrow.up.right").font(.system(size: 11, weight: .semibold))
                    }
                    .font(Theme.Font.subhead).foregroundStyle(Theme.text)
                }
                .buttonStyle(.plain)
                .padding(.horizontal, Theme.Space.m)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, Theme.Space.l)
        .padding(.top, 22)
        .background(Theme.card)
        .presentationDetents([.height(284), .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Theme.card)
        .interactiveDismissDisabled(busy)
    }

    private func save() async {
        let typed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !typed.isEmpty, !busy else { return }
        busy = true
        error = nil
        do {
            try await store.cloud.saveKey(store, via: server, provider: account.provider, key: typed)
            key = ""
            saved?()
            dismiss()
        } catch let e {
            Haptic.error()
            error = sentence(e.localizedDescription)
            busy = false
        }
    }
}

/// Where the Cloud terms step goes on to: Boat's sign-in, the key, or nothing more for a Boat
/// already connected whose terms changed.
private enum TermsAsk: String, Identifiable {
    case signIn, key, renew
    var id: String { rawValue }
}

/// The Cloud terms step (#260), "Cloud 7 · Your own Boat" on "iPhone — tabs": what they say in
/// short, a link to them, and Continue once ticked, as the website's checkout asks. At the largest
/// text the heading stays put and the rest scrolls.
struct CloudTermsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.colorScheme) private var scheme
    let terms: BoatState.Terms
    let title: String
    /// Titled "The Cloud terms changed", with What changed.
    let changed: Bool
    /// Continue opens Boat's sign-in in the browser.
    let toBoat: Bool
    let accept: () -> Void
    @State private var ticked = false
    @State private var headerHeight: CGFloat = 80
    @State private var bodyHeight: CGFloat = 420

    private var big: Bool { typeSize.isAccessibilitySize }
    /// The board's group: white on light, raised on dark.
    private var group: Color { scheme == .dark ? Theme.raised : Theme.page }
    /// The tick and Continue: near-black on light, the primary grey on dark.
    private var ink: Color { scheme == .dark ? Theme.primary : Theme.text }

    /// The scale's rung, or at the accessibility sizes the size the board's largest text draws, so
    /// the heading stays put and Continue keeps to one line.
    private func type(_ style: TypeStyle, _ largest: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        big ? .system(size: largest, weight: weight) : style.font
    }

    var body: some View {
        VStack(spacing: 0) {
            header
                .padding(.horizontal, Theme.Space.l)
                .padding(.top, 26)
                .padding(.bottom, big ? Theme.Space.m : Theme.Space.l)
                .overlay(alignment: .bottom) { if big { Rectangle().fill(Theme.hairline).frame(height: 0.5) } }
                .onGeometryChange(for: CGFloat.self, of: \.size.height) { headerHeight = $0 }
            ScrollView {
                VStack(spacing: Theme.Space.l) {
                    inShort
                    acceptRow
                    buttons
                }
                .padding(.horizontal, Theme.Space.l)
                .padding(.top, big ? Theme.Space.l : 0)
                .padding(.bottom, Theme.Space.s)
                .onGeometryChange(for: CGFloat.self, of: \.size.height) { bodyHeight = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        // Fitted to the step; past the screen's height iOS holds it at full and the rest scrolls.
        .presentationDetents([.height(headerHeight + bodyHeight)])
        .presentationDragIndicator(.visible)
        .presentationBackground(Theme.card)
    }

    private var header: some View {
        VStack(spacing: Theme.Space.xs) {
            Text(title).font(type(Theme.Font.headline, 22, .semibold))
            Text(CloudText.termsIntro).font(type(Theme.Font.subhead, 26)).foregroundStyle(Theme.secondary)
                .padding(.horizontal, Theme.Space.l)
            if changed, let page = terms.changes.flatMap(URL.init(string:)) {
                Button { openURL(page) } label: {
                    HStack(spacing: 5) {
                        Text("What changed").underline()
                        Image(systemName: "arrow.up.right").font(.system(size: 11, weight: .semibold))
                    }
                    .font(type(Theme.Font.subhead, 26)).foregroundStyle(Theme.text)
                }
                .buttonStyle(.plain)
                .padding(.top, Theme.Space.xs)
            }
        }
        .multilineTextAlignment(.center)
        .foregroundStyle(Theme.text)
        .frame(maxWidth: .infinity)
    }

    private var inShort: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("In short").font(type(Theme.Font.footnote, 22)).foregroundStyle(Theme.secondary).padding(.horizontal, Theme.Space.l)
            VStack(spacing: 0) {
                ForEach(Array(CloudText.termsInShort.enumerated()), id: \.offset) { i, line in
                    if i > 0 { Rectangle().fill(Theme.hairline).frame(height: 0.5) }
                    Text(line).font(type(Theme.Font.subhead, 26)).foregroundStyle(Theme.text)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, Theme.Space.l)
                        .padding(.vertical, Theme.Space.m)
                }
            }
            .background(group, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
        }
    }

    /// The tick is its own control, so the link in the sentence still opens the terms.
    private var acceptRow: some View {
        HStack(alignment: big ? .top : .center, spacing: Theme.Space.m) {
            Button { ticked.toggle() } label: {
                ZStack {
                    Circle().fill(ticked ? ink : .clear)
                    Circle().strokeBorder(ticked ? .clear : Theme.tertiary, lineWidth: 1.5)
                    if ticked {
                        Image(systemName: "checkmark").font(.system(size: big ? 15 : 11, weight: .bold)).foregroundStyle(Theme.onPrimary)
                    }
                }
                .frame(width: big ? 32 : 24, height: big ? 32 : 24)
                // A 44pt target around the drawn tick, without moving the sentence off the board's place.
                .padding(10)
                .contentShape(.rect)
                .padding(-10)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("I accept the Cloud terms")
            .accessibilityValue(ticked ? "Checked" : "Not checked")
            Text(acceptLine).font(type(Theme.Font.body, 28)).foregroundStyle(Theme.text)
                .tint(Theme.text)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
                .onTapGesture { ticked.toggle() }
        }
        .padding(.leading, Theme.Space.l)
        .padding(.trailing, Theme.Space.l)
        .padding(.vertical, big ? Theme.Space.m : Theme.Space.xs)
        .frame(minHeight: 52)
        .background(group, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
    }

    /// "I accept the Cloud terms.", the last two words underlined and opening the terms.
    private var acceptLine: AttributedString {
        var line = AttributedString("I accept the ")
        var link = AttributedString("Cloud terms")
        link.underlineStyle = .single
        if let url = terms.url.flatMap(URL.init(string:)) { link.link = url }
        line.append(link)
        line.append(AttributedString("."))
        return line
    }

    private var buttons: some View {
        VStack(spacing: Theme.Space.xs) {
            Button(action: accept) {
                HStack(spacing: 6) {
                    Text(toBoat ? "Continue to Boat" : "Continue").font(type(Theme.Font.headline, 28, .semibold))
                    if toBoat { Image(systemName: "arrow.up.right").font(.system(size: big ? 18 : 13, weight: .bold)) }
                }
                .foregroundStyle(ticked ? Theme.onPrimary : Theme.tertiary)
                .frame(maxWidth: .infinity, minHeight: big ? 64 : 50)
                .background(ticked ? ink : Theme.raised, in: .rect(cornerRadius: 14, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(!ticked)
            .accessibilityHint(toBoat ? "Opens Boat in your browser" : "")
            Button { dismiss() } label: {
                Text("Not now").font(type(TypeStyle(17, 22, .regular, .headline), 28)).foregroundStyle(Theme.text)
                    .frame(maxWidth: .infinity, minHeight: big ? 56 : 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
        }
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
