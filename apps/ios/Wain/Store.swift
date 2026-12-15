import CryptoKit
import Foundation
import Network
import Observation
import Security
#if canImport(UIKit)
import UIKit
#endif

struct Server: Codable, Identifiable, Hashable {
    let id: UUID
    var name: String
    var url: String
    /// The phone's own switch: off, it neither connects nor shows the server's tasks. Never sent.
    var on = true
    /// Set on a machine reached through a paired server that shares its list
    /// (#847). Never saved: it comes and goes with that server's answer.
    var via: Via?
}

/// A relayed server's way in: the paired server it goes through, whose token
/// it uses, and its id in that server's list.
struct Via: Codable, Hashable {
    let parent: UUID
    let machine: String
}

extension Server {
    /// Lenient on `on`, since every server saved before it existed has none.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(UUID.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        url = try c.decode(String.self, forKey: .url)
        on = try c.decodeIfPresent(Bool.self, forKey: .on) ?? true
    }
}

/// A relayed machine's id, the same on every launch so its transcripts and
/// Settings row survive a reconnect: hashed from the server it goes through.
private func relayedId(_ parent: UUID, _ machine: String) -> UUID {
    let digest = Array(SHA256.hash(data: Data("\(parent.uuidString)/\(machine)".utf8)))
    return UUID(uuid: digest.withUnsafeBytes { $0.load(as: uuid_t.self) })
}

/// What a server's welcome names it by, from the token the phone holds for it:
/// `server_id` in serve.rs, which must hash it the same way.
func serverId(token: String) -> String {
    SHA256.hash(data: Data("wain-server\0\(token)".utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
}

/// A session is named by its server and its id; nothing on the wire carries
/// the server, so the connection a frame arrived on is the answer.
struct SessionKey: Hashable {
    let server: UUID
    let id: String
}

/// One address however it was typed: `http`, a missing scheme, case or a trailing slash.
private func address(_ url: String) -> String {
    (socketURL(url)?.absoluteString ?? url).lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "/"))
}

/// One folder however it was written: a bot's path and its chat's cwd differ by a trailing slash at most.
func samePath(_ a: String, _ b: String) -> Bool {
    a.trimmingCharacters(in: CharacterSet(charactersIn: "/")) == b.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
}

/// Where a compact-first send stands (#515), drawn in the dock and announced
/// once per transition; focus never moves.
enum CompactPhase {
    case compacting, sending, failed

    var text: String {
        switch self {
        case .compacting: "Compacting before sending…"
        case .sending: "Sending…"
        case .failed: "Couldn’t compact. Sending with full context…"
        }
    }

    var announcement: String {
        switch self {
        case .compacting: "Compacting before sending."
        case .sending: "Compaction complete. Sending message."
        case .failed: "Couldn’t compact. Sending with full context."
        }
    }
}

/// One in-flight send being watched for a compact-first. `kickoffAt` is when
/// Wain's own `/compact` prompt landed; pi closes a synthetic turn the
/// instant its compaction starts, so a `turnCompleted` inside the grace is
/// that close, not a failure — the desktop's `compactPhaseStep`, in Swift.
struct CompactSend {
    var phase: CompactPhase?
    var kickoffAt: Date?

    static func step(_ cur: CompactSend, _ payload: Payload, now: Date) -> (next: CompactSend?, announcement: CompactPhase?) {
        switch payload {
        case .userMessage(let text, _, _, _, _, let kickoff, _):
            if kickoff {
                if cur.phase == nil, text.trimmingCharacters(in: .whitespacesAndNewlines) == "/compact" {
                    return (CompactSend(phase: .compacting, kickoffAt: now), .compacting)
                }
                return (cur, nil)
            }
            // The reader's own message landed: still compacting here means
            // the failure is only knowable now.
            return (nil, cur.phase == .compacting ? .failed : nil)
        case .contextCompacted(_, _, _, _, let error):
            // A failed compaction (#532) proceeds full, not compacted.
            if error != nil {
                if cur.phase == .compacting {
                    return (CompactSend(phase: .failed, kickoffAt: cur.kickoffAt), .failed)
                }
                return (cur, nil)
            }
            if cur.phase == .compacting {
                return (CompactSend(phase: .sending, kickoffAt: cur.kickoffAt), .sending)
            }
            if cur.phase == .failed {
                return (CompactSend(phase: .sending, kickoffAt: cur.kickoffAt), nil)
            }
            return (cur, nil)
        case .turnCompleted:
            if cur.phase == .compacting, let kickoffAt = cur.kickoffAt,
               now.timeIntervalSince(kickoffAt) >= 2 {
                return (CompactSend(phase: .failed, kickoffAt: cur.kickoffAt), .failed)
            }
            return (cur, nil)
        default:
            return (cur, nil)
        }
    }
}

/// Every server's sessions, merged, and what the phone holds about each.
@MainActor @Observable
final class Store {
    private(set) var servers: [Server] = []
    private(set) var serverState: [UUID: Connection.State] = [:]
    private(set) var items: [SessionKey: SessionItem] = [:] { didSet { keepList() } }
    /// Set asides and Archives queued on each server for sessions whose own
    /// server is down, drawn over the rows those servers last sent.
    @ObservationIgnored private var heldFlags: [UUID: [HeldFlag]] = [:]
    private var allHeld: [HeldFlag] { heldFlags.values.flatMap { $0 } }
    private(set) var transcripts: [SessionKey: Transcript] = [:]
    private(set) var asks: [SessionKey: [AgentEvent]] = [:] { didSet { asksChanged() } }
    private(set) var queued: [SessionKey: [Queued]] = [:]
    /// Sessions whose newest queued prompt is being taken back.
    @ObservationIgnored private var cancelling: Set<SessionKey> = []
    /// Counts the phone's own sends per session: a send brings its chat back to the bottom.
    private(set) var sends: [SessionKey: Int] = [:]
    /// Compact-first phases (#515) per session, drawn in the dock while a
    /// cold send compacts before its prompt goes out.
    private(set) var compactPhases: [SessionKey: CompactPhase] = [:]
    /// Sends being watched for a compact-first, marked before `send_msg` and
    /// walked by `apply`; cleared when the reader's own message lands or the
    /// send fails.
    @ObservationIgnored private var compactSends: [SessionKey: CompactSend] = [:]
    private(set) var boatAlerts: [BoatAlert] = [] { didSet { boatChanged() } }
    private var declaredBotSpaces: [UUID: [String]] = [:]
    private(set) var projects: [UUID: [Project]] = [:] { didSet { keepList() } }
    /// Each repo's PR marks by branch, as `pr_marks` last answered.
    private(set) var marks: [ProjectKey: [String: PrMark]] = [:]
    var drafts: [SessionKey: String] = [:]
    /// A bot chat's agent and model for its next message, picked in its sheet: the desktop's
    /// `unsentPicks`. Another agent moves the chat to a new session on that send.
    var unsent: [SessionKey: AgentPick] = [:]
    /// The session an agent switch from a chat goes to, minted once and kept until it lands.
    private var switches: [SessionKey: SessionKey] = [:]
    /// gh's latest progress line per clone, by server and slug.
    var cloneProgress: [UUID: [String: String]] = [:]
    /// Moves when any client saves a draft (`drafts_changed`) or this one removes one: the list re-reads.
    var draftsRevision = 0
    /// Bumped by `routines_changed`, which a bot's routines section re-reads on.
    var routinesRevision = 0
    /// Bumped by `library_changed`, which a bot's Library re-reads on.
    var libraryRevision = 0
    /// Bumped by `secrets_changed`, which Settings › Vault re-reads on.
    var secretsRevision = 0
    /// Open secret cards, apart from `asks`: logged and closed only by their own
    /// answer, so no turn ending or task draining may strand them. Not in `asks`
    /// either because the Island, which shares this store, has no card for them.
    private(set) var secretAsks: [SessionKey: [AgentEvent]] = [:]
    var lastError: String? { didSet { dropOffline() } }
    /// What a sleep stopped (#396), shown once and cleared: an interrupted
    /// turn must not vanish without a word.
    var sleepNote: String?
    /// A sleep waiting on the reader's word (#396): what it would stop and
    /// its fingerprint, shown before anything is interrupted.
    var sleepAsk: (key: SessionKey, blocked: [String], token: String?)?
    /// False while the device reaches no network, which every server shares.
    private(set) var online = true { didSet { dropOffline() } }
    /// A server that connected and then failed to read its sessions, by server.
    private(set) var loadErrors: [UUID: String] = [:]
    /// A transcript that could not be read with nothing of it held yet.
    private(set) var transcriptErrors: [SessionKey: String] = [:]
    /// Transcripts the server has answered for since they were held, not just the cache.
    private(set) var serverRead: Set<SessionKey> = []
    /// An older page that could not be read; the newer turns stay on screen.
    private(set) var olderErrors: [SessionKey: String] = [:]
    private(set) var tasks: [SessionKey: [BackgroundTask]] = [:]
    /// The ports a session serves where servers are all its background work
    /// is (`session_serving`). Said of one task set, so a new set drops it.
    private(set) var serving: [SessionKey: [Int]] = [:]
    /// Each server's "Waiting on you" cards by bot id, where it judges them
    /// (#1259). A server absent here is too old to, and the phone judges its bots.
    private(set) var stallCards: [UUID: [String: BotStalls]] = [:]
    /// Each server's usage readings, one per agent (`live_state.usage`, `usage_changed`).
    private(set) var usage: [UUID: [UsageReading]] = [:]
    /// Wain Cloud as the account's server tells it (#256).
    let cloud = CloudModel()
    /// Server sessions' own browsers, watched and driven (#168).
    let browsers = ServerBrowsers()
    /// Sessions' terminals, and the ones on screen here (#271).
    let terminals = TerminalHub()
    /// Each server's bots: any server can hold them (#887).
    private(set) var bots: [UUID: [Bot]] = [:] { didSet { keepList() } }
    /// Servers whose index was read since this launch: before that, an empty list
    /// is one not read yet, never "No tasks yet".
    private(set) var listed: Set<UUID> = []
    /// Servers whose `list_bots` came back since this launch, answered or refused.
    private(set) var botsRead: Set<UUID> = []
    /// Servers whose list this launch drew from the cache before any read.
    private(set) var cached: Set<UUID> = []

    /// Paired servers that have not said what they share this launch, bar one whose cache says it
    /// shared nothing: shared machines are not in `servers` until they do, so nothing on them is counted yet.
    private(set) var awaitingShares: Set<UUID> = []

    /// Both of a server's reads are back, the index and its bots.
    func read(_ id: UUID) -> Bool { listed.contains(id) && botsRead.contains(id) }
    /// The list can tell a server's bot chats from its tasks: read, or drawn from the cache.
    func known(_ id: UUID) -> Bool { cached.contains(id) || read(id) }
    /// Servers down long enough to say so (`lostAfter`), or refused outright.
    /// A quick drop — the app back from the background, a blip — says nothing.
    private(set) var lost: Set<UUID> = []
    /// Direct servers whose shared copy is on screen in their place, its twin being down:
    /// what they still hold from before is left out of the list, or it draws twice (#1466).
    private(set) var covered: Set<UUID> = []

    /// For a client that reacts beside drawing: the Island chimes and counts a new card on its pill.
    @ObservationIgnored var asksChanged: () -> Void = {}
    /// The Island's: its own server came up, or Wain's window came or went, so
    /// the machines it follows may have moved.
    @ObservationIgnored var linksMayHaveMoved: () -> Void = {}
    /// The Island's This Mac; the phone has none.
    @ObservationIgnored private var home: UUID?
    @ObservationIgnored var boatChanged: () -> Void = {}
    /// The phone's: a server came up, so it can be handed this phone's push handle.
    @ObservationIgnored var onConnected: (UUID) -> Void = { _ in }
    /// The phone's: a server is about to be removed, so it stops alerting this phone.
    @ObservationIgnored var onRemoving: (Server) -> Void = { _ in }
    @ObservationIgnored private let path = NWPathMonitor()
    @ObservationIgnored private var routed = true
    @ObservationIgnored private var pathSeen = false
    @ObservationIgnored private var checking: Task<Void, Never>?
    @ObservationIgnored private var upAt = Date.distantPast
    @ObservationIgnored private var reading: Set<UUID> = []
    /// Sessions this phone deleted. A read or event already on its way when the delete
    /// landed still names one, and must not draw it back as a row nothing can open.
    // ponytail: never cleared; ids are unique and a launch deletes a handful.
    @ObservationIgnored private var deleted: Set<SessionKey> = []
    @ObservationIgnored private var statuses: [SessionKey: StatusEvent] = [:]
    /// Status events heard per session, so a write waiting on its answer can tell one landed meanwhile.
    @ObservationIgnored private var statusHeard: [SessionKey: Int] = [:]
    @ObservationIgnored private var connections: [UUID: Connection] = [:]
    /// Each paired server's last `share_machines` answer, so a copy held back returns without asking again.
    @ObservationIgnored private var shared: [UUID: [Sharing.Machine]] = [:]
    /// Each shared machine's welcome `identity`, kept across launches so a copy of a server
    /// this phone pairs directly is held back before it ever connects (#1404).
    @ObservationIgnored private var identities: [Via: String] = Store.savedIdentities()
    @ObservationIgnored private var resharing = false
    @ObservationIgnored private var marksAt: [ProjectKey: Date] = [:]
    @ObservationIgnored private var marking: Set<ProjectKey> = []
    /// Servers with a settled read in flight, so overlapping callers share one.
    @ObservationIgnored private var settlingHosts: Set<UUID> = []
    /// Dismissal writes bump these: a list reply sampled before one carries
    /// the same `modified`, so only an epoch tells it from the live row (#451).
    @ObservationIgnored private var dismissalEpoch = 0
    @ObservationIgnored private var dismissalEpochs: [SessionKey: Int] = [:]
    /// `dropTranscripts` calls so far, and the session the last one kept, so a read out across a drop knows.
    @ObservationIgnored private var drops = 0
    @ObservationIgnored private var kept: SessionKey?
    @ObservationIgnored private var downSince: [UUID: Date] = [:]
    /// Transcripts opened while their server was down, read once it connects.
    @ObservationIgnored private var waiting: Set<SessionKey> = []
    @ObservationIgnored private var listSaving = false

    init() {
        if let data = UserDefaults.standard.data(forKey: "servers"),
           let saved = try? JSONDecoder().decode([Server].self, from: data) {
            servers = saved
            dedupe()
        }
        for s in servers where s.on { start(s) }
        watchNetwork()
        terminals.bind(self)
    }

    /// One server, read through `read` at every connect rather than the
    /// Keychain — the Island's This Mac, whose port and token are files.
    init(local s: Server, read: @escaping () -> (url: String, token: String)?) {
        servers = [s]
        home = s.id
        start(s, read: read, client: "island")
        watchNetwork()
        terminals.bind(self)
    }

    /// The network coming back retries every server at once, rather than each
    /// sitting out the rest of its backoff.
    private func watchNetwork() {
        #if DEBUG
        // The UI test's way to draw offline: the simulator only follows the Mac's network.
        if ProcessInfo.processInfo.arguments.contains("-offline") { return online = false }
        #endif
        path.pathUpdateHandler = { [weak self] p in
            Task { @MainActor in
                guard let self else { return }
                self.routed = p.status == .satisfied
                // Starting reports the path already there; only a later one is news.
                self.check(fresh: self.pathSeen)
                self.pathSeen = true
            }
        }
        path.start(queue: .main)
    }

    /// Probes now, and while that fails keeps probing until it passes (#149): a
    /// captive portal or a link carrying nothing still reads as a path. `fresh` is
    /// the path moving: it skips the 30s a good probe is trusted for, restarts one
    /// under way, and wakes every server once the network answers, since a move
    /// can leave a socket dead under a good network.
    private func check(fresh: Bool) {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-offline") { return }
        #endif
        // The Island's home is loopback and it draws no offline line, so the path alone decides there.
        if home != nil {
            if routed && !online { resume(now: true) }
            return online = routed
        }
        if !fresh, checking != nil || online && upAt.timeIntervalSinceNow > -30 { return }
        checking?.cancel()
        checking = Task {
            var wake = fresh
            while true {
                let up = routed ? await Self.probe() : false
                if Task.isCancelled { return }
                if up { upAt = .now }
                let was = online
                online = up
                if up && (wake || !was) { resume(now: true) }
                // With no path at all, the system's next word is what to wait for.
                if up || !routed { break }
                wake = false
                // Not backed off: signing in to a portal moves no path, and this is all that
                // notices. It only runs in the foreground, while a path is up and carries nothing.
                try? await Task.sleep(for: .seconds(2))
            }
            checking = nil
        }
    }

