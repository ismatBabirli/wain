import { Check, ChevronDown, ChevronRight } from "lucide-react";

import TerminalPane from "@/components/terminal/TerminalPane";
import Spinner from "@/components/ui/spinner";
import { backgroundFailed, backgroundRowStatus, backgroundSummary, backgroundTerminals } from "@/lib/backgroundTerminals";
import { existingScreen } from "@/lib/terminalScreen";
import { termTitle, useSessionTerminals, type Term } from "@/lib/terminals";
import { placeOf, setBackgroundSection, useBackgroundSection, useDrawer, usePlaces } from "@/lib/terminalUi";
import { cn } from "@/lib/utils";

/// The right panel's foot (#425): the agent's routine runs, collapsed to a
/// header naming how many need the reader or are running. Expanding lists
/// them; the lit one's output follows read-only, bar a password prompt the
/// reader can answer there — answering keeps it the agent's, and Take over
/// in its strip moves it to a tab. Hidden while the session has no terminal
/// at all; with none of the agent's left, the header still says so.
export default function BackgroundTerminals({
  sessionId,
  agent,
  active,
  drawerOn = false,
}: {
  sessionId: string;
  agent: string;
  /// The panel is on screen. A hidden panel mounts no output pane.
  active: boolean;
  /// The chat's drawer slot is mounted (chat view, no page over it): only
  /// then can the drawer be showing a run this section must not also mount.
  drawerOn?: boolean;
}) {
  const terms = useSessionTerminals(sessionId);
  usePlaces();
  const { open, lit: litId } = useBackgroundSection(sessionId);
  const drawer = useDrawer(sessionId);
  if (terms.length === 0) return null;
  // Needs you first, then running, then the rest — the list's own order.
  // Every run lists here whatever its place; the pane below mounts only
  // while the drawer is not already showing that run, since one screen
  // mounted in both places blanks one pane.
  const rank = (t: Term) => (t.needsYou ? 0 : t.command && !t.ended ? 1 : 2);
  const runs = backgroundTerminals(terms).sort((a, b) => rank(a) - rank(b) || a.number - b.number);
  // The drawer shows its lit terminal (the first of its list when none is picked).
  const drawerHere = terms.filter((t) => !t.kept && placeOf(t.id) === "drawer" && (!t.background || t.needsYou));
  const drawerLit = drawerHere.find((t) => t.id === drawer.lit) ?? drawerHere[0];
  const inDrawer = (t: Term) => t.background && drawerOn && drawer.open && drawerLit?.id === t.id;
  const summary = backgroundSummary(terms);
  const lit = runs.find((t) => t.id === litId) ?? null;

  const toggle = () => {
    const next = !open;
    // First expand picks the run that matters: one needing the reader,
    // else one running, else the first.
    const pick = lit ?? runs.find((t) => t.needsYou) ?? runs.find((t) => t.command && !t.ended) ?? runs[0] ?? null;
    setBackgroundSection(sessionId, { open: next, lit: pick?.id ?? litId });
  };

  return (
    <section aria-label="Background terminals" className="shrink-0 border-t border-border/60">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`Background terminals, ${open ? "expanded" : "collapsed"}, ${summary.text}`}
        onClick={toggle}
        className="flex h-8 w-full items-center gap-1.5 px-3 text-left text-ui text-foreground transition-colors hover:bg-foreground/5"
      >
        {open ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
        <span className="min-w-0 flex-1 truncate font-medium">Background terminals</span>
        {summary.tone === "needs" && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-accent-command" />}
        {summary.tone === "running" && <Spinner className="size-3 shrink-0" />}
        <span className={cn("shrink-0 text-xs", summary.tone === "needs" ? "text-accent-command" : "text-muted-foreground")}>
          {summary.text}
        </span>
      </button>
      {open && runs.length > 0 && (
        <div className="flex flex-col gap-px px-2.5 pb-2.5">
          {runs.map((t) => (
            <span key={t.id} className="contents">
              <RunRow
                t={t}
                selected={t.id === lit?.id}
                onPick={() => {
                  setBackgroundSection(sessionId, { open: true, lit: t.id });
                  if (t.needsYou) requestAnimationFrame(() => requestAnimationFrame(() => existingScreen(t.id)?.focus()));
                }}
              />
              {t.id === lit?.id && active && !inDrawer(t) && (
                <div
                  className={cn(
                    "mt-1.5 mb-1 flex h-[320px] shrink-0 flex-col overflow-hidden rounded-xl border",
                    t.needsYou ? "border-accent-command/50" : "border-border/60",
                  )}
                >
                  <TerminalPane key={t.id} id={t.id} active={active} agent={agent} context="panel" />
                </div>
              )}
            </span>
          ))}
        </div>
      )}
    </section>
  );
}

/// One background run: its mark, what it runs, and its state in words.
function RunRow({ t, selected, onPick }: { t: Term; selected: boolean; onPick: () => void }) {
  const status = backgroundRowStatus(t);
  const title = termTitle(t);
  return (
    <button
      type="button"
      aria-current={selected || undefined}
      aria-label={t.needsYou ? `${title}, needs you` : `${title}, ${status.text.toLowerCase()}, read only`}
      onClick={onPick}
      className={cn(
        "flex h-[30px] w-full shrink-0 items-center gap-2 rounded-lg px-2 text-left text-ui transition-colors",
        selected ? "bg-sidebar-accent" : "hover:bg-sidebar-accent",
      )}
    >
      <RunMark t={t} />
      <span className="min-w-0 flex-1 truncate text-foreground">{title}</span>
      <span className={cn("shrink-0 text-xs", status.tone === "needs" ? "text-accent-command" : "text-muted-foreground")}>
        {status.text}
      </span>
    </button>
  );
}

function RunMark({ t }: { t: Term }) {
  if (t.needsYou) return <span aria-hidden className="size-2 shrink-0 rounded-full bg-accent-command" />;
  if (t.command && !t.ended) return <Spinner className="size-3 shrink-0" />;
  if (backgroundFailed(t)) return <span aria-hidden className="flex size-3.5 shrink-0 items-center justify-center rounded-full bg-destructive text-[0.5625rem] font-bold text-white">!</span>;
  return <Check aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}
