import { KeyIcon } from "@heroicons/react/16/solid";
import { openUrl } from "@tauri-apps/plugin-opener";
import { LogIn } from "lucide-react";

import AssistantMessage from "@/components/chat/AssistantMessage";
import { SignedInLine, SignInGlyph } from "@/components/chat/CloudStart";
import CloudBotLineRow from "@/components/chat/CloudBotLine";
import Reasoning from "@/components/chat/Reasoning";
import ToolCall from "@/components/chat/ToolCall";
import UserMessage from "@/components/chat/UserMessage";
import FileEdits from "@/components/chat/FileEdits";
import IssueCard from "@/components/chat/IssueCard";
import MergeCard from "@/components/chat/MergeCard";
import NotifySetLine from "@/components/chat/NotifySetLine";
import TerminalCommandRow from "@/components/chat/TerminalCommandRow";
import { PartyChip, type Party } from "@/components/chat/PartyChip";
import { useSecretParties } from "@/hooks/useSecretParties";
import { compactTokens, resetTime } from "@/lib/format";
import { isModClick } from "@/lib/platform";
import { cloudLineKind } from "@/lib/cloudBots";
import { lostParts } from "@/lib/cloudGithub";
import { restartLine } from "@/lib/restartCut";
import { cloudServer, serverName } from "@/lib/servers";
import { drawsFailure, drawsLoginAnswer, drawsSecretAnswer, drawsSignInAnswer } from "@/lib/transcript";
import { invoke, LOCAL, serverOfSession } from "@/lib/transport";
import { cn } from "@/lib/utils";
import { SIGN_IN_NAME } from "@/lib/cloudAccounts";
import { AGENT_LABELS } from "@/lib/model";
import type { AgentEvent, Bot, FileEdit, Harness, SecretTask, ToolResult } from "@/types/events";

