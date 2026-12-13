import Foundation
import Observation

/// A session's terminals (#271): real shells on the session's machine, held by
/// its server and shared with the desktop and the agent. The wire is
/// `terminal.rs`'s: `live_state.terminals` and `terminal_changed` say what every
/// client draws; output reaches only a connection that attached, as
/// `terminal_output` and `terminal_mark` from the byte offset it was sent up to.
/// The desktop's notes are `apps/desktop/docs/terminal.md`.

/// One terminal as every client draws it; `terminal.rs`'s `TerminalInfo`.
struct TerminalInfo: Decodable, Identifiable, Equatable {
    let id: String
    let sessionId: String
    let number: Int
    /// "Terminal", "Terminal 2", or the name it was given.
    let name: String
    var customName = false
    /// `user` or `agent`.
    var openedBy = "user"
    var cwd = ""
    var createdAt = ""
    var ended: Ended?
    var command: Running?
    var lastCommand: String?
    var lastExit: Int?
    var ports: [Int] = []
    /// `password` or `input`.
    var waiting: String?
    /// The agent's command waits on a password only the reader can type.
    var needsYou = false
    var agent: Activity?
    var stopPending = false
    var cols = 120
    var rows = 32
    var driver: Driver?
    /// Bytes written so far: where the next output starts.
    var end = 0
    /// A Cloud agent's own sign-in (#257): kept off disk and out of the agent's reach, and
    /// nothing of it goes into the chat.
    var isPrivate = false
    /// Routine agent work (#425): opened by the agent without `--visible` and never
    /// taken over here. Drawn like any other terminal today; the classification a
    /// later visibility change hides behind. Absent from an older server: shown.
    var background = false

    struct Ended: Decodable, Equatable {
        /// `exit` or `restart`.
        let reason: String
        var code: Int?
    }

    struct Running: Decodable, Equatable {
        let text: String
        /// `user` or `agent`.
        let by: String
        let since: String
    }

    struct Activity: Decodable, Equatable {
        /// `typing`, `running` or `waiting_for_user`.
        let state: String
        var command: String?
    }

    struct Driver: Decodable, Equatable {
        let client: String
        let label: String
    }

    enum CodingKeys: String, CodingKey {
        case id, sessionId, number, name, customName, openedBy, cwd, createdAt, ended, command, lastCommand, lastExit,
             ports, waiting, needsYou, agent, stopPending, cols, rows, driver, end, background
        case isPrivate = "private"
    }

