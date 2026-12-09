import SwiftUI
import UIKit

// Settings → Cloud → Projects on the iPhone (#259): an org's Cloud projects, each a repo with its
// setup and its base, and New task's no-base notice. The phone holds no Wain account, so it asks a
// signed-in server (`cloud_projects`, `cloud_project`, `cloud_project_save`…), which passes the site's
// answers through whole. Drawn to "Cloud 6 · Project bases" in Paper ("Wain — Design System" ›
// iPhone — tabs); the words are the desktop's (`apps/desktop/src/lib/cloudProjects.ts`).

// MARK: Wire

/// `cloud_projects {org}`: one row per project.
struct CloudProjectRow: Decodable, Hashable, Identifiable {
    struct Step: Decodable, Hashable { let at: Int; let of: Int; let name: String }
    let id: String
    let repo: String
    let state: String
    var builtAt: String?
    var seconds: Double?
    var step: Step?
}

struct CloudProjectRows: Decodable { let projects: [CloudProjectRow] }

/// `cloud_project {org, id}`: the setup's four parts, which are still Detected, the base, the newest
/// build with its steps and logs, and activity. Env comes as names alone.
struct CloudProject: Decodable, Equatable {
    struct Runtime: Decodable, Hashable { var tool: String; var version: String }
    struct App: Decodable, Hashable { var name: String; var path: String; var build: String; var test: String; var enabled: Bool }
    struct Step: Decodable, Hashable { let name: String; let state: String; var ms: Double?; var log: [String]? }
    struct Build: Decodable, Equatable {
        let status: String
        var saving: Bool?
        let steps: [Step]
        /// The step it is on, failed at or stopped at, from 0.
        var at: Int?
        /// Why it ended where no step says so, in the site's own words.
        var reason: String?
        let startedAt: String
        var seconds: Double?
    }
    struct Base: Decodable, Equatable { var builtAt: String?; var seconds: Double? }
    struct Who: Decodable, Equatable { let name: String? }
    struct Activity: Decodable, Equatable { var who: Who?; let action: String; let names: [String]; let at: String }
    struct Env: Decodable, Hashable { let name: String }

    let id: String
    let repo: String
    let branch: String
    var env: [Env]
    var runtime: [Runtime]
    var install: String
    var apps: [App]
    var detected: [String]
    /// Whether the reader can push to the repo, which changing the setup, building and revealing
    /// take. Absent from a site from before it was sent, which reads as yes.
    var canEdit: Bool?
    var state: String
    var base: Base?
    var build: Build?
    var activity: [Activity]?
}

struct CloudProjectAnswer: Decodable { let project: CloudProject }

/// `cloud_project_detect`: what Detect again would change in each part still marked Detected, and
/// the edited parts it leaves.
struct CloudDetected: Decodable {
    struct Change: Decodable, Hashable { let part: String; var from: JSON?; var to: JSON? }
    let changes: [Change]
    var kept: [String]?
    let project: CloudProject
}

/// `cloud_repo_projects {repo}`: each of the reader's orgs holding the repo's owner, and its project.
struct CloudRepoProjects: Decodable {
    struct Project: Decodable { let id: String; let hasBase: Bool }
    struct Org: Decodable { let id: String; let name: String; var project: Project? }
    let repo: String
    let orgs: [Org]
    var canPush: Bool?
}

/// One project, as a page opens it: through which server, for which org.
struct CloudProjectRef: Hashable, Identifiable {
    let server: UUID
    let org: String
    let id: String
    let repo: String
}

/// Where the no-base notice's Set up goes: the org, and its project of the repo where it has one.
struct BaseNoticeTarget: Hashable { let org: String; let project: String? }

// MARK: Words

enum ProjectText {
    static let note = "A base is the project set up once and saved, so Cloud tasks start ready."
    static let envNote = "Agents on the machine can read these."
    static let removeMessage = "Its setup and base are deleted. Cloud tasks of this repo start from a bare machine."
    static let noRuntime = "Nothing found. The machine's own tools are used."
    static let noApps = "No apps found to build or test."

    static let tools: [String: String] = [
        "node": "Node.js", "pnpm": "pnpm", "yarn": "Yarn", "bun": "Bun", "python": "Python",
        "uv": "uv", "poetry": "Poetry", "rust": "Rust", "go": "Go",
    ]
    static func tool(_ t: String) -> String { tools[t] ?? t }

    /// What the version menu offers for each tool, newest first.
    private static let versions: [String: [String]] = [
        "node": ["24", "22", "20", "18"], "pnpm": ["10", "9", "8"], "yarn": ["4", "3", "1"], "bun": ["1"],
        "python": ["3.13", "3.12", "3.11", "3.10"], "uv": [], "poetry": ["2", "1.8"],
        "rust": ["stable", "beta", "nightly"], "go": ["1.25", "1.24", "1.23"],
    ]

    /// The versions the menu offers, the current one among them, and "" last: the image's own.
    static func versionChoices(_ tool: String, current: String) -> [String] {
        let list = versions[tool] ?? []
        return (list.contains(current) || current.isEmpty ? list : [current] + list) + [""]
    }

    static func version(_ v: String) -> String { v.isEmpty ? "Default" : v }

    /// A step's time: "12 s", "1 min 40 s", "2 min".
    static func stepTime(_ ms: Double) -> String {
        let s = max(0, Int((ms / 1000).rounded()))
        if s < 60 { return "\(s) s" }
        return s % 60 == 0 ? "\(s / 60) min" : "\(s / 60) min \(s % 60) s"
    }

    /// A whole build's time, to the minute past one: "40 s", "6 min", "1 h 5 min".
    static func buildTime(_ seconds: Double) -> String {
        if seconds < 60 { return "\(max(0, Int(seconds.rounded()))) s" }
        let m = Int((seconds / 60).rounded())
        if m < 60 { return "\(m) min" }
        return m % 60 == 0 ? "\(m / 60) h" : "\(m / 60) h \(m % 60) min"
    }

    static func date(_ iso: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
    }

    /// "3 Dec", in the same words on every phone.
    static func day(_ iso: String) -> String {
        guard let d = date(iso) else { return "" }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_GB")
        f.setLocalizedDateFormatFromTemplate("d MMM")
        return f.string(from: d)
    }

    /// "now", "5m", "2h", "1d": how long ago, as the Activity list says it.
    static func ago(_ iso: String, now: Date = .now) -> String {
        let s = max(0, now.timeIntervalSince(date(iso) ?? now))
        if s < 60 { return "now" }
        if s < 3600 { return "\(Int(s / 60))m" }
        if s < 86400 { return "\(Int(s / 3600))h" }
        return "\(Int(s / 86400))d"
    }

    private static func stepOf(_ at: Int, _ of: Int, _ name: String) -> String { "Step \(at + 1) of \(of) · \(name)" }

    /// The step a build failed at, where a step says so.
    private static func failedStep(_ b: CloudProject.Build?) -> CloudProject.Step? {
        guard let b, let at = b.at, b.steps.indices.contains(at), b.steps[at].state == "failed" else { return nil }
        return b.steps[at]
    }

    /// The base card's first line: the state, or the step a build failed at.
    static func stateTitle(_ p: CloudProject) -> String {
        switch p.state {
        case "ready": "Ready"
        case "out_of_date": "Out of date"
        case "building": "Building"
        case "stopped": p.build?.reason ?? "Stopped"
        case "failed": failedStep(p.build).map { "Failed at \($0.name)" } ?? "Failed"
        default: "Not built"
        }
    }

