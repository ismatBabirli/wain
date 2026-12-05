import { useEffect, useState } from "react";

import Spinner from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import { duration, type CloudStart, type StartStep, type StepState } from "@/lib/cloud";
import { AGENT_LABELS } from "@/lib/model";
import { cn } from "@/lib/utils";
import type { Harness } from "@/types/events";

/// A Cloud task's start, in steps, under its waiting prompt (#256): the
/// machine made, the repo cloned, the agent started. A failed start crosses
/// its step out and says why below, with Retry sending the kept prompt.
export default function CloudStartCard({
  start,
  harness,
  onRetry,
}: {
  start: CloudStart;
  harness: Harness;
  onRetry: () => void;
}) {
  const steps: [StartStep, React.ReactNode][] = [
    ["machine", "Making the machine"],
    [
      "clone",
      <>
        Cloning <span className="font-mono">{start.repo}</span>
      </>,
    ],
    ["agent", `Starting ${AGENT_LABELS[harness]}`],
  ];
  return (
    <div className="flex flex-col gap-[14px]">
      <div className="flex min-w-[300px] flex-col gap-0.5 self-start rounded-xl px-[14px] py-2.5 shadow-[inset_0_0_0_1px_var(--border)]">
        {steps.map(([key, label]) => (
          <Step key={key} state={start.steps[key].state} took={start.steps[key].took} label={label} />
        ))}
      </div>
      {start.error && (
        <div className="flex items-center gap-2 py-0.5">
          <ErrorDot className="size-4" />
          <p className="min-w-0 text-tool text-foreground">Couldn't start: {start.error}</p>
          <Button size="xs" className="ml-1 h-[26px] px-2.5" onClick={onRetry}>
            Retry
          </Button>
        </div>
      )}
    </div>
  );
}

function Step({ state, took, label }: { state: StepState; took: number | null; label: React.ReactNode }) {
  return (
    <div className="flex h-[26px] shrink-0 items-center gap-2.5 text-ui">
      <StepMark state={state} />
      <span
        className={cn(
          "min-w-0 grow truncate",
          state === "running" || state === "failed" ? "font-medium text-foreground" : "text-muted-foreground",
        )}
      >
        {label}
      </span>
      {state === "done" && took !== null && (
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{duration(took / 1000)}</span>
      )}
    </div>
  );
}

function StepMark({ state }: { state: StepState }) {
  if (state === "running") return <Spinner className="size-3.5 shrink-0 text-foreground" />;
  return (
    <svg viewBox="0 0 24 24" className="size-3.5 shrink-0" aria-hidden>
      {state === "done" && (
        <path d="m5 12.5 4.5 4.5L19 7.5" fill="none" stroke="var(--color-accent-add)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      )}
      {state === "failed" && (
        <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" fill="none" stroke="var(--destructive)" strokeWidth="2.6" strokeLinecap="round" />
      )}
      {state === "waiting" && <circle cx="12" cy="12" r="8" fill="none" stroke="var(--border)" strokeWidth="2.2" />}
    </svg>
  );
}

/// The red dot with an exclamation the board's error lines carry.
export function ErrorDot({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={cn("shrink-0", className)} aria-hidden>
      <path fillRule="evenodd" d="M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm-1 5h2v6.2h-2Zm0 8h2v2h-2Z" fill="var(--destructive)" />
    </svg>
  );
}

/// "Sends once Claude Code starts", under a prompt waiting on its machine.
export function SendsOnce({ harness }: { harness: Harness }) {
  return (
    <span className="flex items-center gap-[5px] pr-1 text-xs text-muted-foreground">
      <svg viewBox="0 0 24 24" className="size-3 shrink-0" aria-hidden>
        <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2.2" />
        <path d="M12 7v5l3 2" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      Sends once {AGENT_LABELS[harness]} starts
    </span>
  );
}

/// Seconds since `since`, ticking once a second while `live`.
export function useNow(live: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);
  return now;
}
