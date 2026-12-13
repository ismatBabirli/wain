import Foundation

/// One thing a bot's chat draws: the conversation, not the work. The desktop's
/// `botItems` in `botTranscript.ts`; keep the two in step.
enum BotItem: Identifiable {
    /// `reaction`: the bot's emoji on it, the newest where it reacted twice.
    case user(id: String, text: String, images: [ImageRef], reaction: String?, ts: String?)
    /// `reaction`: the reader's emoji on it. `sessionId`: the session of the chat it was said in, which a reaction names.
    case assistant(id: String, text: String, reaction: String?, sessionId: String, ts: String?)
    /// A failed turn's sentence, or an error the harness raised.
    case notice(id: String, text: String, ts: String?)
    case card(id: String, MergeCard, ts: String?)
    /// `sessionId`: the session it was posted in, which `approve_issue` names; `started`: its issues already handed back.
    case issues(id: String, IssueCard, sessionId: String, started: Set<Int>, ts: String?)
    /// "Started a new task", from the server's `task_started`, or in an older
    /// log a `wain session new` and the id it printed.
    case task(id: String, sessionId: String, title: String?, ts: String?)
    /// "Messaged", from a `wain session send`; consecutive ones fold into one row.
    case sent(id: String, target: String, ts: String?)
    /// A message another bot sent this one.
    case botMessage(id: String, botId: String, title: String, text: String, ts: String?)
    /// A task's report-back, folded to one line until opened.
    case report(id: String, sessionId: String, title: String, text: String, images: [ImageRef], ts: String?)
    /// "Messaged" another bot, by the id `wain bot send` printed where it did.
    case botSent(id: String, name: String, botId: String?, ts: String?)
    /// `sessionId`: the session it was logged in, which `bot_learned_diff` and `bot_undo_learned` name.
    case learned(id: String, lesson: Lesson, commit: String, sessionId: String, undone: Bool, ts: String?)
    /// A routine's report-back: its name and when it reported, over the bot's reply to it.
    case routine(id: String, name: String, ts: String?)
    /// A routine's prompt as its run sends it (#258): drawn once per run, as the reader's own message would sit.
    case routinePrompt(id: String, name: String, prompt: String, ts: String?)
    /// A notice: on a bot on Cloud, one of the lines its machine posts (#258), marked by `CloudBotText.lineKind`.
    case line(id: String, kind: String?, text: String, ts: String?)
    /// A closed secret card: "Saved GH_TOKEN for 24 hours", "Sent GH_TOKEN to <task>".
    case secret(AgentEvent)

    var id: String {
        switch self {
        case .user(let id, _, _, _, _), .assistant(let id, _, _, _, _), .notice(let id, _, _), .card(let id, _, _),
             .issues(let id, _, _, _, _), .task(let id, _, _, _), .sent(let id, _, _), .botMessage(let id, _, _, _, _), .botSent(let id, _, _, _),
             .report(let id, _, _, _, _, _),
             .learned(let id, _, _, _, _, _), .routine(let id, _, _), .routinePrompt(let id, _, _, _), .line(let id, _, _, _): id
        case .secret(let e): e.id
        }
    }

    var ts: String? {
        switch self {
        case .user(_, _, _, _, let ts), .assistant(_, _, _, _, let ts), .notice(_, _, let ts), .card(_, _, let ts),
             .issues(_, _, _, _, let ts), .task(_, _, _, let ts), .sent(_, _, let ts), .botMessage(_, _, _, _, let ts), .botSent(_, _, _, let ts),
             .report(_, _, _, _, _, let ts),
             .learned(_, _, _, _, _, let ts), .routine(_, _, let ts), .routinePrompt(_, _, _, let ts), .line(_, _, _, let ts): ts
        case .secret(let e): e.ts
        }
    }
}

/// A drawn row: an item, or a run of sends folded into one "Messaged" line.
enum BotRow: Identifiable {
    case item(BotItem)
    case talk(id: String, targets: [String], ts: String?)

    var id: String {
        switch self {
        case .item(let i): i.id
        case .talk(let id, _, _): id
        }
    }

    var ts: String? {
        switch self {
        case .item(let i): i.ts
        case .talk(_, _, let ts): ts
        }
    }
}