    /// Drops a failure being offline explains, but only where the offline line says it
    /// already: on the phone, with no server answering. A LAN server still connected
    /// draws no such line, and the Island draws none at all.
    private func dropOffline() {
        guard home == nil, !online, let e = lastError, offlineFailure(e),
              !serverState.values.contains(.connected) else { return }
        lastError = nil
    }

    /// Over HTTPS, so a portal's own page fails the certificate rather than passing
    /// for an answer. Two hosts, so one down is not the network down.
    private nonisolated static var probes: [URL] {
        #if DEBUG
        // The simulator shares the Mac's network, so a test points this at a host it can cut.
        if let url = UserDefaults.standard.string(forKey: "probe").flatMap(URL.init(string:)) { return [url] }
        #endif
        return [URL(string: "https://wainhq.com/")!, URL(string: "https://github.com/")!]
    }

    private nonisolated static let probing: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 3
        c.timeoutIntervalForResource = 3
        return URLSession(configuration: c)
    }()

    /// Any answer from any host is a network.
    private nonisolated static func probe() async -> Bool {
        await withTaskGroup(of: Bool.self) { group in
            for url in probes {
                group.addTask {
                    var r = URLRequest(url: url)
                    r.httpMethod = "HEAD"
                    return (try? await probing.data(for: r)) != nil
                }
            }
            for await up in group where up {
                group.cancelAll()
                return true
            }
            return false
        }
    }

    // MARK: Servers

    /// Adds a server, or where it is already saved, takes the new address and token and turns it on.
    func addServer(name: String, url: String, token: String) {
        if let held = saved(url: url, token: token) {
            guard address(held.url) != address(url) else {
                if Keychain.get(held.id.uuidString) != token { updateToken(held.id, token) }
                return setServerOn(held.id, true)
            }
            // A tunnel that restarted keeps its token and moves: reconnect, same id, at the new address.
            drop(held.id)
            guard let i = servers.firstIndex(where: { $0.id == held.id }) else { return }
            servers[i].url = url
            servers[i].on = true
            Keychain.set(token, for: held.id.uuidString)
            save()
            return start(servers[i])
        }
        let s = Server(id: UUID(), name: name, url: url)
        Keychain.set(token, for: s.id.uuidString)
        servers.append(s)
        save()
        start(s)
    }

    /// The saved server this address or token names. A token is the server's own, so
    /// either matching is the same machine, however it was reached or named.
    func saved(url: String, token: String) -> Server? {
        servers.first { $0.via == nil && (address($0.url) == address(url) || Keychain.get($0.id.uuidString) == token) }
    }

    /// Folds the copies an older build let in into the first, on the newest copy's address and token.
    /// Every address and token a kept entry has taken in stays a match, or a copy naming one it moved off survives.
    private func dedupe() {
        var kept: [Server] = []
        var names: [Set<String>] = []
        for s in servers {
            let token = Keychain.get(s.id.uuidString)
            let own = Set([address(s.url)] + [token].compactMap { $0 })
            guard let i = names.firstIndex(where: { !$0.isDisjoint(with: own) }) else {
                kept.append(s)
                names.append(own)
                continue
            }
            names[i].formUnion(own)
            kept[i].on = kept[i].on || s.on
            kept[i].url = s.url
            if let token { Keychain.set(token, for: kept[i].id.uuidString) }
            Keychain.delete(s.id.uuidString)
            try? FileManager.default.removeItem(at: Cache.folder(s.id))
        }
        guard kept.count < servers.count else { return }
        servers = kept
        save()
    }

    func removeServer(_ s: Server) {
        for gone in [s] + servers.filter({ $0.via?.parent == s.id }) { onRemoving(gone) }
        forget(s.id)
        Keychain.delete(s.id.uuidString)
        save()
        identities = identities.filter { $0.key.parent != s.id }
        saveIdentities()
        // A copy held back for it comes back.
        reshare()
    }

    /// The servers that are on, which is every one the list, New task and banners reason about.
    var live: [Server] { servers.filter(\.on) }

    /// Off drops the connection and all held of it, so its tasks, cards and banners go;
    /// on connects afresh and reads everything again.
    func setServerOn(_ id: UUID, _ on: Bool) {
        guard let i = servers.firstIndex(where: { $0.id == id }), servers[i].on != on else { return }
        servers[i].on = on
        save()
        if on { start(servers[i]) } else { drop(id) }
        reshare()
    }

    private func forget(_ id: UUID) {
        let gone = Set([id] + servers.filter { $0.via?.parent == id }.map(\.id))
        drop(id)
        shared[id] = nil
        for key in transcripts.keys where gone.contains(key.server) { transcripts[key] = nil }
        serverRead = serverRead.filter { !gone.contains($0.server) }
        servers.removeAll { $0.id == id }
        for server in gone { try? FileManager.default.removeItem(at: Cache.folder(server)) }
    }

    /// Transcripts stay: a session left open across off and on is reloaded by `connected`,
    /// which finds it only through them, and its view never asks again.
    private func drop(_ id: UUID) {
        // Off, not forgotten: transcripts stay for `connected` to reload once
        // the paired server shares them again under the same ids.
        for s in servers where s.via?.parent == id {
            drop(s.id)
            servers.removeAll { $0.id == s.id }
        }
        connections.removeValue(forKey: id)?.stop()
        serverState[id] = nil
        for key in items.keys where key.server == id { items[key] = nil }
        for key in asks.keys where key.server == id { asks[key] = nil }
        for key in secretAsks.keys where key.server == id { secretAsks[key] = nil }
        for key in marks.keys where key.server == id { marks[key] = nil }
        // Or a reconnect inside the poll's gap skips the read that would bring them back.
        for key in marksAt.keys where key.server == id { marksAt[key] = nil }
        for key in tasks.keys where key.server == id { tasks[key] = nil }
        for key in serving.keys where key.server == id { serving[key] = nil }
        for key in queued.keys where key.server == id { queued[key] = nil }
        projects[id] = nil
        bots[id] = nil
        usage[id] = nil
        notify[id] = nil
        // Its queued flags drew over other servers' rows; redraw them raw.
        if heldFlags.removeValue(forKey: id)?.isEmpty == false {
            Task { for s in connections.keys { await loadIndex(s) } }
        }
        loadErrors[id] = nil
        listed.remove(id)
        botsRead.remove(id)
        cached.remove(id)
        awaitingShares.remove(id)
        lost.remove(id)
        downSince[id] = nil
        // Its queued flags drew over other servers' rows; reload those rows raw.
        if heldFlags.removeValue(forKey: id)?.isEmpty == false {
            Task { for s in connections.keys { await loadIndex(s) } }
        }
    }

    /// The Island's machines beyond This Mac, as Wain's window last listed them:
    /// nothing saved, since the window is the list. A login that moved its port
    /// or token reconnects and keeps what is held.
    func follow(_ links: [(server: Server, url: String, token: String)]) {
        for s in servers where s.id != home && !links.contains(where: { $0.server.id == s.id }) { forget(s.id) }
        for link in links {
            let s = link.server
            if let i = servers.firstIndex(where: { $0.id == s.id }) { servers[i].name = s.name } else { servers.append(s) }
            if let held = connections[s.id], held.url == link.url, held.token == link.token { continue }
            connections[s.id]?.stop()
            start(s, read: { (link.url, link.token) })
        }
    }

    /// The name a remote machine goes by beside a title. This Mac has none, which is what says local.
    func machine(_ server: UUID) -> String? {
        server == home ? nil : name(of: server)
    }

    func renameServer(_ id: UUID, to name: String) {
        guard let i = servers.firstIndex(where: { $0.id == id }) else { return }
        servers[i].name = name
        save()
    }

    /// A new token for a server whose old one was refused, tried at once.
    func updateToken(_ id: UUID, _ token: String) {
        Keychain.set(token, for: id.uuidString)
        connections[id]?.update(token: token)
        for s in servers where s.via?.parent == id { connections[s.id]?.update(token: token) }
        reshare()
    }

    func connection(_ server: UUID) -> Connection? { connections[server] }

    /// Mobile data or a hotspot, where a server browser's frames go at lower quality.
    var expensiveNetwork: Bool { path.currentPath.isExpensive }

    func name(of server: UUID) -> String {
        servers.first { $0.id == server }?.name ?? "Server"
    }

    /// iOS drops sockets once the app leaves the screen; coming back reconnects,
    /// and pings one still reading connected, which may be dead without knowing it.
    /// `now` also asks servers that stopped, as a Retry does.
    func resume(now: Bool = false) {
        // Back from the background every socket is down; each gets a fresh grace
        // to come up before anything says it is lost.
        for (id, state) in serverState where state != .connected {
            if case .failed = state { continue }
            lost.remove(id)
            downSince[id] = nil
            track(id, state)
        }
        for c in connections.values { now ? c.retryNow() : c.resume() }
    }

    /// How long a server may stay down before a session on it says so.
    private static let lostAfter: Duration = .seconds(10)

    private func track(_ id: UUID, _ state: Connection.State) {
        switch state {
        case .connected:
            downSince[id] = nil
            lost.remove(id)
            reshare()
        case .failed:
            // Waiting cannot fix a refused token or a version apart.
            lost.insert(id)
            reshare()
        case .connecting, .waiting:
            guard downSince[id] == nil else { return }
            let since = Date()
            downSince[id] = since
            Task {
                try? await Task.sleep(for: Self.lostAfter)
                if downSince[id] == since {
                    lost.insert(id)
                    reshare()
                }
            }
        }
    }

    /// One server's Retry: reconnect where it is down, re-read where it is up.
    func retry(_ server: UUID) async {
        if serverState[server] == .connected {
            await loadIndex(server)
        } else {
            connections[server]?.retryNow()
        }
    }

    func refresh() async {
        for s in servers where serverState[s.id] == .connected {
            await loadShared(s.id)
            await loadIndex(s.id)
            await loadProjects(s.id)
            await loadMarks(s.id, force: true)
        }
    }

    /// A command on one server, for a screen reading what the store does not hold.
    func call<T: Decodable>(_ server: UUID, _ cmd: String, _ args: [String: JSON] = [:], as: T.Type = T.self,
                            timeout: Duration = .seconds(60)) async throws -> T {
        guard let c = connections[server] else { throw WainError("Not connected") }
        return try await c.call(cmd, args, timeout: timeout)
    }

    /// A session this phone just created, from the entry `send_msg` answered with.
    func created(_ server: UUID, _ item: SessionItem) {
        store(SessionKey(server: server, id: item.sessionId), item)
        Task { await loadMarks(server, force: false, only: [item.projectPath]) }
    }

    private func save() {
        UserDefaults.standard.set(try? JSONEncoder().encode(servers.filter { $0.via == nil }), forKey: "servers")
    }

    /// Brings `parent`'s relayed servers in line with what it shares. The Island
    /// follows the app's links instead, which already name these machines.
    func share(_ parent: UUID, _ machines: [Sharing.Machine]) {
        guard home == nil, let p = servers.first(where: { $0.id == parent }), p.via == nil else { return }
        shared[parent] = machines
        // An off server's list is kept for when it comes back, and draws nothing meanwhile.
        guard p.on else { cover(); return }
        let twins = directTwins()
        for s in servers where s.via?.parent == parent && !machines.contains(where: { $0.id == s.via?.machine }) { forget(s.id) }
        for m in machines {
            let via = Via(parent: parent, machine: m.id)
            let id = relayedId(parent, m.id)
            if let i = servers.firstIndex(where: { $0.id == id }) {
                if twinUp(via, twins) { forget(id) } else { servers[i].name = m.name }
                continue
            }
            guard !holdBack(via, twins) else { continue }
            let s = Server(id: id, name: m.name, url: p.url, via: Via(parent: parent, machine: m.id))
            // Listed under the server it goes through.
            let after = servers.lastIndex { $0.id == parent || $0.via?.parent == parent } ?? servers.count - 1
            servers.insert(s, at: after + 1)
            start(s)
        }
        cover()
    }

    /// `covered` from the copies on screen now. Also run after every reshare:
    /// switching a server off drops its copies with no share of its own, which
    /// would leave their twins hidden behind copies that are gone.
    private func cover() {
        let twins = directTwins()
        let copies = Set(servers.compactMap { $0.via.flatMap { identities[$0] }.flatMap { twins[$0] } })
        if copies != covered { covered = copies }
    }

    /// The servers this phone pairs directly, on or off, by the `identity` their welcome
    /// carries: one turned off stays a twin, so its copy through another server stays away too.
    private func directTwins() -> [String: UUID] {
        var twins: [String: UUID] = [:]
        for s in servers where s.via == nil {
            if let token = Keychain.get(s.id.uuidString) { twins[serverId(token: token)] = s.id }
        }
        return twins
    }

    /// A shared machine this phone also pairs directly draws once, the direct way, while that
    /// way works (#1404). A copy on screen goes only once its twin is connected, so a
    /// reconnect never takes away a chat the reader is in. A twin switched off takes its
    /// copy with it, connected or not.
    private func twinUp(_ via: Via, _ twins: [String: UUID]) -> Bool {
        guard let twin = identities[via].flatMap({ twins[$0] }) else { return false }
        return serverState[twin] == .connected || servers.first { $0.id == twin }?.on == false
    }

    /// A copy not on screen stays off while its twin is still coming up, or the sharer is
    /// down too and the copy could do no better: so a launch draws no duplicate, even for a
    /// moment. A twin switched off is never lost, so its copy stays off as long as it does.
    private func holdBack(_ via: Via, _ twins: [String: UUID]) -> Bool {
        guard let twin = identities[via].flatMap({ twins[$0] }) else { return false }
        return !lost.contains(twin) || lost.contains(via.parent)
    }

    /// Runs `share` again on every list held, once per main-actor turn: called from
    /// connection state changes, which `forget` itself sets off.
    private func reshare() {
        guard !resharing else { return }
        resharing = true
        Task {
            resharing = false
            for (parent, machines) in shared { share(parent, machines) }
            cover()
        }
    }

    /// The server an alert tagged `id` reaches: a shared machine's copy held back
    /// is answered by its direct twin, which the server may not have heard of yet.
    func reachable(_ id: UUID) -> UUID {
        guard !servers.contains(where: { $0.id == id }),
              let via = identities.keys.first(where: { relayedId($0.parent, $0.machine) == id }),
              let twin = identities[via].flatMap({ directTwins()[$0] }) else { return id }
        return twin
    }

    private static func savedIdentities() -> [Via: String] {
        UserDefaults.standard.data(forKey: "sharedIdentities").flatMap { try? JSONDecoder().decode([Via: String].self, from: $0) } ?? [:]
    }

    private func saveIdentities() {
        UserDefaults.standard.set(try? JSONEncoder().encode(identities), forKey: "sharedIdentities")
    }

    private func loadShared(_ server: UUID) async {
        guard home == nil, servers.first(where: { $0.id == server })?.via == nil else { return }
        // A server from before sharing answers `unknown command`, and shares nothing.
        let sharing: Sharing? = try? await connections[server]?.call("share_machines")
        if let sharing { share(server, sharing.machines) }
        awaitingShares.remove(server)
    }

    private func start(_ s: Server, read: (() -> (url: String, token: String)?)? = nil, client: String? = nil) {
        // No token saved connects anyway: the server refuses it, which draws as
        // a refused token, and that state is where a new one is pasted.
        let token = read?()?.token ?? Keychain.get((s.via?.parent ?? s.id).uuidString) ?? ""
        let c = Connection(serverId: s.id, url: s.url, token: token)
        c.refresh = read
        c.client = client
        c.via = s.via?.machine
        c.onState = { [weak self] state in
            guard let self else { return }
            serverState[s.id] = state
            track(s.id, state)
            // A server not answering may be the network not answering.
            switch state { case .connecting, .waiting: check(fresh: false); default: break }
            if state == .connected { Task { await self.connected(s.id) } }
        }
        c.onEvent = { [weak self] name, data in self?.handle(s.id, name, data) }
        // A proved new public address (#423) replaces the saved one in
        // place: same row, same token, so a relaunched app dials it first.
        c.onAddress = { [weak self] moved in
            guard let self, s.via == nil, let i = servers.firstIndex(where: { $0.id == s.id }),
                  address(servers[i].url) != address(moved) else { return }
            servers[i].url = moved
            save()
        }
        c.onFrame = { [weak self, weak c] data in self?.browsers.frame(s.id, data, connection: c) }
        connections[s.id] = c
        if s.via == nil { awaitingShares.insert(s.id) }
        restoreList(s.id)
        c.resume()
    }

    // MARK: Cache

    /// What the list last held of a server, so a cold open draws it before any socket is up.
    private struct CachedList: Codable {
        var items: [SessionItem]
        var projects: [Project]
        var bots: [Bot]
        var previews: [String: BotPreview]?
        /// It shared machines, which the next launch waits to hear about before trusting the rest.
        var shares: Bool?
    }

    /// The phone's alone: the Island reads This Mac, which answers before a cache would.
    private func restoreList(_ id: UUID) {
        guard home == nil, !items.keys.contains(where: { $0.server == id }),
              let data = try? Data(contentsOf: Cache.list(id)),
              let held = try? JSONDecoder().decode(CachedList.self, from: data) else { return }
        for item in held.items { items[SessionKey(server: id, id: item.sessionId)] = item }
        projects[id] = held.projects
        bots[id] = held.bots
        for (sid, p) in held.previews ?? [:] { previews[SessionKey(server: id, id: sid)] = p }
        cached.insert(id)
        // Absent from a cache older than the field, which says nothing either way.
        if held.shares == false { awaitingShares.remove(id) }
    }

    /// Writes every live server's list a moment after the last change, off the main thread.
    private func keepList() {
        guard home == nil, !listSaving else { return }
        listSaving = true
        Task {
            try? await Task.sleep(for: .seconds(2))
            listSaving = false
            for s in live {
                // Only what both reads answered: a server not reached yet keeps its file as it was,
                // and a launch trusts this file to say which rows are bots.
                guard read(s.id) else { continue }
                let held = CachedList(items: items.filter { $0.key.server == s.id && $0.value.archived != true }.map(\.value),
                                      projects: projects[s.id] ?? [], bots: bots[s.id] ?? [],
                                      previews: Dictionary(uniqueKeysWithValues: previews.filter { $0.key.server == s.id }.map { ($0.key.id, $0.value) }),
                                      shares: servers.contains { $0.via?.parent == s.id })
                Cache.write(Cache.list(s.id)) { try JSONEncoder().encode(held) }
            }
        }
    }

    /// A transcript as its last read left it, decoded off the main thread.
    private func cachedSnapshot(_ key: SessionKey) async -> Snapshot? {
        guard home == nil else { return nil }
        let url = Cache.transcript(key)
        return await Task.detached(priority: .userInitiated) {
            guard let data = try? Data(contentsOf: url) else { return nil }
            return (try? JSONDecoder().decode(Reply<Snapshot?>.self, from: data))?.ok ?? nil
        }.value
    }

    /// A fresh connection re-reads the index and the tail of every open
    /// transcript, so nothing that happened while it was down is missed.
    private func connected(_ server: UUID) async {
        if let via = servers.first(where: { $0.id == server })?.via, let identity = connections[server]?.welcome?.identity {
            if identities[via] != identity {
                identities[via] = identity
                saveIdentities()
                reshare()
            }
            // Before `onConnected`, so a copy going at once never takes the push handle from its twin.
            if twinUp(via, directTwins()) {
                forget(server)
                return reshare()
            }
        }
        guard servers.contains(where: { $0.id == server }) else { return }
        if server == home { linksMayHaveMoved() }
        onConnected(server)
        Task { await flushHeld(server) }
        if home == nil, alertsOn(server) { Task { await readNotify(server) } }
        Task { await loadBots(server) }
        // Its own task: a sandbox's sessions need not wait on this server's.
        Task { await loadShared(server) }
        // Heard on the old socket, so older than the read below — and a read
        // never moves `modified`, so a stale `completed` would win the tie.
        for key in statuses.keys where key.server == server { statuses[key] = nil }
        await loadIndex(server)
        // Settled rows may have been dismissed or restored while away — a
        // row this read just dropped may have settled under the same write.
        // Detached: `loadSettled` reads every server serially, and missed
        // transcripts below must not wait on an unrelated slow host (#451).
        Task { await loadSettled(server) }
        Task { await loadPreviews(server) }
        // A failed first read holds no transcript, so its error is what remembers it.
        let opened = waiting.filter { $0.server == server }
        waiting.subtract(opened)
        for key in Set(transcripts.keys).union(transcriptErrors.keys).union(opened) where key.server == server { await reload(key) }
        // After the transcripts: a mark costs a `gh` call per repo, missed messages must not wait on it.
        await loadProjects(server)
        await loadBotSpaces(server)
        await loadMarks(server, force: false)
    }

    func loadBots(_ server: UUID) async {
        // A server from before bots answers `unknown command`, and holds none.
        let list: [Bot]? = try? await connections[server]?.call("list_bots")
        botsRead.insert(server)
        guard let list else { return }
        bots[server] = list
        await loadPreviews(server)
    }

    /// Peers predating bot spaces accept old creates and have no assignment command.
    func botSpacesOn(_ server: UUID) -> Bool { connections[server]?.welcome?.botSpaces != nil }

    /// Resolves names from declarations, projects and bot assignments on reachable servers.
    var botSpaceNames: [String] {
        let declared = live.flatMap { declaredBotSpaces[$0.id] ?? [] }
        let tagged = live.flatMap { projects[$0.id] ?? [] }.compactMap(\.space)
        return Set(declared + tagged + allBots.compactMap(\.bot.space)).sorted()
    }

    private func loadBotSpaces(_ server: UUID) async {
        guard botSpacesOn(server) else { return }
        if let names: [String] = try? await connections[server]?.call("list_bot_spaces") {
            declaredBotSpaces[server] = names
        }
    }

    /// Changes the assignment on the bot's own connection.
    func moveBot(_ server: UUID, _ bot: Bot, to space: String?) async {
        guard bot.space != space else { return }
        do {
            let _: JSON = try await call(server, "set_bot_space", ["id": .string(bot.id), "space": space.map(JSON.string) ?? .null])
            await loadBots(server)
        } catch {
            lastError = error.localizedDescription
        }
    }

    /// Refuses an assigned create on an older host before it makes an unassigned bot.
    func botSpaceArgs(_ server: UUID, _ space: String) throws -> [String: JSON] {
        guard !space.isEmpty else { return [:] }
        guard botSpacesOn(server) else { throw WainError("Update \(name(of: server)) to assign its bots to spaces.") }
        return ["space": .string(space)]
    }

    /// Set once the strip under merge cards should stop asking: turned on once, or dismissed.
    static let autoMergeHintKey = "wain.autoMergeHintHidden"

    /// Lets a bot merge pull requests itself, or takes that back: a permission its server writes into its agent's settings.
    func setAutoMerge(_ server: UUID, _ bot: Bot, _ on: Bool) async throws {
        let _: JSON = try await call(server, "set_bot_auto_merge", ["id": .string(bot.id), "on": .bool(on)])
        // Turned on once, the strip under merge cards has said its piece.
        if on { UserDefaults.standard.set(true, forKey: Self.autoMergeHintKey) }
        await loadBots(server)
    }

    /// `delete_bot`, which settles the bot's open chat itself. Answers whether it went.
    func deleteBot(_ server: UUID, _ bot: Bot) async -> Bool {
        do {
            let _: JSON = try await call(server, "delete_bot", ["id": .string(bot.id)])
        } catch {
            lastError = error.localizedDescription
            return false
        }
        await loadBots(server)
        return true
    }

    /// The bot whose chat this session is: one running in its folder.
    func bot(_ key: SessionKey) -> Bot? {
        guard let cwd = items[key]?.cwd else { return nil }
        return bots[key.server]?.first { samePath($0.path, cwd) }
    }

    /// Every live server's bots in the order the desktop set; unplaced ones after,
    /// each server's in its own order, servers in the list's.
    var allBots: [(server: UUID, bot: Bot)] {
        Self.ordered(live.filter { !covered.contains($0.id) }.flatMap { s in (bots[s.id] ?? []).map { (s.id, $0) } })
    }

    /// Sorts on `order`, unplaced last; ties break on position since Swift's sort isn't stable.
    static func ordered(_ rows: [(server: UUID, bot: Bot)]) -> [(server: UUID, bot: Bot)] {
        rows.enumerated()
            .sorted { ($0.element.bot.order ?? .max, $0.offset) < ($1.element.bot.order ?? .max, $1.offset) }
            .map(\.element)
    }

    /// A bot's chat: every unsettled session in its folder, oldest first. The
    /// newest is the one a reply goes to; an agent switch leaves the older ones (`botChat`).
    func botChat(_ server: UUID, _ bot: Bot) -> [SessionKey] {
        items.filter {
            $0.key.server == server && $0.value.archived != true && $0.value.routineRun == nil && samePath($0.value.cwd, bot.path)
        }
            .sorted { ($0.value.created ?? $0.value.modified) < ($1.value.created ?? $1.value.modified) }
            .map(\.key)
    }

    /// A bot's tasks at any depth under any of its chat's sessions, newest
    /// created first at each level; settled ones drop, and a sub-task of one
    /// hangs under the session that adopted it (`crewRows`).
    /// Every live server's, since `--machine` puts a task on another one, which
    /// still names the bot's session as its parent; ids are UUIDs, so they join across servers.
    func botTasks(_ chat: [SessionKey]) -> [SessionKey] {
        // One copy per id: a machine paired directly and shared too lists a task twice,
        // and the one to open is the one whose connection is up.
        var copies: [String: (key: SessionKey, item: SessionItem)] = [:]
        // A routine's run is the bot's own scheduled work, never a task to list.
        for (key, item) in items
        where item.archived != true && item.routineRun == nil && item.parentSessionId.map({ $0 != item.sessionId }) == true {
            if let held = copies[item.sessionId], serverState[held.key.server] == .connected { continue }
            copies[item.sessionId] = (key, item)
        }
        let live = Set(items.filter { $0.value.archived != true }.map(\.key.id))
        var kids: [String: [(key: SessionKey, item: SessionItem)]] = [:]
        for copy in copies.values {
            let parent = copy.item.parentSessionId
            if let p = parent.flatMap({ live.contains($0) ? $0 : nil }) ?? copy.item.adoptedBy ?? parent {
                kids[p, default: []].append(copy)
            }
        }
        var out: [SessionKey] = []
        var seen = Set(chat.map(\.id))
        func walk(_ ids: [String]) {
            let level = ids.flatMap { kids[$0] ?? [] }.sorted { ($0.item.created ?? $0.item.modified) > ($1.item.created ?? $1.item.modified) }
            for kid in level where seen.insert(kid.item.sessionId).inserted {
                out.append(kid.key)
                walk([kid.item.sessionId])
            }
        }
        walk(chat.reversed().map(\.id))
        return out
    }

    /// The first card each hidden one of `tasks` is stopped on. A hidden task has no
    /// row of its own, so its card is drawn in the chat that started it, the desktop's crew.
    func hiddenAsks(_ tasks: [SessionKey]) -> [(key: SessionKey, event: AgentEvent)] {
        tasks.compactMap { k in items[k]?.hidden == true ? cards(k).first.map { (k, $0) } : nil }
    }

    /// Every card a session is stopped on: permission and question cards, then secret ones,
    /// names asked together once.
    func cards(_ key: SessionKey) -> [AgentEvent] { oneCardEach((asks[key] ?? []) + (secretAsks[key] ?? [])) }

    /// Whether the session's agent waits on a login card of its own (#168).
    func asksLogin(_ key: SessionKey) -> Bool {
        secretAsks[key]?.contains { if case .loginRequested = $0.payload { true } else { false } } ?? false
    }

    // MARK: Notifications (#224)

    /// Each server's switches and chats' own settings, from one that decides alerts.
    private(set) var notify: [UUID: NotifyState] = [:]

    /// Whether `server` decides alerts itself and keeps the reader's switches.
    func alertsOn(_ server: UUID) -> Bool { connections[server]?.welcome?.alerts != nil }

    /// The newest copy of the switches any server holds; all on where none says.
    var toggles: Toggles { Self.newest(notify.values.map(\.toggles)) }

    nonisolated static func newest(_ copies: [Toggles]) -> Toggles { copies.max { ($0.at ?? "") < ($1.at ?? "") } ?? Toggles() }

    private func readNotify(_ server: UUID) async {
        guard let state: NotifyState = try? await call(server, "notify_state") else { return }
        putNotify(server, state)
        carryOver()
    }

    private func putNotify(_ server: UUID, _ state: NotifyState) {
        guard connections[server] != nil else { return }
        notify[server] = state
        spreadToggles()
    }

    /// Carries the newest switches to every server holding an older copy.
    private func spreadToggles() {
        let newest = toggles
        guard let at = newest.at else { return }
        for (server, state) in notify where (state.toggles.at ?? "") < at { sendToggles(newest, to: server) }
    }

    private func sendToggles(_ toggles: Toggles, to server: UUID) {
        Task {
            if let state: NotifyState = try? await call(server, "set_notify_toggles", ["toggles": toggles.json]) {
                notify[server] = state
            }
        }
    }

    /// Moves the switches on every server, stamped now so they win everywhere.
    func setToggles(_ next: Toggles, at: String = Store.stamp()) {
        var stamped = next
        stamped.at = at
        for server in notify.keys {
            notify[server]?.toggles = stamped
            sendToggles(stamped, to: server)
        }
    }

    /// The server's own clock format, so stamps from every device compare as strings.
    nonisolated static func stamp(_ date: Date = .now) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: date)
    }

    /// The four switches start as the old per-kind ones left them (#224): one starts off only where
    /// every switch it replaces was off. Once per phone, and only while no device has set them yet.
    private func carryOver() {
        let key = "notify.carried"
        guard !UserDefaults.standard.bool(forKey: key), !notify.isEmpty else { return }
        UserDefaults.standard.set(true, forKey: key)
        guard toggles.at == nil else { return }
        let carried = Self.carried { UserDefaults.standard.object(forKey: "notify.\($0)") as? Bool ?? true }
        if carried != Toggles() { setToggles(carried, at: Self.carriedAt) }
    }

    /// The carried switches' stamp: older than any a device makes, so a choice made anywhere wins
    /// over them wherever the two meet, however late a server holding it answers.
    nonisolated static let carriedAt = "1970-01-01T00:00:00.000Z"

    /// The old kinds each switch replaces: `done` was every finished turn, failed ones included.
    nonisolated static func carried(_ on: (String) -> Bool) -> Toggles {
        Toggles(asks: on("permission") || on("question"), messages: on("done"), ready: on("ready"), failures: on("done"))
    }

    /// A chat's own setting: the session's, else its bot's. Never one that ran out.
    func chatSetting(_ server: UUID, _ sessionId: String?, bot: String? = nil) -> ChatSetting? {
        let chats = notify[server]?.chats.filter { $0.live() } ?? []
        return chats.first { $0.chat == sessionId } ?? bot.flatMap { b in chats.first { $0.chat == "bot:\(b)" } }
    }

    /// Puts a chat back on the switches, or, for an Undo, back to what a bot's change replaced.
    func setChat(_ server: UUID, _ chat: String, _ previous: ChatSetting? = nil) async throws {
        notify[server] = try await call(server, "set_chat_notify", [
            "chat": .string(chat), "mode": previous.map { JSON.string($0.mode) } ?? .null,
            "until": previous?.until.map(JSON.string) ?? .null,
        ])
    }

    /// Each bot chat's newest reply and unread count, read off the log's end by its server.
    private(set) var previews: [SessionKey: BotPreview] = [:] { didSet { keepList() } }

    func loadPreviews(_ server: UUID) async {
        let chats = (bots[server] ?? []).compactMap { botChat(server, $0).last }
        guard !chats.isEmpty,
              let read: [String: BotPreview] = try? await call(server, "bot_previews", ["sessionIds": .array(chats.map { .string($0.id) })])
        else { return }
        for (id, p) in read { previews[SessionKey(server: server, id: id)] = p }
    }

    /// Reads a repo's PR marks if none are held, for a merge card on a repo no row lists.
    func ensureMarks(_ server: UUID, _ path: String) async {
        await loadMarks(server, force: false, only: [path])
    }

    /// Reads a repo's PR marks now, after the PR sheet moved one, so rows don't wait for the next poll.
    func refreshMarks(_ server: UUID, _ path: String) async {
        await loadMarks(server, force: true, only: [path])
    }

    /// Whether a repo's marks have been read at all: a PR missing from them then is one GitHub no longer lists.
    func marksRead(_ server: UUID, _ path: String) -> Bool { marks[ProjectKey(server: server, path: path)] != nil }

    /// Lands a bot task's PR. The server settles the task and removes its
    /// worktree once it lands (`settle`), wherever the task runs: a task on
    /// another machine is one this phone may hold no row for.
    func mergeTask(_ server: UUID, taskId: String, cwd: String, number: Int, branch: String, method: String) async -> Bool {
        let settling: JSON
        do {
            settling = try await call(server, "merge_pr", ["cwd": .string(cwd), "number": JSON(number), "method": .string(method),
                                                           "settle": .string(taskId)],
                                      timeout: .seconds(120))
        } catch {
            lastError = error.localizedDescription
            return false
        }
        await loadMarks(server, force: true, only: [cwd])
        // A server from before `settle` answers null: settle a task it holds from
        // here, off the tree's own HEAD, and remove the tree only where it is clean.
        let key = SessionKey(server: server, id: taskId)
        guard settling != .bool(true), let item = items[key], item.archived != true, !item.busy else { return true }
        let removed = item.worktreeRemoved ?? false
        let observed = removed ? nil : (try? await call(server, "work_status", ["cwd": .string(item.cwd)]) as WorkStatus)?.branch
        guard removed || observed != nil,
              sessionBranch(branch: item.branch, worktreeName: item.worktreeName, worktreeRemoved: removed, observed: observed) == branch
        else { return true }
        _ = try? await call(server, "set_session_flags", ["sessionId": .string(taskId), "archived": true], as: JSON.self)
        if item.worktreeName != nil, !removed,
           let d: WorktreeDisposition = try? await call(server, "worktree_disposition", ["sessionId": .string(taskId)]),
           !d.exists || (d.changedFiles == 0 && d.unpushedCommits == 0) {
            _ = try? await call(server, "remove_session_worktree", ["sessionId": .string(taskId)], as: JSON.self)
        }
        return true
    }

    private struct WorktreeDisposition: Decodable {
        let exists: Bool
        let changedFiles: Int
        let unpushedCommits: Int
    }

    /// A project list a command answered with, such as `add_project`'s.
    func attached(_ server: UUID, _ list: [Project]) { projects[server] = list }

    private func loadProjects(_ server: UUID) async {
        if let list: [Project] = try? await connections[server]?.call("list_projects", [:]) { projects[server] = list }
    }

    // MARK: PR marks

    /// The repos the list draws sessions from on one server.
    private func repos(_ server: UUID) -> Set<String> {
        Set(items.filter { $0.key.server == server && $0.value.hidden != true && $0.value.archived != true }.map(\.value.projectPath))
    }

    /// One `pr_marks` per repo, the desktop's `usePrMarks`: fresh for two
    /// minutes unless forced. A failed read changes nothing — no `gh`, no
    /// GitHub remote, logged out — and the last good marks stay on screen.
    private func loadMarks(_ server: UUID, force: Bool, only: Set<String>? = nil) async {
        guard let c = connections[server] else { return }
        for path in only ?? repos(server) {
            let key = ProjectKey(server: server, path: path)
            // ponytail: a forced read landing on one in flight is dropped, not queued
            // behind it as the desktop does; the next poll or turn end catches up.
            if marking.contains(key) { continue }
            if !force, let at = marksAt[key], Date().timeIntervalSince(at) < 120 { continue }
            marking.insert(key)
            defer { marking.remove(key) }
            guard let list: [PrMark] = try? await c.call("pr_marks", ["cwd": .string(path)]) else { continue }
            marks[key] = Dictionary(grouping: list, by: \.headRefName).compactMapValues(pickMark)
            marksAt[key] = Date()
        }
    }

    /// Re-reads every repo holding an open PR — the only mark that changes on
    /// its own, as checks report or someone merges. Called every 30s while the
    /// app is on screen, and once on coming back.
    func pollMarks() async {
        for s in servers where serverState[s.id] == .connected {
            // Every repo whose marks are held, not the list's alone: a bot's tasks are hidden,
            // and their merge cards read marks the list never asks for (`ensureMarks`).
            let open = Set(marks.keys.filter { $0.server == s.id }.map(\.path)).filter { path in
                let key = ProjectKey(server: s.id, path: path)
                return marks[key]?.values.contains { $0.state == "OPEN" } == true
                    && Date().timeIntervalSince(marksAt[key] ?? .distantPast) >= 30
            }
            if !open.isEmpty { await loadMarks(s.id, force: true, only: open) }
        }
    }

    func prMark(_ key: SessionKey, _ item: SessionItem) -> PrMark? {
        // The sidebar's guess: no observed HEAD, which would cost a spawn per row.
        let mark = sessionBranch(branch: item.branch, worktreeName: item.worktreeName, worktreeRemoved: item.worktreeRemoved ?? false, observed: nil)
            .flatMap { marks[ProjectKey(server: key.server, path: item.projectPath)]?[$0] }
        // A PR this session put away marks none of its rows or cards (#451).
        return mark.flatMap { m in (item.dismissedPrs ?? []).contains { $0.url == m.url } ? nil : m }
    }

    /// The PR a task answers for: none for a subtask on its parent's branch, whose PR
    /// the parent's row carries, so no second mark, Merge or card. The parent is the
    /// task `item` hangs under now (its live parent, else the one that adopted it);
    /// a settled parent carries no row, so the subtask keeps its PR then.
    func taskPr(_ key: SessionKey, _ item: SessionItem) -> PrMark? {
        guard let pr = prMark(key, item) else { return nil }
        func held(_ id: String) -> SessionItem? {
            if let k = items.keys.first(where: { $0.id == id && $0.server == key.server }) { return items[k] }
            return items.keys.first { $0.id == id }.flatMap { items[$0] }
        }
        let parentId: String?
        if let p = item.parentSessionId, let heldParent = held(p), heldParent.archived != true {
            parentId = p
        } else {
            parentId = item.adoptedBy ?? item.parentSessionId
        }
        guard let pid = parentId, pid != item.sessionId, let parent = held(pid), parent.archived != true,
              let parentPr = prMark(SessionKey(server: key.server, id: pid), parent),
              parentPr.url == pr.url, parentPr.number == pr.number else { return pr }
        return nil
    }

    /// One server's held flags, read whole. Best effort: an older server
    /// refuses the command and holds nothing for this phone to draw.
    private func loadHeld(_ server: UUID) async {
        guard let c = connections[server] else { return }
        guard let flags: [HeldFlag] = try? await c.call("held_session_flags", [:], as: [HeldFlag].self) else { return }
        let dropped = Set(heldFlags[server] ?? []).subtracting(flags)
        heldFlags[server] = flags
        reoverlayHeld()
        // A flag that went away without its owner writing leaves no event to restore the row.
        if !dropped.isEmpty { for s in connections.keys { await loadIndex(s) } }
    }

    /// Every row redrawn with each server's queued flags over it. A row a
    /// queued delete ends goes; a flush's own `session_changed` restores
    /// what the flag then writes for real.
    private func reoverlayHeld() {
        let flags = heldFlags.values.flatMap { $0 }
        guard !flags.isEmpty else { return }
        items = items.compactMapValues { $0.overlayingHeld(flags) }
    }

    private func loadIndex(_ server: UUID) async {
        guard let c = connections[server] else { return }
        let epoch = dismissalEpoch
        do {
            let list: [SessionItem] = try await c.call("list_session_index_items", ["archived": false])
            await loadHeld(server)
            // Settled rows are the settled view's to replace; this read never holds them.
            // Built apart and written once, so the list redraws once rather than per row.
            var next = items.filter { $0.key.server != server || $0.value.archived == true }
            for item in list {
                let key = SessionKey(server: server, id: item.sessionId)
                if !deleted.contains(key) { next[key] = merged(key, item, epoch: epoch).overlayingHeld(allHeld) }
            }
            items = next
            loadErrors[server] = nil
            listed.insert(server)
        } catch {
            // The rows already listed stay; the list says this read failed beside them.
            loadErrors[server] = error.localizedDescription
        }
    }

    /// Settled sessions, read only when the settled view asks: the live read
    /// leaves them out, and its next pass clears them again.
    func loadSettled() async {
        for s in servers where serverState[s.id] == .connected { await loadSettled(s.id) }
    }

    /// One server's settled sessions. A second read for a host already being
    /// read returns at once: connect, cards and the settled view overlap here.
    func loadSettled(_ server: UUID) async {
        guard settlingHosts.insert(server).inserted else { return }
        defer { settlingHosts.remove(server) }
        guard serverState[server] == .connected else { return }
        let epoch = dismissalEpoch
        // Rows held before the read; one the reply leaves out was deleted, unless an event
        // moved it meanwhile. Unsettling leaves `modified` alone, so `archived` is read again too.
        let held = items.filter { $0.key.server == server && $0.value.archived == true }.mapValues(\.modified)
        guard let list: [SessionItem] = try? await call(server, "list_session_index_items", ["archived": true]) else { return }
        let listed = Set(list.map(\.sessionId))
        for (key, modified) in held where !listed.contains(key.id) {
            if let now = items[key], now.archived == true, now.modified == modified { items[key] = nil }
        }
        for item in list {
            let key = SessionKey(server: server, id: item.sessionId)
            if let overlaid = item.overlayingHeld(allHeld) {
                store(key, overlaid, epoch: epoch)
            } else {
                items[key] = nil
            }
        }
    }

    /// Writes an entry read off the index. A status event that arrived while
    /// the read was out is newer than it, so it wins.
    private func store(_ key: SessionKey, _ read: SessionItem, epoch: Int? = nil) {
        if !deleted.contains(key) { items[key] = merged(key, read, epoch: epoch) }
    }

    private func merged(_ key: SessionKey, _ read: SessionItem, epoch: Int? = nil) -> SessionItem {
        dropStalePick(key, read)
        var item = read
        // A read sampled before a live dismissal holds older dismissals than
        // the row an event installed since. Dismissal writes leave `modified`
        // unchanged, so the epoch is what tells them apart.
        if let held = items[key],
           read.modified < held.modified || (dismissalEpochs[key] ?? 0) > (epoch ?? dismissalEpoch) {
            item.dismissedPrs = held.dismissedPrs
        }
        if let s = statuses[key], let m = s.modified, m >= item.modified {
            item.status = s.status
            item.modified = m
            item.finished = s.finished ?? item.finished
        }
        return item
    }

    // MARK: Sessions

    /// What the list draws, in the desktop sidebar's project groups (#453):
    /// the live sessions, or the settled ones, narrowed to one project by name
    /// when one is picked — by name, so a repo checked out on two machines is
    /// one project.
    func runs(project: String?, settled: Bool = false, servers: Set<UUID>? = nil) -> [SessionGroupRun] {
        // A bot's chat is its row in the Bots section, never a task row.
        let chats = Dictionary(uniqueKeysWithValues: bots.map { ($0.key, $0.value.map(\.path)) })
        let list = items.filter { key, item in
            item.hidden != true && (item.archived == true) == settled
                && (project.map { $0 == item.project } ?? true)
                && !(settled == false && (chats[key.server] ?? []).contains { samePath($0, item.cwd) })
                // The index lands before the bots, and a bot's chat would draw as a task row until they do.
                && (settled || known(key.server))
                && !covered.contains(key.server)
                && (servers?.contains(key.server) ?? true)
        }.map { (key: $0.key, item: $0.value) }
        return projectRuns(list, pins: !settled, stage: { stage($0.key, $0.item) },
                           group: { groupOf($0, servers: servers) }, order: projectGroupOrder(servers))
    }

    /// A project's identity here, the desktop's `projectKey`: its remote where
    /// the server reports one, else this machine's path for it.
    private func keyOf(_ p: Project, _ server: UUID) -> String {
        p.remote ?? "\(server.uuidString)|\(p.path)"
    }

    /// Every checkout of the group `key`, across the shown machines.
    private func checkouts(of key: String, servers: Set<UUID>? = nil) -> [(server: UUID, project: Project)] {
        let shown = servers ?? Set(projects.keys)
        return self.servers.map(\.id).filter { shown.contains($0) }
            .flatMap { s in (projects[s] ?? []).map { (s, $0) } }
            .filter { keyOf($0.project, $0.server) == key }
    }

    /// The group a session belongs to: its project's label and collapsed state
    /// inherited across its checkouts on the shown machines, the desktop's
    /// `inheritGroupPrefs` — the first connected checkout is authoritative, so
    /// an unreachable one's stale flag cannot veto an expansion.
    private func groupOf(_ e: Entry, servers: Set<UUID>? = nil) -> (key: String, label: String, collapsed: Bool, attached: Bool, lead: ProjectKey?) {
        let path = e.item.projectPath
        if path.isEmpty { return ("", "No project", false, false, nil) }
        guard let p = (projects[e.key.server] ?? []).first(where: { $0.path == path }) else {
            return ("\(e.key.server.uuidString)|\(path)", (path as NSString).lastPathComponent, false, false, ProjectKey(server: e.key.server, path: path))
        }
        let key = keyOf(p, e.key.server)
        var sibs = checkouts(of: key, servers: servers)
        if sibs.isEmpty { sibs = checkouts(of: key) }
        let pool = sibs.filter { serverState[$0.server] == .connected }
        let authority = (pool.isEmpty ? sibs : pool)
        // Each field's newest write wins, clear included (#453 review); the
        // connected-first rule only breaks writes predating the stamps.
        // Ranked by instant with bytewise payload ties (#453 review): a
        // malformed or offset-formatted stamp must not outrank a valid UTC
        // one, and equal stamps resolve as the server resolves them.
        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        func labelLess(_ a: String?, _ b: String?) -> Bool {
            let ea = [UInt8]((a ?? "").utf8), eb = [UInt8]((b ?? "").utf8)
            for i in 0..<min(ea.count, eb.count) where ea[i] != eb[i] { return ea[i] < eb[i] }
            return ea.count < eb.count
        }
        typealias Stamp = (project: Project, date: Date)
        func stamped(_ at: (Project) -> String?) -> [Stamp] {
            sibs.map(\.project).compactMap { (p: Project) -> Stamp? in
                guard let raw = at(p), let date = fmt.date(from: raw) else { return nil }
                return (p, date)
            }
        }
        // Typed parts throughout (#474): Xcode 26.3 gave up type-checking the
        // label's one-expression `??` chain and broke every release build.
        let labelWinner: Project? = stamped(\.labelAt).max(by: { (a: Stamp, b: Stamp) -> Bool in
            if a.date != b.date { return a.date < b.date }
            return labelLess(a.project.displayName, b.project.displayName)
        })?.project
        let collapsedWinner: Project? = stamped(\.collapsedAt).max(by: { (a: Stamp, b: Stamp) -> Bool in
            if a.date != b.date { return a.date < b.date }
            let aCollapsed: Bool = a.project.collapsed ?? false
            let bCollapsed: Bool = b.project.collapsed ?? false
            return !aCollapsed && bCollapsed
        })?.project
        let connected = serverState[e.key.server] == .connected
        let stampedLabel: String? = labelWinner.map { (w: Project) -> String in w.displayName ?? w.name }
        let liveLabel: String? = connected ? p.displayName : nil
        let authorityLabel: String? = authority.lazy.compactMap { $0.project.displayName }.first
        let anyLabel: String? = sibs.lazy.compactMap { $0.project.displayName }.first
        let label: String = stampedLabel ?? liveLabel ?? authorityLabel ?? anyLabel ?? p.name
        let collapsed: Bool = collapsedWinner.map { $0.collapsed == true } ?? (authority.first?.project.collapsed == true)
        return (key, label, collapsed, true, ProjectKey(server: e.key.server, path: path))
    }

    /// The merged group order as this device last arranged it (#453 review):
    /// a per-host list cannot express A on one host ordered against B on
    /// another, so the merged order persists here, as the desktop's does.
    var storedGroupOrder: [String] = UserDefaults.standard.stringArray(forKey: "wain.projectGroupOrder") ?? [] {
        didSet { UserDefaults.standard.set(storedGroupOrder, forKey: "wain.projectGroupOrder") }
    }

    /// Group keys: the stored merged order first, then any group the shown
    /// machines' project lists first meet afterward.
    func projectGroupOrder(_ servers: Set<UUID>? = nil) -> [String] {
        let shown = servers ?? Set(projects.keys)
        var order = storedGroupOrder.filter { !$0.isEmpty }
        for s in self.servers.map(\.id) where shown.contains(s) {
            for p in projects[s] ?? [] where !order.contains(keyOf(p, s)) { order.append(keyOf(p, s)) }
        }
        return order
    }

    /// One revision for a whole group action (#453 review): now, advanced
    /// past every stamp the group already carries, so no host's clock can
    /// let an older action win. The server advances past its own stamp again.
    /// Revisions already handed out this session, per group (#453 review):
    /// two edits in flight must not share one, or the tie-break would let
    /// the earlier intent win over the later.
    private var issuedGroupRevisions: [String: Int64] = [:]

    private func nextGroupRevision(_ key: String) -> String {
        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        // Integer epoch milliseconds, as the server stores them: holding
        // raw Dates could land two revisions inside one truncated stamp.
        var ms = Int64(Date().timeIntervalSince1970 * 1000)
        let newestMs = checkouts(of: key)
            .flatMap { [$0.project.labelAt, $0.project.collapsedAt] }
            .compactMap { $0 }.compactMap { fmt.date(from: $0) }
            .map { Int64($0.timeIntervalSince1970 * 1000) }.max()
        if let newestMs, ms <= newestMs { ms = newestMs + 1 }
        if let issued = issuedGroupRevisions[key], ms <= issued { ms = issued + 1 }
        issuedGroupRevisions[key] = ms
        return fmt.string(from: Date(timeIntervalSince1970: Double(ms) / 1000))
    }

    /// Renames a group on every checkout it spans (#453); a blank name clears
    /// back to the folder name. Display only — no path or repo moves.
    func renameProjectGroup(_ key: String, name: String?, servers: Set<UUID>? = nil) async {
        let at = nextGroupRevision(key)
        for c in checkouts(of: key, servers: servers) {
            if let list: [Project] = try? await call(c.server, "rename_project",
                                                     ["path": .string(c.project.path), "name": name.map(JSON.string) ?? .null, "at": .string(at)]) {
                projects[c.server] = list
            }
        }
    }

    /// Collapses or expands a group on every checkout it spans. Sessions keep running.
    func setProjectCollapsed(_ key: String, _ collapsed: Bool, servers: Set<UUID>? = nil) async {
        let at = nextGroupRevision(key)
        for c in checkouts(of: key, servers: servers) {
            if let list: [Project] = try? await call(c.server, "set_project_collapsed",
                                                     ["path": .string(c.project.path), "collapsed": .bool(collapsed), "at": .string(at)]) {
                projects[c.server] = list
            }
        }
    }

    /// Moves a dragged group beside `target` (#453), then each shown machine's
    /// own list takes the same places, one checkout at a time.
    func moveProjectGroup(_ key: String, beside target: String, after: Bool, servers: Set<UUID>? = nil) async {
        var order = projectGroupOrder(servers)
        guard let from = order.firstIndex(of: key), let t = order.firstIndex(of: target) else { return }
        order.remove(at: from)
        let at = after ? (t > from ? t : t + 1) : (t > from ? t - 1 : t)
        order.insert(key, at: max(0, min(at, order.count)))
        storedGroupOrder = order
        let shown = servers ?? Set(projects.keys)
        for s in self.servers.map(\.id) where shown.contains(s) {
            var share = (projects[s] ?? []).map { (keyOf($0, s), $0.path) }
            let wanted = order.flatMap { k in share.filter { $0.0 == k }.map(\.1) }
            for (i, path) in wanted.enumerated() {
                guard let cur = share.firstIndex(where: { $0.1 == path }), cur != i else { continue }
                if let list: [Project] = try? await call(s, "move_project",
                                                         ["path": .string(path), "delta": .number(Double(i - cur))]) {
                    projects[s] = list
                }
                share.insert(share.remove(at: cur), at: i)
            }
        }
    }

    /// The desktop's `sessionState`: a merged PR holds its session whatever
    /// the turn says, and running checks outrank the PR being open.
    private func stage(_ key: SessionKey, _ item: SessionItem) -> Stage {
        if isAsking(key) { return .asking }
        let mark = prMark(key, item)
        let open = mark?.state == "OPEN" ? mark : nil
        if open == nil && mark?.state == "MERGED" { return .merged }
        if item.status == "completed" { return open == nil ? .completed : .unreadPr }
        guard let open else { return .idle }
        return open.checksState == "RUNNING" ? .checks : .pr
    }

    func isAsking(_ key: SessionKey) -> Bool { !cards(key).isEmpty }

    /// Background work the agent waits on: tasks, unless they are only a
    /// server left up for the reader, which waits on the reader instead.
    func inBackground(_ key: SessionKey) -> Bool {
        !(tasks[key] ?? []).isEmpty && (serving[key] ?? []).isEmpty
    }

    func open(_ key: SessionKey) async {
        await load(key)
        if items[key]?.status == "completed" {
            items[key]?.status = "idle"
            _ = try? await connections[key.server]?.call("mark_session_read", ["sessionId": .string(key.id), "read": true], as: JSON.self)
        }
    }

    /// Where one conversation was last read, kept on its server: its newest seen
    /// session and event. `bot` names a bot chat, whose conversation spans every
    /// session it switched agent through; nil is a task's own session.
    func readMark(_ key: SessionKey, bot: String?) async -> ReadMark? {
        let args: [String: JSON] = ["sessionId": .string(key.id), "botId": bot.map { .string($0) } ?? .null]
        return try? await call(key.server, "read_mark", args, as: ReadMark?.self)
    }

    /// Moves a conversation's mark forward to one event the reader reached.
    func saveReadMark(_ key: SessionKey, bot: String?, sessionId: String, seq: Int, ts: String) {
        let args: [String: JSON] = [
            "sessionId": .string(sessionId), "seq": .number(Double(seq)), "ts": .string(ts),
            "botId": bot.map { .string($0) } ?? .null,
        ]
        Task { _ = try? await call(key.server, "set_read_mark", args, as: JSON.self) }
    }

    // MARK: Row menu — the desktop sidebar's `RowMenu`, through the same commands

    /// A dismissal write's answer, kept on the row: a reopened sheet reads the
    /// same list without a re-list, and the next index read agrees with it.
    /// The epoch a dismissal write to `key` starts from, to hand its reply.
    func dismissalEpoch(_ key: SessionKey) -> Int { dismissalEpochs[key] ?? 0 }

    func setDismissedPrs(_ key: SessionKey, _ prs: [DismissedPr], since epoch: Int) {
        // A reply sampled before another client's write loses to the event
        // that write already applied: applying it would put that dismissal
        // back. Untouched, its own event still carries this write (#451).
        guard (dismissalEpochs[key] ?? 0) == epoch else { return }
        // A reply arriving before its session_changed is the live write here:
        // bump the epoch now, or the event sees equal URLs and skips its bump.
        if items[key]?.dismissedPrs != prs {
            dismissalEpoch += 1
            dismissalEpochs[key] = dismissalEpoch
        }
        items[key]?.dismissedPrs = prs
    }

    /// Writes a row's flags. The answer replaces the row here; `session_changed` carries it to other clients.
    func setFlags(_ key: SessionKey, _ flags: [String: JSON]) async {
        do {
            let item = try await call(key.server, "set_session_flags", flags.merging(["sessionId": .string(key.id)]) { $1 },
                                      as: SessionItem?.self)
            if let item { items[key] = merged(key, item) }
        } catch { lastError = error.localizedDescription }
    }

    /// Puts a session to sleep (#396): stop its turn, tasks, agent, terminals
    /// and what they started, keeping the conversation. With work live the
    /// server stops nothing and answers `blocked`; those lines are put to
    /// the reader first, and only then is the ask repeated confirmed. The
    /// answer's item replaces the row unless a newer write already landed,
    /// and `stopped` is shown — nothing interrupted goes unannounced.
    func sleep(_ key: SessionKey, confirmedToken: String? = nil) async {
        do {
            var args: [String: JSON] = ["sessionId": .string(key.id)]
            if let confirmedToken { args["blockedToken"] = .string(confirmedToken) }
            let outcome = try await call(key.server, "sleep_session", args, as: SleepOutcome.self)
            if outcome.sleeping != true, let blocked = outcome.blocked, !blocked.isEmpty {
                // Unconfirmed, or confirmed against a list that has since
                // changed: either way the reader sees the current lines first.
                sleepAsk = (key, blocked, outcome.blockedToken)
                return
            }
            // A stale reply (a newer wake already landed) applies and
            // announces nothing: the session it describes no longer exists.
            if applySleepOutcome(key, outcome), outcome.sleeping == true,
               let stopped = outcome.stopped, !stopped.isEmpty {
                sleepNote = stopped.joined(separator: ". ") + "."
            }
        } catch { lastError = error.localizedDescription }
    }

    /// Wakes a sleeping session (#396). The next send resumes it.
    func wake(_ key: SessionKey) async {
        do {
            let outcome = try await call(key.server, "wake_session", ["sessionId": .string(key.id)], as: SleepOutcome.self)
            applySleepOutcome(key, outcome)
        } catch { lastError = error.localizedDescription }
    }

    /// A sleep/wake answer's item, unless a newer write already landed:
    /// sleep and wake both move `modified`, so a delayed reply loses on it.
    /// Answers whether it applied, for the caller's notice.
    @discardableResult
    private func applySleepOutcome(_ key: SessionKey, _ outcome: SleepOutcome) -> Bool {
        guard let item = outcome.item else { return false }
        if let current = items[key], item.modified < current.modified { return false }
        items[key] = merged(key, item)
        return true
    }

    /// Takes a read, finished session's unread mark back. Set here at once, ahead of the server's
    /// `session_changed`, and put back where the write failed or moved nothing (`null`).
    func markUnread(_ key: SessionKey) async {
        let was = items[key]?.status, heard = statusHeard[key]
        items[key]?.status = "completed"
        // Only where no status event landed meanwhile: one is newer than `was`, and a turn
        // finishing elsewhere makes the server answer null with a real unread mark to keep.
        func restore(_ was: String?) {
            if let was, statusHeard[key] == heard { items[key]?.status = was }
        }
        do {
            let moved = try await call(key.server, "mark_session_read", ["sessionId": .string(key.id), "read": false], as: JSON.self)
            if moved == .null { restore(was) }
        } catch {
            restore(was)
            lastError = error.localizedDescription
        }
    }

    /// Copies a session onto a new id, `worktree` giving the copy a tree of its own.
    /// Answers the fork's key; nothing spawns until its first send.
    func fork(_ key: SessionKey, worktree: Bool) async -> SessionKey? {
        do {
            // The app picks the id and the CLI adopts it, as for a new session.
            let item: SessionItem = try await call(key.server, "fork_session", [
                "sessionId": .string(key.id), "forkId": .string(UUID().uuidString.lowercased()), "worktree": .bool(worktree),
            ], timeout: .seconds(120))
            created(key.server, item)
            return SessionKey(server: key.server, id: item.sessionId)
        } catch {
            lastError = error.localizedDescription
            return nil
        }
    }

    /// Cuts a spawned session loose from its parent, so the list stops nesting it.
    func detach(_ key: SessionKey) async {
        do {
            if let item = try await call(key.server, "detach_session", ["sessionId": .string(key.id)], as: SessionItem?.self) {
                items[key] = merged(key, item)
            }
        } catch { lastError = error.localizedDescription }
    }

    /// The bots a row can be handed to: on its own server, with a chat to hang under.
    /// None for a settled row, a bot's own chat or a task already in a bot's tree —
    /// the server refuses each, so the menu never offers it (`attach_to_bot`).
    func attachTargets(_ key: SessionKey, _ item: SessionItem) -> [Bot] {
        guard item.archived != true, !inBotTree(key) else { return [] }
        return (bots[key.server] ?? []).filter { !botChat(key.server, $0).isEmpty }
    }

    /// Whether `key` is a bot's chat or descends from one, through parents this
    /// server lists. Bounded as the server's walk is, so a cycle costs a wrong answer.
    private func inBotTree(_ key: SessionKey) -> Bool {
        var at: SessionKey? = key
        for _ in 0..<8 {
            guard let k = at, let item = items[k] else { return false }
            if bot(k) != nil { return true }
            at = (item.parentSessionId ?? item.adoptedBy).map { SessionKey(server: k.server, id: $0) }
        }
        return false
    }

    /// Hands a task to a bot, detach's reverse: it comes back hidden under the bot's chat,
    /// which takes it off the list and into the bot's Tasks.
    func attach(_ key: SessionKey, to bot: Bot) async {
        do {
            let item = try await call(key.server, "attach_session", ["sessionId": .string(key.id), "bot": .string(bot.id)],
                                      as: SessionItem?.self)
            if let item { items[key] = merged(key, item) }
        } catch { lastError = error.localizedDescription }
    }

    /// Deletes a session for good, its hidden children with it; false where the server refused.
    /// The row goes once the server agrees; `session_deleted` tells every other client.
    func delete(_ key: SessionKey) async -> Bool {
        do {
            _ = try await call(key.server, "delete_session", ["sessionId": .string(key.id)], as: JSON.self)
        } catch {
            lastError = error.localizedDescription
            return false
        }
        forget(key)
        return true
    }

    /// Drops a deleted session's row, here or from `session_deleted`.
    private func forget(_ key: SessionKey) {
        deleted.insert(key)
        items[key] = nil
        asks[key] = nil
        secretAsks[key] = nil
    }

    /// Lets go of every transcript held but `kept`'s. The Island's close: held, each
    /// grew by every event its session sent, and a day of them stayed in memory.
    func dropTranscripts(keeping kept: SessionKey?) {
        transcripts = transcripts.filter { $0.key == kept }
        serverRead = serverRead.filter { $0 == kept }
        transcriptErrors = [:]
        olderErrors = [:]
        drops += 1
        self.kept = kept
    }

    /// Starts following a transcript without marking the session read.
    /// What was read last time draws at once, and the read lays the newest turns over it.
    func load(_ key: SessionKey) async {
        guard transcripts[key] == nil else { return }
        if let held = await cachedSnapshot(key), transcripts[key] == nil {
            var t = Transcript(olderBefore: held.olderBefore)
            for e in held.events { t.append(e) }
            transcripts[key] = t
        }
        // Down, the connect reads it: a read now only fails, and says so under what the cache drew.
        guard serverState[key.server] == .connected else {
            waiting.insert(key)
            return
        }
        await reload(key)
    }

    /// Whether a transcript read is out with nothing held to show: the skeleton's cue.
    func isLoading(_ key: SessionKey) -> Bool { transcripts[key] == nil && transcriptErrors[key] == nil }

    /// A transcript's Retry. Disconnected, the error stays until the connect
    /// re-reads it, since a key with nothing held is reloaded through that error.
    func retryLoad(_ key: SessionKey) async {
        if serverState[key.server] == .connected { await reload(key) } else { connections[key.server]?.retryNow() }
    }

    /// Re-reads the newest turns and lays them over what is held: older pages
    /// the read starts inside are kept, the read's own events follow in log
    /// order, and anything that arrived live while it was out goes last.
    /// Matched on id, since a subagent restarts `seq`. An event already held
    /// keeps its held copy: a logged event never changes, and a call a row
    /// read whole stays whole under the cut copy the read brings.
    private func reload(_ key: SessionKey) async {
        guard let c = connections[key.server] else { return }
        let before = transcripts[key]?.ids ?? []
        let drop = drops
        do {
            let args: [String: JSON] = ["sessionId": .string(key.id), "turns": 8]
            let raw = try await c.callRaw("get_session_by_id", args.merging(readAs(key)) { $1 })
            let tail = try await decodeReply(raw, as: Snapshot?.self)
            var snap = tail
            if let tail { snap = try await toTurnStart(tail) { try await self.page(c, key, before: $0, turns: 1) } }
            // A read made whole from several is not the reply to keep: drawn from the cache, it would open short.
            if let tail, home == nil, tail.events.count == snap?.events.count { Cache.write(Cache.transcript(key)) { raw } }
            // Dropped while the read was out: writing it back would hold it, growing, until the next drop.
            guard drop == drops || key == kept else { return }
            // Deleted from another client. Said, or the transcript waits on a read that already answered.
            guard let snap else {
                transcriptErrors[key] = "Session not found."
                return
            }
            let read = Set(snap.events.map(\.id))
            let held = transcripts[key]?.events ?? []
            let heldById = Dictionary(held.map { ($0.id, $0) }) { a, _ in a }
            let live = held.filter { !before.contains($0.id) && !read.contains($0.id) }
            var t = Transcript(olderBefore: snap.olderBefore)
            if let first = snap.events.first, let i = held.firstIndex(where: { $0.id == first.id }) {
                for e in held[..<i] { t.append(e) }
                t.olderBefore = transcripts[key]?.olderBefore
            }
            for e in snap.events.map({ heldById[$0.id] ?? $0 }) + live { t.append(e) }
            transcripts[key] = t
            transcriptErrors[key] = nil
            serverRead.insert(key)
        } catch {
            transcriptErrors[key] = error.localizedDescription
        }
    }

    /// How a transcript is asked for, the desktop's `readAs`. A bot's chat draws
    /// the conversation and the tasks it started, so it is read as that alone,
    /// older pages included. Anything else over a network comes with its tool
    /// bodies cut, and a row that needs one asks for its call (`completeCall`).
    /// The Island's This Mac reads whole. A server older than both answers whole.
    private func readAs(_ key: SessionKey) -> [String: JSON] {
        if bot(key) != nil { return ["bot": true] }
        return key.server == home ? [:] : ["lite": true]
    }

    /// Calls asked for whole and not back yet, so a row drawn again meanwhile asks once.
    /// One whose read failed asks again the next time it needs its body.
    @ObservationIgnored private var callAsks: [SessionKey: Set<String>] = [:]
    @ObservationIgnored private var callBatch: [SessionKey: Set<String>] = [:]
    /// Calls whose last read failed: a cut row draws nothing of its own, so it says so instead.
    private(set) var callErrors: [SessionKey: Set<String>] = [:]

    func callFailed(_ key: SessionKey, _ callId: String) -> Bool { callErrors[key]?.contains(callId) == true }

    /// Reads one tool call's whole events, for a row whose body a `lite` read cut,
    /// and lays them over the cut ones by id. Asks made within a frame go out as one read.
    func completeCall(_ key: SessionKey, _ callId: String) {
        guard callAsks[key]?.contains(callId) != true else { return }
        callAsks[key, default: []].insert(callId)
        let first = callBatch.isEmpty
        callBatch[key, default: []].insert(callId)
        guard first else { return }
        Task {
            try? await Task.sleep(for: .milliseconds(16))
            let batch = callBatch
            callBatch = [:]
            for (key, ids) in batch { Task { await readCalls(key, ids) } }
        }
    }

    private func readCalls(_ key: SessionKey, _ ids: Set<String>) async {
        defer { callAsks[key]?.subtract(ids) }
        do {
            let whole: [AgentEvent] = try await call(key.server, "get_session_calls",
                                                     ["sessionId": .string(key.id), "callIds": .array(ids.map { .string($0) })])
            callErrors[key]?.subtract(ids)
            let byId = Dictionary(whole.map { ($0.id, $0) }) { a, _ in a }
            guard !byId.isEmpty, var t = transcripts[key] else { return }
            t.events = t.events.map { byId[$0.id] ?? $0 }
            transcripts[key] = t
        } catch {
            callErrors[key, default: []].formUnion(ids)
        }
    }

    /// The `turns` turns written before byte `before`, read as this transcript is.
    private func page(_ c: Connection, _ key: SessionKey, before: Int, turns: Int) async throws -> Snapshot {
        let args: [String: JSON] = ["sessionId": .string(key.id), "before": JSON(before), "turns": JSON(turns)]
        return try await c.call("get_session_page", args.merging(readAs(key)) { $1 })
    }

    /// Pages above being read: the button draws a spinner, and a second tap reads nothing.
    private(set) var olderLoading: Set<SessionKey> = []

    func loadOlder(_ key: SessionKey) async {
        guard let c = connections[key.server], let before = transcripts[key]?.olderBefore,
              !olderLoading.contains(key) else { return }
        olderLoading.insert(key)
        defer { olderLoading.remove(key) }
        olderErrors[key] = nil
        do {
            let read = try await self.page(c, key, before: before, turns: 16)
            let page = try await toTurnStart(read) { try await self.page(c, key, before: $0, turns: 1) }
            guard var t = transcripts[key] else { return }
            let older = page.events.filter { !t.ids.contains($0.id) }
            t.events.insert(contentsOf: older, at: 0)
            t.ids.formUnion(older.map(\.id))
            t.olderBefore = page.olderBefore
            transcripts[key] = t
        } catch {
            olderErrors[key] = error.localizedDescription
        }
    }

    func codexApprovalOptions(_ server: UUID, cwd: String) async -> CodexApprovalOptions {
        do {
            return try await call(server, "codex_approval_options", ["cwd": .string(cwd)])
        } catch {
            return .unavailable(error.localizedDescription)
        }
    }

    func setCodexApproval(_ key: SessionKey, choice: Bool?) async throws {
        do {
            let _: JSON = try await call(key.server, "set_codex_approval", [
                "sessionId": .string(key.id), "choice": choice.map(JSON.bool) ?? .null,
            ])
        } catch where CodexApprovalOptions.keepsLegacyAuto(choice, error: error.localizedDescription) {
            // The next reply carries Auto in the base permissionMode field.
        }
    }

    /// Checks the actual destination's policy before starting a new task.
    func sendNewTask(_ server: UUID, _ args: [String: JSON], timeout: Duration = .seconds(60)) async throws -> SendOutcome {
        var args = args
        if args["harness"] == .string("codex"), let cwd = args["cwd"]?.string,
           let mode = args["permissionMode"]?.string, mode == "auto" || mode == "manual" {
            let options = await codexApprovalOptions(server, cwd: cwd)
            args["codexAutoReview"] = try options.reviewForStart(mode: mode, requested: args["codexAutoReview"])
        }
        return try await call(server, "send_msg", args, timeout: timeout)
    }

    /// Sends a prompt carrying the session's own recorded settings back, so
    /// `send_msg` finds nothing changed and respawns nothing. They are read
    /// fresh first: another client moving the model broadcasts nothing, and a
    /// held copy sent back would undo its change.
    /// `model`, `effort`, `stance` and `fast` are what the reader moved for this reply; each nil keeps
    /// the session's as just re-read, so a change another client made is never undone.
    /// Sends a reply, answering the session it went to. Another `harness` is an agent switch: in a
    /// bot chat a new session in the bot's folder, in a task the same session (`switch_agent`, #1414),
    /// the server handing the new agent the conversation so far either way.
    @discardableResult
    func send(_ key: SessionKey, _ text: String, attachments: [String] = [], harness: String? = nil,
              model: String? = nil, effort: String? = nil, stance: String? = nil, fast: Bool? = nil,
              messageId: String? = nil, needsRetryProof: Bool = false) async -> SessionKey? {
        do {
            if messageId != nil && cloudNeedsWake(key.server) {
                if var reply = cloud.replies[key] {
                    reply.phase = .waking
                    reply.didWake = true
                    cloud.saveReply(key, reply)
                }
            }
            try await wakeIfCloud(key.server)
            if messageId != nil, var reply = cloud.replies[key] {
                reply.phase = .sending
                cloud.saveReply(key, reply)
            }
            guard let c = connections[key.server] else { throw WainError("Not connected") }
            if let messageId {
                do {
                    let receipt: CloudMessageStatus? = try await c.call("cloud_task_message_status", [
                        "sessionId": .string(key.id), "messageId": .string(messageId),
                    ])
                    if let receipt {
                        if receipt.uncertain == true { throw WainError("Couldn’t send your message") }
                        if receipt.queued != nil, let reply = cloud.replies[key] {
                            cloud.updateQueuedReply(key, id: messageId, reply: reply)
                        }
                        return key
                    }
                } catch where error.localizedDescription.contains("unknown command") {}
                if needsRetryProof, try await cloudRecoveryStatus(key, messageId) != .retryable {
                    throw WainError("Delivery unconfirmed")
                }
            }
            let fresh: SessionItem? = try await c.call("get_session_by_id", ["sessionId": .string(key.id), "turns": 0])
            guard let item = fresh else { throw WainError("Session not found") }
            store(key, item)
            let moving = harness.map { $0 != item.harness } ?? false
            let agent = harness ?? item.harness
            let label = Picks.agentLabels[agent] ?? agent
            // The desktop's rule: the old agent's turn would be cut off by the switch.
            if moving, item.busy { throw WainError("Wait for this turn to finish before switching to \(label).") }
            let inBot = bot(key) != nil
            var to = key
            var isNew = false
            if moving, inBot {
                // One id per switch, kept across retries: a switch whose reply was lost already
                // made its session, and a second would stop the first and send the words twice.
                to = switches[key] ?? SessionKey(server: key.server, id: UUID().uuidString.lowercased())
                switches[key] = to
                let made: SessionItem? = (try? await c.call("get_session_by_id", ["sessionId": .string(to.id), "turns": 0])) ?? nil
                if let made {
                    created(key.server, made)
                    // The index entry lands before the agent starts, so the session alone proves
                    // nothing: the words landed only if its log holds them.
                    let log: Snapshot? = try await c.call("get_session_by_id", ["sessionId": .string(to.id), "turns": 1])
                    if log?.events.contains(where: { if case .userMessage = $0.payload { true } else { false } }) == true {
                        switches[key] = nil
                        unsent[key] = nil
                        return to
                    }
                    // Still starting: the first send may yet land, and a second session would run it twice.
                    if made.busy { throw WainError("The switch is still starting. Try again in a moment.") }
                    // Its agent never started, and Codex cannot resume a thread it never made: a new one.
                    // ponytail: the empty session stays in the chat, drawing nothing;
                    // delete_session would tell the bot the reader deleted a task.
                    to = SessionKey(server: key.server, id: UUID().uuidString.lowercased())
                    switches[key] = to
                }
                isNew = true
            }
            let picks: [String: JSON] = [
                "harness": .string(agent),
                "model": .string(model ?? (moving ? Picks.defaultModel[agent] ?? "" : item.model)),
                "effort": JSON(moving ? effort : effort ?? item.effort),
                "permissionMode": .string((isNew ? Picks.stanceFor : Picks.taskStance)(agent, stance ?? item.permissionMode)),
                "fast": .bool(fast ?? item.fast ?? false),
            ]
            // Its own command ahead of the send, so a server from before it refuses and nothing goes out,
            // rather than the old agent answering under the new one's name.
            if moving, !inBot {
                do {
                    _ = try await c.call("switch_agent", picks.merging(["sessionId": .string(key.id)]) { $1 }, as: JSON.self)
                } catch where error.localizedDescription.contains("unknown command") {
                    throw WainError("Update this server to switch a task to \(label).")
                }
            }
            if messageId != nil, var reply = cloud.replies[key] {
                if agent == "opencode" { reply.phase = .dispatching }
                reply.attempted = true
                cloud.saveReply(key, reply)
            }
            // Watched from here (#515): a cold chat compacts before this
            // prompt goes out and the server waits that out on this call, so
            // it gets 660s — past the host's own bound for a pi prompt still
            // compacting before it accepts (#547), so a retry after an
            // earlier timeout would send twice.
            if !isNew, messageId == nil { compactSends[to] = CompactSend() }
            let outcome: SendOutcome = try await c.call("send_msg", picks.merging([
                "sessionId": .string(to.id),
                "prompt": .string(text),
                "attachmentPaths": .array(attachments.map { .string($0) }),
                "cwd": .string(item.cwd),
                "branch": nil,
                "useWorktree": false,
                "worktreeName": nil,
                "baseRef": nil,
                "isNewSession": .bool(isNew),
                "device": .string(sendingDevice),
                "sentAt": sentAt(),
                "messageId": JSON(messageId),
            ]) { $1 }, timeout: .seconds(660))
            if let snapshot = outcome.snapshot { created(key.server, snapshot) }
            // The send wrote its picks to the index and announced nothing, and the dock falls back to
            // this entry once its own pick clears: held as read before the send, it showed the old model.
            if let now: SessionItem = (try? await c.call("get_session_by_id", ["sessionId": .string(to.id), "turns": 0])) ?? nil {
                store(to, now)
            }
            unsent[key] = nil
            switches[key] = nil
            // By id: the server's `queue_changed` usually lands before this reply.
            if messageId == nil, let q = outcome.queued, !(queued[to]?.contains(q) ?? false) { queued[to, default: []].append(q) }
            if outcome.queued != nil, let messageId, let reply = cloud.replies[key] {
                cloud.updateQueuedReply(key, id: messageId, reply: reply)
            }
            sends[to, default: 0] += 1
            // A warm send never showed a phase: its watch ends here. One
            // that showed `compacting` keeps its watch until `apply` sees
            // the reader's own message land.
            if compactSends[to]?.phase == nil { compactSends[to] = nil }
            return to
        } catch {
            compactSends[key] = nil
            compactPhases[key] = nil
            if let messageId, var reply = cloud.replies[key], reply.id == messageId {
                if reply.attempted == true {
                    let proof = try? await cloudRecoveryStatus(key, messageId)
                    if proof == .sent || proof == .queued {
                        if proof == .queued { cloud.updateQueuedReply(key, id: messageId, reply: reply) }
                        return key
                    }
                    reply.phase = proof == .retryable ? .sendFailed : .unconfirmed
                } else {
                    reply.phase = reply.phase == .waking ? .wakeFailed : .sendFailed
                }
                cloud.recordFailure(key, reply)
                cloud.saveReply(key, nil)
            }
            lastError = error.localizedDescription
            return nil
        }
    }

    private func cloudRecoveryStatus(_ key: SessionKey, _ id: String) async throws -> CloudRecoveryStatus {
        try await call(key.server, "cloud_task_recovery_status", [
            "sessionId": .string(key.id), "messageId": .string(id),
        ], timeout: .seconds(8))
    }

    /// Status checks only read evidence for the selected original message.
    func checkCloudReply(_ key: SessionKey, _ id: String) async throws -> CloudRecoveryStatus {
        let status = try await cloudRecoveryStatus(key, id)
        guard var reply = cloud.recoveryReplies(key).first(where: { $0.id == id }) else { return status }
        if status == .sent {
            if let held = cloud.queuedReplies(key).first(where: { $0.id == id }) {
                cloud.reconcileQueuedReply(key, held, delivered: true)
            } else {
                cloud.confirmFailure(key, id: id)
            }
        } else if status == .retryable, reply.phase == .unconfirmed {
            reply.phase = .sendFailed
            reply.attempted = true
            cloud.recordFailure(key, reply)
        }
        return status
    }

    /// A queue entry can go away after failure, so check its matching receipt before retiring the draft.
    func reconcileCloudReplies(_ key: SessionKey) async {
        for reply in cloud.queuedReplies(key) {
            do {
                let outcome: CloudMessageStatus? = try await call(key.server, "cloud_task_message_status", [
                    "sessionId": .string(key.id), "messageId": .string(reply.id),
                ])
                guard !Task.isCancelled, outcome?.queued == nil,
                      cloud.queuedReplies(key).contains(where: { $0.id == reply.id }) else { continue }
                let delivered = outcome != nil && outcome?.uncertain != true
                let proof = delivered ? nil : try? await cloudRecoveryStatus(key, reply.id)
                guard !Task.isCancelled, proof != .queued,
                      cloud.queuedReplies(key).contains(where: { $0.id == reply.id }) else { continue }
                cloud.reconcileQueuedReply(key, reply, delivered: delivered || proof == .sent, retryable: proof == .retryable)
            } catch { continue }
        }
    }

    /// The reader's emoji on a bot's message, in the session it was said in. The badge and the bot's answer come back as events.
    func react(_ key: SessionKey, _ messageId: String, _ emoji: String) async {
        do {
            _ = try await call(key.server, "react_to_message",
                               ["sessionId": .string(key.id), "messageId": .string(messageId), "emoji": .string(emoji)], as: JSON.self)
        } catch {
            lastError = error.localizedDescription
        }
    }

    func interrupt(_ key: SessionKey) async {
        do {
            _ = try await connections[key.server]?.call("interrupt_session", ["sessionId": .string(key.id)], as: JSON.self)
        } catch {
            lastError = error.localizedDescription
        }
    }

    /// Takes back the newest queued prompt and puts its words back in the composer, after whatever is typed there.
    func cancelQueued(_ key: SessionKey) async {
        // One at a time: a second tap before the answer would take back the next prompt too.
        guard cancelling.insert(key).inserted else { return }
        defer { cancelling.remove(key) }
        do {
            let cancelled = try await call(key.server, "cancel_queued", ["sessionId": .string(key.id)], as: Queued?.self)
            // Nothing to take back: the flush won, or the queue died with its child. The bubble is drawn for nothing.
            guard let cancelled else { queued[key] = nil; return }
            queued[key]?.removeAll { $0.id == cancelled.id }
            cloud.updateQueuedReply(key, id: cancelled.id)
            cloud.resolveFailure(key, id: cancelled.id)
            let before = drafts[key] ?? ""
            drafts[key] = before.isEmpty ? cancelled.text : before + "\n" + cancelled.text
        } catch {
            lastError = error.localizedDescription
        }
    }

    /// The auto-continue after a usage limit, off or back on. `session_changed` redraws the line.
    func setAutoContinue(_ key: SessionKey, on: Bool) async {
        do {
            _ = try await call(key.server, "set_auto_continue", ["sessionId": .string(key.id), "on": .bool(on)], as: JSON.self)
        } catch {
            lastError = error.localizedDescription
        }
    }

    func respond(_ key: SessionKey, requestId: String, optionId: String) async {
        do {
            try await answerCard(key, "respond_permission", [
                "sessionId": .string(key.id), "requestId": .string(requestId), "optionId": .string(optionId),
            ], [requestId])
            retire(key, requestId)
        } catch {
            lastError = error.localizedDescription
        }
    }

    /// Answers keyed by each question's own text, which is how the CLI matches them.
    func answer(_ key: SessionKey, requestId: String, answers: [String: String]) async {
        do {
            try await answerCard(key, "answer_questions", [
                "sessionId": .string(key.id), "requestId": .string(requestId),
                "answers": .object(answers.mapValues(JSON.string)),
            ], [requestId])
            retire(key, requestId)
        } catch {
            lastError = error.localizedDescription
        }
    }

    /// Answers a secret card on the session's own server, which writes the value to an
    /// owner-only file and tells the agent its path. `value` is the pasted one, nil to use a
    /// saved one (`from`) or to decline. The card closes on the `secret_answered` that follows.
    func answerSecret(_ key: SessionKey, requestId: String, value: String?, keep: Bool,
                      useSaved: Bool, always: Bool, from: String?) async throws {
        try await answerSecretCard(key, "answer_secret_request", [
            "sessionId": .string(key.id), "requestId": .string(requestId),
            "value": value.map(JSON.string) ?? .null, "keep": .bool(keep),
            "useSaved": .bool(useSaved), "always": .bool(always), "from": from.map(JSON.string) ?? .null,
        ], [requestId], declined: value == nil && !useSaved)
    }

    /// A card's answer given while its session's server could not be reached.
    private struct HeldAnswer {
        let id = UUID()
        let server: UUID
        let cmd: String
        let args: [String: JSON]
        let requestIds: [String]
    }

    @ObservationIgnored private var heldAnswers: [HeldAnswer] = []

    /// Answers a card on its session's server. Where that server can't be reached, the card
    /// closes here at once and the answer goes once it is back (`flushHeld`): a task gone, or a
    /// child that died with its machine, refuses it then, and it is dropped.
    private func answerCard(_ key: SessionKey, _ cmd: String, _ args: [String: JSON], _ requestIds: [String]) async throws {
        if serverState[key.server] == .connected {
            do {
                _ = try await call(key.server, cmd, args, as: JSON.self)
                return
            } catch {
                if serverState[key.server] == .connected { throw error }
            }
        }
        heldAnswers.append(HeldAnswer(server: key.server, cmd: cmd, args: args, requestIds: requestIds))
    }

    /// A decline is held like any answer, its card closed here; a value first wakes a machine
    /// this phone can wake (a Cloud machine, or a Boat sandbox through This Mac).
    func answerSecretCard(_ key: SessionKey, _ cmd: String, _ args: [String: JSON], _ requestIds: [String],
                                  declined: Bool) async throws {
        if declined {
            try await answerCard(key, cmd, args, requestIds)
            if answerHeld(requestIds.first) {
                secretAsks[key]?.removeAll { requestIds.contains($0.payload.cardId ?? "") }
            }
            return
        }
        if serverState[key.server] != .connected {
            try? await wakeIfCloud(key.server)
            if serverState[key.server] != .connected, let home, home != key.server {
                _ = try? await call(home, "resume_boat", ["id": .string(key.server.uuidString)], as: JSON.self)
                connections[key.server]?.retryNow()
            }
        }
        _ = try await call(key.server, cmd, args, as: JSON.self)
    }

    /// Whether `requestId`'s card was answered here and waits: a reconnect must not draw it again.
    private func answerHeld(_ requestId: String?) -> Bool {
        guard let requestId else { return false }
        return heldAnswers.contains { $0.requestIds.contains(requestId) }
    }

    /// Sends what was held for `server`, oldest first, dropping each once answered.
    private func flushHeld(_ server: UUID) async {
        for h in heldAnswers where h.server == server {
            do {
                _ = try await call(server, h.cmd, h.args, as: JSON.self)
            } catch {
                if serverState[server] != .connected { return }
            }
            heldAnswers.removeAll { $0.id == h.id }
        }
    }

    /// Declines a login card (#168): the agent is told and the card closes on the
    /// `browser_login_answered` that follows. A relayed card goes on through the bot's server.
    func declineLogin(_ key: SessionKey, requestId: String) async throws {
        _ = try await call(key.server, "decline_browser_login", [
            "sessionId": .string(key.id), "requestId": .string(requestId),
        ], as: JSON.self)
    }

    private func retire(_ key: SessionKey, _ requestId: String) {
        asks[key]?.removeAll { $0.payload.askId == requestId }
    }

    // MARK: Events

    private func handle(_ server: UUID, _ name: String, _ data: Data) {
        browsers.handle(server, name, data, connection: connections[server])
        terminals.handle(server, name, data, connection: connections[server])
        let decoder = JSONDecoder()
        switch name {
        case "agent_event":
            guard let e = try? decoder.decode(EventFrame<AgentEvent>.self, from: data).payload else { return }
            apply(SessionKey(server: server, id: e.sessionId), e)
        case "live_state":
            guard let live = try? decoder.decode(EventFrame<LiveState>.self, from: data).payload else { return }
            // `agent_sign_in` is never logged, so one sent while this socket was down is gone.
            Task { await recheckSignIns(server) }
            // Replaces what is held: a card answered while the socket was down goes.
            for key in asks.keys where key.server == server { asks[key] = nil }
            for key in tasks.keys where key.server == server { tasks[key] = nil }
            // A card answered here while it was down stays closed until that answer lands.
            for a in live.asks where !answerHeld(a.payload.askId) { asks[SessionKey(server: server, id: a.sessionId), default: []].append(a) }
            for key in secretAsks.keys where key.server == server { secretAsks[key] = nil }
            for s in (live.secrets ?? []) + (live.logins ?? []) where s.payload.isOwnCard && !answerHeld(s.payload.cardId) {
                secretAsks[SessionKey(server: server, id: s.sessionId), default: []].append(s)
            }
            for t in live.tasks {
                if case .backgroundTasks(let list) = t.payload { tasks[SessionKey(server: server, id: t.sessionId)] = list }
            }
            // This Mac's alone: its app reads the timers and answers Extend. Another
            // Mac's would name servers this one has never heard of.
            if server == home, let boat = live.boat { boatAlerts = boat }
            if let held = live.queued {
                for key in queued.keys where key.server == server { queued[key] = nil }
                for q in held where !q.queued.isEmpty { queued[SessionKey(server: server, id: q.sessionId)] = q.queued }
            }
            for key in serving.keys where key.server == server { serving[key] = nil }
            for s in live.serving ?? [] where !s.ports.isEmpty { serving[SessionKey(server: server, id: s.sessionId)] = s.ports }
            usage[server] = live.usage?.compactMap(\.value)
            stallCards[server] = live.stalls.map { list in
                Dictionary(list.compactMap(\.value).map { card in (card.botId, card) }, uniquingKeysWith: { _, last in last })
            }
        case "notify_changed":
            guard home == nil, let state = try? decoder.decode(EventFrame<NotifyState>.self, from: data).payload else { return }
            putNotify(server, state)
        case "usage_changed":
            guard let u = try? decoder.decode(EventFrame<UsageChanged>.self, from: data).payload else { return }
            usage[server] = u.usage.compactMap(\.value)
        case "bot_stalls_changed":
            // Only from a server that judges stalls, whose `live_state` already said so.
            guard let card = try? decoder.decode(EventFrame<BotStalls>.self, from: data).payload else { return }
            stallCards[server, default: [:]][card.botId] = card
        case "session_serving":
            guard let s = try? decoder.decode(EventFrame<ServingEvent>.self, from: data).payload else { return }
            serving[SessionKey(server: server, id: s.sessionId)] = s.ports.isEmpty ? nil : s.ports
        case "boat_alerts":
            guard server == home,
                  let frame = try? decoder.decode(EventFrame<BoatAlerts>.self, from: data).payload else { return }
            boatAlerts = frame.alerts
        case "held_flags_changed":
            // A Set aside or Archive queued or landed on this server: redraw its rows.
            Task { await loadHeld(server) }
        case "queue_changed":
            // Every client's sends, the desktop's and the CLI's included; `send_msg` answers only its caller.
            guard let q = try? decoder.decode(EventFrame<QueueChanged>.self, from: data).payload else { return }
            queued[SessionKey(server: server, id: q.sessionId)] = q.queued.isEmpty ? nil : q.queued
        case "session_status":
            guard let s = try? decoder.decode(EventFrame<StatusEvent>.self, from: data).payload else { return }
            let key = SessionKey(server: server, id: s.sessionId)
            statuses[key] = s
            statusHeard[key, default: 0] += 1
            notice(key)
            let ended = items[key]?.busy == true && s.status != "in_progress"
            // A turn ending is when a pull request appears.
            if ended, let path = items[key]?.projectPath {
                Task { await loadMarks(server, force: true, only: [path]) }
            }
            items[key]?.status = s.status
            if let m = s.modified { items[key]?.modified = m }
            if let finished = s.finished { items[key]?.finished = finished }
            if s.status != "in_progress" { strand(key) }
            // Live events reach memory alone; the turn's end re-reads it so a cold open has the reply.
            if ended, home == nil, transcripts[key] != nil { Task { await reload(key) } }
            // A bot's row shows its newest reply, which only its server can read.
            if s.status != "in_progress", bot(key) != nil { Task { await loadPreviews(server) } }
        case "session_title":
            guard let t = try? decoder.decode(EventFrame<TitleEvent>.self, from: data).payload else { return }
            items[SessionKey(server: server, id: t.sessionId)]?.title = t.title
        case "session_deleted":
            guard let d = try? decoder.decode(EventFrame<DeletedEvent>.self, from: data).payload else { return }
            forget(SessionKey(server: server, id: d.sessionId))
        case "clone_progress":
            guard let p = try? decoder.decode(EventFrame<CloneProgress>.self, from: data).payload else { return }
            cloneProgress[server, default: [:]][p.slug] = p.line
        case "host_changed":
            linksMayHaveMoved()
        case "bot_spaces_changed":
            Task {
                await loadBotSpaces(server)
                await loadProjects(server)
            }
        case "bots_changed":
            Task { await loadBots(server) }
        case "drafts_changed":
            draftsRevision += 1
        case "routines_changed":
            routinesRevision += 1
        case "library_changed":
            libraryRevision += 1
        case "secrets_changed":
            secretsRevision += 1
        case "machines_shared":
            guard let sharing = try? decoder.decode(EventFrame<Sharing>.self, from: data).payload else { return }
            share(server, sharing.machines)
        case "cloud_task_step":
            guard let step = try? decoder.decode(EventFrame<CloudStepEvent>.self, from: data).payload else { return }
            cloud.heard(step)
        case "agent_sign_in":
            guard let ended = try? decoder.decode(EventFrame<SignInEnded>.self, from: data).payload,
                  let start = cloud.starts[ended.sessionId], start.harness == ended.harness else { return }
            signInEnded(start, signedIn: ended.state == "signed_in", keepTerminal: ended.state == "failed")
        case "session_created", "session_changed":
            guard let item = try? decoder.decode(EventFrame<SessionItem>.self, from: data).payload,
                  !deleted.contains(SessionKey(server: server, id: item.sessionId)) else { return }
            dropStalePick(SessionKey(server: server, id: item.sessionId), item)
            let liveKey = SessionKey(server: server, id: item.sessionId)
            if items[liveKey]?.dismissedPrs != item.dismissedPrs {
                dismissalEpoch += 1
                dismissalEpochs[liveKey] = dismissalEpoch
            }
            items[liveKey] = item.overlayingHeld(allHeld)
            Task { await loadMarks(server, force: false, only: [item.projectPath]) }
            // `bots_changed` comes from the CLI alone, and a bot the app made is first seen as its chat.
            if name == "session_created", !(bots[server] ?? []).contains(where: { $0.path == item.cwd }) {
                Task { await loadBots(server) }
            }
        default:
            break
        }
    }

    /// An id the index does not name re-reads it, once per burst.
    /// `session_created` carries a new session's entry to every client, so this
    /// is what is left for a server from before that event.
    private func notice(_ key: SessionKey) {
        guard items[key] == nil, !reading.contains(key.server) else { return }
        reading.insert(key.server)
        Task {
            await loadIndex(key.server)
            reading.remove(key.server)
            // A repo joining the list is read once, the desktop's rule; fresh ones are skipped.
            await loadMarks(key.server, force: false)
        }
    }

    private func apply(_ key: SessionKey, _ e: AgentEvent) {
        notice(key)
        // Compact-first (#515): walk a send of the reader's own through its
        // compaction. The watch is marked only around that send, so a timer
        // compaction nobody waits on never enters here.
        if let watched = compactSends[key] {
            let (next, announcement) = CompactSend.step(watched, e.payload, now: Date())
            if let announcement {
                #if canImport(UIKit)
                UIAccessibility.post(notification: .announcement, argument: announcement.announcement)
                #endif
            }
            if let next {
                compactSends[key] = next
                if let phase = next.phase { compactPhases[key] = phase }
            } else {
                compactSends[key] = nil
                compactPhases[key] = nil
            }
        }
        switch e.payload {
        case .permissionRequested, .questionsAsked:
            if !(asks[key]?.contains { $0.payload.askId == e.payload.askId } ?? false) {
                asks[key, default: []].append(e)
            }
        case .permissionDecided(let id):
            retire(key, id)
        // A task's ask of its bot on another machine is that chat's card, not this one's.
        case .secretRequested, .loginRequested:
            guard e.payload.isOwnCard else { break }
            if !(secretAsks[key]?.contains { $0.id == e.id } ?? false) { secretAsks[key, default: []].append(e) }
        case .secretAnswered(let a):
            secretAsks[key]?.removeAll { $0.payload.cardId == a.requestId }
        case .loginAnswered(let a):
            secretAsks[key]?.removeAll { $0.payload.cardId == a.requestId }
        case .backgroundTasks(let list):
            tasks[key] = list
            serving[key] = nil
            if list.isEmpty && items[key]?.busy != true { strand(key) }
        case .userMessage(let text, _, _, _, _, _, _):
            queued[key]?.removeAll { $0.text == text }
        case .agentSwitched(let to):
            // A move made anywhere, even where its `session_changed` was missed: the picker follows it.
            items[key]?.harness = to
            if unsent[key]?.harness == to { unsent[key] = nil }
        default:
            break
        }
        if !e.payload.isTransient, transcripts[key] != nil { transcripts[key]?.append(e) }
    }

    /// A pick naming the agent the session already runs moves nothing, and kept it would move the
    /// session back unasked once it ran elsewhere: the move that answered it was missed. A bot
    /// sheet's pick of another model on the same agent stays.
    private func dropStalePick(_ key: SessionKey, _ item: SessionItem) {
        if let p = unsent[key], p.harness == item.harness, bot(key) == nil || p.model == item.model { unsent[key] = nil }
    }

    /// Drops a session's cards once nothing could answer them: no turn
    /// running and no background task left — the server's own rule.
    private func strand(_ key: SessionKey) {
        if items[key]?.busy != true && (tasks[key] ?? []).isEmpty { asks[key] = nil }
    }
}