    /// Lenient past the id: a field a newer server moves costs that field, never the terminal.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        sessionId = try c.decode(String.self, forKey: .sessionId)
        number = (try? c.decode(Int.self, forKey: .number)) ?? 1
        name = (try? c.decode(String.self, forKey: .name)) ?? "Terminal"
        customName = (try? c.decode(Bool.self, forKey: .customName)) ?? false
        openedBy = (try? c.decode(String.self, forKey: .openedBy)) ?? "user"
        cwd = (try? c.decode(String.self, forKey: .cwd)) ?? ""
        createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        ended = try? c.decodeIfPresent(Ended.self, forKey: .ended)
        command = try? c.decodeIfPresent(Running.self, forKey: .command)
        lastCommand = try? c.decodeIfPresent(String.self, forKey: .lastCommand)
        lastExit = try? c.decodeIfPresent(Int.self, forKey: .lastExit)
        ports = (try? c.decode([Int].self, forKey: .ports)) ?? []
        waiting = try? c.decodeIfPresent(String.self, forKey: .waiting)
        needsYou = (try? c.decode(Bool.self, forKey: .needsYou)) ?? false
        agent = try? c.decodeIfPresent(Activity.self, forKey: .agent)
        stopPending = (try? c.decode(Bool.self, forKey: .stopPending)) ?? false
        cols = (try? c.decode(Int.self, forKey: .cols)) ?? 120
        rows = (try? c.decode(Int.self, forKey: .rows)) ?? 32
        driver = try? c.decodeIfPresent(Driver.self, forKey: .driver)
        end = (try? c.decode(Int.self, forKey: .end)) ?? 0
        isPrivate = (try? c.decode(Bool.self, forKey: .isPrivate)) ?? false
        background = (try? c.decode(Bool.self, forKey: .background)) ?? false
    }

    var isEnded: Bool { ended != nil }
    var byAgent: Bool { openedBy == "agent" }

    /// What the top bar and a list row call it: a name it was given, else what
    /// runs or ran last, else "Terminal 2" — the board's "npm test", "zsh".
    var title: String {
        if customName { return name }
        return command?.text ?? lastCommand ?? name
    }

    /// The bar's left side, by what matters most: the reader asked for, the
    /// agent busy here, a command running, the last one failing, or nothing.
    func status(agentName: String, now: Date = Date()) -> TerminalStatus {
        if let ended {
            let why = ended.reason == "restart" ? "Ended when its server restarted" : "Ended"
            return TerminalStatus(kind: .ended, title: ended.code.map { "\(why) · code \($0)" } ?? why, detail: lastCommand)
        }
        if let agent {
            let verb = switch agent.state {
            case "typing": "is typing"
            case "waiting_for_user": "is waiting for you"
            default: "is running"
            }
            return TerminalStatus(kind: .agent, title: "\(agentName) \(verb)", detail: agent.command ?? command?.text)
        }
        if let command {
            let took = elapsed(since: command.since, now: now)
            let detail = took.map { "\(command.text) · \($0)" } ?? command.text
            return command.by == "agent"
                ? TerminalStatus(kind: .running, title: "\(agentName) started it", detail: detail)
                : TerminalStatus(kind: .running, title: took.map { "Running · \($0)" } ?? "Running", detail: command.text)
        }
        if let lastExit, lastExit != 0 {
            return TerminalStatus(kind: .failed, title: "Exited · code \(lastExit)", detail: lastCommand)
        }
        return TerminalStatus(kind: .idle, title: lastCommand == nil ? "Ready" : "Done", detail: lastCommand ?? shortPath(cwd))
    }

    /// A list row's second line: who started what, how it ended, or whose shell it is.
    func subtitle(agentName: String, now: Date = Date()) -> String {
        if needsYou { return "Needs you" }
        if ended != nil { return status(agentName: agentName, now: now).title }
        if let command {
            let who = command.by == "agent" ? "\(agentName) started it" : "Running"
            return elapsed(since: command.since, now: now).map { "\(who) · \($0)" } ?? who
        }
        if let lastExit, lastExit != 0 { return "Exited · code \(lastExit)" }
        return "\(byAgent ? agentName : "Yours") · \(shortPath(cwd))"
    }

    /// What VoiceOver and TalkBack read for a row: "npm run dev, running, port 5173".
    /// A background run that is not asking adds "read only" (#425).
    func spoken(agentName: String) -> String {
        var parts = [title]
        if needsYou { parts.append("needs you") }
        else if ended != nil { parts.append("ended") }
        else if command != nil { parts.append("running") }
        else if let lastExit, lastExit != 0 { parts.append("exited, code \(lastExit)") }
        if let port = ports.first { parts.append("port \(port)") }
        if byAgent { parts.append("opened by \(agentName)") }
        if background && !needsYou { parts.append("read only") }
        return parts.joined(separator: ", ")
    }

    /// A background run row's second line (#425): what state it is in, read only.
    var backgroundSubtitle: String {
        if needsYou { return "Needs you" }
        if command != nil && ended == nil { return "Running · read only" }
        if ended == nil && command == nil && lastExit == 0 { return "Passed" }
        return "Finished · clears soon"
    }
}

struct TerminalStatus: Equatable {
    enum Kind { case agent, running, failed, idle, ended }
    let kind: Kind
    let title: String
    let detail: String?
}

