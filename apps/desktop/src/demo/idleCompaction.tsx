import React, { useState } from "react";
import ReactDOM from "react-dom/client";

import ChatInput from "@/components/ChatInput";
import EventRow from "@/components/chat/EventRow";
import CompactPhaseLine from "@/components/chat/CompactPhaseLine";
import IdleCompactionSettings from "@/components/settings/IdleCompactionSettings";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import type { CompactPhase } from "@/lib/compactPhase";
import type { AgentEvent } from "@/types/events";
import "../App.css";

/// Idle compaction's surfaces (#515), over the approved board's states: the
/// settled row in both reasons, with counts and without, a manual compaction
/// keeping today's row; the dock line in its three phases above the real
/// composer; and the Agents switch, stubbed here, on then off.

let idleCompaction = true;

(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  transformCallback: () => 0,
  invoke: async (cmd: string, args?: { cmd?: string; args?: { enabled?: boolean } }) => {
    if (cmd === "plugin:event|listen") return 0;
    // Core commands reach the page as one `server_invoke` naming the real one.
    if (cmd === "server_invoke") {
      if (args?.cmd === "idle_compaction_enabled") return idleCompaction;
      if (args?.cmd === "set_idle_compaction") {
        idleCompaction = args.args?.enabled ?? idleCompaction;
        return idleCompaction;
      }
    }
    throw new Error(`demo: nothing stubbed for ${cmd}`);
  },
};

const compacted = (
  id: string,
  reason: string | null,
  preTokens: number | null,
  postTokens: number | null,
  error: string | null = null,
): AgentEvent =>
  ({
    id,
    sessionId: "demo",
    harness: "claude_code",
    seq: 1,
    ts: new Date().toISOString(),
    turnId: null,
    subagent: null,
    payload: {
      type: "context_compacted",
      trigger: "manual",
      preTokens,
      postTokens,
      durationMs: null,
      ...(reason ? { reason } : {}),
      ...(error ? { error } : {}),
    },
  }) as AgentEvent;

const ROWS: AgentEvent[] = [
  compacted("r1", "idle", 152_000, 16_000),
  compacted("r2", "before_sending", 152_000, 16_000),
  compacted("r3", "idle", null, null),
  compacted("r4", null, 152_000, 16_000),
  compacted(
    "r5",
    null,
    null,
    null,
    "Auto-compaction failed: prompt is too long: 152000 tokens (context limit 131072)",
  ),
];

const PHASES: (CompactPhase | null)[] = [null, "compacting", "sending", "failed"];

function Demo() {
  const [phase, setPhase] = useState<CompactPhase | null>("compacting");

  return (
    <TooltipProvider>
      <div className="flex h-screen flex-col">
        <div className="flex-1 overflow-y-auto">
          <div className="mx-auto flex max-w-3xl flex-col gap-6 px-6 pt-6 pb-6">
            <section className="flex flex-col gap-2">
              <h2 className="text-ui font-semibold text-foreground">Transcript rows</h2>
              {ROWS.map((event) => (
                <EventRow key={event.id} event={event} resultByCallId={new Map()} />
              ))}
            </section>

            <section className="flex flex-col gap-2">
              <h2 className="text-ui font-semibold text-foreground">Settings → Agents → Chats</h2>
              <IdleCompactionSettings />
            </section>

            <section className="flex flex-col gap-2">
              <h2 className="text-ui font-semibold text-foreground">Composer dock</h2>
              <div className="flex gap-2">
                {PHASES.map((p) => (
                  <Button
                    key={p ?? "none"}
                    type="button"
                    size="sm"
                    variant={phase === p ? "default" : "secondary"}
                    onClick={() => setPhase(p)}
                  >
                    {p ?? "None"}
                  </Button>
                ))}
              </div>
            </section>
          </div>
        </div>
        <ChatInput
          onSend={() => setPhase(null)}
          cwd="/Users/you/code/acme"
          sessionId="demo-idle-compaction"
          pending={phase ? <CompactPhaseLine phase={phase} /> : null}
        />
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
