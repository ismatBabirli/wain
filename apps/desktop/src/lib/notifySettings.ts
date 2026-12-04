import { useSyncExternalStore } from "react";

import { channel } from "@/lib/channel";
import { localServer, remoteServers, subscribeServers } from "@/lib/servers";
import { invoke, listen, LOCAL, type ServerId } from "@/lib/transport";
import type { AlertKind, ChatMode, ChatSetting, NotifyState, Toggles } from "@/types/events";

/// The reader's four switches and every chat's own setting (#224), as each
/// server holds them. The server applies them to what it raises; the app
/// reads them for the alerts it still raises itself (a pull request turning
/// ready, a task joining Waiting on you, a machine gone) and to draw the bell.
///
/// The switches are one set for every device, so each server holds a copy
/// stamped `at`, and the newest copy is carried to any server behind it.

export const DEFAULT_TOGGLES: Toggles = { asks: true, messages: true, ready: true, failures: true, at: null };

const states = new Map<ServerId, NotifyState>();
const changed = channel<void>();
let version = 0;
let started = false;

/// Whether `server` decides alerts itself and keeps these settings. This
/// Mac's server is taken as one until it says otherwise: a dev build's is the
/// same build, and an older release one restarts onto the app's.
export function alertsServer(server: ServerId): boolean {
  if (server === LOCAL) return localServer()?.alerts ?? true;
  return remoteServers().some((s) => s.id === server && s.status === "connected" && s.alerts);
}

const servers = (): ServerId[] => [LOCAL, ...remoteServers().map((s) => s.id)].filter(alertsServer);

function put(server: ServerId, state: NotifyState) {
  states.set(server, state);
  version++;
  changed.emit();
}

/// The newest copy of the switches any server holds.
export function toggles(): Toggles {
  let best: Toggles | null = null;
  for (const s of states.values()) {
    if (!best || (s.toggles.at ?? "") > (best.at ?? "")) best = s.toggles;
  }
  return best ?? DEFAULT_TOGGLES;
}

/// Carries the newest switches to every server holding an older copy.
function spread() {
  const newest = toggles();
  if (!newest.at) return;
  for (const [server, state] of states) {
    if ((state.toggles.at ?? "") < newest.at) {
      void invoke<NotifyState>("set_notify_toggles", { toggles: newest }, server)
        .then((s) => put(server, s))
        .catch(() => {});
    }
  }
}

async function read(server: ServerId) {
  try {
    put(server, await invoke<NotifyState>("notify_state", {}, server));
    spread();
  } catch {
    // An older server answers `unknown command`; it keeps no settings.
  }
}

function start() {
  if (started) return;
  started = true;
  void listen<NotifyState>("notify_changed", ({ payload, server }) => {
    put(server, payload);
    spread();
  });
  let known = new Set<ServerId>();
  const sync = () => {
    const now = new Set(servers());
    for (const id of now) if (!known.has(id)) void read(id);
    for (const id of states.keys()) {
      if (!now.has(id)) {
        states.delete(id);
        version++;
      }
    }
    known = now;
  };
  subscribeServers(sync);
  sync();
}

function subscribe(listener: () => void): () => void {
  start();
  return changed.subscribe(listener);
}

/// Re-renders on any change to the switches or a chat's setting; the number
/// moves with each.
export function useNotifyVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}

export function useToggles(): Toggles {
  useNotifyVersion();
  return toggles();
}

/// Moves a switch on every server, stamped now so it wins everywhere.
export function setToggles(next: Omit<Toggles, "at">) {
  const stamped: Toggles = { ...next, at: new Date().toISOString() };
  for (const server of servers()) {
    const held = states.get(server);
    if (held) put(server, { ...held, toggles: stamped });
    void invoke<NotifyState>("set_notify_toggles", { toggles: stamped }, server)
      .then((s) => put(server, s))
      .catch((e) => console.warn("[notify toggles]", server, e));
  }
}

const live = (c: ChatSetting, now: number) => !c.until || Date.parse(c.until) > now;

/// A chat's own setting on `server`: the session's, else its bot's.
export function chatSetting(server: ServerId, sessionId: string, botId?: string | null): ChatSetting | undefined {
  const chats = states.get(server)?.chats ?? [];
  const now = Date.now();
  return (
    chats.find((c) => c.chat === sessionId && live(c, now)) ??
    (botId ? chats.find((c) => c.chat === `bot:${botId}` && live(c, now)) : undefined)
  );
}

/// Every chat with its own setting, on every server.
export function allChatSettings(): { server: ServerId; setting: ChatSetting }[] {
  const now = Date.now();
  return [...states].flatMap(([server, s]) => s.chats.filter((c) => live(c, now)).map((setting) => ({ server, setting })));
}

/// Puts a chat back on the switches, or back to `previous` for an Undo.
export function setChat(server: ServerId, chat: string, previous?: ChatSetting | null): Promise<void> {
  return invoke<NotifyState>(
    "set_chat_notify",
    { chat, mode: previous?.mode ?? null, until: previous?.until ?? null },
    server,
  ).then((s) => put(server, s));
}

/// Whether an alert of `kind` goes up, as the server's own `should_alert`
/// judges it. A chat's marks are never this.
export function allows(kind: AlertKind, mode: ChatMode | undefined, t: Toggles = toggles()): boolean {
  switch (mode) {
    case "mutedCompletely":
      return false;
    case "muted":
      return kind === "asks" && t.asks;
    case "everything":
      return true;
    default:
      return t[kind];
  }
}
