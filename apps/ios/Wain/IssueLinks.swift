import SwiftUI

// Issues, pull requests and tickets named in an agent's message (#191): which
// words become links, and where a tap on one goes. The desktop's
// `issueLinks.ts`, held to the same cases by `IssueLinksTests`, which reads its
// `issueLinks.fixture.json`. Change one, change the other.

/// The connected Linear workspace as `get_integrations` names it: what a bare
/// `PLO-637` links into. Absent from a server older than #191.
struct LinearWorkspace: Codable, Hashable {
    let urlKey: String
    /// Every team's key, retired teams' included.
    let teamKeys: [String]
}

enum IssueLinkKind: String {
    case linearTicket = "linear_ticket", githubIssue = "github_issue", githubPr = "github_pr"
}

/// What an issue, PR or ticket URL names. `identifier` is what `get_issue`
/// reads it by: `PLO-637`, or `owner/repo#84`.
struct IssueTarget: Equatable {
    let kind: IssueLinkKind
    /// Linear's workspace, or GitHub's `owner/repo`.
    let scope: String
    let identifier: String
}

/// The issue, PR or ticket `href` points at, or nil for any other link.
/// github.com and linear.app alone: other hosts are out of scope.
func classifyIssueUrl(_ href: String) -> IssueTarget? {
    guard let url = URL(string: href), let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http",
          let host = url.host?.lowercased() else { return nil }
    let parts = url.path.split(separator: "/").map(String.init)
    switch host.hasPrefix("www.") ? String(host.dropFirst(4)) : host {
    case "linear.app":
        guard parts.count >= 3, parts[1] == "issue", parts[2].wholeMatch(of: /[A-Za-z][A-Za-z0-9]*-[0-9]+/) != nil else { return nil }
        return IssueTarget(kind: .linearTicket, scope: parts[0], identifier: parts[2].uppercased())
    case "github.com":
        guard parts.count >= 4, parts[2] == "issues" || parts[2] == "pull", parts[3].wholeMatch(of: /[0-9]+/) != nil else { return nil }
        let repo = "\(parts[0])/\(parts[1])"
        return IssueTarget(kind: parts[2] == "pull" ? .githubPr : .githubIssue, scope: repo, identifier: "\(repo)#\(parts[3])")
    default:
        return nil
    }
}

/// A character a reference may not sit against: it would be part of a word, a
/// path, a branch name, a URL or a query string rather than standing alone.
private let joined = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_/\\.-#@:=+&?%$~")

/// A `.` or `:` ends a sentence after a reference, but before a letter or digit
/// it is a file name (`PLO-637.md`) or a locator.
private func standsAlone(_ text: String, _ range: Range<String.Index>) -> Bool {
    if range.lowerBound > text.startIndex, joined.contains(text[text.index(before: range.lowerBound)]) { return false }
    guard range.upperBound < text.endIndex else { return true }
    let next = text[range.upperBound]
    guard next == "." || next == ":" else { return !joined.contains(next) }
    let after = text.index(after: range.upperBound)
    return after == text.endIndex || !(text[after].isASCII && (text[after].isLetter || text[after].isNumber))
}

// GitHub's own rules: an owner is letters, digits and inner hyphens; a repo adds `.` and `_`.
private let repoRef = /([A-Za-z0-9](?:[A-Za-z0-9\-]*[A-Za-z0-9])?)\/([A-Za-z0-9._\-]+)#([0-9]+)/
private let bareLinear = /#?([A-Z][A-Z0-9]*)-([0-9]+)/

/// Every bare reference in `text`, a run of prose: `PLO-637` or `#PLO-637`
/// where PLO is one of the workspace's team keys, written in capitals, and
/// `owner/repo#84`. **Never a bare `#84`**: a number alone names no repository.
/// Code and links are the caller's to skip, since only it can see the markdown.
func findIssueRefs(_ text: String, _ workspace: LinearWorkspace?) -> [(range: Range<String.Index>, href: String)] {
    var found: [(range: Range<String.Index>, href: String)] = []
    for m in text.matches(of: repoRef) where m.2 != "." && m.2 != ".." && standsAlone(text, m.range) {
        found.append((m.range, "https://github.com/\(m.1)/\(m.2)/issues/\(m.3)"))
    }
    if let workspace, !workspace.teamKeys.isEmpty {
        let keys = Set(workspace.teamKeys)
        for m in text.matches(of: bareLinear) where keys.contains(String(m.1)) && standsAlone(text, m.range) {
            if found.contains(where: { $0.range.overlaps(m.range) }) { continue }
            found.append((m.range, "https://linear.app/\(workspace.urlKey)/issue/\(m.1)-\(m.2)"))
        }
    }
    return found.sorted { $0.range.lowerBound < $1.range.lowerBound }
}