/// The chat's items from one session's events. Task reports draw folded to
/// one line each. A routine's report, a session among `routines`, draws its
/// label. Kickoffs and review turns draw nothing.
func botItems(_ events: [AgentEvent], routines: Set<String> = []) -> [BotItem] {
    let main = events.filter { $0.subagent == nil }
    var undone = Set<String>()
    for e in main { if case .learnedUndone(let commit, let path) = e.payload { undone.insert("\(commit)\0\(path)") } }
    // Read whole first, since a reaction lands after its message; the newest wins.
    var reactions: [String: String] = [:]
    var mine: [String: String] = [:]
    for e in main {
        guard case .reaction(let messageId, let emoji, let byUser) = e.payload else { continue }
        if byUser { mine[messageId] = emoji } else { reactions[messageId] = emoji }
    }
    // Tasks the server logged; a bot's call is read only for an id none names,
    // as a log from before that event holds.
    var announced = Set<String>()
    for e in main { if case .taskStarted(let id, _) = e.payload { announced.insert(id.lowercased()) } }
    var started: [String: Set<Int>] = [:]
    for e in main { if case .issueApproved(let card, let n) = e.payload { started[card, default: []].insert(n) } }

    var items: [BotItem] = []
    // A run that asks its bot something reports more than once; its prompt draws once.
    var runs = Set<String>()
    var starts = Set<String>()
    var sends: [String: [(target: String, bot: Bool)]] = [:]
    var review = false
    for e in main {
        switch e.payload {
        case .userMessage(let text, let fromTitle, let fromId, _, let images, let kickoff, let fromBot):
            review = kickoff && text.hasPrefix("Review:")
            if let fromBot {
                items.append(.botMessage(id: e.id, botId: fromBot, title: fromTitle ?? "",
                                         text: stripSender(text, title: fromTitle, id: fromId, bot: true), ts: e.ts))
            } else if let fromId, let note = e.routine {
                if runs.insert(fromId.lowercased()).inserted {
                    items.append(.routinePrompt(id: e.id, name: note.name, prompt: note.prompt, ts: e.ts))
                }
            } else if let fromId {
                if routines.contains(fromId.lowercased()) {
                    items.append(.routine(id: e.id, name: fromTitle ?? "Routine", ts: e.ts))
                } else if !e.fromRoutine {
                    items.append(.report(id: e.id, sessionId: fromId, title: fromTitle ?? "",
                                         text: stripSender(text, title: fromTitle, id: fromId), images: images, ts: e.ts))
                }
                continue
            } else if !kickoff {
                items.append(.user(id: e.id, text: text, images: images, reaction: reactions[e.id], ts: e.ts))
            }
        case .assistantText(let text):
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !review {
                items.append(.assistant(id: e.id, text: text, reaction: mine[e.id], sessionId: e.sessionId, ts: e.ts))
            }
        case .error(let message):
            items.append(.notice(id: e.id, text: message, ts: e.ts))
        case .notice(let text):
            if let note = e.routine { items.append(.routinePrompt(id: "\(e.id):routine", name: note.name, prompt: note.prompt, ts: e.ts)) }
            items.append(.line(id: e.id, kind: CloudBotText.lineKind(text), text: text, ts: e.ts))
        case .mergeCard(let card):
            items.append(.card(id: e.id, card, ts: e.ts))
        case .issueCard(let card):
            items.append(.issues(id: e.id, card, sessionId: e.sessionId, started: started[e.id] ?? [], ts: e.ts))
        case .secretAnswered(let a) where a.draws:
            items.append(.secret(e))
        case .loginAnswered(let a) where a.draws:
            items.append(.secret(e))
        case .restartCut(let cut) where cut.line() != nil:
            items.append(.secret(e))
        case .cloudGitHubLost, .agentSignedIn:
            items.append(.secret(e))
        case .notifySet:
            items.append(.secret(e))
        case .taskStarted(let taskId, let title):
            items.append(.task(id: e.id, sessionId: taskId.lowercased(), title: title, ts: e.ts))
        case .learned(let commit, let files):
            for f in files {
                items.append(.learned(id: "\(e.id):\(f.path)", lesson: f, commit: commit, sessionId: e.sessionId,
                                      undone: undone.contains("\(commit)\0\(f.path)"), ts: e.ts))
            }
        case .turnCompleted(true, let finalText):
            let said = finalText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            // The harness says a failure twice; the red row wins.
            if !said.isEmpty, case .assistant(_, let last, _, _, _)? = items.last,
               last.trimmingCharacters(in: .whitespacesAndNewlines) == said {
                items.removeLast()
            }
            items.append(.notice(id: e.id, text: said.isEmpty ? "Turn failed" : said, ts: e.ts))
        case .toolStarted(let callId, _, _, let input, _):
            guard let cmd = command(input) else { continue }
            let plain = unquoted(cmd)
            if plain.firstMatch(of: startsSession) != nil { starts.insert(callId) }
            let s = sentMessages(cmd, plain)
            if !s.isEmpty { sends[callId] = s }
        case .toolCompleted(let callId, let result) where !result.isError:
            if starts.contains(callId), let m = result.text.firstMatch(of: taskId),
               !announced.contains(String(m.output.1).lowercased()) {
                items.append(.task(id: callId, sessionId: String(m.output.1).lowercased(), title: nil, ts: e.ts))
            }
            var botIds = result.text.matches(of: botSentLine).map { String($0.output.1).lowercased() }
            for (i, s) in (sends[callId] ?? []).enumerated() {
                let key = "\(callId):\(i)"
                if s.bot {
                    items.append(.botSent(id: key, name: s.target, botId: botIds.isEmpty ? nil : botIds.removeFirst(), ts: e.ts))
                } else {
                    items.append(.sent(id: key, target: s.target, ts: e.ts))
                }
            }
        default:
            break
        }
    }
    return items
}

