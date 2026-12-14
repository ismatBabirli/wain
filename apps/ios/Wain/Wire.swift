import Foundation

/// The device `send_msg` names to the agent beside the reader's prompt. This file
/// is compiled into Wain Island too, which is the only macOS build of it.
#if os(macOS)
let sendingDevice = "island"
#else
/// Read off the model identifier rather than `UIDevice`, which is main-actor
/// only and absent from the island's build.
let sendingDevice: String = {
    var size = 0
    sysctlbyname("hw.machine", nil, &size, nil, 0)
    var machine = [CChar](repeating: 0, count: max(size, 1))
    sysctlbyname("hw.machine", &machine, &size, nil, 0)
    // A simulator reports the Mac's architecture there and names the device it plays here.
    let model = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] ?? String(cString: machine)
    return model.hasPrefix("iPad") ? "ipad" : "iphone"
}()
#endif

/// This device's wall clock with its UTC offset, as `send_msg`'s `sentAt`: a bot
/// is told the reader's own time, not its server's.
func sentAt() -> JSON {
    let format = ISO8601DateFormatter()
    format.timeZone = .current
    return .string(format.string(from: Date()))
}

/// Any JSON value. Tool inputs are free-form, and call arguments go out as these.
enum JSON: Codable, Hashable {
    case null, bool(Bool), number(Double), string(String), array([JSON]), object([String: JSON])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSON].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSON].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        // Whole numbers go out as integers: serde refuses `1.0` for a `u32`.
        case .number(let n) where n == n.rounded() && abs(n) < 1e15: try c.encode(Int(n))
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    subscript(key: String) -> JSON? {
        if case .object(let o) = self { return o[key] }
        return nil
    }

    var string: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    /// For an error reply, which is usually a sentence and occasionally an object.
    var message: String {
        if case .string(let s) = self { return s }
        let data = (try? JSONEncoder().encode(self)) ?? Data()
        return String(decoding: data, as: UTF8.self)
    }
}

extension JSON: ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral,
    ExpressibleByNilLiteral, ExpressibleByArrayLiteral {
    init(stringLiteral value: String) { self = .string(value) }
    init(booleanLiteral value: Bool) { self = .bool(value) }
    init(integerLiteral value: Int) { self = .number(Double(value)) }
    init(nilLiteral: ()) { self = .null }
    init(arrayLiteral elements: JSON...) { self = .array(elements) }
    init(_ s: String?) { self = s.map(JSON.string) ?? .null }
    init(_ n: Int?) { self = n.map { .number(Double($0)) } ?? .null }
}

struct WainError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

/// A key for decoding by name, so a payload reads `c.decode(String.self, forKey: "text")`.
struct Key: CodingKey, ExpressibleByStringLiteral {
    let stringValue: String
    init(stringValue: String) { self.stringValue = stringValue }
    init(stringLiteral value: String) { stringValue = value }
    var intValue: Int? { nil }
    init?(intValue: Int) { nil }
}

// MARK: Frames

struct Call: Encodable {
    let id: Int
    let cmd: String
    let args: [String: JSON]
}

/// What every incoming frame is read as first, to route it.
struct Head: Decodable {
    let id: Int?
    let event: String?
    let err: JSON?
}

/// `{"id":n,"ok":…}` or `{"id":n,"err":…}`. A rejected call throws its own sentence.
struct Reply<T: Decodable>: Decodable {
    let ok: T

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        if let err = try c.decodeIfPresent(JSON.self, forKey: "err") { throw WainError(err.message) }
        ok = try c.decode(T.self, forKey: "ok")
    }
}

struct EventFrame<T: Decodable>: Decodable {
    let payload: T
}

// MARK: Sessions

/// Made once: a formatter per call was the list's costliest line, every row's
/// time and every aside check building two.
private let fractionalDates: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
}()
private let plainDates = ISO8601DateFormatter()
/// Even shared, a parse cost about 0.5ms, and the list re-sorts every session's
/// stamps on each redraw: 300 of them were half of a 350ms hang at launch.
private let parsedDates = NSCache<NSString, NSDate>()

func parseDate(_ s: String) -> Date? {
    if let hit = parsedDates.object(forKey: s as NSString) { return hit as Date }
    guard let d = fractionalDates.date(from: s) ?? plainDates.date(from: s) else { return nil }
    parsedDates.setObject(d as NSDate, forKey: s as NSString)
    return d
}

/// How long ago, as the sidebar says it: now, 4m, 1h, 3d.
func shortAge(_ date: Date, now: Date = .now) -> String {
    let s = Int(now.timeIntervalSince(date))
    return s < 60 ? "now" : s < 3600 ? "\(s / 60)m" : s < 86400 ? "\(s / 3600)h" : "\(s / 86400)d"
}

/// The server's first frame: what it can do and what it runs.
struct Welcome: Decodable {
    let dictation: Bool?
    /// The crate version: the app's own on a Mac.
    let version: String?
    /// The CLI release a `wain-serve` shipped in; none on a local build or a Mac.
    let release: String?
    let dev: Bool?
    /// A hash of the server's token, so the same machine reached two ways is one (`serverId`).
    let identity: String?
    /// The public address the server currently serves at, where Remote access has attached one (#423).
    let remoteAddress: String?
    /// Wain.app's own server, not a `wain-serve`. Absent before #137, when `dictation` alone said so.
    let app: Bool?
    /// Its sessions' browsers can be watched and driven (#168); absent from a server to update.
    let liveBrowser: Int?
    /// Its bots can be assigned to a space, absent on older servers.
    let botSpaces: Int?
    /// `get_integrations` names the Linear workspace and an issue link may open on the issue screen (#191).
    let issueLinks: Int?
    /// `gh` signs in in the desktop app's own dialog (`gh_sign_in_*`, #530), so the Issues tab tells its reader to finish there; absent, it keeps the older copy-the-command fallback.
    let githubSignIn: Int?
    /// It makes a bot from a template (`create_template_bot`, #192); absent from a server to update.
    var botTemplates: Int? = nil
    /// It decides every alert and keeps the reader's switches and chats' own settings (#224):
    /// `notify_state`, `set_notify_toggles`, `set_chat_notify`, followed on `notify_changed`.
    var alerts: Int? = nil
    /// Its sessions have terminals, reached over the `terminal_*` commands (#270, #271).
    var terminals: Int? = nil

    /// The desktop app's server, whose `gh` and keys are the reader's: a `wain-serve` with a model says `dictation` too.
    var isApp: Bool { app ?? (dictation == true) }

