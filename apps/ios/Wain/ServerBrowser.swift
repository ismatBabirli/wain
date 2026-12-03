import CoreGraphics
import Foundation
import Observation

/// A server session's own browser (#168): the headless Chromium its agent
/// drives on that server, watched as a stream of frames and driven by input
/// sent back. The wire is HEADLESS-PLAN.md's "The live view"; the desktop's
/// copy is `serverBrowser.ts`. Foundation alone: Wain Island compiles it too.
@MainActor @Observable
final class ServerBrowsers {
    /// Each session's tabs and driver, from `server_browser_tabs` and `live_state.browsers`.
    private(set) var lists: [SessionKey: ServerBrowserList] = [:]
    /// What the agent is doing in each session's browser, from `server_browser_driven`.
    private(set) var doing: [SessionKey: Doing] = [:]
    /// This phone's own drive per session: the id the take answered and what it
    /// took with, so a reconnect can take it back.
    private(set) var mine: [SessionKey: Drive] = [:]
    /// Servers whose sessions browse in their own Wain app right now (#210),
    /// from `live_state.appBrowser` and `app_browser`. Nothing here shows that
    /// browser: only the app on that machine does.
    private(set) var appHosted: Set<UUID> = []

    struct Doing: Equatable {
        let tab: Int?
        let sentence: String
        let at: Date
    }

    struct Drive: Equatable {
        let id: Int
        var tab: Int
        var metrics: Metrics
        /// The name it was taken under, so a retake keeps it.
        let device: String
    }

    /// A drive's stage: its size in CSS pixels, the screen's scale, and whether
    /// a page should lay out for a phone (`mobile`, which reads its viewport meta).
    struct Metrics: Equatable {
        var width: Int
        var height: Int
        var scale: Int
        var mobile = true

        var args: [String: JSON] {
            ["width": JSON(width), "height": JSON(height), "scale": JSON(scale), "mobile": .bool(mobile)]
        }
    }

    /// Painters by `server/session/tab`, one per page on screen.
    @ObservationIgnored private var painters: [String: (BrowserFrameHeader, Data) -> Void] = [:]

    func list(_ key: SessionKey) -> ServerBrowserList? { lists[key] }

    /// Whether this phone drives the session's browser.
    func drivingHere(_ key: SessionKey) -> Bool {
        guard let own = mine[key] else { return false }
        return lists[key]?.driver?.id == own.id
    }

    /// The agent's sentence for `tab`, or for any tab where it names none; nil while it rests.
    func doing(_ key: SessionKey, tab: Int?) -> String? {
        guard let d = doing[key] else { return nil }
        if let tab, let on = d.tab, on != tab { return nil }
        return d.sentence
    }

    // MARK: Events

    func handle(_ server: UUID, _ name: String, _ data: Data, connection: Connection?) {
        let decoder = JSONDecoder()
        switch name {
        case "server_browser_tabs":
            guard let p = try? decoder.decode(EventFrame<ServerBrowserList>.self, from: data).payload else { return }
            put(SessionKey(server: server, id: p.sessionId), p)
        case "app_browser":
            guard let p = try? decoder.decode(EventFrame<AppBrowser>.self, from: data).payload else { return }
            if p.on { appHosted.insert(server) } else { appHosted.remove(server) }
        case "live_state":
            guard let live = try? decoder.decode(EventFrame<LiveBrowsers>.self, from: data).payload else { return }
            if live.appBrowser == true { appHosted.insert(server) } else { appHosted.remove(server) }
            let fresh = live.browsers?.compactMap(\.value) ?? []
            let named = Set(fresh.map(\.sessionId))
            for key in lists.keys where key.server == server && !named.contains(key.id) { lists[key] = nil }
            for b in fresh { put(SessionKey(server: server, id: b.sessionId), b) }
            // A drive this phone held when the socket dropped is taken back, unless
            // another device took it meanwhile, which the list says by its id.
            for (key, own) in mine where key.server == server {
                if lists[key]?.driver?.id == own.id, let connection {
                    Task { try? await take(connection, key, tab: own.tab, metrics: own.metrics, device: own.device) }
                } else {
                    mine[key] = nil
                }
            }
        case "server_browser_driven":
            guard let d = try? decoder.decode(EventFrame<ServerBrowserDriven>.self, from: data).payload else { return }
            let key = SessionKey(server: server, id: d.sessionId)
            let held = doing[key]
            let sentence = d.verb.map { agentDoing[$0] ?? "using this tab" } ?? held?.sentence ?? "using this tab"
            let now = Date()
            doing[key] = Doing(tab: d.tab ?? held?.tab, sentence: sentence, at: now)
            // A run's last verb holds its sentence a moment; a verb that never ends is capped.
            Task { [weak self] in
                try? await Task.sleep(for: d.verb == nil ? .seconds(8) : .seconds(60))
                if self?.doing[key]?.at == now { self?.doing[key] = nil }
            }
        default:
            break
        }
    }

