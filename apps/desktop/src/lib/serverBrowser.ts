import { Channel } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { DOING, openInBrowser, selectServerTab, serverPick } from "@/lib/browser";
import { channel } from "@/lib/channel";
import { IS_LINUX, IS_MAC, IS_WINDOWS } from "@/lib/platform";
import { remoteServers, subscribeServers } from "@/lib/servers";
import { invoke, listen, LOCAL, onSessionNoted, serverOfSession, type ServerId } from "@/lib/transport";
import type { AgentEvent } from "@/types/events";

/// A server session's own browser (#168): the headless Chromium its agent
/// drives on that server, watched here as a stream of frames and driven by
/// input sent back. Its own store, never `browser.ts`'s: the Mac keeps CEF
/// tabs of its own for the same session, under the same id.

export type ServerDialog = {
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultPrompt?: string;
};

export type ServerTab = {
  id: number;
  url: string;
  title: string;
  loading: boolean;
  discarded: boolean;
  /// The tab a popup was opened from.
  opener: number | null;
  /// A page's dialog, held for the reader driving it.
  dialog?: ServerDialog | null;
  /// The drive here is on, or ended on, Google's refusal page (#209), until
  /// the next take.
  googleRefused?: boolean;
};

/// The line the pane shows where Google refused the server's browser (#209):
/// a task on a Mac signs in, the reader's own when this app runs on one.
/// `mac` is a Mac among the machines, as they are listed; its name never
/// breaks at a hyphen.
export function googleRefusedLine(server: string, mac: string | null, onMac: boolean): string {
  const where = onMac ? "This Mac" : mac ? mac.replaceAll("-", "\u2011") : "a Mac";
  return `Google won't sign you in on ${server}. Use a task on ${where} instead.`;
}

/// The × on the Google-refused line, with the tab and drive it was last read against.
export type RefusalHide = { hidden: boolean; refused: boolean; driving: boolean };

/// × hides the line for now, never for good (#217): only until Google stops
/// refusing or a drive starts or ends, so a Done still on the refusal shows it
/// again, as the phones do.
export function refusalHide(was: RefusalHide, refused: boolean, driving: boolean): RefusalHide {
  return { hidden: was.hidden && refused && driving === was.driving, refused, driving };
}

export type Driver = { id: number; device: string; connected: boolean };

export type ServerBrowser = {
  server: ServerId;
  tabs: ServerTab[];
  agentTab: number | null;
  driver: Driver | null;
};

type Payload = { sessionId: string; tabs: ServerTab[]; agentTab: number | null; driver: Driver | null };

const browsers = new Map<string, ServerBrowser>();
/// This window's own drive per session: the id the take answered, and what
/// it took with, so a reconnect can take it back.
const mine = new Map<string, { id: number; tab: number; metrics: Metrics }>();
/// What the agent is doing in the session's browser, from `server_browser_driven`.
const doing = new Map<string, { tab: number | null; doing: string; timer: ReturnType<typeof setTimeout> }>();
/// Input round trips, smoothed, per session: the lag cue.
const lag = new Map<string, number>();
const { emit: notify, subscribe } = channel<void>();
let started = false;

/// What this window calls itself on a drive, as the phones do ("Driving on
/// iPhone"): the machine's own name is not known to the webview, so its kind is.
export const DEVICE = IS_MAC ? "Mac" : IS_WINDOWS ? "Windows" : IS_LINUX ? "Linux" : "Wain";

const DOING_HOLD = 8000;
const DOING_CAP = 60_000;

function put(sessionId: string, server: ServerId, p: Payload) {
  browsers.set(sessionId, { server, tabs: p.tabs ?? [], agentTab: p.agentTab ?? null, driver: p.driver ?? null });
  const own = mine.get(sessionId);
  if (own && p.driver?.id !== own.id) mine.delete(sessionId);
  // A popup opened while the reader drives is where they are: an OAuth
  // window, say. Followed while it lasts; its closing hands back its opener.
  const picked = serverPick(sessionId);
  if (picked !== null) {
    const tabs = p.tabs ?? [];
    const popup = mine.has(sessionId) && tabs.find((t) => t.opener === picked && !knownTabs.get(sessionId)?.has(t.id));
    if (popup) selectServerTab(sessionId, popup.id);
    else if (!tabs.some((t) => t.id === picked)) {
      const was = knownTabs.get(sessionId)?.get(picked);
      const back = was?.opener != null && tabs.some((t) => t.id === was.opener) ? was.opener : null;
      selectServerTab(sessionId, back);
    }
  }
  knownTabs.set(sessionId, new Map((p.tabs ?? []).map((t) => [t.id, t])));
  notify();
}