    /// Wain on a Mac, whose server follows the app's own updates.
    var macApp: Bool { isApp && release == nil && dev != true }
}

struct CodexApproval: Codable, Hashable {
    let review: Bool?
    let effective: String?
    let reviewing: Bool
    let reason: String?
    let notice: Bool
}

struct CodexApprovalOptions: Decodable {
    let effective: String?
    let reviewing: Bool
    let reason: String?
    let autoAllowed: Bool
    let manualAllowed: Bool
    let legacyHost: Bool?

    static func unavailable(_ message: String) -> Self {
        let legacy = message == "unknown command codex_approval_options"
        return Self(effective: legacy ? "auto" : nil, reviewing: false,
                    reason: legacy ? "Update Wain on this host to check whether Codex can review approvals." : message,
                    autoAllowed: legacy, manualAllowed: legacy, legacyHost: legacy)
    }

    static func keepsLegacyAuto(_ choice: Bool?, error message: String) -> Bool {
        choice == false && message == "unknown command set_codex_approval"
    }

    func allows(_ mode: String) -> Bool {
        switch mode {
        case "approveForMe": reviewing
        case "auto": effective != nil && autoAllowed
        case "manual": effective != nil && manualAllowed
        default: true
        }
    }

    func reviewForStart(mode: String, requested: JSON?) throws -> JSON? {
        let permitted = requested == .bool(true) ? effective != nil : allows(mode)
        guard permitted else {
            throw WainError(reason ?? "This host has no confirmed workspace permission mode.")
        }
        return legacyHost == true ? nil : requested
    }
}

/// One index entry. Fields the phone does not read are left undecoded, so a
/// newer server adding some costs nothing.
struct SessionItem: Codable, Hashable {
    let sessionId: String
    /// Moves with `agent_switched` (#1414).
    var harness: String
    let cwd: String
    let projectPath: String
    var title: String
    let model: String
    let effort: String?
    let permissionMode: String
    var codexApproval: CodexApproval? = nil
    let fast: Bool?
    var status: String
    var modified: String
    var finished: Bool? = nil
    var archived: Bool?
    let branch: String?
    let worktreeName: String?
    let worktreeRemoved: Bool?
    let hidden: Bool?
    var pinned: Bool?
    /// Set aside by the reader: started, not wanted now.
    var aside: Bool?
    /// Put to sleep by the reader (#396): agent, terminals and the processes
    /// it started are stopped, the conversation kept. Absent from an older
    /// server, which reads as awake.
    let sleeping: Bool?
    let parentSessionId: String?
    let created: String?
    /// A bot task's one line to the reader, written by its bot (`wain session need`).
    let need: Need?
    /// The nearest live session above a bot's sub-task while the task that started it is settled or deleted.
    let adoptedBy: String?
    /// The routine this session is one run of: it sits in its bot's folder but is never the chat or a task.
    let routineRun: String?
    /// A lazy fork the CLI has not carried out yet: it has run no turn, so there is nothing to mark unread.
    let forkFrom: String?
    /// When the server sends `continue` after a usage limit resets, RFC3339; cleared by any send.
    let continueAt: String?
    /// The reader cancelled that continue, kept so it can be turned back on.
    let continueOff: Bool?
    /// A server restart cut the turn off, and `continueAt` is its resume rather than a usage limit's.
    let cut: Cut?
    /// Pull requests the reader put away from this session's view (#376).
    /// The branch still carries them; only what the session shows is filtered.
    var dismissedPrs: [DismissedPr]? = nil

    var busy: Bool { status == "in_progress" }
    var project: String { (projectPath as NSString).lastPathComponent }
}

/// One Set aside or Archive held by a server for a session whose own server
/// is down (#1050), as `held_session_flags` spells it. The holder's machine
/// id names its servers in its own listing, a namespace this phone cannot
/// compare against its own ids, so the scope is the session and its
/// generation, read off a paired connection only.
struct HeldFlag: Codable, Hashable {
    let machine: String
    let sessionId: String
    let created: String?
    let aside: Bool?
    let pinned: Bool?
    let archived: Bool?
    let removeWorktree: Bool?
    let end: HeldEnd?
    let at: String

    struct HeldEnd: Codable, Hashable {
        let created: String
        let delete: Bool
    }

    /// The session generation this flag can change, when the holder knew it.
    var generation: String? { end?.created ?? created }
}

extension SessionItem {
    /// This row with a queued flag drawn over it, or nil where the flag
    /// deletes the row. A flag naming no generation settles nothing: only a
    /// flag for this generation, or a generationless set-aside, draws.
    func overlayingHeld(_ flags: [HeldFlag]) -> SessionItem? {
        let mine = flags.filter { $0.sessionId == sessionId }
        guard let held = mine.first(where: { $0.generation == created })
            ?? mine.first(where: { $0.generation == nil && $0.archived == nil && $0.removeWorktree != true })
        else { return self }
        if held.end?.delete == true { return nil }
        var item = self
        if let aside = held.aside { item.aside = aside }
        if let pinned = held.pinned { item.pinned = pinned }
        if let archived = held.archived { item.archived = archived }
        // Bringing back restarts the reader's clock, which the server does with `modified`.
        if held.aside == false, held.at > modified { item.modified = held.at }
        return item
    }
}

/// What a sleep or a wake answered (#396). Every field optional: the item is
/// the row's next reading either way, and a server answering less still
/// replaced nothing rather than failing the row.
struct SleepOutcome: Codable {
    let sessionId: String?
    let sleeping: Bool?
    /// One line per thing sleep stopped, for the reader to see.
    let stopped: [String]?
    /// What stands in sleep's way on an unconfirmed ask (#396): the client
    /// explains these and repeats the ask with `blockedToken`, or stops nothing.
    let blocked: [String]?
    /// The shown blockers' fingerprint: work changed since the ask mismatches.
    let blockedToken: String?
    let item: SessionItem?
}

/// A restart's cut on an index entry; only that there was one is read.
struct Cut: Codable, Hashable {
    let at: String
}

/// A bot task's need: drawn only while written after the task last moved.
struct Need: Codable, Hashable {
    let text: String
    let at: String
}

