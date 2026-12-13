import { describe, expect, it } from "vitest";

import { stripFor, tildePath } from "@/lib/terminalStrip";
import type { Term } from "@/lib/terminals";

const base: Term = {
  id: "t1",
  sessionId: "s1",
  number: 2,
  name: "Terminal 2",
  customName: false,
  openedBy: "user",
  cwd: "/Users/ismat/wain/fix-login",
  createdAt: "2026-12-05T10:00:00Z",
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
  background: false,
  server: "local",
};

describe("stripFor background runs", () => {
  const bg = { ...base, background: true, openedBy: "agent" as const };

  it("says read only on its machine while the agent runs something", () => {
    const t = { ...bg, command: { text: "pnpm test", by: "agent" as const, since: "x" } };
    expect(stripFor(t, "me", "Claude Code", "worker-ai")).toEqual({
      kind: "background",
      text: "Read only · on worker-ai",
      needsYou: false,
    });
  });

  it("says it closes when idle once nothing runs", () => {
    expect(stripFor(bg, "me", "Claude Code", "worker-ai")).toEqual({
      kind: "background",
      text: "Read only · still the agent's; it closes when idle",
      needsYou: false,
    });
  });

  it("words a password prompt by where the run is shown", () => {
    const t = { ...bg, needsYou: true, waiting: "password" as const, command: { text: "sudo apt install ffmpeg", by: "agent" as const, since: "x" } };
    expect(stripFor(t, "me", "Claude Code", "worker-ai", "panel")).toEqual({
      kind: "background",
      text: "Your password won't show",
      needsYou: true,
    });
    expect(stripFor(t, "me", "Claude Code", "worker-ai", "drawer")).toMatchObject({
      kind: "background",
      text: "Background terminal · on worker-ai · type your password; it won't show",
    });
  });
});

describe("stripFor", () => {
  it("names the place while nothing runs", () => {
    expect(stripFor(base, "me", "Claude Code", "This Mac")).toEqual({
      kind: "place",
      machine: "This Mac",
      path: "~/wain/fix-login",
      stop: false,
    });
  });

  it("says what the agent runs and offers Stop", () => {
    const t = { ...base, command: { text: "npm test", by: "agent" as const, since: "x" } };
    expect(stripFor(t, "me", "Claude Code", "This Mac")).toEqual({
      kind: "agent",
      text: "Claude Code is running",
      command: "npm test",
      stop: true,
    });
  });

  it("offers Stop beside the place for the reader's own command", () => {
    const t = { ...base, command: { text: "npm run dev", by: "user" as const, since: "x" } };
    expect(stripFor(t, "me", "Claude Code", "This Mac")).toMatchObject({ kind: "place", stop: true });
  });

  it("puts another device typing first, and never this window", () => {
    const t = { ...base, agent: { state: "typing" as const, command: null }, driver: { client: "phone", label: "Ismat's iPhone" } };
    expect(stripFor(t, "me", "Claude Code", "This Mac")).toEqual({ kind: "driver", label: "Ismat's iPhone" });
    expect(stripFor({ ...t, driver: { client: "me", label: "Mac" } }, "me", "Claude Code", "This Mac")).toMatchObject({
      text: "Claude Code is typing",
    });
  });

  it("says the agent waits on the reader's half-typed line", () => {
    const t = { ...base, agent: { state: "waiting_for_user" as const, command: "npm test" } };
    expect(stripFor(t, "me", "Codex", "worker-ai")).toMatchObject({ text: "Codex is waiting for you to finish typing" });
  });
});

describe("tildePath", () => {
  it("shortens a home directory on a Mac and on Linux, and nothing else", () => {
    expect(tildePath("/Users/ismat/x")).toBe("~/x");
    expect(tildePath("/home/dev")).toBe("~");
    expect(tildePath("/srv/home/dev")).toBe("/srv/home/dev");
  });
});
