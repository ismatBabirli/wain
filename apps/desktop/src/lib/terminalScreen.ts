import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal, type IMarker, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

import { IS_MAC } from "@/lib/platform";
import { hideSecrets } from "@/lib/terminalSecrets";
import {
  attach,
  detach,
  resize,
  sendInput,
  stream,
  subscribeTerminals,
  terminal,
  type Item,
  type MarkItem,
  type OutputItem,
} from "@/lib/terminals";
import type { Mark } from "@/types/events";

/// What Settings → Terminal sets, applied to every screen.
export type ScreenPrefs = {
  fontFamily: string;
  fontSize: number;
  cursorStyle: "block" | "bar" | "underline";
  cursorBlink: boolean;
  scrollback: number;
  copyOnSelect: boolean;
  hideSecrets: boolean;
};

/// How a screen reaches the rest of the app: links, paste, the reader's name.
export type ScreenHost = {
  label: string;
  name?: string;
  openLink(url: string): void;
  /// Asked before a paste of several lines, which run one by one. Resolves to
  /// whether to paste.
  confirmPaste(text: string): Promise<boolean>;
  /// A key the app owns (⌃`, ⌘-shortcuts): kept from the shell.
  ownsKey(e: KeyboardEvent): boolean;
};

type Placed = { marker: IMarker; mark: Mark };

/// Paper's terminal tokens, read off the document so a palette edit is a CSS
/// edit. Background is the terminal's own, solid in both modes.
function theme(): ITheme {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(`--term-${name}`).trim();
  const fg = css.getPropertyValue("--foreground").trim();
  return {
    background: v("bg"),
    foreground: fg,
    cursor: fg,
    cursorAccent: v("bg"),
    selectionBackground: v("selection"),
    black: v("black"),
    red: v("red"),
    green: v("green"),
    yellow: v("yellow"),
    blue: v("blue"),
    magenta: v("magenta"),
    cyan: v("cyan"),
    white: v("white"),
    brightBlack: v("bright-black"),
    brightRed: v("bright-red"),
    brightGreen: v("bright-green"),
    brightYellow: v("bright-yellow"),
    brightBlue: v("bright-blue"),
    brightMagenta: v("bright-magenta"),
    brightCyan: v("bright-cyan"),
    brightWhite: v("bright-white"),
  };
}

/// One terminal's xterm, kept outside React so a tab moving to the drawer, a
/// session switch or a split never replays its output: the component only
/// lends it a parent.
export class Screen {
  readonly el = document.createElement("div");
  readonly term: Terminal;
  private readonly fit = new FitAddon();
  private readonly overlay = document.createElement("div");
  /// Byte offset of the end of what has been written, -1 before any.
  private at = -1;
  private lastMark = 0;
  private placed: Placed[] = [];
  /// Frames heard while an attach is out: the reply and the events travel by
  /// different channels, so either can arrive first.
  private held: Item[] | null = null;
  private shown = false;
  private disposed = false;
  private readonly unstream: () => void;
  private lastSize = { cols: 0, rows: 0 };
  /// Another device drives and the terminal is its size; null while this one may fit.
  private foreign: { cols: number; rows: number } | null = null;
  /// Shown as a background run (#425): attaching hidden (`show: false`), so
  /// looking — and answering its password prompt — never promotes it. Only
  /// Take over does.
  private backgroundView = false;
  /// Keys go nowhere: a background run's output pane, bar a password prompt.
  private readOnly = false;
  live = false;

