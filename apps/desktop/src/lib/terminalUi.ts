import { useSyncExternalStore } from "react";

import { readLocalStorage, writeLocalStorage } from "@/hooks/useLocalStorage";
import { trackTerminal } from "@/lib/analytics";
import { channel } from "@/lib/channel";
import type { ScreenPrefs } from "@/lib/terminalScreen";
import { keepTerminal, openTerminal, terminal } from "@/lib/terminals";
import { LOCAL } from "@/lib/transport";

/// Settings → Terminal. `fontStep` moves the size away from Wain's zoom,
/// which already scales the 13px it starts from.
export type TerminalSettings = {
  place: "tab" | "drawer";
  font: "wain" | "system";
  fontStep: number;
  cursor: "block" | "bar" | "underline";
  blink: boolean;
  scrollback: number;
  copyOnSelect: boolean;
  askOnClose: boolean;
  warnPaste: boolean;
  hideSecrets: boolean;
};

export const SCROLLBACK_OPTIONS = [1_000, 5_000, 10_000, 50_000] as const;
export const FONT_STEPS = { min: -4, max: 8 } as const;
const BASE_SIZE = 13;

const KEY = "ade.terminal";
const DEFAULTS: TerminalSettings = {
  place: "tab",
  font: "wain",
  fontStep: 0,
  cursor: "block",
  blink: false,
  scrollback: 10_000,
  copyOnSelect: false,
  askOnClose: true,
  warnPaste: true,
  hideSecrets: false,
};

export function coerceTerminalSettings(raw: unknown): TerminalSettings {
  const v = (raw ?? {}) as Partial<TerminalSettings>;
  const bool = (k: keyof TerminalSettings) => (typeof v[k] === "boolean" ? (v[k] as boolean) : (DEFAULTS[k] as boolean));
  return {
    place: v.place === "drawer" ? "drawer" : "tab",
    font: v.font === "system" ? "system" : "wain",
    fontStep:
      typeof v.fontStep === "number" && Number.isInteger(v.fontStep)
        ? Math.min(FONT_STEPS.max, Math.max(FONT_STEPS.min, v.fontStep))
        : 0,
    cursor: v.cursor === "bar" || v.cursor === "underline" ? v.cursor : "block",
    blink: bool("blink"),
    scrollback: SCROLLBACK_OPTIONS.includes(v.scrollback as never) ? (v.scrollback as number) : DEFAULTS.scrollback,
    copyOnSelect: bool("copyOnSelect"),
    askOnClose: bool("askOnClose"),
    warnPaste: bool("warnPaste"),
    hideSecrets: bool("hideSecrets"),
  };
}

// A module store: Settings writes while every open screen reads.
let settings = coerceTerminalSettings(readLocalStorage<unknown>(KEY, DEFAULTS));
const settingsChanged = channel<void>();

export function setTerminalSettings(next: TerminalSettings) {
  settings = next;
  writeLocalStorage(KEY, next);
  settingsChanged.emit();
}

export const terminalSettings = () => settings;
export const useTerminalSettings = () => useSyncExternalStore(settingsChanged.subscribe, () => settings);

export function screenPrefs(s: TerminalSettings): ScreenPrefs {
  return {
    fontFamily:
      s.font === "system"
        ? "ui-monospace, 'SF Mono', Menlo, Consolas, 'DejaVu Sans Mono', monospace"
        : "'Geist Mono Variable', ui-monospace, monospace",
    fontSize: BASE_SIZE + s.fontStep,
    cursorStyle: s.cursor,
    cursorBlink: s.blink,
    scrollback: s.scrollback,
    copyOnSelect: s.copyOnSelect,
    hideSecrets: s.hideSecrets,
  };
}

// ── where each terminal is drawn ──────────────────────────────────────────────

/// Tab or drawer, per terminal, as this window last put it. A terminal first
/// seen here takes the setting's answer and keeps it; Move to a tab and Move
/// to the drawer change it. In memory, like the row's order.
const places = new Map<string, "tab" | "drawer">();
const placesChanged = channel<void>();

/// Where `id` is drawn: a tab wherever its session draws no drawer, so
/// a drawer terminal there is never left with nowhere to show.
export function placeOf(id: string): "tab" | "drawer" {
  let p = places.get(id);
  if (!p) {
    p = settings.place;
    places.set(id, p);
  }
  const sessionId = terminal(id)?.sessionId;
  return p === "drawer" && sessionId && drawerless(sessionId) ? "tab" : p;
}

let drawerless: (sessionId: string) => boolean = () => false;

/// A bot chat and a split draw no drawer; App answers which sessions those are.
export function setDrawerless(answer: (sessionId: string) => boolean) {
  drawerless = answer;
  placeVersion++;
  placesChanged.emit();
}

export function setPlace(id: string, place: "tab" | "drawer") {
  if (places.get(id) === place) return;
  places.set(id, place);
  placeVersion++;
  placesChanged.emit();
}
let placeVersion = 0;

/// Re-renders on any move; read `placeOf` inside.
export const usePlaces = () => useSyncExternalStore(placesChanged.subscribe, () => placeVersion);

// ── the drawer ────────────────────────────────────────────────────────────────

