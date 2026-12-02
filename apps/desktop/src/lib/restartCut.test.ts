import { describe, expect, it } from "vitest";

import { restartLine, type RestartCut } from "@/lib/restartCut";

const cut = (over: Partial<RestartCut>): RestartCut => ({
  type: "restart_cut",
  outcome: "resumed",
  cause: "restart",
  subagents: [],
  ...over,
});

describe("restartLine", () => {
  it("says what resumed, after what, and the subagents it lost", () => {
    expect(restartLine(cut({}), null)).toBe("Resumed after a restart");
    expect(restartLine(cut({ cause: "update" }), null)).toBe("Resumed after an update");
    expect(restartLine(cut({ cause: "crash", subagents: ["a"] }), null)).toBe("Resumed after a restart · 1 subagent was stopped");
    expect(restartLine(cut({ subagents: ["a", "b"] }), "worker-ai")).toBe(
      "Resumed after worker-ai restarted · 2 subagents were stopped",
    );
  });

  it("says why it did not resume", () => {
    expect(restartLine(cut({ outcome: "cut_again" }), null)).toBe("Cut off by a restart again. Not resumed, to avoid a loop.");
    expect(restartLine(cut({ outcome: "stopped", cause: "quit" }), null)).toBe("Stopped when Wain quit completely.");
    expect(restartLine(cut({ outcome: "stopped", cause: "server_stop" }), null)).toBe("Stopped by `wain server stop`.");
    expect(restartLine(cut({ outcome: "crash_loop" }), null)).toBe("Not resumed: the server restarted 3 times in 15 minutes.");
  });

  it("counts a cut too old to resume in days, or says over a day without its time", () => {
    const now = Date.parse("2026-12-05T14:00:00Z");
    expect(restartLine(cut({ outcome: "too_old", at: "2026-12-02T13:00:00Z" }), null, now)).toBe(
      "Not resumed: a restart cut this off 3 days ago.",
    );
    expect(restartLine(cut({ outcome: "too_old" }), null, now)).toBe("Not resumed: a restart cut this off over a day ago.");
  });

  it("draws nothing for an outcome a newer server sends", () => {
    expect(restartLine(cut({ outcome: "later" as RestartCut["outcome"] }), null)).toBeNull();
  });
});