/// The tabs each session had at its last list, to tell a new popup from one
/// already seen and to find a closed popup's opener.
const knownTabs = new Map<string, Map<number, ServerTab>>();

/// Listens for every server's browsers, once; the hooks call it.
export function startServerBrowsers() {
  if (started) return;
  started = true;
  void listen<Payload>("server_browser_tabs", ({ server, payload }) => {
    if (payload?.sessionId) put(payload.sessionId, server, payload);
  });
  void listen<{ on: boolean }>("app_browser", ({ server, payload }) => {
    if (payload.on) appHosts.add(server);
    else appHosts.delete(server);
    notify();
  });
  // A card answered any other way than the strip's Done (declined,
  // withdrawn, replaced) takes the strip down with it.
  void listen<AgentEvent>("agent_event", ({ payload: event }) => {
    const answered = event.payload;
    if (answered.type !== "browser_login_answered") return;
    for (const [browserId, login] of appLogins) if (login.requestId === answered.requestId) appLogins.delete(browserId);
    notify();
  });
  void listen<{ browsers?: Payload[]; appBrowser?: boolean }>("live_state", ({ server, payload }) => {
    if (payload.appBrowser) appHosts.add(server);
    else appHosts.delete(server);
    const fresh = new Set((payload.browsers ?? []).map((b) => b.sessionId));
    for (const [sessionId, held] of browsers) {
      if (held.server === server && !fresh.has(sessionId)) {
        browsers.delete(sessionId);
        knownTabs.delete(sessionId);
      }
    }
    for (const b of payload.browsers ?? []) put(b.sessionId, server, b);
    // A drive this window held when the socket dropped is taken back, unless
    // another device took it meanwhile, which the list says by its id.
    for (const [sessionId, own] of mine) {
      const held = browsers.get(sessionId);
      if (held?.server !== server) continue;
      if (held.driver?.id === own.id) void take(sessionId, own.tab, own.metrics).catch(() => undefined);
      else mine.delete(sessionId);
    }
    notify();
  });
  void listen<{ sessionId: string; tab: number | null; verb: string | null }>(
    "server_browser_driven",
    ({ payload }) => {
      const { sessionId, tab, verb } = payload;
      const held = doing.get(sessionId);
      if (held) clearTimeout(held.timer);
      const sentence = verb ? (DOING[verb] ?? "using this tab") : (held?.doing ?? "using this tab");
      const timer = setTimeout(
        () => {
          doing.delete(sessionId);
          notify();
        },
        verb ? DOING_CAP : DOING_HOLD,
      );
      doing.set(sessionId, { tab: tab ?? held?.tab ?? null, doing: sentence, timer });
      notify();
    },
  );
}

const NONE: ServerTab[] = [];

/// Servers whose sessions browse in their own Wain app's browser right now
/// (#210), as their `live_state` and `app_browser` say. An older server says
/// nothing, and reads as browsing in its own.
const appHosts = new Set<ServerId>();

/// Where the browser a session's agent drives lives (#210): this app's own,
/// its server's (#168), the Wain app on its machine, or an older server's,
/// which this app cannot show and so keeps pages of its own for.
export type BrowserHome = "here" | "server" | "app" | "old";

export function browserHome(sessionId: string): BrowserHome {
  const server = serverOfSession(sessionId);
  if (server === LOCAL) return "here";
  if (appHosts.has(server)) return "app";
  return remoteServers().find((s) => s.id === server)?.liveBrowser ? "server" : "old";
}

const subscribeHome = (cb: () => void) => {
  const off = [subscribe(cb), subscribeServers(cb), onSessionNoted(cb)];
  return () => off.forEach((f) => f());
};

export function useBrowserHome(sessionId: string | null): BrowserHome {
  startServerBrowsers();
  return useSyncExternalStore(subscribeHome, () => (sessionId ? browserHome(sessionId) : "here"));
}

