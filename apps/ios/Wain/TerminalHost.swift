import SwiftTerm
import SwiftUI
import UIKit

/// What a terminal screen counts for `terminal_used`: never what is typed or shown.
struct TerminalUsage {
    var typed = false
    var keys: [String: Int] = [:]
    var stops = 0
    var reconnects = 0
}

/// The terminal's text metrics, as SwiftTerm measures a cell.
enum TerminalGrid {
    /// 13 pt at the phone's default text size, grown with Dynamic Type.
    static var systemSize: Double { UIFontMetrics(forTextStyle: .body).scaledValue(for: TerminalPrefs.base).rounded() }

    /// The reader's pick, or the phone's text size where they made none.
    static var preferred: CGFloat {
        let saved = UserDefaults.standard.double(forKey: TerminalPrefs.fontKey)
        return CGFloat(saved == 0 ? systemSize : saved)
    }

    static func font(_ size: CGFloat) -> UIFont { .monospacedSystemFont(ofSize: size, weight: .regular) }

    static func cell(_ size: CGFloat) -> CGSize {
        let f = font(size)
        return CGSize(width: "W".size(withAttributes: [.font: f]).width, height: ceil(f.ascender - f.descender + f.leading))
    }

    static func fit(_ area: CGSize, size: CGFloat) -> (cols: Int, rows: Int) {
        let c = cell(size)
        return (max(10, Int(area.width / c.width)), max(2, Int(area.height / c.height)))
    }

    /// The size a new terminal opens at, before its screen is measured: the screen less the bars.
    @MainActor static func estimate() -> (cols: Int, rows: Int) {
        let s = (UIApplication.shared.connectedScenes.first as? UIWindowScene)?.screen.bounds.size ?? CGSize(width: 390, height: 844)
        return fit(CGSize(width: s.width - Inset.left - Inset.right, height: s.height - 300), size: preferred)
    }

    /// The largest text at which `cols` columns fit `width`, for a terminal another device sizes.
    static func size(fitting cols: Int, width: CGFloat) -> CGFloat {
        let perPoint = cell(100).width / 100
        return max(4, floor(width / CGFloat(max(cols, 1)) / perPoint * 10) / 10)
    }

    /// Board 17's padding: a mark slot left of the text, the rest around it.
    enum Inset {
        static let left: CGFloat = 22
        static let right: CGFloat = 14
        static let vertical: CGFloat = 12
    }
}

/// What the screen's SwiftUI and the terminal view share: the keyboard, the held
/// modifiers, and the reader's keys on their way out.
@MainActor @Observable
final class TerminalHostModel {
    /// The terminal holds the keyboard.
    var focused = false
    /// The on-screen keyboard is up, as against a hardware one: the key row shows.
    var softKeyboard = false
    var ctrl = false
    var alt = false
    /// Scrolled back from the bottom: draws Jump to bottom.
    var behind = false
    @ObservationIgnored var usage = TerminalUsage()
    @ObservationIgnored weak var view: WainTerminalView?
    @ObservationIgnored var write: (([UInt8]) -> Void)?

    var keyRow: Bool { focused && softKeyboard }

    func toggleKeyboard() {
        guard let view else { return }
        if view.isFirstResponder { _ = view.resignFirstResponder() } else { _ = view.becomeFirstResponder() }
    }

    func press(_ k: ExtraKey) {
        count(k)
        Haptic.tap()
        switch k {
        case .ctrl: ctrl.toggle()
        case .alt: alt.toggle()
        case .paste: break
        default: type(k.bytes(applicationCursor: view?.getTerminal().applicationCursor ?? false))
        }
    }

    func count(_ k: ExtraKey) { usage.keys[k.rawValue, default: 0] += 1 }

    /// The keyboard's or the key row's bytes, Ctrl and Alt applied once and let go.
    func type(_ bytes: [UInt8]) {
        var out = bytes
        if ctrl { out = controlled(out); ctrl = false }
        if alt { out = [0x1b] + out; alt = false }
        usage.typed = true
        write?(out)
    }