/// Tokens live in the Keychain, never in defaults.
enum Keychain {
    private static let service = "com.plorigo.wain.ios.servers"

    private static func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }

    static func set(_ value: String, for account: String) {
        SecItemDelete(query(account) as CFDictionary)
        var add = query(account)
        add[kSecValueData as String] = Data(value.utf8)
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        SecItemAdd(add as CFDictionary, nil)
    }

    static func get(_ account: String) -> String? {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(decoding: data, as: UTF8.self)
    }

    static func delete(_ account: String) {
        SecItemDelete(query(account) as CFDictionary)
    }
}

/// Files under Caches, which the system may clear: everything here is read again from its server.
enum Cache {
    static let root = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appending(path: "wain", directoryHint: .isDirectory)
    static func folder(_ server: UUID) -> URL { root.appending(path: server.uuidString, directoryHint: .isDirectory) }
    static func list(_ server: UUID) -> URL { folder(server).appending(path: "list.json") }
    /// The id is the server's to pick, so it is encoded down to one name that cannot leave the folder.
    static func transcript(_ key: SessionKey) -> URL {
        let name = key.id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "invalid"
        return folder(key.server).appending(path: "t-\(name).json")
    }

    /// One queue, so writes land in the order made: two detached tasks could land an older copy last.
    private static let writes = DispatchQueue(label: "wain.cache", qos: .utility)

