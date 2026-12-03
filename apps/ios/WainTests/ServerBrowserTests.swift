import XCTest
@testable import Wain

/// The server browser's wire on the phone (#168): frames in, input out, setup read.
final class ServerBrowserTests: XCTestCase {
    private func frame(_ header: String, jpeg: [UInt8]) -> Data {
        let h = Array(header.utf8)
        let n = UInt32(h.count).bigEndian
        return Data([0xFE]) + withUnsafeBytes(of: n) { Data($0) } + Data(h) + Data(jpeg)
    }

    func testParsesAFrameHeaderAndKeepsTheJpegWhole() throws {
        let data = frame(#"{"sessionId":"s1","tab":3,"seq":7,"metadata":{"deviceWidth":390,"deviceHeight":700,"pageScaleFactor":1,"offsetTop":0,"scrollOffsetX":0}}"#,
                         jpeg: [0xFF, 0xD8, 0xFF, 0xD9])
        let (header, jpeg) = try XCTUnwrap(parseBrowserFrame(data))
        XCTAssertEqual(header.sessionId, "s1")
        XCTAssertEqual(header.tab, 3)
        XCTAssertEqual(header.seq, 7)
        XCTAssertEqual(header.metadata.deviceWidth, 390)
        XCTAssertEqual(Array(jpeg), [0xFF, 0xD8, 0xFF, 0xD9])
    }

