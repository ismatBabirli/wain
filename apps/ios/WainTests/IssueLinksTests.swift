import XCTest
@testable import Wain

/// #191: which references in an agent's message link, against the desktop's own
/// cases in `issueLinks.fixture.json`, and where a tap goes.
final class IssueLinksTests: XCTestCase {
    private struct Fixture: Decodable {
        struct Link: Decodable, Equatable {
            let text: String
            let url: String
            let kind: String
            let identifier: String
            let bare: Bool
        }
        struct Case: Decodable {
            let name: String
            let markdown: String
            /// Absent: the fixture's workspace. Null: none known.
            let workspace: LinearWorkspace??
            let links: [Link]

            private enum CodingKeys: String, CodingKey { case name, markdown, workspace, links }

            init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                name = try c.decode(String.self, forKey: .name)
                markdown = try c.decode(String.self, forKey: .markdown)
                links = try c.decode([Link].self, forKey: .links)
                workspace = c.contains(.workspace) ? .some(try c.decodeIfPresent(LinearWorkspace.self, forKey: .workspace)) : nil
            }
        }
        struct Target: Decodable {
            let kind: String
            let workspace: String?
            let repo: String?
            let identifier: String
        }
        struct Url: Decodable {
            let url: String
            let target: Target?
        }
        let workspace: LinearWorkspace
        let cases: [Case]
        let urls: [Url]
    }

    private func fixture() throws -> Fixture {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "issueLinks.fixture", withExtension: "json"))
        return try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    }

    /// Each block's inline text as `MarkdownText` draws it, then every issue link in it.
    private func links(_ markdown: String, _ workspace: LinearWorkspace?) -> [Fixture.Link] {
        let inline = markdownBlocks(markdown).flatMap { block -> [String] in
            switch block {
            case .prose(let s), .heading(_, let s), .quote(let s): [s]
            case .list(let items): items.map(\.text)
            case .table(let rows): rows.flatMap { $0 }
            case .code, .rule, .image: []
            }
        }
        return inline.flatMap { s -> [Fixture.Link] in
            let text = linkingIssueRefs(inlineMarkdown(s), workspace)
            return text.runs[\.link].compactMap { link, range in
                guard let link, case let (href, bare) = issueHref(link), let target = classifyIssueUrl(href) else { return nil }
                return Fixture.Link(text: String(text[range].characters), url: href, kind: target.kind.rawValue,
                                    identifier: target.identifier, bare: bare)
            }
        }
    }

    func testFixtureCases() throws {
        let f = try fixture()
        XCTAssertGreaterThan(f.cases.count, 15)
        for c in f.cases {
            XCTAssertEqual(links(c.markdown, c.workspace ?? f.workspace), c.links, c.name)
        }
    }

    func testFixtureUrls() throws {
        for u in try fixture().urls {
            let got = classifyIssueUrl(u.url)
            XCTAssertEqual(got?.kind.rawValue, u.target?.kind, u.url)
            XCTAssertEqual(got?.scope, u.target.flatMap { $0.workspace ?? $0.repo }, u.url)
            XCTAssertEqual(got?.identifier, u.target?.identifier, u.url)
        }
    }

    // MARK: Routing

    private func detail(_ identifier: String, url: String) throws -> IssueDetail {
        let json = """
        {"tracker":"github","id":"\(identifier)","identifier":"\(identifier)","title":"T","url":"\(url)",
         "state":{"id":"open","name":"Open","kind":"unstarted","color":"#000"},"priority":"none","assignee":null,
         "author":null,"labels":[],"team":null,"project":null,"updatedAt":"2026-12-03T00:00:00Z","pullRequests":[],
         "issueType":null,"comments":[],"states":[]}
        """
        return try JSONDecoder().decode(IssueDetail.self, from: Data(json.utf8))
    }

    private func context(read: @escaping (String) throws -> IssueDetail) -> IssueLinkContext {
        IssueLinkContext(workspace: LinearWorkspace(urlKey: "acme", teamKeys: ["PLO"]), github: true,
                         repos: { _ in ["Acme/App"] }, read: { id, _ in try read(id) })
    }

    func testRoutes() async throws {
        let issue = try detail("Acme/App#12", url: "https://github.com/Acme/App/issues/12")
        var asked: [String] = []
        let ctx = context { asked.append($0); return issue }

        // An attached repo's issue opens, read under the repo's own spelling.
        var route = await routeIssueLink(classifyIssueUrl("https://github.com/acme/app/issues/12")!, ctx)
        XCTAssertEqual(route.detail?.issue.identifier, "Acme/App#12")
        XCTAssertEqual(asked, ["Acme/App#12"])

        // Every PR, another repo and another workspace go to the browser unread.
        asked = []
        for url in ["https://github.com/acme/app/pull/12", "https://github.com/other/repo/issues/1", "https://linear.app/other/issue/PLO-1"] {
            route = await routeIssueLink(classifyIssueUrl(url)!, ctx)
            XCTAssertNil(route.detail, url)
        }
        XCTAssertEqual(asked, [])

        // GitHub not connected: the browser.
        var off = ctx
        off.github = false
        route = await routeIssueLink(classifyIssueUrl("https://github.com/acme/app/issues/12")!, off)
        XCTAssertNil(route.detail)

        // An unreadable ticket: the browser, as a ticket.
        route = await routeIssueLink(classifyIssueUrl("https://linear.app/acme/issue/PLO-9")!, context { _ in throw WainError("gone") })
        XCTAssertNil(route.detail)
        XCTAssertEqual(route.kind, .linearTicket)

        // An "issue" that is really a PR: the browser at its own URL, reported as a PR.
        let pr = try detail("Acme/App#13", url: "https://github.com/Acme/App/pull/13")
        route = await routeIssueLink(classifyIssueUrl("https://github.com/acme/app/issues/13")!, context { _ in pr })
        XCTAssertNil(route.detail)
        XCTAssertEqual(route.kind, .githubPr)
        XCTAssertEqual(route.url, "https://github.com/Acme/App/pull/13")
    }

    /// The read gets what is left of one budget, so a slow repo list leaves the read less.
    func testOneBudget() async throws {
        var given: Duration?
        var ctx = context { _ in throw WainError("slow") }
        ctx.repos = { _ in try await Task.sleep(for: .milliseconds(300)); return ["Acme/App"] }
        ctx.read = { _, left in given = left; throw WainError("slow") }
        _ = await routeIssueLink(classifyIssueUrl("https://github.com/acme/app/issues/12")!, ctx)
        let left = try XCTUnwrap(given)
        XCTAssertLessThan(left, .milliseconds(1250))
        XCTAssertGreaterThan(left, .zero)
    }
}
