import { writeLocalStorage } from "@/hooks/useLocalStorage";
import { freshInstall } from "@/lib/freshInstall";
import { paneBounds } from "@/lib/resize";

/// The session panel's default width: `--container-panel` in Paper's tokens.
export const PANEL_WIDTH = 320;
/// The panel's floor, `--container-panel-min`, and what the crew counts on it
/// holding when it judges whether there is room to stand beside the chat.
export const PANEL_MIN = 260;
/// The narrowest one conversation is squeezed to by the panes beside it,
/// `--container-chat-min`. The sidebar and the panel both stop here.
export const CHAT_MIN = 480;

/// What the window's frame takes beside the chat's card, which no pane holds:
/// `AppShell`'s 8px strip at the far edge, its twin at the near edge while the
/// sidebar is shut, and the 6px gap before the panel's card while that is drawn.
/// Left off the floor, a panel dragged to its widest left the card 14px under
/// `CHAT_MIN`.
export function chatFrame(sidebarShut: boolean, panel: boolean): number {
  return (sidebarShut ? 16 : 8) + (panel ? 6 : 0);
}

/// "Side panel in new tasks", as every pick of it with when it was made.
export const NEW_TASKS_KEY = "ade.panelInNewTasks";
/// Each session's own show or hide, by pane key.
export const OPEN_KEY = "ade.panelOpen";
/// The one width every session's panel is drawn at.
export const WIDTH_KEY = "ade.panelWidth";
/// Where #354 kept a width per session, before there was one for the app.
const LEGACY_WIDTH_PREFIX = "ade.rightPanelWidth.";

/// One pick of the setting and when it took effect.
///
/// Kept as a history rather than a value, because a session the reader never
/// toggled opens by the pick in effect when it was *created*: a new task, a fork,
/// a bot's task or one started from a phone all reach this app as an index
/// entry, and none of them through one place that could write it down. So
/// changing the setting moves only sessions made after the change.
export type NewTasksPick = { at: string; shown: boolean };

/// Whether a session created at `created` opens with the panel.
///
/// One from before the first pick — from before this setting existed — opens
/// hidden, as every session did then. No `created` is a session too new to be
/// on the index yet, which the newest pick covers.
export function openByDefault(picks: readonly NewTasksPick[], created?: string): boolean {
  if (created === undefined) return picks.at(-1)?.shown ?? false;
  const at = Date.parse(created);
  let shown = false;
  for (const pick of picks) {
    if (Date.parse(pick.at) > at) break;
    shown = pick.shown;
  }
  return shown;
}

/// Whether `key`'s pane is open: the reader's last word on it, else on the
/// session, else the setting as it stood when its session was made. A group's
/// key (`group:<id>`) answers for `session`, the focused one, whose flag a
/// group forming copies.
export function openFor(
  map: Readonly<Record<string, boolean>>,
  key: string,
  session: string | null,
  picks: readonly NewTasksPick[],
  created: (id: string) => string | undefined,
): boolean {
  const own = key.startsWith("group:") ? session : key;
  return map[key] ?? (session ? map[session] : undefined) ?? openByDefault(picks, own ? created(own) : undefined);
}

/// The history after the reader picks `shown` at `now`. The pick already in
/// effect adds nothing, so clicking it again cannot grow the list.
export function pickNewTasks(picks: readonly NewTasksPick[], shown: boolean, now: string): NewTasksPick[] {
  return picks.at(-1)?.shown === shown ? [...picks] : [...picks, { at: now, shown }];
}

/// How many pane keys keep their own show or hide. Past it the one written
/// longest ago goes, and falls back to its default.
const KEPT = 500;

/// `map` with `key` set to `open`, moved to the newest place and the oldest
/// dropped past `kept`. Insertion order is the age: every key here is a UUID or
/// `group:<id>`, never integer-like, so the order is the order written.
export function rememberOpen(
  map: Readonly<Record<string, boolean>>,
  key: string,
  open: boolean,
  kept = KEPT,
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...map };
  delete next[key];
  next[key] = open;
  return Object.fromEntries(Object.entries(next).slice(-kept));
}

/// Whether the panel has room beside the chat: its floor, after the panes
/// ahead of it and the chat's own floor have taken theirs. Where it has not,
/// the panel steps aside without the session's Shown changing, and comes back
/// once the window is wide enough again.
export function panelFits(viewport: number, taken: number, chatFloor: number): boolean {
  return paneBounds(PANEL_MIN, viewport, taken, chatFloor).max >= PANEL_MIN;
}

/// Which of the widths saved per session carries on as the app's one width.
///
/// The session on screen first, since it is drawn at its own width already and
/// so nothing jumps; then the one most recently active, the likeliest to hold
/// the reader's last drag. `undefined` where no session on the index has one.
export function legacyWidth(
  saved: ReadonlyMap<string, number>,
  sessions: readonly { sessionId: string; modified: string }[],
  shown?: string,
): number | undefined {
  const own = shown === undefined ? undefined : saved.get(shown);
  if (own !== undefined) return own;
  let newest: { at: number; width: number } | undefined;
  for (const { sessionId, modified } of sessions) {
    const width = saved.get(sessionId);
    const at = Date.parse(modified);
    if (width !== undefined && (!newest || at > newest.at)) newest = { at, width };
  }
  return newest?.width;
}

let adopted = false;

/// Moves the widths #354 saved per session onto the app's one width, once per
/// run, and clears them. Called before the session panel first reads its
/// width, which needs the index; a width already saved under [`WIDTH_KEY`] is
/// the reader's and wins.
export function adoptLegacyWidth(sessions: readonly { sessionId: string; modified: string }[], shown?: string) {
  if (adopted) return;
  try {
    const saved = new Map<string, number>();
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(LEGACY_WIDTH_PREFIX)) continue;
      const width = Number(localStorage.getItem(key));
      if (Number.isFinite(width)) saved.set(key.slice(LEGACY_WIDTH_PREFIX.length), width);
    }
    const width = legacyWidth(saved, sessions, shown);
    // An index not in yet may still name the newest, so nothing is cleared.
    if (width === undefined && saved.size > 0 && sessions.length === 0) return;
    adopted = true;
    if (width !== undefined && localStorage.getItem(WIDTH_KEY) === null) writeLocalStorage(WIDTH_KEY, width);
    for (const id of saved.keys()) localStorage.removeItem(LEGACY_WIDTH_PREFIX + id);
  } catch {
    // No store: the panel opens at the default, as it would anyway.
    adopted = true;
  }
}

/// The setting's first pick, written once at module load: Shown on a fresh
/// install, and Hidden on one that ran Wain before the setting existed, where
/// every new task opened hidden — so nobody's tasks change until they pick.
try {
  if (localStorage.getItem(NEW_TASKS_KEY) === null) {
    writeLocalStorage<NewTasksPick[]>(NEW_TASKS_KEY, [{ at: new Date().toISOString(), shown: freshInstall }]);
  }
} catch {
  // No store: the setting reads Hidden and every task opens that way.
}