    private func put(_ key: SessionKey, _ list: ServerBrowserList) {
        lists[key] = list
        if let own = mine[key], list.driver?.id != own.id { mine[key] = nil }
    }

    /// Only the field this file reads; `LiveState` holds the rest.
    private struct LiveBrowsers: Decodable {
        let browsers: [Lenient<ServerBrowserList>]?
        let appBrowser: Bool?
    }

    private struct AppBrowser: Decodable {
        let on: Bool
    }

    // MARK: Frames

    /// Every frame off `server`'s socket: drawn by the page watching its tab,
    /// then acked, so the server sends that tab's next one only once this one is up.
    func frame(_ server: UUID, _ data: Data, connection: Connection?) {
        guard let (header, jpeg) = parseBrowserFrame(data) else { return }
        painters["\(server)/\(header.sessionId)/\(header.tab)"]?(header, jpeg)
        connection?.ack(header.seq)
    }

    /// Draws the tab's frames as they come; the answer stops it.
    func onFrame(_ key: SessionKey, tab: Int, _ paint: @escaping (BrowserFrameHeader, Data) -> Void) -> () -> Void {
        let id = "\(key.server)/\(key.id)/\(tab)"
        painters[id] = paint
        return { [weak self] in self?.painters[id] = nil }
    }

    // MARK: Commands

    func watch(_ c: Connection, _ key: SessionKey, tab: Int, maxWidth: Int, maxHeight: Int, quality: Int) async throws {
        let _: JSON = try await c.call("server_browser_watch", [
            "sessionId": .string(key.id), "tab": JSON(tab),
            "maxWidth": JSON(maxWidth), "maxHeight": JSON(maxHeight), "quality": JSON(quality),
        ])
    }

    func unwatch(_ c: Connection, _ key: SessionKey, tab: Int) async {
        let _: JSON? = try? await c.call("server_browser_unwatch", ["sessionId": .string(key.id), "tab": JSON(tab)])
    }

    /// Takes the browser for this phone: the agent's next verb waits from here.
    func take(_ c: Connection, _ key: SessionKey, tab: Int, metrics: Metrics, device: String) async throws {
        struct Taken: Decodable { let driver: Int }
        let taken: Taken = try await c.call("server_browser_take", [
            "sessionId": .string(key.id), "tab": JSON(tab), "device": .string(device),
        ].merging(metrics.args) { a, _ in a })
        mine[key] = Drive(id: taken.driver, tab: tab, metrics: metrics, device: device)
        // The list saying so is on its way; drawn as driving from the answer.
        if let held = lists[key] {
            lists[key] = ServerBrowserList(sessionId: held.sessionId, tabs: held.tabs, agentTab: held.agentTab,
                                           driver: .init(id: taken.driver, device: device, connected: true))
        }
    }

    /// Hands the browser back; answers how many cookies the server keeps.
    @discardableResult
    func done(_ c: Connection, _ key: SessionKey) async throws -> Int {
        struct Kept: Decodable { let kept: Int }
        let kept: Kept = try await c.call("server_browser_done", ["sessionId": .string(key.id)])
        mine[key] = nil
        if let held = lists[key] {
            lists[key] = ServerBrowserList(sessionId: held.sessionId, tabs: held.tabs, agentTab: held.agentTab, driver: nil)
        }
        return kept.kept
    }

    func resize(_ c: Connection, _ key: SessionKey, tab: Int, metrics: Metrics) async {
        mine[key]?.tab = tab
        mine[key]?.metrics = metrics
        let _: JSON? = try? await c.call("server_browser_resize",
            ["sessionId": .string(key.id), "tab": JSON(tab)].merging(metrics.args) { a, _ in a })
    }

    func input(_ c: Connection, _ key: SessionKey, tab: Int, _ events: [BrowserInput]) async throws {
        let _: JSON = try await c.call("server_browser_input", [
            "sessionId": .string(key.id), "tab": JSON(tab), "events": .array(events.map(\.json)),
        ])
    }

    /// Whether the page's focused element takes text, which raises the keyboard.
    func editable(_ c: Connection, _ key: SessionKey, tab: Int) async -> Bool {
        struct Selection: Decodable { let editable: Bool }
        let s: Selection? = try? await c.call("server_browser_selection", ["sessionId": .string(key.id), "tab": JSON(tab)])
        return s?.editable ?? false
    }

    func open(_ c: Connection, _ key: SessionKey, site: String) async throws -> Int {
        struct Opened: Decodable { let tab: Int }
        let opened: Opened = try await c.call("server_browser_open", ["sessionId": .string(key.id), "url": .string(site)],
                                              timeout: .seconds(90))
        return opened.tab
    }