/// "12 min", "40 min", "2 h": how long a command has run, from its RFC 3339 start.
func elapsed(since: String, now: Date = Date()) -> String? {
    guard let start = parseStamp(since) else { return nil }
    let minutes = Int(now.timeIntervalSince(start) / 60)
    if minutes < 1 { return nil }
    if minutes < 60 { return "\(minutes) min" }
    return "\(minutes / 60) h"
}

private func parseStamp(_ s: String) -> Date? {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = f.date(from: s) { return d }
    f.formatOptions = [.withInternetDateTime]
    return f.date(from: s)
}

/// `/Users/ismat/wain/x` as `~/wain/x`, the way a shell prompt shows it.
func shortPath(_ path: String) -> String {
    let parts = path.split(separator: "/", omittingEmptySubsequences: false)
    // `/Users/<name>/…` or `/home/<name>/…`: whoever the machine's reader is.
    if parts.count >= 3, parts[0].isEmpty, ["Users", "home"].contains(parts[1]) {
        return (["~"] + parts.dropFirst(3)).joined(separator: "/")
    }
    return path
}

/// The Background terminals tile's words (#425): one that needs the reader
/// first — "1 needs you · sudo apt install ffmpeg" — else how many run read
/// only, else how many finished. `spoken` swaps the separator for VoiceOver:
/// "1 needs you, sudo apt install ffmpeg".
func backgroundSummary(_ list: [TerminalInfo], separator: String = " ·") -> String {
    if let first = list.first(where: \.needsYou) {
        return "\(list.filter(\.needsYou).count) needs you\(separator) \(first.title)"
    }
    let running = list.filter { $0.command != nil && $0.ended == nil }.count
    if running > 0 { return "\(running) running\(separator) read only" }
    return "\(list.count) finished\(separator) read only"
}

/// The reader's own terminals of a session's: shown, counted, and the only
/// ones the terminal button counts (#425).
func ownTerminals(_ list: [TerminalInfo]) -> [TerminalInfo] { list.filter { !$0.background } }

/// A session's background runs (#425), hidden behind Background terminals.
func backgroundTerminals(_ list: [TerminalInfo]) -> [TerminalInfo] { list.filter(\.background) }

/// The order the list draws them in: what needs the reader, then what runs, then the rest by number.
func sortedTerminals(_ list: [TerminalInfo]) -> [TerminalInfo] {
    list.sorted { a, b in
        func rank(_ t: TerminalInfo) -> Int { t.needsYou ? 0 : t.isEnded ? 3 : t.command != nil ? 1 : 2 }
        return (rank(a), a.number) < (rank(b), b.number)
    }
}

// MARK: Output

/// Where a terminal's output stands on this phone: the offset fed up to, so a
/// frame that repeats what an attach already replayed is fed once.
struct OutputCursor {
    var fed = 0

    /// The part of `data` (bytes `at..<end`) not fed yet, and moves past it.
    /// A gap — output this phone never got — feeds what came, as the desktop does.
    mutating func take(at: Int, end: Int, data: String) -> [UInt8] {
        guard end > fed else { return [] }
        let bytes = Array(data.utf8)
        let skip = max(0, min(bytes.count, fed - at))
        fed = end
        return Array(bytes[skip...])
    }
}

/// A paste that asks first, as the desktop does: more than one line, or a very long one.
func pasteNeedsAsk(_ text: String) -> Bool {
    text.trimmingCharacters(in: .newlines).contains("\n") || text.count > 1000
}

/// Add to chat (board 20): the draft with the selected lines quoted under it, fenced and named
/// by their terminal, as the desktop's `terminalQuote` writes them.
func addingQuote(to draft: String?, from name: String, _ text: String) -> String {
    let body = text.replacing(/\s+$/, with: "")
    let fence = text.contains("```") ? "````" : "```"
    let quote = "From \(name):\n\(fence)\n\(body)\n\(fence)\n"
    let before = (draft ?? "").replacing(/\s+$/, with: "")
    return before.isEmpty ? quote : "\(before)\n\n\(quote)"
}