/// Open or collapsed per session, and the terminal it shows; one height for
/// the whole app, since it is the reader's screen that sets it.
type DrawerState = { open: boolean; lit: string | null };
const drawers = new Map<string, DrawerState>();
const drawerChanged = channel<void>();
const HEIGHT_KEY = "ade.terminalDrawerHeight";
let drawerHeight = readLocalStorage<number>(HEIGHT_KEY, 280);

export function drawerOf(sessionId: string): DrawerState {
  return drawers.get(sessionId) ?? CLOSED;
}
const CLOSED: DrawerState = { open: false, lit: null };

export function setDrawer(sessionId: string, next: Partial<DrawerState>) {
  drawers.set(sessionId, { ...drawerOf(sessionId), ...next });
  drawerChanged.emit();
}

export const useDrawer = (sessionId: string) => useSyncExternalStore(drawerChanged.subscribe, () => drawerOf(sessionId));

export function setDrawerHeight(px: number) {
  drawerHeight = Math.round(Math.min(Math.max(px, 120), 900));
  writeLocalStorage(HEIGHT_KEY, drawerHeight);
  drawerChanged.emit();
}

export const useDrawerHeight = () => useSyncExternalStore(drawerChanged.subscribe, () => drawerHeight);

// ── background terminals (#425) ───────────────────────────────────────────────

/// The right panel's Background terminals section, per session: collapsed
/// until opened, and the run it shows. In memory like the drawer, since it
/// is this window's looking, not a standing preference.
type BackgroundSection = { open: boolean; lit: string | null };
const backgroundSections = new Map<string, BackgroundSection>();
const backgroundChanged = channel<void>();
const BG_CLOSED: BackgroundSection = { open: false, lit: null };

export function backgroundSectionOf(sessionId: string): BackgroundSection {
  return backgroundSections.get(sessionId) ?? BG_CLOSED;
}

export function setBackgroundSection(sessionId: string, next: Partial<BackgroundSection>) {
  backgroundSections.set(sessionId, { ...backgroundSectionOf(sessionId), ...next });
  backgroundChanged.emit();
}

export const useBackgroundSection = (sessionId: string) =>
  useSyncExternalStore(backgroundChanged.subscribe, () => backgroundSectionOf(sessionId));

// ── what has not been seen ────────────────────────────────────────────────────

/// Output past what was on screen last: a terminal's unread dot. By byte
/// offset, so the server's `end` is enough to tell.
const seen = new Map<string, number>();
const seenChanged = channel<void>();
let seenVersion = 0;

export function markSeen(id: string, end: number) {
  if ((seen.get(id) ?? -1) >= end) return;
  seen.set(id, end);
  seenVersion++;
  seenChanged.emit();
}

/// Whether output arrived since the reader last had it on screen. A terminal
/// never shown here counts its first output as unread only once it has some.
export const unread = (id: string, end: number) => end > (seen.get(id) ?? 0);

export const useSeen = () => useSyncExternalStore(seenChanged.subscribe, () => seenVersion);

// ── reaching App ──────────────────────────────────────────────────────────────

/// Puts a terminal on screen where it lives, a tab or the drawer, in its
/// session. `App` installs it, since the view state is its own.
type Opener = (sessionId: string, id: string) => void;
let opener: Opener = () => {};
export function setTerminalOpener(next: Opener) {
  opener = next;
}
export const showTerminal = (sessionId: string, id: string) => opener(sessionId, id);

/// Puts lines into the session's composer as a quote. `App` installs it.
type Quoter = (sessionId: string, terminalName: string, text: string) => void;
let quoter: Quoter = () => {};
export function setTerminalQuoter(next: Quoter) {
  quoter = next;
}
export const quoteToChat = (sessionId: string, terminalName: string, text: string) => quoter(sessionId, terminalName, text);

/// The quote a terminal's selection becomes in the composer: plain text, its
/// colours already gone, fenced and named by the terminal it came from.
export function terminalQuote(name: string, text: string): string {
  const lines = text.replace(/\s+$/, "").split("\n");
  const fence = text.includes("```") ? "````" : "```";
  return `From ${name}:\n${fence}\n${lines.join("\n")}\n${fence}\n`;
}

// ── opening ───────────────────────────────────────────────────────────────────

/// Says why a terminal would not open, like the session's cap or an offline
/// server. `App` installs it.
let report: (message: string) => void = () => {};
export function setTerminalReporter(next: (message: string) => void) {
  report = next;
}

/// Says why a terminal action failed, through the same reporter `newTerminal` uses.
export const reportTerminalError = (message: string) => report(message);

/// Opens a terminal in the session's folder and puts it on screen: in a tab
/// or the drawer as `place` says, else as Settings says. Answers its id, or
/// null once the refusal is reported.
export async function newTerminal(sessionId: string, place?: "tab" | "drawer"): Promise<string | null> {
  let t;
  try {
    t = await openTerminal(sessionId);
  } catch (e) {
    report(String(e));
    return null;
  }
  const where = place ?? settings.place;
  setPlace(t.id, where);
  showTerminal(sessionId, t.id);
  trackTerminal({ action: "opened", place: where, remote: t.server !== LOCAL });
  return t.id;
}

/// A terminal kept running behind a closed tab, back in a tab with its
/// scrollback, which the server still holds.
export async function bringBack(id: string, sessionId: string) {
  await keepTerminal(id, false).catch(() => {});
  setPlace(id, "tab");
  showTerminal(sessionId, id);
}