    /// Text as a paste: bracketed where the program asked, so a shell doesn't run each line as it lands.
    func paste(_ text: String) {
        guard let t = view?.getTerminal() else { return }
        let bracketed = t.bracketedPasteMode
        usage.typed = true
        write?((bracketed ? Array("\u{1b}[200~".utf8) : []) + Array(text.utf8) + (bracketed ? Array("\u{1b}[201~".utf8) : []))
    }

    /// The scrollback as plain lines, for Read as text.
    func text() -> String {
        guard let t = view?.getTerminal() else { return "" }
        return String(decoding: t.getBufferAsData(kind: .active), as: UTF8.self)
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.replacing(/\s+$/, with: "") }
            .joined(separator: "\n")
            .trimmingCharacters(in: .newlines)
    }

    func jumpToBottom() {
        view?.scroll(toPosition: 1)
        behind = false
    }
}

/// SwiftTerm's view with the phone's rules: no accessory of its own, paste through the screen's ask,
/// and Add to chat on a selection's menu (board 20).
final class WainTerminalView: TerminalView {
    var onFocus: ((Bool) -> Void)?
    var onPaste: ((String) -> Void)?
    var onAddToChat: ((String) -> Void)?

    override init(frame: CGRect, font: UIFont?) {
        super.init(frame: frame, font: font)
        // The screen draws its own key row (board 18), so SwiftTerm's goes.
        inputAccessoryView = nil
        keyboardDismissMode = .interactive
        optionAsMetaKey = true
        linkHighlightMode = .always
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func becomeFirstResponder() -> Bool {
        let took = super.becomeFirstResponder()
        if took { onFocus?(true) }
        return took
    }

    override func resignFirstResponder() -> Bool {
        let gave = super.resignFirstResponder()
        if gave { onFocus?(false) }
        return gave
    }

    override func paste(_ sender: Any?) {
        onPaste?(UIPasteboard.general.string ?? "")
    }

    /// SwiftTerm's own menu offers only the standard actions; iOS asks the responder for the rest here.
    /// Over a selection it is board 20's: Copy, Add to chat and Select All, no Paste.
    override func buildMenu(with builder: UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard builder.system == .context, selection?.active == true, onAddToChat != nil else { return }
        let add = UIAction(title: "Add to chat") { [weak self] _ in self?.addToChat() }
        builder.replaceChildren(ofMenu: .standardEdit) { children in
            let items = children.flatMap { child -> [UIMenuElement] in
                switch (child as? UICommand)?.action {
                case #selector(UIResponderStandardEditActions.paste(_:)): []
                case #selector(UIResponderStandardEditActions.copy(_:)): [child, add]
                default: [child]
                }
            }
            return items.contains { $0 === add } ? items : items + [add]
        }
    }

    private func addToChat() {
        guard let text = selection?.getSelectedText(), !text.isEmpty else { return }
        clearSelection()
        onAddToChat?(text)
    }
}

/// The marks left of the text (board 17): the agent's star on each line it typed,
/// a red bang on a command that failed, a square where one was stopped.
final class MarkGutter: UIView {
    struct Mark { let row: Int; let kind: String }
    var marks: [Mark] = []
    weak var terminal: WainTerminalView?
    var tint: UIColor = .secondaryLabel
    var failure: UIColor = .systemRed