    /// The base card's second line, under its state.
    static func baseLine(_ p: CloudProject) -> String {
        let b = p.build
        let built = p.base?.builtAt.map { "Built \(day($0)) from \(p.branch) · \(buildTime(p.base?.seconds ?? 0))" } ?? ""
        switch p.state {
        case "ready": return built
        case "out_of_date": return "The setup changed since the last build." + (built.isEmpty ? "" : " \(built)")
        case "building":
            if let b, let at = b.at, b.steps.indices.contains(at) { return stepOf(at, b.steps.count, b.steps[at].name) }
            return b?.saving == true ? "Saving the base" : "Starting"
        case "stopped":
            guard let b, let at = b.at, b.steps.indices.contains(at) else { return "" }
            return "At step \(at + 1) of \(b.steps.count) · \(b.steps[at].name)"
        case "failed":
            guard let b else { return "" }
            if failedStep(b) == nil, let reason = b.reason { return reason }
            return "\(day(b.startedAt)) from \(p.branch) · after \(buildTime(b.seconds ?? 0))"
        default: return "No base yet"
        }
    }

    /// A Projects row's state word, which `not_built` has none of.
    static func word(_ state: String) -> String? {
        ["ready": "Ready", "out_of_date": "Out of date", "building": "Building", "failed": "Failed", "stopped": "Stopped"][state]
    }

    /// A Projects row's line after its state word: "Built 3 Dec · 6 min".
    static func rowLine(_ r: CloudProjectRow) -> String {
        switch r.state {
        case "ready": return [r.builtAt.map { "Built \(day($0))" }, r.seconds.map(buildTime)].compactMap { $0 }.joined(separator: " · ")
        case "out_of_date": return r.builtAt.map { "Built \(day($0))" } ?? ""
        case "building": return r.step.map { stepOf($0.at, $0.of, $0.name) } ?? ""
        case "failed": return r.step.map { "At \($0.name)" } ?? ""
        case "stopped": return "Out of Cloud time"
        default: return "No base yet"
        }
    }

