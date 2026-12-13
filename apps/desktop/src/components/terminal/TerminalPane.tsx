import { CommandLineIcon, SignalSlashIcon, StopIcon } from "@heroicons/react/16/solid";
import { Lock, Server } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import Orb from "@/components/Orb";
import ReadAsText from "@/components/terminal/ReadAsText";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useWainAccount } from "@/hooks/useOrgLink";
import { openLink } from "@/lib/openLink";
import { IS_MAC } from "@/lib/platform";
import { serverName, useLocalServer, useServers } from "@/lib/servers";
import { askPaste } from "@/lib/terminalAsk";
import { closed, disposeScreen, screenFor, type ScreenHost } from "@/lib/terminalScreen";
import { stripFor, type StripContext } from "@/lib/terminalStrip";
import { CLIENT, openTerminal, stopTerminal, takeoverTerminal, tookOver, useTerminal, type Term } from "@/lib/terminals";
import { markSeen, quoteToChat, reportTerminalError, screenPrefs, showTerminal, useTerminalSettings } from "@/lib/terminalUi";
import { invoke, LOCAL } from "@/lib/transport";
import { cn } from "@/lib/utils";

const DEVICE_LABEL = IS_MAC ? "the Mac app" : "the desktop app";

/// The keys a terminal leaves to the app: ⌃` and ⌃⇧`, which open and leave
/// terminals, and ⌘-chords on a Mac. Everything else is the shell's, Ctrl
/// keys included off a Mac, where the screen takes Ctrl+Shift+C and V.
export function appOwnsKey(e: KeyboardEvent): boolean {
  if (e.ctrlKey && !e.metaKey && (e.code === "Backquote" || e.key === "`" || e.key === "~")) return true;
  return IS_MAC && e.metaKey;
}

/// One terminal: the strip saying who acts in it, the screen, and the bars
/// for a lost connection or an ended shell. `active` while on screen.
type PaneProps = {
  id: string;
  active: boolean;
  /// The session's agent by name, for the strip.
  agent: string;
  className?: string;
  /// Where a background run is shown (#425): the panel's box or the drawer,
  /// whose strips word a password prompt differently. Absent for a tab.
  context?: StripContext;
};

/// Nothing for a terminal kept behind + or gone: a render past this point
/// makes its screen, and nothing would drop one made for a closed terminal.
export default function TerminalPane(props: PaneProps) {
  const t = useTerminal(props.id);
  if (!t || t.kept) return null;
  return <OpenPane {...props} />;
}

