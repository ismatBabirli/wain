import { useEffect, useState } from "react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { liveTurnStats, type LiveUsage, type TurnStats as TurnStatsData } from "@/lib/turnStats";

/// What the composer row draws: a settled last-turn reading, or the running
/// turn's accumulated usage to recompute from (elapsed-time TPS must tick
/// between updates, so the live object travels with its harness).
export type TurnStatsView =
  | { settled: TurnStatsData }
  | { live: LiveUsage; harness: string };

/// Generation speed and prompt-cache hit rate left of the context meter
/// (#424). Nothing draws without a figure behind it.
export default function TurnStats({ view }: { view: TurnStatsView | null }) {
  const [, setTick] = useState(0);
  const live = view && "live" in view ? view.live : null;
  useEffect(() => {
    if (!live || live.apiMs != null) return;
    const id = setInterval(() => setTick((t) => t + 1), 500);
    return () => clearInterval(id);
  }, [live]);

  if (!view) return null;
  const stats = "live" in view ? liveTurnStats(view.live, view.harness, Date.now()) : view.settled;
  if (!stats) return null;

  const words = [
    stats.live ? null : "Last turn",
    stats.tps != null ? `${stats.tps} tokens per second` : null,
    stats.cachePct != null ? `${stats.cachePct} percent of input tokens served from cache` : null,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          tabIndex={0}
          role="img"
          aria-label={words}
          className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums focus:outline-none"
        >
          {stats.live && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-accent-add" />}
          {!stats.live && <span aria-hidden>Last turn ·</span>}
          {stats.tps != null && <span className="font-medium text-foreground">{stats.tps} tok/s</span>}
          {stats.tps != null && stats.cachePct != null && <span aria-hidden>·</span>}
          {stats.cachePct != null && <span className="font-medium text-foreground">{stats.cachePct}% cached</span>}
        </span>
      </TooltipTrigger>
      <TooltipContent>{words}</TooltipContent>
    </Tooltip>
  );
}
