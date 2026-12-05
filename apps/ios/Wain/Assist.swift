import SwiftUI
import ThinkingOrbs

/// Where `/` and `@` look things up: the session's server, its folder and its agent.
struct AssistScope: Hashable {
    let server: UUID
    let cwd: String
    let harness: String
    /// False in a bot's chat, whose folder holds its notes rather than a project.
    let files: Bool
}

/// The screen's open band, in global points: under its bar and above what pins to its foot.
/// A picker never reaches past it, which at the largest text sizes leaves room for a row or two.
struct AssistBand: Equatable {
    var top: CGFloat = 0
    var bottom: CGFloat = .infinity
}

extension EnvironmentValues {
    @Entry var assistBand = AssistBand()
}

extension View {
    /// Hands the pickers inside this view's safe area as their band.
    func assistBand() -> some View { modifier(AssistBandReader()) }
}

private struct AssistBandReader: ViewModifier {
    @State private var band = AssistBand()

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: AssistBand.self) { p in
                let frame = p.frame(in: .global)
                // The insets are the container's: a view laid out below the bar still reports it,
                // so the larger of the two, never their sum.
                return AssistBand(top: max(frame.minY, p.safeAreaInsets.top), bottom: frame.maxY - p.safeAreaInsets.bottom)
            } action: { band = $0 }
            .environment(\.assistBand, band)
    }
}

/// The composer's `/` command and `@` file pickers, the desktop's `SlashCommandMenu` and
/// `FileMentionMenu`: a card of rows while the text ends in a command or a mention.
/// shortcut: the text's end stands for the caret, which iOS 17's `TextField` doesn't report, so a
/// mention typed mid-sentence opens nothing. Read the selection once iOS 18 is the floor.
struct Assist: View {
    @Environment(Store.self) private var store
    let scope: AssistScope
    @Binding var text: String
    /// How tall it may be where it hangs, from the field to the band's edge.
    var room: CGFloat = .infinity
    @State private var commands: [SlashCommand]?
    @State private var files: [FileMatch] = []
    /// Tall enough for three rows and a sliver of a fourth, so a longer list reads as one to scroll.
    @ScaledMetric(relativeTo: .body) private var tallest: CGFloat = 232

    /// Kept across screens: Claude Code's list is a probe that spawns the CLI and takes a second or more.
    @MainActor private static var cache: [AssistScope: [SlashCommand]] = [:]

    var body: some View {
        let slash = slashQuery(text)
        let mention = slash == nil && scope.files ? mentionQuery(text) : nil
        let shownCommands = slash.map { filterCommands(commands ?? [], $0) } ?? []
        let shownFiles = mention == nil ? [] : files
        // A stack rather than a Group, so it stands there empty and its reads still run.
        VStack(spacing: 0) {
            if slash != nil, commands?.isEmpty == true {
                Text("This agent publishes no slash commands")
                    .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(Theme.Space.m)
                    .padding(6)
                    .menuCard()
                    .transition(.opacity)
            } else if !shownCommands.isEmpty || !shownFiles.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    Text(shownCommands.isEmpty ? "Files" : "Commands")
                        .font(Theme.Font.footnoteStrong).foregroundStyle(Theme.tertiary)
                        .padding(.horizontal, Theme.Space.m)
                        .padding(.top, 6)
                        .padding(.bottom, Theme.Space.xs)
                        .accessibilityAddTraits(.isHeader)
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(shownCommands.enumerated()), id: \.element.name) { i, c in
                                CommandRow(command: c, top: i == 0) { text = "/" + c.name + " " }
                            }
                            ForEach(Array(shownFiles.enumerated()), id: \.element.path) { i, f in
                                FileRow(file: f, top: i == 0) { text = applyMention(text, f.path) }
                            }
                        }
                    }
                    .scrollBounceBehavior(.basedOnSize)
                }
                .padding(6)
                .frame(maxHeight: max(min(tallest, 340, room), 96), alignment: .top)
                .menuCard()
                .transition(.opacity)
            }
        }
        // Its own height, whatever it is offered: it hangs off a zero-height edge.
        .fixedSize(horizontal: false, vertical: true)
        .animation(Theme.motion, value: slash != nil || mention != nil)
        .task(id: scope) {
            guard scope.files else { return }
            _ = try? await store.call(scope.server, "warm_file_index", ["cwd": .string(scope.cwd)], as: JSON.self)
        }
        .task(id: scope) {
            if let hit = Self.cache[scope] { return commands = hit }
            commands = nil
            // A failed read is not an agent with no commands: the picker stays shut rather than saying none.
            guard let read: [SlashCommand] = try? await store.call(scope.server, "list_slash_commands",
                ["cwd": .string(scope.cwd), "harness": .string(scope.harness)]) else { return }
            Self.cache[scope] = read
            if !Task.isCancelled { commands = read }
        }
        .task(id: mention) {
            guard let mention else { return files = [] }
            // A first read skips the wait, so a fresh `@` never opens blank; the rest ride out a burst of typing.
            if !files.isEmpty { try? await Task.sleep(for: .milliseconds(60)) }
            guard !Task.isCancelled, let read: [FileMatch] = try? await store.call(scope.server, "search_files",
                ["cwd": .string(scope.cwd), "query": .string(mention), "limit": .number(25)]) else { return }
            if !Task.isCancelled { files = read }
        }
    }
}