/// A bot, as `list_bots` answers it. Its chat is any session whose `cwd` is `path`.
struct Bot: Codable, Hashable {
    let id: String
    let name: String
    let path: String
    /// Absent for a bot made before there was a pick, which draws the face its id seeds.
    let avatar: BotAvatar?
    /// Marks Wain Bot, whose chat opens on a greeting before it has a session.
    var welcome: String? = nil
    /// That greeting as the server words it now: the welcome, then the
    /// question for the user's name while no bot knows it. Absent from an older server.
    var greeting: [String]? = nil
    /// Its place in the list, set by dragging it in the desktop sidebar; absent while unplaced.
    var order: Int? = nil
    var space: String? = nil

    /// All Spaces includes unassigned bots. A selected space needs an exact match.
    func isInSpace(_ scope: String) -> Bool { scope.isEmpty || space == scope }
    /// When it was made, which picks the machine New bot's templates go to; absent from a server before it said.
    var created: String? = nil
    /// The template it was made from (#192), as `wain bot new --template` names it.
    var template: String? = nil
    /// Its Auto merge switch (#295); absent where its agent takes no such permission, or from an older server.
    var autoMerge: Bool? = nil
}

/// `bot_previews`' answer per chat: its row's line, worded by the server ("You: …", "Reacted 👍 to …", or the newest reply), and how many replies came since the reader last wrote.
struct BotPreview: Codable, Hashable {
    let text: String?
    let replies: Int
    /// `text` is one plain line already, drawn as it is; absent from a server that sends the raw reply.
    let plain: Bool?
}

/// One branch's pull request, as `pr_marks` answers it. Only `OPEN` and
/// `MERGED` are asked for; `checksState` is `RUNNING`, `FAILING` or `CLEAR`.
struct PrMark: Codable, Hashable {
    let number: Int
    let headRefName: String
    let isDraft: Bool
    let state: String
    let checksState: String
    var url: String? = nil
    /// `MERGEABLE`, `CONFLICTING` or `UNKNOWN`; absent from an older server.
    var mergeable: String? = nil
    var mergeStateStatus: String? = nil
    var reviewDecision: String? = nil
    /// What the pull requests page draws on the row, asked for with `listing: true`.
    var listing: PrListing? = nil
}

/// An open pull request as the pull requests page lists it.
struct PrListing: Codable, Hashable {
    let title: String
    let author: String
    let authorAvatar: String?
    let updatedAt: String
    let additions: Int
    let deletions: Int
    let commentCount: Int
    /// The head lives in a fork: no task here can match it by name or push to it.
    let isCrossRepository: Bool
    let viewerDidAuthor: Bool
    let reviewRequested: Bool
}

struct Snapshot: Decodable {
    let events: [AgentEvent]
    let olderBefore: Int?
}

struct LiveState: Decodable {
    let asks: [AgentEvent]
    let tasks: [AgentEvent]
    /// Every non-empty queue; absent from a server that predates `queue_changed`.
    let queued: [QueueChanged]?
    /// Every session left only serving; absent from a server that predates `session_serving`.
    let serving: [ServingEvent]?
    /// Null until the app first reads a sandbox's timer.
    let boat: [BoatAlert]?
    /// Every bot's "Waiting on you" card on this server; absent from a server
    /// that predates #1259, whose cards the phone judges itself.
    let stalls: [Lenient<BotStalls>]?
    /// Each agent's newest usage reading on this server; absent from an older one.
    let usage: [Lenient<UsageReading>]?
    /// Open secret cards, apart from `asks`: logged, so no turn ending strands them.
    /// Absent from a server that predates them.
    let secrets: [AgentEvent]?
    /// Open login cards, the same way (#168).
    let logins: [AgentEvent]?
}

/// `usage_changed`: the server's whole list again, whenever one reading moves.
struct UsageChanged: Decodable {
    let usage: [Lenient<UsageReading>]
}

/// One agent's rate-limit windows as its server last heard them (#26's contract).
/// Only `harness`, `at` and `windows` are sure to be there.
struct UsageReading: Decodable, Hashable {
    struct Window: Decodable, Hashable {
        /// `five_hour`, `weekly`, else `other`.
        let kind: String
        /// 0 to 100. Absent from Claude's older `rejected` line, which sends the reset alone.
        let usedPercent: Double?
        let resetsAt: String?
        let minutes: Int?
    }
    let harness: String
    let plan: String?
    let limited: Bool?
    /// Claude's `overageStatus` as sent.
    let overage: String?
    let usingOverage: Bool?
    let at: String
    let windows: [Window]

    enum CodingKeys: String, CodingKey { case harness, plan, limited, overage, usingOverage, at, windows }

    init(harness: String, plan: String? = nil, limited: Bool? = nil, overage: String? = nil, usingOverage: Bool? = nil,
         at: String, windows: [Window]) {
        (self.harness, self.plan, self.limited, self.overage, self.usingOverage, self.at, self.windows)
            = (harness, plan, limited, overage, usingOverage, at, windows)
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        harness = try c.decode(String.self, forKey: .harness)
        plan = try? c.decode(String.self, forKey: .plan)
        limited = try? c.decode(Bool.self, forKey: .limited)
        overage = try? c.decode(String.self, forKey: .overage)
        usingOverage = try? c.decode(Bool.self, forKey: .usingOverage)
        at = (try? c.decode(String.self, forKey: .at)) ?? ""
        // A window that fails alone costs itself, not the reading.
        windows = ((try? c.decode([Lenient<Window>].self, forKey: .windows)) ?? []).compactMap(\.value)
    }
}

/// One entry that may fail alone, so a bad one costs itself and not its list.
struct Lenient<T: Decodable>: Decodable {
    let value: T?
    init(from decoder: Decoder) { value = try? T(from: decoder) }
}

/// One bot's "Waiting on you" card as its server judged it (#1259): `bot_stalls`
/// answers every bot's, `bot_stalls_changed` carries one, `live_state` all of them.
/// The server reads the same rules the desktop did, so every client draws the same rows.
struct BotStalls: Decodable, Hashable {
    let botId: String
    let chatId: String
    let rows: [StallRow]
    /// The bot's tasks, set-aside ones left out.
    let tasks: Int
    /// The tasks the server judged; the rest, on machines too old to send it
    /// their facts, the phone judges itself.
    let judged: [String]

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        botId = try c.decode(String.self, forKey: "botId")
        chatId = try c.decode(String.self, forKey: "chatId")
        rows = ((try? c.decode([Lenient<StallRow>].self, forKey: "rows")) ?? []).compactMap(\.value)
        tasks = (try? c.decode(Int.self, forKey: "tasks")) ?? 0
        judged = (try? c.decode([String].self, forKey: "judged")) ?? []
    }
}

