import { openUrl } from "@tauri-apps/plugin-opener";
import { X } from "lucide-react";
import { useEffect, useState } from "react";


import { ApiKeyDialog } from "@/components/settings/CloudAccounts";
import Spinner from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useSecretParties } from "@/hooks/useSecretParties";
import { trackFeature } from "@/lib/analytics";
import { chatTime } from "@/lib/botTranscript";
import { declineSignIn, duration, startSignIn, type CloudStart, type StartStep, type StepState } from "@/lib/cloud";
import type { BotStart, BotStartStep } from "@/lib/cloudBots";
import { accountOf, loadCloudAccounts, SIGN_IN_NAME, type CloudAccount } from "@/lib/cloudAccounts";
import { AGENT_LABELS } from "@/lib/model";
import { isModClick } from "@/lib/platform";
import { useServers } from "@/lib/servers";
import { setPlace } from "@/lib/terminalUi";
import { adoptTerminal } from "@/lib/terminals";
import { invoke, LOCAL, serverOfSession, type ServerId } from "@/lib/transport";
import { cn } from "@/lib/utils";
import type { Harness, SecretTask, TerminalInfo } from "@/types/events";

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
        start.signIn && <SignInCard start={start} harness={harness} onReady={onRetry} />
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

const SIGN_IN_ICON = "M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3";

/// Sign in to Claude (or Codex), under a Cloud task's held prompt (#257):
/// the agent on its machine has no key and isn't signed in. Sign in runs the
/// agent's own login in the task's Terminal tab; Use an API key adds one to
/// the Vault; × leaves the prompt waiting. Drawn to "Cloud 4 · Agent sign-in"
/// in Paper ("Wain — Design System" › Desktop).
function SignInCard({ start, harness, onReady }: { start: CloudStart; harness: Harness; onReady: () => void }) {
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
        {harness === "codex" && <DeviceCodeNote />}
        {said && <p className="text-code leading-5 text-destructive">{said}</p>}
      </div>
      <div className="flex items-center gap-2">
        <Button onClick={() => void startSignIn(start.sessionId, onReady)} disabled={!start.placed}>
          <SignInGlyph className="size-4" />
          Sign in with {harness === "codex" ? "ChatGPT" : name}
        </Button>
        <Button variant="outline" onClick={useKey}>
          Use an API key
        </Button>
      </div>
      {adding && <ApiKeyDialog account={adding} onClose={() => setAdding(null)} onSaved={onReady} />}
    </div>
  );
}

/// Sign in to Claude (or Codex) in a bot's chat, for its task held on a new
/// Cloud machine (#257): the task waits there until the agent can sign in.
/// Sign in runs the agent's own login in the task's Terminal tab, Use an API
/// key adds one to the Vault, and either lets the task start; × leaves it
/// waiting. Drawn to "Agent sign-in — Bot chat, card passed on from a task on
/// a new Cloud machine" (3672-1) in Paper ("Wain — Design System" › Desktop).
export function TaskSignInCard({
  chatId,
  requestId,
  harness,
  task,
}: {
  chatId: string;
  requestId: string;
  harness: Harness;
  task: SecretTask;
}) {
  const parties = useSecretParties();
  const servers = useServers();
  const name = SIGN_IN_NAME[harness] ?? AGENT_LABELS[harness];
  const bot = parties.botOf(chatId);
  const [adding, setAdding] = useState<CloudAccount | null>(null);
  const [busy, setBusy] = useState<"sign_in" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = (what: "sign_in" | "decline", work: () => Promise<void>) => {
    if (busy) return;
    setBusy(what);
    setError(null);
    work()
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(null));
  };
  // The task's own machine: known once its sessions were listed here, or by
  // its id where This Mac's server started it.
  const machine = (): ServerId | null => {
    const known = serverOfSession(task.sessionId);
    if (known !== LOCAL) return known;
    return servers.some((s) => s.id === task.machineId) ? task.machineId : null;
  };
  const signIn = () =>
    act("sign_in", async () => {
      const server = machine();
      if (!server) throw new Error(`Can't reach ${task.machine} from here. Use an API key instead.`);
      trackFeature("cloud_sign_in_started");
      const { terminal, url } = await invoke<{ terminal: TerminalInfo | null; url: string | null }>(
        "cloud_agent_sign_in",
        { harness, sessionId: task.sessionId },
        server,
      );
      // Signed in there already: the machine starts the task once asked.
      if (!terminal) return invoke("check_cloud_sign_in", { sessionId: chatId, requestId });
      adoptTerminal(terminal, server);
      setPlace(terminal.id, "tab");
      parties.showTerminal(task.sessionId, terminal.id);
      if (url) void openUrl(url).catch(console.error);
    });
  const useKey = () => {
    setError(null);
    loadCloudAccounts()
      .then((list) => {
        const account = accountOf(list, harness);
        if (account) setAdding(account);
      })
      .catch((e) => setError(String(e)));
  };
  const keyAdded = () =>
    void invoke("check_cloud_sign_in", { sessionId: chatId, requestId }).catch((e) => setError(String(e)));
  const decline = () => act("decline", () => invoke("decline_cloud_sign_in", { sessionId: chatId, requestId }));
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
                onClick={decline}
                disabled={!!busy}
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
        <button
          type="button"
          onClick={(e) => parties.open({ id: task.sessionId, title: task.title, machine: task.machine }, isModClick(e))}
          className="flex min-w-0 cursor-pointer items-start gap-1.5 self-start text-left text-code leading-5 text-muted-foreground hover:text-foreground"
        >
          <CloudGlyph className="mt-[3px] size-3.5" />
          <span className="min-w-0 wrap-anywhere">for {task.title}, on a new Cloud machine</span>
        </button>
        {harness === "codex" && <DeviceCodeNote />}
        <p className="text-code leading-5 text-foreground">
          Add an API key to let {bot ? `${bot.title}'s` : "your bots'"} Cloud tasks run without you.
        </p>
        {error && <p className="text-code leading-5 text-destructive">{error}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={signIn} disabled={!!busy}>
          <SignInGlyph className="size-4" />
          {busy === "sign_in" ? "Opening…" : `Sign in with ${harness === "codex" ? "ChatGPT" : name}`}
        </Button>
        <Button variant="outline" onClick={useKey} disabled={!!busy}>
          Use an API key
        </Button>
      </div>
      {adding && <ApiKeyDialog account={adding} onClose={() => setAdding(null)} onSaved={keyAdded} />}
    </div>
  );
}

/// Codex's device code sign-in is off in ChatGPT until the user turns it on.
function DeviceCodeNote() {
  return (
    <div className="mt-0.5 flex items-start gap-1.5 rounded-lg bg-surface-raised px-2.5 py-2 text-code leading-5 text-foreground">
      <svg viewBox="0 0 24 24" className="mt-[3px] size-3.5 shrink-0" aria-hidden>
        <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2" />
        <path d="M12 11v5M12 7.5v.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
      First turn on device code sign-in in ChatGPT's settings.
    </div>
  );
}

export function CloudGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={cn("shrink-0", className)} aria-hidden>
      <path
        d="M7 19.5a5 5 0 0 1-.7-9.95A6.5 6.5 0 0 1 18.6 9a4.75 4.75 0 0 1-.6 10.5Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
    </svg>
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

export function SignInGlyph({ className }: { className?: string }) {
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
