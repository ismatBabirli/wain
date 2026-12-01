import SwiftUI
import WebKit

/// A ```mermaid fence drawn as its diagram, in a web view sized to the picture.
/// The code block until the diagram is drawn, and for good where mermaid cannot
/// parse it, as GitHub does. The web view is made only once the block comes within
/// a screen of view, so a page of diagrams parses mermaid for the ones read.
struct MermaidBlock: View {
    let code: String

    @Environment(\.colorScheme) private var scheme
    @State private var drawer: MermaidDrawer?
    @State private var size: CGSize?
    @State private var broken: Bool
    /// The well's width inside its padding.
    @State private var room: CGFloat = 0

    init(code: String) {
        self.code = code
        // A diagram drawn before opens at its size, rather than as code first.
        _size = State(initialValue: MermaidDrawer.sizes[code])
        _broken = State(initialValue: MermaidDrawer.broken.contains(code))
    }

    var body: some View {
        if broken {
            CodeWell(code: code, lang: "mermaid")
        } else {
            ZStack(alignment: .topLeading) {
                if size == nil { CodeWell(code: code, lang: "mermaid") }
                // A size drawn before holds the diagram's room until its web view is made.
                if drawer != nil || size != nil { diagram }
            }
            .onGeometryChange(for: Bool.self) { proxy in
                guard let seen = proxy.bounds(of: .scrollView) else { return true }
                return seen.insetBy(dx: 0, dy: -seen.height).intersects(CGRect(origin: .zero, size: proxy.size))
            } action: { near in
                if near, drawer == nil { drawer = MermaidDrawer() }
            }
        }
    }

    private var diagram: some View {
        let scale = size.map { diagramScale($0.width, room: room) } ?? 1
        let shown = size.map { CGSize(width: $0.width * scale, height: $0.height * scale) }
            // Mermaid lays the first draw out at the reader's width, as GitHub's frame does on a phone.
            ?? CGSize(width: max(room, 320), height: 1)
        return ScrollView(.horizontal) {
            Group {
                if let drawer {
                    MermaidHost(view: drawer.view).task(id: scheme) { await draw(drawer) }
                } else {
                    Color.clear
                }
            }
            .frame(width: shown.width, height: shown.height)
            .frame(minWidth: room)
            .padding(.horizontal, Theme.Space.s)
            .padding(.vertical, Theme.Space.l)
        }
        .scrollIndicators(.never)
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { room = max($0 - 2 * Theme.Space.s, 0) }
        .well()
        .opacity(size == nil ? 0 : 1)
        .accessibilityElement(children: .ignore)
        .accessibilityHidden(size == nil)
        .accessibilityLabel("Diagram")
        .accessibilityValue(code)
        .accessibilityIdentifier("mermaid.diagram")
    }

    private func draw(_ drawer: MermaidDrawer) async {
        do {
            let drawn = try await drawer.draw(code, dark: scheme == .dark)
            guard !Task.isCancelled else { return }
            MermaidDrawer.remember(code, drawn)
            size = drawn
        } catch is MermaidDrawer.Unparsed {
            MermaidDrawer.broken.insert(code)
            broken = true
            self.drawer = nil
        } catch {}
    }
}

/// How far a diagram `natural` wide shrinks into `room`: to fit, but never below
/// 0.7 of its own size, past which it scrolls sideways — fitting a wide sequence
/// diagram to a phone took its text to 7pt. The desktop's floor (`MIN_SCALE`).
func diagramScale(_ natural: CGFloat, room: CGFloat) -> CGFloat {
    guard natural > 0, room > 0 else { return 1 }
    return min(1, max(0.7, room / natural))
}

private struct MermaidHost: UIViewRepresentable {
    let view: WKWebView
    func makeUIView(context: Context) -> WKWebView { view }
    func updateUIView(_ view: WKWebView, context: Context) {}
}

/// One diagram's web view, running mermaid's tiny build (12.3.0, the desktop's
/// version: every diagram but mindmap and architecture, and no KaTeX, at half the
/// full build's size), bundled as `mermaid.tiny.js`. The page is a string with no
/// file or network access, and nothing in it can be touched.
@MainActor
final class MermaidDrawer: NSObject, WKNavigationDelegate {
    /// Mermaid could not parse the source, or drew nothing.
    struct Unparsed: Error {}

    /// Drawn sizes by source, so a block made again opens at its size.
    static var sizes: [String: CGSize] = [:]
    static var broken: Set<String> = []