/// A card row, oldest stall first. `key` is what a dismissal stores.
struct StallRow: Decodable, Hashable {
    let key: String
    /// `waiting` or `ready`.
    let kind: String
    /// A ready PR GitHub is working out again after a merge: drawn, not mergeable.
    let checking: Bool
    /// Unix ms.
    let since: Double
    /// The bot's line for the reader, written since the task last moved.
    let need: String?
    let pr: PrMark?
    /// The task as its own server indexes it.
    let item: SessionItem
    /// The machine a task started with `--machine` runs on; none for the bot's own server.
    let machine: String?
    /// Its machine did not answer: nothing to open, merged through GitHub by `repo`.
    let offline: Bool
    /// `owner/name`, for merging through the bot's server a task the phone cannot reach.
    let repo: String?
}

/// A boat sandbox about to auto-stop. The Mac app reads the timers and tells
/// its own server, so only the island ever hears one.
struct BoatAlert: Decodable, Hashable {
    /// The app's id for the machine, which `extend_boat` takes.
    let server: String
    let name: String
    let stopsAt: String?

    /// "boat-wain stops in 03:12", for the panel's one line.
    var sentence: String { "\(name) stops in \(countdown)" }

    /// "03:12" left.
    var countdown: String {
        let seconds = max(0, Int(secondsLeft ?? 0))
        return String(format: "%02d:%02d", seconds / 60, seconds % 60)
    }

    /// The last two minutes, which the pill draws red as the app's card does.
    var urgent: Bool { (secondsLeft ?? .infinity) <= 120 }

    private var secondsLeft: Double? {
        guard let stopsAt, let at = Self.parse(stopsAt) else { return nil }
        return at.timeIntervalSinceNow
    }

    private static func parse(_ text: String) -> Date? {
        let plain = ISO8601DateFormatter()
        if let at = plain.date(from: text) { return at }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: text)
    }
}

/// What `share_machines` answers and `machines_shared` carries: the machines a
/// server lets this phone reach through it (#847). None while it shares none.
struct Sharing: Decodable {
    struct Machine: Decodable {
        let id: String
        let name: String
        /// The Wain Cloud machine this is (#256), by its `cloud_machines` id: a task's own, never offline.
        var cloud: String? = nil
        /// A bot's own Cloud machine (#258): drawn as that bot's, never offered for a task.
        var bot: Bool? = nil
    }
    let on: Bool
    let machines: [Machine]
}

struct BoatAlerts: Decodable {
    let alerts: [BoatAlert]
}

/// A session's whole queue, sent each time it moves.
struct QueueChanged: Decodable {
    let sessionId: String
    let queued: [Queued]
}

/// `session_serving`: the ports a session's background shells serve, where
/// that is all its background work is. Empty once it is not.
struct ServingEvent: Decodable {
    let sessionId: String
    let ports: [Int]
}

struct StatusEvent: Decodable {
    let sessionId: String
    let status: String
    let modified: String?
    let finished: Bool?
}

struct TitleEvent: Decodable {
    let sessionId: String
    let title: String
}

/// `session_deleted`: another client deleted a session.
struct DeletedEvent: Decodable {
    let sessionId: String
}

// MARK: Server browser (#168)

/// A session's own browser on its server: `server_browser_tabs` the event, the
/// command's answer, and each of `live_state.browsers`. HEADLESS-PLAN.md's "The live view".
struct ServerBrowserList: Decodable, Hashable {
    struct Tab: Decodable, Hashable, Identifiable {
        let id: Int
        let url: String
        let title: String
        let loading: Bool?
        /// The tab a popup came from.
        let opener: Int?
        /// A page's `alert`, `confirm`, `prompt` or leave-page, held for the reader driving it.
        let dialog: PageDialog?
        /// The drive here is on, or ended on, Google's refusal page (#209), until the next take.
        let googleRefused: Bool?
    }
    struct PageDialog: Decodable, Hashable {
        /// `alert`, `confirm`, `prompt` or `beforeunload`.
        let type: String
        let message: String
        let defaultPrompt: String?
    }
    struct Driver: Decodable, Hashable {
        let id: Int
        let device: String
        let connected: Bool?
    }
    let sessionId: String
    let tabs: [Tab]
    /// Where the agent's next verb lands.
    let agentTab: Int?
    let driver: Driver?
}

/// `server_browser_driven`: the agent acting in its browser, `verb: nil` ending the run.
struct ServerBrowserDriven: Decodable {
    let sessionId: String
    let tab: Int?
    let verb: String?
}

/// A frame's header. `deviceWidth`×`deviceHeight` is the viewport in CSS pixels,
/// what a point maps through, never the JPEG's own size.
struct BrowserFrameHeader: Decodable, Equatable {
    struct Metadata: Decodable, Equatable {
        let deviceWidth: Double
        let deviceHeight: Double
        let pageScaleFactor: Double?
        let offsetTop: Double?
    }
    let sessionId: String
    let tab: Int
    let seq: Int
    let metadata: Metadata
}

/// A watched tab's frame: `0xFE`, the header's length as a big-endian `u32`, the
/// header JSON, then the JPEG. `0xFE` never starts the deflated JSON a socket may also send.
func parseBrowserFrame(_ data: Data) -> (header: BrowserFrameHeader, jpeg: Data)? {
    let bytes = [UInt8](data.prefix(5))
    guard bytes.count == 5, bytes[0] == 0xFE else { return nil }
    let length = bytes[1...4].reduce(0) { $0 << 8 | Int($1) }
    let start = data.startIndex + 5
    guard data.count >= 5 + length,
          let header = try? JSONDecoder().decode(BrowserFrameHeader.self, from: data[start..<start + length])
    else { return nil }
    return (header, data[(start + length)...])
}

struct SendOutcome: Decodable {
    /// The new index entry, flattened into a snapshot; only on the send that created it.
    let snapshot: SessionItem?
    let queued: Queued?
}

struct CloudMessageStatus: Decodable {
    let queued: Queued?
    let uncertain: Bool?
}

/// One of `list_slash_commands`' answer: what `/` offers in a session.
struct SlashCommand: Decodable, Hashable {
    let name: String
    let description: String
    /// What the command takes after its name, `<model>`; empty for most.
    let argumentHint: String?
    let aliases: [String]?
}

/// One of `search_files`' answer: a path in the project, its name split from its folder.
struct FileMatch: Decodable, Hashable {
    let path: String
    let name: String
    let dir: String
}

