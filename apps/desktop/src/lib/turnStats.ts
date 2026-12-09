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
  /// Cumulative generation time where the harness sums one (pi, fx, opencode
  /// derive it server-side; Claude readers fall back to elapsed wall time).
  apiMs: number | null;
  /// Epoch ms of the first live reading this turn.
  since: number;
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

export function tokensPerSecond(
  u: { outputTokens?: number | null; apiDurationMs?: number | null },
  fallbackMs?: number | null,
): number | null {
  const ms = u.apiDurationMs ?? fallbackMs ?? null;
  if (!u.outputTokens || ms == null || ms <= 0) return null;
  return Math.round(u.outputTokens / (ms / 1000));
}

/// The newest finished turn's figures, read back out of the log like the
/// context gauge. A turn with usage but no computable figure of either kind
/// does not shadow an older turn's — it has nothing to say.
export function lastTurnStats(
  events: readonly { payload: { type: string; [key: string]: unknown } }[],
  harness: string,
): TurnStats | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const p = events[i].payload;
    if (p.type !== "turn_completed") continue;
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
    if (!u) continue;
    const durationMs = typeof p.durationMs === "number" ? p.durationMs : null;
    const result: TurnStats = {
      tps: tokensPerSecond(u, durationMs),
      cachePct: cacheHitPct(harness, u),
      live: false,
    };
    if (result.tps !== null || result.cachePct !== null) return result;
  }
  return null;
}

/// Live figures from accumulated usage updates. Elapsed-wall TPS needs a
/// second on the clock before it means anything, so a just-started call
/// shows cache only until then.
export function liveTurnStats(live: LiveUsage, harness: string, nowMs: number): TurnStats {
  const elapsed = nowMs - live.since;
  return {
    tps: tokensPerSecond(
      { outputTokens: live.output, apiDurationMs: live.apiMs },
      elapsed >= 1000 ? elapsed : null,
    ),
    cachePct: cacheHitPct(harness, {
      inputTokens: live.input,
      cachedInputTokens: live.cached,
      cacheWriteTokens: live.cacheWrite,
    }),
    live: true,
  };
}
