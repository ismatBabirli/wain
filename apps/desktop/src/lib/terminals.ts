import { useSyncExternalStore } from "react";

import { trackTerminal } from "@/lib/analytics";
import { channel } from "@/lib/channel";
import { invoke, listen, serverOfSession, type ServerId } from "@/lib/transport";
import type { Mark, TerminalInfo } from "@/types/events";

/// A terminal as its server last described it, with the server it lives on:
/// `terminal_attach` and the rest name a terminal by id alone, so a call can
/// only find a remote one by this.
export type Term = TerminalInfo & { server: ServerId };

/// A piece of a terminal's output, `at`..`end` being byte offsets in its log.
export type OutputItem = { id: string; at: number; end: number; data: string };
export type MarkItem = { id: string; mark: Mark };
export type Item = OutputItem | MarkItem;

export type Attached = { info: TerminalInfo; start: number; items: Item[] };

/// What a screen hears about its own terminal, besides the info every row reads.
export type Stream = {
  output(item: OutputItem): void;
  mark(item: MarkItem): void;
  /// The server lost what this screen holds — a reconnect, or output that
  /// outran it — so it must attach again.
  reattach(): void;
};

const terms = new Map<string, Term>();
let all: readonly Term[] = [];
const bySession = new Map<string, readonly Term[]>();
const changed = channel<void>();
const streams = new Map<string, Stream>();

function publish() {
  all = [...terms.values()].sort((a, b) => a.number - b.number);
  bySession.clear();
  changed.emit();
}

function put(info: TerminalInfo, server: ServerId) {
  terms.set(info.id, { ...info, server });
}

/// Keeps every server's terminals current. A connect's `live_state` lists them
/// all, and also means the server forgot which terminals this app was
/// attached to, so each open screen on it attaches again.
export function listenForTerminals(): () => void {
  const offs = [
    listen<{ terminals?: TerminalInfo[] }>("live_state", ({ server, payload }) => {
      for (const [id, t] of terms) if (t.server === server) terms.delete(id);
      for (const info of payload.terminals ?? []) put(info, server);
      publish();
      let back = false;
      for (const [id, stream] of streams) {
        if (terms.get(id)?.server !== server) continue;
        stream.reattach();
        back = true;
      }
      // An open screen means this app had the terminal before the drop.
      if (back) trackTerminal({ action: "reconnected" });
    }),
    listen<TerminalInfo>("terminal_changed", ({ server, payload }) => {
      put(payload, server);
      publish();
    }),
    listen<{ id: string }>("terminal_removed", ({ payload }) => {
      if (terms.delete(payload.id)) publish();
    }),
    listen<OutputItem>("terminal_output", ({ payload }) => streams.get(payload.id)?.output(payload)),
    listen<MarkItem>("terminal_mark", ({ payload }) => streams.get(payload.id)?.mark(payload)),
    listen<{ id: string }>("terminal_reset", ({ payload }) => streams.get(payload.id)?.reattach()),
  ];
  return () => offs.forEach((off) => void off.then((f) => f()));
}

/// Registers the one screen drawing `id`; output for it goes nowhere else.
export function stream(id: string, s: Stream): () => void {
  streams.set(id, s);
  return () => {
    if (streams.get(id) === s) streams.delete(id);
  };
}

const subscribe = (l: () => void) => changed.subscribe(l);
export const subscribeTerminals = subscribe;

/// A session's terminals, kept ones included, by number.
export function useSessionTerminals(sessionId: string | null | undefined): readonly Term[] {
  return useSyncExternalStore(subscribe, () => terminalsOf(sessionId));
}

export function terminalsOf(sessionId: string | null | undefined): readonly Term[] {
  if (!sessionId) return EMPTY;
  let list = bySession.get(sessionId);
  if (!list) {
    list = all.filter((t) => t.sessionId === sessionId);
    bySession.set(sessionId, list.length ? list : EMPTY);
  }
  return list.length ? list : EMPTY;
}
const EMPTY: readonly Term[] = [];

