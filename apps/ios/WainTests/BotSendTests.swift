import XCTest
@testable import Wain

/// #68: a send is read past its options, wherever clap lets them sit.
final class BotSendTests: XCTestCase {
    private func sends(_ cmd: String) -> [String] {
        sentMessages(cmd, unquoted(cmd)).map { "\($0.target) \($0.bot)" }
    }

    func testReadsASendPastItsOptionsWhereverTheySit() {
        for cmd in [
            #"wain session send abc12345 "hi there""#,
            #"wain send abc12345 "hi there""#,
            #"wain session send --machine vps abc12345 "hi there""#,
            #"wain session send --machine=vps abc12345 "hi there""#,
            #"wain session send abc12345 --machine vps "hi there""#,
            #"wain session send abc12345 "hi there" --machine vps"#,
            #"wain --machine vps session send abc12345 "hi there""#,
            #"wain session --machine=vps send abc12345 "hi there""#,
            #"wain --machine "my vps" send abc12345 "hi there""#,
            #"wain session send --machine="my vps" abc12345 "hi there""#,
            "wain session send --machine vps \\\n  abc12345 \"hi there\"",
            #"wain session send -- abc12345 "hi there""#,
            #"wain session send abc12345 -- --ask"#,
        ] {
            XCTAssertEqual(sends(cmd), ["abc12345 false"], cmd)
        }
    }

    func testReadsABotSendPastAsk() {
        for cmd in [
            #"wain bot send Ops "how goes""#,
            #"wain bot send --ask Ops "how goes""#,
            #"wain bot send Ops --ask "how goes""#,
            #"wain bot send --machine vps --ask Ops "how goes""#,
            #"wain --machine vps bot send Ops --ask "how goes""#,
        ] {
            XCTAssertEqual(sends(cmd), ["Ops true"], cmd)
        }
    }

    func testSendsNothingWithoutATargetAndMessage() {
        for cmd in [
            "wain session send --machine vps",
            #"wain session send --machine abc12345 "hi""#,
            #"wain session send --help abc12345 "hi""#,
            "wain session send abc12345\nls",
            #"for id in a b; do wain session send "$id" "hi"; done"#,
            #"echo "wain session send abc12345 hi""#,
        ] {
            XCTAssertEqual(sends(cmd), [], cmd)
        }
    }

    func testReadsEverySendInOneCommand() {
        XCTAssertEqual(
            sends("wain session send --machine vps abc12345 hi; wain session send --machine vps bbbb2222 yo"),
            ["abc12345 false", "bbbb2222 false"])
    }

    func testDrawsASendToATaskOnAnotherMachine() throws {
        let id = "01a1d052-e620-74d4-8ef2-aa9965929e13"
        let events = try [
            #"{"type":"tool_call_started","callId":"c","name":"Bash","toolType":"shell","input":{"command":"wain session send --machine vps \#(id) \"ship it\""},"title":null}"#,
            #"{"type":"tool_call_completed","callId":"c","result":{"text":"Delivered.","isError":false}}"#,
        ].enumerated().map { i, payload in
            try JSONDecoder().decode(AgentEvent.self, from: Data(#"{"id":"\#(i)","sessionId":"s","ts":null,"subagent":null,"payload":\#(payload)}"#.utf8))
        }
        let sent = botItems(events).compactMap { item -> String? in
            if case .sent(_, let target, _) = item { return target }
            return nil
        }
        XCTAssertEqual(sent, [id])
    }
}
