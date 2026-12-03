import SwiftUI
import ThinkingOrbs
import UIKit

/// A server session's browser tab, live and full screen (#168): watched while
/// the agent drives it, driven once the reader takes over. A tap clicks where
/// it lands, a swipe scrolls, and a field raises the keyboard. Done is the only
/// way back: closing the page leaves a drive held.
struct ServerBrowserPage: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    let key: SessionKey
    @State var tab: Int

    @State private var stage: CGSize = .zero
    @State private var error: String?
    @State private var raise = 0
    @State private var inputs = InputQueue()
    @State private var known: [Int: ServerBrowserList.Tab] = [:]
    @AppStorage("wain.serverBrowserHint") private var hint = true
    /// × on the Google-refused line: hidden until the next refusal or a Done, never for good.
    @State private var refusalHidden = false

    private var browsers: ServerBrowsers { store.browsers }
    private var list: ServerBrowserList? { browsers.list(key) }
    private var page: ServerBrowserList.Tab? { list?.tabs.first { $0.id == tab } }
    private var driving: Bool { browsers.drivingHere(key) }
    private var connection: Connection? { store.connection(key.server) }
    private var state: Connection.State? { store.serverState[key.server] }
    private var connected: Bool { state == .connected }
    private var name: String { store.name(of: key.server) }
    private var refused: Bool { page?.googleRefused == true }
    /// A Mac among the machines, by the name Machines lists it under.
    private var mac: String? {
        store.servers.first { $0.id != key.server && store.connection($0.id)?.welcome?.app == true }.map { store.name(of: $0.id) }
    }

    var body: some View {
        VStack(spacing: 0) {
            top
            // The Google-refused line takes the passkey hint's slot, so the two never show at once.
            if refused && !refusalHidden {
                hintBar(googleRefusedLine(server: name, mac: mac)) { refusalHidden = true }
            } else if driving && hint {
                hintBar("Passkeys don't work here. Use a password and a code.") { hint = false }
            }
            ZStack {
                (driving ? Theme.page : Theme.well)
                LiveStage(browsers: browsers, key: key, tab: tab, driving: driving && connected, raise: raise,
                          send: { inputs.push($0) }, tapped: checkField)
                    .padding(.vertical, driving ? 0 : Theme.Space.l)
                if !connected { offline }
            }
            .onGeometryChange(for: CGSize.self) { $0.size } action: { stage = $0 }
            if let error {
                Text(error).font(Theme.Font.footnote).foregroundStyle(Theme.destructive)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Theme.Space.l).padding(.top, Theme.Space.s)
            }
            bottom
        }
        .background(Theme.page.ignoresSafeArea())
        .onAppear {
            inputs.flush = { [store, key] events in
                guard let c = store.connection(key.server) else { return }
                try? await store.browsers.input(c, key, tab: tab, events)
            }
            known = Dictionary((list?.tabs ?? []).map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        }
        // Frames only while on screen and connected; the watch follows the stage.
        .task(id: WatchKey(tab: tab, width: Int(stage.width), height: Int(stage.height), on: connected)) {
            guard connected, stage.width > 0, let c = connection else { return }
            try? await Task.sleep(for: .milliseconds(150))
            let scale = UITraitCollection.current.displayScale
            try? await browsers.watch(c, key, tab: tab, maxWidth: Int(stage.width * scale), maxHeight: Int(stage.height * scale),
                                      quality: store.expensiveNetwork ? 50 : 75)
        }
        .onDisappear { if let c = connection { Task { await browsers.unwatch(c, key, tab: tab) } } }
        // A popup followed leaves its opener, which a watch would keep streaming and never discarded.
        .onChange(of: tab) { old, _ in if let c = connection { Task { await browsers.unwatch(c, key, tab: old) } } }
        // A drive's page follows the stage, keyboard and rotation included, once it settles.
        .task(id: driving ? WatchKey(tab: tab, width: Int(stage.width), height: Int(stage.height), on: connected) : nil) {
            guard driving, connected, stage.width > 0, let c = connection else { return }
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled else { return }
            await browsers.resize(c, key, tab: tab, metrics: metrics)
        }
        .onChange(of: list?.tabs) { follow($1 ?? []) }
        // The server forgets a refusal at a take; a Done still on it shows the line again.
        .onChange(of: refused) { if !$1 { refusalHidden = false } }
        .onChange(of: driving) { refusalHidden = false }
        .alert(dialogTitle, isPresented: dialogShown, presenting: driving ? page?.dialog : nil) { d in
            dialogActions(d)
        } message: { d in
            if d.type != "beforeunload" { Text(d.message) }
        }
    }

    // MARK: Bars

    private var top: some View {
        HStack(spacing: 10) {
            Button { dismiss() } label: { Image(systemName: "xmark") }
                .buttonStyle(GlassCircleStyle())
                .accessibilityLabel("Close")
            VStack(spacing: 0) {
                HStack(spacing: 6) {
                    ServerGlyph().fill(Theme.secondary, style: FillStyle(eoFill: true)).frame(width: 14, height: 14)
                    Text(name).font(Theme.Font.headline).foregroundStyle(Theme.text).lineLimit(1)
                }
                Text(subtitle).font(.system(size: 12)).foregroundStyle(Theme.secondary).lineLimit(1).truncationMode(.middle)
            }
            .frame(maxWidth: .infinity)
            Color.clear.frame(width: Theme.Viewer.thumb, height: Theme.Viewer.thumb)
        }
        .padding(.horizontal, Theme.Space.l)
        .padding(.top, Theme.Space.xs)
        .padding(.bottom, 10)
    }

    /// Who has the page: the agent's verb, another device, or the address.
    private var subtitle: String {
        if !driving, let driver = list?.driver { return "Driving on \(driver.device)" }
        if !driving, let doing = browsers.doing(key, tab: tab) { return "Agent is \(doing)" }
        return bareURL(page?.url ?? "")
    }

    private func hintBar(_ text: String, dismiss: @escaping () -> Void) -> some View {
        HStack(spacing: 10) {
            Text(text)
                .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: dismiss) {
                Image(systemName: "xmark").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.tertiary)
                    .frame(width: 28, height: 28)
            }
            .accessibilityLabel("Dismiss")
        }
        .padding(.vertical, Theme.Space.s)
        .padding(.leading, Theme.Space.l)
        .padding(.trailing, Theme.Space.s)
        .background(Theme.well)
        .overlay(alignment: .bottom) { Theme.hairline.frame(height: 0.5) }
    }

    @ViewBuilder private var bottom: some View {
        if driving {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 0) {
                    Text("You're driving").font(Theme.Font.pill).foregroundStyle(Theme.text)
                    Text(store.asksLogin(key) ? "The agent waits for this login"
                         : store.items[key]?.busy == true ? "The agent is paused" : "No agent is waiting")
                        .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Button { raise += 1 } label: { Image(systemName: "keyboard") }
                    .buttonStyle(GlassCircleStyle())
                    .accessibilityLabel("Keyboard")
                Button("Done", action: handBack)
                    .buttonStyle(PrimaryButtonStyle(height: 40))
                    .disabled(!connected)
                    .accessibilityIdentifier("handBack")
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.vertical, 10)
            .overlay(alignment: .top) { Theme.hairline.frame(height: 0.5) }
        } else {
            Button(action: takeOver) { Text("Take over").frame(maxWidth: .infinity) }
                .buttonStyle(SecondaryButtonStyle(fill: Theme.raised))
                .disabled(!connected || page == nil)
                .padding(.horizontal, Theme.Space.l)
                .padding(.vertical, Theme.Space.m)
        }
    }

    // MARK: Overlays

    /// The last frame stays under it, dimmed, while the socket is gone.
    @ViewBuilder private var offline: some View {
        let reconnecting = store.online && { if case .failed = state { false } else { true } }()
        Theme.page.opacity(0.55)
        VStack(spacing: 6) {
            if reconnecting {
                Orb(.reconnecting, size: 24, label: "Reconnecting").padding(.bottom, Theme.Space.xs)
                Text("Reconnecting to \(name)…").font(Theme.Font.pill).foregroundStyle(Theme.text)
                if driving { Text("Your input is paused.").font(Theme.Font.footnote).foregroundStyle(Theme.secondary) }
            } else {
                Image(systemName: "antenna.radiowaves.left.and.right.slash").font(.title2).foregroundStyle(Theme.secondary)
                Text("\(name) is offline").font(Theme.Font.pill).foregroundStyle(Theme.text)
                Button("Try again") { Task { await store.retry(key.server) } }
                    .buttonStyle(PillButtonStyle(fill: Theme.tile, height: 36))
                    .padding(.top, Theme.Space.xs)
            }
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 20)
        .background(Theme.card, in: .rect(cornerRadius: Theme.Radius.lg, style: .continuous))
        .shadow(color: Theme.shadow, radius: 20, y: 8)
    }

    private var dialogShown: Binding<Bool> {
        Binding(get: { driving && page?.dialog != nil }, set: { _ in })
    }

    private var dialogTitle: String {
        page?.dialog?.type == "beforeunload" ? "Leave this page?" : bareURL(page?.url ?? "").components(separatedBy: "/").first ?? ""
    }

    @ViewBuilder private func dialogActions(_ d: ServerBrowserList.PageDialog) -> some View {
        DialogActions(dialog: d) { accept, text in
            guard let c = connection else { return }
            Task { await browsers.answerDialog(c, key, tab: tab, accept: accept, text: text) }
        }
    }

    // MARK: Actions

    /// The stage in CSS pixels at the screen's own scale, so the page is drawn 1:1.
    private var metrics: ServerBrowsers.Metrics {
        let scale = Int(UITraitCollection.current.displayScale.rounded())
        return .init(width: max(64, Int(stage.width)), height: max(64, Int(stage.height)), scale: min(3, max(1, scale)))
    }

    private func takeOver() {
        guard let c = connection else { return }
        error = nil
        Task {
            do {
                try await browsers.take(c, key, tab: tab, metrics: metrics, device: UIDevice.current.model)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func handBack() {
        guard let c = connection else { return }
        error = nil
        Task {
            do {
                try await browsers.done(c, key)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    /// A tap that focused a field raises the keyboard; the page says once it has moved focus.
    private func checkField() {
        guard let c = connection else { return }
        Task {
            try? await Task.sleep(for: .milliseconds(120))
            if await browsers.editable(c, key, tab: tab) { raise += 1 }
        }
    }

    /// A popup opened while the reader drives is where they are, an OAuth window
    /// say; its closing goes back to its opener.
    private func follow(_ tabs: [ServerBrowserList.Tab]) {
        defer { known = Dictionary(tabs.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a }) }
        if driving, let popup = tabs.first(where: { $0.opener == tab && known[$0.id] == nil }) {
            tab = popup.id
        } else if !tabs.contains(where: { $0.id == tab }) {
            if let opener = known[tab]?.opener, tabs.contains(where: { $0.id == opener }) { tab = opener } else { dismiss() }
        }
    }
}

private struct WatchKey: Equatable {
    let tab: Int
    let width: Int
    let height: Int
    let on: Bool
}

/// A page's `alert`, `confirm`, `prompt` or leave-page, answered by the reader driving.
private struct DialogActions: View {
    let dialog: ServerBrowserList.PageDialog
    let answer: (Bool, String?) -> Void
    @State private var text = ""

    var body: some View {
        if dialog.type == "prompt" {
            TextField("", text: $text).onAppear { text = dialog.defaultPrompt ?? "" }
        }
        if dialog.type != "alert" { Button("Cancel", role: .cancel) { answer(false, nil) } }
        Button(dialog.type == "beforeunload" ? "Leave" : "OK") { answer(true, dialog.type == "prompt" ? text : nil) }
    }
}

/// Input goes out in order, one call at a time; what queues meanwhile goes in
/// the next, a run of swipes as one.
@MainActor final class InputQueue {
    var flush: ([BrowserInput]) async -> Void = { _ in }
    private var queue: [BrowserInput] = []
    private var sending = false

    func push(_ events: [BrowserInput]) {
        for e in events { BrowserInput.coalesce(&queue, e) }
        guard !sending else { return }
        sending = true
        Task {
            while !queue.isEmpty {
                let batch = queue
                queue = []
                await flush(batch)
            }
            sending = false
        }
    }
}

// MARK: Stage

/// The frames, drawn straight from the socket rather than through SwiftUI's
/// state, and the reader's touches and keys while driving.
private struct LiveStage: UIViewRepresentable {
    let browsers: ServerBrowsers
    let key: SessionKey
    let tab: Int
    let driving: Bool
    /// Bumped to raise the keyboard.
    let raise: Int
    let send: ([BrowserInput]) -> Void
    let tapped: () -> Void

    func makeUIView(context: Context) -> StageView { StageView() }

    func updateUIView(_ v: StageView, context: Context) {
        v.send = send
        v.tapped = tapped
        v.driving = driving
        let id = "\(key.server)/\(key.id)/\(tab)"
        if v.painting != id {
            v.stop?()
            v.painting = id
            v.stop = browsers.onFrame(key, tab: tab) { [weak v] header, jpeg in v?.paint(header, jpeg) }
        }
        if driving, raise != v.raised {
            v.raised = raise
            v.keys.becomeFirstResponder()
        }
        if !driving { v.keys.resignFirstResponder() }
    }

    static func dismantleUIView(_ v: StageView, coordinator: ()) { v.stop?() }
}

/// The frame in a zooming scroll view: pinch zooms the picture alone while
/// watching. Driving, the page is laid out at the stage's own size, so a tap
/// maps straight onto it and a swipe is the page's wheel.
private final class StageView: UIScrollView, UIScrollViewDelegate {
    let imageView = UIImageView()
    let keys = KeyInput()
    var send: ([BrowserInput]) -> Void = { _ in }
    var tapped: () -> Void = {}
    var painting: String?
    var stop: (() -> Void)?
    var raised = 0
    private var meta: BrowserFrameHeader.Metadata?
    private let swipe = UIPanGestureRecognizer()
    private let zoomTap = UITapGestureRecognizer()

    var driving = false {
        didSet {
            guard driving != oldValue else { return }
            if driving { setZoomScale(1, animated: false) }
            maximumZoomScale = driving ? 1 : Theme.Viewer.maxZoom
            swipe.isEnabled = driving
            zoomTap.isEnabled = !driving
        }
    }

    init() {
        super.init(frame: .zero)
        delegate = self
        maximumZoomScale = Theme.Viewer.maxZoom
        showsHorizontalScrollIndicator = false
        showsVerticalScrollIndicator = false
        contentInsetAdjustmentBehavior = .never
        imageView.isUserInteractionEnabled = true
        imageView.isAccessibilityElement = true
        imageView.accessibilityLabel = "Live page"
        imageView.accessibilityTraits = .image
        addSubview(imageView)
        addSubview(keys)
        keys.frame = CGRect(x: 0, y: 0, width: 1, height: 1)
        keys.onText = { [weak self] in self?.send(BrowserInput.typed($0)) }
        keys.onBackspace = { [weak self] in self?.send(BrowserInput.backspace) }
        panGestureRecognizer.isEnabled = false

        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped(_:)))
        zoomTap.addTarget(self, action: #selector(zoomTapped(_:)))
        zoomTap.numberOfTapsRequired = 2
        tap.require(toFail: zoomTap)
        swipe.addTarget(self, action: #selector(swiped(_:)))
        swipe.isEnabled = false
        let press = UILongPressGestureRecognizer(target: self, action: #selector(pressed(_:)))
        for g in [tap, zoomTap, swipe, press] as [UIGestureRecognizer] { imageView.addGestureRecognizer(g) }
        imageView.addInteraction(UIEditMenuInteraction(delegate: nil))
    }

    required init?(coder: NSCoder) { fatalError() }

    func paint(_ header: BrowserFrameHeader, _ jpeg: Data) {
        guard let image = UIImage(data: jpeg) else { return }
        let resized = imageView.image?.size != image.size
        imageView.image = image
        meta = header.metadata
        if resized { setNeedsLayout() }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        // Fitted only at rest: zoomed, the scroll view owns the frame.
        if zoomScale == 1, let size = imageView.image?.size, size.width > 0, size.height > 0, bounds.width > 0 {
            let s = min(bounds.width / size.width, bounds.height / size.height)
            let fitted = CGSize(width: size.width * s, height: size.height * s)
            if imageView.bounds.size != fitted {
                imageView.frame = CGRect(origin: .zero, size: fitted)
                contentSize = fitted
            }
        }
        imageView.center = CGPoint(x: max(bounds.width, contentSize.width) / 2,
                                   y: driving ? imageView.frame.height / 2 : max(bounds.height, contentSize.height) / 2)
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        setNeedsLayout()
        panGestureRecognizer.isEnabled = zoomScale > 1.01
    }

    private func point(_ g: UIGestureRecognizer) -> CGPoint? {
        guard let meta, imageView.bounds.width > 0 else { return nil }
        return pagePoint(g.location(in: imageView), in: imageView.bounds, meta)
    }

    @objc private func tapped(_ g: UITapGestureRecognizer) {
        guard driving, let at = point(g) else { return }
        send(BrowserInput.tap(x: at.x, y: at.y))
        tapped()
    }

    @objc private func zoomTapped(_ g: UITapGestureRecognizer) {
        if zoomScale > 1 { return setZoomScale(1, animated: true) }
        let p = g.location(in: imageView), scale: CGFloat = 2.5
        let size = CGSize(width: bounds.width / scale, height: bounds.height / scale)
        zoom(to: CGRect(x: p.x - size.width / 2, y: p.y - size.height / 2, width: size.width, height: size.height), animated: true)
    }

    /// A swipe's travel as the page's wheel, in its own pixels: up scrolls down.
    @objc private func swiped(_ g: UIPanGestureRecognizer) {
        guard driving, let meta, let at = point(g) else { return }
        let travel = g.translation(in: imageView)
        g.setTranslation(.zero, in: imageView)
        let k = meta.deviceWidth / imageView.bounds.width
        send([.wheel(x: at.x, y: at.y, deltaX: -travel.x * k, deltaY: -travel.y * k)])
    }

    /// A long press clicks there and offers the system's Paste, which hands the
    /// text over with no clipboard prompt.
    @objc private func pressed(_ g: UILongPressGestureRecognizer) {
        guard driving, g.state == .began, let at = point(g) else { return }
        send(BrowserInput.tap(x: at.x, y: at.y))
        keys.becomeFirstResponder()
        let menu = imageView.interactions.compactMap { $0 as? UIEditMenuInteraction }.first
        menu?.presentEditMenu(with: UIEditMenuConfiguration(identifier: nil, sourcePoint: g.location(in: imageView)))
    }
}

/// The keyboard's end of the page: invisible, it takes what the keyboard types
/// and never holds it, so nothing typed, a password included, stays on the phone.
private final class KeyInput: UIView, UIKeyInput {
    var onText: (String) -> Void = { _ in }
    var onBackspace: () -> Void = {}

    override var canBecomeFirstResponder: Bool { true }
    /// Always, so Backspace is never greyed out over a field only the page can see.
    var hasText: Bool { true }
    func insertText(_ text: String) { onText(text) }
    func deleteBackward() { onBackspace() }

    var autocorrectionType: UITextAutocorrectionType = .no
    var autocapitalizationType: UITextAutocapitalizationType = .none
    var spellCheckingType: UITextSpellCheckingType = .no
    var smartQuotesType: UITextSmartQuotesType = .no
    var smartDashesType: UITextSmartDashesType = .no
    var smartInsertDeleteType: UITextSmartInsertDeleteType = .no
    var returnKeyType: UIReturnKeyType = .go

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        action == #selector(paste(_:)) && UIPasteboard.general.hasStrings
    }

    override func paste(_ sender: Any?) {
        if let text = UIPasteboard.general.string, !text.isEmpty { onText(text) }
    }
}

/// A server's browser still being fetched, or failing to be (#169): the state
/// in a sentence, a bar while it runs and Retry where retrying can help. Drawn
/// in the Local servers sheet, and by the ask card where a site waits on it.
struct BrowserSetupBlock: View {
    let name: String
    let setup: BrowserSetup
    /// A login waits on it, so the line says that opens next.
    var waiting = false
    let retry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s) {
            switch setup {
            case .settingUp(let percent):
                Text("\(name) is setting up its browser (\(percent)%)")
                    .font(Theme.Font.body).foregroundStyle(Theme.text)
                GeometryReader { g in
                    Capsule().fill(Theme.tile)
                        .overlay(alignment: .leading) {
                            Capsule().fill(Theme.text).frame(width: g.size.width * CGFloat(percent) / 100)
                        }
                }
                .frame(height: 4)
                .animation(Theme.motion, value: percent)
                Text(waiting ? "This happens once. Your login will open when it's done." : "This happens once.")
                    .font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
            case .failed:
                Text("\(name) couldn't set up its browser")
                    .font(Theme.Font.body).foregroundStyle(Theme.text)
                if let because = setup.because {
                    Text(because).font(Theme.Font.footnote).foregroundStyle(Theme.secondary)
                }
                if !setup.retries {
                    Text(BrowserSetup.platforms).font(Theme.Font.footnote).foregroundStyle(Theme.tertiary)
                }
                if setup.retries {
                    Button("Retry", action: retry)
                        .font(Theme.Font.pill).foregroundStyle(Theme.accent)
                        .buttonStyle(.plain)
                        .padding(.top, Theme.Space.xs)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
