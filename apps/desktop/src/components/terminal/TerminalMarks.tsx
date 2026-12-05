import { CommandLineIcon } from "@heroicons/react/16/solid";

import Orb from "@/components/Orb";
import Spinner from "@/components/ui/spinner";
import { serverConnected } from "@/lib/servers";
import { agentBusy, failed, type Term } from "@/lib/terminals";
import { unread } from "@/lib/terminalUi";
import { cn } from "@/lib/utils";

/// A terminal's glyph in a tab, the drawer or a menu: yellow while it needs
/// the reader, the one colour Wain keeps for that.
export function TerminalIcon({ t, className }: { t: Term; className?: string }) {
  if (t.needsYou) return <Orb state="waiting" label="Needs you" size={16} className="text-accent-command" />;
  return <CommandLineIcon className={cn("size-4 shrink-0 text-muted-foreground", className)} />;
}

/// What a terminal's tab says after its title, in the order the boards draw
/// it: its port, the agent's mark, running, a failed exit, unread output.
/// Each says itself in words for a screen reader. A server that is not
/// connected loses the running mark, since Wain can no longer tell.
export function TerminalMarks({ t, lit }: { t: Term; lit: boolean }) {
  const live = serverConnected(t.server);
  const running = live && !!t.command && !t.ended;
  const port = running ? t.ports[0] : undefined;
  const agent = agentBusy(t) || t.openedBy === "agent";
  return (
    <span className="flex shrink-0 items-center gap-1 pl-1 text-muted-foreground">
      {port !== undefined && <span className="font-mono text-[0.6875rem]">:{port}</span>}
      {agent && (
        <span role="img" aria-label="Used by the agent" className="text-[0.6875rem] leading-none">
          ✳
        </span>
      )}
      {running && (
        <span role="img" aria-label="Running" className="flex size-3 items-center">
          <Spinner className="size-3" />
        </span>
      )}
      {!running && failed(t) && (
        <span
          role="img"
          aria-label={`Exited, code ${t.lastExit}`}
          className="flex size-3 items-center justify-center rounded-full bg-destructive text-[0.5625rem] font-bold leading-none text-white"
        >
          !
        </span>
      )}
      {!lit && !running && !failed(t) && unread(t.id, t.end) && (
        <span role="img" aria-label="New output" className="size-1.5 rounded-full bg-accent-add" />
      )}
    </span>
  );
}

/// A terminal's state in words, for a tab's accessible name: "npm run dev,
/// running, port 5173", "npm test, exited, code 1", "Terminal 2, needs you".
export function terminalWords(t: Term, title: string): string {
  const parts = [title];
  if (t.needsYou) parts.push("needs you");
  else if (t.command && !t.ended) {
    parts.push("running");
    if (t.ports[0] !== undefined) parts.push(`port ${t.ports[0]}`);
  } else if (failed(t)) parts.push("exited", `code ${t.lastExit}`);
  return parts.join(", ");
}