    /// Takes the browser for a login card (#168; desktop `takeForLogin`): the agent's own tab
    /// on `site` first, else any tab on it, else `url` opened fresh. Answers the tab.
    func takeForLogin(_ c: Connection, _ key: SessionKey, site: String, url: String, metrics: Metrics, device: String) async throws -> Int {
        let held = lists[key]
        let onSite = { (t: ServerBrowserList.Tab) in Self.site(of: t.url) == site }
        let found = held?.tabs.first { $0.id == held?.agentTab && onSite($0) } ?? held?.tabs.first(where: onSite)
        let tab = if let found { found.id } else { try await open(c, key, site: url) }
        try await take(c, key, tab: tab, metrics: metrics, device: device)
        return tab
    }

    /// A page's site as a login card names it: the host without `www.`, as the server reads it.
    static func site(of url: String) -> String {
        let host = URLComponents(string: url)?.host ?? ""
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }

    func answerDialog(_ c: Connection, _ key: SessionKey, tab: Int, accept: Bool, text: String?) async {
        let _: JSON? = try? await c.call("server_browser_dialog", [
            "sessionId": .string(key.id), "tab": JSON(tab), "accept": .bool(accept), "text": text.map(JSON.string) ?? .null,
        ])
    }
}

/// One input event as `server_browser_input` takes it: CSS pixels, CDP's
/// modifier bits. A phone sends taps, swipes and its keyboard.
enum BrowserInput: Equatable {
    case mouse(action: String, x: Double, y: Double, button: String?, buttons: Int, clickCount: Int)
    case wheel(x: Double, y: Double, deltaX: Double, deltaY: Double)
    /// A key with `text` types it as a keyboard does; Enter's `\r` is the server's.
    case key(action: String, key: String, code: String, keyCode: Int, text: String?)
    case text(String)

    var json: JSON {
        switch self {
        case let .mouse(action, x, y, button, buttons, clickCount):
            var o: [String: JSON] = ["type": "mouse", "action": .string(action), "x": .number(x), "y": .number(y),
                                     "buttons": JSON(buttons), "clickCount": JSON(clickCount), "modifiers": 0]
            if let button { o["button"] = .string(button) }
            return .object(o)
        case let .wheel(x, y, deltaX, deltaY):
            return .object(["type": "wheel", "x": .number(x), "y": .number(y),
                            "deltaX": .number(deltaX), "deltaY": .number(deltaY), "modifiers": 0])
        case let .key(action, key, code, keyCode, text):
            var o: [String: JSON] = ["type": "key", "action": .string(action), "key": .string(key), "code": .string(code),
                                     "keyCode": JSON(keyCode), "modifiers": 0]
            if let text { o["text"] = .string(text) }
            return .object(o)
        case let .text(text):
            return .object(["type": "text", "text": .string(text)])
        }
    }

    /// A tap where it lands: a press and a release.
    static func tap(x: Double, y: Double) -> [BrowserInput] {
        [.mouse(action: "down", x: x, y: y, button: "left", buttons: 1, clickCount: 1),
         .mouse(action: "up", x: x, y: y, button: "left", buttons: 0, clickCount: 1)]
    }

    /// The soft keyboard's text as the page wants it. Return is a key, so a form
    /// submits; one plain character is a key carrying its text, so a code box that
    /// jumps to its next digit on keydown still does; anything longer, a paste or
    /// a character no key types, is text.
    static func typed(_ text: String) -> [BrowserInput] {
        if text == "\n" || text == "\r" { return press("Enter", code: "Enter", keyCode: 13, text: "\r") }
        guard text.unicodeScalars.count == 1, let c = text.unicodeScalars.first, c.isASCII, c.value >= 32, c.value < 127
        else { return [.text(text)] }
        let upper = text.uppercased()
        let code: String, keyCode: Int
        if ("a"..."z").contains(c) || ("A"..."Z").contains(c) {
            (code, keyCode) = ("Key" + upper, Int(upper.unicodeScalars.first!.value))
        } else if ("0"..."9").contains(c) {
            (code, keyCode) = ("Digit" + text, Int(c.value))
        } else if c == " " {
            (code, keyCode) = ("Space", 32)
        } else {
            (code, keyCode) = ("", 0)
        }
        return press(text, code: code, keyCode: keyCode, text: text)
    }

    static let backspace = press("Backspace", code: "Backspace", keyCode: 8, text: nil)

    private static func press(_ key: String, code: String, keyCode: Int, text: String?) -> [BrowserInput] {
        [.key(action: "down", key: key, code: code, keyCode: keyCode, text: text),
         .key(action: "up", key: key, code: code, keyCode: keyCode, text: nil)]
    }