function OpenPane({ id, active, agent, className, context = "tab" }: PaneProps) {
  const t = useTerminal(id);
  const settings = useTerminalSettings();
  const host = useRef<HTMLDivElement>(null);
  const servers = useServers();
  const local = useLocalServer();
  const account = useWainAccount(true);
  const name = account?.user?.name?.split(" ")[0] || undefined;
  const [reading, setReading] = useState<string | null>(null);
  const [selection, setSelection] = useState("");

  const server = t?.server ?? LOCAL;
  const remote = server === LOCAL ? null : servers.find((s) => s.id === server);
  const conn = server === LOCAL ? local : remote;
  const connected = !conn || conn.status === "connected";
  const machine = serverName(server);

  const screenHost: ScreenHost = {
    label: DEVICE_LABEL,
    name,
    openLink: (url) => openLink(url),
    confirmPaste: (text) => (settings.warnPaste ? askPaste(text) : Promise.resolve(true)),
    ownsKey: appOwnsKey,
  };
  const screen = screenFor(id, screenPrefs(settings), screenHost);
  // Before the mount effect attaches: a background run attaches hidden, so
  // showing it never promotes it (#425).
  screen.setBackgroundView(!!t?.background);

  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    screen.mount(el);
    const observer = new ResizeObserver(() => screen.fitNow());
    observer.observe(el);
    return () => {
      observer.disconnect();
      // Lent, not owned: the next pane to show this terminal takes it, unless
      // it was kept behind + or ended, which is what took this pane away.
      if (screen.el.parentElement === el) el.removeChild(screen.el);
      if (closed(id)) disposeScreen(id);
    };
  }, [screen, id]);

  useEffect(() => screen.show(active && connected), [screen, active, connected]);
  useEffect(() => screen.setPrefs(screenPrefs(settings)), [screen, settings]);
  useEffect(() => {
    const foreign = t?.driver && t.driver.client !== CLIENT ? { cols: t.cols, rows: t.rows } : null;
    screen.setForeign(foreign);
  }, [screen, t?.driver, t?.cols, t?.rows]);
  useEffect(() => {
    if (!connected) screen.setLive(false);
    else if (t?.ended) screen.setLive(false);
  }, [screen, connected, t?.ended]);
  // A background run's pane is read-only bar its password prompt (#425):
  // answering there keeps it the agent's; Take over is the strip's button.
  useEffect(() => screen.setReadOnly(!!t?.background && !t?.needsYou), [screen, t?.background, t?.needsYou]);
  useEffect(() => () => screen.setReadOnly(false), [screen]);
  useEffect(() => {
    if (active && t) markSeen(id, t.end);
  }, [active, id, t?.end, t]);

  const announce = useAnnouncer(t, agent);

  if (!t) return null;
  const strip = stripFor(t, CLIENT, agent, machine, context);
  const stripStop = (strip.kind === "place" || strip.kind === "agent") && strip.stop;
  // Just taken over (#425): the strip says yours now, over whatever the
  // agent is running in it.
  const tookNow = tookOver(id) && (strip.kind === "place" || strip.kind === "agent");
  const stopWhat = t.command?.text ?? "the command";

  return (
    <div className={cn("relative flex min-h-0 flex-1 flex-col bg-(--term-bg)", className)}>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-ui">
        {tookNow && (
          <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
            <Server className="size-3.5 shrink-0" />
            <span className="truncate">On {machine} · yours now; the agent won't close it</span>
          </span>
        )}
        {strip.kind === "place" && !tookNow && (
          <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
            <CommandLineIcon className="size-3.5 shrink-0" />
            <span className="shrink-0 text-foreground">{strip.machine}</span>
            <span className="shrink-0">·</span>
            <span className="truncate font-mono text-[0.75rem]">{strip.path}</span>
          </span>
        )}
        {strip.kind === "background" && (
          <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
            {strip.needsYou ? <Lock className="size-3.5 shrink-0" /> : <Server className="size-3.5 shrink-0" />}
            <span className="truncate">{strip.text}</span>
          </span>
        )}
        {strip.kind === "agent" && !tookNow && (
          <span className="flex min-w-0 items-center gap-1.5">
            <span aria-hidden className="shrink-0 text-muted-foreground">✳</span>
            <span className="shrink-0">{strip.text}</span>
            {strip.command && <code className="truncate font-mono text-[0.75rem]">{strip.command}</code>}
          </span>
        )}
        {strip.kind === "driver" && (
          <span className="ml-auto truncate text-muted-foreground">Typing on {strip.label}</span>
        )}
        {strip.kind === "background" && context !== "drawer" && connected && !t.ended && (
          <Button
            variant="outline"
            size="xs"
            className="ml-auto shrink-0"
            onClick={() =>
              void takeoverTerminal(id)
                .then(() => showTerminal(t.sessionId, id))
                .catch((e) => reportTerminalError(String(e)))
            }
          >
            Take over
          </Button>
        )}
        {stripStop && connected && (
          <Button
            variant="ghost"
            size="xs"
            className="ml-auto"
            aria-label={t.stopPending ? `Stop ${stopWhat} now` : `Stop ${stopWhat}`}
            onClick={() => void stopTerminal(id).catch(() => {})}
          >
            <StopIcon className="size-3" />
            {t.stopPending ? "Stop now" : "Stop"}
          </Button>
        )}
      </div>
      {!connected && conn && (
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border/60 bg-muted/40 px-3 text-ui">
          {conn.on && conn.status === "connecting" ? (
            <>
              <Orb state="searching" variant="lighthouse" speed={3} label="Reconnecting" size={14} />
              <span>Reconnecting to {conn.name || machine}…</span>
            </>
          ) : (
            <>
              <SignalSlashIcon className="size-3.5 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{conn.name || machine} is offline</span>
              {server !== LOCAL && (
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => void invoke("set_server_on", { id: server, on: true }, LOCAL).catch(() => {})}
                >
                  Try again
                </Button>
              )}
            </>
          )}
        </div>
      )}
      {connected && t.ended && (
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-ui text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">
            {t.ended.reason === "restart" ? `This terminal ended when ${machine} restarted.` : "This terminal's shell exited."}
          </span>
          <Button
            variant="secondary"
            size="xs"
            onClick={() =>
              void openTerminal(t.sessionId).then((n) => showTerminal(n.sessionId, n.id)).catch(() => {})
            }
          >
            New terminal here
          </Button>
        </div>
      )}
      <ContextMenu onOpenChange={(open) => open && setSelection(screen.selection())}>
        <ContextMenuTrigger asChild>
          <div
            ref={host}
            role="group"
            aria-label={`${t.name} on ${machine}`}
            className={cn(
              "terminal-host relative min-h-0 flex-1 overflow-hidden py-2 pr-2 pl-6",
              (!connected || t.ended) && "terminal-dim",
            )}
          />
        </ContextMenuTrigger>
        <ContextMenuContent className="min-w-44">
          <ContextMenuItem disabled={!selection} onSelect={() => void navigator.clipboard.writeText(selection)}>
            Copy
            <span className="ml-auto pl-4 text-muted-foreground">{IS_MAC ? "⌘C" : "Ctrl+Shift+C"}</span>
          </ContextMenuItem>
          <ContextMenuItem
            disabled={!connected || !!t.ended || (t.background && !t.needsYou)}
            onSelect={() => void navigator.clipboard.readText().then((text) => text && pasteInto(text))}
          >
            Paste
            <span className="ml-auto pl-4 text-muted-foreground">{IS_MAC ? "⌘V" : "Ctrl+Shift+V"}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => setReading(screen.text())}>Read as text</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem
            disabled={!selection}
            onSelect={() => {
              quoteToChat(t.sessionId, t.name, selection);
              screen.term.clearSelection();
            }}
          >
            Add to chat
            {selection && <span className="ml-auto pl-4 text-muted-foreground">{lineCount(selection)}</span>}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <p aria-live="polite" className="sr-only">
        {announce}
      </p>
      <ReadAsText title={t.name} text={reading} onClose={() => setReading(null)} />
    </div>
  );

  function pasteInto(text: string) {
    screen.paste(text);
  }
}

