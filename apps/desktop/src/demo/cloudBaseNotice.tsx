import { mockIPC } from "@tauri-apps/api/mocks";
import React, { useState } from "react";
import ReactDOM from "react-dom/client";

import { CloudBaseNotice, useCloudBaseDecision } from "@/components/composer/CloudNotice";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import { takeCloudProject } from "@/lib/cloudProjects";
import "../App.css";

/// The composer's no-base notice (#259), the real `CloudBaseNotice` above a
/// stand-in composer at the full width and with the side panel open, as the
/// "The composer with the no-base notice" board draws it. `?base=1` is a repo
/// whose org has a base, which shows nothing. Each button's effect is logged
/// under the page; Don't ask is kept in this origin's storage, so Reset puts
/// the notice back.
const params = new URLSearchParams(location.search);
const REPO = "plorigo/wain";

mockIPC(async (cmd, args) => {
  const a = (args ?? {}) as Record<string, unknown>;
  if (cmd === "server_invoke") return answer(String(a.cmd), (a.args ?? {}) as Record<string, unknown>);
  return answer(cmd, a);
});

function answer(cmd: string, args: Record<string, unknown>) {
  switch (cmd) {
    case "cloud_repo_projects":
      return {
        repo: args.repo,
        canPush: !params.has("denied"),
        orgs: [{ id: "plorigo", name: "Plorigo", project: params.get("base") ? { id: "p-wain", state: "ready", hasBase: true } : null }],
      };
    case "cloud_project_add":
      log(`cloud_project_add ${String(args.repo)} in ${String(args.org)}`);
      return { project: { id: "p-wain", repo: args.repo } };
    case "track_feature":
      log(`feature_used ${String(args.feature)}`);
      return null;
  }
  return null;
}

let log: (line: string) => void = () => {};

function Composer({ width, onLog }: { width: number; onLog: (line: string) => void }) {
  const { answer, refresh } = useCloudBaseDecision(REPO, REPO, false);
  return (
    <div style={{ width }}>
      <CloudBaseNotice
        repo={REPO}
        org="plorigo"
        composerKey={null}
        trayKey={null}
        answer={answer}
        refresh={refresh}
        onChooseProject={() => onLog("Choose another project")}
        onStart={() => onLog("Start without a base: the composer's text is sent")}
        onOpenSettings={() => onLog(`Build base: Settings → Cloud opens on ${JSON.stringify(takeCloudProject())}`)}
      />
      <div className="flex h-[92px] flex-col justify-between rounded-2xl border bg-(--surface-card) p-3 text-ui">
        <span>Fix the login redirect loop and open a PR.</span>
        <span className="text-xs text-muted-foreground">Cloud · {width}px</span>
      </div>
    </div>
  );
}

function Demo() {
  const [lines, setLines] = useState<string[]>([]);
  const [round, setRound] = useState(0);
  log = (line) => setLines((l) => [...l, line]);
  return (
    <TooltipProvider>
      <div className="flex min-h-screen flex-col gap-8 p-8">
        <DemoThemeBar />
        <div key={round} className="flex flex-col gap-10">
          <Composer width={768} onLog={log} />
          <Composer width={415} onLog={log} />
        </div>
        <div className="flex flex-col gap-1 font-mono text-xs text-muted-foreground">
          <button
            type="button"
            className="w-fit cursor-pointer underline"
            onClick={() => {
              localStorage.removeItem("wain.cloudBaseNoticeSkipped");
              setLines([]);
              setRound((r) => r + 1);
            }}
          >
            Reset
          </button>
          {lines.map((l, i) => (
            <span key={i}>{l}</span>
          ))}
        </div>
      </div>
    </TooltipProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Demo />
  </React.StrictMode>,
);
