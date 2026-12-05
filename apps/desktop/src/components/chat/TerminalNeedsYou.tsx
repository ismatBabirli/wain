import Orb from "@/components/Orb";
import { Button } from "@/components/ui/button";
import { useSessionTerminals } from "@/lib/terminals";
import { showTerminal } from "@/lib/terminalUi";

/// A card above the composer for each of the session's terminals whose
/// command waits on a password: only the reader can type it, and only there.
export default function TerminalNeedsYou({ sessionId }: { sessionId: string }) {
  const waiting = useSessionTerminals(sessionId).filter((t) => t.needsYou);
  return waiting.map((t) => {
    const command = t.command?.text ?? t.agent?.command;
    return (
      <div
        key={t.id}
        role="alert"
        className="rounded-2xl border border-[var(--card-edge,var(--border))] bg-[var(--permission-card,var(--card))] p-4 shadow-[var(--shadow-raised-card,var(--shadow-card))]"
      >
        <p className="flex items-center gap-1.5 text-ui font-medium text-accent-command">
          <Orb state="waiting" label="Needs you" size={14} className="text-accent-command" />
          Needs you in {t.name}
        </p>
        <p className="mt-2 text-chat leading-snug wrap-anywhere">
          {command ? (
            <>
              <code className="font-mono text-code">{command}</code> asks for your password.
            </>
          ) : (
            "A command asks for your password."
          )}
        </p>
        <div className="mt-3 flex items-center gap-3">
          <p className="min-w-0 flex-1 text-ui text-muted-foreground">
            Type it in the terminal. The agent can't see what you type at a password prompt.
          </p>
          <Button size="sm" className="shrink-0" onClick={() => showTerminal(sessionId, t.id)}>
            Open terminal
          </Button>
        </div>
      </div>
    );
  });
}