  constructor(
    readonly id: string,
    private prefs: ScreenPrefs,
    private host: ScreenHost,
  ) {
    this.el.className = "terminal-screen";
    this.overlay.className = "terminal-overlay";
    this.overlay.setAttribute("aria-hidden", "true");
    this.term = new Terminal({
      allowProposedApi: true,
      fontFamily: prefs.fontFamily,
      fontSize: prefs.fontSize,
      lineHeight: 1.25,
      cursorStyle: prefs.cursorStyle,
      cursorBlink: prefs.cursorBlink && !reducedMotion(),
      cursorInactiveStyle: "outline",
      scrollback: prefs.scrollback,
      theme: theme(),
      // WCAG AA for every colour a program picks against our background.
      minimumContrastRatio: 4.5,
      // Rows as text a screen reader walks, and new output read in batches.
      screenReaderMode: true,
      macOptionIsMeta: false,
      rightClickSelectsWord: false,
      drawBoldTextInBrightColors: false,
      // OSC 8 links, as Claude Code prints its sign-in page (#257): opened
      // where every other link here is, never through window.open.
      linkHandler: { activate: (_e, url) => host.openLink(url) },
    });
    this.term.loadAddon(this.fit);
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = "11";
    this.term.loadAddon(new WebLinksAddon((e, url) => {
      e.preventDefault();
      host.openLink(url);
    }));
    // Read-only panes (#425) refuse keys and pastes alike: `term.paste` fires
    // these too, past disableStdin, so the guard lives here as well.
    this.term.onData((data) => !this.readOnly && void sendInput(id, data).catch(() => {}));
    this.term.onBinary((data) => !this.readOnly && void sendInput(id, data).catch(() => {}));
    this.term.onSelectionChange(() => {
      if (this.prefs.copyOnSelect && this.term.hasSelection()) void navigator.clipboard.writeText(this.term.getSelection());
    });
    this.term.attachCustomKeyEventHandler((e) => {
      // Off a Mac, Ctrl+C is the shell's, so copy and paste take Shift; no webview does that itself.
      if (!IS_MAC && e.type === "keydown" && e.ctrlKey && e.shiftKey && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === "c" || key === "v") {
          e.preventDefault();
          const selected = this.term.getSelection();
          if (key === "c" && selected) void navigator.clipboard.writeText(selected);
          if (key === "v") void navigator.clipboard.readText().then((text) => text && this.paste(text));
          return false;
        }
      }
      return !host.ownsKey(e);
    });
    this.term.onRender(() => this.drawOverlay());
    this.term.onScroll(() => this.drawOverlay());
    this.unstream = stream(id, {
      output: (item) => this.take(item),
      mark: (item) => this.take(item),
      reattach: () => void this.attach(),
    });
  }

  /// Puts the screen in `parent`, opening xterm the first time.
  mount(parent: HTMLElement) {
    if (this.el.parentElement !== parent) parent.appendChild(this.el);
    if (!this.term.element) {
      this.term.open(this.el);
      this.el.appendChild(this.overlay);
      // Paste goes through here so several lines can be asked about first.
      this.term.textarea?.addEventListener("paste", (e) => this.onPaste(e), true);
      this.fitNow();
      void this.attach();
      // The code font may land after the first measure, which then sizes
      // every cell wrong; measuring again once it has fixes the grid.
      void document.fonts?.ready.then(() => {
        if (this.disposed) return;
        this.term.options.fontFamily = this.prefs.fontFamily;
        this.fitNow();
      });
    }
  }

  /// On screen or not: a shown screen takes the terminal's size. A
  /// background view (#425) never claims it: looking resizes nothing, and
  /// the xterm fits locally like a foreign driver's screen does.
  show(shown: boolean) {
    const was = this.shown;
    this.shown = shown;
    if (shown && !was) {
      this.fitNow();
      if (!this.backgroundView) void resize(this.id, this.term.cols, this.term.rows, true);
    }
  }

  /// Fits the screen to its parent and tells the server the new size.
  fitNow() {
    if (!this.el.isConnected || this.el.clientWidth === 0) return;
    if (this.foreign) {
      if (this.term.cols !== this.foreign.cols || this.term.rows !== this.foreign.rows) {
        this.term.resize(this.foreign.cols, this.foreign.rows);
      }
      return;
    }
    try {
      this.fit.fit();
    } catch {
      return;
    }
    const { cols, rows } = this.term;
    if (cols !== this.lastSize.cols || rows !== this.lastSize.rows) {
      this.lastSize = { cols, rows };
      if (this.live && !this.backgroundView) void resize(this.id, cols, rows);
    }
  }

  setPrefs(prefs: ScreenPrefs) {
    const o = this.term.options;
    this.prefs = prefs;
    o.fontFamily = prefs.fontFamily;
    o.fontSize = prefs.fontSize;
    o.cursorStyle = prefs.cursorStyle;
    o.cursorBlink = prefs.cursorBlink && !reducedMotion();
    o.scrollback = prefs.scrollback;
    this.fitNow();
    this.drawOverlay();
  }

  /// Another device typing takes the terminal to its own size, so both
  /// screens wrap the same lines; null hands the size back to this pane.
  setForeign(size: { cols: number; rows: number } | null) {
    const same = size && this.foreign && size.cols === this.foreign.cols && size.rows === this.foreign.rows;
    if (same || (!size && !this.foreign)) return;
    this.foreign = size;
    this.lastSize = { cols: 0, rows: 0 };
    this.el.toggleAttribute("data-foreign", !!size);
    this.fitNow();
  }

  setHost(host: ScreenHost) {
    this.host = host;
  }

  retheme() {
    this.term.options.theme = theme();
  }

  setLive(live: boolean) {
    this.live = live;
    this.el.toggleAttribute("data-lost", !live);
    this.applyStdin();
  }

  /// A background run's pane (#425): hidden attach, and no keys but a
  /// password prompt's. Set by the pane showing the terminal, cleared when
  /// the same screen is next shown as the reader's own.
  setBackgroundView(on: boolean) {
    this.backgroundView = on;
    this.applyStdin();
  }

  setReadOnly(on: boolean) {
    this.readOnly = on;
    this.applyStdin();
  }

  private applyStdin() {
    this.term.options.disableStdin = !this.live || this.readOnly;
  }

  /// Turns xterm's screen reader support on: rows become a live DOM the
  /// reader can walk, and new output is announced.
  setScreenReader(on: boolean) {
    this.term.options.screenReaderMode = on;
  }

  focus() {
    this.term.focus();
  }

  async attach() {
    if (this.disposed) return;
    this.held ??= [];
    try {
      const reply = await attach(
        this.id,
        { cols: this.term.cols, rows: this.term.rows },
        this.shown && this.el.isConnected && !this.backgroundView,
        this.host.label,
        this.host.name,
      );
      if (this.disposed) return;
      const held = this.held ?? [];
      this.held = null;
      if (this.at >= 0 && reply.start > this.at) this.clear();
      for (const item of [...reply.items, ...held]) if (!this.take(item)) return;
      this.setLive(!reply.info.ended);
    } catch {
      this.held = null;
      this.setLive(false);
    }
  }

  /// Writes one frame in order. Answers false where it found a gap and
  /// started a fresh attach instead.
  private take(item: Item): boolean {
    if (this.held) {
      this.held.push(item);
      return true;
    }
    if ("mark" in item) return this.placeMark(item);
    const out = item as OutputItem;
    if (this.at >= 0 && out.end <= this.at) return true;
    if (this.at >= 0 && out.at !== this.at) {
      // A gap, or a frame overlapping what is here: only a fresh replay
      // lines the bytes up again.
      this.clear();
      void this.attach();
      return false;
    }
    this.term.write(out.data);
    this.at = out.end;
    return true;
  }

  private placeMark({ mark }: MarkItem): boolean {
    if (mark.seq <= this.lastMark) return true;
    this.lastMark = mark.seq;
    // Queued behind the output before it, so the marker lands on the line
    // the mark names.
    this.term.write("", () => {
      const marker = this.term.registerMarker(0);
      if (!marker) return;
      const entry = { marker, mark };
      this.placed.push(entry);
      marker.onDispose(() => (this.placed = this.placed.filter((p) => p !== entry)));
      this.drawOverlay();
    });
    return true;
  }

  private clear() {
    this.term.reset();
    for (const p of this.placed) p.marker.dispose();
    this.placed = [];
    this.at = -1;
    this.lastMark = 0;
  }

  /// The agent's gutter marks, the Stop and exit notes, and any secret
  /// covers, drawn over xterm at their rows. xterm's decorations cannot reach
  /// the gutter, which sits in the padding outside its canvas.
  private drawOverlay() {
    const screen = this.term.element?.querySelector<HTMLElement>(".xterm-screen");
    if (!screen) return;
    const cellH = screen.clientHeight / this.term.rows;
    const cellW = screen.clientWidth / this.term.cols;
    const buf = this.term.buffer.active;
    const top = buf.viewportY;
    const left = screen.offsetLeft;
    const parts: string[] = [];
    for (const { marker, mark } of this.placed) {
      const row = marker.line - top;
      if (marker.line < 0 || row < 0 || row >= this.term.rows) continue;
      const y = screen.offsetTop + row * cellH;
      if (mark.kind === "agent") {
        parts.push(`<span class="terminal-gutter" style="top:${y}px;height:${cellH}px">✳</span>`);
        continue;
      }
      const text = buf.getLine(marker.line)?.translateToString(true) ?? "";
      const note = noteText(mark);
      if (!note) continue;
      const cls = mark.kind === "exited" && mark.code ? "terminal-note terminal-note-failed" : "terminal-note";
      if (mark.kind === "stopped") {
        // Beside the ^C the shell echoes on that line.
        const col = Math.max(text.length, 2) + 1;
        parts.push(`<span class="${cls}" style="top:${y}px;height:${cellH}px;left:${left + col * cellW}px">${escape(note)}</span>`);
      } else {
        parts.push(`<span class="${cls} terminal-note-end" style="top:${y}px;height:${cellH}px;left:${left}px;width:${screen.clientWidth}px">${escape(note)}</span>`);
      }
    }
    if (this.prefs.hideSecrets) {
      for (let row = 0; row < this.term.rows; row++) {
        const text = buf.getLine(top + row)?.translateToString(false) ?? "";
        for (const [from, to] of hideSecrets(text)) {
          parts.push(
            `<span class="terminal-secret" style="top:${screen.offsetTop + row * cellH}px;height:${cellH}px;left:${left + from * cellW}px;width:${(to - from) * cellW}px"></span>`,
          );
        }
      }
    }
    const html = parts.join("");
    if (this.overlay.innerHTML !== html) this.overlay.innerHTML = html;
  }

  /// The whole scrollback as text, for Read as text.
  text(): string {
    const buf = this.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (!line) continue;
      if (line.isWrapped && lines.length) lines[lines.length - 1] += line.translateToString(true);
      else lines.push(line.translateToString(true));
    }
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    return lines.join("\n");
  }

  selection(): string {
    return this.term.getSelection();
  }

  /// Pastes `text`, asking first where it holds several lines.
  paste(text: string) {
    if (this.readOnly) return;
    if (!text.trimEnd().includes("\n")) return this.term.paste(text);
    void this.host.confirmPaste(text).then((ok) => ok && this.term.paste(text));
  }

  private onPaste(e: ClipboardEvent) {
    const text = e.clipboardData?.getData("text/plain") ?? "";
    if (!text.trimEnd().includes("\n")) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.paste(text);
  }

  dispose() {
    this.disposed = true;
    this.unstream();
    void detach(this.id);
    this.term.dispose();
    this.el.remove();
  }
}

