import { mockIPC } from "@tauri-apps/api/mocks";
import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";

import LeftoverServers from "@/components/settings/LeftoverServers";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import type { LeftoverServer } from "@/lib/leftovers";
import "../App.css";

/// Settings → Servers' leftover dev servers (#394), with the hosting machine
/// stubbed: one verified leftover whose cleanup is pending, one candidate
/// read off its working directory. Stop removes the row here, down to the
/// empty state; the log under the page is what Rust was asked.

let rows: LeftoverServer[] = [
  {
    pid: 8123,
    port: 5173,
    process: "node",
    cwd: "/Users/me/project",
    sessionId: "ended-1",
    sessionTitle: "Add the settings page",
    born: "8123001",
    verified: true,
    pending: true,
  },
  {
    pid: 8456,
    port: 8000,
    process: "python3",
    cwd: "/Users/me/project/tools",
    sessionId: "ended-2",
    sessionTitle: "Screenshot script",
    born: "8456002",
    verified: false,
    pending: false,
  },
];
const listeners = new Set<(line: string) => void>();
const log = (line: string) => listeners.forEach((l) => l(line));

mockIPC(async (cmd, args) => {
  const call =
    cmd === "server_invoke"
      ? (args as { cmd: string; args: Record<string, unknown> })
      : { cmd, args: args as Record<string, unknown> };
  if (call.cmd === "list_servers") return [];
  if (call.cmd === "list_leftover_servers") return rows;
  if (call.cmd === "stop_leftover_server") {
    const { pid, port } = call.args as { pid: number; port: number };
    rows = rows.filter((r) => !(r.pid === pid && r.port === port));
    log(`stop_leftover_server pid=${pid} port=${port} → stopped`);
    return true;
  }
  return null;
});

function Demo() {
  const [lines, setLines] = useState<string[]>([]);
  const [gone, setGone] = useState(false);
  useEffect(() => {
    const add = (line: string) => {
      setLines((l) => [...l, line]);
      setGone(rows.length === 0);
    };
    listeners.add(add);
    return () => void listeners.delete(add);
  }, []);
  return (
    <TooltipProvider>
      <DemoThemeBar />
      <main className="mx-auto flex max-w-[640px] flex-col gap-7 p-10">
        <header className="flex flex-col gap-1.5">
          <h1 className="text-xl font-semibold">Leftover dev servers</h1>
          <p className="text-ui text-muted-foreground">
            Servers an ended chat left on this machine. Verified ones are tied to that chat by a cleanup record;
            candidates matched only by working directory and are left running until stopped here.
          </p>
        </header>
        <LeftoverServers machines={["local"]} />
        {gone && <p className="text-ui text-muted-foreground">Both stopped — reload for the full list again.</p>}
        {lines.length > 0 && (
          <pre className="rounded-md border border-border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap">{lines.join("\n")}</pre>
        )}
      </main>
    </TooltipProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Demo />
  </React.StrictMode>,
);