/// A quiet single line for the events that are context rather than content.
function Notice({
  children,
  tone = "muted",
  wrap = false,
}: {
  children: React.ReactNode;
  tone?: "muted" | "destructive";
  /// Lets the text run onto a second line. Off by default — most notices are
  /// context the reader skims — but on where every word carries information the
  /// reader has to act on, and a clipped tail would hide it.
  wrap?: boolean;
}) {
  return (
    <p
      className={cn(
        "flex gap-2 text-chat",
        wrap ? "items-start" : "items-center",
        tone === "destructive" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      <span className={wrap ? "min-w-0 wrap-anywhere" : "truncate"}>{children}</span>
    </p>
  );
}

/// A Cloud machine cut off from GitHub (#254), in Wain Cloud's own words with
/// the repo in mono. An unlinked GitHub account is the one cause the reader
/// fixes from here, so only that line carries Link GitHub.
function CloudGithubLost({ repo, reason, message }: { repo: string; reason: string; message: string }) {
  const parts = lostParts(message, repo);
  const linkGithub = () =>
    void invoke<{ linkGithubUrl: string }>("cloud_orgs", {}, LOCAL)
      .then(({ linkGithubUrl }) => openUrl(linkGithubUrl))
      .catch(console.error);
  return (
    <p className="flex items-start gap-2 text-chat text-foreground">
      <svg viewBox="0 0 24 24" aria-hidden className="mt-0.5 size-4 shrink-0 fill-destructive">
        <path fillRule="evenodd" d="M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm-1 5h2v6.2h-2Zm0 8h2v2h-2Z" />
      </svg>
      <span className="min-w-0 wrap-anywhere">
        {parts ? (
          <>
            {parts[0]}
            <span className="font-mono text-code">{parts[1]}</span>
            {parts[2]}
          </>
        ) : (
          message
        )}
        {reason === "unlinked" && (
          <>
            {" "}
            <button type="button" onClick={linkGithub} className="cursor-pointer font-semibold underline underline-offset-2">
              Link GitHub
            </button>
          </>
        )}
      </span>
    </p>
  );
}

/// A closed secret card, in the words and size of "Started a new task": what
/// happened and who to, never the value or where it went.
export function SecretAnswer({
  name,
  outcome,
  task,
  kept,
  auto,
}: {
  name: string;
  outcome: string;
  task?: SecretTask;
  kept?: boolean;
  auto?: boolean;
}) {
  const parties = useSecretParties();
  const id = <span className="font-mono">{name}</span>;
  const chip = task && (
    <SecretChip party={{ id: task.sessionId, title: task.title, machine: task.machine }} open={parties.open} />
  );
  const said =
    outcome === "declined" ? (
      chip ? <>Declined {id} for</> : <>Declined {id}</>
    ) : chip ? (
      <>Sent {id} to</>
    ) : outcome === "used" ? (
      <>Used saved {id}{auto ? " without asking" : ""}</>
    ) : (
      <>Saved {id}{kept ? " on this machine" : " for 24 hours"}</>
    );
  return (
    <div className="flex max-w-full items-center gap-0.5 self-start text-ui text-muted-foreground">
      <SecretKey />
      <span className="shrink-0">{said}</span>
      {chip}
    </div>
  );
}

/// A bot's task on another machine asked its bot: the line in the task's chat.
function SecretAsked({ sessionId, name }: { sessionId: string; name: string }) {
  const parties = useSecretParties();
  const bot = parties.botOf(sessionId);
  return (
    <div className="flex max-w-full items-center gap-0.5 self-start text-ui text-muted-foreground">
      <SecretKey />
      <span className="shrink-0">Asked</span>
      {bot ? <SecretChip party={bot} open={parties.open} /> : <span className="shrink-0 px-1">its bot</span>}
      <span className="shrink-0">
        for <span className="font-mono">{name}</span>
      </span>
    </div>
  );
}

/// A closed login card (#168): logged in and where the login is kept, or
/// declined. Never the page or anything typed into it.
export function LoginAnswer({
  sessionId,
  site,
  outcome,
  task,
}: {
  sessionId: string;
  site: string;
  outcome: string;
  task?: SecretTask;
}) {
  const parties = useSecretParties();
  const chip = task && (
    <SecretChip party={{ id: task.sessionId, title: task.title, machine: task.machine }} open={parties.open} />
  );
  const server = serverOfSession(sessionId);
  const machine = task?.machine ?? (server === LOCAL ? "this machine" : serverName(server));
  return (
    <div className="flex max-w-full items-center gap-0.5 self-start text-ui text-muted-foreground">
      <LogIn className="mr-1 size-3.5 shrink-0" aria-hidden />
      {outcome === "declined" ? (
        <span className="shrink-0">{chip ? "Declined the login for" : "Declined the login"}</span>
      ) : (
        <span className="min-w-0 truncate">
          Logged in to {site}
          {chip ? " for" : ` · kept on ${machine}`}
        </span>
      )}
      {chip}
      {chip && outcome !== "declined" && <span className="shrink-0">· kept on {machine}</span>}
    </div>
  );
}

/// A bot's task on another machine asked its bot for a login: the line in the task's chat.
function LoginAsked({ sessionId, site }: { sessionId: string; site: string }) {
  const parties = useSecretParties();
  const bot = parties.botOf(sessionId);
  return (
    <div className="flex max-w-full items-center gap-0.5 self-start text-ui text-muted-foreground">
      <LogIn className="mr-1 size-3.5 shrink-0" aria-hidden />
      <span className="shrink-0">Asked</span>
      {bot ? <SecretChip party={bot} open={parties.open} /> : <span className="shrink-0 px-1">its bot</span>}
      <span className="shrink-0">to log in to {site}</span>
    </div>
  );
}

/// Marks a line as a secret's, the card's own key at the line's text size.
function SecretKey() {
  return <KeyIcon className="mr-1 size-3.5 shrink-0" aria-hidden />;
}

/// How a bot's Cloud sign-in card closed, in its chat: started, or declined.
export function TaskSignInLine({ harness, outcome, task }: { harness: Harness; outcome: string; task: SecretTask }) {
  const parties = useSecretParties();
  const name = SIGN_IN_NAME[harness] ?? AGENT_LABELS[harness];
  const chip = <SecretChip party={{ id: task.sessionId, title: task.title, machine: task.machine }} open={parties.open} />;
  return (
    <div className="flex max-w-full items-center gap-0.5 self-start text-ui text-muted-foreground">
      <SignInGlyph className="mr-1 size-3.5" />
      <span className="shrink-0">
        {outcome === "declined" ? `Didn't sign in to ${name} for` : outcome === "failed" ? "Couldn't start" : `Signed in to ${name} ·`}
      </span>
      {chip}
      {outcome === "started" && <span className="shrink-0">started</span>}
    </div>
  );
}

function SecretChip({ party, open }: { party: Party; open: (party: Party, alone: boolean) => void }) {
  return <PartyChip parties={[party]} onClick={(e) => open(party, isModClick(e))} />;
}

/// The one place event payloads become UI. Every variant is handled; the default
/// arm exists for a payload kind from a newer backend than this build.
export default function EventRow({
  event,
  resultByCallId,
  editsByCallId,
  hideToolLabel = false,
  openTool = false,
  onOpenSession,
  onOpenBot,
}: {
  event: AgentEvent;
  /// Results keyed by call id, so a started call renders its own outcome without
  /// searching the event list itself.
  resultByCallId: Map<string, ToolResult>;
  /// The edits each call made, so a patch draws one row rather than a header
  /// and a separate expander naming the same file again.
  editsByCallId?: Map<string, FileEdit[]>;
  /// Passed down by `ToolGroupRow`, whose header already names the tool.
  hideToolLabel?: boolean;
  /// Draws a tool call already expanded. Only the subagent panel sets it, for
  /// the call the reader opened the run to see.
  openTool?: boolean;
  /// Opens the session that relayed a prompt. Only a `user_message` reads it,
  /// and only one that came over the orchestration socket.
  onOpenSession?: (sessionId: string) => void;
  /// Opens a bot a `user_message` tags. Only a bot's chat has bots to tag.
  onOpenBot?: (bot: Bot) => void;
}) {
  const { payload } = event;

  switch (payload.type) {
    case "user_message":
      if (payload.kickoff) return null;
      return (
        <UserMessage
          eventId={event.id}
          text={payload.text}
          images={payload.images}
          issues={payload.issues}
          from={payload.from}
          cwd={payload.cwd}
          onOpenSession={onOpenSession}
          onOpenBot={onOpenBot}
        />
      );

    case "assistant_text":
      return <AssistantMessage text={payload.text} />;

    case "reasoning":
      return <Reasoning text={payload.text} encrypted={payload.encrypted} />;

    case "tool_call_started":
      return (
        <ToolCall
          name={payload.name}
          toolType={payload.toolType}
          title={payload.title}
          input={payload.input}
          rawInput={payload.rawInput}
          result={resultByCallId.get(payload.callId)}
          edits={editsByCallId?.get(payload.callId)}
          source={{ sessionId: event.sessionId, callId: payload.callId }}
          hideLabel={hideToolLabel}
          defaultOpen={openTool}
        />
      );

    // Rendered by the `tool_call_started` row it completes, via `resultByCallId`.
    case "tool_call_completed":
      return null;

    case "terminal_command":
      return (
        <TerminalCommandRow
          sessionId={event.sessionId}
          terminalId={payload.terminalId}
          terminalName={payload.terminal}
          command={payload.command}
          ended={resultByCallId.get(payload.commandId)}
        />
      );

    // Joined into its `terminal_command` row by `buildTranscript`.
    case "terminal_command_ended":
      return null;

    // Drawn by the `tool_call_started` row it belongs to, via `editsByCallId`
    // — the same bargain `tool_call_completed` makes. A patch with no call to
    // hang off still draws, since losing the diff is worse than a stray row.
    case "file_edits":
      return payload.callId ? null : <FileEdits edits={payload.edits} />;

    case "error":
      return (
        <p className="whitespace-pre-wrap wrap-anywhere text-chat text-destructive">
          {payload.message}
        </p>
      );

    case "turn_completed":
      // Only a failure earns a line. Cost and token counts are accounting, not
      // conversation, and belong in a session-level surface rather than after
      // every message.
      //
      // `drawsFailure` also covers the user's own abort, which ends the turn as
      // an error on the wire (`aborted_streaming` mid-response, `aborted_tools`
      // mid-call) but was done on purpose — reporting a reader's own stop back
      // as a failure is noise. It lives in the builder because the builder drops
      // the text block this row repeats, and it may only do that where this row
      // actually draws.
      if (!drawsFailure(payload)) return null;
      // `finalText` is the harness's own sentence about what went wrong, and it
      // is the only thing here worth reading: "You've hit your session limit ·
      // resets 9:05pm", "Not logged in · Please run /login", "API Error: 529
      // Overloaded". Several name the cure.
      //
      // `stopReason` deliberately never reaches the screen. With the aborts
      // above suppressed, the only value that ever gets this far is
      // `stop_sequence` — a wire token that says nothing to a reader, and which
      // was being shown *instead* of the sentence next to it.
      //
      // `wrap` because these run long and the tail is the part worth having:
      // "raise it at claude.ai/settings/usage", "resets 9:05pm", "run /login".
      // Truncated, every one of them is clipped exactly where the cure starts.
      //
      // No icon. The sentence is already a whole statement and the red already
      // says which kind of statement it is, so a warning glyph in front of it
      // is the third thing on the row saying "this went wrong".
      return (
        <Notice tone="destructive" wrap>
          {payload.finalText?.trim() || "Turn failed"}
        </Notice>
      );

    case "merge_card":
      return <MergeCard event={event} />;

    case "issue_card":
      return <IssueCard event={event} />;

    // The harness's own sentence — a refusal, a safeguard notice — as written.
    case "secret_requested":
      // The card is in the bot's chat on another machine; here, only where it went.
      return payload.bot ? <SecretAsked sessionId={event.sessionId} name={payload.name} /> : null;

    case "secret_answered":
      return drawsSecretAnswer(payload.outcome) ? (
        <SecretAnswer name={payload.name} outcome={payload.outcome} task={payload.task} kept={payload.kept} auto={payload.auto} />
      ) : null;

    case "browser_login_requested":
      return payload.bot ? <LoginAsked sessionId={event.sessionId} site={payload.site} /> : null;

    case "browser_login_answered":
      return drawsLoginAnswer(payload.outcome) ? (
        <LoginAnswer sessionId={event.sessionId} site={payload.site} outcome={payload.outcome} task={payload.task} />
      ) : null;

    // The card itself is drawn under the transcript, as a login card is.
    case "agent_sign_in_requested":
      return null;

    case "agent_sign_in_answered":
      return drawsSignInAnswer(payload.outcome) ? (
        <TaskSignInLine harness={payload.harness} outcome={payload.outcome} task={payload.task} />
      ) : null;

    case "notice": {
      // A bot's Cloud machine says why it waits, skipped a routine or will
      // be deleted (#258), each line with its mark.
      const kind = cloudLineKind(payload.text);
      return kind ? <CloudBotLineRow line={{ kind, text: payload.text }} /> : <Notice wrap>{payload.text}</Notice>;
    }

    case "cloud_github_lost":
      return <CloudGithubLost repo={payload.repo} reason={payload.reason} message={payload.message} />;

    case "agent_signed_in":
      return <SignedInLine harness={payload.harness} />;

    case "notify_set":
      return (
        <NotifySetLine
          sessionId={event.sessionId}
          chat={payload.chat}
          name={payload.name}
          mode={payload.mode}
          until={payload.until}
          previous={payload.previous}
        />
      );

    // Muted, never yellow or red: a resume asks nothing of the reader, and a
    // restart is no failure of the turn (#165). Only a remote session names its
    // server, by the name the reader gave it.
    case "restart_cut": {
      const server = serverOfSession(event.sessionId);
      const machine = server !== LOCAL && !cloudServer(server) ? serverName(server) : null;
      const text = restartLine(payload, machine);
      if (!text) return null;
      return (
        <Notice wrap={payload.outcome !== "resumed"}>
          {text.split("`").map((part, i) => (i % 2 ? <span key={i} className="font-mono text-code">{part}</span> : part))}
        </Notice>
      );
    }

    case "rate_limited": {
      // Only actionable reports reach here — the mapper drops the healthy ones
      // — so anything that arrives is worth a line. Overage in use is the
      // softer case: work continues, but the bill moves to usage.
      const resets = payload.resetsAt ? resetTime(payload.resetsAt) : "";
      const suffix = resets ? ` Resets ${resets}.` : "";

      if (payload.usingOverage) {
        return (
          <Notice wrap>
            Plan limit reached — now billed as usage.{suffix}
          </Notice>
        );
      }

      return (
        <Notice tone="destructive" wrap>
          Usage limit reached.{suffix}
          {payload.overageDisabledReason === "org_level_disabled" &&
            " Your organization has overage turned off."}
        </Notice>
      );
    }

    // First line only, and no red. The auto-mode classifier appends a whole
    // paragraph of reasoning nobody reads, and the refusal is already visible
    // in the tool it refused. Led with the verdict, since the harness buries it
    // at the end of a sentence long enough to be truncated away — "Permission to
    // run `rm -rf /Users/…" on its own reads as a command that ran.
    case "permission_denied": {
      const line = payload.message.split("\n")[0];
      // ponytail: a character count standing in for "does the verdict survive
      // the truncation". Measure the row if a message ever lands near the edge.
      const led = line.slice(0, 40).toLowerCase().includes("denied");

      return (
        <Notice>
          {led ? line : `Permission denied. ${line}`}
        </Notice>
      );
    }

    // Shaped like a settled tool call — label then detail — because that is what
    // it is: work the harness did on the conversation, reported after the fact.
    // No caret; there is nothing underneath to open.
    case "context_compacted": {
      // A compaction that produced nothing (#532), in the harness's own
      // sentence — pi's counts are absent here, and a row drawn off them
      // alone reported every failure as a success. The destructive notice
      // is the failed-turn row's, since that is what this is.
      if (payload.error) {
        return (
          <Notice tone="destructive" wrap>
            {payload.error}
          </Notice>
        );
      }
      const saved =
        payload.preTokens != null && payload.postTokens != null
          ? payload.preTokens - payload.postTokens
          : null;
      // Wain's own automatic compactions say why (#515); a manual `/compact`
      // and a harness auto-compaction carry no reason and keep the row below.
      const reason =
        payload.reason === "idle"
          ? "Compacted while idle"
          : payload.reason === "before_sending"
            ? "Compacted before sending"
            : null;
      // The board's shorthand is an uppercase K; the shared formatter's is not.
      const counts =
        payload.preTokens != null && payload.postTokens != null
          ? `${compactTokens(payload.preTokens).replace(/k$/, "K")} → ${compactTokens(payload.postTokens).replace(/k$/, "K")}`
          : null;

      if (reason) {
        // The counts read as full numbers, not the drawn shorthand.
        const spoken = counts
          ? `${reason}. ${payload.preTokens!.toLocaleString("en-US")} tokens to ${payload.postTokens!.toLocaleString("en-US")} tokens.`
          : `${reason}.`;
        return (
          <div className="flex w-full items-center gap-2 text-chat" aria-label={spoken}>
            <span aria-hidden className="shrink-0 font-medium text-foreground">
              {reason}
            </span>
            {counts && (
              <>
                <span aria-hidden className="shrink-0 text-muted-foreground">
                  ·
                </span>
                <span aria-hidden className="min-w-0 truncate text-muted-foreground">
                  {counts}
                </span>
              </>
            )}
          </div>
        );
      }

      return (
        <div className="flex w-full items-center gap-2 text-chat">
          <span className="shrink-0 text-foreground/80">Compacted</span>
          {saved != null && saved > 0 && (
            <span className="min-w-0 max-w-fit truncate text-muted-foreground">
              Saved {compactTokens(saved)} tokens
            </span>
          )}
        </div>
      );
    }

    // Deliberately unrendered. Session setup, token counts, subagent lifecycle,
    // and stream previews drive UI elsewhere (the header, the subagent panel,
    // the live block).
    case "turn_started":
    case "usage_update":
    case "subagent_started":
    case "subagent_progress":
    case "subagent_completed":
    case "background_tasks_changed":
    case "delta":
    // Drives the working indicator, not a row. It marks the start of a wait, and
    // a wait is exactly the thing with nothing to show.
    case "model_request_started":
    // Drives the live indicator, not a row — the compaction it opens draws its
    // own line when it closes.
    case "context_compaction_started":
    // Every held request lives outside the turn stack: `Chat` renders the open
    // ones below the transcript, where a subagent's request has somewhere to go
    // and a main-thread one can't be buried in a turn that collapses. A settled
    // one draws nothing anywhere — for a question because the `AskUserQuestion`
    // row underneath reports what was answered.
    case "permission_requested":
    case "questions_asked":
    case "permission_decided":
      return null;

    default:
      return null;
  }
}