/// Opens `url` in the browser `browserId`'s agent drives, as a new tab: a
/// server's lands as its server tab on screen; another machine's app's opens
/// there. Only this app's own or an older server's is the caller's to forward
/// to (`reachableUrl`): the rest browse on the session's own machine.
export async function openInHome(browserId: string, url: string): Promise<void> {
  const home = browserHome(browserId);
  if (home === "here" || home === "old") return void (await openInBrowser(browserId, url, true));
  const { tab } = await openServerTab(browserId, url);
  if (home === "server" && tab !== null) selectServerTab(browserId, tab);
}

/// What a login card's Log in opens (#210): this app's own browser, a take of
/// the server's, or the pane saying the pages are in the app on that machine.
/// `app` is the card's word that the asker browses in its machine's app, for
/// a machine this app holds no live word from.
export function loginOpens(home: BrowserHome, app: boolean): "here" | "take" | "there" {
  if (home === "here") return "here";
  if (home === "server" || (home === "old" && !app)) return "take";
  return "there";
}

/// A login card's Log in that opened this app's own browser (#210), by the
/// browser it opened: the pane's strip names the machine, and its Done
/// answers the card and goes `back` to it.
export type AppLogin = { machine: string; requestId: string; back?: () => void };
const appLogins = new Map<string, AppLogin>();
/// Each login's read of the cookies before it, which its Done waits on.
const loginsBegun = new Map<string, Promise<unknown>>();

export function startAppLogin(browserId: string, login: AppLogin) {
  appLogins.set(browserId, login);
  notify();
  // The cookies before the login, so Done shares what it changed with every
  // session here (#215). Nothing to share where the read fails.
  loginsBegun.set(browserId, invoke("browser_login_begin", { sessionId: browserId }).catch(() => undefined));
}

export const appLoginOf = (browserId: string): AppLogin | null => appLogins.get(browserId) ?? null;

export function useAppLogin(browserId: string): AppLogin | null {
  return useSyncExternalStore(subscribe, () => appLoginOf(browserId));
}

/// The strip's Done: the session's server tells the agent and closes its card.
export async function finishAppLogin(browserId: string) {
  const login = appLogins.get(browserId);
  // Shared first, so the agent told of the login finds it in every session.
  await loginsBegun.get(browserId);
  loginsBegun.delete(browserId);
  await invoke("browser_login_done", { sessionId: browserId }).catch((e: unknown) => console.warn("login not shared:", e));
  await invoke("finish_browser_login", { sessionId: browserId });
  appLogins.delete(browserId);
  notify();
  login?.back?.();
}

/// A session's server tabs, empty where its server has none or none yet.
export function useServerTabs(sessionId: string | null): ServerTab[] {
  startServerBrowsers();
  return useSyncExternalStore(subscribe, () => (sessionId && browsers.get(sessionId)?.tabs) || NONE);
}

export function useServerBrowser(sessionId: string | null): ServerBrowser | null {
  startServerBrowsers();
  return useSyncExternalStore(subscribe, () => (sessionId ? (browsers.get(sessionId) ?? null) : null));
}

/// Read once, for code outside React.
export const serverBrowserOf = (sessionId: string): ServerBrowser | null => browsers.get(sessionId) ?? null;

/// Whether this window drives the session's server browser.
export function useDrivingHere(sessionId: string | null): boolean {
  return useSyncExternalStore(subscribe, () => drivingHere(sessionId));
}

/// Whether a reader drives the session's server browser, here or elsewhere:
/// the agent's browser verbs wait meanwhile.
export function useDriverHeld(sessionId: string | undefined): boolean {
  startServerBrowsers();
  return useSyncExternalStore(subscribe, () => !!sessionId && !!browsers.get(sessionId)?.driver);
}

export function drivingHere(sessionId: string | null): boolean {
  if (!sessionId) return false;
  const own = mine.get(sessionId);
  return !!own && browsers.get(sessionId)?.driver?.id === own.id;
}

/// What the agent is doing in the session's server browser, on `tab` where
/// given; null while it does nothing.
export function useAgentDoing(sessionId: string, tab?: number): string | null {
  return useSyncExternalStore(subscribe, () => {
    const held = doing.get(sessionId);
    if (!held || (tab !== undefined && held.tab !== null && held.tab !== tab)) return null;
    return held.doing;
  });
}

/// The smoothed input round trip while it is slow enough to say, else null.
export function useLag(sessionId: string): number | null {
  return useSyncExternalStore(subscribe, () => {
    const ms = lag.get(sessionId);
    return ms !== undefined && ms >= SLOW ? Math.round(ms / 10) * 10 : null;
  });
}

/// Past this a reader feels input trail the page.
const SLOW = 250;