struct Queued: Decodable, Hashable {
    let id: String
    let text: String
    let attachmentPaths: [String]

    enum CodingKeys: String, CodingKey { case id, text, attachmentPaths }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        text = try c.decode(String.self, forKey: .text)
        attachmentPaths = (try? c.decode([String].self, forKey: .attachmentPaths)) ?? []
    }
}

// MARK: Events

struct AgentEvent: Decodable, Identifiable {
    let id: String
    let sessionId: String
    /// Position in the session's log. Absent from an older server, and only
    /// ever written back as a read mark, so 0 stands in.
    let seq: Int
    let ts: String?
    /// `claude_code`, `fx`…; absent from an older server.
    let harness: String?
    /// Set on a subagent's own events, which the chat does not draw.
    let subagent: JSON?
    let payload: Payload
    /// The routine a bot's chat draws as its prompt (#258): a run reporting back, or a
    /// notice of one Wain Cloud skipped. Kept off `Payload` so no pattern on it moves.
    var routine: RoutineNote? = nil
    /// A user message from a routine run's session (`from.routine`), prompt or
    /// none: such a report is hidden where its run is not held as a routine.
    var fromRoutine = false

    /// A card's place in a list: names asked together share their group's, so the card keeps
    /// what its rows hold when its first one is answered elsewhere.
    var slot: String { if case .secretRequested(let r) = payload, let g = r.group { g } else { id } }
}

extension AgentEvent {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        id = try c.decode(String.self, forKey: "id")
        sessionId = try c.decode(String.self, forKey: "sessionId")
        seq = try c.decodeIfPresent(Int.self, forKey: "seq") ?? 0
        ts = try c.decodeIfPresent(String.self, forKey: "ts")
        harness = try c.decodeIfPresent(String.self, forKey: "harness")
        subagent = try c.decodeIfPresent(JSON.self, forKey: "subagent")
        payload = try c.decode(Payload.self, forKey: "payload")
        let carrier = try? c.decode(RoutineCarrier.self, forKey: "payload")
        routine = carrier?.note
        fromRoutine = carrier?.from?.routine == true
    }
}

/// A routine by what a bot's chat draws of it.
struct RoutineNote: Decodable, Hashable {
    let name: String
    let prompt: String
}

/// Where a payload names a routine: a notice's own `routine`, or a report's `from` once the
/// server writes the routine's prompt there.
private struct RoutineCarrier: Decodable {
    struct From: Decodable {
        let routine: Bool?
        let prompt: String?
        let title: String?
    }
    let routine: RoutineNote?
    let from: From?

    var note: RoutineNote? {
        if let routine { return routine }
        guard let from, from.routine == true, let prompt = from.prompt else { return nil }
        return RoutineNote(name: from.title ?? "Routine", prompt: prompt)
    }
}

/// A session's cards with names asked together listed once, at the group's first open ask, so a
/// list keyed on `slot` keeps one card, and what its rows hold, as rows are answered elsewhere.
func oneCardEach(_ cards: [AgentEvent]) -> [AgentEvent] {
    var seen = Set<String>()
    return cards.filter { seen.insert($0.slot).inserted }
}

struct PermissionOption: Decodable, Hashable {
    let id: String
    let label: String
    let behavior: String
    /// `once`, `always_rule`, `always_directory`, `switch_mode` or `deny`; absent from an older server.
    let kind: String?
}

struct PermissionRequest: Decodable, Hashable {
    let requestId: String
    let toolName: String
    let displayName: String?
    let title: String?
    let description: String?
    let input: JSON?
    let options: [PermissionOption]
}

struct QuestionOption: Decodable, Hashable {
    let label: String
    let description: String?
}

struct Question: Decodable, Hashable {
    let question: String
    let header: String?
    let multiSelect: Bool
    let options: [QuestionOption]
    /// False on pi's select and confirm, which take an offered option or nothing.
    let freeText: Bool?
}

struct QuestionsRequest: Decodable, Hashable {
    let requestId: String
    let questions: [Question]
}

/// `wain secret request`'s card. Logged, unlike a permission card, and
/// closed only by a `secret_answered` naming its `requestId`.
struct SecretRequest: Decodable, Hashable {
    let requestId: String
    let name: String
    let label: String?
    let reason: String
    let url: String?
    /// Every secret saved on the machine that answers.
    let savedNames: [String]?
    /// The saved one offered first; absent where none comes close.
    let closest: String?
    /// The task's own record of asking its bot on another machine: a line here, never a card.
    let bot: Bool?
    /// Set in a bot's chat: the task on another machine the card answers.
    let task: SecretTask?
    /// Shared by the names one `wain secret request` asked together, which draw as one card.
    let group: String?
}

/// The task on another machine a bot's secret card answers.
struct SecretTask: Decodable, Hashable {
    let sessionId: String
    let title: String
    /// The machine's name, for the card.
    let machine: String
    /// Its id in the bot's server's list, which a machine shared through that server is keyed by.
    let machineId: String?
}

/// How a secret card closed: `saved`, `declined`, `replaced`, `used` or `withdrawn`. Never the value.
struct SecretAnswer: Decodable, Hashable {
    let requestId: String
    let name: String
    let outcome: String
    let kept: Bool?
    let auto: Bool?
    let task: SecretTask?

    /// A card a newer one replaced, or the agent took back, closes silently.
    var draws: Bool { ["saved", "declined", "used"].contains(outcome) }
}

/// `wain browser ask`'s card (#168): log in to a site in the session's own browser on
/// its server. Logged like a secret's, and closed only by a `browser_login_answered`.
struct LoginRequest: Decodable, Hashable {
    let requestId: String
    /// The heading, as the agent wrote it: "Log in to linear.app".
    let what: String
    let reason: String?
    /// The host the login is for, without `www.`.
    let site: String
    /// The login page, for a tab not already on the site.
    let url: String
    /// The task's own record of asking its bot on another machine: a line here, never a card.
    let bot: Bool?
    /// The asker browses in its machine's Wain app (#210), which alone opens it.
    let app: Bool?
    /// Set in a bot's chat: the task on another machine whose browser to drive.
    let task: SecretTask?
}

/// How a login card closed: `done`, `declined`, `withdrawn` or `replaced`.
struct LoginAnswer: Decodable, Hashable {
    let requestId: String
    let site: String
    let outcome: String
    let task: SecretTask?

    /// A card the agent took back, or a newer one replaced, closes silently.
    var draws: Bool { ["done", "declined"].contains(outcome) }
}

