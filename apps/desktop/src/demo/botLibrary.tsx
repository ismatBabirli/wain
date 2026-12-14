import { mockIPC } from "@tauri-apps/api/mocks";
import React, { useState } from "react";
import ReactDOM from "react-dom/client";

import MorePanel from "@/components/MorePanel";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import type { Library } from "@/types/events";
import "../App.css";

/// A bot's Library in its More tab (#136), two bots side by side: one with a
/// glance's worth, which draws no search or filter, and one past ten, which
/// draws both and Load more. Right-click a row to pin, copy or remove; click
/// a markdown doc to read and edit it in place. Pins and removes change the
/// copy held here; `read_doc` and `save_doc` are answered from `DOCS`, with
/// "The bot rewrites the plan" standing in for a file moving under an edit.

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const DOCS: Record<string, string> = {
  "/bots/scout/docs/plan.md": "# December plan\n\n- Ship the Library on the phones\n- Weekly review every Monday\n\n## Open questions\n\nWhich dashboards go in it?\n",
  "/bots/scout/docs/marketing/weekly-review.md": "# Weekly review\n\nSignups up 12% on last week.\n",
  "/bots/ops/docs/runbook.md": "# Runbook\n\nRestart the box with `sudo systemctl restart wain`.\n",
};

const FEW: Library = {
  docs: [
    { path: "/bots/scout/docs/plan.md", rel: "plan.md", title: "December plan", modified: ago(2) },
    { path: "/bots/scout/docs/marketing/weekly-review.md", rel: "marketing/weekly-review.md", title: "Weekly review", modified: ago(26) },
  ],
  items: [
    { id: "l1", kind: "link", target: "http://100.66.247.24:4401/", title: "Weekly review dashboard", added: ago(5) },
    { id: "f1", kind: "file", target: "/Users/me/out/q4-chart.png", title: "Q4 signups chart", added: ago(30) },
  ],
  pinned: ["doc:plan.md"],
};

const MANY: Library = {
  docs: [
    { path: "/bots/ops/docs/runbook.md", rel: "runbook.md", title: "Runbook", modified: ago(1) },
    ...["incident-0412", "incident-0419", "incident-0503", "capacity", "costs-nov"].map((n, i) => ({
      path: `/bots/ops/docs/reports/${n}.md`,
      rel: `reports/${n}.md`,
      modified: ago(10 + i * 20),
    })),
    { path: "/bots/ops/docs/notes/oncall.txt", rel: "notes/oncall.txt", modified: ago(50) },
  ],
  items: [
    { id: "a1", kind: "link", target: "https://grafana.example.com/d/api", title: "API latency", added: ago(3) },
    { id: "a2", kind: "link", target: "http://localhost:4401/", added: ago(8) },
    { id: "a3", kind: "file", target: "/var/log/deploy.log", title: "Last deploy log", added: ago(40) },
    { id: "a4", kind: "file", target: "/Users/me/rec/outage.mp4", title: "Outage replay", added: ago(70) },
    { id: "a5", kind: "file", target: "/Users/me/shots/p99.png", added: ago(90) },
    { id: "a6", kind: "file", target: "/Users/me/out/bundle.zip", title: "Release bundle", added: ago(120) },
  ],
  pinned: ["item:a1"],
};

let docs = { ...DOCS };

mockIPC(async (cmd, args) => {
  const call =
    cmd === "server_invoke"
      ? (args as { cmd: string; args: Record<string, unknown> })
      : { cmd, args: args as Record<string, unknown> };
  const path = String(call.args?.path ?? "");
  if (call.cmd === "list_servers") return [];
  if (call.cmd === "read_doc") {
    if (!(path in docs)) throw new Error("No such file.");
    return docs[path];
  }
  if (call.cmd === "save_doc") {
    const { text, expect } = call.args as { text: string; expect: string | null };
    if (expect != null && docs[path] !== expect) return "stale";
    docs = { ...docs, [path]: text };
    return "saved";
  }
  return null;
});

function Bot({ title, seed, sessionId }: { title: string; seed: Library; sessionId: string }) {
  const [library, setLibrary] = useState(seed);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-2">
      <span className="text-ui text-muted-foreground">{title}</span>
      {/* The side panel's width, as a bot chat's More tab draws it. */}
      <div data-panel className="flex h-[560px] w-[22rem] shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-background">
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
          library={{
            library,
            sessionId,
            error,
            onPin: async (key, pinned) => {
              setLibrary((l) => ({ ...l, pinned: pinned ? [...l.pinned.filter((p) => p !== key), key] : l.pinned.filter((p) => p !== key) }));
              setError(null);
              return true;
            },
            onRemove: async (id) => {
              setLibrary((l) => ({ ...l, items: l.items.filter((i) => i.id !== id), pinned: l.pinned.filter((p) => p !== `item:${id}`) }));
              setError(null);
              return true;
            },
          }}
        />
      </div>
      {seed === FEW && (
        <button
          type="button"
          className="w-fit cursor-pointer rounded-lg border border-border px-3 py-1.5 text-ui hover:bg-accent/50"
          onClick={() => {
            const at = "/bots/scout/docs/plan.md";
            docs = { ...docs, [at]: `${docs[at]}\nAdded by the bot.\n` };
            setLibrary((l) => ({ ...l, docs: l.docs.map((d) => (d.path === at ? { ...d, modified: new Date().toISOString() } : d)) }));
          }}
        >
          The bot rewrites the plan
        </button>
      )}
    </div>
  );
}

function Demo() {
  return (
    <TooltipProvider>
      <div className="flex flex-wrap gap-10 p-10 pb-24">
        <Bot title="Scout: four items" seed={FEW} sessionId="scout-chat" />
        <Bot title="Ops: thirteen items" seed={MANY} sessionId="ops-chat" />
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
