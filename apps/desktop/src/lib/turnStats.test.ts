import { describe, expect, it } from "vitest";

import type { AgentEvent, Usage } from "@/types/events";
import { cacheHitPct, lastTurnStats, liveTurnStats, tokensPerSecond } from "@/lib/turnStats";

const usage = (over: Partial<Usage>): Usage => ({
  inputTokens: null,
  outputTokens: null,
  cachedInputTokens: null,
  cacheWriteTokens: null,
  reasoningTokens: null,
  totalTokens: null,
  costUsd: null,
  apiDurationMs: null,
  contextWindow: null,
  model: null,
  perModel: [],
  ...over,
});

const turn = (u: Usage, stopReason: string | null = null): AgentEvent =>
  ({
    payload: { type: "turn_completed", usage: u, durationMs: null, stopReason },
  }) as AgentEvent;

describe("cacheHitPct", () => {
  it("claude counts disjoint slices", () => {
    expect(
      cacheHitPct(
        "claude_code",
        usage({ inputTokens: 10, cachedInputTokens: 16016, cacheWriteTokens: 8779 }),
      ),
    ).toBe(65);
  });

  it("codex counts cached inside input", () => {
    expect(cacheHitPct("codex", usage({ inputTokens: 200, cachedInputTokens: 150 }))).toBe(75);
  });

  it("a reported zero is a reading, missing is not", () => {
    expect(cacheHitPct("codex", usage({ inputTokens: 200, cachedInputTokens: 0 }))).toBe(0);
    expect(cacheHitPct("codex", usage({ inputTokens: 200 }))).toBeNull();
    expect(cacheHitPct("pi", usage({ inputTokens: 0, cachedInputTokens: 0 }))).toBeNull();
  });
});

describe("tokensPerSecond", () => {
  it("divides by reported generation time", () => {
    const u = usage({ outputTokens: 820, apiDurationMs: 10_000 });
    expect(tokensPerSecond(u)).toBe(82);
  });

  it("never falls back to wall time", () => {
    expect(tokensPerSecond(usage({ outputTokens: 100 }))).toBeNull();
  });

  it("needs output and a positive duration", () => {
    expect(tokensPerSecond(usage({ outputTokens: 0, apiDurationMs: 1000 }))).toBeNull();
    expect(tokensPerSecond(usage({ outputTokens: 10 }))).toBeNull();
  });
});

describe("lastTurnStats", () => {
  it("a finished turn without a figure hides older readings", () => {
    const events = [
      turn(usage({ outputTokens: 50, apiDurationMs: 1000, inputTokens: 100, cachedInputTokens: 50 })),
      turn(usage({})),
    ];
    expect(lastTurnStats(events, "codex")).toBeNull();
  });

  it("a cancelled turn never replaces the last completed reading", () => {
    const events = [
      turn(usage({ outputTokens: 50, apiDurationMs: 1000, inputTokens: 100, cachedInputTokens: 50 })),
      turn(usage({ outputTokens: 999, apiDurationMs: 1000 }), "cancelled"),
    ];
    expect(lastTurnStats(events, "codex")).toEqual({ tps: 50, cachePct: 50, live: false });
  });

  it("the cache denominator follows the turn's own harness, not today's", () => {
    const ev = {
      ...turn(usage({ inputTokens: 10, cachedInputTokens: 16016, cacheWriteTokens: 8779 })),
      harness: "claude_code",
    } as AgentEvent;
    expect(lastTurnStats([ev], "codex")).toEqual({ tps: null, cachePct: 65, live: false });
  });

  it("is null with no usable turn", () => {
    expect(lastTurnStats([turn(usage({}))], "pi")).toBeNull();
    expect(lastTurnStats([], "pi")).toBeNull();
  });
});

describe("liveTurnStats", () => {
  const live = {
    output: 410,
    input: 100,
    cached: 90,
    cacheWrite: 0,
    apiMs: null,
  };

  it("shows cache without TPS while no generation time is reported", () => {
    expect(liveTurnStats(live, "codex")).toEqual({ tps: null, cachePct: 90, live: true });
  });

  it("is null when neither figure exists", () => {
    expect(liveTurnStats({ ...live, input: null, cached: null }, "codex")).toBeNull();
  });

  it("uses a reported API duration", () => {
    expect(liveTurnStats({ ...live, apiMs: 10_000 }, "codex")?.tps).toBe(41);
  });
});