/// What a server restart did to a session (#165), logged once per cut.
struct RestartCut: Decodable, Hashable {
    /// `resumed`, `cut_again`, `stopped`, `too_old` or `crash_loop`.
    let outcome: String
    let cause: String
    let subagents: [String]?
    /// When the turn was cut, RFC3339.
    let at: String?

    /// Its one muted line, the desktop's `restartLine`: a command between backticks is
    /// set in mono, and an outcome this build cannot spell draws nothing. The machine is
    /// never named, as the chat's header already does.
    func line(now: Date = .now) -> String? {
        switch outcome {
        case "resumed":
            let n = subagents?.count ?? 0
            let stopped = n == 0 ? "" : " · \(n) \(n == 1 ? "subagent was" : "subagents were") stopped"
            return "Resumed after \(cause == "update" ? "an update" : "a restart")\(stopped)"
        case "cut_again": return "Cut off by a restart again. Not resumed, to avoid a loop."
        case "stopped":
            if cause == "quit" { return "Stopped when Wain quit completely." }
            if cause == "sandbox_stop" { return "Stopped when its sandbox shut down on its timer." }
            return "Stopped by `wain server stop`."
        case "too_old":
            let days = at.flatMap(parseDate).map { Int(now.timeIntervalSince($0) / 86_400) } ?? 0
            return days >= 1 ? "Not resumed: a restart cut this off \(days) \(days == 1 ? "day" : "days") ago."
                : "Not resumed: a restart cut this off over a day ago."
        case "crash_loop": return "Not resumed: the server restarted 3 times in 15 minutes."
        default: return nil
        }
    }
}

/// The reader's four notification switches (#224), one set for every device. `at` is when
/// they were last set, so the newest copy any server holds is carried to the others.
struct Toggles: Codable, Equatable {
    var asks = true
    var messages = true
    var ready = true
    var failures = true
    var at: String?

    init(asks: Bool = true, messages: Bool = true, ready: Bool = true, failures: Bool = true, at: String? = nil) {
        (self.asks, self.messages, self.ready, self.failures, self.at) = (asks, messages, ready, failures, at)
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        asks = (try? c.decode(Bool.self, forKey: "asks")) ?? true
        messages = (try? c.decode(Bool.self, forKey: "messages")) ?? true
        ready = (try? c.decode(Bool.self, forKey: "ready")) ?? true
        failures = (try? c.decode(Bool.self, forKey: "failures")) ?? true
        at = try? c.decodeIfPresent(String.self, forKey: "at")
    }

    var json: JSON {
        .object(["asks": .bool(asks), "messages": .bool(messages), "ready": .bool(ready), "failures": .bool(failures),
                 "at": at.map(JSON.string) ?? .null])
    }
}

/// A chat with a notification setting of its own, which a bot set when the reader asked.
/// `chat` is a session id, or `bot:<id>` for a bot; `mode` is `everything`, `muted` or
/// `mutedCompletely`, kept as its string so one this build cannot spell costs nothing.
struct ChatSetting: Codable, Hashable {
    let chat: String
    let mode: String
    let since: String
    var until: String?
    var by: String?

    /// Not yet run out, and in a mode this build can draw: a timed one the server has not
    /// dropped yet counts as gone.
    func live(_ now: Date = .now) -> Bool {
        ["everything", "muted", "mutedCompletely"].contains(mode) && (until.flatMap(parseDate).map { $0 > now } ?? true)
    }
}

/// What `notify_state` answers and `notify_changed` carries.
struct NotifyState: Decodable, Equatable {
    var toggles = Toggles()
    var chats: [ChatSetting] = []

    init(toggles: Toggles = Toggles(), chats: [ChatSetting] = []) { (self.toggles, self.chats) = (toggles, chats) }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        toggles = (try? c.decode(Toggles.self, forKey: "toggles")) ?? Toggles()
        chats = ((try? c.decode([LenientChat].self, forKey: "chats")) ?? []).compactMap(\.setting)
    }

    private struct LenientChat: Decodable {
        let setting: ChatSetting?
        init(from decoder: Decoder) { setting = try? ChatSetting(from: decoder) }
    }
}

/// The line a bot's `wain notify set` leaves in the chat where the reader asked. `mode` nil is
/// back on the switches; `previous` is what it replaced, which Undo puts back.
struct NotifySet: Decodable, Hashable {
    let chat: String
    let name: String
    let mode: String?
    let until: String?
    let previous: ChatSetting?
}

/// A picture on a prompt or a tool result. `path` is the archived copy under
/// `~/.wain/attachments`, read through the server's `/file`.
struct ImageRef: Decodable, Hashable {
    let path: String?
    let url: String?
    let mimeType: String?
}

/// One entry that may fail alone, so a bad image costs that image.
private struct LenientImage: Decodable {
    let ref: ImageRef?
    init(from decoder: Decoder) { ref = try? ImageRef(from: decoder) }
}

/// A list of images that never fails its event: absent or malformed reads as none.
func decodeImages(_ c: KeyedDecodingContainer<Key>) -> [ImageRef] {
    ((try? c.decode([LenientImage].self, forKey: "images")) ?? []).compactMap(\.ref)
}

struct ToolResult: Decodable {
    let text: String
    let isError: Bool
    let images: [ImageRef]
    /// `text` is a prefix the server cut (`lite`); the call's own read brings the rest.
    let cut: Bool

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        text = try c.decode(String.self, forKey: "text")
        isError = try c.decodeIfPresent(Bool.self, forKey: "isError") ?? false
        images = decodeImages(c)
        cut = isCut(try? c.decode(JSON.self, forKey: "structured"))
    }
}

