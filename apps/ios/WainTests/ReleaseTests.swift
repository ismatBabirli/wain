import XCTest
@testable import Wain

/// When a server is offered an update, mirroring `servers.rs`'s `behind`.
final class ReleaseTests: XCTestCase {
    func testBehind() {
        XCTAssertTrue(Releases.behind("0.13.10", "0.13.12"), "numeric, not lexical")
        XCTAssertFalse(Releases.behind("0.13.12", "0.13.12"))
        XCTAssertFalse(Releases.behind("0.14.0", "0.13.12"), "ahead is not behind")
        XCTAssertTrue(Releases.behind("0.12.0-beta.10", "0.12.0"), "a beta sorts below its own release")
        XCTAssertFalse(Releases.behind("0.13.0-beta.1", "0.12.0"))
    }

    /// R2's files where both answer, and GitHub is not asked.
    func testReadsR2First() async {
        let r2: [String: String] = [
            "https://downloads.wainhq.com/cli/stable.json": #"{"version":"0.21.0"}"#,
            "https://downloads.wainhq.com/updates/stable.json": #"{"version":"0.37.0","platforms":{}}"#,
        ]
        let found = await Releases.read { url in
            XCTAssertNotEqual(url, Releases.github, "GitHub asked with R2 answering")
            return r2[url.absoluteString].map { Data($0.utf8) }
        }
        XCTAssertEqual(found?.cli, "0.21.0")
        XCTAssertEqual(found?.app, "0.37.0")
    }

    /// One R2 file missing, as before the first stable release that writes it:
    /// GitHub's newest stable tags instead, betas left out.
    func testFallsBackToGitHub() async {
        let github = #"[{"tag_name":"cli-v0.20.1-beta.2"},{"tag_name":"cli-v0.20.0"},{"tag_name":"v0.36.0"},{"tag_name":"v0.9.0"}]"#
        let found = await Releases.read { url in
            switch url {
            case Releases.cliFile: return Data(#"{"version":"0.21.0"}"#.utf8)
            case Releases.github: return Data(github.utf8)
            default: return nil
            }
        }
        XCTAssertEqual(found?.cli, "0.20.0")
        XCTAssertEqual(found?.app, "0.36.0")
        let nothing = await Releases.read { _ in nil }
        XCTAssertNil(nothing, "nothing read keeps the last reading")
    }
}