/// The web address under column `col` of a terminal line, trailing punctuation left off.
func terminalLink(in line: String, at col: Int) -> String? {
    let chars = Array(line)
    guard col >= 0, col < chars.count else { return nil }
    let stops: Set<Character> = [" ", "\t", "\"", "'", "<", ">", "`", "(", ")", "[", "]", "{", "}"]
    var start = col, end = col
    guard !stops.contains(chars[col]) else { return nil }
    while start > 0, !stops.contains(chars[start - 1]) { start -= 1 }
    while end < chars.count - 1, !stops.contains(chars[end + 1]) { end += 1 }
    var word = String(chars[start...end])
    while let last = word.last, ".,;:!?".contains(last) { word.removeLast() }
    guard let r = word.range(of: "https?://", options: .regularExpression), r.lowerBound == word.startIndex,
          word.count > r.upperBound.utf16Offset(in: word) else { return nil }
    return word
}

// MARK: The extra keys

/// One key of the row above the keyboard (#271, F1). Ctrl and Alt stay down for
/// the next key; the arrows repeat while held.
enum ExtraKey: String, CaseIterable, Identifiable {
    case esc, tab, ctrl, alt, left, up, down, right, pipe, tilde, slash, dash, paste, shiftTab

    var id: String { rawValue }

    /// The ten the board draws, then three past the edge; Shift+Tab waits in
    /// Settings (decision 4).
    static let defaults: [ExtraKey] = [.esc, .tab, .ctrl, .alt, .left, .up, .down, .right, .pipe, .tilde, .slash, .dash, .paste]

    var label: String {
        switch self {
        case .esc: "esc"
        case .tab: "tab"
        case .ctrl: "ctrl"
        case .alt: "alt"
        case .left: "←"
        case .up: "↑"
        case .down: "↓"
        case .right: "→"
        case .pipe: "|"
        case .tilde: "~"
        case .slash: "/"
        case .dash: "-"
        case .paste: "paste"
        case .shiftTab: "⇧tab"
        }
    }

    /// What a screen reader says.
    var spoken: String {
        switch self {
        case .esc: "Escape"
        case .tab: "Tab"
        case .ctrl: "Control"
        case .alt: "Alt"
        case .left: "Left arrow"
        case .up: "Up arrow"
        case .down: "Down arrow"
        case .right: "Right arrow"
        case .pipe: "Vertical bar"
        case .tilde: "Tilde"
        case .slash: "Slash"
        case .dash: "Dash"
        case .paste: "Paste"
        case .shiftTab: "Shift Tab"
        }
    }

    var isModifier: Bool { self == .ctrl || self == .alt }
    var repeats: Bool { [.left, .up, .down, .right].contains(self) }

    /// The bytes a key sends. Arrows follow the application's cursor mode, the
    /// way vim and less ask for them; Ctrl, Alt and Paste send nothing themselves.
    func bytes(applicationCursor: Bool) -> [UInt8] {
        func arrow(_ c: UInt8) -> [UInt8] { applicationCursor ? [0x1b, 0x4f, c] : [0x1b, 0x5b, c] }
        switch self {
        case .esc: return [0x1b]
        case .tab: return [0x09]
        case .shiftTab: return [0x1b, 0x5b, 0x5a]
        case .up: return arrow(0x41)
        case .down: return arrow(0x42)
        case .right: return arrow(0x43)
        case .left: return arrow(0x44)
        case .pipe: return Array("|".utf8)
        case .tilde: return Array("~".utf8)
        case .slash: return Array("/".utf8)
        case .dash: return Array("-".utf8)
        case .ctrl, .alt, .paste: return []
        }
    }

    /// The row as kept in Settings, a comma list of the shown keys in order;
    /// a key this build does not know is dropped, a missing setting is the default.
    static func parse(_ saved: String) -> [ExtraKey] {
        if saved.isEmpty { return defaults }
        var seen = Set<ExtraKey>()
        return saved.split(separator: ",").compactMap { ExtraKey(rawValue: String($0)) }.filter { seen.insert($0).inserted }
    }