enum Payload: Decodable {
    case turnCompleted(failed: Bool, finalText: String?)
    /// `queued` is a prompt typed into a running turn, which answers it inside that turn.
    /// `kickoff` is Wain's own prompt (a bot's greeting or review), drawn as nothing; `fromBot` names a bot that sent it.
    case userMessage(text: String, fromTitle: String?, fromId: String?, queued: Bool, images: [ImageRef],
                     kickoff: Bool = false, fromBot: String? = nil)
    case assistantText(String)
    case toolStarted(callId: String, name: String, toolType: String, input: JSON, title: String?)
    case toolCompleted(callId: String, result: ToolResult)
    case permissionRequested(PermissionRequest)
    case questionsAsked(QuestionsRequest)
    case permissionDecided(requestId: String)
    case backgroundTasks([BackgroundTask])
    /// A subagent or backgrounded shell's lifecycle; which run is on the event's `subagent`.
    /// `agentId` is the harness's handle, what `stop_task` names; empty where it names none.
    case subagentStarted(agentId: String, label: String?, description: String?)
    case subagentProgress(agentId: String, description: String?)
    case subagentCompleted(agentId: String)
    /// A merge card a bot posted, or Wain did once the PR was ready.
    case mergeCard(MergeCard)
    /// GitHub issues a bot showed the reader, and one the reader handed back to it.
    case issueCard(IssueCard)
    case issueApproved(cardId: String, number: Int)
    /// A session a bot chat started, logged by the server as it made it.
    case taskStarted(taskId: String, title: String?)
    /// Lessons a bot turn filed, one per file, and one taken back.
    case learned(commit: String, files: [Lesson])
    case learnedUndone(commit: String, path: String)
    /// An emoji on a message: a bot's on one the user typed, or with `byUser` the user's on the bot's.
    case reaction(messageId: String, emoji: String, byUser: Bool = false)
    /// The task moved to another agent (#1414). Draws nothing: the reader picked it.
    case agentSwitched(to: String)
    case secretRequested(SecretRequest)
    case secretAnswered(SecretAnswer)
    case loginRequested(LoginRequest)
    case loginAnswered(LoginAnswer)
    case restartCut(RestartCut)
    /// A Cloud machine's GitHub access stopped (#254), logged once per reason.
    case cloudGitHubLost(CloudGitHubLost)
    /// A Cloud task's agent was signed in on its machine for its first prompt (#257): the
    /// harness alone, never anything of the sign-in.
    case agentSignedIn(harness: String)
    /// A bot set or cleared a chat's own notification setting (#224), logged where the reader asked.
    case notifySet(NotifySet)
    /// The agent ran a command in one of the session's terminals (#270), and how it ended.
    case terminalCommand(commandId: String, terminalId: String, terminal: String, command: String)
    case terminalCommandEnded(commandId: String, exitCode: Int?, stopped: Bool, failed: String?)
    case error(String)
    /// A compaction finished (#515). `reason` is Wain's own: `idle` for the
    /// cache-expiry timer, `before_sending` for compact-first on a cold send;
    /// absent on a manual `/compact` and in logs predating it.
    case contextCompacted(preTokens: Int64?, postTokens: Int64?, saved: Int64?, reason: String?, error: String?)
    /// A line Wain wrote into the chat: a Wain Cloud bot's machine posts its lines this way (#258).
    case notice(String)
    case other(String)

    /// A payload whose shape moved decodes as `.other` rather than failing the
    /// event, and with it the whole list it arrived in.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        let type = (try? c.decode(String.self, forKey: "type")) ?? "unknown"
        do {
            switch type {
            case "turn_completed":
                // A user's Stop ends a turn as `error` too; the desktop's `drawsFailure` rule.
                let stop = try c.decodeIfPresent(String.self, forKey: "stopReason") ?? ""
                self = .turnCompleted(
                    failed: try c.decode(String.self, forKey: "status") == "error" && !stop.hasPrefix("aborted"),
                    finalText: try c.decodeIfPresent(String.self, forKey: "finalText"))
            case "user_message":
                // Any values, and never a throw: a relay from this machine carries
                // `"machine": null` and a routine's report `"routine": true`, either of
                // which a string map refuses whole — and the report then drew as the reader's.
                let from = (try? c.decodeIfPresent([String: JSON].self, forKey: "from")) ?? nil
                let field = { (k: String) -> String? in if case .string(let v)? = from?[k] { v } else { nil } }
                self = .userMessage(
                    text: try c.decode(String.self, forKey: "text"),
                    fromTitle: field("title"), fromId: field("sessionId"),
                    queued: (try? c.decode(Bool.self, forKey: "queued")) ?? false,
                    images: decodeImages(c),
                    kickoff: (try? c.decode(Bool.self, forKey: "kickoff")) ?? false,
                    fromBot: field("botId"))
            case "assistant_text":
                self = .assistantText(try c.decode(String.self, forKey: "text"))
            case "tool_call_started":
                self = .toolStarted(
                    callId: try c.decode(String.self, forKey: "callId"),
                    name: try c.decode(String.self, forKey: "name"),
                    toolType: (try? c.decode(String.self, forKey: "toolType")) ?? "other",
                    input: (try? c.decode(JSON.self, forKey: "input")) ?? .null,
                    title: try c.decodeIfPresent(String.self, forKey: "title"))
            case "tool_call_completed":
                self = .toolCompleted(
                    callId: try c.decode(String.self, forKey: "callId"),
                    result: try c.decode(ToolResult.self, forKey: "result"))
            case "permission_requested":
                self = .permissionRequested(try PermissionRequest(from: decoder))
            case "questions_asked":
                self = .questionsAsked(try QuestionsRequest(from: decoder))
            case "permission_decided":
                self = .permissionDecided(requestId: try c.decode(String.self, forKey: "requestId"))
            case "background_tasks_changed":
                self = .backgroundTasks(try c.decode([BackgroundTask].self, forKey: "tasks"))
            case "subagent_started":
                self = .subagentStarted(agentId: (try? c.decode(String.self, forKey: "agentId")) ?? "",
                                        label: try? c.decode(String.self, forKey: "label"),
                                        description: try? c.decode(String.self, forKey: "description"))
            case "subagent_progress":
                self = .subagentProgress(agentId: (try? c.decode(String.self, forKey: "agentId")) ?? "",
                                         description: try? c.decode(String.self, forKey: "description"))
            case "subagent_completed":
                self = .subagentCompleted(agentId: (try? c.decode(String.self, forKey: "agentId")) ?? "")
            case "error":
                self = .error(try c.decode(String.self, forKey: "message"))
            case "notice":
                self = .notice(try c.decode(String.self, forKey: "text"))
            case "context_compacted":
                let pre = try? c.decodeIfPresent(Int64.self, forKey: "preTokens")
                let post = try? c.decodeIfPresent(Int64.self, forKey: "postTokens")
                self = .contextCompacted(
                    preTokens: pre, postTokens: post,
                    saved: (pre != nil && post != nil) ? pre! - post! : nil,
                    reason: try? c.decodeIfPresent(String.self, forKey: "reason"),
                    error: try? c.decodeIfPresent(String.self, forKey: "error"))

            case "merge_card":
                self = .mergeCard(try MergeCard(from: decoder))
            case "issue_card":
                self = .issueCard(try IssueCard(from: decoder))
            case "issue_approved":
                self = .issueApproved(cardId: try c.decode(String.self, forKey: "cardId"),
                                      number: try c.decode(Int.self, forKey: "number"))
            case "task_started":
                self = .taskStarted(taskId: try c.decode(String.self, forKey: "taskId"),
                                    title: try? c.decode(String.self, forKey: "title"))
            case "learned":
                self = .learned(commit: try c.decode(String.self, forKey: "commit"),
                                files: try c.decode([Lesson].self, forKey: "files"))
            case "learned_undone":
                self = .learnedUndone(commit: try c.decode(String.self, forKey: "commit"),
                                      path: try c.decode(String.self, forKey: "path"))
            case "reaction":
                self = .reaction(messageId: try c.decode(String.self, forKey: "messageId"),
                                 emoji: try c.decode(String.self, forKey: "emoji"),
                                 byUser: (try? c.decode(Bool.self, forKey: "byUser")) ?? false)
            case "agent_switched":
                self = .agentSwitched(to: try c.decode(String.self, forKey: "to"))
            case "secret_requested":
                self = .secretRequested(try SecretRequest(from: decoder))
            case "secret_answered":
                self = .secretAnswered(try SecretAnswer(from: decoder))
            case "browser_login_requested":
                self = .loginRequested(try LoginRequest(from: decoder))
            case "browser_login_answered":
                self = .loginAnswered(try LoginAnswer(from: decoder))
            case "restart_cut":
                self = .restartCut(try RestartCut(from: decoder))
            case "cloud_github_lost":
                self = .cloudGitHubLost(try CloudGitHubLost(from: decoder))
            case "agent_signed_in":
                self = .agentSignedIn(harness: try c.decode(String.self, forKey: "harness"))
            case "notify_set":
                self = .notifySet(try NotifySet(from: decoder))
            case "terminal_command":
                self = .terminalCommand(commandId: try c.decode(String.self, forKey: "commandId"),
                                        terminalId: try c.decode(String.self, forKey: "terminalId"),
                                        terminal: (try? c.decode(String.self, forKey: "terminal")) ?? "Terminal",
                                        command: try c.decode(String.self, forKey: "command"))
            case "terminal_command_ended":
                self = .terminalCommandEnded(commandId: try c.decode(String.self, forKey: "commandId"),
                                             exitCode: try? c.decodeIfPresent(Int.self, forKey: "exitCode"),
                                             stopped: (try? c.decode(Bool.self, forKey: "stopped")) ?? false,
                                             failed: (try? c.decodeIfPresent(String.self, forKey: "failed")) ?? nil)
            default:
                self = .other(type)
            }
        } catch {
            self = .other(type)
        }
    }

    /// Superseded or running counters the server never logs either.
    var isTransient: Bool {
        if case .other(let t) = self { return ["delta", "usage_update", "model_request_started", "repo_changed"].contains(t) }
        return false
    }

    /// A secret or login card this chat answers: not a task's note that it asked its bot.
    var isOwnCard: Bool {
        switch self {
        case .secretRequested(let r): r.bot != true
        case .loginRequested(let r): r.bot != true
        default: false
        }
    }

    /// A secret or login card's request id.
    var cardId: String? {
        switch self {
        case .secretRequested(let r): r.requestId
        case .loginRequested(let r): r.requestId
        default: nil
        }
    }

    var askId: String? {
        switch self {
        case .permissionRequested(let r): r.requestId
        case .questionsAsked(let r): r.requestId
        default: nil
        }
    }
}

