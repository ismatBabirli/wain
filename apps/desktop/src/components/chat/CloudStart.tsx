import { useEffect, useState } from "react";

import Spinner from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import { chatTime } from "@/lib/botTranscript";
import { duration, type CloudStart, type StartStep, type StepState } from "@/lib/cloud";
import type { BotStart, BotStartStep } from "@/lib/cloudBots";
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

const BOT_STEPS: BotStartStep[] = ["machine", "copy", "agent"];

/// A bot on Cloud's first chat while its machine starts (#258): what the
/// reader sent meanwhile, held until the agent starts, and the start's three
/// steps. A failed one says why, with Retry and Cancel.
export function BotStartChat({ start, onRetry, onCancel }: { start: BotStart; onRetry: () => void; onCancel: () => void }) {
  const now = useNow(!start.error);
  const at = BOT_STEPS.indexOf(start.step);
  const labels: Record<BotStartStep, string> = {
    machine: `Making ${start.name}'s machine`,
    copy: "Copying its instructions and memory",
    agent: `Starting ${AGENT_LABELS[start.harness]}`,
  };
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-4 px-6 pt-6 pb-6" data-bot-chat>
        <p className="self-center pt-2 text-[12px] text-muted-foreground/70">
          {chatTime(new Date(start.startedAt).toISOString())}
        </p>
        {start.held && (
          <div className="flex flex-col items-end gap-1.5">
            <div className="user-bubble max-w-[85%] rounded-xl bg-card px-3 py-2 whitespace-pre-wrap wrap-anywhere text-card-foreground shadow-(--shadow-card)">
              {start.held}
            </div>
            <SendsOnce harness={start.harness} />
          </div>
        )}
        <div className="flex flex-col gap-[14px]">
          <div className="flex min-w-[300px] flex-col gap-0.5 self-start rounded-xl px-[14px] py-2.5 shadow-[inset_0_0_0_1px_var(--border)]">
            {BOT_STEPS.map((step, i) => {
              const state: StepState =
                i < at ? "done" : i > at ? "waiting" : start.error ? "failed" : "running";
              const began = start.began[step];
              const ended = start.ended[step] ?? (state === "running" ? now : undefined);
              return (
                <Step
                  key={step}
                  state={state}
                  took={began !== undefined && ended !== undefined ? ended - began : null}
                  label={labels[step]}
                />
              );
            })}
          </div>
          {start.error && (
            <div className="flex items-center gap-2 py-0.5">
              <ErrorDot className="size-4" />
              <p className="min-w-0 text-tool text-foreground">Couldn't start: {start.error}</p>
              <Button size="xs" className="ml-1 h-[26px] px-2.5" onClick={onRetry}>
                Retry
              </Button>
              <Button size="xs" variant="ghost" className="h-[26px] px-2.5" onClick={onCancel}>
                Cancel
              </Button>
            </div>
          )}
        </div>
      </div>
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