    /// The whole row line: "Ready · Built 3 Dec · 6 min".
    static func rowSummary(_ r: CloudProjectRow) -> String {
        [word(r.state), rowLine(r)].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    enum Tone { case echo, bad, plain }

    /// How a log line is drawn: a command echo steps back, a failure is red.
    static func tone(_ line: String) -> Tone {
        if line.range(of: #"^\s*>"#, options: .regularExpression) != nil { return .echo }
        if line.range(of: #"^\s*(✗|×|✕|✖|FAIL\b|ERR!|error\b|Error:)"#, options: .regularExpression) != nil { return .bad }
        return .plain
    }

    static let parts: [String: String] = ["env": "Environment variables", "runtime": "Runtime", "install": "Install", "apps": "Apps"]

    /// The line for an edited part Detect again leaves as it is.
    static func kept(_ part: String) -> String {
        let label = parts[part] ?? part
        return part == "env" || part == "apps" ? "\(label) were edited, so they stay." : "\(label) was edited, so it stays."
    }

    static func detectTitle(_ offer: CloudDetected?) -> String {
        guard let offer else { return "Detect again" }
        let n = offer.changes.count
        return n == 0 ? "Nothing changed" : "Detect again found \(n) \(n == 1 ? "change" : "changes")"
    }

    /// One part's change as the lines Detect again lists: a version moved, an app added, a command.
    static func changeLines(_ c: CloudDetected.Change) -> [String] {
        func objects(_ j: JSON?) -> [[String: JSON]] {
            guard case .array(let a)? = j else { return [] }
            return a.compactMap { if case .object(let o) = $0 { o } else { nil } }
        }
        func text(_ o: [String: JSON], _ k: String) -> String { o[k]?.string ?? "" }
        switch c.part {
        case "runtime":
            let from = objects(c.from), to = objects(c.to)
            var out: [String] = []
            for t in to {
                let name = tool(text(t, "tool"))
                if let was = from.first(where: { text($0, "tool") == text(t, "tool") }) {
                    if text(was, "version") != text(t, "version") { out.append("\(name) \(version(text(was, "version"))) → \(version(text(t, "version")))") }
                } else {
                    out.append(["New: \(name)", text(t, "version")].filter { !$0.isEmpty }.joined(separator: " "))
                }
            }
            for f in from where !to.contains(where: { text($0, "tool") == text(f, "tool") }) { out.append("No longer found: \(tool(text(f, "tool")))") }
            return out
        case "apps":
            let from = objects(c.from), to = objects(c.to)
            var out: [String] = []
            for a in to {
                guard let was = from.first(where: { text($0, "name") == text(a, "name") }) else {
                    out.append("New app: \(text(a, "name"))")
                    continue
                }
                for (field, label) in [("build", "Build"), ("test", "Test")] where text(was, field) != text(a, field) {
                    out.append("\(text(a, "name"))'s \(label) command: \(text(a, field).isEmpty ? "none" : text(a, field))")
                }
            }
            for f in from where !to.contains(where: { text($0, "name") == text(f, "name") }) { out.append("No longer found: \(text(f, "name"))") }
            return out
        case "install":
            return [c.to?.string.flatMap { $0.isEmpty ? nil : $0 } ?? "none"]
        case "env":
            func names(_ j: JSON?) -> [String] { if case .array(let a)? = j { a.compactMap(\.string) } else { [] } }
            let from = names(c.from), to = names(c.to)
            let added = to.filter { !from.contains($0) }, removed = from.filter { !to.contains($0) }
            return (added.isEmpty ? [] : ["New: " + added.joined(separator: ", ")])
                + (removed.isEmpty ? [] : ["No longer listed: " + removed.joined(separator: ", ")])
        default:
            return []
        }
    }

    /// An Activity row's words: who did it, by first name, and what.
    static func activity(_ a: CloudProject.Activity) -> String {
        let who = a.who?.name?.split(separator: " ").first.map(String.init) ?? "Someone"
        let verb = a.action == "reveal" ? "revealed" : a.action == "set" ? "saved" : "removed"
        return "\(who) \(verb) \(a.names.joined(separator: ", "))"
    }

    /// The site's own rule for a variable's name, so a bad one is said before a save.
    static func envNameOK(_ name: String) -> Bool {
        name.range(of: #"^[A-Za-z_][A-Za-z0-9_]{0,127}$"#, options: .regularExpression) != nil
    }

    static func readOnly(_ repo: String) -> String {
        "Only someone who can push to \(repo) can change its setup, build its base or see its values."
    }

    // MARK: The no-base notice

    static func noticeTitle(_ repo: String) -> String { "\(repo) has no base yet." }
    static let noticeLine = "Set up once so future Cloud sessions start with dependencies installed."
    static let optionalBase = "A base is optional. Without one, the task installs dependencies as it runs."
    static let pushTitle = "Push access required"
    static let pushMessage = "You need push access to build a base or start a Cloud task for this project."
    static let setupHint = "Opens Cloud project setup."
    static let askMaintainer = "Ask a repository maintainer for push access."

    /// Where Set up goes, or nil where no notice is due: a Cloud task of the repo would start bare in
    /// every org that could run it. `org`, where New task knows who pays, picks that org alone.
    static func baseNotice(_ answer: CloudRepoProjects, org: String?) -> BaseNoticeTarget? {
        let orgs = org.map { o in answer.orgs.filter { $0.id == o } } ?? answer.orgs
        guard !orgs.isEmpty, !orgs.contains(where: { $0.project?.hasBase == true }) else { return nil }
        let pick = orgs.first { $0.project != nil } ?? orgs[0]
        return BaseNoticeTarget(org: pick.id, project: pick.project?.id)
    }

    private static let skippedKey = "cloud.baseNoticeSkipped"

    /// Don't ask for this project: the notice stays away for `repo` on this phone.
    static func skip(_ repo: String) {
        let list = UserDefaults.standard.stringArray(forKey: skippedKey) ?? []
        if !list.contains(repo.lowercased()) { UserDefaults.standard.set(list + [repo.lowercased()], forKey: skippedKey) }
    }

    static func skipped(_ repo: String) -> Bool {
        (UserDefaults.standard.stringArray(forKey: skippedKey) ?? []).contains(repo.lowercased())
    }
}

// MARK: Pieces

/// The boards' cube: a repo set up on Cloud.
private struct Cube: View {
    var side: CGFloat = 20
    var body: some View {
        Image(systemName: "cube").font(.system(size: side * 0.85)).foregroundStyle(Theme.secondary).frame(width: 22)
            .accessibilityHidden(true)
    }
}

/// A ring with its quarter lit, turning: something running.
private struct Ring: View {
    var side: CGFloat = 13
    var width: CGFloat = 2
    @State private var turned = false
    var body: some View {
        ZStack {
            Circle().stroke(Theme.hairline, lineWidth: width)
            Circle().trim(from: 0, to: 0.25).stroke(Theme.text, style: StrokeStyle(lineWidth: width, lineCap: .round))
                .rotationEffect(.degrees(turned ? 270 : -90))
        }
        .frame(width: side, height: side)
        .onAppear { withAnimation(.linear(duration: 0.9).repeatForever(autoreverses: false)) { turned = true } }
        .accessibilityHidden(true)
    }
}

/// The glyph before a project's state, in a row or on its base card.
private struct StateGlyph: View {
    let state: String
    var body: some View {
        switch state {
        case "ready": Circle().fill(Theme.add).frame(width: 7, height: 7)
        case "out_of_date": Circle().fill(Theme.accent).frame(width: 7, height: 7)
        case "building": Ring(side: 12)
        case "failed": Image(systemName: "xmark.circle.fill").font(.system(size: 13)).foregroundStyle(Theme.destructive)
        case "stopped": Image(systemName: "pause.circle").font(.system(size: 13)).foregroundStyle(Theme.destructive)
        default: Circle().fill(Theme.dim).frame(width: 7, height: 7)
        }
    }
}

/// "Detected": a part still as Wain read it from the repo.
private struct DetectedMark: View {
    var fill = Theme.card
    var body: some View {
        Text("Detected").font(.system(size: 12)).foregroundStyle(Theme.secondary)
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(fill, in: .rect(cornerRadius: 5, style: .continuous))
    }
}

/// The soft pill inside a row: Rebuild, Cancel, Set up.
struct SoftPillStyle: ButtonStyle {
    var fill = Theme.card
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.Font.pill)
            .foregroundStyle(Theme.text)
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            .frame(minHeight: 32)
            .background(fill, in: Capsule())
            .opacity(enabled ? 1 : 0.4)
            .pressed(configuration.isPressed)
    }
}

/// A group's heading, the GitHub card's style, with a mark after it.
private struct Heading<Mark: View>: View {
    let text: String
    @ViewBuilder var mark: Mark
    var body: some View {
        HStack(spacing: Theme.Space.s) {
            Text(text).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
            mark
        }
        .padding(.horizontal, Theme.Space.m)
    }
}

extension Heading where Mark == EmptyView {
    init(_ text: String) { self.text = text; mark = EmptyView() }
}

private func footnote(_ text: String, tone: Color = Theme.tertiary) -> some View {
    Text(text).font(Theme.Font.footnote).foregroundStyle(tone).padding(.horizontal, Theme.Space.m)
        .frame(maxWidth: .infinity, alignment: .leading)
}

/// A full row's tap target: a mark, a label, nothing after.
private struct ActionRow: View {
    let icon: String
    let label: String
    var body: some View {
        HStack(spacing: Theme.Space.m) {
            Image(systemName: icon).font(.system(size: 17)).foregroundStyle(Theme.text).frame(width: 22)
            Text(label).font(Theme.Font.body).foregroundStyle(Theme.text).frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.leading, Theme.Space.l).padding(.trailing, 14).padding(.vertical, Theme.Space.m)
        .frame(minHeight: 48)
        .contentShape(.rect)
    }
}

// MARK: The Projects card

/// Settings → Cloud's Projects card: each of the org's projects with its base's state, and Add
/// project. Read on every visit, and every 3s while a build runs.
struct CloudProjectsGroup: View {
    @Environment(Store.self) private var store
    let server: UUID
    let org: CloudOrg
    @State private var rows: [CloudProjectRow]?
    @State private var opened: CloudProjectRef?
    @State private var shownOrg: String?
    @State private var error: String?
    @State private var adding = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            Heading("Projects")
            if let rows, shownOrg == org.id {
                RowGroup {
                    ForEach(rows) { row in
                        Button { opened = CloudProjectRef(server: server, org: org.id, id: row.id, repo: row.repo) } label: { line(row) }
                            .accessibilityIdentifier("project.\(row.repo)")
                        RowDivider(inset: 0)
                    }
                    Button { adding = true } label: { ActionRow(icon: "plus", label: "Add project") }
                        .accessibilityIdentifier("addProject")
                }
                .buttonStyle(RowButtonStyle())
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity, minHeight: 52)
            }
            footnote(ProjectText.note)
            if let error { footnote(error, tone: Theme.destructive) }
        }
        .task(id: org.id) {
            while !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(rows?.contains { $0.state == "building" } == true ? 3 : 60))
            }
        }
        .sheet(isPresented: $adding) {
            AddProjectSheet(server: server, org: org, added: Set((rows ?? []).map { $0.repo.lowercased() })) { project in
                adding = false
                opened = CloudProjectRef(server: server, org: org.id, id: project.id, repo: project.repo)
            }
        }
        .navigationDestination(item: $opened) { CloudProjectPage(ref: $0) }
        // Back from a project: its state may have moved, or it was removed.
        .onChange(of: opened) { _, now in if now == nil { Task { await load() } } }
    }

    private func line(_ row: CloudProjectRow) -> some View {
        HStack(spacing: Theme.Space.m) {
            Cube()
            VStack(alignment: .leading, spacing: 2) {
                Text(row.repo).font(Theme.Font.body).foregroundStyle(Theme.text)
                HStack(spacing: 6) {
                    StateGlyph(state: row.state)
                    Text(ProjectText.rowSummary(row)).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: "chevron.right").font(Theme.Font.footnoteStrong.font).foregroundStyle(Theme.tertiary)
        }
        .padding(.leading, Theme.Space.l).padding(.trailing, 14).padding(.vertical, Theme.Space.m)
        .frame(minHeight: 60)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    private func load() async {
        do {
            let answer = try await store.call(server, "cloud_projects", ["org": .string(org.id)], as: CloudProjectRows.self).projects
            // Another organization picked meanwhile: this answer is the old one's.
            if Task.isCancelled { return }
            rows = answer
            shownOrg = org.id
            error = nil
        } catch let e {
            error = sentence(e.localizedDescription)
        }
    }
}

// MARK: Add project

/// The org's connected repos, those already added marked Added. Picking one reads it from GitHub,
/// then opens its setup.
private struct AddProjectSheet: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    let server: UUID
    let org: CloudOrg
    let added: Set<String>
    let done: (CloudProject) -> Void
    @State private var owners: [String]?
    @State private var repos: [String]?
    @State private var busy: String?
    @State private var error: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.s) {
                    footnote(lead, tone: Theme.secondary)
                    if let repos {
                        if !repos.isEmpty {
                            RowGroup {
                                ForEach(Array(repos.enumerated()), id: \.element) { i, repo in
                                    if i > 0 { RowDivider(inset: 0) }
                                    repoRow(repo)
                                }
                            }
                        }
                    } else if error == nil {
                        ProgressView().frame(maxWidth: .infinity, minHeight: 52)
                    }
                    if let error { footnote(error, tone: Theme.destructive) }
                }
                .padding(Theme.Space.l)
            }
            .background(Theme.card.ignoresSafeArea())
            .navigationTitle("Add project")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy != nil) } }
        }
        .interactiveDismissDisabled(busy != nil)
        .task { await load() }
    }

    private var lead: String {
        guard let owners else { return "Reading GitHub…" }
        return owners.isEmpty ? "\(org.name) has no GitHub connected yet. Connect GitHub on the Cloud page first."
            : "Repos \(org.name) reaches through \(owners.joined(separator: " and ")) on GitHub."
    }

    private func repoRow(_ repo: String) -> some View {
        let isAdded = added.contains(repo.lowercased())
        return Button { Task { await add(repo) } } label: {
            HStack(spacing: Theme.Space.m) {
                Cube()
                Text(repo).font(Theme.Font.body).foregroundStyle(isAdded ? Theme.tertiary : Theme.text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if busy == repo { ProgressView() } else if isAdded { Text("Added").font(Theme.Font.footnote).foregroundStyle(Theme.tertiary) }
            }
            .padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)
            .frame(minHeight: 52)
            .contentShape(.rect)
        }
        .buttonStyle(RowButtonStyle())
        .disabled(isAdded || busy != nil)
        .accessibilityIdentifier("addRepo.\(repo)")
    }

    private func load() async {
        do {
            let card = try await store.call(server, "cloud_github", ["org": .string(org.id)], as: GitHubCard.self)
            let connected = (card.owners ?? []).filter(\.connected)
            var all: [String] = []
            for o in connected {
                let got = try await store.call(server, "cloud_github_repos", ["org": .string(org.id), "owner": .number(Double(o.id))],
                                               as: GitHubRepos.self)
                all += (got.repos ?? []).map(\.fullName)
            }
            owners = connected.map(\.login)
            let sorted = all.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
            // Added ones first, as the desktop lists them: what the org already has.
            repos = sorted.filter { added.contains($0.lowercased()) } + sorted.filter { !added.contains($0.lowercased()) }
        } catch let e {
            error = sentence(e.localizedDescription)
        }
    }

    private func add(_ repo: String) async {
        busy = repo
        error = nil
        do {
            let got = try await store.call(server, "cloud_project_add", ["org": .string(org.id), "repo": .string(repo)],
                                           as: CloudProjectAnswer.self, timeout: .seconds(90))
            done(got.project)
        } catch let e {
            Haptic.error()
            error = sentence(e.localizedDescription)
            busy = nil
        }
    }
}