    /// Encodes and writes off the main thread; a failed write costs the next cold open, nothing else.
    static func write(_ url: URL, _ make: @escaping () throws -> Data) {
        writes.async {
            guard let data = try? make() else { return }
            try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? data.write(to: url, options: .atomic)
        }
    }
}

#if ISLAND_DEMO
extension Store {
    /// The island demo's cases: sessions and the cards they wait on, with no
    /// server behind them. In this file, since both maps are `private(set)`.
    func seed(_ server: UUID, items: [SessionItem], asks: [AgentEvent], prs: [String: [String: PrMark]] = [:]) {
        for item in items { self.items[SessionKey(server: server, id: item.sessionId)] = item }
        for ask in asks { self.asks[SessionKey(server: server, id: ask.sessionId), default: []].append(ask) }
        for (path, byBranch) in prs { marks[ProjectKey(server: server, path: path)] = byBranch }
    }

    func seed(home server: UUID, bots: [Bot]) {
        home = server
        self.bots = [server: bots]
    }

    func seed(_ key: SessionKey, events: [AgentEvent]) {
        var t = Transcript()
        for e in events { t.append(e) }
        transcripts[key] = t
    }
}
#endif

// MARK: Wain Cloud

extension Store {
    /// Paired servers up now: one of them holds the Wain sign-in Cloud runs on.
    var direct: [Server] { live.filter { $0.via == nil && serverState[$0.id] == .connected } }