    func testParsesAFrameSlicedOutOfALargerBuffer() throws {
        // URLSession can hand over a slice whose indices do not start at zero.
        let whole = Data([1, 2, 3]) + frame(#"{"sessionId":"s","tab":1,"seq":1,"metadata":{"deviceWidth":1,"deviceHeight":1}}"#, jpeg: [9])
        let slice = whole[3...]
        XCTAssertEqual(try XCTUnwrap(parseBrowserFrame(slice)).jpeg, Data([9]))
    }

    func testRefusesWhatIsNotAFrame() {
        XCTAssertNil(parseBrowserFrame(Data([0x7B, 0, 0, 0, 1])))
        XCTAssertNil(parseBrowserFrame(Data([0xFE, 0, 0, 0])))
        // A length running past the end.
        XCTAssertNil(parseBrowserFrame(Data([0xFE, 0, 0, 0, 50, 0x7B])))
    }

    func testOneLetterIsAKeyCarryingItsText() {
        XCTAssertEqual(BrowserInput.typed("a"), [
            .key(action: "down", key: "a", code: "KeyA", keyCode: 65, text: "a"),
            .key(action: "up", key: "a", code: "KeyA", keyCode: 65, text: nil),
        ])
        XCTAssertEqual(BrowserInput.typed("7").first, .key(action: "down", key: "7", code: "Digit7", keyCode: 55, text: "7"))
        XCTAssertEqual(BrowserInput.typed(" ").first, .key(action: "down", key: " ", code: "Space", keyCode: 32, text: " "))
        XCTAssertEqual(BrowserInput.typed("@").first, .key(action: "down", key: "@", code: "", keyCode: 0, text: "@"))
    }

    func testReturnSubmitsAndLongerTextIsInserted() {
        XCTAssertEqual(BrowserInput.typed("\n").first, .key(action: "down", key: "Enter", code: "Enter", keyCode: 13, text: "\r"))
        XCTAssertEqual(BrowserInput.typed("hunter2"), [.text("hunter2")])
        XCTAssertEqual(BrowserInput.typed("é"), [.text("é")])
        XCTAssertEqual(BrowserInput.typed("👍"), [.text("👍")])
    }

    func testInputEncodesAsTheServerReadsIt() {
        let tap = BrowserInput.tap(x: 10, y: 20).map(\.json)
        XCTAssertEqual(tap.first?["type"]?.string, "mouse")
        XCTAssertEqual(tap.first?["action"]?.string, "down")
        XCTAssertEqual(tap.first?["button"]?.string, "left")
        XCTAssertEqual(tap.last?["action"]?.string, "up")
        XCTAssertEqual(BrowserInput.text("x").json, .object(["type": "text", "text": "x"]))
        XCTAssertNil(BrowserInput.backspace.last?.json["text"])
    }

    func testWheelsInARowCoalesce() {
        var queue: [BrowserInput] = []
        BrowserInput.coalesce(&queue, .wheel(x: 1, y: 1, deltaX: 0, deltaY: 10))
        BrowserInput.coalesce(&queue, .wheel(x: 5, y: 5, deltaX: 2, deltaY: 15))
        XCTAssertEqual(queue, [.wheel(x: 1, y: 1, deltaX: 2, deltaY: 25)])
        BrowserInput.coalesce(&queue, .text("a"))
        BrowserInput.coalesce(&queue, .wheel(x: 0, y: 0, deltaX: 0, deltaY: 1))
        XCTAssertEqual(queue.count, 3)
    }

    func testMapsAPointOnTheDrawnFrameIntoThePage() {
        let meta = BrowserFrameHeader.Metadata(deviceWidth: 780, deviceHeight: 1400, pageScaleFactor: 2, offsetTop: 0)
        let p = pagePoint(CGPoint(x: 195, y: 350), in: CGRect(x: 0, y: 0, width: 390, height: 700), meta)
        XCTAssertEqual(p, CGPoint(x: 195, y: 350))
        let offset = pagePoint(CGPoint(x: 10, y: 110), in: CGRect(x: 10, y: 10, width: 390, height: 700),
                               .init(deviceWidth: 390, deviceHeight: 700, pageScaleFactor: nil, offsetTop: nil))
        XCTAssertEqual(offset, CGPoint(x: 0, y: 100))
    }

    private func setup(_ json: String) throws -> BrowserSetup? {
        BrowserSetup(try JSONDecoder().decode(JSON.self, from: Data(json.utf8)))
    }

    func testReadsTheSetupState() throws {
        XCTAssertEqual(try setup(#"{"state":"setting_up","percent":41.6}"#), .settingUp(percent: 42))
        XCTAssertEqual(try setup(#"{"state":"setting_up","percent":100}"#), .settingUp(percent: 99))
        XCTAssertNil(try setup(#"{"state":"ready"}"#))
        XCTAssertNil(try setup(#"{"state":"absent"}"#))
        XCTAssertNil(try setup(#"{"state":"something_new"}"#))

        let network = try setup(#"{"state":"failed","reason":"network","host":"cdn.playwright.dev"}"#)
        XCTAssertEqual(network?.because, "It couldn't reach cdn.playwright.dev.")
        XCTAssertEqual(network?.retries, true)
        XCTAssertEqual(try setup(#"{"state":"failed","reason":"disk"}"#)?.because, "Its disk is full.")
        XCTAssertEqual(try setup(#"{"state":"failed","reason":"gremlins","detail":"x"}"#),
                       .failed(reason: "other", host: nil))
        let unsupported = try setup(#"{"state":"failed","reason":"unsupported"}"#)
        XCTAssertEqual(unsupported?.retries, false)
        XCTAssertEqual(unsupported?.because, "This server's system isn't supported yet.")
    }

    func testReadsTheTabsListAnOlderShapeIncluded() throws {
        let list = try JSONDecoder().decode(ServerBrowserList.self, from: Data(#"""
        {"sessionId":"s","tabs":[{"id":1,"url":"https://linear.app/login","title":"Log in","loading":false,"discarded":false,"opener":null},
         {"id":2,"url":"about:blank","title":""}],"agentTab":1,"driver":{"id":4,"device":"Ismat's Mac","connected":true}}
        """#.utf8))
        XCTAssertEqual(list.tabs.map(\.id), [1, 2])
        XCTAssertEqual(list.driver?.device, "Ismat's Mac")
        XCTAssertEqual(bareURL(list.tabs[0].url), "linear.app/login")
        XCTAssertEqual(bareURL("http://localhost:8765/"), "localhost:8765")
        XCTAssertEqual(bareURL("https://www.example.com/a/"), "example.com/a/")
        XCTAssertNil(list.tabs[0].googleRefused)
    }

    func testReadsGoogleRefusingATab() throws {
        let list = try JSONDecoder().decode(ServerBrowserList.self, from: Data(#"""
        {"sessionId":"s","tabs":[{"id":1,"url":"https://accounts.google.com/v3/signin/rejected","title":"Couldn't sign you in","googleRefused":true}]}
        """#.utf8))
        XCTAssertEqual(list.tabs[0].googleRefused, true)
    }

    func testPointsTheReaderAtAMacByTheNameMachinesLists() {
        XCTAssertEqual(googleRefusedLine(server: "worker-ai", mac: "Ismats-MacBook-Pro"),
                       "Google won't sign you in on worker-ai. Use a task on Ismats\u{2011}MacBook\u{2011}Pro instead.")
        XCTAssertEqual(googleRefusedLine(server: "worker-ai", mac: nil),
                       "Google won't sign you in on worker-ai. Use a task on a Mac instead.")
    }
}