// MARK: The setup page

/// One project: its base, then the setup's four parts down the page (Ismat's H1), then Activity. A
/// reader who can't push to the repo sees it all with no edit controls, no Build and no eye.
struct CloudProjectPage: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    let ref: CloudProjectRef
    @State private var project: CloudProject?
    @State private var error: String?
    @State private var busy = false
    @State private var revealed: [String: String] = [:]
    @State private var editing: EnvEdit?
    @State private var detecting = false
    @State private var removing = false
    // Saves started and saves not yet answered: an answer from before the newest edit would take it
    // off the page, and the next edit would build on that. The desktop's rule.
    @State private var edits = 0
    @State private var queued = 0
    @State private var saving: Task<Void, Never>?

    private var canEdit: Bool { project?.canEdit != false }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if let project {
                    if !canEdit {
                        VStack(alignment: .leading, spacing: 4) {
                            footnote(ProjectText.readOnly(project.repo), tone: Theme.secondary)
                            footnote(ProjectText.askMaintainer, tone: Theme.secondary)
                        }
                    }
                    if let error { footnote(error, tone: Theme.destructive) }
                    base(project)
                    env(project)
                    runtime(project)
                    install(project)
                    apps(project)
                    if let activity = project.activity, !activity.isEmpty { self.activity(activity) }
                    if canEdit {
                        RowGroup {
                            Button(role: .destructive) { removing = true } label: {
                                Text("Remove project").font(Theme.Font.body).foregroundStyle(Theme.destructive)
                                    .frame(maxWidth: .infinity, minHeight: 48).contentShape(.rect)
                            }
                            .buttonStyle(RowButtonStyle())
                        }
                    }
                } else if let error {
                    footnote(error, tone: Theme.destructive)
                } else {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 52)
                }
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.top, Theme.Space.m)
            .padding(.bottom, Theme.Space.xl)
        }
        .background(Theme.card.ignoresSafeArea())
        .foregroundStyle(Theme.text)
        .navigationTitle(project?.repo ?? ref.repo)
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: project?.canEdit) { _, allowed in
            if allowed == false, let project {
                UIAccessibility.post(notification: .announcement,
                                     argument: ProjectText.readOnly(project.repo) + " " + ProjectText.askMaintainer)
            }
        }
        .task(id: project?.state == "building") {
            await load()
            while project?.state == "building", !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2))
                await load()
            }
        }
        .task(id: project?.canEdit == false && project?.state != "building") {
            while project?.canEdit == false && project?.state != "building" {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                await load()
            }
        }
        .sheet(item: $editing) { edit in
            EnvSheet(edit: edit, taken: project?.env.map(\.name) ?? [], shown: edit.name.flatMap { revealed[$0] }) { change in
                Task { await saveEnv(change) }
            }
        }
        .sheet(isPresented: $detecting) {
            DetectSheet(ref: ref) { next in
                detecting = false
                project = next
            }
        }
        .confirmationDialog("Remove \(project?.repo ?? ref.repo) from Cloud projects?", isPresented: $removing, titleVisibility: .visible) {
            Button("Remove", role: .destructive) { Task { await remove() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(ProjectText.removeMessage)
        }
    }

    // MARK: The base

    @ViewBuilder private func base(_ p: CloudProject) -> some View {
        let b = p.build
        let showSteps = b != nil && (p.state == "building" || p.state == "failed" || p.state == "stopped")
        let logStep = (p.state == "building" || p.state == "failed") ? b.flatMap { b in b.at.flatMap { b.steps.indices.contains($0) ? b.steps[$0] : nil } } : nil
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            Heading("Base")
            RowGroup {
                baseRow(p)
                if showSteps, let b {
                    RowDivider(inset: 0)
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(Array(b.steps.enumerated()), id: \.offset) { i, step in StepLine(step: step, ms: running(b, i)) }
                    }
                    .padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)
                    if let log = logStep?.log, !log.isEmpty {
                        BuildLog(lines: log, live: p.state == "building").padding(.horizontal, Theme.Space.m).padding(.bottom, Theme.Space.m)
                    }
                }
                if canEdit && p.state != "building" {
                    RowDivider(inset: 0)
                    Button { detecting = true } label: { ActionRow(icon: "rays", label: "Detect again") }
                        .buttonStyle(RowButtonStyle())
                        .accessibilityIdentifier("detectAgain")
                }
            }
        }
    }

    /// The running step's time, as the desktop counts it: the build's age less the steps before it.
    private func running(_ b: CloudProject.Build, _ i: Int) -> Double? {
        let step = b.steps[i]
        guard step.state == "running", let started = ProjectText.date(b.startedAt) else { return step.ms }
        let before = b.steps.prefix(i).reduce(0) { $0 + ($1.ms ?? 0) }
        return max(0, Date.now.timeIntervalSince(started) * 1000 - before)
    }

    @ViewBuilder private func baseRow(_ p: CloudProject) -> some View {
        let red = p.state == "failed" || p.state == "stopped"
        let words = VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                StateGlyph(state: p.state)
                Text(ProjectText.stateTitle(p)).font(Theme.Font.body).foregroundStyle(red ? Theme.destructive : Theme.text)
            }
            Text(ProjectText.baseLine(p)).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        Group {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: Theme.Space.m) {
                    words
                    baseButton(p, wide: true)
                }
            } else {
                HStack(spacing: Theme.Space.m) {
                    words
                    baseButton(p, wide: false)
                }
            }
        }
        .padding(.leading, Theme.Space.l).padding(.trailing, 14).padding(.vertical, 10)
        .frame(minHeight: 60)
        if canEdit && p.state == "not_built" {
            Text(ProjectText.noticeLine).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                .padding(.horizontal, Theme.Space.l).padding(.bottom, Theme.Space.m)
        }
    }

    /// Cancel while it builds; else Build base or Rebuild, for a reader who can push.
    @ViewBuilder private func baseButton(_ p: CloudProject, wide: Bool) -> some View {
        if p.state == "building" {
            Button("Cancel") { Task { await act("cloud_project_cancel") } }
                .buttonStyle(SoftPillStyle()).frame(maxWidth: wide ? .infinity : nil).disabled(busy)
                .accessibilityIdentifier("baseCancel")
        } else if canEdit {
            Button(p.state == "not_built" ? "Build base" : "Rebuild") {
                Task {
                    // A blur's save goes first, or the base is built from the setup before it.
                    await saving?.value
                    if await act("cloud_project_build", stale: { queued > 0 }) == false {
                        let failure = error
                        await load()
                        if canEdit { error = failure }
                    }
                }
            }
            .buttonStyle(SoftPillStyle())
            .frame(maxWidth: wide ? .infinity : nil)
            .disabled(busy)
            .accessibilityIdentifier("baseBuild")
        }
    }

    // MARK: The four parts

    @ViewBuilder private func env(_ p: CloudProject) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            Heading("Environment variables")
            RowGroup {
                ForEach(Array(p.env.enumerated()), id: \.element.name) { i, e in
                    if i > 0 { RowDivider(inset: 0) }
                    envRow(e.name)
                }
                if canEdit {
                    if !p.env.isEmpty { RowDivider(inset: 0) }
                    Button { editing = EnvEdit(name: nil) } label: { ActionRow(icon: "plus", label: "Add variable") }
                        .buttonStyle(RowButtonStyle())
                        .accessibilityIdentifier("addVariable")
                } else if p.env.isEmpty {
                    Text("No variables").font(Theme.Font.body).foregroundStyle(Theme.tertiary)
                        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading).padding(.horizontal, Theme.Space.l)
                }
            }
            footnote(ProjectText.envNote)
        }
    }

    private func envRow(_ name: String) -> some View {
        HStack(spacing: Theme.Space.s) {
            Button { if canEdit { editing = EnvEdit(name: name) } } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).font(Theme.Font.code).foregroundStyle(Theme.text)
                    if let value = revealed[name] {
                        Text(value.isEmpty ? "Empty" : value).font(Theme.Font.code).foregroundStyle(value.isEmpty ? Theme.tertiary : Theme.secondary)
                            .textSelection(.enabled)
                    } else {
                        Text("••••••••••••••••").font(Theme.Font.footnote).tracking(1.3).foregroundStyle(Theme.tertiary)
                            .accessibilityLabel("Hidden")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(RowButtonStyle())
            .disabled(!canEdit)
            .accessibilityHint(canEdit ? "Change its value" : "")
            if canEdit {
                Button { Task { await reveal(name) } } label: {
                    Image(systemName: revealed[name] == nil ? "eye" : "eye.slash").font(.system(size: 17)).foregroundStyle(Theme.secondary)
                        .frame(width: 44, height: 44).contentShape(.rect)
                }
                .buttonStyle(RowButtonStyle())
                .accessibilityLabel(revealed[name] == nil ? "Show value of \(name)" : "Hide value of \(name)")
            }
        }
        .padding(.leading, Theme.Space.l).padding(.trailing, 6).padding(.vertical, 8)
        .frame(minHeight: 60)
    }

    @ViewBuilder private func runtime(_ p: CloudProject) -> some View {
        let marked = p.detected.contains("runtime")
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            Heading("Runtime")
            RowGroup {
                if p.runtime.isEmpty {
                    Text(ProjectText.noRuntime).font(Theme.Font.body).foregroundStyle(Theme.tertiary)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)
                }
                ForEach(Array(p.runtime.enumerated()), id: \.element.tool) { i, r in
                    if i > 0 { RowDivider(inset: 0) }
                    runtimeRow(r, all: p.runtime, marked: marked)
                }
            }
        }
    }

    @ViewBuilder private func runtimeRow(_ r: CloudProject.Runtime, all: [CloudProject.Runtime], marked: Bool) -> some View {
        let label = ProjectText.tool(r.tool)
        let row = Group {
            if typeSize.isAccessibilitySize {
                // As "largest text" draws it: the tool over its version and mark, the chevron at the end.
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(label).foregroundStyle(Theme.text)
                        HStack(spacing: Theme.Space.s) {
                            Text(ProjectText.version(r.version)).foregroundStyle(Theme.secondary)
                            if marked { DetectedMark() }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if canEdit { chevrons }
                }
            } else {
                HStack(spacing: Theme.Space.s) {
                    Text(label).foregroundStyle(Theme.text)
                    if marked { DetectedMark() }
                    Spacer(minLength: Theme.Space.s)
                    Text(ProjectText.version(r.version)).foregroundStyle(Theme.secondary)
                    if canEdit { chevrons }
                }
            }
        }
        .font(Theme.Font.body)
        .padding(.leading, Theme.Space.l).padding(.trailing, 14).padding(.vertical, Theme.Space.m)
        .frame(minHeight: 48)
        .contentShape(.rect)
        if canEdit {
            Menu {
                Picker(label, selection: Binding(get: { r.version }, set: { v in
                    guard v != r.version else { return }
                    save(["runtime": .array(all.map { o in .object(["tool": .string(o.tool), "version": .string(o.tool == r.tool ? v : o.version)]) })]) {
                        $0.runtime = all.map { o in o.tool == r.tool ? CloudProject.Runtime(tool: o.tool, version: v) : o }
                    }
                })) {
                    ForEach(ProjectText.versionChoices(r.tool, current: r.version), id: \.self) { Text(ProjectText.version($0)).tag($0) }
                }
            } label: { row }
            .accessibilityLabel("\(label) version, \(ProjectText.version(r.version))")
        } else {
            row.accessibilityElement(children: .combine)
        }
    }

    private var chevrons: some View {
        Image(systemName: "chevron.up.chevron.down").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.secondary)
    }

    @ViewBuilder private func install(_ p: CloudProject) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            Heading(text: "Install") { if p.detected.contains("install") { DetectedMark(fill: Theme.raised) } }
            CommandBox(text: p.install, canEdit: canEdit, placeholder: "No install command", label: "Install command") { next in
                save(["install": .string(next)]) { $0.install = next }
            }
            .padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.raised, in: .rect(cornerRadius: Theme.Radius.lg, style: .continuous))
        }
    }

    @ViewBuilder private func apps(_ p: CloudProject) -> some View {
        let marked = p.detected.contains("apps")
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            Heading("Apps")
            RowGroup {
                if p.apps.isEmpty {
                    Text(ProjectText.noApps).font(Theme.Font.body).foregroundStyle(Theme.tertiary)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)
                }
                ForEach(Array(p.apps.enumerated()), id: \.element.name) { i, app in
                    if i > 0 { RowDivider(inset: 0) }
                    appRow(app, all: p.apps, marked: marked)
                }
            }
        }
    }

    private func appRow(_ app: CloudProject.App, all: [CloudProject.App], marked: Bool) -> some View {
        func change(_ edit: (inout CloudProject.App) -> Void) {
            let next = all.map { a -> CloudProject.App in
                var a = a
                if a.name == app.name { edit(&a) }
                return a
            }
            save(["apps": .array(next.map { a in
                .object(["name": .string(a.name), "path": .string(a.path), "build": .string(a.build), "test": .string(a.test), "enabled": .bool(a.enabled)])
            })]) { $0.apps = next }
        }
        return HStack(alignment: .center, spacing: Theme.Space.m) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: Theme.Space.s) {
                    Text(app.name).font(Theme.Font.body).foregroundStyle(Theme.text)
                    if marked { DetectedMark() }
                }
                ForEach([("build", "Build"), ("test", "Test")], id: \.0) { field, label in
                    HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s) {
                        Text(label).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary).frame(minWidth: 34, alignment: .leading)
                        CommandField(text: field == "build" ? app.build : app.test, canEdit: canEdit, dim: !app.enabled,
                                    label: "\(app.name)'s \(field) command") { next in
                            change { field == "build" ? ($0.build = next) : ($0.test = next) }
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if canEdit {
                Toggle("Build and test \(app.name)", isOn: Binding(get: { app.enabled }, set: { on in change { $0.enabled = on } }))
                    .labelsHidden().tint(Theme.add)
            } else if !app.enabled {
                Text("Off").font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
            }
        }
        .padding(.leading, Theme.Space.l).padding(.trailing, 14).padding(.vertical, Theme.Space.m)
    }

    private func activity(_ list: [CloudProject.Activity]) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            Heading("Activity")
            RowGroup {
                ForEach(Array(list.enumerated()), id: \.offset) { i, a in
                    if i > 0 { RowDivider(inset: 0) }
                    HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s) {
                        Image(systemName: a.action == "reveal" ? "eye" : a.action == "set" ? "checkmark" : "minus")
                            .font(.system(size: 13)).foregroundStyle(Theme.tertiary).frame(width: 18)
                        Text(ProjectText.activity(a)).font(Theme.Font.subhead).foregroundStyle(Theme.text)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Text(ProjectText.ago(a.at)).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                    }
                    .padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    // MARK: Reads and actions

    private func load() async {
        let at = edits
        let during = queued
        do {
            let got = try await store.call(ref.server, "cloud_project", ["org": .string(ref.org), "id": .string(ref.id)], as: CloudProjectAnswer.self)
            guard during == 0, queued == 0, edits == at else { return }
            if got.project.id != project?.id { revealed = [:] }
            project = got.project
            error = nil
        } catch let e {
            error = sentence(e.localizedDescription)
        }
    }

    /// One change the site answers with the project as it now stands, drawn unless `stale` says a
    /// newer edit is still on its way.
    @discardableResult
    private func act(_ cmd: String, _ args: [String: JSON] = [:], stale: () -> Bool = { false }) async -> Bool {
        busy = true
        error = nil
        defer { busy = false }
        do {
            let got = try await store.call(ref.server, cmd, args.merging(["org": .string(ref.org), "id": .string(ref.id)]) { a, _ in a },
                                           as: CloudProjectAnswer.self, timeout: .seconds(90))
            if !stale() { project = got.project }
            return true
        } catch let e {
            Haptic.error()
            error = sentence(e.localizedDescription)
            return false
        }
    }

    /// A save replaces each part whole, so it lands on the page at once and runs after the one
    /// before: an edit made before the last answer builds on it rather than sending the old one back.
    @discardableResult
    private func save(_ changes: [String: JSON], show: @escaping (inout CloudProject) -> Void) -> Task<Bool, Never> {
        if project != nil { show(&project!) }
        edits += 1
        queued += 1
        let before = saving
        let run = Task { () -> Bool in
            await before?.value
            let ok = await act("cloud_project_save", ["changes": .object(changes)], stale: { queued > 1 })
            queued -= 1
            if !ok && queued == 0 { await load() }
            return ok
        }
        saving = Task { _ = await run.value }
        return run
    }

    private func saveEnv(_ change: EnvChange) async {
        guard let p = project else { return }
        var env: [JSON] = p.env.filter { $0.name != change.name }.map { .object(["name": .string($0.name)]) }
        var names = p.env.map(\.name)
        if let value = change.value {
            env.append(.object(["name": .string(change.name), "value": .string(value)]))
            if !names.contains(change.name) { names.append(change.name) }
        } else {
            names.removeAll { $0 == change.name }
        }
        let shown = names.map { CloudProject.Env(name: $0) }
        if await save(["env": .array(env)], show: { $0.env = shown }).value {
            revealed[change.name] = nil
            editing = nil
        }
    }

    private func reveal(_ name: String) async {
        if revealed[name] != nil {
            revealed[name] = nil
            return
        }
        struct Revealed: Decodable { let value: String }
        do {
            let got = try await store.call(ref.server, "cloud_project_reveal", ["org": .string(ref.org), "id": .string(ref.id), "name": .string(name)],
                                           as: Revealed.self)
            revealed[name] = got.value
            // The site logs every reveal, so Activity is read again.
            await load()
        } catch let e {
            error = sentence(e.localizedDescription)
        }
    }

    private func remove() async {
        do {
            _ = try await store.call(ref.server, "cloud_project_remove", ["org": .string(ref.org), "id": .string(ref.id)], as: JSON.self,
                                     timeout: .seconds(90))
            dismiss()
        } catch let e {
            Haptic.error()
            error = sentence(e.localizedDescription)
        }
    }
}