    /// The Cloud machine a relayed server is, by its `cloud_machines` id, where it is one.
    func cloudMachine(of server: UUID) -> String? {
        guard let via = servers.first(where: { $0.id == server })?.via else { return nil }
        return shared[via.parent]?.first { $0.id == via.machine }?.cloud
    }

    /// Settings → Servers and the Machines sheet: a Cloud task's machine is listed in neither.
    var listedServers: [Server] { servers.filter { cloudMachine(of: $0.id) == nil } }

    /// A Cloud machine is never drawn as offline: paused and saved are normal, and a send wakes it.
    func offline(_ server: UUID) -> Bool { lost.contains(server) && cloudMachine(of: server) == nil }

    /// A send to a paused or saved Cloud task wakes its machine first, then waits for the relay.
    func wakeIfCloud(_ server: UUID) async throws {
        guard let machine = cloudMachine(of: server), cloudNeedsWake(server),
              let parent = servers.first(where: { $0.id == server })?.via?.parent else { return }
        try await cloud.wake(self, machine, via: parent)
        connections[server]?.retryNow()
        try await waitConnected(server)
    }

    /// Uses the control-plane phase even while a stale relay still looks connected.
    func cloudNeedsWake(_ server: UUID) -> Bool {
        let phase = cloudMachine(of: server).flatMap { cloud.machines[$0]?.phase }
        return serverState[server] != .connected || phase == "paused" || phase == "saved"
    }