    static func save(_ keys: [ExtraKey]) -> String { keys.map(\.rawValue).joined(separator: ",") }
}

/// The key with Ctrl held: a letter or one of `@[\]^_ ` becomes its control code, anything else goes as typed.
func controlled(_ bytes: [UInt8]) -> [UInt8] {
    guard bytes.count == 1 else { return bytes }
    let b = bytes[0]
    switch b {
    case 0x61...0x7a: return [b - 0x60]          // a–z
    case 0x40...0x5f: return [b - 0x40]          // @, A–Z, [, \, ], ^, _
    case 0x20: return [0]                        // Ctrl-Space
    case 0x3f: return [0x7f]                     // Ctrl-?
    default: return bytes
    }
}

// MARK: Settings

/// Settings → Terminal, this phone's alone.
enum TerminalPrefs {
    /// Points, or 0 for "follow the phone's text size".
    static let fontKey = "terminal.fontSize"
    /// `block`, `bar` or `underline`.
    static let cursorKey = "terminal.cursor"
    static let blinkKey = "terminal.blink"
    static let keysKey = "terminal.extraKeys"
    /// This phone's id to the server, so it can tell which device drives a terminal.
    static let clientKey = "terminal.client"

    /// The size at the default text size; the board's 13 pt.
    static let base: Double = 13
    static let range: ClosedRange<Double> = 7...40
}

// MARK: The hub

/// What a terminal on screen is fed: the whole scrollback once on attach, then
/// output as it comes. Held weakly by the hub; the screen owns it.
@MainActor protocol TerminalFeed: AnyObject {
    /// Starts over: an attach replays the ring from `start`.
    func reset()
    func feed(_ bytes: [UInt8])
    func mark(_ mark: TerminalMark)
    /// The terminal closed for good on its server.
    func removed()
}

/// A place in the output the screen annotates: a line the agent typed, a Stop, a long command's exit.
struct TerminalMark: Decodable, Equatable {
    let seq: Int
    let at: Int
    /// `agent`, `stopped` or `exited`.
    let kind: String
    var command: String?
    var code: Int?
}

/// Every server's terminals, and the ones on screen here, attached.
@MainActor @Observable
final class TerminalHub {
    /// By server, then id: `live_state.terminals`, kept by `terminal_changed` and `terminal_removed`.
    private(set) var infos: [UUID: [String: TerminalInfo]] = [:]

    private struct Attached {
        weak var feed: TerminalFeed?
        var cursor = OutputCursor()
        var cols: Int
        var rows: Int
        /// An attach is in flight: output before its reply is the old attachment's.
        var pending = false
    }
    @ObservationIgnored private var attached: [String: Attached] = [:]
    @ObservationIgnored private weak var store: Store?

    func bind(_ store: Store) { self.store = store }

    /// A session's terminals in the list's order.
    func list(_ key: SessionKey) -> [TerminalInfo] {
        sortedTerminals((infos[key.server] ?? [:]).values.filter { $0.sessionId == key.id })
    }

    func info(_ server: UUID, _ id: String) -> TerminalInfo? { infos[server]?[id] }

    /// A terminal a command answered with, before its first `terminal_changed` lands.
    func adopt(_ server: UUID, _ t: TerminalInfo) { infos[server, default: [:]][t.id] = t }

    /// This phone, as the server tells devices apart: one id, kept.
    static var client: String {
        if let id = UserDefaults.standard.string(forKey: TerminalPrefs.clientKey) { return id }
        let id = UUID().uuidString.lowercased()
        UserDefaults.standard.set(id, forKey: TerminalPrefs.clientKey)
        return id
    }

    // MARK: Events

