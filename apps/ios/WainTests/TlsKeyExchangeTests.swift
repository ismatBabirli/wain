import XCTest

/// #457: the TLS under every socket here, `URLSession.shared`, offers the hybrid X25519MLKEM768
/// key exchange; iOS 26 turned it on for URLSession and Network.framework, and nothing in Wain
/// turns it off. Reaches the network, so it runs only when asked:
///
///     TEST_RUNNER_TLS_PROBE=1 [TEST_RUNNER_TLS_URLS=https://…,wss://…] xcodebuild test … \
///       -only-testing:WainTests/TlsKeyExchangeTests
///
/// `TLS_URLS` are scratch relays and servers, which log the group they got; trust their CA with
/// `xcrun simctl keychain <udid> add-root-cert ca.pem` first.
final class TlsKeyExchangeTests: XCTestCase {
    private let env = ProcessInfo.processInfo.environment

    override func setUpWithError() throws {
        try XCTSkipUnless(env["TLS_PROBE"] == "1", "reaches the network; set TLS_PROBE=1")
    }

    func testURLSessionGetsTheHybridGroup() async throws {
        guard #available(iOS 26, *) else { throw XCTSkip("iOS 26 is the first to offer it") }
        let url = URL(string: "https://pq.cloudflareresearch.com/cdn-cgi/trace")!
        let (data, _) = try await URLSession.shared.data(from: url)
        let trace = String(decoding: data, as: UTF8.self)
        XCTAssert(trace.split(separator: "\n").contains("kex=X25519MLKEM768"), trace)
    }

    /// The way the app reaches each: a plain request, or the WebSocket `Connection` opens.
    func testScratchEndpointsAnswer() async throws {
        let urls = (env["TLS_URLS"] ?? "").split(separator: ",").compactMap { URL(string: String($0)) }
        try XCTSkipIf(urls.isEmpty, "no TLS_URLS")
        for url in urls {
            if url.scheme == "wss" {
                let task = URLSession.shared.webSocketTask(with: url)
                task.resume()
                // No token, so the server's answer is its refusal: TLS and the upgrade both landed.
                try await task.send(.string(#"{"v":0,"token":""}"#))
                guard case .string(let refusal) = try await task.receive() else { return XCTFail("no refusal") }
                XCTAssert(refusal.contains("err"), refusal)
                task.cancel(with: .normalClosure, reason: nil)
            } else {
                let (_, response) = try await URLSession.shared.data(from: url)
                XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200, url.absoluteString)
            }
        }
    }
}
