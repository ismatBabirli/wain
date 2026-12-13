// Set aside, or brought back, on a session whose server is down (#1050). This
// Mac's server holds the flag (`held_flags.rs`) and writes it to the session's
// server once that answers; until then the sidebar draws the held value over
// the row the server last sent, so the row sinks at once and does not bounce
// back up when a reconnect re-reads the stale one. A bot task's PR merged
// from here while its machine is down holds a settle the same way (#1178).

import { useSyncExternalStore } from "react";

import { channel } from "@/lib/channel";
import { invoke, listen, LOCAL, qualifyRecord, serverOfSession, type ServerId } from "@/lib/transport";
import type { SessionIndexItem } from "@/types/events";

/// One flag waiting on its server, as `held_flags.rs` spells it.
export type HeldFlag = {
  machine: ServerId;
  sessionId: string;
  created?: string;
  /// Absent on a held settle.
  aside?: boolean;
  pinned?: boolean;
  archived?: boolean;
  /// The worktree goes too, once the settle lands.
  removeWorktree?: boolean;
  end?: { created: string; delete: boolean };
  at: string;
};

/// A row a flush wrote; `worktreeError` where a held settle's worktree removal
/// failed after the settle landed.
type Landed = { item: SessionIndexItem; worktreeError?: string };

type Changed = { held: HeldFlag[]; landed: (Landed & { server: ServerId })[]; refused?: string[] };
type CleanupWarning = { id: string; message: string };

let held: HeldFlag[] = [];
let started = false;
const changed = channel<void>();
const landedRows = channel<Landed>();
const refusedEnds = channel<string>();
const warningsChanged = channel<void>();
let cleanupWarnings: CleanupWarning[] = [];
let warningRead = 0;

async function readCleanupWarnings() {
  const asked = ++warningRead;
  try {
    const pending = await invoke<CleanupWarning[]>("held_cleanup_warnings", {}, LOCAL);
    if (asked !== warningRead || !Array.isArray(pending)) return;
    cleanupWarnings = pending;
    warningsChanged.emit();
  } catch {
    // An unacknowledged warning is read again after reconnect.
  }
}

/// Leaves a warning in place until the reader dismisses it in the composer.
export async function dismissCleanupWarnings(ids: string[]): Promise<void> {
  if (!ids.length) return;
  try {
    await invoke("ack_held_cleanup_warnings", { ids }, LOCAL);
    warningRead++;
    cleanupWarnings = cleanupWarnings.filter(({ id }) => !ids.includes(id));
    warningsChanged.emit();
    void readCleanupWarnings();
  } catch {
    // Keep the warning available when the acknowledgement fails.
  }
}

/// Bumped by every event, so a read outlived by one is dropped rather than
/// putting back a list the event already replaced.
let generation = 0;

/// Reads the list whole. Retried a few times, since This Mac's server can be
/// mid-restart; one from before #1050 refuses every time and holds nothing.
function read(tries = 3) {
  const asked = generation;
  invoke<HeldFlag[]>("held_session_flags", {}, LOCAL)
    .then((list) => {
      void readCleanupWarnings();
      if (asked !== generation) return;
      held = list;
      changed.emit();
    })
    .catch(() => {
      if (tries > 1) setTimeout(() => read(tries - 1), 2000);
    });
}

function start() {
  if (started) return;
  started = true;
  const events = listen<Changed>("held_flags_changed", ({ payload, server }) => {
    if (server !== LOCAL) return;
    generation++;
    held = payload.held;
    changed.emit();
    for (const { server: from, item, worktreeError } of payload.landed) {
      landedRows.emit({ item: qualifyRecord(item, from) as SessionIndexItem, worktreeError });
    }
    for (const error of payload.refused ?? []) refusedEnds.emit(error);
    void readCleanupWarnings();
  });
  // This Mac's server restarting drops whatever it announced meanwhile, and
  // a stale hold would sit over a row its server has long since written.
  const reconnects = listen("live_state", ({ server }) => {
    if (server === LOCAL) read();
  });
  void Promise.all([events, reconnects]).then(() => read());
}

function subscribe(listener: () => void): () => void {
  start();
  return changed.subscribe(listener);
}

const snapshot = (): HeldFlag[] => held;

