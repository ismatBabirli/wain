import { mockIPC } from "@tauri-apps/api/mocks";
import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";

import NewBotDialog from "@/components/NewBotDialog";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import { LOCAL } from "@/lib/transport";
import type { ApprovalPolicy, Bot, Harness, SessionIndexItem } from "@/types/events";
import "../App.css";

/// The New bot and Edit bot dialogs with their stance picker, the server
/// stubbed. The log under the page is what each Create or Save sent: a new
/// bot starts on what the picker shows, Auto unless moved, and Save carries
/// `permissionMode` only when the reader moved it.

const bots: Bot[] = [
  { id: "ops", name: "Ops", path: "/home/demo/.wain/bots/ops", created: "", avatar: { shape: "round", hue: 250 } },
  { id: "scout", name: "Scout", path: "/home/demo/.wain/bots/scout", created: "", avatar: { shape: "cloud", hue: 145 } },
];
const chatOf = (stance: ApprovalPolicy, harness: Harness) =>
  ({ sessionId: "ops-chat", cwd: bots[0].path, projectPath: bots[0].path, harness, permissionMode: stance }) as SessionIndexItem;

const listeners = new Set<(line: string) => void>();
const log = (line: string) => listeners.forEach((l) => l(line));

mockIPC(async (cmd, args) => {
  const call = cmd === "server_invoke" ? (args as { cmd: string; args: Record<string, unknown> }) : { cmd, args: args as Record<string, unknown> };
  const a = call.args ?? {};
  switch (call.cmd) {
    case "list_servers":
      return [];
    case "list_bots":
      return bots;
    case "create_bot":
      log(`create_bot name=${JSON.stringify(a.name)}`);
      return { id: "new", name: a.name, path: "/home/demo/.wain/bots/new", created: "", avatar: a.avatar };
    case "start_bot":
      log(`start_bot harness=${a.harness} permissionMode=${a.permissionMode}`);
      return chatOf(a.permissionMode as ApprovalPolicy, a.harness as Harness);
    case "edit_bot":
      log(`edit_bot name=${JSON.stringify(a.name)} permissionMode=${"permissionMode" in a ? a.permissionMode : "(not sent)"}`);
      return bots.find((b) => b.id === a.id);
    default:
      return null;
  }
});

const HARNESSES: Harness[] = ["claude_code", "codex", "grok", "pi"];

function Demo() {
  const [lines, setLines] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Bot | null>(null);
  const [chat, setChat] = useState<SessionIndexItem | undefined>();
  const [harness, setHarness] = useState<Harness>("claude_code");
  useEffect(() => {
    const add = (line: string) => setLines((l) => [...l, line]);
    listeners.add(add);
    return () => void listeners.delete(add);
  }, []);

  const openWith = (bot: Bot | null, withChat?: SessionIndexItem) => {
    setEditing(bot);
    setChat(withChat);
    setOpen(true);
  };

  return (
    <TooltipProvider>
      <DemoThemeBar />
      <main className="mx-auto flex max-w-[640px] flex-col gap-5 p-10">
        <h1 className="text-xl font-semibold">Bot permission</h1>
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-ui text-muted-foreground">
            Composer agent{" "}
            <select value={harness} onChange={(e) => setHarness(e.target.value as Harness)} className="ml-1">
              {HARNESSES.map((h) => (
                <option key={h}>{h}</option>
              ))}
            </select>
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => openWith(null)}>
            New bot
          </Button>
          <Button size="sm" variant="outline" onClick={() => openWith(bots[0], chatOf("plan", harness))}>
            Edit Ops (chat on Plan)
          </Button>
          <Button size="sm" variant="outline" onClick={() => openWith(bots[1])}>
            Edit Scout (no chat yet)
          </Button>
        </div>
        <pre data-testid="log" className="text-xs whitespace-pre-wrap text-muted-foreground">
          {lines.join("\n") || "nothing sent yet"}
        </pre>
      </main>
      <NewBotDialog
        spaces={[]}
        initialSpace={null}
        open={open}
        onOpenChange={setOpen}
        editing={editing}
        chat={chat}
        server={LOCAL}
        onServerChange={() => {}}
        // The composer's model picker, faked: only the agent matters here.
        picker={
          <Button type="button" variant="ghost" size="sm" className="px-1.5 text-ui text-muted-foreground">
            {harness}
          </Button>
        }
        pick={{ harness, model: "default", effort: null, fast: false }}
        onStarted={() => {}}
        onCloudStart={() => {}}
      />
    </TooltipProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Demo />
  </React.StrictMode>,
);
