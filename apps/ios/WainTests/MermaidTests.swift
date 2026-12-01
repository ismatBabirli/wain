import WebKit
import XCTest
@testable import Wain

/// The bundled mermaid, run the way a ```mermaid fence runs it: drawn at its own
/// size in both themes, and refused where it cannot parse, so the code stays up.
@MainActor
final class MermaidTests: XCTestCase {
    private let flow = "flowchart TD\n  A[Start] --> B{Ready?}\n  B -->|yes| C[Ship]\n  B -->|no| A"

    private func drawer() -> (MermaidDrawer, UIWindow) {
        let drawer = MermaidDrawer()
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 800))
        drawer.view.frame = CGRect(x: 0, y: 0, width: 360, height: 1)
        window.addSubview(drawer.view)
        window.isHidden = false
        return (drawer, window)
    }

    func testDrawsInBothThemes() async throws {
        let (drawer, window) = drawer()
        defer { window.isHidden = true }
        let light = try await drawer.draw(flow, dark: false)
        XCTAssertGreaterThan(light.width, 50)
        XCTAssertGreaterThan(light.height, light.width, "a top-down chart is taller than wide")
        let dark = try await drawer.draw(flow, dark: true)
        XCTAssertEqual(dark.width, light.width, accuracy: 1)
        XCTAssertEqual(dark.height, light.height, accuracy: 1)

        // Plorigo/chatale#231's diagram, which issue #109 was filed for.
        let sequence = """
        sequenceDiagram
            participant Settings as Settings or sign-in
            participant Main as MainActivity collector
            participant Inbox as StoryInbox
            participant API as GET v1 characters
            Settings->>Main: app language changes
            Main->>Inbox: languageChanged
            alt saved list in this language and no load running
                Inbox-->>Main: no fetch
            else saved in another language or a load in flight
                Inbox->>API: quiet fetch in new language
                API-->>Inbox: characters or failure
            end
            Note over Inbox,API: a loadLibrary answer for an older language is dropped by keepLibrary
        """
        let wide = try await drawer.draw(sequence, dark: false)
        XCTAssertGreaterThan(wide.width, 390, "four participants overflow a phone, so the block scrolls")
    }

    func testRefusesWhatItCannotDraw() async throws {
        let (drawer, window) = drawer()
        defer { window.isHidden = true }
        for broken in ["flowchart TD\n  A -->", "not a diagram", "mindmap\n  root\n    child"] {
            do {
                _ = try await drawer.draw(broken, dark: false)
                XCTFail("drew \(broken)")
            } catch is MermaidDrawer.Unparsed {}
        }
        // A refusal leaves the page able to draw the next one.
        _ = try await drawer.draw(flow, dark: false)
    }

    /// A label's HTML never runs, since a PR body is someone else's text.
    func testLabelsRunNoScript() async throws {
        let (drawer, window) = drawer()
        defer { window.isHidden = true }
        _ = try await drawer.draw("flowchart LR\n  A[\"<img src=x onerror='window.ran=1'>\"] --> B", dark: false)
        try await Task.sleep(for: .milliseconds(300))
        let ran = try await drawer.view.callAsyncJavaScript("return window.ran === undefined", contentWorld: .page)
        XCTAssertEqual(ran as? Bool, true)
    }

    /// A diagram's image is refused by the page's CSP rather than fetched.
    func testImagesFetchNothing() async throws {
        let (drawer, window) = drawer()
        defer { window.isHidden = true }
        _ = try await drawer.draw(flow, dark: false)
        _ = try await drawer.view.callAsyncJavaScript(
            "window.refused = []; document.addEventListener('securitypolicyviolation', e => refused.push(e.blockedURI)); return true",
            contentWorld: .page)
        // Mermaid refuses the diagram once its image can't load, so the fence stays code.
        do {
            _ = try await drawer.draw("flowchart TD\n  A@{ img: \"https://example.com/x.png\", label: \"pic\", pos: \"t\", w: 60, h: 60 }", dark: false)
        } catch is MermaidDrawer.Unparsed {}
        try await Task.sleep(for: .milliseconds(500))
        let refused = try await drawer.view.callAsyncJavaScript("return refused", contentWorld: .page) as? [String]
        XCTAssertEqual(refused, ["https://example.com/x.png"])
    }

    func testScaleStopsAtSevenTenths() {
        XCTAssertEqual(diagramScale(300, room: 360), 1)
        XCTAssertEqual(diagramScale(400, room: 360), 0.9, accuracy: 0.001)
        XCTAssertEqual(diagramScale(1000, room: 360), 0.7)
        XCTAssertEqual(diagramScale(0, room: 360), 1)
    }
}