/// One step of a build: its glyph, its name, its time.
private struct StepLine: View {
    let step: CloudProject.Step
    let ms: Double?

    var body: some View {
        let strong = ["running", "failed", "stopped"].contains(step.state)
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            glyph.frame(width: 16)
            Text(step.name)
                .font(strong ? Theme.Font.pill : Theme.Font.subhead)
                .foregroundStyle(step.state == "failed" ? Theme.destructive : strong ? Theme.text : step.state == "done" ? Theme.secondary : Theme.tertiary)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let ms { Text(ProjectText.stepTime(ms)).font(Theme.Font.footnote).monospacedDigit().foregroundStyle(Theme.tertiary) }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel([step.name, stateWord, ms.map(ProjectText.stepTime)].compactMap { $0 }.joined(separator: ", "))
    }

    private var stateWord: String {
        ["done": "done", "running": "running", "failed": "failed", "stopped": "stopped"][step.state] ?? "waiting"
    }

    @ViewBuilder private var glyph: some View {
        switch step.state {
        case "done": Image(systemName: "checkmark").font(.system(size: 13, weight: .bold)).foregroundStyle(Theme.add)
        case "running": Ring(side: 14, width: 2.2)
        case "failed": Image(systemName: "xmark").font(.system(size: 13, weight: .bold)).foregroundStyle(Theme.destructive)
        case "stopped": Image(systemName: "pause").font(.system(size: 13, weight: .bold)).foregroundStyle(Theme.destructive)
        default: Circle().stroke(Theme.hairline, lineWidth: 1.5).frame(width: 11, height: 11)
        }
    }
}