/// One task the child still holds: a backgrounded shell or a subagent.
struct BackgroundTask: Decodable, Hashable {
    let taskId: String
    /// `local_bash`, `local_agent`; free-form.
    let taskType: String?
    let description: String?
}

/// `wain session merge-card`'s card: the task, its repo and the PR to land.
struct MergeCard: Decodable, Hashable {
    let taskId: String
    let title: String
    /// The repo root, where `pr_marks` and `merge_pr` run.
    let projectPath: String
    let branch: String
    let number: Int
    let url: String
    /// The machine holding the task, where it is not the chat's; `repo` comes with it.
    var machine: String? = nil
    var repo: String? = nil

    /// Where `pr_marks` and `merge_pr` run on the chat's server: the checkout, or for a
    /// task on another machine the GitHub slug, read through `gh` (`cardRepo`).
    var prPath: String { repo.map { "github:\($0)" } ?? projectPath }
}

/// `wain session issue-card`'s card: one repo's issues, as GitHub had them when posted.
struct IssueCard: Decodable, Hashable {
    /// `owner/name`.
    let repo: String
    let issues: [IssueCardRow]
}

struct IssueCardRow: Decodable, Hashable, Identifiable {
    let number: Int
    let title: String
    let url: String
    let closed: Bool
    /// The issues page's `IssueLabel`, apart because Wain Island compiles this file without that one.
    let labels: [Label]
    var id: Int { number }

    struct Label: Decodable, Hashable {
        let name: String
        let color: String
    }
}

/// One file a bot's turn changed under its instructions, skills or memory.
struct Lesson: Decodable, Hashable {
    let path: String
    /// `instructions`, `skill` or `memory`.
    let kind: String
    /// `added`, `changed` or `removed`.
    let change: String
    let summary: String
}

/// One file of a Learned row, before and after, as `bot_learned_diff` answers it; empty where it did not exist.
struct LearnedDiff: Decodable {
    let path: String
    let before: String
    let after: String
}

/// `cloud_github_lost`: a Cloud machine's GitHub access stopped at a renewal (#254).
/// `reason` is `unlinked`, `no_push`, `app_removed` or `machine_gone`.
struct CloudGitHubLost: Decodable, Hashable {
    let repo: String
    let reason: String
    let message: String
}

extension BotAvatar {
    /// As `create_bot`, `edit_bot` and `start_cloud_bot` take it. Here, not beside the type,
    /// since the alert extension compiles BotAvatar.swift without the wire.
    var json: JSON { .object(["shape": .string(shape), "hue": .number(hue)]) }
}

/// Where one conversation was last read, as `read_mark` answers it: the newest event
/// the reader saw, by session, seq and time. Kept on the server so every client agrees.
struct ReadMark: Codable, Equatable {
    let sessionId: String
    let seq: Int
    let ts: String
}

/// Where a conversation was last read, as `read_mark` answers it: the newest event

