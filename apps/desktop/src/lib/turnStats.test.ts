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

const turn = (u: Usage, durationMs: number | null = null): AgentEvent =>
  ({
    payload: { type: "turn_completed", usage: u, durationMs },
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
  it("prefers API time over wall duration", () => {
    const u = usage({ outputTokens: 820, apiDurationMs: 10_000 });
    expect(tokensPerSecond(u, 40_000)).toBe(82);
  });

  it("falls back to wall duration for old logs", () => {
    expect(tokensPerSecond(usage({ outputTokens: 100 }), 2_000)).toBe(50);
  });

  it("needs output and a positive duration", () => {
    expect(tokensPerSecond(usage({ outputTokens: 0, apiDurationMs: 1000 }), null)).toBeNull();
    expect(tokensPerSecond(usage({ outputTokens: 10 }), null)).toBeNull();
  });
});

describe("lastTurnStats", () => {
  it("reads the newest turn with a figure", () => {
    const events = [
      turn(usage({ outputTokens: 50, apiDurationMs: 1000, inputTokens: 100, cachedInputTokens: 50 })),
      turn(usage({})),
    ];
    expect(lastTurnStats(events, "codex")).toEqual({ tps: 50, cachePct: 50, live: false });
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
    since: 0,
  };

  it("uses elapsed wall time when no API figure rides along", () => {
    expect(liveTurnStats(live, "codex", 5_000)).toEqual({ tps: 82, cachePct: 90, live: true });
  });

  it("holds TPS until a second has elapsed", () => {
    expect(liveTurnStats(live, "codex", 500)).toEqual({ tps: null, cachePct: 90, live: true });
  });

  it("prefers a reported API duration", () => {
    expect(liveTurnStats({ ...live, apiMs: 10_000 }, "codex", 60_000)?.tps).toBe(41);
  });
});