    /// Changes the task server's shared pause fence.
    func pauseCloudTask(_ key: SessionKey, action: String) async throws {
        let answer: JSON = try await call(key.server, "cloud_task_pause", ["sessionId": .string(key.id), "action": .string(action)])
        cloud.pauses[key.server] = answer["phase"]?.string
    }

    /// Refreshes the meter from Cloud while suspension is being confirmed.
    func watchCloudPause(_ key: SessionKey, machine: String, parent: UUID?) async {
        while !Task.isCancelled {
            if cloud.pauses[key.server] == "pausing" {
                await cloud.loadMachines(self, from: parent)
            }
            if cloud.machines[machine]?.phase == "awake", serverState[key.server] == .connected,
               let answer: JSON = try? await call(key.server, "cloud_task_pause_status", timeout: .seconds(3)) {
                cloud.pauses[key.server] = answer["phase"]?.string
            }
            if cloud.machines[machine]?.phase != "awake" { cloud.pauses[key.server] = nil }
            try? await Task.sleep(for: .seconds(2))
        }
    }

    private func waitConnected(_ server: UUID, for limit: Duration = .seconds(90)) async throws {
        let until = ContinuousClock.now + limit
        while serverState[server] != .connected {
            guard ContinuousClock.now < until else { throw WainError("Its Cloud machine didn't answer. Try again.") }
            try await Task.sleep(for: .milliseconds(300))
        }
    }

