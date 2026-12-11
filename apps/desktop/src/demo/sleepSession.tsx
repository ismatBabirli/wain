import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import { Moon } from "lucide-react";

import ChatInput from "@/components/ChatInput";
import { RowMenu } from "@/components/Sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import "../App.css";

/// A sleeping session (#396): the wake bar where the composer would stand,
/// history readable above it, and Sleep/Wake in a row's menu. The server is
/// faked in the page; the components are the real ones. Right-click a row
/// for its menu — the awake row's opens on its own so the item is in frame.

(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  transformCallback: () => 0,
  invoke: async (cmd: string) => {
    if (cmd === "plugin:event|listen") return 0;
    throw new Error(`demo: nothing stubbed for ${cmd}`);
  },
};

function Demo() {
  const [log, setLog] = useState<string[]>([]);
  const say = (line: string) => setLog((prev) => [...prev, line]);

  useEffect(() => {
    // Open the awake row's menu so the Sleep item is visible without a click.
    const row = document.querySelector<HTMLElement>('[data-row="awake"]');
    row?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  }, []);

  const row = (id: string, title: string, sleeping: boolean) => (
    <RowMenu
      onFork={() => say(`${title}: Fork`)}
      forkDisabled={false}
      aside={false}
      onSetAside={(v) => say(`${title}: Set aside ${v}`)}
      onDelete={() => say(`${title}: Delete`)}
      onMarkUnread={() => say(`${title}: Mark unread`)}
      sleep={{
        sleeping,
        toggle: () => say(`${title}: ${sleeping ? "Wake session" : "Sleep session"}`),
      }}
    >
      <div
        data-row={id}
        className="flex items-center gap-1.5 rounded-md px-2 py-1.5"
        style={{ opacity: sleeping ? 0.3 : 1 }}
      >
        <span className="truncate text-session-title">{title}</span>
        {sleeping && <Moon aria-label="Asleep" className="size-3 shrink-0 text-muted-foreground" />}
      </div>
    </RowMenu>
  );

  return (
    <TooltipProvider>
      <div className="flex h-full">
        <div className="w-64 shrink-0 border-r border-border p-3">
          <p className="px-2 pb-2 text-xs text-muted-foreground">
            Right-click a row. The awake row&rsquo;s menu opens itself.
          </p>
          {row("awake", "Add retry to the upload client", false)}
          {row("asleep", "Boat sandbox warning card", true)}
          {log.length > 0 && (
            <pre className="mt-4 px-2 text-xs text-muted-foreground">{log.join("\n")}</pre>
          )}
        </div>

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex-1 overflow-y-auto">
            <div className="mx-auto flex max-w-3xl flex-col gap-4 px-6 pt-6">
              <p className="text-prompt">Set the codeword to &ldquo;harbour&rdquo; and reply with just the codeword.</p>
              <p className="text-prompt">harbour</p>
              <p className="text-xs text-muted-foreground">
                The history above stays readable while the session sleeps. Only sending is gone,
                until the wake.
              </p>
            </div>
          </div>
          <ChatInput
            onSend={() => say("send (unreachable while asleep)")}
            cwd="/Users/you/code/acme"
            sessionId="demo-sleep"
            sleeping
            onWake={() => say("Wake session (composer)")}
          />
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