/// A step's newest lines, kept scrolled to the end while the build runs. Lines wrap, so nothing is
/// cut off at the largest text.
private struct BuildLog: View {
    let lines: [String]
    let live: Bool

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 3) {
                ForEach(Array(lines.enumerated()), id: \.offset) { i, line in
                    HStack(alignment: .firstTextBaseline, spacing: 2) {
                        Text(line.isEmpty ? " " : line).foregroundStyle(color(line))
                        if live && i == lines.count - 1 { Rectangle().fill(Theme.text).frame(width: 6, height: 13).accessibilityHidden(true) }
                    }
                }
            }
            .font(.system(size: 11, design: .monospaced))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Theme.Space.m).padding(.vertical, 10)
        }
        .defaultScrollAnchor(.bottom)
        .frame(maxHeight: 240)
        .fixedSize(horizontal: false, vertical: true)
        .background(Theme.card, in: .rect(cornerRadius: Theme.Radius.sm, style: .continuous))
        .accessibilityLabel("Log")
    }

    private func color(_ line: String) -> Color {
        switch ProjectText.tone(line) {
        case .echo: Theme.tertiary
        case .bad: Theme.destructive
        case .plain: Theme.text
        }
    }
}

/// The install command: lines of mono text, edited in place and saved when the field is left.
private struct CommandBox: View {
    let text: String
    let canEdit: Bool
    let placeholder: String
    let label: String
    let onSave: (String) -> Void
    @State private var draft = ""
    @FocusState private var focused: Bool

