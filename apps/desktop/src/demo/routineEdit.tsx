import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";

import MorePanel from "@/components/MorePanel";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import type { Routine } from "@/types/events";
import "../App.css";

/// A bot's routine opened from the More tab and edited (#64). The question:
/// does a click open it, do name and instructions save while the schedule
/// stays read-only, and does a refused save keep the reader's text.
///
/// The server is faked in the page and does what `routines::rewrite` does:
/// trims both, refuses an empty one, and refuses a name another of the bot's
/// routines holds.

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

const SEED: Routine[] = [
  {
    id: "r1a2b3c4",
    botId: "bot",
    name: "PR watch",
    prompt: "Check CI on every open PR this bot started.\nSay which went red since the last run, and why.",
    schedule: { everyMinutes: 120, days: [] },
    check: "gh pr list --author @me --json number,statusCheckRollup",
    paused: false,
    created: "2026-11-20T09:00:00Z",
    nextRun: at(34),
    lastResult: { outcome: "silent", at: "2026-11-28T08:00:00Z" },
  },
  {
    id: "r5d6e7f8",
    botId: "bot",
    name: "Morning digest",
    prompt: "List what merged yesterday, one line each.",
    schedule: { at: "09:00", days: [0, 1, 2, 3, 4] },
    paused: false,
    created: "2026-11-20T09:00:00Z",
    nextRun: at(60 * 14),
    lastResult: null,
  },
];

function Demo() {
  const [routines, setRoutines] = useState(SEED);
  const [error, setError] = useState<string | null>(null);
  const [failNext, setFailNext] = useState(false);
  const [calls, setCalls] = useState<string[]>([]);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(t);
  }, []);

  const act = async (call: string, change: () => Routine[]) => {
    setCalls((c) => [call, ...c].slice(0, 6));
    try {
      if (failNext) {
        setFailNext(false);
        throw new Error("the server didn't answer");
      }
      setRoutines(change());
      setError(null);
      return true;
    } catch (e) {
      setError(`${call.startsWith("update") ? "Couldn't save it" : "Couldn't change it"}: ${(e as Error).message}`);
      return false;
    }
  };

  const save = (id: string, name: string, prompt: string) =>
    act(`update_routine ${JSON.stringify({ id, name, prompt })}`, () => {
      const [n, p] = [name.trim(), prompt.trim()];
      if (!n || !p) throw new Error("a routine needs a name and a prompt");
      if (routines.some((o) => o.id !== id && o.name.trim().toLowerCase() === n.toLowerCase())) {
        throw new Error(`this bot already has a routine named "${n}" — pick another name`);
      }
      return routines.map((r) => (r.id === id ? { ...r, name: n, prompt: p } : r));
    });

  return (
    <TooltipProvider>
      <div className="flex gap-10 p-10 pb-24">
        {/* The side panel's width, as a bot chat's More tab draws it. */}
        <div data-panel className="flex h-[640px] w-[26rem] shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-background">
          <MorePanel
            shown
            todos={null}
            live={false}
            attachments={null}
            subagents={{
              runs: [],
              selectedId: null,
              resultByCallId: new Map(),
              live: false,
              onSelect: () => {},
              onStopTask: () => {},
            }}
            routines={{
              routines,
              now,
              onPause: (id, paused) =>
                act(`set_routine_paused ${JSON.stringify({ id, paused })}`, () =>
                  routines.map((r) => (r.id === id ? { ...r, paused, nextRun: paused ? null : at(120) } : r)),
                ),
              onDelete: (id) => act(`delete_routine ${JSON.stringify({ id })}`, () => routines.filter((r) => r.id !== id)),
              onSave: save,
              error,
            }}
          />
        </div>
        <div className="flex max-w-md flex-col gap-3 text-ui">
          <h1 className="text-lg font-medium">Routines: open one and edit it</h1>
          <p className="text-muted-foreground">
            Click a card to open it. Save is <code>update_routine</code>, faked here with the server's rules: it trims,
            refuses an empty field, and refuses a name the other routine has.
          </p>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={failNext} onChange={(e) => setFailNext(e.target.checked)} />
            Fail the next call
          </label>
          <button
            type="button"
            className="w-fit cursor-pointer rounded-lg border border-border px-3 py-1.5 hover:bg-accent/50"
            onClick={() =>
              setRoutines((list) =>
                list.map((r) => (r.id === "r1a2b3c4" ? { ...r, prompt: `${r.prompt}\nAlso check the deploy.` } : r)),
              )
            }
          >
            The bot edits PR watch's instructions
          </button>
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground">Calls, newest first</span>
            <pre data-calls className="text-xs whitespace-pre-wrap break-all">
              {calls.join("\n") || "none yet"}
            </pre>
          </div>
        </div>
      </div>
      <DemoThemeBar />
    </TooltipProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Demo />
  </React.StrictMode>,
);
