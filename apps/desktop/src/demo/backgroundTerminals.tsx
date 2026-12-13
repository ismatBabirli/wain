import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";

import TerminalNeedsYou from "@/components/chat/TerminalNeedsYou";
import BackgroundTerminals from "@/components/terminal/BackgroundTerminals";
import TerminalDrawer from "@/components/terminal/TerminalDrawer";
import TerminalPane from "@/components/terminal/TerminalPane";
import RightPanel, { TabBody } from "@/components/RightPanel";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import { adoptTerminal, type Term } from "@/lib/terminals";
import {
  setBackgroundSection,
  setDrawer,
  setPlace,
  setTerminalOpener,
  setTerminalSettings,
  terminalSettings,
} from "@/lib/terminalUi";
import type { TerminalInfo } from "@/types/events";
import "../App.css";

/// Background terminals (#425) against its Paper boards: "Wain — Design
/// System" › Desktop (p-2-0) › "Background terminals — Desktop, tabs, a run
/// needs you, dark" (a6BEE), "… Open terminal lands on the run, dark"
/// (a6BM9), "… tabs, Take over makes it a tab, dark" (a6BUN) and the drawer
/// boards (a6C0O, a6C8X, a6CHG). Scenes by URL: default the panel expanded
/// on the run that needs you, ?scene=collapsed, ?scene=drawer, and Take over
/// itself flips the run to yours wherever it is clicked.
/// The bridge is stubbed outside the components, so nothing in src/ carries
/// a demo seam: attach answers the boards' output, the server list names
/// worker-ai connected, and takeover is the server's null.

const SERVER = "worker-ai";
const SESSION = "demo-session";

const base: TerminalInfo = {
  id: "t-sudo",
  sessionId: SESSION,
  number: 3,
  name: "Terminal 3",
  customName: false,
  openedBy: "agent",
  cwd: "/home/dev/linear-sync",
  createdAt: "2026-12-13T09:00:00Z",
  kept: false,
  ended: null,
  command: { text: "sudo apt install ffmpeg", by: "agent", since: "2026-12-13T09:01:00Z" },
  lastCommand: null,
  lastExit: null,
  ports: [],
  waiting: "password",
  needsYou: true,
  agent: { state: "running", command: "sudo apt install ffmpeg" },
  stopPending: false,
  cols: 80,
  rows: 24,
  driver: null,
  end: 0,
  integrated: true,
  private: false,
  background: true,
};

const OUTPUT: Record<string, string> = {
  "t-sudo": "~/linear-sync ❯ sudo apt install ffmpeg\n[sudo] password for dev: ",
  "t-test": "pnpm test src/linear\n\n ✓ sync.test.ts (4 tests) 812ms\n\n Test Files  1 passed (1)\n      Tests  4 passed (4)\n",
  "t-dev": "vite dev\n\n  VITE v8 ready in 240 ms\n\n  ➜  Local:   http://localhost:5173/\n",
};

const terms: TerminalInfo[] = [
  base,
  {
    ...base,
    id: "t-test",
    number: 1,
    name: "Terminal",
    command: null,
    waiting: null,
    needsYou: false,
    agent: null,
    lastCommand: "pnpm test src/linear",
    lastExit: 0,
  },
  {
    ...base,
    id: "t-dev",
    number: 2,
    name: "Terminal 2",
    command: { text: "pnpm dev", by: "agent", since: "2026-12-13T09:02:00Z" },
    waiting: null,
    needsYou: false,
    agent: null,
  },
  {
    ...base,
    id: "t-user",
    number: 4,
    name: "Terminal 4",
    openedBy: "user",
    background: false,
    command: { text: "npm run dev", by: "user", since: "2026-12-13T09:03:00Z" },
    waiting: null,
    needsYou: false,
    agent: null,
  },
];

let callbackId = 0;
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  transformCallback: () => ++callbackId,
  metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
  invoke: async (cmd: string, args: Record<string, unknown>) => {
    // Terminal calls ride `server_invoke` to their server (transport.ts).
    if (cmd === "server_invoke") {
      const inner = args as { cmd: string; args: Record<string, unknown> };
      return (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke(inner.cmd, inner.args ?? {});
    }
    if (cmd.startsWith("plugin:event|")) return 1;
    if (cmd === "list_servers") {
      return [{ id: SERVER, name: SERVER, status: "connected", on: true, cloud: false, cloudBot: false, via: null }];
    }
    if (cmd === "terminal_attach") {
      const info = terms.find((t) => t.id === args.id) ?? base;
      const data = OUTPUT[info.id] ?? "";
      return {
        info: { ...info, end: new TextEncoder().encode(data).length },
        start: 0,
        items: [{ id: info.id, at: 0, end: new TextEncoder().encode(data).length, data }],
      };
    }
    if (
      cmd === "terminal_takeover" ||
      cmd === "terminal_resize" ||
      cmd === "terminal_detach" ||
      cmd === "terminal_input" ||
      cmd === "list_open_apps"
    ) {
      return cmd === "list_open_apps" ? [] : null;
    }
    return null;
  },
};

(window as unknown as { __TAURI_EVENT_PLUGIN_INTERNALS__: unknown }).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
  unregisterListener: () => {},
};

for (const t of terms) adoptTerminal(t, SERVER);
setPlace("t-test", "tab");
setPlace("t-dev", "tab");
setPlace("t-user", "tab");