    /// Two wheels in a row are one: a swipe sends faster than a slow link answers.
    static func coalesce(_ queue: inout [BrowserInput], _ next: BrowserInput) {
        if case let .wheel(_, _, dx, dy) = next, case let .wheel(x, y, wx, wy)? = queue.last {
            queue[queue.count - 1] = .wheel(x: x, y: y, deltaX: wx + dx, deltaY: wy + dy)
        } else {
            queue.append(next)
        }
    }
}

/// A point on the drawn frame as CSS pixels in the page's viewport: the
/// desktop's `toPage`. `rect` is where the frame is drawn, in the same space as `point`.
func pagePoint(_ point: CGPoint, in rect: CGRect, _ meta: BrowserFrameHeader.Metadata) -> CGPoint {
    let scale = meta.pageScaleFactor.flatMap { $0 > 0 ? $0 : nil } ?? 1
    let x = (point.x - rect.minX) / rect.width * meta.deviceWidth
    let y = (point.y - rect.minY) / rect.height * meta.deviceHeight - (meta.offsetTop ?? 0)
    return CGPoint(x: x / scale, y: y / scale)
}

/// What a page draws while a server's browser is not ready yet (#169).
enum BrowserSetup: Equatable {
    case settingUp(percent: Int)
    /// `reason` is `disk`, `network`, `unsupported` or `other`.
    case failed(reason: String, host: String?)

    /// A server's `server_browser_setup` answer for its browser, read leniently:
    /// nil once it is ready, while nothing fetches, and for a shape this build cannot spell.
    init?(_ browser: JSON?) {
        guard case .object(let b)? = browser else { return nil }
        switch b["state"] {
        case .string("setting_up"):
            var percent = 0.0
            if case .number(let n)? = b["percent"], n.isFinite { percent = n }
            self = .settingUp(percent: Int(min(99, max(0, percent.rounded()))))
        case .string("failed"):
            var reason = "other"
            if case .string(let r)? = b["reason"], ["disk", "network", "unsupported"].contains(r) { reason = r }
            var host: String?
            if case .string(let h)? = b["host"], !h.isEmpty { host = h }
            self = .failed(reason: reason, host: host)
        default:
            return nil
        }
    }

    /// No Retry where the machine itself is the reason.
    var retries: Bool { if case .failed("unsupported", _) = self { false } else { true } }

    /// The reason in a sentence, under "<name> couldn't set up its browser".
    var because: String? {
        guard case let .failed(reason, host) = self else { return nil }
        switch reason {
        case "disk": return "Its disk is full."
        case "network": return host.map { "It couldn't reach \($0)." } ?? "It couldn't reach its download server."
        case "unsupported": return "This server's system isn't supported yet."
        default: return "Something went wrong while setting up."
        }
    }

    /// Said under an unsupported system, which machines are.
    static let platforms = "The server browser runs on Linux and macOS (x86_64, arm64) and Windows (x86_64)."
}

/// The agent's verb as a sentence after "Agent is": the desktop's `DOING`.
let agentDoing: [String: String] = [
    "open": "opening a page", "back": "going back", "forward": "going forward", "reload": "reloading the page",
    "close": "closing the tab", "tabs": "listing tabs", "tab_new": "opening a tab", "tab_switch": "switching tabs",
    "tab_close": "closing a tab", "snapshot": "reading the page", "click": "clicking", "dbl_click": "double-clicking",
    "focus": "focusing a field", "hover": "hovering", "type": "typing", "fill": "filling a field",
    "press": "pressing a key", "check": "ticking a box", "uncheck": "unticking a box", "select": "picking an option",
    "scroll": "scrolling", "scroll_into_view": "scrolling", "get": "reading the page", "is": "reading the page",
    "wait": "waiting on the page", "screenshot": "taking a screenshot", "eval": "running a script",
    "console": "reading the console", "errors": "reading the page's errors", "set_viewport": "resizing the page",
    "set_device": "resizing the page", "zoom": "zooming", "record_start": "recording", "record_stop": "saving a recording",
]

/// The address without its scheme, `www.` or a bare root's slash, what a reader types.
func bareURL(_ url: String) -> String {
    var s = url
    for prefix in ["https://", "http://"] where s.hasPrefix(prefix) { s.removeFirst(prefix.count) }
    if s.hasPrefix("www.") { s.removeFirst(4) }
    if s.hasSuffix("/"), s.firstIndex(of: "/") == s.index(before: s.endIndex) { s.removeLast() }
    return s
}

/// The line the browser shows where Google refused the server's browser (#209):
/// a task on a Mac signs in. `mac` is a Mac among the machines, as they are
/// listed; its name never breaks at a hyphen. The desktop's is `googleRefusedLine`.
func googleRefusedLine(server: String, mac: String?) -> String {
    let place = mac.map { $0.replacingOccurrences(of: "-", with: "\u{2011}") } ?? "a Mac"
    return "Google won't sign you in on \(server). Use a task on \(place) instead."
}