    /// Places a Cloud task's machine, then sends its first message there through the relay.
    /// A retry starts again at the step that failed, so a placed machine is never placed twice.
    func runCloudStart(_ start: CloudStart) async {
        start.failure = nil
        if start.placed == nil {
            start.move(.machine, .running)
            if start.state(.clone) == .failed { start.move(.clone, .waiting) }
            do {
                let placed: PlacedCloudTask = try await call(start.server, "place_cloud_task", [
                    "repo": .string(start.repo), "org": JSON(start.org), "size": .string(start.size),
                    "task": .string(start.title), "agent": .string(start.harness), "sessionId": .string(start.id),
                    "device": .string(sendingDevice), "host": JSON(start.host),
                ], timeout: .seconds(900))
                start.placed = placed
                start.move(.machine, .done)
                start.move(.clone, .done)
            } catch {
                return cloudFailed(start, error)
            }
        }
        guard let placed = start.placed else { return }
        start.move(.agent, .running)
        let target = relayedId(start.server, placed.machine)
        do {
            await loadShared(start.server)
            try await waitConnected(target)
            guard let c = connections[target] else { throw WainError("Its Cloud machine didn't answer. Try again.") }
            // A reply lost on the way: the session is there already, so the words went.
            let made: SessionItem? = (try? await c.call("get_session_by_id", ["sessionId": .string(start.id), "turns": 0])) ?? nil
            if let made {
                created(target, made)
            } else if await signInOf(target, start.harness)?.needed == true {
                // The agent's own sign-in waits on the reader (#257): the message stays held
                // under the card, rather than the machine refusing the send.
                start.move(.agent, .done)
                if start.signIn != .declined { start.signIn = .needed }
                start.signInError = nil
                return
            } else {
                let outcome = try await sendNewTask(target, start.picks.merging([
                    "sessionId": .string(start.id),
                    "prompt": .string(start.prompt),
                    "attachmentPaths": [],
                    "cwd": .string(placed.path),
                    "branch": nil,
                    "useWorktree": true,
                    "worktreeName": nil,
                    "baseRef": nil,
                    "isNewSession": true,
                    "device": .string(sendingDevice),
                    "sentAt": sentAt(),
                ]) { $1 }, timeout: .seconds(180))
                if let item = outcome.snapshot { created(target, item) }
            }
            start.move(.agent, .done)
            start.signIn = nil
            start.signInTerminal = nil
            start.landed = SessionKey(server: target, id: start.id)
            Task { await cloud.loadMachines(self) }
        } catch {
            cloudFailed(start, error)
        }
    }