    func handle(_ server: UUID, _ name: String, _ data: Data, connection: Connection?) {
        let decoder = JSONDecoder()
        switch name {
        case "live_state":
            guard let live = try? decoder.decode(EventFrame<LiveTerminals>.self, from: data).payload,
                  let list = live.terminals else { return }
            infos[server] = Dictionary(list.compactMap(\.value).map { ($0.id, $0) }, uniquingKeysWith: { _, b in b })
            // Every connect opens with this: what was on screen attaches again and catches up.
            for (k, a) in attached where k.hasPrefix("\(server)/") {
                let id = String(k.dropFirst("\(server)/".count))
                if infos[server]?[id] == nil {
                    a.feed?.removed()
                    attached[k] = nil
                } else if let connection {
                    Task { await reattach(server, id, connection) }
                }
            }
        case "terminal_changed":
            guard let t = try? decoder.decode(EventFrame<TerminalInfo>.self, from: data).payload else { return }
            infos[server, default: [:]][t.id] = t
        case "terminal_removed":
            guard let r = try? decoder.decode(EventFrame<Removed>.self, from: data).payload else { return }
            infos[server]?[r.id] = nil
            attached.removeValue(forKey: "\(server)/\(r.id)")?.feed?.removed()
        case "terminal_output":
            guard let o = try? decoder.decode(EventFrame<Output>.self, from: data).payload else { return }
            output(server, o)
        case "terminal_mark":
            guard let m = try? decoder.decode(EventFrame<MarkFrame>.self, from: data).payload else { return }
            if let a = attached["\(server)/\(m.id)"], !a.pending { a.feed?.mark(m.mark) }
        case "terminal_reset":
            // Left behind the ring: attach again, which replays what is left.
            guard let r = try? decoder.decode(EventFrame<Removed>.self, from: data).payload, let connection else { return }
            Task { await reattach(server, r.id, connection) }
        default:
            break
        }
    }

    private func output(_ server: UUID, _ o: Output) {
        let k = "\(server)/\(o.id)"
        guard var a = attached[k], !a.pending, let feed = a.feed else { return }
        let bytes = a.cursor.take(at: o.at, end: o.end, data: o.data)
        attached[k] = a
        if !bytes.isEmpty { feed.feed(bytes) }
    }

    // MARK: Calls

    /// Puts `feed` on terminal `id` and replays its scrollback. `show` makes this
    /// phone the one whose size it takes: the reader opened it here.
    func attach(_ server: UUID, _ id: String, feed: TerminalFeed, cols: Int, rows: Int, show: Bool) async throws {
        guard let c = store?.connection(server) else { throw WainError("Not connected") }
        attached["\(server)/\(id)"] = Attached(feed: feed, cols: cols, rows: rows, pending: true)
        try await run(server, id, c, show: show)
    }

    private func reattach(_ server: UUID, _ id: String, _ c: Connection) async {
        let k = "\(server)/\(id)"
        guard attached[k]?.feed != nil else { return }
        attached[k]?.pending = true
        try? await run(server, id, c, show: false)
    }

    private func run(_ server: UUID, _ id: String, _ c: Connection, show: Bool) async throws {
        let k = "\(server)/\(id)"
        guard let a = attached[k] else { return }
        let reply: AttachReply
        do {
            reply = try await c.call("terminal_attach", [
                "id": .string(id), "cols": JSON(a.cols), "rows": JSON(a.rows), "show": .bool(show),
                "client": .string(Self.client), "label": .string(TerminalHub.label),
            ])
        } catch {
            attached[k]?.pending = false
            throw error
        }
        guard var now = attached[k], let feed = now.feed else { return }
        infos[server, default: [:]][id] = reply.info
        feed.reset()
        now.cursor = OutputCursor(fed: reply.start)
        for item in reply.items {
            if let mark = item.mark { feed.mark(mark); continue }
            guard let at = item.at, let end = item.end, let data = item.data else { continue }
            let bytes = now.cursor.take(at: at, end: end, data: data)
            if !bytes.isEmpty { feed.feed(bytes) }
        }
        now.pending = false
        attached[k] = now
    }