    override init(frame: CGRect) {
        super.init(frame: frame)
        isOpaque = false
        isUserInteractionEnabled = false
        contentMode = .redraw
        isAccessibilityElement = false
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func draw(_ rect: CGRect) {
        guard let view = terminal, !marks.isEmpty else { return }
        let t = view.getTerminal()
        guard !t.isCurrentBufferAlternate, t.rows > 0 else { return }
        let cellHeight = view.getOptimalFrameSize().height / CGFloat(t.rows)
        let top = t.buffer.totalLinesTrimmed + t.getTopVisibleRow()
        let size: CGFloat = min(12, cellHeight - 4)
        for m in marks {
            let r = m.row - top
            guard r >= 0, r < t.rows else { continue }
            let y = view.frame.minY - bounds.minY + CGFloat(r) * cellHeight + (cellHeight - size) / 2
            let box = CGRect(x: 6, y: y, width: size, height: size)
            switch m.kind {
            case "agent":
                let p = UIBezierPath()
                let s = size / 24
                for (a, b) in [((12.0, 3.0), (12.0, 21.0)), ((3, 12), (21, 12)), ((5.6, 5.6), (18.4, 18.4)), ((18.4, 5.6), (5.6, 18.4))] {
                    p.move(to: CGPoint(x: box.minX + a.0 * s, y: box.minY + a.1 * s))
                    p.addLine(to: CGPoint(x: box.minX + b.0 * s, y: box.minY + b.1 * s))
                }
                p.lineWidth = 1.6
                p.lineCapStyle = .round
                tint.setStroke()
                p.stroke()
            case "stopped":
                tint.setFill()
                UIBezierPath(roundedRect: box.insetBy(dx: size * 0.2, dy: size * 0.2), cornerRadius: 1.5).fill()
            default:
                failure.setFill()
                UIBezierPath(ovalIn: box).fill()
                let bang = NSAttributedString(string: "!", attributes: [.font: UIFont.systemFont(ofSize: size * 0.8, weight: .bold), .foregroundColor: UIColor.white])
                let b = bang.size()
                bang.draw(at: CGPoint(x: box.midX - b.width / 2, y: box.midY - b.height / 2))
            }
        }
    }
}

/// The terminal view, fed by the hub: attaches on screen, detaches off it, and
/// sends the reader's keys and this phone's size.
struct TerminalHost: UIViewRepresentable {
    @Environment(Store.self) private var store
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var still
    @AppStorage(TerminalPrefs.fontKey) private var fontPref: Double = 0
    @AppStorage(TerminalPrefs.cursorKey) private var cursor = "block"
    @AppStorage(TerminalPrefs.blinkKey) private var blink = false
    let model: TerminalHostModel
    let key: SessionKey
    let id: String
    /// Connected and not ended: keys go out.
    let live: Bool
    /// Attaching hidden (`show: false`) for a background run (#425): looking
    /// and answering its password prompt never promotes it; Take over does.
    var show = true
    /// This phone sets the size; else it fits the size the other device set.
    let driving: Bool
    let size: (cols: Int, rows: Int)?
    let openLink: (String) -> Void
    let paste: (String) -> Void
    /// Nil on a Cloud agent's sign-in, whose screen holds nothing for the chat.
    let addToChat: ((String) -> Void)?

    func makeCoordinator() -> Coordinator { Coordinator(hub: store.terminals, server: key.server, id: id, model: model, show: show) }