/// Folds each run of task sends with nothing between into one "Messaged" row.
func botRows(_ items: [BotItem]) -> [BotRow] {
    var out: [BotRow] = []
    for item in items {
        if case .sent(let id, let target, let ts) = item {
            if case .talk(let runId, let targets, let runTs)? = out.last {
                out[out.count - 1] = .talk(id: runId, targets: targets + [target], ts: runTs)
            } else {
                out.append(.talk(id: id, targets: [target], ts: ts))
            }
        } else {
            out.append(.item(item))
        }
    }
    return out
}

/// Where unread replies begin: the first of the bot's replies after the
/// reader's own last message. The desktop's `firstUnread`.
func firstUnread(_ items: [BotItem]) -> String? {
    var mark: String?
    for item in items {
        switch item {
        case .user: mark = nil
        case .assistant(let id, _, _, _, _) where mark == nil: mark = id
        default: break
        }
    }
    return mark
}

/// Where unread replies begin among the items up to `upTo`, the last one the
/// chat held when it opened. Nil while not yet known: the reader's last message
/// may sit above what is loaded, so it waits for one of theirs or the whole chat
/// (`complete`). The desktop's `unreadStart`; `.some(nil)` is "settled, none".
func unreadStart(_ items: [BotItem], upTo: String, complete: Bool) -> String?? {
    let seen = items.firstIndex { $0.id == upTo }.map { Array(items[...$0]) } ?? items
    let mine = seen.contains { if case .user = $0 { true } else { false } }
    guard complete || mine else { return nil }
    return .some(firstUnread(seen))
}

/// The tool the bot is on now, for the orb line: "Bash wain session new …".
/// Nil once its turn has no call left open.
func currentTool(_ events: [AgentEvent]) -> String? {
    var done = Set<String>()
    for e in events.reversed() where e.subagent == nil {
        switch e.payload {
        case .userMessage, .turnCompleted: return nil
        case .toolCompleted(let id, _): done.insert(id)
        case .toolStarted(let id, let name, let toolType, let input, _) where !done.contains(id):
            let label = toolLabel(name, pending: true)
            return toolSummary(name, toolType, input).map { "\(label) \($0)" } ?? label
        default: break
        }
    }
    return nil
}

/// Whether the newest prompt is Wain's hidden review, whose reply never draws.
func inReviewTurn(_ events: [AgentEvent]) -> Bool {
    for e in events.reversed() where e.subagent == nil {
        if case .userMessage(let text, _, _, _, _, let kickoff, _) = e.payload { return kickoff && text.hasPrefix("Review:") }
    }
    return false
}

// MARK: Reading the bot's commands

