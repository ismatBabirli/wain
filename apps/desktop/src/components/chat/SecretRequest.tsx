import { openUrl } from "@tauri-apps/plugin-opener";
import { KeyIcon, LockClosedIcon, ShieldCheckIcon } from "@heroicons/react/16/solid";
import { ArrowLeft, ChevronDown, ExternalLink, X } from "lucide-react";
import type { ComponentProps, ComponentType, SVGProps } from "react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import BotAvatar from "@/components/BotAvatar";
import type { Party } from "@/components/chat/PartyChip";
import SecretPicker from "@/components/chat/SecretPicker";
import { NewBotIcon } from "@/components/icons/SidebarIcons";
import MachineMark from "@/components/MachineMark";
import { IconSwitch } from "@/components/settings/SettingsCard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useSecretParties } from "@/hooks/useSecretParties";
import { seededAvatar } from "@/lib/botAvatar";
import { isModClick } from "@/lib/platform";
import { serverName } from "@/lib/servers";
import { LOCAL, serverOfSession } from "@/lib/transport";
import { answerSecretCard } from "@/lib/heldAnswers";
import type { SecretRequestedPayload } from "@/lib/transcript";
import { cn } from "@/lib/utils";
import type { SecretTask } from "@/types/events";

type Answer = "paste" | "saved" | "decline";