    func makeUIView(context: Context) -> UIView {
        let c = context.coordinator
        let box = UIView()
        let view = WainTerminalView(frame: .zero, font: TerminalGrid.font(TerminalGrid.preferred))
        view.terminalDelegate = c
        view.translatesAutoresizingMaskIntoConstraints = false
        view.onFocus = { [weak model] on in model?.focused = on }
        view.onPaste = { text in paste(text) }
        view.onAddToChat = addToChat
        view.accessibilityLabel = "Terminal"
        let gutter = MarkGutter()
        gutter.terminal = view
        gutter.translatesAutoresizingMaskIntoConstraints = false
        box.addSubview(view)
        box.addSubview(gutter)
        NSLayoutConstraint.activate([
            view.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: TerminalGrid.Inset.left),
            view.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -TerminalGrid.Inset.right),
            view.topAnchor.constraint(equalTo: box.topAnchor, constant: TerminalGrid.Inset.vertical),
            view.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -TerminalGrid.Inset.vertical),
            gutter.leadingAnchor.constraint(equalTo: box.leadingAnchor),
            gutter.widthAnchor.constraint(equalToConstant: TerminalGrid.Inset.left),
            gutter.topAnchor.constraint(equalTo: box.topAnchor),
            gutter.bottomAnchor.constraint(equalTo: box.bottomAnchor),
        ])
        let pinch = UIPinchGestureRecognizer(target: c, action: #selector(Coordinator.pinched(_:)))
        view.addGestureRecognizer(pinch)
        let link = UITapGestureRecognizer(target: c, action: #selector(Coordinator.tappedLink(_:)))
        link.delegate = c
        view.addGestureRecognizer(link)
        // SwiftTerm's own single tap raises the keyboard; a tap on a link opens it instead.
        for g in view.gestureRecognizers ?? [] where g !== link {
            if let tap = g as? UITapGestureRecognizer, tap.numberOfTapsRequired == 1 { tap.require(toFail: link) }
        }
        c.view = view
        c.gutter = gutter
        model.view = view
        model.write = { [weak c] bytes in c?.write(bytes) }
        NotificationCenter.default.addObserver(c, selector: #selector(Coordinator.keyboard(_:)),
                                               name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
        NotificationCenter.default.addObserver(c, selector: #selector(Coordinator.keyboard(_:)),
                                               name: UIResponder.keyboardWillHideNotification, object: nil)
        return box
    }

    func updateUIView(_ box: UIView, context: Context) {
        let c = context.coordinator
        guard let view = c.view else { return }
        c.live = live
        c.show = show
        c.openLink = openLink
        view.onPaste = { text in paste(text) }
        view.onAddToChat = addToChat
        if c.styled != scheme {
            style(view, c.gutter)
            c.styled = scheme
        }
        applyCursor(view)
        // Another device set the size: its columns fit this width, never wider than the reader's own text.
        let own = CGFloat(fontPref == 0 ? TerminalGrid.systemSize : fontPref)
        let width = box.bounds.width - TerminalGrid.Inset.left - TerminalGrid.Inset.right
        let fontSize = !driving && width > 0 && size != nil ? min(own, TerminalGrid.size(fitting: size!.cols, width: width)) : own
        if abs(view.font.pointSize - fontSize) > 0.05 { view.font = TerminalGrid.font(fontSize) }
        c.ownFont = own
        c.driving = driving
        if box.bounds.width > 0 { c.start() }
        c.sendSize()
    }

    static func dismantleUIView(_ box: UIView, coordinator: Coordinator) {
        NotificationCenter.default.removeObserver(coordinator)
        coordinator.stop()
    }

    private func style(_ view: WainTerminalView, _ gutter: MarkGutter?) {
        let dark = scheme == .dark
        let palette = (dark ? TerminalTheme.dark : TerminalTheme.light).map { v in
            SwiftTerm.Color(red8: UInt16(v >> 16 & 0xFF), green8: UInt16(v >> 8 & 0xFF), blue8: UInt16(v & 0xFF))
        }
        view.installColors(palette)
        let page = UIColor(Theme.page).resolvedColor(with: UITraitCollection(userInterfaceStyle: dark ? .dark : .light))
        let ink = UIColor(Theme.text).resolvedColor(with: UITraitCollection(userInterfaceStyle: dark ? .dark : .light))
        view.nativeBackgroundColor = page
        view.layer.backgroundColor = page.cgColor
        view.nativeForegroundColor = ink
        view.caretColor = ink
        view.caretTextColor = page
        view.selectedTextBackgroundColor = dark ? TerminalTheme.selectionDark : TerminalTheme.selectionLight
        view.selectionHandleColor = dark ? UIColor(red: 0x67 / 255, green: 0xB0 / 255, blue: 0xF9 / 255, alpha: 1) : UIColor(red: 0, green: 0x62 / 255, blue: 0xBF / 255, alpha: 1)
        view.keyboardAppearance = dark ? .dark : .light
        view.superview?.backgroundColor = page
        gutter?.tint = UIColor(Theme.secondary).resolvedColor(with: UITraitCollection(userInterfaceStyle: dark ? .dark : .light))
        gutter?.failure = UIColor(Theme.destructive).resolvedColor(with: UITraitCollection(userInterfaceStyle: dark ? .dark : .light))
        gutter?.setNeedsDisplay()
    }

    private func applyCursor(_ view: WainTerminalView) {
        let blinks = blink && !still
        let style: CursorStyle = switch cursor {
        case "bar": blinks ? .blinkBar : .steadyBar
        case "underline": blinks ? .blinkUnderline : .steadyUnderline
        default: blinks ? .blinkBlock : .steadyBlock
        }
        if view.getTerminal().options.cursorStyle != style { view.getTerminal().setCursorStyle(style) }
    }

    @MainActor
    final class Coordinator: NSObject, TerminalViewDelegate, TerminalFeed, UIGestureRecognizerDelegate {
        let hub: TerminalHub
        let server: UUID
        let id: String
        let model: TerminalHostModel
        /// Starts as the view's `show`; follows it, so Take over on screen
        /// hands this phone the size again.
        var show: Bool
        weak var view: WainTerminalView?
        weak var gutter: MarkGutter?
        var live = true
        var driving = true
        var ownFont: CGFloat = 13
        var styled: ColorScheme?
        var openLink: ((String) -> Void)?
        private var started = false
        /// Inside `feed`: SwiftTerm answers a program's questions (cursor place, device kind) while it parses.
        private var feeding = false
        /// From an attach's reset until its scrollback is fed: questions asked long ago, answered by nobody.
        private var replaying = false
        private var sent: (Int, Int)?
        private var pinchStart: CGFloat = 13

        init(hub: TerminalHub, server: UUID, id: String, model: TerminalHostModel, show: Bool) {
            self.hub = hub
            self.server = server
            self.id = id
            self.model = model
            self.show = show
        }

        /// This phone's size at the reader's own text, whatever the view draws at.
        private var natural: (cols: Int, rows: Int)? {
            guard let view, view.bounds.width > 0, view.bounds.height > 0 else { return nil }
            return TerminalGrid.fit(view.bounds.size, size: ownFont)
        }

        func start() {
            guard !started, let size = natural ?? Optional(TerminalGrid.estimate()) else { return }
            started = true
            Task { try? await hub.attach(server, id, feed: self, cols: size.cols, rows: size.rows, show: show) }
        }

        func stop() { hub.detach(server, id, feed: self) }

        /// The server keeps it for when this phone drives; it applies it only while it does.
        func sendSize() {
            // A background view's size is its own fit only (#425): looking
            // resizes nothing on the server.
            guard show, started, let size = natural, sent.map({ $0 != (size.cols, size.rows) }) ?? true else { return }
            sent = (size.cols, size.rows)
            hub.resize(server, id, cols: size.cols, rows: size.rows)
        }

        func write(_ bytes: [UInt8]) {
            guard live, !bytes.isEmpty else { return }
            hub.input(server, id, bytes)
            view?.scroll(toPosition: 1)
        }

        // MARK: TerminalFeed

        func reset() {
            guard let view else { return }
            // The hub feeds the whole replay before it next yields the main actor.
            replaying = true
            DispatchQueue.main.async { [weak self] in self?.replaying = false }
            view.getTerminal().resetToInitialState()
            gutter?.marks = []
            gutter?.setNeedsDisplay()
        }

        func feed(_ bytes: [UInt8]) {
            feeding = true
            view?.feed(byteArray: bytes[...])
            feeding = false
            gutter?.setNeedsDisplay()
        }

        func mark(_ mark: TerminalMark) {
            guard let view, let gutter else { return }
            let t = view.getTerminal()
            guard !t.isCurrentBufferAlternate else { return }
            // The line the cursor is on, counted from the scrollback's start so it survives scrolling.
            var lo = t.buffer.totalLinesTrimmed, hi = lo + 200_000
            while lo < hi {
                let mid = (lo + hi + 1) / 2
                if t.getScrollInvariantLine(row: mid) != nil { lo = mid } else { hi = mid - 1 }
            }
            if mark.kind == "exited" && (mark.code ?? 0) == 0 { return }
            let cursor = t.getCursorLocation()
            var row = lo - (t.rows - 1) + cursor.y
            // An exit or a Stop lands after the command's output: on a fresh line, mark the last line of it.
            if mark.kind != "agent" && cursor.x == 0 { row -= 1 }
            gutter.marks.append(.init(row: row, kind: mark.kind))
            gutter.setNeedsDisplay()
        }

        func removed() {
            model.focused = false
            _ = view?.resignFirstResponder()
        }

        // MARK: TerminalViewDelegate

        nonisolated func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
            MainActor.assumeIsolated {
                sendSize()
                gutter?.setNeedsDisplay()
            }
        }

        nonisolated func setTerminalTitle(source: TerminalView, title: String) {}
        nonisolated func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}

        nonisolated func send(source: TerminalView, data: ArraySlice<UInt8>) {
            let bytes = Array(data)
            MainActor.assumeIsolated {
                // An answer to the program, not a key: only the driver's goes, and never one to a replayed question.
                if feeding {
                    if driving && !replaying { write(bytes) }
                } else {
                    model.type(bytes)
                }
            }
        }

        nonisolated func scrolled(source: TerminalView, position: Double) {
            MainActor.assumeIsolated {
                let behind = source.canScroll && position < 0.999
                if model.behind != behind { model.behind = behind }
                gutter?.setNeedsDisplay()
            }
        }

        nonisolated func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
            MainActor.assumeIsolated { openLink?(link) }
        }