    var body: some View {
        if canEdit {
            TextField(placeholder, text: $draft, axis: .vertical)
                .font(.system(size: 13, design: .monospaced))
                .foregroundStyle(Theme.text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($focused)
                .accessibilityLabel(label)
                .onAppear { draft = text }
                .onChange(of: text) { _, now in if !focused { draft = now } }
                .onChange(of: focused) { _, now in
                    let next = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !now && next != text { onSave(next) }
                }
        } else {
            Text(text.isEmpty ? placeholder : text)
                .font(text.isEmpty ? Theme.Font.footnote.font : .system(size: 13, design: .monospaced))
                .foregroundStyle(text.isEmpty ? Theme.tertiary : Theme.text)
        }
    }
}

/// A build or test command, drawn as text and edited in place, saved when the field is left.
private struct CommandField: View {
    let text: String
    let canEdit: Bool
    let dim: Bool
    let label: String
    let onSave: (String) -> Void
    @State private var draft = ""
    @FocusState private var focused: Bool

    var body: some View {
        if canEdit {
            TextField("none", text: $draft, axis: .vertical)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(dim ? Theme.tertiary : Theme.secondary)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.done)
                .focused($focused)
                .accessibilityLabel(label)
                .onAppear { draft = text }
                .onChange(of: text) { _, now in if !focused { draft = now } }
                .onChange(of: focused) { _, now in
                    let next = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !now && next != text { onSave(next) }
                }
                .onSubmit { focused = false }
        } else if text.isEmpty {
            Text("none").font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
        } else {
            Text(text).font(.system(size: 11, design: .monospaced)).foregroundStyle(dim ? Theme.tertiary : Theme.secondary)
        }
    }
}

// MARK: Editing a variable

/// A variable opened for editing, or `nil` for Add variable.
struct EnvEdit: Identifiable, Hashable {
    let name: String?
    var id: String { name ?? "\u{0}new" }
}

/// What the sheet asks the page to save: a value, or `nil` to delete the variable.
struct EnvChange { let name: String; let value: String? }

/// Edit variable, as "editing an env value" draws it: the name, the value pasted over the old one
/// (hidden until its eye is pressed), and Delete variable. Add variable asks for the name too.
private struct EnvSheet: View {
    @Environment(\.dismiss) private var dismiss
    let edit: EnvEdit
    let taken: [String]
    /// The value already revealed on the page, so a reader edits it rather than pasting blind.
    let shown: String?
    let onSave: (EnvChange) -> Void
    @State private var name = ""
    @State private var value = ""
    @State private var plain = false
    @State private var deleting = false
    @FocusState private var focus: Field?
    enum Field { case name, value }

    private var adding: Bool { edit.name == nil }
    private var bad: String? {
        guard adding, !name.isEmpty else { return nil }
        if !ProjectText.envNameOK(name) { return "\(name) isn't a variable name." }
        return taken.contains(name) ? "\(name) is already here." : nil
    }
    private var canSave: Bool { adding ? !name.isEmpty && bad == nil : !value.isEmpty }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: Theme.Space.s) {
                        RowGroup {
                            field("Name") {
                                if adding {
                                    TextField("NAME", text: $name)
                                        .font(.system(size: 15, design: .monospaced))
                                        .textInputAutocapitalization(.characters)
                                        .autocorrectionDisabled()
                                        .focused($focus, equals: .name)
                                        .submitLabel(.next)
                                        .onSubmit { focus = .value }
                                        .onChange(of: name) { _, now in if now.contains(" ") { name = now.replacingOccurrences(of: " ", with: "") } }
                                } else {
                                    Text(edit.name ?? "").font(.system(size: 15, design: .monospaced)).foregroundStyle(Theme.text)
                                }
                            }
                            RowDivider(inset: 0)
                            HStack(spacing: Theme.Space.s) {
                                field("Value") {
                                    Group {
                                        if plain { TextField(adding ? "Value" : "Paste a new value", text: $value) }
                                        else { SecureField(adding ? "Value" : "Paste a new value", text: $value) }
                                    }
                                    .font(.system(size: 15, design: .monospaced))
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .focused($focus, equals: .value)
                                    .submitLabel(.done)
                                    .onSubmit { if canSave { save() } }
                                    .accessibilityLabel(adding ? "Value" : "New value of \(edit.name ?? "")")
                                }
                                Button { plain.toggle() } label: {
                                    Image(systemName: plain ? "eye.slash" : "eye").font(.system(size: 17)).foregroundStyle(Theme.secondary)
                                        .frame(width: 44, height: 44).contentShape(.rect)
                                }
                                .buttonStyle(RowButtonStyle())
                                .padding(.trailing, 6)
                                .accessibilityLabel(plain ? "Hide value" : "Show value")
                            }
                        }
                        if let bad { footnote(bad, tone: Theme.destructive) }
                        footnote(ProjectText.envNote)
                    }
                    if !adding {
                        RowGroup {
                            Button(role: .destructive) { deleting = true } label: {
                                Text("Delete variable").font(Theme.Font.body).foregroundStyle(Theme.destructive)
                                    .frame(maxWidth: .infinity, minHeight: 48).contentShape(.rect)
                            }
                            .buttonStyle(RowButtonStyle())
                        }
                    }
                }
                .padding(Theme.Space.l)
            }
            .background(Theme.card.ignoresSafeArea())
            .navigationTitle(adding ? "Add variable" : "Edit variable")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Save") { save() }.fontWeight(.semibold).disabled(!canSave) }
            }
            .confirmationDialog("Delete \(edit.name ?? "")?", isPresented: $deleting, titleVisibility: .visible) {
                Button("Delete", role: .destructive) { if let n = edit.name { onSave(EnvChange(name: n, value: nil)) } }
                Button("Cancel", role: .cancel) {}
            }
        }
        .presentationBackground(Theme.card)
        .onAppear {
            value = shown ?? ""
            focus = adding ? .name : .value
        }
    }

    private func field<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, Theme.Space.l).padding(.trailing, Theme.Space.l).padding(.vertical, 10)
    }

    private func save() {
        onSave(EnvChange(name: edit.name ?? name, value: value))
    }
}

