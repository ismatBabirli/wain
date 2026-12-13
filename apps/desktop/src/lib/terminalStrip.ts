import type { Term } from "@/lib/terminals";

/// What the strip over a terminal says, and whether it offers Stop.
/// `background` is an agent run shown in Background terminals (#425): its
/// strip says read-only (or that a password won't show) and offers Take over
/// instead of Stop.
export type Strip =
  | { kind: "place"; machine: string; path: string; stop: boolean }
  | { kind: "agent"; text: string; command: string | null; stop: boolean }
  | { kind: "driver"; label: string }
  | { kind: "background"; text: string; needsYou: boolean };

/// Where a background run is shown: the panel's box, the drawer, or — after
/// a takeover the pane has not moved yet — its tab. Only the needs-you words
/// differ: the drawer says whose terminal and machine, the panel only that
/// the password won't show.
export type StripContext = "panel" | "drawer" | "tab";

/// `~` for the home directory, as a prompt draws it.
export const tildePath = (path: string): string => path.replace(/^(\/Users\/[^/]+|\/home\/[^/]+|\/root)(?=\/|$)/, "~");

/// The strip for `t`: who is acting in it, in the order a reader needs to
/// know it — another device typing, then the agent, then the place itself.
/// `me` is this window's client id, `agent` the session's agent by name.
export function stripFor(t: Term, me: string, agent: string, machine: string, context: StripContext = "tab"): Strip {
  const running = !!t.command && !t.ended;
  if (t.driver && t.driver.client !== me && t.driver.label) return { kind: "driver", label: t.driver.label };
  if (t.background) {
    if (t.needsYou) {
      return {
        kind: "background",
        text: context === "drawer" ? `Background terminal · on ${machine} · type your password; it won't show` : "Your password won't show",
        needsYou: true,
      };
    }
    if (running) return { kind: "background", text: `Read only · on ${machine}`, needsYou: false };
    return { kind: "background", text: "Read only · still the agent's; it closes when idle", needsYou: false };
  }
  if (t.agent?.state === "typing") return { kind: "agent", text: `${agent} is typing`, command: null, stop: false };
  if (t.agent?.state === "waiting_for_user") {
    return { kind: "agent", text: `${agent} is waiting for you to finish typing`, command: null, stop: false };
  }
  if (running && t.command!.by === "agent") {
    return { kind: "agent", text: `${agent} is running`, command: t.command!.text, stop: true };
  }
  return { kind: "place", machine, path: tildePath(t.cwd), stop: running };
}
