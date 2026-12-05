import type { Term } from "@/lib/terminals";

/// What the strip over a terminal says, and whether it offers Stop.
export type Strip =
  | { kind: "place"; machine: string; path: string; stop: boolean }
  | { kind: "agent"; text: string; command: string | null; stop: boolean }
  | { kind: "driver"; label: string };

/// `~` for the home directory, as a prompt draws it.
export const tildePath = (path: string): string => path.replace(/^(\/Users\/[^/]+|\/home\/[^/]+|\/root)(?=\/|$)/, "~");

/// The strip for `t`: who is acting in it, in the order a reader needs to
/// know it — another device typing, then the agent, then the place itself.
/// `me` is this window's client id, `agent` the session's agent by name.
export function stripFor(t: Term, me: string, agent: string, machine: string): Strip {
  const running = !!t.command && !t.ended;
  if (t.driver && t.driver.client !== me && t.driver.label) return { kind: "driver", label: t.driver.label };
  if (t.agent?.state === "typing") return { kind: "agent", text: `${agent} is typing`, command: null, stop: false };
  if (t.agent?.state === "waiting_for_user") {
    return { kind: "agent", text: `${agent} is waiting for you to finish typing`, command: null, stop: false };
  }
  if (running && t.command!.by === "agent") {
    return { kind: "agent", text: `${agent} is running`, command: t.command!.text, stop: true };
  }
  return { kind: "place", machine, path: tildePath(t.cwd), stop: running };
}