// MARK: Detect again

/// Reads the repo, then offers what changed in each part still marked Detected, each ticked to
/// apply; an edited part the repo now tells differently is named and left as it is.
private struct DetectSheet: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    let ref: CloudProjectRef
    let applied: (CloudProject) -> Void
    @State private var offer: CloudDetected?
    @State private var ticked: Set<String> = []
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.m) {
                    footnote(lead, tone: Theme.secondary)
                    if let offer, !(offer.changes.isEmpty && (offer.kept ?? []).isEmpty) {
                        RowGroup {
                            ForEach(Array(offer.changes.enumerated()), id: \.element.part) { i, change in
                                if i > 0 { RowDivider(inset: 0) }
                                changeRow(change)
                            }
                            ForEach(offer.kept ?? [], id: \.self) { part in
                                RowDivider(inset: 0)
                                Label(ProjectText.kept(part), systemImage: "info.circle")
                                    .font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)
                            }
                        }
                    } else if offer == nil && error == nil {
                        ProgressView().frame(maxWidth: .infinity, minHeight: 52)
                    }
                    if let error { footnote(error, tone: Theme.destructive) }
                }
                .padding(Theme.Space.l)
            }
            .background(Theme.card.ignoresSafeArea())
            .navigationTitle(ProjectText.detectTitle(offer))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if offer?.changes.isEmpty == false {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Apply \(ticked.count)") { Task { await apply() } }.fontWeight(.semibold).disabled(busy || ticked.isEmpty)
                    }
                } else {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() }.fontWeight(.semibold) }
                }
            }
        }
        .presentationBackground(Theme.card)
        .interactiveDismissDisabled(busy)
        .task { await read() }
    }

    private var lead: String {
        guard let offer else { return "Reading \(ref.repo) on GitHub…" }
        return offer.changes.isEmpty ? "The parts marked Detected already match the repo."
            : "Only parts marked Detected change. Edited parts stay as they are."
    }

    private func changeRow(_ change: CloudDetected.Change) -> some View {
        let on = ticked.contains(change.part)
        return Button {
            if on { ticked.remove(change.part) } else { ticked.insert(change.part) }
        } label: {
            HStack(alignment: .top, spacing: Theme.Space.m) {
                Image(systemName: on ? "checkmark.circle.fill" : "circle").font(.system(size: 20))
                    .foregroundStyle(on ? Theme.text : Theme.tertiary)
                VStack(alignment: .leading, spacing: 4) {
                    Text(ProjectText.parts[change.part] ?? change.part).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                    ForEach(ProjectText.changeLines(change), id: \.self) { line in
                        Text(line).font(Theme.Font.subhead).foregroundStyle(Theme.text)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)
            .contentShape(.rect)
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private func read() async {
        do {
            let got = try await store.call(ref.server, "cloud_project_detect", ["org": .string(ref.org), "id": .string(ref.id), "apply": .null],
                                           as: CloudDetected.self, timeout: .seconds(90))
            offer = got
            ticked = Set(got.changes.map(\.part))
        } catch let e {
            error = sentence(e.localizedDescription)
        }
    }

    private func apply() async {
        busy = true
        error = nil
        do {
            let got = try await store.call(ref.server, "cloud_project_detect",
                                           ["org": .string(ref.org), "id": .string(ref.id), "apply": .array(ticked.sorted().map { .string($0) })],
                                           as: CloudDetected.self, timeout: .seconds(90))
            applied(got.project)
        } catch let e {
            Haptic.error()
            error = sentence(e.localizedDescription)
            busy = false
        }
    }
}

// MARK: New task's notice

/// The compact Cloud decision below the task's picks.
struct BaseNoticeCard: View {
    let repo: String
    let denied: Bool
    let setUp: () -> Void
    let skip: () -> Void
    let choose: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            HStack(alignment: .top, spacing: Theme.Space.s) {
                Image(systemName: denied ? "lock" : "cube")
                    .font(.system(size: 17)).foregroundStyle(Theme.secondary)
                    .frame(width: 20).accessibilityHidden(true)
                Text(denied ? ProjectText.pushTitle : ProjectText.noticeTitle(repo))
                    .font(Theme.Font.headline).foregroundStyle(Theme.text)
                    .accessibilityAddTraits(.isHeader)
                    .fixedSize(horizontal: false, vertical: true)
            }
            VStack(alignment: .leading, spacing: Theme.Space.s) {
                if denied {
                    Text(ProjectText.pushMessage).font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
                    Button("Choose another project", action: choose).buttonStyle(CapsuleButtonStyle())
                } else {
                    Text(ProjectText.noticeLine).font(Theme.Font.subhead).foregroundStyle(Theme.text)
                    Text(ProjectText.optionalBase).font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
                    ViewThatFits(in: .horizontal) {
                        if !typeSize.isAccessibilitySize {
                            HStack(spacing: 6) { actions(wide: false) }
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        VStack(spacing: 4) { actions(wide: true) }
                    }
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .padding(.leading, typeSize.isAccessibilitySize ? 0 : 28)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.page, in: .rect(cornerRadius: Theme.Radius.lg, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg).strokeBorder(Theme.raised))
    }

    @ViewBuilder private func actions(wide: Bool) -> some View {
        Button(action: setUp) {
            Text("Build base").frame(maxWidth: wide ? .infinity : nil, minHeight: 32)
        }
        .buttonStyle(SoftPillStyle(fill: Theme.raised))
        .accessibilityHint(ProjectText.setupHint)
        .accessibilityIdentifier("baseSetUp")
        Button(action: skip) {
            Text("Don't ask for this project").font(Theme.Font.subhead).foregroundStyle(Theme.secondary)
                .frame(maxWidth: wide ? .infinity : nil, minHeight: 44)
                .contentShape(.rect)
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityIdentifier("baseSkip")
    }
}

/// The repo and payer whose decision the sheet can display or act on.
struct BaseNoticeScope: Hashable {
    let server: UUID
    let repo: String
    let org: String?
}

/// Reads the decision and opens its settings without starting a build.
enum BaseNotice {
    @MainActor static func read(_ store: Store, scope: BaseNoticeScope) async -> CloudRepoProjects? {
        try? await store.call(scope.server, "cloud_repo_projects", ["repo": .string(scope.repo), "checkPush": .bool(true)],
                              as: CloudRepoProjects.self)
    }

    @MainActor static func open(_ store: Store, scope: BaseNoticeScope, target: BaseNoticeTarget) async throws -> CloudProjectRef {
        if let id = target.project { return CloudProjectRef(server: scope.server, org: target.org, id: id, repo: scope.repo) }
        let got = try await store.call(scope.server, "cloud_project_add", ["org": .string(target.org), "repo": .string(scope.repo)],
                                       as: CloudProjectAnswer.self, timeout: .seconds(90))
        return CloudProjectRef(server: scope.server, org: target.org, id: got.project.id, repo: got.project.repo)
    }
}