// --- Commands -----------------------------------------------------------------

export type Metrics = { width: number; height: number; scale: number };

/// Takes the browser for this window: the agent's next verb waits from here.
export async function take(sessionId: string, tab: number, metrics: Metrics): Promise<void> {
  const { driver } = await invoke<{ driver: number }>("server_browser_take", {
    sessionId,
    tab,
    device: DEVICE,
    ...metrics,
    mobile: false,
  });
  mine.set(sessionId, { id: driver, tab, metrics });
  const held = browsers.get(sessionId);
  // The list saying so is on its way; drawn as driving from the answer.
  if (held) browsers.set(sessionId, { ...held, driver: { id: driver, device: DEVICE, connected: true } });
  notify();
}

/// Hands the browser back; answers how many cookies the server kept.
export async function done(sessionId: string): Promise<number> {
  const { kept } = await invoke<{ kept: number }>("server_browser_done", { sessionId });
  mine.delete(sessionId);
  const held = browsers.get(sessionId);
  if (held) browsers.set(sessionId, { ...held, driver: null });
  notify();
  return kept;
}

export function resize(sessionId: string, tab: number, metrics: Metrics) {
  const own = mine.get(sessionId);
  if (own) mine.set(sessionId, { ...own, tab, metrics });
  return invoke("server_browser_resize", { sessionId, tab, ...metrics, mobile: false });
}

export function watch(sessionId: string, tab: number, maxWidth: number, maxHeight: number) {
  openFrames();
  return invoke("server_browser_watch", { sessionId, tab, maxWidth, maxHeight });
}

export function unwatch(sessionId: string, tab: number) {
  return invoke("server_browser_unwatch", { sessionId, tab });
}

/// `tab` is null where the server's app opened it (#210): no tab of the
/// server's own holds it.
export function openServerTab(sessionId: string, url: string) {
  return invoke<{ tab: number | null }>("server_browser_open", { sessionId, url });
}

/// A page's site as a login card names it: the host without `www.`, as the
/// server reads it.
export function siteOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/// Takes the browser for a login card (#168) on the tab already on its site,
/// the agent's own first, else on the login page opened fresh; answers the tab.
export async function takeForLogin(sessionId: string, site: string, url: string, metrics: Metrics): Promise<number> {
  const held = browsers.get(sessionId);
  const onSite = (t: ServerTab) => siteOf(t.url) === site;
  const tab =
    held?.tabs.find((t) => t.id === held.agentTab && onSite(t))?.id ??
    held?.tabs.find(onSite)?.id ??
    (await openServerTab(sessionId, url)).tab;
  if (tab === null) throw new Error("This session browses in the Wain app on its machine.");
  await take(sessionId, tab, metrics);
  selectServerTab(sessionId, tab);
  return tab;
}

export type LoginOffer = { requestId: string; site: string; logIn: () => void };

/// Open login cards by the browser they ask for, so its pane can offer the
/// same Log in; held while a card is drawn, which its chat being mounted is.
const loginOffers = new Map<string, LoginOffer>();

/// Offers a card's Log in to `browserId`'s pane; answers the withdrawal.
export function offerLogin(browserId: string, offer: LoginOffer): () => void {
  loginOffers.set(browserId, offer);
  notify();
  return () => {
    if (loginOffers.get(browserId)?.requestId !== offer.requestId) return;
    loginOffers.delete(browserId);
    notify();
  };
}

export function useLoginOffer(browserId: string): LoginOffer | null {
  return useSyncExternalStore(subscribe, () => loginOffers.get(browserId) ?? null);
}

export function closeServerTab(sessionId: string, tab: number) {
  if (serverPick(sessionId) === tab) selectServerTab(sessionId, null);
  return invoke("server_browser_close", { sessionId, tab });
}

export function navServer(sessionId: string, tab: number, verb: "back" | "forward" | "reload" | "stop" | "go", url?: string) {
  return invoke("server_browser_nav", { sessionId, tab, verb, url });
}

export function answerDialog(sessionId: string, tab: number, accept: boolean, text?: string) {
  return invoke("server_browser_dialog", { sessionId, tab, accept, text });
}

export function selection(sessionId: string, tab: number) {
  return invoke<{ text: string; editable: boolean }>("server_browser_selection", { sessionId, tab });
}