const scene = new URLSearchParams(location.search).get("scene") ?? "panel";

function ChatColumn({ taken }: { taken: boolean }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col px-6 pt-6">
      <p className="text-center text-ui text-muted-foreground">Today 14:02</p>
      <div className="mx-auto mt-4 w-full max-w-2xl space-y-4">
        <div className="ml-auto w-fit max-w-md rounded-2xl bg-primary px-4 py-2.5 text-chat text-primary-foreground">
          The Linear sync drops the cursor after a retry. Fix it and open a PR.
        </div>
        <p className="text-ui text-muted-foreground">
          Edited <span className="font-mono text-foreground">src/linear/sync.ts</span>
        </p>
        <p className="text-ui text-muted-foreground">
          Ran <span className="font-mono text-foreground">pnpm test src/linear</span>
        </p>
        <p className="text-chat">
          Tests pass. Attachments need ffmpeg, and installing it on {SERVER} needs sudo.
        </p>
        <p className="flex items-center gap-1.5 text-ui text-muted-foreground">
          <span aria-hidden className="size-1.5 rounded-full bg-accent-command" />
          Waiting for you <span className="font-mono text-foreground">sudo apt install ffmpeg</span>
        </p>
        <TerminalNeedsYou sessionId={SESSION} />
      </div>
      {taken && (
        <p className="mx-auto mt-4 w-full max-w-2xl text-ui text-muted-foreground">
          You took over sudo apt install ffmpeg · it's in a tab now
        </p>
      )}
      <div className="mt-auto w-full max-w-3xl self-center pb-5">
        <div className="rounded-2xl border border-border bg-card px-4 py-3 text-ui text-muted-foreground">
          Follow-up. @bots. /skills. &amp;tasks.
        </div>
      </div>
    </div>
  );
}

function Demo() {
  const [taken, setTaken] = useState(false);
  const [, setOpened] = useState<string | null>(null);

  useEffect(() => {
    setTerminalOpener((_sessionId, id) => {
      setOpened(id);
      setTaken(true);
    });
    if (scene === "drawer") {
      setTerminalSettings({ ...terminalSettings(), place: "drawer" });
      setPlace("t-sudo", "drawer");
      setPlace("t-user", "drawer");
      setDrawer(SESSION, { open: true, lit: "t-sudo" });
    } else {
      setBackgroundSection(SESSION, { open: scene !== "collapsed", lit: "t-sudo" });
    }
  }, []);

  if (scene === "drawer") {
    return (
      <div className="flex h-screen">
        <div className="flex min-w-0 flex-1 flex-col">
          <ChatColumn taken={taken} />
          <TerminalDrawer sessionId={SESSION} agent="Claude Code" active />
        </div>
        <RightPanel
          open
          tab="changes"
          onTabChange={() => {}}
          tabs={["pr", "changes", "more"]}
          cwd="/home/dev/linear-sync"
          footer={<BackgroundTerminals sessionId={SESSION} agent="Claude Code" active />}
        >
          <TabBody active>
            <ChangesBody />
          </TabBody>
          <TabBody active={false}>{null}</TabBody>
          <TabBody active={false}>{null}</TabBody>
        </RightPanel>
      </div>
    );
  }

  return (
    <div className="flex h-screen">
      <div className="flex min-w-0 flex-1 flex-col">
        {taken ? (
          <>
            <div className="flex h-9 items-center gap-1 px-3 text-ui">
              <span className="rounded-md bg-foreground/8 px-2.5 py-1">Fix the Linear sync</span>
              <span className="rounded-md bg-foreground/15 px-2.5 py-1">sudo apt install ffmpeg</span>
              <span className="rounded-md px-2.5 py-1 text-muted-foreground">npm run dev</span>
            </div>
            <div className="flex min-h-0 flex-1 flex-col">
              <TerminalPane id="t-sudo" active agent="Claude Code" />
            </div>
          </>
        ) : (
          <ChatColumn taken={taken} />
        )}
      </div>
      <RightPanel
        open
        tab="changes"
        onTabChange={() => {}}
        tabs={["pr", "changes", "more"]}
        cwd="/home/dev/linear-sync"
        footer={<BackgroundTerminals sessionId={SESSION} agent="Claude Code" active />}
      >
        <TabBody active>
          <ChangesBody />
        </TabBody>
        <TabBody active={false}>{null}</TabBody>
        <TabBody active={false}>{null}</TabBody>
      </RightPanel>
    </div>
  );
}

function ChangesBody() {
  return (
    <>
      <div className="flex shrink-0 items-center gap-2 px-[18px] pt-1.5 pb-2 text-ui">
        <span className="min-w-0 flex-1 truncate font-medium">1 file changed this turn</span>
        <span className="text-xs text-accent-add">+18</span>
        <span className="text-xs text-destructive">−6</span>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto px-2.5 pb-2.5">
        <div className="flex h-[30px] items-center gap-2 rounded-lg px-2 text-ui">
          <span className="shrink-0">sync.ts</span>
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">src/linear</span>
          <span className="text-xs text-accent-add">+18</span>
          <span className="text-xs text-destructive">−6</span>
        </div>
      </div>
    </>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <TooltipProvider>
      <Demo />
      <DemoThemeBar />
    </TooltipProvider>
  </React.StrictMode>,
);

// Adopted terms are the demo's server list; the type rides along unused.
export type DemoTerm = Term;
