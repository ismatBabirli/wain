import { describe, expect, it } from "vitest";

import {
  backgroundRowStatus,
  backgroundSummary,
  backgroundTerminals,
  userTerminals,
} from "@/lib/backgroundTerminals";
import type { Term } from "@/lib/terminals";

const base: Term = {
  id: "t1",
  sessionId: "s1",
  number: 1,
  name: "Terminal",
  customName: false,
  openedBy: "agent",
  cwd: "/tmp",
  createdAt: "2026-12-13T09:00:00Z",
  kept: false,
  ended: null,
  command: null,
  lastCommand: null,
  lastExit: null,
  ports: [],
  waiting: null,
  needsYou: false,
  agent: null,
  stopPending: false,
  cols: 80,
  rows: 24,
  driver: null,
  end: 0,
  integrated: true,
  private: false,
  background: true,
  server: "local",
};

const running = { ...base, command: { text: "pnpm test src/linear", by: "agent" as const, since: "2026-12-13T09:00:00Z" } };
const needsYou = { ...running, needsYou: true, waiting: "password" as const };

describe("classification", () => {
  it("splits background runs from the reader's own terminals", () => {
    const own = { ...base, id: "t2", background: false };
    expect(backgroundTerminals([base, own]).map((t) => t.id)).toEqual(["t1"]);
    expect(userTerminals([base, own]).map((t) => t.id)).toEqual(["t2"]);
  });
});

describe("backgroundSummary", () => {
  it("names a run that needs the reader first, in the needs tone", () => {
    expect(backgroundSummary([running, needsYou])).toEqual({ text: "1 needs you", tone: "needs" });
  });

  it("counts running runs, and never the reader's own terminals", () => {
    const own = { ...running, id: "t2", background: false };
    expect(backgroundSummary([running, own, { ...running, id: "t3" }])).toEqual({ text: "2 running", tone: "running" });
  });

  it("reads a disconnected server's runs as waiting, not running", () => {
    expect(backgroundSummary([{ ...running, server: "worker-ai" }])).toEqual({
      text: "1 waiting · offline",
      tone: "idle",
    });
  });

  it("falls back to finished, then nothing running", () => {
    expect(backgroundSummary([{ ...base, lastCommand: "pnpm test", lastExit: 0 }])).toEqual({
      text: "1 finished",
      tone: "idle",
    });
    expect(backgroundSummary([{ ...base, background: false }])).toEqual({ text: "Nothing running", tone: "idle" });
    expect(backgroundSummary([])).toEqual({ text: "Nothing running", tone: "idle" });
  });
});

describe("backgroundRowStatus", () => {
  it("words each state the boards draw", () => {
    expect(backgroundRowStatus(needsYou)).toEqual({ text: "Needs you", tone: "needs" });
    expect(backgroundRowStatus(running).text).toBe("Running");
    expect(backgroundRowStatus({ ...running, server: "worker-ai" }).text).toBe("Waiting · offline");
    expect(backgroundRowStatus({ ...base, lastCommand: "pnpm test", lastExit: 0 }).text).toBe("Passed");
    expect(backgroundRowStatus({ ...base, lastCommand: "pnpm test", lastExit: 1 }).text).toBe("Finished · clears soon");
    expect(backgroundRowStatus(base).text).toBe("Idle");
  });
});