/// Input, batched by the caller, with its round trip folded into the lag cue.
export async function sendInput(sessionId: string, tab: number, events: Input[]) {
  const at = performance.now();
  await invoke("server_browser_input", { sessionId, tab, mac: IS_MAC, events });
  const ms = performance.now() - at;
  const was = lag.get(sessionId);
  const next = was === undefined ? ms : was * 0.8 + ms * 0.2;
  const wasSlow = (was ?? 0) >= SLOW;
  lag.set(sessionId, next);
  if (wasSlow !== next >= SLOW || next >= SLOW) notify();
}

// --- Setting up -------------------------------------------------------------------

/// Why a server could not fetch its browser, as `download::Failure` says it.
export type SetupFailure = "disk" | "network" | "unsupported" | "other";

/// What a pane draws while a server's browser is not ready yet.
export type SetupView =
  | { kind: "setting_up"; percent: number }
  | { kind: "failed"; reason: SetupFailure; host: string | null; detail: string | null; retry: boolean };

/// A server's `server_browser_setup` answer for its browser, read leniently:
/// null once it is ready, while nothing is fetching, and for any shape this
/// build cannot spell.
export function setupView(browser: unknown): SetupView | null {
  if (!browser || typeof browser !== "object") return null;
  const b = browser as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  if (b.state === "setting_up") {
    const percent = typeof b.percent === "number" && Number.isFinite(b.percent) ? b.percent : 0;
    return { kind: "setting_up", percent: Math.min(99, Math.max(0, Math.round(percent))) };
  }
  if (b.state !== "failed") return null;
  const known = ["disk", "network", "unsupported"] as const;
  const reason = known.find((r) => r === b.reason) ?? "other";
  // No Retry where the machine itself is the reason.
  return { kind: "failed", reason, host: text(b.host), detail: text(b.detail), retry: reason !== "unsupported" };
}

const SETUP_POLL = 1000;
const SETUP_POLL_UNANSWERED = 5000;

/// `server`'s browser setup while `on`, polled until it is ready; its Retry;
/// and a read now, for a caller whose open was just refused. The view is null
/// once ready, and from a server older than the command.
export function useServerSetup(
  server: ServerId | null,
  on = true,
): { view: SetupView | null; retry: () => void; check: () => Promise<SetupView | null> } {
  const [view, setView] = useState<SetupView | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!server || !on) {
      setView(null);
      return;
    }
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      let wait = SETUP_POLL;
      try {
        const answer = await invoke<{ browser?: { state?: string } }>("server_browser_setup", {}, server);
        if (!live) return;
        setView(setupView(answer?.browser));
        if (answer?.browser?.state === "ready") return;
      } catch (e) {
        if (!live) return;
        setView(null);
        if (String(e).includes("unknown command")) return;
        wait = SETUP_POLL_UNANSWERED;
      }
      timer = setTimeout(() => void poll(), wait);
    };
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [server, on, round]);
  const retry = useCallback(() => {
    if (!server) return;
    void retrySetup(server)
      .then(() => {
        // Drawn at once: the server starts in a task of its own, so a read
        // straight after can still say it failed.
        setView({ kind: "setting_up", percent: 0 });
        setTimeout(() => setRound((r) => r + 1), SETUP_POLL);
      })
      .catch(() => setRound((r) => r + 1));
  }, [server]);
  const check = useCallback(async () => {
    if (!server) return null;
    const answer = await invoke<{ browser?: unknown }>("server_browser_setup", {}, server).catch(() => null);
    const next = setupView(answer?.browser);
    setView(next);
    // The poll may have stopped at ready; a browser gone since starts it again.
    if (next) setRound((r) => r + 1);
    return next;
  }, [server]);
  return { view, retry, check };
}

/// The server's prefetch again, Chromium then ffmpeg; the next poll shows it.
export function retrySetup(server: ServerId) {
  return invoke("server_browser_setup_retry", {}, server);
}

// --- Frames ---------------------------------------------------------------------

export type FrameHeader = {
  sessionId: string;
  tab: number;
  seq: number;
  metadata: {
    deviceWidth: number;
    deviceHeight: number;
    pageScaleFactor?: number;
    offsetTop?: number;
  };
};

