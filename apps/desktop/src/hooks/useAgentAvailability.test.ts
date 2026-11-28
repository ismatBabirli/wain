import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentAvailability } from "@/types/events";

// Tauri and the window's focus don't exist here. Both are faked so the store's
// own timing rules are what runs.
const fake = vi.hoisted(() => ({
  calls: [] as string[],
  focus: (_focused: boolean) => {},
}));

vi.mock("@/lib/transport", () => ({
  LOCAL: "local",
  listen: () => Promise.resolve(() => {}),
  invoke: (cmd: string, args: { harness?: string }) => {
    if (cmd === "recheck_agent") fake.calls.push(args.harness!);
    if (cmd !== "agent_availability") return Promise.resolve(false);
    const row = (harness: string, available: boolean) => ({ harness, available }) as AgentAvailability;
    return Promise.resolve([row("claude_code", true), row("codex", false), row("grok", false)]);
  },
}));

vi.mock("@/lib/focus", () => ({
  onFocusChange: (fn: (focused: boolean) => void) => {
    fake.focus = fn;
    return () => {};
  },
}));

import { recheckMissingAgents, rereadAgentAvailability, wantAgent } from "./useAgentAvailability";

const settled = () => new Promise((resolve) => setImmediate(resolve));
const at = (ms: number) => vi.setSystemTime(new Date(1_000_000 + ms));

/// Leaves the window at `from` and comes back at `to`, then lets the recheck land.
async function away(from: number, to: number) {
  at(from);
  fake.focus(false);
  at(to);
  fake.focus(true);
  await settled();
}

describe("rechecking agents that read missing", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(0);
    fake.calls = [];
    rereadAgentAvailability("local");
    await settled();
  });
  afterEach(() => vi.useRealTimers());

  // Most readers never install some agents, so a return must not spend a
  // login shell on each of them.
  it("rechecks nothing on a return while no composer wants a missing agent", async () => {
    await away(1_000, 60_000);
    expect(fake.calls).toEqual([]);
  });

  // The reader picks grok, is told it isn't installed, installs it in
  // Terminal and comes back. A quick flick between windows is not that.
  it("rechecks the wanted agent alone on a return long enough to install", async () => {
    const release = wantAgent("local", "grok");

    await away(61_000, 62_000);
    expect(fake.calls).toEqual([]);

    await away(63_000, 70_000);
    expect(fake.calls).toEqual(["grok"]);

    release();
    await away(71_000, 90_000);
    expect(fake.calls).toEqual(["grok"]);
  });

  // The menu's red dots cover every agent, and opening it twice in a row
  // asks once.
  it("rechecks every missing agent on a menu open, once per gap", async () => {
    at(100_000);
    recheckMissingAgents("local");
    await settled();
    expect(fake.calls).toEqual(["codex", "grok"]);

    at(110_000);
    recheckMissingAgents("local");
    await settled();
    expect(fake.calls).toEqual(["codex", "grok"]);
  });
});