private let startsSession = /\bwain\s+(session\s+new|new)\b/
private let taskId = /(?im)^\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/
/// What `wain bot send` prints, in `apps/cli/src/bot.rs`.
private let botSentLine = /(?im)^(?:Sent to|Queued for) bot ".*" \(([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)\.$/
/// A session id, or a prefix of one long enough to name it.
private let sessionIdLike = /(?i)^[0-9a-f][0-9a-f-]{7,}$/

private func regex(_ p: String, _ o: NSRegularExpression.Options = []) -> NSRegularExpression {
    try! NSRegularExpression(pattern: p, options: o)
}
/// Where a `wain` command may start; the words after it say whether it sends.
private let wainStart = regex(#"\bwain(?=[ \t])"#)
private let heredoc = regex(#"<<-?[ \t]*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2(?=[ \t]*(?:\n|\)|$))"#)
private let subshell = regex(#"\$\(\s*\w+\s+"#)
private let opener = regex(#"(?<!<)<<(?!<)-?[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|([^\s'"<>;&|()]+))"#)

/// A Bash call's command: a string, or argv joined.
private func command(_ input: JSON) -> String? {
    switch input["command"] {
    case .string(let s)?: s
    case .array(let a)?: a.compactMap(\.string).joined(separator: " ")
    default: nil
    }
}

/// The length of `re`'s match starting exactly at `at`, or 0: JS's sticky flag.
private func stuck(_ re: NSRegularExpression, _ s: String, _ at: Int) -> Int {
    let n = (s as NSString).length
    guard at <= n else { return 0 }
    return re.firstMatch(in: s, options: [.anchored, .withTransparentBounds], range: NSRange(location: at, length: n - at))?.range.length ?? 0
}

/// `cmd` with every quoted string, escape and heredoc blanked to spaces, so a
/// `wain … send` spelled inside a message is never read as a command. Same
/// length in UTF-16, so an index into it is an index into `cmd`.
func unquoted(_ cmd: String) -> String {
    let s = cmd as NSString
    let n = s.length
    var out: [unichar] = []
    out.reserveCapacity(n)
    var i = 0
    func blank(_ end: Int) {
        while i < end { out.append(s.character(at: i) == 10 ? 10 : 32); i += 1 }
    }
    let lt: unichar = 60, nl: unichar = 10, slash: unichar = 92, single: unichar = 39, double: unichar = 34, dollar: unichar = 36
    var bodies: [String] = []
    while i < n {
        let c = s.character(at: i)
        if c == lt, let m = opener.firstMatch(in: cmd, options: [.anchored, .withTransparentBounds], range: NSRange(location: i, length: n - i)) {
            let word = (1...3).lazy.map { m.range(at: $0) }.first { $0.location != NSNotFound }.map(s.substring(with:)) ?? ""
            bodies.append(word)
            blank(i + m.range.length)
        } else if c == nl && !bodies.isEmpty {
            out.append(c)
            i += 1
            for word in bodies {
                let close = regex("^[ \\t]*\(NSRegularExpression.escapedPattern(for: word))[ \\t]*$\\n?", .anchorsMatchLines)
                // Unclosed, bash reads the body to the end of input and runs none of it.
                let m = close.firstMatch(in: cmd, range: NSRange(location: i, length: n - i))
                blank(m.map { $0.range.location + $0.range.length } ?? n)
            }
            bodies = []
        } else if c == slash {
            blank(min(i + 2, n))
        } else if c == single {
            let end = s.range(of: "'", range: NSRange(location: i + 1, length: n - i - 1)).location
            blank(end == NSNotFound ? n : end + 1)
        } else if c == double {
            var j = i + 1
            while j < n && s.character(at: j) != double {
                let sub = s.character(at: j) == dollar ? stuck(subshell, cmd, j) : 0
                let inner = sub > 0 ? stuck(heredoc, cmd, j + sub) : 0
                j += s.character(at: j) == slash ? 2 : inner > 0 ? sub + inner : 1
            }
            blank(min(j + 1, n))
        } else {
            out.append(c)
            i += 1
        }
    }
    return String(utf16CodeUnits: out, count: out.count)
}

/// Every `wain session send` and `wain bot send` in one command, with who to.
/// A session send to anything but an id — a loop's `"$id"` — is skipped rather
/// than drawn as a task that opens nothing. The message itself is never drawn.
func sentMessages(_ cmd: String, _ plain: String) -> [(target: String, bot: Bool)] {
    var out: [(target: String, bot: Bool)] = []
    for m in wainStart.matches(in: plain, range: NSRange(location: 0, length: (plain as NSString).length)) {
        guard let words = wainWords(cmd, m.range.location + m.range.length) else { continue }
        // `wain send` is `wain session send` spelled short.
        let bot = words.first == "bot"
        let path: Int
        if words.first == "send" {
            path = 1
        } else if (bot || words.first == "session") && words.count > 1 && words[1] == "send" {
            path = 2
        } else {
            continue
        }
        // No message after the target is no send.
        guard words.count >= path + 2 else { continue }
        let target = words[path]
        if !bot && target.wholeMatch(of: sessionIdLike) == nil { continue }
        out.append((target, bot))
    }
    return out
}

/// The words of the one `wain` command whose arguments start at `start` (a
/// UTF-16 offset), with the send commands' options left out wherever clap lets
/// them sit: the global `--machine <name>` or `--machine=<name>`
/// (apps/cli/src/main.rs), `bot send`'s `--ask` (apps/cli/src/bot.rs), and a
/// `--` ending them. Stops at the command's end or once it holds a send's
/// target and message; `nil` for `--help`, which sends nothing.
private func wainWords(_ cmd: String, _ start: Int) -> [String]? {
    let s = cmd as NSString
    let n = s.length
    let space: unichar = 32, tab: unichar = 9, nl: unichar = 10, cr: unichar = 13
    let slash: unichar = 92, single: unichar = 39, double: unichar = 34
    let ends: Set<unichar> = [59, 38, 124, nl] // ; & | and a new line
    var at = start
    var words: [String] = []
    var options = true
    var machine = false
    // `send <target> <message>`, or `session send …` and `bot send …`.
    while words.count < (words.first == "send" ? 3 : 4) {
        // A `\` line continuation is space to the shell.
        while at < n {
            let c = s.character(at: at)
            if c == space || c == tab { at += 1 }
            else if c == slash, at + 1 < n, s.character(at: at + 1) == nl { at += 2 }
            else { break }
        }
        guard at < n, !ends.contains(s.character(at: at)) else { break }
        // One shell word, unquoted. Only the target and the options are read
        // for their value, so a message this misreads costs nothing.
        let begin = at
        var value: [unichar] = []
        while at < n {
            let c = s.character(at: at)
            if c == space || c == tab || c == cr || ends.contains(c) { break }
            if c == single {
                let close = s.range(of: "'", range: NSRange(location: at + 1, length: n - at - 1)).location
                let end = close == NSNotFound ? n : close
                for k in (at + 1)..<end { value.append(s.character(at: k)) }
                at = min(end + 1, n)
            } else if c == double {
                at += 1
                while at < n && s.character(at: at) != double {
                    if s.character(at: at) == slash && at + 1 < n { at += 1 }
                    value.append(s.character(at: at))
                    at += 1
                }
                at = min(at + 1, n)
            } else if c == slash {
                if at + 1 < n { value.append(s.character(at: at + 1)) }
                at = min(at + 2, n)
            } else {
                value.append(c)
                at += 1
            }
        }
        if at == begin { break }
        let v = String(utf16CodeUnits: value, count: value.count)
        if machine { machine = false }
        else if !options { words.append(v) }
        else if v == "--" { options = false }
        else if v == "--machine" { machine = true }
        else if v == "-h" || v == "--help" { return nil }
        else if v != "--ask" && !v.hasPrefix("--machine=") { words.append(v) }
    }
    return words
}

/// The first drawn row past a saved time, where a conversation's unread begins.
func firstUnread(_ items: [BotItem], after ts: String) -> String? {
    for item in items {
        if let at = item.ts, at > ts { return item.id }
    }
    return nil
}

/// The first turn holding an event past a saved time, for a task's transcript.
func firstUnreadTurn(_ events: [AgentEvent], _ turns: [Turn], after ts: String) -> String? {
    let order = Dictionary(events.enumerated().map { ($0.element.id, $0.offset) }, uniquingKeysWith: { a, _ in a })
    guard let at = events.firstIndex(where: { ($0.ts ?? "") > ts && $0.subagent == nil }) else { return nil }
    for turn in turns {
        let ids = [turn.id] + turn.work.map(\.id) + turn.secrets.map(\.id) + turn.lead.map(\.id)
        if ids.contains(where: { (order[$0] ?? -1) >= at }) { return turn.id }
    }
    return nil
}