    static func remember(_ code: String, _ size: CGSize) {
        // shortcut: dropped whole when full; an LRU if a long transcript reopens slowly.
        if sizes.count > 64 { sizes.removeAll() }
        sizes[code] = size
    }

    let view: WKWebView
    private var loaded = false
    private var waiting: [CheckedContinuation<Void, Never>] = []
    private var last: (code: String, dark: Bool)?

    override init() {
        let config = WKWebViewConfiguration()
        if let script = Self.script { config.userContentController.addUserScript(script) }
        view = WKWebView(frame: .zero, configuration: config)
        super.init()
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        view.scrollView.isScrollEnabled = false
        view.isUserInteractionEnabled = false
        view.navigationDelegate = self
        view.loadHTMLString(Self.page, baseURL: nil)
    }

    /// Draws `code` in mermaid's light or dark theme, keeping the last picture up
    /// until the new one is ready, and answers the diagram's own size in points.
    func draw(_ code: String, dark: Bool) async throws -> CGSize {
        last = (code, dark)
        if !loaded { await withCheckedContinuation { waiting.append($0) } }
        let answer: Any?
        do {
            answer = try await view.callAsyncJavaScript("return await draw(code, dark)",
                                                        arguments: ["code": code, "dark": dark], contentWorld: .page)
        } catch let e as WKError where e.code == .javaScriptExceptionOccurred {
            // A page without mermaid, `draw` undefined; mermaid's own refusals answer `{}`.
            throw Unparsed()
        }
        guard let d = answer as? [String: Any], let w = d["w"] as? Double, let h = d["h"] as? Double, w > 0, h > 0 else {
            throw Unparsed()
        }
        return CGSize(width: w, height: h)
    }

    private func ready() {
        waiting.forEach { $0.resume() }
        waiting = []
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loaded = true
        ready()
    }

    // A failed load answers the waiting draws, which then fail and leave the code up.
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { ready() }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { ready() }

    // iOS takes a backgrounded app's web content back, which left a blank box where the diagram was.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loaded = false
        webView.loadHTMLString(Self.page, baseURL: nil)
        if let last { Task { _ = try? await draw(last.code, dark: last.dark) } }
    }

    // Only the page's own load; a diagram is someone else's text and never navigates.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        action.request.url?.scheme == "about" ? .allow : .cancel
    }

    // The CSP keeps a diagram's images (`A@{ img: … }`, an <img> in a label) from fetching,
    // as Android's page does; mermaid itself runs as a user script, which CSP never blocks.
    private static let page = """
    <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
    <style>html{-webkit-text-size-adjust:100%}html,body{margin:0;background:transparent}svg{display:block}</style>
    <div id="diagram"></div>
    """

    /// `strict` escapes HTML in labels and drops click handlers, since a PR body is
    /// someone else's text. Mermaid's config is global, so draws run one at a time
    /// and the last one asked for is what stays up.
    private static let shim = #"""
    ;var queue = Promise.resolve(), drawn = 0;
    function draw(code, dark) {
      var next = queue.then(async function () {
        mermaid.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true,
          theme: dark ? "dark" : "default", fontFamily: "-apple-system, sans-serif", sequence: { wrap: true } });
        var out = await mermaid.render("wain-mermaid-" + drawn++, code);
        var box = document.getElementById("diagram");
        box.innerHTML = out.svg;
        var svg = box.querySelector("svg"), view = svg.viewBox.baseVal;
        var w = view && view.width ? view.width : svg.getBoundingClientRect().width;
        var h = view && view.height ? view.height : svg.getBoundingClientRect().height;
        // Fills the web view, which Swift sizes to the diagram scaled to fit.
        svg.setAttribute("width", "100%");
        svg.removeAttribute("height");
        svg.style.maxWidth = "none";
        return { w: w, h: h };
      });
      queue = next.catch(function () {});
      // A refusal answers no size. Mermaid sometimes rejects with a bare event (an image
      // the CSP refused), which WebKit cannot hand back to Swift as an error.
      return next.catch(function () { return {}; });
    }
    """#

    private static let script: WKUserScript? = {
        guard let url = Bundle.main.url(forResource: "mermaid.tiny", withExtension: "js"),
              let js = try? String(contentsOf: url, encoding: .utf8) else { return nil }
        return WKUserScript(source: js + shim, injectionTime: .atDocumentEnd, forMainFrameOnly: true)
    }()
}