export function useTerminal(id: string | null | undefined): Term | undefined {
  return useSyncExternalStore(subscribe, () => (id ? terms.get(id) : undefined));
}

export const terminal = (id: string): Term | undefined => terms.get(id);

/// Every terminal on every server, for the corner notice and analytics.
export function useAllTerminals(): readonly Term[] {
  return useSyncExternalStore(subscribe, () => all);
}

// ── calls ─────────────────────────────────────────────────────────────────────

const serverOf = (id: string): ServerId | undefined => terms.get(id)?.server;

/// Opens a terminal in the session's folder, on the session's machine.
export async function openTerminal(sessionId: string, size?: { cols: number; rows: number }, name?: string): Promise<Term> {
  const server = serverOfSession(sessionId);
  const info = await invoke<TerminalInfo>("terminal_open", { sessionId, ...size, name }, server);
  put(info, server);
  publish();
  return terms.get(info.id)!;
}

/// Takes in a terminal a server opened for the reader by another road, a
/// Wain Cloud sign-in's (#257), ahead of the `terminal_changed` that follows.
export function adoptTerminal(info: TerminalInfo, server: ServerId) {
  put(info, server);
  publish();
}

/// This window's id, which tells the server one driver from another.
export const CLIENT = crypto.randomUUID();

export function attach(id: string, size: { cols: number; rows: number }, show: boolean, label: string, name?: string): Promise<Attached> {
  return invoke<Attached>("terminal_attach", { id, ...size, show, client: CLIENT, label, name }, serverOf(id));
}

export const detach = (id: string) => invoke("terminal_detach", { id }, serverOf(id)).catch(() => {});
export const sendInput = (id: string, data: string) => invoke("terminal_input", { id, data }, serverOf(id));
export const resize = (id: string, cols: number, rows: number, claim = false) =>
  invoke("terminal_resize", { id, cols, rows, claim }, serverOf(id)).catch(() => {});
export const stopTerminal = (id: string) => invoke<string>("terminal_stop", { id }, serverOf(id));
export const endTerminal = (id: string) => invoke("terminal_end", { id }, serverOf(id));
export const renameTerminal = (id: string, name: string | null) => invoke("terminal_rename", { id, name }, serverOf(id));
export const keepTerminal = (id: string, kept: boolean) => invoke("terminal_keep", { id, kept }, serverOf(id));

/// Terminals this window took over (#425): the server flips `background` off
/// and nothing on the wire says it was ever a background run, so the strip's
/// "yours now" is kept here, in memory, for the run of the window.
const took = new Set<string>();
export const tookOver = (id: string): boolean => took.has(id);

/// Take over a background run: the reader's explicit move, which promotes it
/// to a shown terminal the agent won't close. Flipped at once here — the
/// `terminal_changed` that follows says the same — so the view it routes to
/// (tab or drawer item) is right on the first render after.
export async function takeoverTerminal(id: string) {
  const t = terms.get(id);
  took.add(id);
  if (t && t.background) {
    terms.set(id, { ...t, background: false });
    publish();
  }
  try {
    await invoke("terminal_takeover", { id }, serverOf(id));
  } catch (e) {
    // Rolled back: a failed Take over (an older server, a dropped link) must
    // not leave the run shown as the reader's and swept as idle.
    took.delete(id);
    const now = terms.get(id);
    if (now && !now.background && t?.background) {
      terms.set(id, { ...now, background: true });
      publish();
    }
    throw e;
  }
}

// ── what a row says ───────────────────────────────────────────────────────────

/// A tab's title: the running command while one runs, else its name.
export const termTitle = (t: Term): string => t.command?.text ?? t.name;

/// The last exit worth a mark: a non-zero code after the command ended.
export const failed = (t: Term): boolean => !t.command && t.lastExit != null && t.lastExit !== 0;

export const agentBusy = (t: Term): boolean => t.agent != null || t.command?.by === "agent";