const lineCount = (text: string) => {
  const n = text.replace(/\n+$/, "").split("\n").length;
  return n === 1 ? "1 line" : `${n} lines`;
};

/// What a screen reader hears about a terminal, in words and at most once a
/// second: what the agent ran, how a command ended, a terminal needing the
/// reader. Output itself is xterm's to read.
function useAnnouncer(t: Term | undefined, agent: string): string {
  const [text, setText] = useState("");
  const last = useRef<{ command: string | null; needsYou: boolean } | null>(null);
  const pending = useRef<string[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!t) return;
    const prev = last.current;
    last.current = { command: t.command?.text ?? null, needsYou: t.needsYou };
    if (!prev) return;
    const say: string[] = [];
    if (t.command && t.command.text !== prev.command) {
      say.push(t.command.by === "agent" ? `${agent} ran ${t.command.text}` : `Running ${t.command.text}`);
    }
    if (!t.command && prev.command) {
      say.push(t.lastExit == null ? `${prev.command} finished` : `${prev.command} finished, exit code ${t.lastExit}`);
    }
    if (t.needsYou && !prev.needsYou) say.push(`${t.name}, needs you`);
    if (!say.length) return;
    pending.current.push(...say);
    timer.current ??= setTimeout(() => {
      timer.current = null;
      setText(pending.current.join(". "));
      pending.current = [];
    }, 1000);
  }, [t, agent]);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  return text;
}
