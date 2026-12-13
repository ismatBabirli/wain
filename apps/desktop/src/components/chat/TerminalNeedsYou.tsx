import { CommandLineIcon } from "@heroicons/react/16/solid";
import { Server } from "lucide-react";

import Orb from "@/components/Orb";
import { Button } from "@/components/ui/button";
import { serverName } from "@/lib/servers";
import { useSessionTerminals, type Term } from "@/lib/terminals";
import { placeOf, showTerminal } from "@/lib/terminalUi";

/// A card above the composer for each of the session's terminals whose
/// command waits on a password: only the reader can type it, and only there.
/// A background run's card (#425) names its machine and a life line saying
/// where Open terminal lands — the panel, or the drawer below in the drawer
/// layout. Answering keeps the run the agent's either way.
export default function TerminalNeedsYou({ sessionId }: { sessionId: string }) {
  const waiting = useSessionTerminals(sessionId).filter((t) => t.needsYou);
  return waiting.map((t) =>
    t.background ? <BackgroundCard key={t.id} t={t} sessionId={sessionId} /> : <ShownCard key={t.id} t={t} sessionId={sessionId} />,
  );
}

function BackgroundCard({ t, sessionId }: { t: Term; sessionId: string }) {
  const command = t.command?.text ?? t.agent?.command;
  const first = command?.split(/\s+/)[0] ?? t.name;
  const title = t.waiting === "password" ? `${first} needs your password` : `${first} needs you`;
  const machine = serverName(t.server);
  const drawer = placeOf(t.id) === "drawer";
  return (
    <div>
      <div
        role="alert"
        aria-label={`Terminal needs you. ${title}, on ${machine}`}
        className="rounded-2xl border border-[var(--card-edge,var(--border))] bg-[var(--permission-card,var(--card))] p-4 shadow-[var(--shadow-raised-card,var(--shadow-card))]"
      >
        <p className="flex items-center gap-1.5 text-ui font-medium text-foreground">
          <CommandLineIcon className="size-4 shrink-0" />
          {title}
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
        <p className="mt-2 flex items-center gap-1.5 text-ui text-muted-foreground">
          <Server className="size-3.5 shrink-0" />
          in a background terminal on {machine}
        </p>
        <div className="mt-3">
          <Button size="sm" className="shrink-0" onClick={() => showTerminal(sessionId, t.id)}>
            <CommandLineIcon className="size-3.5" />
            Open terminal
          </Button>
        </div>
      </div>
      <p className="mt-2 px-1 text-ui text-muted-foreground">
        {drawer
          ? "Open terminal opens this run in the drawer below. You type there; your password stays out of chat."
          : "Open terminal goes straight to this run in Background terminals. You type there; your password stays out of chat."}
      </p>
    </div>
  );
}

function ShownCard({ t, sessionId }: { t: Term; sessionId: string }) {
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
}
