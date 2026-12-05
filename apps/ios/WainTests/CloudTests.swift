import XCTest
@testable import Wain

/// Settings → Cloud's GitHub card (#254): reading the server's answers, the words each row
/// says, and a task's lost-access line.
final class CloudTests: XCTestCase {
    private func decode<T: Decodable>(_ json: String, as: T.Type = T.self) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }

    func testCardReadsAsTheSiteAnswersIt() throws {
        let card: GitHubCard = try decode(#"""
        {"account":{"id":42,"login":"ismatBabirli"},"canManage":true,"owners":[
          {"id":500,"login":"plorigo","type":"Organization","avatar":"https://avatars.githubusercontent.com/u/500",
           "state":"connected","repos":"all","manageUrl":"https://github.com/organizations/plorigo/settings/installations/7"},
          {"id":42,"login":"ismatBabirli","type":"User","state":"connected","repos":3,"manageUrl":null},
          {"id":600,"login":"chatale-ai","type":null,"state":"not_installed","repos":null,"manageUrl":null,"later":1}]}
        """#)
        XCTAssertEqual(CloudText.account(card.account), "Linked as ismatBabirli")
        XCTAssertEqual(card.owners?.map(CloudText.owner), [
            "GitHub organization · All repositories", "GitHub account · 3 repositories", "Not connected",
        ])
        XCTAssertEqual(card.owners?.map(\.connected), [true, true, false])
    }

    func testAccountAndOwnerWords() throws {
        XCTAssertEqual(CloudText.account(nil), "Not linked")
        XCTAssertEqual(CloudText.account(try decode(#"{"id":43,"login":null}"#)), "Linked")
        let one: GitHubOwner = try decode(#"{"id":1,"login":"octo","type":"User","state":"connected","repos":1}"#)
        XCTAssertEqual(CloudText.owner(one), "GitHub account · 1 repository")
        let suspended: GitHubOwner = try decode(#"{"id":1,"login":"acme","type":"Organization","state":"suspended","repos":null}"#)
        XCTAssertEqual(CloudText.owner(suspended), "Not connected")
        XCTAssertEqual(CloudText.disconnect("plorigo", from: "Plorigo"), "Disconnect plorigo from Plorigo?")
    }

    func testOrgsSignedOutAndIn() throws {
        let out: CloudOrgs = try decode(#"{"signedIn":false,"orgs":[],"siteUrl":"https://wainhq.com"}"#)
        XCTAssertEqual(out.signedIn, false)
        let signedIn: CloudOrgs = try decode(#"""
        {"signedIn":true,"orgs":[{"id":"o1","name":"Plorigo","slug":"plorigo","manage":true}],
         "createOrgUrl":"https://wainhq.com/app/new","linkGithubUrl":"https://wainhq.com/app/link-github"}
        """#)
        XCTAssertEqual(signedIn.orgs?.map(\.name), ["Plorigo"])
        XCTAssertEqual(signedIn.linkGithubUrl, "https://wainhq.com/app/link-github")
        // Settings shows Cloud only when available: signed in, and not closed to the account.
        XCTAssertFalse(out.available)
        XCTAssertTrue(signedIn.available, "an older server sends no open")
        let closed: CloudOrgs = try decode(#"{"signedIn":true,"open":false,"orgs":[]}"#)
        XCTAssertFalse(closed.available)
    }

    func testReposPage() throws {
        let repos: GitHubRepos = try decode(#"""
        {"selection":"selected","repos":[{"id":1,"fullName":"chatale-ai/chatale-app","private":true},
                                          {"id":2,"fullName":"chatale-ai/chatale-api","private":false}]}
        """#)
        XCTAssertEqual(repos.repos?.map { CloudText.repoName($0.fullName, owner: "Chatale-AI") }, ["chatale-app", "chatale-api"])
        XCTAssertEqual(CloudText.reposNote(org: "Chatale AI", count: 2),
                       "Chatale AI's Cloud machines can reach these 2. Each task gets one of them.")
        XCTAssertEqual(CloudText.reposNote(org: "Chatale AI", count: 1),
                       "Chatale AI's Cloud machines can reach this one. Each task gets one of them.")
    }

    /// The same colour the desktop's `badgeOf` picks for the same id.
    func testBadgeMatchesTheDesktop() {
        XCTAssertEqual(CloudText.badge("org-plorigo"), 1)
        XCTAssertEqual(CloudText.badge("Zx81LmPq0aaBcD"), 0)
        XCTAssertEqual(CloudText.badge("9c4f2e0e-77aa-4c51-b8f3-0d5c3b1e2f19"), 5)
    }

    func testLostAccessLine() throws {
        let line = #"{"type":"cloud_github_lost","repo":"plorigo/wain","reason":"unlinked","message":"Lost access to plorigo/wain: your GitHub account is no longer linked."}"#
        let events = try ["p": #"{"type":"user_message","text":"fix it"}"#, "l": line].sorted { $0.key > $1.key }.map { id, payload in
            try decode(#"{"id":"\#(id)","sessionId":"s","ts":null,"subagent":null,"payload":\#(payload)}"#, as: AgentEvent.self)
        }
        guard case .cloudGitHubLost(let lost) = events[1].payload else { return XCTFail("not decoded") }
        let words = CloudLostLine.words(lost)
        XCTAssertEqual(String(words.characters),
                       "Lost access to plorigo/wain: your GitHub account is no longer linked. Link GitHub")
        XCTAssertEqual(words.runs.compactMap(\.link), [CloudLostLine.linkGithub])
        let push = CloudGitHubLost(repo: "plorigo/wain", reason: "no_push",
                                   message: "Lost access to plorigo/wain: you can't push to it any more.")
        XCTAssertTrue(CloudLostLine.words(push).runs.allSatisfy { $0.link == nil }, "only unlinked offers Link GitHub")
        // A line under its turn, never folded into it.
        let turns = buildTurns(events, busy: false)
        XCTAssertEqual(turns.count, 1)
        XCTAssertEqual(turns[0].lead.map(\.id), ["l"])
    }

    // MARK: Agent sign-in (#257)

    func testAccountsDecodeAndSayHowEachSignsIn() throws {
        let answer = try decode(#"""
        {"accounts":[
          {"provider":"anthropic","name":"Anthropic","agent":"claude_code","agentName":"Claude","key":{"last4":"4f2a","addedAt":"2026-12-01T10:00:00.000Z"},"way":"key"},
          {"provider":"openai","name":"OpenAI","agent":"codex","agentName":"Codex","key":null,"way":"machine","aNewerField":1}
        ]}
        """#, as: CloudAccounts.self)
        XCTAssertEqual(answer.accounts.map(\.id), ["anthropic", "openai"])
        XCTAssertEqual(answer.accounts.map(CloudText.accountLine), ["API key ····4f2a · in your Vault", "Signs in on each machine"])
        // Vault's Cloud keys line names the harness the key serves, not the site's short name.
        XCTAssertEqual(CloudText.keyDetail(answer.accounts[0]), "····4f2a · Claude Code on your Cloud tasks")
        XCTAssertEqual(CloudText.accountsNote(org: "Plorigo"),
                       "These are yours, not Plorigo's. API keys let your bots' Cloud tasks run without you. Anthropic and OpenAI bill you for them.")
        XCTAssertTrue(CloudText.accountsNote(org: "Plorigo", boat: true).hasSuffix("Anthropic and OpenAI bill you for them, and Boat bills you for tasks on your Boat."))
        XCTAssertEqual(CloudText.keyPage("openai")?.host, "platform.openai.com")
    }

    func testSignInWordsAndAnswers() throws {
        XCTAssertEqual(CloudText.signInName("claude_code"), "Claude")
        XCTAssertNil(CloudText.signInName("grok"), "only agents a key serves get a card")
        XCTAssertEqual(CloudText.program("codex"), "codex")
        XCTAssertEqual(CloudText.signInBody("claude_code"),
                       "Claude Code on this Cloud machine needs you to sign in. Your sign-in stays on this machine. Wain never sees or keeps it.")
        let states = try decode(#"[{"harness":"claude_code","way":null,"signingIn":false,"needed":true}]"#, as: [AgentSignIn].self)
        XCTAssertEqual(states.first?.needed, true)
        // No terminal means the agent is already signed in: the message goes.
        let started = try decode(#"{"terminal":null,"url":null}"#, as: SignInStarted.self)
        XCTAssertNil(started.terminal)
        let ended = try decode(#"{"harness":"claude_code","state":"signed_in","sessionId":"s1"}"#, as: SignInEnded.self)
        XCTAssertEqual(ended.state, "signed_in")
    }

    /// The signed-in line sits under its turn, as the lost-access line does.
    func testSignedInLine() throws {
        let events = try [("p", #"{"type":"user_message","text":"fix it"}"#), ("l", #"{"type":"agent_signed_in","harness":"claude_code"}"#)].map { id, payload in
            try decode(#"{"id":"\#(id)","sessionId":"s","ts":null,"subagent":null,"payload":\#(payload)}"#, as: AgentEvent.self)
        }
        guard case .agentSignedIn(let harness) = events[1].payload else { return XCTFail("not decoded") }
        XCTAssertEqual(harness, "claude_code")
        XCTAssertEqual(buildTurns(events, busy: false)[0].lead.map(\.id), ["l"])
    }
}