/// Splits what `servers.rs` sends down the channel: the server's id, `u16` BE
/// length first, then the frame as the server sent it — tag, `u32` BE header
/// length, header JSON, JPEG.
export function parseFrame(buf: ArrayBuffer): { server: string; header: FrameHeader; jpeg: Uint8Array } | null {
  const view = new DataView(buf);
  if (buf.byteLength < 2) return null;
  const idLength = view.getUint16(0);
  const tag = 2 + idLength;
  if (buf.byteLength < tag + 5 || view.getUint8(tag) !== 0xfe) return null;
  const headerLength = view.getUint32(tag + 1);
  const body = tag + 5;
  if (buf.byteLength < body + headerLength) return null;
  const text = new TextDecoder();
  try {
    return {
      server: text.decode(new Uint8Array(buf, 2, idLength)),
      header: JSON.parse(text.decode(new Uint8Array(buf, body, headerLength))) as FrameHeader,
      jpeg: new Uint8Array(buf, body + headerLength),
    };
  } catch {
    return null;
  }
}

type Painter = (frame: ImageBitmap, header: FrameHeader) => void;
const painters = new Map<string, Set<Painter>>();
let frames: Channel<ArrayBuffer> | null = null;

function openFrames() {
  if (frames) return;
  frames = new Channel<ArrayBuffer>((buf) => void paint(buf));
  invoke("server_browser_frames", { channel: frames }).catch(() => {
    frames = null;
  });
}

/// Decoded once and drawn by every pane on the tab, then acked: the server
/// sends that tab's next frame only after this one is on screen.
async function paint(buf: ArrayBuffer) {
  const frame = parseFrame(buf);
  if (!frame) return;
  const { server, header, jpeg } = frame;
  try {
    const set = painters.get(`${header.sessionId}:${header.tab}`);
    if (set?.size) {
      const bitmap = await createImageBitmap(new Blob([jpeg as BlobPart], { type: "image/jpeg" }));
      for (const p of set) p(bitmap, header);
      bitmap.close();
    }
  } catch {
    // A frame that will not decode is skipped; the next one replaces it.
  } finally {
    void invoke("server_frame_ack", { server, seq: header.seq }).catch(() => undefined);
  }
}

/// Draws the tab's frames as they come.
export function onFrame(sessionId: string, tab: number, painter: Painter): () => void {
  const key = `${sessionId}:${tab}`;
  const set = painters.get(key) ?? new Set();
  painters.set(key, set);
  set.add(painter);
  return () => {
    set.delete(painter);
    if (set.size === 0) painters.delete(key);
  };
}

// --- Input ----------------------------------------------------------------------

export type Input =
  | { type: "mouse"; action: "down" | "up" | "move"; x: number; y: number; button?: string; buttons: number; clickCount: number; modifiers: number }
  | { type: "wheel"; x: number; y: number; deltaX: number; deltaY: number; modifiers: number }
  | { type: "key"; action: "down" | "up"; key: string; code: string; keyCode: number; text?: string; modifiers: number }
  | { type: "text"; text: string }
  | { type: "compose"; text: string; selectionStart: number; selectionEnd: number };

/// CDP's modifier bits.
export function modifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

/// A point on the drawn frame, as CSS pixels in the page's viewport.
export function toPage(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  meta: FrameHeader["metadata"],
): { x: number; y: number } {
  const scale = meta.pageScaleFactor || 1;
  const x = ((clientX - rect.left) / rect.width) * meta.deviceWidth;
  const y = ((clientY - rect.top) / rect.height) * meta.deviceHeight - (meta.offsetTop ?? 0);
  return { x: x / scale, y: y / scale };
}

const BUTTONS = ["left", "middle", "right", "back", "forward"];

export const buttonName = (button: number): string => BUTTONS[button] ?? "none";

/// A key as the server wants it. A chord carries no text; the server types the
/// text of a plain one, so a code box that jumps on keydown still works.
export function keyInput(e: KeyboardEvent, action: "down" | "up"): Input {
  const plain = !e.ctrlKey && !e.metaKey;
  const text = action === "down" && plain && e.key.length === 1 ? e.key : undefined;
  return { type: "key", action, key: e.key, code: e.code, keyCode: e.keyCode, text, modifiers: modifiers(e) };
}

/// The ⌘ chords that edit in the page, which go to it. Every other ⌘ chord is
/// the app's — ⌘W, ⌘T, ⌘1 — and passes the stage by.
export function pageChord(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean }): boolean {
  if (!e.metaKey || e.ctrlKey || e.altKey) return !e.metaKey;
  return /^(a|x|z|y|arrowleft|arrowright|arrowup|arrowdown|backspace|delete)$/i.test(e.key);
}
