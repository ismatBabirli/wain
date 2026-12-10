/// Tokens/sec and prompt-cache hit rate for the composer row (#424).
///
/// Cache denominators differ by harness, and getting them backwards is
/// invisible: Codex, fx and grok report cached tokens as a subset of input,
/// while Claude Code, pi and OpenCode report input, cache-read and
/// cache-write as disjoint slices of one prompt. A reported 0% cached is a
/// real reading; only a missing field hides the metric.

export type TurnStats = {
  tps: number | null;
  cachePct: number | null;
  live: boolean;
};

/// What a live turn has reported so far, accumulated in useSessions.
export type LiveUsage = {
  output: number;
  input: number | null;
  cached: number | null;
  cacheWrite: number | null;
  /// Cumulative generation time where the harness sums one (pi, Grok derive
  /// it server-side). Null hides live TPS rather than decaying on wall time
  /// through tool calls and retry backoff.
  apiMs: number | null;
};

const SUBSET_CACHE_HARNESSES = new Set(["codex", "fx", "grok"]);

export function cacheHitPct(
  harness: string,
  u: {
    inputTokens?: number | null;
    cachedInputTokens?: number | null;
    cacheWriteTokens?: number | null;
  },
): number | null {
  if (u.cachedInputTokens == null) return null;
  let denom: number;
  if (SUBSET_CACHE_HARNESSES.has(harness)) {
    denom = u.inputTokens ?? 0;
  } else {
    denom = (u.inputTokens ?? 0) + u.cachedInputTokens + (u.cacheWriteTokens ?? 0);
  }
  if (denom <= 0) return null;
  return Math.round((u.cachedInputTokens / denom) * 100);
}

/// Output over generation time only. Wall time includes tool execution and
/// retry backoff, so falling back to it misstates speed and decays live
/// while a tool runs (#424 review).
export function tokensPerSecond(u: {
  outputTokens?: number | null;
  apiDurationMs?: number | null;
}): number | null {
  const ms = u.apiDurationMs ?? null;
  if (!u.outputTokens || ms == null || ms <= 0) return null;
  return Math.round(u.outputTokens / (ms / 1000));
}

const CANCELLED_STOP = /^(cancelled|canceled|interrupted|aborted)/i;

/// The newest finished turn's figures, read back out of the log like the
/// context gauge. Cancelled turns are transparent — a stopped turn's partial
/// counts never replace the last completed reading — but a completed turn
/// without a figure ends the scan: showing an older turn as "Last turn"
/// would lie. The cache denominator follows the harness that ran that turn
/// (the event envelope), not the session's current one.
export function lastTurnStats(
  events: readonly {
    harness?: string;
    payload: { type: string; [key: string]: unknown };
  }[],
  fallbackHarness = "",
): TurnStats | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    const p = ev.payload;
    if (p.type !== "turn_completed") continue;
    if (typeof p.stopReason === "string" && CANCELLED_STOP.test(p.stopReason)) continue;
    const u = p.usage as
      | {
          inputTokens?: number | null;
          outputTokens?: number | null;
          cachedInputTokens?: number | null;
          cacheWriteTokens?: number | null;
          apiDurationMs?: number | null;
        }
      | null
      | undefined;
    if (!u) return null;
    const result: TurnStats = {
      tps: tokensPerSecond(u),
      cachePct: cacheHitPct(ev.harness ?? fallbackHarness, u),
      live: false,
    };
    return result.tps !== null || result.cachePct !== null ? result : null;
  }
  return null;
}

/// Live figures from accumulated usage updates. Null when neither figure
/// exists yet, so the row never draws a bare live dot.
export function liveTurnStats(live: LiveUsage, harness: string): TurnStats | null {
  const result: TurnStats = {
    tps: tokensPerSecond({ outputTokens: live.output, apiDurationMs: live.apiMs }),
    cachePct: cacheHitPct(harness, {
      inputTokens: live.input,
      cachedInputTokens: live.cached,
      cacheWriteTokens: live.cacheWrite,
    }),
    live: true,
  };
  return result.tps !== null || result.cachePct !== null ? result : null;
}
