import { serverConnected } from "@/lib/servers";
import { failed, type Term } from "@/lib/terminals";

/// The agent's routine runs (#425): hidden behind Background terminals, out
/// of the reader's tabs, drawer items and counts until taken over.
export const backgroundTerminals = (terms: readonly Term[]): Term[] => terms.filter((t) => t.background);

/// The reader's own terminals: everything shown as a tab or a drawer item.
export const userTerminals = (terms: readonly Term[]): Term[] => terms.filter((t) => !t.background);

export type BackgroundSummary = { text: string; tone: "needs" | "running" | "idle" };

/// The section header's count, in the order a reader needs it: one that
/// needs them first, then what runs, then what waits on a machine that is
/// offline, then what finished. A disconnected server cannot say running,
/// so its runs read as waiting.
export function backgroundSummary(terms: readonly Term[]): BackgroundSummary {
  const list = backgroundTerminals(terms);
  const needs = list.filter((t) => t.needsYou).length;
  if (needs > 0) return { text: needs === 1 ? "1 needs you" : `${needs} needs you`, tone: "needs" };
  const running = list.filter((t) => t.command && !t.ended && serverConnected(t.server)).length;
  if (running > 0) return { text: running === 1 ? "1 running" : `${running} running`, tone: "running" };
  const waiting = list.filter((t) => !t.ended && !serverConnected(t.server)).length;
  if (waiting > 0) return { text: waiting === 1 ? "1 waiting · offline" : `${waiting} waiting · offline`, tone: "idle" };
  const finished = list.filter((t) => !t.command).length;
  if (finished > 0) return { text: finished === 1 ? "1 finished" : `${finished} finished`, tone: "idle" };
  return { text: "Nothing running", tone: "idle" };
}

export type BackgroundRowStatus = { text: string; tone: "needs" | "plain" };

/// One run row's trailing word: "Needs you" in the attention colour, else
/// running, passed, or finished and clearing soon.
export function backgroundRowStatus(t: Term): BackgroundRowStatus {
  if (t.needsYou) return { text: "Needs you", tone: "needs" };
  if (!t.ended && t.command && serverConnected(t.server)) return { text: "Running", tone: "plain" };
  if (!t.ended && t.command) return { text: "Waiting · offline", tone: "plain" };
  if (!t.ended && !t.command && t.lastExit === 0) return { text: "Passed", tone: "plain" };
  if (!t.ended && !t.command && t.lastCommand == null) return { text: "Idle", tone: "plain" };
  return { text: "Finished · clears soon", tone: "plain" };
}

/// Whether a finished run's exit failed — its row draws the mark, not a tick.
export const backgroundFailed = failed;
