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
    fake.calls.push(args?.harness ? `${cmd} ${args.harness}` : cmd);
    if (cmd !== "agent_availability") return Promise.resolve(false);
    const row = (harness: string, available: boolean) => ({ harness, available }) as AgentAvailability;
    return Promise.resolve([row("claude_code", true), row("grok", false)]);
  },
}));

vi.mock("@/lib/focus", () => ({
  onFocusChange: (fn: (focused: boolean) => void) => {
    fake.focus = fn;
    return () => {};
  },
}));

import { recheckMissingAgents, rereadAgentAvailability } from "./useAgentAvailability";

const settled = () => new Promise((resolve) => setImmediate(resolve));
const rechecks = () => fake.calls.filter((c) => c === "recheck_agent grok").length;
const at = (ms: number) => vi.setSystemTime(new Date(1_000_000 + ms));

describe("recheckMissingAgents", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(0);
  });
  afterEach(() => vi.useRealTimers());

  // The reader opens the agent menu, sees the red dot, installs in Terminal
  // and comes back inside the gap that menu open started.
  it("rechecks a window coming back from long enough to install, gap or not", async () => {
    rereadAgentAvailability("local");
    await settled();

    recheckMissingAgents("local");
    await settled();
    expect(rechecks()).toBe(1);

    at(1_000);
    fake.focus(false);
    at(2_000);
    fake.focus(true);
    await settled();
    expect(rechecks()).toBe(1);

    at(3_000);
    fake.focus(false);
    at(10_000);
    fake.focus(true);
    await settled();
    expect(rechecks()).toBe(2);

    at(11_000);
    recheckMissingAgents("local");
    await settled();
    expect(rechecks()).toBe(2);
  });
});