export function useHeldFlags(): HeldFlag[] {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

function subscribeCleanupWarnings(listener: () => void): () => void {
  start();
  void readCleanupWarnings();
  return warningsChanged.subscribe(listener);
}

const cleanupWarningsSnapshot = () => cleanupWarnings;

export function useCleanupWarnings(): CleanupWarning[] {
  return useSyncExternalStore(subscribeCleanupWarnings, cleanupWarningsSnapshot, cleanupWarningsSnapshot);
}

/// Rows a flush just wrote, as their own servers answered them.
export function onLanded(listener: (landed: Landed) => void): () => void {
  start();
  return landedRows.subscribe(listener);
}

export function onHeldEndRefused(listener: (error: string) => void): () => void {
  start();
  return refusedEnds.subscribe(listener);
}

const generationOf = (flag: HeldFlag): string | undefined => flag.end?.created ?? flag.created;

export function heldFlagFor(sessionId: string, created?: string): HeldFlag | undefined {
  const server = serverOfSession(sessionId);
  const matches = (flag: HeldFlag) => flag.sessionId === sessionId && flag.machine === server;
  return held.find((flag) => matches(flag) && generationOf(flag) === created)
    ?? held.find((flag) => matches(flag) && generationOf(flag) === undefined);
}

/// Holds `aside` (and `pinned`) for a session on `server`, which is down.
export async function holdFlags(
  server: ServerId,
  sessionId: string,
  created: string | undefined,
  flags: { aside: boolean; pinned?: boolean },
): Promise<void> {
  await invoke("hold_session_flags", { machine: server, sessionId, created, aside: flags.aside, pinned: flags.pinned ?? null }, LOCAL);
}

/// Holds a settle for a bot task on `server`, which is down, after its PR was
/// merged through GitHub from here: the work has landed, and only that server
/// can stop the task's child and remove its worktree.
export async function holdSettle(server: ServerId, sessionId: string, created: string, removeWorktree: boolean): Promise<void> {
  await invoke("hold_session_settle_generation", { machine: server, sessionId, created, removeWorktree }, LOCAL);
}

/// Keeps the end request on This Mac until the paired host can check its row.
export async function holdSessionEnd(server: ServerId, end: SessionEnd): Promise<"queued"> {
  await invoke("hold_session_end", { machine: server, ...end }, LOCAL);
  return "queued";
}

export type SessionFlagWrite = "committed" | "retired" | "committedCleanupUnverified" | "queued" | "failed";

/// Worktree follow-up requires both a committed Archive and verified shutdown.
export function afterFlagCommit(result: SessionFlagWrite, followUp: () => void): void {
  if (result === "committed") followUp();
}

export type SessionEnd = { sessionId: string; created: string; delete: boolean; request: string };

type SessionEndOutcome =
  | { status: "applied"; item: SessionIndexItem | null; cleanupWarning?: string }
  | { status: "refused"; message: string };

/// Uses the same receipt on the first write and each held retry.
export async function finishSessionEnd(
  server: ServerId,
  end: SessionEnd,
  flags: { pinned?: boolean; hidden?: boolean; aside?: boolean; stopAnyTurn?: boolean },
  checkout?: string,
): Promise<SessionEndOutcome | undefined> {
  const command = checkout === undefined ? "finish_held_session" : "archive_cloud_session";
  let outcome: SessionEndOutcome;
  try {
    outcome = await invoke(command, { ...end, ...flags, checkout, stopAnyTurn: flags.stopAnyTurn ?? false }, server);
  } catch (error) {
    if (String(error) === `unknown command ${command}`) return undefined;
    throw error;
  }
  if (outcome?.status === "refused") return outcome;
  if (outcome?.status !== "applied") throw new Error("Invalid response to the session archive request.");
  return { ...outcome, item: outcome.item === null ? null : qualifyRecord(outcome.item, server) as SessionIndexItem };
}

/// Drops a held flag before a newer write goes to its server. Answers once
/// any flush writing it has finished, so that write lands after it.
export async function unholdFlags(sessionId: string, created?: string): Promise<void> {
  const flag = heldFlagFor(sessionId, created);
  if (!flag) return;
  await invoke("unhold_session_flags", { sessionId, created: generationOf(flag), machine: flag.machine }, LOCAL);
}

/// Each session's flags written last from here, so a send's undo below never
/// lands over a choice the reader made while it was out.
const lastWrite = new Map<string, number>();

export const noteFlagWrite = (sessionId: string) => void lastWrite.set(sessionId, Date.now());

type Released = "held" | "landed" | "newer" | "gone";

/// A message reached a session that had a flag held when it went out: the
/// message brought it back, so the hold goes. A Set aside that a flush wrote
/// meanwhile may have landed after the message, so it is undone there —
/// unless the reader has set flags on the session since.
export async function settleAfterSend(was: HeldFlag, sentAt: number): Promise<void> {
  const created = generationOf(was);
  const released = await invoke<Released>("release_held_flag", {
    sessionId: was.sessionId, at: was.at, created, machine: was.machine,
  }, LOCAL);
  if (released !== "landed" || !was.aside || (lastWrite.get(was.sessionId) ?? 0) > sentAt) return;
  await invoke(created ? "set_held_session_aside" : "set_session_flags", {
    sessionId: was.sessionId, created, aside: false,
  }, was.machine);
}

/// `server` just connected: its held flags go now rather than on the timer.
export function flushHeld(server: ServerId): void {
  if (!held.some((h) => h.machine === server)) return;
  void invoke("flush_held_flags", { machine: server }, LOCAL).catch(() => {});
}

/// `items` with each held flag drawn over its row. Bringing one back restarts
/// the sidebar's three-day clock, which the server does with `modified`, so
/// the held time stands in for it until the flag lands.
export function overlayHeld(items: SessionIndexItem[], flags: HeldFlag[]): SessionIndexItem[] {
  if (!flags.length) return items;
  const key = (sessionId: string, created?: string) => JSON.stringify([sessionId, created]);
  const byTarget = new Map(flags.map((h) => [key(h.sessionId, generationOf(h)), h]));
  return items.flatMap((item) => {
    const h = byTarget.get(key(item.sessionId, item.created)) ?? byTarget.get(key(item.sessionId));
    if (!h || (!generationOf(h) && (h.archived !== undefined || h.removeWorktree))) return [item];
    if (h.end?.delete) return [];
    return [{
      ...item,
      aside: h.aside ?? item.aside,
      pinned: h.pinned ?? item.pinned,
      archived: h.archived ?? item.archived,
      modified: h.aside === false && Date.parse(h.at) > Date.parse(item.modified) ? h.at : item.modified,
    }];
  });
}