/// The scheme a link made from a bare ID carries, so a tap can report that the
/// app linked it rather than the agent. A tap is the only thing that reads it.
private let bareScheme = "wain-bare:"

/// `s` with every bare reference outside its code spans and links linked, in
/// the link style the text already has.
func linkingIssueRefs(_ s: AttributedString, _ workspace: LinearWorkspace?) -> AttributedString {
    let text = String(s.characters)
    var out = s
    for (range, href) in findIssueRefs(text, workspace) {
        let lower = out.characters.index(out.startIndex, offsetBy: text.distance(from: text.startIndex, to: range.lowerBound))
        let upper = out.characters.index(lower, offsetBy: text.distance(from: range.lowerBound, to: range.upperBound))
        let runs = out[lower..<upper].runs
        guard runs.allSatisfy({ $0.link == nil && $0.inlinePresentationIntent?.contains(.code) != true }) else { continue }
        out[lower..<upper].link = URL(string: bareScheme + href)
    }
    return out
}

/// A tapped link's own URL, and whether the app made it from a bare ID.
func issueHref(_ url: URL) -> (href: String, bare: Bool) {
    let s = url.absoluteString
    return s.hasPrefix(bareScheme) ? (String(s.dropFirst(bareScheme.count)), true) : (s, false)
}

// MARK: Where a tap goes

/// What [`routeIssueLink`] needs from the app, passed in so a test can stand each in.
struct IssueLinkContext {
    var workspace: LinearWorkspace?
    var github: Bool
    /// The attached projects' GitHub repos, `owner/repo` in their own spelling, within the budget.
    var repos: (Duration) async throws -> [String]
    var read: (_ identifier: String, Duration) async throws -> IssueDetail
    /// "About a second" (#191): a Linear read takes a few hundred milliseconds, a `gh issue view` most of one.
    var budget: Duration = .milliseconds(1500)
}

/// Where a tap goes: `detail` to open on the issue screen, or nil for the
/// browser: every PR, another workspace, a repo not attached, and anything the
/// server cannot read within the budget. `kind` is what the read found, so an
/// issue URL that is really a PR reports as one, and `url` is that PR's own.
func routeIssueLink(_ target: IssueTarget, _ ctx: IssueLinkContext) async -> (detail: IssueDetail?, kind: IssueLinkKind, url: String?) {
    let browser: (IssueDetail?, IssueLinkKind, String?) = (nil, target.kind, nil)
    let clock = ContinuousClock()
    let deadline = clock.now + ctx.budget
    var asked = target.identifier
    switch target.kind {
    case .githubPr:
        return browser
    case .linearTicket:
        guard ctx.workspace?.urlKey.lowercased() == target.scope.lowercased() else { return browser }
    case .githubIssue:
        guard ctx.github, let repos = try? await ctx.repos(deadline - clock.now),
              let attached = repos.first(where: { $0.lowercased() == target.scope.lowercased() }) else { return browser }
        // Read under the attached repo's own spelling: the answer's identifier is what the
        // issue screen and its start sheet match a checkout on.
        asked = attached + asked[asked.lastIndex(of: "#")!...]
    }
    guard let detail = try? await ctx.read(asked, deadline - clock.now) else { return browser }
    // `gh issue view` answers a PR's number too, with its `/pull/` URL.
    if detail.issue.url.contains(/\/pull\/[0-9]+/) { return (nil, .githubPr, detail.issue.url) }
    return (detail, target.kind, nil)
}

extension Store {
    /// Where an issue link's workspace comes from and its tap is read: the
    /// tracker server, else one whose workspace was kept from before, so a Mac
    /// out of reach still links what it linked and its taps go to the browser.
    var issueLinkServer: UUID? {
        trackerServer ?? live.map(\.id).first { IssuesModel.shared.integrations[$0]?.linearWorkspace != nil }
    }