    func detach(_ server: UUID, _ id: String, feed: TerminalFeed) {
        let k = "\(server)/\(id)"
        guard attached[k]?.feed === feed else { return }
        attached[k] = nil
        store?.connection(server)?.send("terminal_detach", ["id": .string(id)])
    }

    /// The reader's keys, sent in the order typed; nothing while the link is down.
    @discardableResult
    func input(_ server: UUID, _ id: String, _ bytes: [UInt8]) -> Bool {
        guard store?.serverState[server] == .connected, let c = store?.connection(server) else { return false }
        c.send("terminal_input", ["id": .string(id), "data": .string(String(decoding: bytes, as: UTF8.self))])
        return true
    }

    func resize(_ server: UUID, _ id: String, cols: Int, rows: Int, claim: Bool = false) {
        let k = "\(server)/\(id)"
        attached[k]?.cols = cols
        attached[k]?.rows = rows
        store?.connection(server)?.send("terminal_resize", [
            "id": .string(id), "cols": JSON(cols), "rows": JSON(rows), "claim": .bool(claim),
        ])
    }

    func open(_ key: SessionKey, cols: Int, rows: Int) async throws -> TerminalInfo {
        guard let c = store?.connection(key.server) else { throw WainError("Not connected") }
        let t: TerminalInfo = try await c.call("terminal_open", ["sessionId": .string(key.id), "cols": JSON(cols), "rows": JSON(rows)])
        infos[key.server, default: [:]][t.id] = t
        return t
    }

    /// Ctrl-C, and on a second press a kill of what the command was made of.
    func stop(_ server: UUID, _ id: String) async throws {
        guard let c = store?.connection(server) else { throw WainError("Not connected") }
        let _: JSON = try await c.call("terminal_stop", ["id": .string(id)])
    }

    /// Ends it for every device; one already ended closes for good.
    func end(_ server: UUID, _ id: String) async throws {
        guard let c = store?.connection(server) else { throw WainError("Not connected") }
        let _: JSON = try await c.call("terminal_end", ["id": .string(id)])
    }

    func rename(_ server: UUID, _ id: String, to name: String?) async throws {
        guard let c = store?.connection(server) else { throw WainError("Not connected") }
        let _: JSON = try await c.call("terminal_rename", ["id": .string(id), "name": JSON(name)])
    }

    /// Take over a background run (#425): the reader's explicit move to their
    /// own terminals, which the agent then won't close. Flipped at once here;
    /// the server's `terminal_changed` says the same.
    func takeover(_ server: UUID, _ id: String) async throws {
        guard let c = store?.connection(server) else { throw WainError("Not connected") }
        let wasBackground = infos[server]?[id]?.background == true
        if var t = infos[server]?[id], t.background {
            t.background = false
            infos[server]?[id] = t
        }
        do {
            let _: JSON = try await c.call("terminal_takeover", ["id": .string(id)])
        } catch {
            // Rolled back: a failed Take over must not leave the run shown
            // as the reader's and swept as idle.
            if wasBackground, var t = infos[server]?[id] {
                t.background = true
                infos[server]?[id] = t
            }
            throw error
        }
    }

    /// What the desktop's strip says while this phone sets the size: "Typing on iPhone".
    static var label: String { sendingDevice == "ipad" ? "iPad" : "iPhone" }

    // MARK: Frames

    private struct LiveTerminals: Decodable { let terminals: [Lenient<TerminalInfo>]? }
    private struct Removed: Decodable { let id: String }
    private struct Output: Decodable { let id: String; let at: Int; let end: Int; let data: String }
    private struct MarkFrame: Decodable { let id: String; let mark: TerminalMark }
    private struct AttachReply: Decodable {
        let info: TerminalInfo
        let start: Int
        let items: [Item]
        struct Item: Decodable {
            let at: Int?
            let end: Int?
            let data: String?
            let mark: TerminalMark?
        }
    }
}
