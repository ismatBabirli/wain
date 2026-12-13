import { ChevronDown, ChevronUp, Maximize2, Plus, X } from "lucide-react";
import { useRef } from "react";

import ShortcutKeys from "@/components/ShortcutKeys";
import { TerminalIcon, TerminalMarks, terminalWords } from "@/components/terminal/TerminalMarks";
import TerminalPane from "@/components/terminal/TerminalPane";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { closeTerminal } from "@/lib/terminalAsk";
import { takeoverTerminal, termTitle, useSessionTerminals } from "@/lib/terminals";
import {
  newTerminal,
  placeOf,
  reportTerminalError,
  setDrawer,
  setDrawerHeight,
  setPlace,
  showTerminal,
  useDrawer,
  useDrawerHeight,
  usePlaces,
  useSeen,
} from "@/lib/terminalUi";
import { cn } from "@/lib/utils";

const ICON_BUTTON =
  "flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground";

/// The session's terminals under the composer, for a reader who set Open
/// terminals in to Drawer. Collapsed it is one row that still wears every
/// terminal's marks; open it takes the bottom of the sheet, one height for
/// the whole app. Nothing at all while the session has no terminal here.
/// A background run (#425) earns a drawer entry only while it needs the
/// reader — "Needs you" — and loses it once answered or taken over.
export default function TerminalDrawer({ sessionId, agent, active }: { sessionId: string; agent: string; active: boolean }) {
  usePlaces();
  useSeen();
  const all = useSessionTerminals(sessionId);
  const here = all.filter((t) => !t.kept && placeOf(t.id) === "drawer" && (!t.background || t.needsYou));
  const drawer = useDrawer(sessionId);
  const height = useDrawerHeight();
  const drag = useRef<{ y: number; h: number } | null>(null);
  if (here.length === 0) return null;
  const lit = here.find((t) => t.id === drawer.lit) ?? here[0];
  const open = drawer.open;

  return (
    <section aria-label="Terminals" className="flex shrink-0 flex-col border-t border-border/60">
      {open && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize terminals"
          className="-mt-1 h-2 shrink-0 cursor-row-resize"
          onPointerDown={(e) => {
            drag.current = { y: e.clientY, h: height };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => drag.current && setDrawerHeight(drag.current.h + drag.current.y - e.clientY)}
          onPointerUp={() => (drag.current = null)}
        />
      )}
      <div role="tablist" className="flex h-8 shrink-0 items-center gap-0.5 px-2">
        {here.map((t) => {
          const isLit = open && t.id === lit.id;
          return (
            <div
              key={t.id}
              className={cn(
                "group flex h-6 min-w-0 max-w-56 items-center gap-1.5 rounded-md pr-1 pl-2 text-ui",
                isLit ? "bg-foreground/8 text-foreground" : "text-muted-foreground hover:bg-foreground/5",
              )}
            >
              <button
                type="button"
                role="tab"
                aria-selected={isLit}
                aria-label={terminalWords(t, termTitle(t))}
                className="flex min-w-0 items-center gap-1.5"
                onClick={() => {
                  setDrawer(sessionId, { open: true, lit: t.id });
                  showTerminal(sessionId, t.id);
                }}
              >
                <TerminalIcon t={t} className="size-3.5" />
                <span className="truncate">{termTitle(t)}</span>
                {t.background ? (
                  <span className="shrink-0 text-xs text-accent-command">Needs you</span>
                ) : (
                  <TerminalMarks t={t} lit={isLit && active} />
                )}
              </button>
              {!t.background && (
                <button
                  type="button"
                  aria-label={`Close ${t.name}`}
                  className="hidden size-4 items-center justify-center rounded text-muted-foreground group-hover:flex hover:text-foreground"
                  onClick={() => closeTerminal(t.id)}
                >
                  <X className="size-3" />
                </button>
              )}
            </div>
          );
        })}
        <button type="button" aria-label="New terminal" className={ICON_BUTTON} onClick={() => void newTerminal(sessionId, "drawer")}>
          <Plus className="size-3.5" />
        </button>
        <span className="flex-1" />
        {open && lit.background && (
          <button
            type="button"
            className="flex h-6 shrink-0 items-center px-2 text-ui text-foreground transition-colors hover:bg-foreground/5"
            onClick={() =>
              void takeoverTerminal(lit.id)
                .then(() => showTerminal(sessionId, lit.id))
                .catch((e) => reportTerminalError(String(e)))
            }
          >
            Take over
          </button>
        )}
        {open && !lit.background && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="Move to a tab"
                className={ICON_BUTTON}
                onClick={() => {
                  setPlace(lit.id, "tab");
                  showTerminal(sessionId, lit.id);
                }}
              >
                <Maximize2 className="size-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">Move to a tab</TooltipContent>
          </Tooltip>
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={open ? "Hide terminals" : "Show terminals"}
              aria-expanded={open}
              className={ICON_BUTTON}
              onClick={() => (open ? setDrawer(sessionId, { open: false }) : showTerminal(sessionId, lit.id))}
            >
              {open ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
            </button>
          </TooltipTrigger>
          <TooltipContent side="top">
            {open ? "Hide terminals" : "Show terminals"}
            <ShortcutKeys ids={["terminal.toggle"]} />
          </TooltipContent>
        </Tooltip>
      </div>
      {open && (
        <div className="flex min-h-0 flex-col" style={{ height }}>
          <TerminalPane key={lit.id} id={lit.id} active={active} agent={agent} context="drawer" />
        </div>
      )}
    </section>
  );
}