    /// The workspace bare Linear IDs link into, none where the server holds no key.
    var linearWorkspace: LinearWorkspace? {
        issueLinkServer.flatMap { IssuesModel.shared.integrations[$0]?.linearWorkspace }
    }

    /// Reads the tracker server's integrations as it comes up, so a chat links
    /// bare IDs without the Issues page having opened. A server from before
    /// #191 names no workspace, and is left unasked.
    func readIssueLinkWorkspace() async {
        guard let server = trackerServer, connection(server)?.welcome?.issueLinks != nil,
              let read: Integrations = try? await call(server, "get_integrations") else { return }
        IssuesModel.shared.integrations[server] = read
    }
}

/// The attached repos each server last answered with, held a minute so a tap waits on them at most once.
@MainActor private var attachedRepos: [UUID: (at: Date, list: [String])] = [:]

/// A tap on an issue, PR or ticket link in an agent's message: the issue screen
/// where the server can read it, the system browser for everything else (which
/// may hand it to the GitHub or Linear app). Reported by kind and destination
/// alone, never the URL or ID.
@MainActor
func openIssueLink(_ href: String, _ target: IssueTarget, bare: Bool, store: Store, show: (IssueDetail, UUID) -> Void) async {
    var route: (detail: IssueDetail?, kind: IssueLinkKind, url: String?) = (nil, target.kind, nil)
    // A server from before #191, or one out of reach, is the browser at once.
    if let server = store.issueLinkServer, store.serverState[server] == .connected,
       store.connection(server)?.welcome?.issueLinks != nil {
        let integrations = IssuesModel.shared.integrations[server]
        route = await routeIssueLink(target, IssueLinkContext(
            workspace: integrations?.linearWorkspace,
            github: integrations?.github != nil,
            repos: { budget in
                if let kept = attachedRepos[server], Date().timeIntervalSince(kept.at) < 60 { return kept.list }
                let filters: IssueFilters = try await store.call(server, "list_issue_filters",
                                                                 ["tracker": "github", "repo": .null], timeout: budget)
                attachedRepos[server] = (Date(), filters.teams.map(\.id))
                return filters.teams.map(\.id)
            },
            read: { identifier, budget in
                try await store.call(server, "get_issue", ["identifier": .string(identifier), "id": .string(identifier)], timeout: budget)
            }))
        if let detail = route.detail { show(detail, server) }
    }
    Analytics.send("feature_used", ["feature": "issue_link", "kind": route.kind.rawValue, "bare": bare,
                                    "destination": route.detail == nil ? "browser" : "issues_panel"])
    if route.detail == nil, let url = URL(string: route.url ?? href) { _ = await UIApplication.shared.open(url) }
}

/// An issue opened from a chat, over it.
private struct OpenedIssue: Identifiable {
    let id = UUID()
    let detail: IssueDetail
    let server: UUID
}

/// Routes the issue, PR and ticket links inside an agent's message, and opens
/// one the server can read on the issue screen in a sheet over the chat, so
/// closing it leaves the chat where it was. Every other link opens as before.
private struct IssueLinkRouting: ViewModifier {
    @Environment(Store.self) private var store
    @State private var opened: OpenedIssue?

    func body(content: Content) -> some View {
        content
            .environment(\.openURL, OpenURLAction { url in
                let (href, bare) = issueHref(url)
                guard let target = classifyIssueUrl(href) else { return .systemAction }
                Task { await openIssueLink(href, target, bare: bare, store: store) { opened = OpenedIssue(detail: $0, server: $1) } }
                return .handled
            })
            .sheet(item: $opened) { o in
                NavigationStack {
                    IssueDetailView(issue: o.detail.issue, server: o.server, updated: { _ in }, known: o.detail)
                        .toolbar { ToolbarItem(placement: .topBarLeading) { CloseButton() } }
                }
            }
    }
}

extension View {
    /// [`IssueLinkRouting`] where `on`, for an agent's message alone.
    @ViewBuilder func routesIssueLinks(_ on: Bool) -> some View {
        if on { modifier(IssueLinkRouting()) } else { self }
    }
}
