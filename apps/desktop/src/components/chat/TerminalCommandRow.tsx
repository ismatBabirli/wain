import { StopIcon } from "@heroicons/react/16/solid";

import Spinner from "@/components/ui/spinner";
import { terminal, useTerminal } from "@/lib/terminals";
import { showTerminal } from "@/lib/terminalUi";
import type { ToolResult } from "@/types/events";

/// A command the agent ran in one of the session's terminals: "Ran `npm test`
/// in Terminal 2 · Open". Running while that terminal still runs it; once it
/// ended, how — a red code, or who stopped it, so a reader later knows.
export default function TerminalCommandRow({
  sessionId,
  terminalId,
  terminalName,
  command,
  ended,
}: {
  sessionId: string;
  terminalId: string;
  terminalName: string;
  command: string;
  /// Its `terminal_command_ended`, joined in by `buildTranscript`.
  ended: ToolResult | undefined;
}) {
  const live = useTerminal(terminalId);
  const running = !ended && !!live?.command && live.command.text === command && !live.ended;
  const stopped = ended?.structured as { stopped?: boolean; stoppedBy?: string; failed?: string } | null | undefined;
  const code = ended?.exitCode;
  return (
    <div className="flex w-full min-w-0 items-center gap-1.5 text-chat">
      {running && <Spinner className="size-3.5 text-muted-foreground" />}
      {stopped?.stopped && <StopIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />}
      <span className="shrink-0 text-foreground/80">{stopped?.failed ? "Never ran" : "Ran"}</span>
      <code className="min-w-0 truncate font-mono text-code">{command}</code>
      <span className="shrink-0 text-muted-foreground">in {terminalName}</span>
      {stopped?.stopped ? (
        <span className="shrink-0 text-muted-foreground">
          · Stopped{stopped.stoppedBy ? ` by ${stopped.stoppedBy}` : ""}
        </span>
      ) : stopped?.failed ? (
        <span className="shrink-0 text-destructive">· {stopped.failed}</span>
      ) : (
        code != null && code !== 0 && <span className="shrink-0 text-destructive">· exit code {code}</span>
      )}
      {terminal(terminalId) && (
        <>
          <span className="shrink-0 text-muted-foreground">·</span>
          <button
            type="button"
            className="shrink-0 cursor-pointer font-medium text-foreground hover:underline"
            onClick={() => showTerminal(sessionId, terminalId)}
          >
            Open
          </button>
        </>
      )}
    </div>
  );
}