/// An agent asking for a token or password with `wain secret request`. The
/// value goes from this field to the server answering, which writes it to an
/// owner-only file and tells the agent the path; it never enters the
/// transcript, so nothing here keeps it in state or saves a draft of it.
///
/// Where the answering machine holds a saved one — by this name, picked for it
/// before, or near it — the card offers that in one click, every other saved
/// one a pick away; the agent gets it under the name it asked for.
export default function SecretRequest({
  sessionId,
  requestId,
  name,
  label,
  reason,
  url,
  savedNames = [],
  closest,
  task,
  autoFocus = true,
}: {
  sessionId: string;
  requestId: string;
  name: string;
  label?: string;
  reason: string;
  url?: string;
  savedNames?: string[];
  closest?: string;
  /// A bot's task on another machine asked; this machine is the bot's, and
  /// keeps the secrets its tasks use.
  task?: SecretTask;
  /// False in the crew column, where the caret belongs to another session.
  autoFocus?: boolean;
}) {
  const parties = useSecretParties();
  // Named only when the card is someone else's: in its own chat the asker is
  // the chat, so a row saying so is noise.
  const asker: Party | null = task ? { id: task.sessionId, title: task.title, machine: task.machine } : null;
  const [pasting, setPasting] = useState(!closest);
  const [pick, setPick] = useState(closest ?? savedNames[0] ?? name);
  const [picking, setPicking] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  const [keep, setKeep] = useState(false);
  const [auto, setAuto] = useState(false);
  const [sending, setSending] = useState<Answer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const keepId = useId();
  const autoId = useId();
  // Enter and a click can both submit before a render.
  const inFlight = useRef(false);

  useEffect(() => {
    if (autoFocus && pasting) inputRef.current?.focus({ preventScroll: true });
  }, [autoFocus, pasting]);

  const send = async (answer: Answer) => {
    const value = answer === "paste" ? inputRef.current?.value.trim() ?? "" : null;
    if (inFlight.current || (answer === "paste" && !value)) return;
    inFlight.current = true;
    setSending(answer);
    setError(null);
    try {
      const args = {
        sessionId,
        requestId,
        value,
        keep: answer === "paste" && (keep || auto),
        useSaved: answer === "saved",
        always: answer !== "decline" && auto,
        from: answer === "saved" ? pick : null,
      };
      const card = { kind: "secret" as const, sessionId, requests: [{ requestId, name }] };
      await answerSecretCard("answer_secret_request", args, card, answer === "decline");
      if (inputRef.current) inputRef.current.value = "";
    } catch (e) {
      setError(String(e));
      setSending(null);
    } finally {
      inFlight.current = false;
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void send(pasting ? "paste" : "saved");
  };

  const busy = sending !== null;
  const decline = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Decline"
          // Its 24px box rides the title's 20px line, centred on it.
          className="-my-0.5 shrink-0 rounded-lg text-muted-foreground"
          disabled={busy}
          onClick={() => void send("decline")}
        >
          <X className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">Decline</TooltipContent>
    </Tooltip>
  );
  // Using it without asking keeps a pasted one, so this reads as on while that is.
  const keeps = keep || auto;
  // The permission card's fill and ring, so both modes follow the theme; 18px
  // corners and a 14/16/16 inset less the 1px border.
  return (
    <div className="flex w-full max-w-lg flex-col gap-2 self-start">
      <form
        onSubmit={onSubmit}
        autoComplete="off"
        data-secret-card
        className="flex w-full flex-col gap-[18px] rounded-[18px] border border-[var(--card-edge,var(--border))] bg-[var(--permission-card,var(--card))] px-[15px] pt-[13px] pb-[15px] shadow-[var(--shadow-raised-card,var(--shadow-card))]"
      >
        <div className="flex flex-col gap-3">
          {asker && (
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={(e) => parties.open(asker, isModClick(e))}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-sm leading-5 text-muted-foreground hover:text-foreground"
              >
                <BotAvatar still seed={asker.id} avatar={asker.avatar ?? seededAvatar(asker.id)} className="block size-4 shrink-0 scale-[1.18]" />
                <span className="truncate">{asker.title}</span>
                {asker.machine && <MachineMark machine={asker.machine} />}
              </button>
              {decline}
            </div>
          )}
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex items-start gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-1.5">
                <KeyIcon className="my-0.5 size-4 shrink-0" aria-hidden />
                <p className="min-w-0 text-sm leading-5 font-medium wrap-anywhere">{label ?? name}</p>
              </div>
              {!asker && decline}
            </div>
            <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-sm leading-5">
              <span className="text-muted-foreground">{reason}</span>
              {url && (
                // The system browser, never the session's: the agent can drive that one.
                <button
                  type="button"
                  onClick={() => void openUrl(url).catch(console.error)}
                  className="flex min-w-0 cursor-pointer items-center gap-1 underline-offset-4 hover:underline"
                >
                  <ExternalLink className="size-3 shrink-0" aria-hidden />
                  <span className="truncate">{hostOf(url)}</span>
                </button>
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-3">
          {pasting ? (
            <div className="flex min-w-0 items-center gap-2">
              {closest && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Use saved"
                  className="-ml-2 shrink-0 text-muted-foreground"
                  disabled={busy}
                  onClick={() => setPasting(false)}
                >
                  <ArrowLeft />
                </Button>
              )}
              <Input
                ref={inputRef}
                // Masked text rather than a password field, so no password manager
                // offers to save it or fill it in.
                type="text"
                name={`wain-secret-${requestId}`}
                aria-label={label ?? name}
                placeholder="Paste the value"
                className="h-8 rounded-lg px-2.5 font-mono text-sm leading-[18px] [-webkit-text-security:disc] placeholder:font-sans md:text-sm"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                data-1p-ignore
                data-lpignore="true"
                data-bwignore
                data-form-type="other"
                disabled={busy}
                aria-invalid={error !== null || undefined}
                onChange={(e) => setFilled(e.currentTarget.value.trim() !== "")}
              />
              <ShareButton type="submit" disabled={busy || !filled}>
                {sending === "paste" ? "Sharing…" : "Share"}
              </ShareButton>
            </div>
          ) : (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <div className="flex min-w-0 gap-0.5">
                <Button
                  type="submit"
                  autoFocus={autoFocus}
                  disabled={busy}
                  size="sm"
                  className={cn("h-8 min-w-0", savedNames.length > 1 && "rounded-r-none")}
                >
                  <KeyIcon className="size-4" />
                  <span className="truncate">
                    Use saved <span className="font-mono">{pick}</span>
                  </span>
                </Button>
                {savedNames.length > 1 && (
                  <Button
                    type="button"
                    aria-label="Pick another saved secret"
                    disabled={busy}
                    size="icon-sm"
                    className="size-8 rounded-l-none"
                    onClick={() => setPicking(true)}
                  >
                    <ChevronDown />
                  </Button>
                )}
              </div>
              <Button type="button" variant="ghost" size="sm" className="h-8 shrink-0 text-muted-foreground" disabled={busy} onClick={() => setPasting(true)}>
                Paste a new one
              </Button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm leading-5 text-muted-foreground">
            {pasting && (
              <label htmlFor={keepId} className="flex items-center gap-2">
                <Switch id={keepId} checked={keeps} onCheckedChange={setKeep} disabled={busy || auto} />
                Save to Vault
              </label>
            )}
            <label htmlFor={autoId} className="flex items-center gap-2">
              <Switch id={autoId} checked={auto} onCheckedChange={setAuto} disabled={busy} />
              Let agents use it without asking you
            </label>
          </div>

          {error && (
            <p role="alert" className="text-ui text-destructive wrap-anywhere">
              {error}
            </p>
          )}
        </div>
      </form>
      {pasting && <p className="px-[15px] text-ui text-muted-foreground">{lifeLine(keeps, task)}</p>}
      {picking && (
        <SecretPicker
          names={savedNames}
          pick={pick}
          asked={name}
          machine={machineOf(sessionId)}
          onPick={setPick}
          onClose={() => setPicking(false)}
        />
      )}
    </div>
  );
}

/// Where the card's saved secrets live, as Settings → Vault names it.
function machineOf(sessionId: string): string {
  const server = serverOfSession(sessionId);
  return server === LOCAL ? "this machine" : serverName(server);
}

/// What happens to a pasted value, as the server does it: a file deleted after
/// a day unless saved, and a relayed task always gets that day-long copy on its
/// own machine, whatever this one keeps. "Out of chat and logs" and no more:
/// the agent can read the file, so it could still print it.
function lifeLine(keeps: boolean | "some", task?: SecretTask): string {
  const out = "Kept out of chat and logs.";
  if (task) return `${out} On ${task.machine} for 24 hours.`;
  if (keeps === "some") return `${out} Unsaved ones deleted in 24 hours.`;
  return keeps ? `${out} Saved on this machine.` : `${out} Deleted in 24 hours.`;
}

/// The card's main answer: the light button with a solid icon. `icon` is
/// there so the demo can put the candidates side by side.
export function ShareButton({
  icon: Icon = ShieldCheckIcon,
  className,
  children = "Share",
  ...props
}: ComponentProps<typeof Button> & { icon?: ComponentType<SVGProps<SVGSVGElement>> }) {
  return (
    // The permission card's Allow once: the app's own button, small.
    <Button size="sm" className={cn("h-8 shrink-0 disabled:opacity-100", className)} {...props}>
      <Icon className="size-4" aria-hidden />
      {children}
    </Button>
  );
}

function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.host + (u.pathname === "/" ? "" : u.pathname);
  } catch {
    return url;
  }
}

/// An open secret card, whichever kind: names asked together draw as one card
/// with a row each, a name asked alone as it always has.
export function SecretCard({
  sessionId,
  asks,
  autoFocus = true,
}: {
  sessionId: string;
  /// The card's asks, from `secretCard`: one, or a group in the order asked.
  asks: SecretRequestedPayload[];
  autoFocus?: boolean;
}) {
  // A group stays a group card down to its last open row, or that row's paste is lost.
  if (asks.length > 1 || asks[0].group) return <SecretGroupRequest sessionId={sessionId} asks={asks} autoFocus={autoFocus} />;
  const [ask] = asks;
  return (
    <SecretRequest
      sessionId={sessionId}
      requestId={ask.requestId}
      name={ask.name}
      label={ask.label}
      reason={ask.reason}
      url={ask.url}
      savedNames={ask.savedNames}
      closest={ask.closest}
      task={ask.task}
      autoFocus={autoFocus}
    />
  );
}

type Row = { pasting: boolean; pick: string; filled: boolean; keep: boolean; auto: boolean; declined: boolean };

/// A row as it opens: on Use saved where this machine holds one near the name.
function freshRow(ask: SecretRequestedPayload): Row {
  return {
    pasting: !ask.closest,
    pick: ask.closest ?? ask.savedNames?.[0] ?? ask.name,
    filled: false,
    keep: false,
    auto: false,
    declined: false,
  };
}

/// Several names one `wain secret request` asked together, like an account id
/// beside its key: a row each, with its own decline, Use saved, Save to Vault
/// and Auto, and one Share for the card. A declined row folds to its name and
/// goes out with Share, so the agent hears of the whole card in one message.
/// Each row still answers its own ask, so one answered elsewhere leaves.
export function SecretGroupRequest({
  sessionId,
  asks,
  autoFocus = true,
}: {
  sessionId: string;
  asks: SecretRequestedPayload[];
  autoFocus?: boolean;
}) {
  const [first] = asks;
  const task = first.task;
  const parties = useSecretParties();
  const asker: Party | null = task ? { id: task.sessionId, title: task.title, machine: task.machine } : null;
  // Keyed by request id: a row answered elsewhere leaves, a late relayed one arrives.
  const [rows, setRows] = useState<Record<string, Row>>({});
  const rowOf = (ask: SecretRequestedPayload) => rows[ask.requestId] ?? freshRow(ask);
  const setRow = (ask: SecretRequestedPayload, patch: Partial<Row>) =>
    setRows((prev) => ({ ...prev, [ask.requestId]: { ...(prev[ask.requestId] ?? freshRow(ask)), ...patch } }));
  const inputs = useRef(new Map<string, HTMLInputElement>());
  const [picking, setPicking] = useState<SecretRequestedPayload | null>(null);
  const [sending, setSending] = useState<"share" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const baseId = useId();
  const inFlight = useRef(false);

  // Once, on arrival: a field the reader is already in keeps the caret.
  const focused = useRef(false);
  useEffect(() => {
    if (!autoFocus || focused.current) return;
    focused.current = true;
    const ask = asks.find((a) => freshRow(a).pasting);
    if (ask) inputs.current.get(ask.requestId)?.focus({ preventScroll: true });
  }, [autoFocus, asks]);

  const open = asks.filter((a) => !rowOf(a).declined);
  const pasted = open.filter((a) => rowOf(a).pasting);
  // A declined row goes out with Share, so every row declined leaves nothing to share.
  const ready = open.length > 0 && pasted.every((a) => rowOf(a).filled);
  const kept = pasted.filter((a) => rowOf(a).keep || rowOf(a).auto).length;

  const send = async (decline: boolean) => {
    if (inFlight.current) return;
    const valueOf = (ask: SecretRequestedPayload) => inputs.current.get(ask.requestId)?.value.trim() ?? "";
    if (!decline) {
      // Enter in a field with another still empty goes on to that one.
      const empty = pasted.find((a) => !valueOf(a));
      if (empty) {
        inputs.current.get(empty.requestId)?.focus();
        return;
      }
      if (!ready) return;
    }
    inFlight.current = true;
    setSending(decline ? "decline" : "share");
    setError(null);
    const answers = asks.map((ask) => {
      const row = rowOf(ask);
      if (decline || row.declined) return { requestId: ask.requestId };
      if (!row.pasting) return { requestId: ask.requestId, useSaved: true, always: row.auto, from: row.pick };
      return { requestId: ask.requestId, value: valueOf(ask), keep: row.keep || row.auto, always: row.auto };
    });
    try {
      const declined = answers.every((a) => Object.keys(a).length === 1);
      const card = { kind: "secret" as const, sessionId, requests: asks.map((a) => ({ requestId: a.requestId, name: a.name })) };
      await answerSecretCard("answer_secret_requests", { sessionId, answers }, card, declined);
      for (const input of inputs.current.values()) input.value = "";
    } catch (e) {
      setError(String(e));
      setSending(null);
    } finally {
      inFlight.current = false;
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void send(false);
  };

  const busy = sending !== null;
  const decline = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Decline"
          className="-my-0.5 shrink-0 rounded-md text-muted-foreground"
          disabled={busy}
          onClick={() => void send(true)}
        >
          <X className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">Decline</TooltipContent>
    </Tooltip>
  );

  /// What the row sends: the masked field, or the saved one it hands over.
  const control = (ask: SecretRequestedPayload, row: Row, id: string) => {
    if (row.pasting) {
      return (
        <Input
          id={id}
          ref={(el) => {
            if (el) inputs.current.set(ask.requestId, el);
            else inputs.current.delete(ask.requestId);
          }}
          // Masked text rather than a password field, so no password manager
          // offers to save it or fill it in.
          type="text"
          name={`wain-secret-${ask.requestId}`}
          placeholder="Paste the value"
          className="h-8 min-w-0 flex-1 rounded-md px-2.5 font-mono text-sm leading-[18px] [-webkit-text-security:disc] placeholder:font-sans md:text-sm"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          data-bwignore
          data-form-type="other"
          disabled={busy}
          onChange={(e) => {
            const filled = e.currentTarget.value.trim() !== "";
            if (filled !== row.filled) setRow(ask, { filled });
          }}
        />
      );
    }
    const saved = ask.savedNames ?? [];
    return (
      <>
        <div className="flex min-w-0 shrink gap-0.5">
          {/* Not a button: it says what the row sends, and Share sends it. */}
          <span
            id={id}
            className={cn(
              "flex h-8 min-w-0 items-center gap-1 rounded-md bg-button-primary px-2.5 text-[13px] leading-4 font-medium text-button-primary-foreground",
              saved.length > 1 && "rounded-r-none",
              busy && "opacity-50",
            )}
          >
            <KeyIcon className="size-4 shrink-0" aria-hidden />
            <span className="truncate">
              Use saved{row.pick !== ask.name && <span className="font-mono"> {row.pick}</span>}
            </span>
          </span>
          {saved.length > 1 && (
            <Button
              type="button"
              aria-label={`Pick another saved secret for ${ask.name}`}
              disabled={busy}
              size="icon"
              className="rounded-l-none rounded-r-md"
              onClick={() => setPicking(ask)}
            >
              <ChevronDown />
            </Button>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          className="shrink-0 text-[13px] text-muted-foreground"
          disabled={busy}
          onClick={() => {
            setRow(ask, { pasting: true });
            requestAnimationFrame(() => inputs.current.get(ask.requestId)?.focus());
          }}
        >
          Paste a new one
        </Button>
        <span className="flex-1" />
      </>
    );
  };

  const autoSwitch = (ask: SecretRequestedPayload, row: Row) => (
    <IconSwitch
      on={row.auto}
      tip="Let agents use it without asking you"
      label={`Let agents use ${ask.name} without asking you`}
      icon={<NewBotIcon />}
      onPress={() => setRow(ask, { auto: !row.auto })}
      disabled={busy}
    />
  );

  /// A row per secret, split by a hairline: its name and own decline, then
  /// what it sends with Save to Vault and Auto beside it. Declined, it folds
  /// to the struck-out name with Undo.
  const row = (ask: SecretRequestedPayload, i: number) => {
    const r = rowOf(ask);
    const id = `${baseId}-${ask.requestId}`;
    return (
      <div key={ask.requestId} className={cn("flex flex-col gap-2 py-3", i > 0 && "border-t border-hairline")}>
        <div className="flex min-w-0 items-center gap-2">
          <label
            htmlFor={r.declined || !r.pasting ? undefined : id}
            className={cn("min-w-0 flex-1 truncate font-mono text-ui font-medium", r.declined && "text-muted-foreground line-through")}
          >
            {ask.name}
          </label>
          {r.declined ? (
            <Button type="button" variant="ghost" size="xs" className="-my-1 shrink-0 text-[13px] font-medium" disabled={busy} onClick={() => setRow(ask, { declined: false })}>
              Undo
            </Button>
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Decline ${ask.name}`}
                  className="-my-1 shrink-0 rounded-md text-muted-foreground"
                  disabled={busy}
                  // Its field unmounts, taking the pasted text with it.
                  onClick={() => setRow(ask, { declined: true, filled: false })}
                >
                  <X className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">Decline {ask.name}</TooltipContent>
            </Tooltip>
          )}
        </div>
        {!r.declined && (
          <div className="flex min-w-0 items-center gap-2">
            {control(ask, r, id)}
            {r.pasting && (
              <IconSwitch
                on={r.keep || r.auto}
                tip="Save to Vault"
                label={`Save ${ask.name} to Vault`}
                icon={<LockClosedIcon />}
                onPress={() => setRow(ask, { keep: !r.keep })}
                disabled={busy || r.auto}
              />
            )}
            {autoSwitch(ask, r)}
          </div>
        )}
      </div>
    );
  };

  const { label: heading, reason, url } = first;
  // Everything but Share dims while the answer is on its way.
  const dim = cn("transition-opacity", busy && "opacity-50");
  return (
    <div className="flex w-full max-w-lg flex-col gap-2 self-start">
      <form
        onSubmit={onSubmit}
        autoComplete="off"
        data-secret-card
        className="flex w-full flex-col gap-[14px] rounded-xl border border-[var(--card-edge,var(--border))] bg-[var(--permission-card,var(--card))] px-[15px] pt-[13px] pb-[15px] shadow-[var(--shadow-raised-card,var(--shadow-card))]"
      >
        <div className={cn("flex flex-col gap-3", dim)}>
          {asker && (
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={(e) => parties.open(asker, isModClick(e))}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-sm leading-5 text-muted-foreground hover:text-foreground"
              >
                <BotAvatar still seed={asker.id} avatar={asker.avatar ?? seededAvatar(asker.id)} className="block size-4 shrink-0 scale-[1.18]" />
                <span className="truncate">{asker.title}</span>
                {asker.machine && <MachineMark machine={asker.machine} />}
              </button>
              {decline}
            </div>
          )}
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex items-start gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-1.5">
                <KeyIcon className="my-0.5 size-4 shrink-0" aria-hidden />
                <p className="min-w-0 text-sm leading-5 font-medium wrap-anywhere">{heading ?? `${asks.length} secrets`}</p>
              </div>
              {!asker && decline}
            </div>
            <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-sm leading-5">
              <span className="text-muted-foreground">{reason}</span>
              {url && (
                // The system browser, never the session's: the agent can drive that one.
                <button
                  type="button"
                  onClick={() => void openUrl(url).catch(console.error)}
                  className="flex min-w-0 cursor-pointer items-center gap-1 underline-offset-4 hover:underline"
                >
                  <ExternalLink className="size-3 shrink-0" aria-hidden />
                  <span className="truncate">{hostOf(url)}</span>
                </button>
              )}
            </p>
          </div>
        </div>

        <div className={cn("flex flex-col", dim)}>{asks.map(row)}</div>

        {error && (
          <p role="alert" className="text-ui text-destructive wrap-anywhere">
            {error}
          </p>
        )}
        <div className="flex justify-end">
          <ShareButton type="submit" className={cn(!busy && "disabled:opacity-50")} disabled={busy || !ready}>
            {sending === "share" ? "Sharing…" : "Share"}
          </ShareButton>
        </div>
      </form>
      {pasted.length > 0 && (
        <p className={cn("px-[15px] text-ui text-muted-foreground", dim)}>
          {lifeLine(kept === 0 ? false : kept === pasted.length ? true : "some", task)}
        </p>
      )}
      {picking && (
        <SecretPicker
          names={picking.savedNames ?? []}
          pick={rowOf(picking).pick}
          asked={picking.name}
          machine={machineOf(sessionId)}
          onPick={(pick) => setRow(picking, { pick })}
          onClose={() => setPicking(null)}
        />
      )}
    </div>
  );
}
