import { useCallback, useEffect, useSyncExternalStore } from "react";
import { invoke, listen, LOCAL, type ServerId } from "@/lib/transport";

import { channel } from "@/lib/channel";
import { onFocusChange } from "@/lib/focus";
import type { AgentAvailability, Harness } from "@/types/events";

/// Which agents have a CLI behind them, per server.
///
/// A module store rather than per-hook state, for `useTheme`'s reason: the
/// picker and the composer's notice both read it, and two copies would let one
/// mark an agent unavailable while the other still offered to send to it.
///
/// Read once per server, then again where the answer may have moved (#54): a
/// reconnect, since the server may have restarted onto new CLIs; the agent
/// menu opening, since its red dots are what a reader who just installed one
/// looks at; and the window coming back while the composer says the agent it
/// is pointed at isn't installed, since that reader is likely off installing it.
const answers = new Map<ServerId, AgentAvailability[]>();
const inFlight = new Set<ServerId>();
const recheckedAt = new Map<ServerId, number>();
const changed = channel<void>();

/// Agents a composer is pointed at while they read missing, counted per
/// `server`/`harness` pair. Only these are rechecked when the window comes
/// back: most readers never install some agents, and rechecking all of them
/// on every return would spend a login shell each on agents nobody asked for.
const wanted = new Map<string, number>();
const wantKey = (server: ServerId, harness: Harness) => `${server}\n${harness}`;

/// Each recheck of a miss costs the server a login shell, so menu opens ask at
/// most this often.
const RECHECK_GAP = 15_000;

/// A window left this long is time enough to have run an installer; a quicker
/// flick between windows is not, and rechecks nothing.
const AWAY_LONG = 3_000;

let started = false;
function start() {
  if (started) return;
  started = true;
  let leftAt = 0;
  onFocusChange((focused) => {
    if (!focused) {
      leftAt = Date.now();
      return;
    }
    if (Date.now() - leftAt < AWAY_LONG) return;
    for (const [server, list] of answers) {
      recheck(server, list.filter((a) => !a.available && wanted.has(wantKey(server, a.harness))));
    }
  });
  void listen("live_state", ({ server }) => {
    if (answers.has(server)) rereadAgentAvailability(server);
  });
}

function settle(server: ServerId, ask: Promise<AgentAvailability[]>) {
  start();
  inFlight.add(server);
  ask
    .then((next) => {
      answers.set(server, next);
      changed.emit();
    })
    // Silent, and deliberately: this decides whether to *warn*, so a failed
    // read must leave every agent offerable rather than mark them all
    // missing. The send-time check still refuses, with the same sentence. A
    // remote server that was unreachable is asked again on the next mount.
    .catch(() => {})
    .finally(() => inFlight.delete(server));
}

function read(server: ServerId) {
  if (answers.has(server) || inFlight.has(server)) return;
  settle(server, invoke<AgentAvailability[]>("agent_availability", {}, server));
}

/// Has `server` look again for `agents`, then asks again. `recheck_agent`
/// rather than waiting out the server's own hold on a miss, which an older
/// server never lets go of.
function recheck(server: ServerId, agents: AgentAvailability[]) {
  if (!agents.length || inFlight.has(server)) return;
  settle(
    server,
    Promise.all(agents.map((a) => invoke("recheck_agent", { harness: a.harness }, server).catch(() => false))).then(() =>
      invoke<AgentAvailability[]>("agent_availability", {}, server),
    ),
  );
}

/// Asks again, keeping the old answer on screen until the new one lands.
export function rereadAgentAvailability(server: ServerId = LOCAL) {
  settle(server, invoke<AgentAvailability[]>("agent_availability", {}, server));
}

/// Has `server` look again for every agent it reads as missing, at most once
/// per [`RECHECK_GAP`]. For the agent menu opening.
export function recheckMissingAgents(server: ServerId = LOCAL) {
  if (Date.now() - (recheckedAt.get(server) ?? 0) < RECHECK_GAP) return;
  const missing = answers.get(server)?.filter((a) => !a.available) ?? [];
  if (!missing.length || inFlight.has(server)) return;
  recheckedAt.set(server, Date.now());
  recheck(server, missing);
}

/// Marks `harness` on `server` as one a composer is pointed at, so the window
/// coming back rechecks it. Returns the release.
export function wantAgent(server: ServerId, harness: Harness): () => void {
  const key = wantKey(server, harness);
  wanted.set(key, (wanted.get(key) ?? 0) + 1);
  return () => {
    const left = (wanted.get(key) ?? 1) - 1;
    if (left > 0) wanted.set(key, left);
    else wanted.delete(key);
  };
}

/// The agents on `server`, or `null` until the first read lands.
///
/// `null` is a resting state and not an error — the composer paints before the
/// read returns, so testing the list alone would flash a warning on an agent
/// that turns out to be installed.
export function useAgentAvailability(server: ServerId = LOCAL): AgentAvailability[] | null {
  const subscribe = useCallback(
    (listener: () => void) => {
      read(server);
      return changed.subscribe(listener);
    },
    [server],
  );
  const snapshot = () => answers.get(server) ?? null;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/// What to say about one agent, or `null` where there is nothing to say —
/// either it is installed, or nobody has answered yet. While it says something,
/// the window coming back rechecks that agent.
export function useMissingAgent(harness: Harness, server: ServerId = LOCAL): AgentAvailability | null {
  const all = useAgentAvailability(server);
  const found = all?.find((a) => a.harness === harness);
  const missing = found && !found.available ? found : null;
  const isMissing = missing !== null;
  useEffect(() => (isMissing ? wantAgent(server, harness) : undefined), [isMissing, server, harness]);
  return missing;
}
