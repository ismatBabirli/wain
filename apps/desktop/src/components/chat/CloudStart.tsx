import { X } from "lucide-react";
import { useEffect, useState } from "react";

import { ApiKeyDialog } from "@/components/settings/CloudAccounts";
import Spinner from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { declineSignIn, duration, startSignIn, type CloudStart, type StartStep, type StepState } from "@/lib/cloud";
import { accountOf, loadCloudAccounts, SIGN_IN_NAME, type CloudAccount } from "@/lib/cloudAccounts";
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
      {start.signIn === "declined" ? (
        <NotSignedIn name={SIGN_IN_NAME[harness] ?? AGENT_LABELS[harness]} />
      ) : (
        start.signIn && <SignInCard start={start} harness={harness} onKeySaved={onRetry} />
      )}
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

const SIGN_IN_ICON = "M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3";

/// Sign in to Claude (or Codex), under a Cloud task's held prompt (#257):
/// the agent on its machine has no key and isn't signed in. Sign in runs the
/// agent's own login in the task's Terminal tab; Use an API key adds one to
/// the Vault; × leaves the prompt waiting. Drawn to "Cloud 4 · Agent sign-in"
/// in Paper ("Wain — Design System" › Desktop).
function SignInCard({ start, harness, onKeySaved }: { start: CloudStart; harness: Harness; onKeySaved: () => void }) {
  const name = SIGN_IN_NAME[harness] ?? AGENT_LABELS[harness];
  const [adding, setAdding] = useState<CloudAccount | null>(null);
  const [error, setError] = useState<string | null>(null);
  const useKey = () => {
    setError(null);
    loadCloudAccounts()
      .then((list) => {
        const account = accountOf(list, harness);
        if (account) setAdding(account);
      })
      .catch((e) => setError(String(e)));
  };
  const said = start.signInError ?? error;
  return (
    <div className="flex w-[512px] max-w-full flex-col gap-[18px] self-start rounded-2xl bg-card px-[15px] pt-[13px] pb-[15px] shadow-[inset_0_0_0_1px_var(--border)]">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-start gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-1.5">
            <SignInGlyph className="mt-0.5 size-4 text-foreground" />
            <h3 className="text-code leading-5 font-medium text-foreground">Sign in to {name}</h3>
          </div>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="Don't sign in"
                onClick={() => declineSignIn(start.sessionId)}
                className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-(--fill-soft,var(--muted)) hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                <X className="size-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent>Don't sign in</TooltipContent>
          </Tooltip>
        </div>
        <p className="text-code leading-5 text-muted-foreground">
          {AGENT_LABELS[harness]} on this Cloud machine needs you to sign in. Your sign-in stays on this machine. Wain never sees
          or keeps it.
        </p>
        {harness === "codex" && (
          <div className="mt-0.5 flex items-start gap-1.5 rounded-lg bg-surface-raised px-2.5 py-2 text-code leading-5 text-foreground">
            <svg viewBox="0 0 24 24" className="mt-[3px] size-3.5 shrink-0" aria-hidden>
              <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2" />
              <path d="M12 11v5M12 7.5v.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
            First turn on device code sign-in in ChatGPT's settings.
          </div>
        )}
        {said && <p className="text-code leading-5 text-destructive">{said}</p>}
      </div>
      <div className="flex items-center gap-2">
        <Button onClick={() => void startSignIn(start.sessionId)} disabled={!start.placed}>
          <SignInGlyph className="size-4" />
          Sign in with {harness === "codex" ? "ChatGPT" : name}
        </Button>
        <Button variant="outline" onClick={useKey}>
          Use an API key
        </Button>
      </div>
      {adding && <ApiKeyDialog account={adding} onClose={() => setAdding(null)} onSaved={onKeySaved} />}
    </div>
  );
}

/// What a declined card leaves: the prompt still waits, and says so above.
function NotSignedIn({ name }: { name: string }) {
  return (
    <div className="flex min-h-[22px] items-center gap-1.5 self-start px-0.5 text-ui leading-5 text-muted-foreground">
      <svg viewBox="0 0 24 24" className="size-3.5 shrink-0" aria-hidden>
        <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2" />
        <path d="m9 9 6 6M15 9l-6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
      Not signed in to {name}
    </div>
  );
}

/// "Signed in to Claude · kept on this machine", where a Cloud task's agent
/// was signed in for its first prompt (#257).
export function SignedInLine({ harness }: { harness: Harness }) {
  return (
    <div className="flex min-h-[22px] items-center gap-1.5 self-start px-0.5 text-ui leading-5 text-muted-foreground">
      <SignInGlyph className="size-3.5" />
      Signed in to {SIGN_IN_NAME[harness] ?? AGENT_LABELS[harness]} · kept on this machine
    </div>
  );
}

function SignInGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={cn("shrink-0", className)} aria-hidden>
      <path d={SIGN_IN_ICON} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/// "Sends once Claude Code starts", under a prompt waiting on its machine,
/// or "Sends once you sign in to Claude" while its agent waits on a sign-in.
export function SendsOnce({ harness, signIn = false }: { harness: Harness; signIn?: boolean }) {
  return (
    <span className="flex items-center gap-[5px] pr-1 text-xs text-muted-foreground">
      <svg viewBox="0 0 24 24" className="size-3 shrink-0" aria-hidden>
        <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2.2" />
        <path d="M12 7v5l3 2" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {signIn ? `Sends once you sign in to ${SIGN_IN_NAME[harness] ?? AGENT_LABELS[harness]}` : `Sends once ${AGENT_LABELS[harness]} starts`}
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