        nonisolated func bell(source: TerminalView) {}
        nonisolated func clipboardCopy(source: TerminalView, content: Data) {
            MainActor.assumeIsolated { UIPasteboard.general.string = String(decoding: content, as: UTF8.self) }
        }
        nonisolated func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
        nonisolated func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}

        // MARK: Gestures and the keyboard

        /// Pinch sets this phone's text size, kept for every terminal on it.
        @objc func pinched(_ g: UIPinchGestureRecognizer) {
            switch g.state {
            case .began: pinchStart = ownFont
            case .changed, .ended:
                let size = min(max((pinchStart * g.scale).rounded(), TerminalPrefs.range.lowerBound), TerminalPrefs.range.upperBound)
                if size != ownFont {
                    UserDefaults.standard.set(Double(size), forKey: TerminalPrefs.fontKey)
                    ownFont = size
                    if driving { view?.font = TerminalGrid.font(size) }
                }
            default: break
            }
        }

        @objc func tappedLink(_ g: UITapGestureRecognizer) {
            guard let link = link(at: g.location(in: g.view)) else { return }
            openLink?(link)
        }

        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
            link(at: g.location(in: g.view)) != nil
        }

        /// The URL under a point of the visible screen, read off the line's text.
        private func link(at point: CGPoint) -> String? {
            guard let view else { return nil }
            let t = view.getTerminal()
            guard t.rows > 0, t.cols > 0 else { return nil }
            let frame = view.getOptimalFrameSize()
            let row = Int((point.y - view.contentOffset.y) / (frame.height / CGFloat(t.rows)))
            let col = Int(point.x / (frame.width / CGFloat(t.cols)))
            guard let line = t.getLine(row: row)?.translateToString() else { return nil }
            return terminalLink(in: line, at: col)
        }

        @objc func keyboard(_ n: Notification) {
            let end = (n.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect) ?? .zero
            let screen = view?.window?.screen.bounds ?? .zero
            // A hardware keyboard leaves at most the shortcuts bar on screen.
            let soft = n.name != UIResponder.keyboardWillHideNotification && end.intersection(screen).height > 120
            if model.softKeyboard != soft { model.softKeyboard = soft }
        }
    }
}