/// What a Stop or exit mark says beside its line.
export function noteText(mark: Mark): string | null {
  if (mark.kind === "stopped") {
    if (mark.who === "agent") return "Stopped by the agent";
    return mark.by ? `Stopped by ${mark.by}` : "Stopped by you";
  }
  if (mark.kind === "exited") {
    const what = mark.command ? `${mark.command} exited` : "Exited";
    return mark.code == null ? what : `${what} · code ${mark.code}`;
  }
  return null;
}

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

const screens = new Map<string, Screen>();

// One watcher for every screen: the palette follows `data-mode`/`data-theme`.
let watching = false;
function watchTheme() {
  if (watching || typeof MutationObserver === "undefined") return;
  watching = true;
  new MutationObserver(() => screens.forEach((s) => s.retheme())).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-mode", "data-theme"],
  });
}

/// A terminal kept behind + or gone for good takes its screen with it. One a
/// pane still holds is left to that pane's unmount, or the pane's next render
/// would make it again and nothing would drop that one.
let reaping = false;
function reapClosed() {
  if (reaping) return;
  reaping = true;
  subscribeTerminals(() => {
    for (const [id, s] of screens) if (!s.el.isConnected && closed(id)) disposeScreen(id);
  });
}

/// Kept behind + or gone: nothing draws the terminal until it comes back.
export function closed(id: string): boolean {
  const t = terminal(id);
  return !t || t.kept;
}

/// The one screen for terminal `id`, made on first ask.
export function screenFor(id: string, prefs: ScreenPrefs, host: ScreenHost): Screen {
  watchTheme();
  reapClosed();
  let s = screens.get(id);
  if (!s) {
    s = new Screen(id, prefs, host);
    screens.set(id, s);
  } else {
    s.setHost(host);
  }
  return s;
}

export const existingScreen = (id: string): Screen | undefined => screens.get(id);

/// Drops a terminal's screen: its tab closed, or the terminal ended for good.
export function disposeScreen(id: string) {
  screens.get(id)?.dispose();
  screens.delete(id);
}

export function eachScreen(f: (s: Screen) => void) {
  screens.forEach(f);
}