/// `/name` and what it takes, its description under it. The top row is lit as the best match.
private struct CommandRow: View {
    let command: SlashCommand
    let top: Bool
    let pick: () -> Void

    var body: some View {
        MenuRow(top: top, vertical: 9, pick: pick) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s) {
                    Text("/" + command.name).font(Theme.Font.body).fontWeight(.semibold).foregroundStyle(Theme.text)
                    if let hint = command.argumentHint, !hint.isEmpty {
                        Text(hint).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                    }
                }
                if !command.description.isEmpty {
                    Text(command.description).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                }
            }
        }
    }
}

/// The file's name over its folder, the folder cut from the front where it runs long.
private struct FileRow: View {
    let file: FileMatch
    let top: Bool
    let pick: () -> Void

    var body: some View {
        MenuRow(top: top, vertical: Theme.Space.s, pick: pick) {
            HStack(alignment: .top, spacing: Theme.Space.m) {
                Image(systemName: "doc").font(.system(size: 17)).foregroundStyle(Theme.tertiary)
                    .frame(width: 20, height: 20).padding(.top, 2)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Text(file.name.isEmpty ? (file.path as NSString).lastPathComponent : file.name)
                        .font(Theme.Font.body).fontWeight(.medium).foregroundStyle(Theme.text)
                    if !file.dir.isEmpty {
                        Text(file.dir).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                            .lineLimit(1).truncationMode(.head)
                    }
                }
            }
        }
    }
}

private struct MenuRow<Label: View>: View {
    let top: Bool
    let vertical: CGFloat
    let pick: () -> Void
    @ViewBuilder let label: Label

    var body: some View {
        Button {
            Haptic.select()
            pick()
        } label: {
            label
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .padding(.horizontal, Theme.Space.m)
                .padding(.vertical, vertical)
                .background(top ? Theme.selected : .clear, in: .rect(cornerRadius: Theme.Radius.tile, style: .continuous))
        }
        .buttonStyle(RowButtonStyle())
    }
}

private extension View {
    /// A floating card over the chat or the sheet: a hairline edge and a long soft shadow.
    func menuCard() -> some View {
        background(Theme.menu, in: .rect(cornerRadius: Theme.Radius.group, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.group, style: .continuous).strokeBorder(Theme.glassEdge, lineWidth: 0.5))
            .shadow(color: Theme.shadow, radius: 16, y: 12)
    }
}

/// The command being typed: only a leading slash, the CLI's own rule, and only while it is one word.
func slashQuery(_ text: String) -> String? {
    guard text.hasPrefix("/"), !text.contains(where: \.isWhitespace) else { return nil }
    return String(text.dropFirst())
}

/// The `@` mention the text ends in. It must open its word, so the `@` in an email address opens nothing.
func mentionQuery(_ text: String) -> String? {
    let word = text.split(omittingEmptySubsequences: false, whereSeparator: \.isWhitespace).last ?? ""
    return word.hasPrefix("@") ? String(word.dropFirst()) : nil
}

/// The mention the text ends in, swapped for `path`, with the space a next word needs.
func applyMention(_ text: String, _ path: String) -> String {
    let start = text.lastIndex(where: \.isWhitespace).map { text.index(after: $0) } ?? text.startIndex
    return text[..<start] + "@" + path + " "
}

