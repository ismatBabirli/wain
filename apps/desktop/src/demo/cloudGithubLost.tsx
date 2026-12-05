import React from "react";
import ReactDOM from "react-dom/client";

import EventRow from "@/components/chat/EventRow";
import UserMessage from "@/components/chat/UserMessage";
import AssistantMessage from "@/components/chat/AssistantMessage";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import type { AgentEvent } from "@/types/events";
import "../App.css";

/// A Cloud task's line when its machine loses GitHub (#254), in each of its
/// three causes, under the turn it ended — the "Task lost access" boards.
/// Link GitHub logs the page it would open.

const opened: string[] = [];

/// Stubbed outside the components, so nothing in `src/` carries a demo seam.
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  transformCallback: () => 0,
  invoke: async (called: string, given: Record<string, unknown>) => {
    const cmd = called === "server_invoke" ? (given.cmd as string) : called;
    if (cmd === "cloud_orgs") return { linkGithubUrl: "https://www.wainhq.com/app/link-github" };
    if (cmd === "plugin:opener|open_url") {
      opened.push(String(given.url));
      document.title = `opened ${given.url}`;
      return null;
    }
    if (cmd === "plugin:event|listen") return 0;
    return null;
  },
};

const lost = (seq: number, reason: string, message: string): AgentEvent =>
  ({
    id: `e${seq}`,
    sessionId: "demo",
    harness: "claude_code",
    seq,
    ts: "2026-12-05T13:48:00Z",
    turnId: null,
    subagent: null,
    payload: { type: "cloud_github_lost", repo: "plorigo/wain", reason, message },
  }) as AgentEvent;

const LINES = [
  lost(1, "unlinked", "Lost access to plorigo/wain: your GitHub account is no longer linked."),
  lost(2, "no_push", "Lost access to plorigo/wain: you can't push to it any more."),
  lost(3, "app_removed", "Lost access to plorigo/wain: the Wain GitHub App was removed from plorigo."),
];

function Demo() {
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <div className="flex shrink-0 items-center gap-4 border-b border-border px-4 py-2">
        <DemoThemeBar />
      </div>
      <div className="mx-auto flex w-full max-w-[768px] flex-col gap-5 px-4 py-10">
        <UserMessage text="The login page sends you back to itself after sign-in. Fix it and open a PR." />
        <AssistantMessage text="Fixed: the callback kept the old return URL. PR #231 is open and its checks are running." />
        {LINES.map((event) => (
          <div key={event.id} data-reason={event.payload.type === "cloud_github_lost" ? event.payload.reason : ""}>
            <EventRow event={event} resultByCallId={new Map()} />
          </div>
        ))}
      </div>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <TooltipProvider>
      <Demo />
    </TooltipProvider>
  </React.StrictMode>,
);