    // MARK: Agent sign-in (#257)

    /// How `harness` signs in on `machine` now, or nil where that can't be read: a status
    /// that can't be read asks nothing, and the machine refuses the send itself if it must.
    private func signInOf(_ machine: UUID, _ harness: String) async -> AgentSignIn? {
        guard CloudText.signInName(harness) != nil,
              let all: [AgentSignIn] = try? await call(machine, "cloud_agent_sign_ins", timeout: .seconds(30)) else { return nil }
        return all.first { $0.harness == harness }
    }

    /// The server a placed start's machine is, reached through the relay.
    func cloudTarget(_ start: CloudStart) -> UUID? { start.placed.map { relayedId(start.server, $0.machine) } }

    /// Sign in with Claude (or ChatGPT): starts the agent's own login on the machine, in a
    /// private terminal that opens full screen, and answers Claude's page for the browser.
    /// An agent signed in already sends the message. How it ends arrives as `agent_sign_in`.
    func startCloudSignIn(_ start: CloudStart) async -> URL? {
        guard let placed = start.placed else { return nil }
        let machine = relayedId(start.server, placed.machine)
        start.signIn = .signingIn
        start.signInError = nil
        do {
            let got: SignInStarted = try await call(machine, "cloud_agent_sign_in", [
                "harness": .string(start.harness), "sessionId": .string(start.id),
            ], timeout: .seconds(60))
            guard let terminal = got.terminal else {
                await runCloudStart(start)
                return nil
            }
            terminals.adopt(machine, terminal)
            start.signInTerminal = terminal.id
            return got.url.flatMap(URL.init(string:))
        } catch {
            start.signIn = .needed
            start.signInError = error.localizedDescription
            return nil
        }
    }

    /// The card's ×: no sign-in now. The message keeps waiting; the machine ends a login
    /// under way and counts the decline.
    func declineCloudSignIn(_ start: CloudStart) {
        start.signIn = .declined
        start.signInError = nil
        start.signInTerminal = nil
        guard let placed = start.placed else { return }
        let machine = relayedId(start.server, placed.machine)
        Task { let _: JSON? = try? await call(machine, "cloud_agent_sign_in_cancel", ["harness": .string(start.harness)]) }
    }

    /// A login ended: signed in sends the held message, anything else puts the card back.
    /// `keepTerminal` for a failed login, whose terminal the server leaves up to read why.
    private func signInEnded(_ start: CloudStart, signedIn: Bool, keepTerminal: Bool = false) {
        guard start.signIn == .signingIn else { return }
        if !keepTerminal { start.signInTerminal = nil }
        if signedIn { Task { await runCloudStart(start) } } else { start.signIn = .needed }
    }

    /// A connect to `machine`: asks again for each start there still signing in.
    private func recheckSignIns(_ machine: UUID) async {
        for start in cloud.starts.values where start.signIn == .signingIn {
            guard let placed = start.placed, relayedId(start.server, placed.machine) == machine,
                  let now = await signInOf(machine, start.harness), start.signIn == .signingIn else { continue }
            // Can't tell a failed login from a gone one here; a terminal the server ended closes itself.
            if now.way != nil { signInEnded(start, signedIn: true) } else if !now.signingIn { signInEnded(start, signedIn: false, keepTerminal: true) }
        }
    }

    private func cloudFailed(_ start: CloudStart, _ error: Error) {
        start.move(start.current, .failed)
        start.failure = start.failure ?? error.localizedDescription
    }

    /// A bot's own Cloud machine (#258), by the server its chat is on: the account server's
    /// row for it, which `drop_cloud_bot` takes, and its `cloud_machines` id.
    func cloudBot(of server: UUID) -> (via: Via, machine: String)? {
        guard let via = servers.first(where: { $0.id == server })?.via,
              let m = shared[via.parent]?.first(where: { $0.id == via.machine }), m.bot == true, let cloud = m.cloud
        else { return nil }
        return (via, cloud)
    }

    /// The server a bot on Cloud's chat is on, by its machine's id, for Settings' Bots section.
    func serverOfCloudBot(_ machine: String) -> UUID? {
        for (parent, list) in shared {
            guard let m = list.first(where: { $0.bot == true && $0.cloud == machine }) else { continue }
            let id = relayedId(parent, m.id)
            if servers.contains(where: { $0.id == id }) { return id }
        }
        return nil
    }

    /// New bot on Cloud: its machine made and saved by the account's server, the bot made there
    /// through the relay, then for a blank bot its chat started on `start`. A template bot's chat
    /// starts with its first message. A failure deletes the machine, which a retry makes again.
    func startCloudBot(name: String, avatar: BotAvatar, pick: BotCloudPick, template: String? = nil, space: String = "",
                       start: ((Bot) -> [String: JSON])? = nil,
                       step: (CloudBotStep) -> Void) async throws -> (server: UUID, bot: Bot, chat: SessionItem?) {
        guard let account = cloud.server else { throw WainError("Wain Cloud isn't reachable right now.") }
        step(.machine)
        let made: StartedCloudBot = try await call(account, "start_cloud_bot", [
            "name": .string(name), "avatar": avatar.json, "org": .string(pick.org.id), "size": .string(pick.size),
            "device": .string(sendingDevice),
        ], timeout: .seconds(900))
        do {
            step(.copy)
            await loadShared(account)
            let target = relayedId(account, made.server)
            try await waitConnected(target, for: .seconds(120))
            let args = template.map { ["template": JSON.string($0), "device": .string(sendingDevice)] }
                ?? ["name": .string(name), "avatar": avatar.json]
            let placement = try botSpaceArgs(target, space)
            let bot: Bot = try await call(target, template == nil ? "create_bot" : "create_template_bot",
                                          args.merging(placement) { _, new in new })
            await loadBots(target)
            step(.agent)
            var chat: SessionItem?
            if let start {
                chat = try await call(target, "start_bot", start(bot), as: SessionItem.self)
                if let chat { created(target, chat) }
            }
            Task { await cloud.loadMachines(self) }
            return (target, bot, chat)
        } catch {
            let _: JSON? = try? await call(account, "drop_cloud_bot", ["server": .string(made.server)])
            await loadShared(account)
            throw error
        }
    }

    /// Deletes a bot on Cloud: the bot, then its machine and the account server's row for it.
    /// Its machine goes either way, so a machine asleep or already gone is no reason to stop.
    func deleteCloudBot(_ server: UUID, _ bot: Bot, via: Via) async -> Bool {
        let _: JSON? = try? await call(server, "delete_bot", ["id": .string(bot.id)], timeout: .seconds(20))
        do {
            let _: JSON = try await call(via.parent, "drop_cloud_bot", ["server": .string(via.machine)])
        } catch {
            lastError = error.localizedDescription
            return false
        }
        bots[server] = nil
        await loadShared(via.parent)
        return true
    }

    /// Drops the account server's row for a bot whose Cloud machine is already deleted.
    func removeCloudBot(_ server: UUID) async throws {
        guard let via = servers.first(where: { $0.id == server })?.via else { return }
        let _: JSON = try await call(via.parent, "drop_cloud_bot", ["server": .string(via.machine)])
        bots[server] = nil
        await loadShared(via.parent)
    }
}

/// How far a bot on Cloud's start got, for the sheet's words.
enum CloudBotStep { case machine, copy, agent }