/// Commands matching `query`, best first: `slash.ts`' ranking, so a typed prefix beats a word in a description.
func filterCommands(_ commands: [SlashCommand], _ query: String) -> [SlashCommand] {
    let q = query.lowercased()
    func score(_ c: SlashCommand) -> Int? {
        let name = c.name.lowercased()
        if q.isEmpty || name.hasPrefix(q) { return 0 }
        if (c.aliases ?? []).contains(where: { $0.lowercased().hasPrefix(q) }) { return 1 }
        // `railway:deploy` is found by "deploy" ahead of anything that only mentions it.
        if let colon = name.firstIndex(of: ":"), name[name.index(after: colon)...].hasPrefix(q) { return 2 }
        if name.contains(q) { return 3 }
        if c.description.lowercased().contains(q) { return 4 }
        return nil
    }
    // Swift's sort isn't stable, so the CLI's own order rides along as the tiebreak.
    return commands.enumerated().compactMap { i, c in score(c).map { (i, $0, c) } }
        .sorted { ($0.1, $0.0) < ($1.1, $1.0) }
        .map(\.2)
}

/// The `continue` the server sends once the usage limit resets, and its switch: the desktop's
/// `AutoContinueNotice`. Cancel turns it off; the line stays as the way back on until the time
/// passes. `cut` is a restart's resume instead, whose time is only a slot in the restart's stagger.
struct AutoContinueNotice: View {
    let at: String
    let off: Bool
    var cut = false
    let toggle: (Bool) -> Void
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        if off {
            Button { toggle(true) } label: {
                HStack(alignment: .top, spacing: Theme.Space.s) {
                    Image(systemName: "play.fill").font(.system(size: 13)).frame(height: 20)
                    Text(cut ? "Resume" : "Continue when limit resets").font(Theme.Font.pill)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .foregroundStyle(Theme.text)
                .padding(.leading, Theme.Space.l)
                .padding(.top, Theme.Space.m)
                .padding(.bottom, Theme.Space.xs)
                .frame(minHeight: 44)
            }
            .buttonStyle(RowButtonStyle())
        } else if size.isAccessibilitySize {
            // The words take the width they need; Cancel goes under them rather than squeezing them.
            VStack(alignment: .leading, spacing: 0) {
                line
                cancel.padding(.trailing, Theme.Space.m)
            }
            .padding(.leading, Theme.Space.l)
            .padding(.top, Theme.Space.s)
        } else {
            HStack(spacing: Theme.Space.s) {
                line
                cancel.padding(.leading, Theme.Space.m)
            }
            .padding(.leading, Theme.Space.l)
            .padding(.trailing, Theme.Space.xs)
            .padding(.top, Theme.Space.xs)
        }
    }

    private var line: some View {
        HStack(alignment: .top, spacing: Theme.Space.s) {
            Orb(.waiting, size: 18).frame(height: 20)
            Text(cut ? "Resuming after a restart…" : "Continues automatically at \(resetTime(at))")
                .font(Theme.Font.subhead).foregroundStyle(Theme.text)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var cancel: some View {
        Button("Cancel") { toggle(false) }
            .font(Theme.Font.pill).foregroundStyle(Theme.text)
            .padding(.trailing, Theme.Space.xs)
            .frame(minHeight: 44)
            .buttonStyle(RowButtonStyle())
            .accessibilityLabel("Cancel auto-continue")
    }
}

/// `format.ts`' `resetTime`: the time, with "tomorrow" or a date when it is not today.
func resetTime(_ iso: String, now: Date = .now) -> String {
    guard let at = parseDate(iso) else { return "" }
    let time = at.formatted(date: .omitted, time: .shortened)
    let cal = Calendar.current
    // Calendar days, not a 24-hour distance: 11pm to 1am is two hours away and still "tomorrow".
    let days = cal.dateComponents([.day], from: cal.startOfDay(for: now), to: cal.startOfDay(for: at)).day ?? 0
    if days <= 0 { return time }
    if days == 1 { return "\(time) tomorrow" }
    return "\(time) on \(at.formatted(.dateTime.month(.abbreviated).day()))"
}
