import type { AgentEvent } from "@/types/events";

export type RestartCut = Extract<AgentEvent["payload"], { type: "restart_cut" }>;

const DAY_MS = 86_400_000;

/// What a server restart did to a session (#165), as its one muted line says
/// it. `machine` names a remote session's server, where the reader would not
/// otherwise know which one restarted; This Mac goes unnamed. A command sits
/// between backticks, for the line to set in mono. `null` for an outcome this
/// build cannot spell, which draws nothing.
export function restartLine(cut: RestartCut, machine: string | null, now = Date.now()): string | null {
  switch (cut.outcome) {
    case "resumed": {
      const after = machine ? `${machine} restarted` : cut.cause === "update" ? "an update" : "a restart";
      const n = cut.subagents.length;
      const stopped = n === 0 ? "" : ` · ${n} ${n === 1 ? "subagent was" : "subagents were"} stopped`;
      return `Resumed after ${after}${stopped}`;
    }
    case "cut_again":
      return "Cut off by a restart again. Not resumed, to avoid a loop.";
    case "stopped":
      if (cut.cause === "quit") return "Stopped when Wain quit completely.";
      if (cut.cause === "sandbox_stop") return "Stopped when its sandbox shut down on its timer.";
      return "Stopped by `wain server stop`.";
    case "too_old": {
      const days = cut.at ? Math.floor((now - Date.parse(cut.at)) / DAY_MS) : NaN;
      return days >= 1
        ? `Not resumed: a restart cut this off ${days} ${days === 1 ? "day" : "days"} ago.`
        : "Not resumed: a restart cut this off over a day ago.";
    }
    case "crash_loop":
      return "Not resumed: the server restarted 3 times in 15 minutes.";
    default:
      return null;
  }
}
