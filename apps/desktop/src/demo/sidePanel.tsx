// The whole app for #223's side panel: "Side panel in new tasks" in Settings
// → Appearance, each task keeping its own show or hide, and the one width
// every task shares — 320 until dragged, never under 260, the chat never
// under 480. Sending from New Task makes a real new task, so the setting can
// be watched taking effect. One task has an open pull request, for the PR
// tab's merge row at the narrow widths. Tauri's IPC is mocked, and anything
// not named below rejects the way `invoke` does outside Tauri.
//
// The panel's keys live in this origin's storage, so a reload keeps them.
// `?reset` forgets them first, with the setting on Shown since before these
// tasks were made.

import { mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import React from "react";
import ReactDOM from "react-dom/client";
import "streamdown/styles.css";

import type { AgentAvailability, Model, Project, PullRequest, SessionIndexItem } from "@/types/events";

if (new URLSearchParams(location.search).has("reset")) {
  for (const key of ["ade.panelOpen", "ade.panelWidth", "ade.sidebarWidth"]) localStorage.removeItem(key);
  const longAgo = new Date(Date.now() - 3 * 86_400_000).toISOString();
  localStorage.setItem("ade.panelInNewTasks", JSON.stringify([{ at: longAgo, shown: true }]));
  history.replaceState(null, "", location.pathname);
}

const REPO = "/Users/you/code/wain";
const PROJECTS: Project[] = [{ path: REPO, name: "wain", space: null, lastSelected: "2026-11-06T00:00:00Z" }];

const MODELS: Model[] = [
  {
    id: "opus",
    label: "Opus 5.5",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    arg: "opus",
    provider: "anthropic",
    acceptsImages: true,
    secondary: false,
    supportsFast: true,
  },
];

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

const task = (sessionId: string, title: string, created: string, branch: string | null = null) =>
  ({
    sessionId,
    harness: "claude_code",
    cwd: REPO,
    projectPath: REPO,
    branch,
    worktreeName: null,
    worktreeRemoved: false,
    title,
    titleLocked: false,
    model: "opus",
    effort: "high",
    permissionMode: "auto",
    fast: false,
    status: "idle",
    forkFrom: null,
    threadId: null,
    issues: [],
    parentSessionId: null,
    created,
    modified: created,
    archived: false,
    pinned: false,
    hidden: false,
    aside: false,
    continueOff: false,
  }) as SessionIndexItem;

const PR_BRANCH = "worktree-narrow-panel";

const TASKS: SessionIndexItem[] = [
  task("019a7c00-0000-7000-8000-000000000001", "Narrower side panel", ago(60), PR_BRANCH),
  task("019a7c00-0000-7000-8000-000000000002", "Fix the flaky worktree test", ago(120)),
  task("019a7c00-0000-7000-8000-000000000003", "Homepage: bots hero", ago(180)),
];

const PR: PullRequest = {
  number: 223,
  title: "Choose whether the side panel opens in new tasks, and make it narrower",
  url: "https://github.com/you/wain/pull/223",
  state: "OPEN",
  isDraft: false,
  author: "you",
  baseRefName: "main",
  headRefName: PR_BRANCH,
  headRefExists: true,
  isCrossRepository: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: null,
  checks: [],
  comments: [],
  additions: 214,
  deletions: 61,
  changedFiles: 11,
  updatedAt: ago(5),
};

let made = 0;

function answer(cmd: string, a: Record<string, unknown>): unknown {
  switch (cmd) {
    case "agent_availability":
      return [
        {
          harness: "claude_code",
          label: "Claude Code",
          available: true,
          reason: "",
          installCommand: null,
          docsUrl: null,
          loginCommand: "",
          loginHint: null,
        } satisfies AgentAvailability,
      ];
    case "list_projects":
      return PROJECTS;
    case "list_models":
      return MODELS;
    case "list_branches":
      return { current: "main", branches: ["main"], defaultBase: "main", dirty: 0 };
    case "list_session_index_items":
      return a.archived ? [] : TASKS;
    case "session_index_item":
      return TASKS.find((t) => t.sessionId === a.sessionId) ?? null;
    case "get_session_by_id": {
      const found = TASKS.find((t) => t.sessionId === a.sessionId);
      return found ? { ...found, events: [], olderBefore: null, lite: false } : null;
    }
    // A send from New Task makes the task, created now, as the server would.
    case "send_msg": {
      if (!a.isNewSession) return { snapshot: null, queued: null, issues: [] };
      made += 1;
      const item = task(String(a.sessionId), `New task ${made}`, new Date().toISOString());
      TASKS.unshift(item);
      return { snapshot: { ...item, events: [], olderBefore: null, lite: false }, queued: null, issues: [] };
    }
    case "prs_for_branch":
      return a.branch === PR_BRANCH ? [PR] : [];
    case "list_servers":
    case "list_drafts":
    case "list_slash_commands":
    case "check_agent_updates":
    case "pr_marks":
      return [];
    case "set_app_selection":
    case "reconnect_servers":
    case "warm_file_index":
    case "track_side_panel":
      return null;
    default:
      console.info("[demo] nothing stubbed for", cmd);
      throw `demo: nothing stubbed for ${cmd}`;
  }
}

mockConvertFileSrc("macos");
mockIPC(
  async (cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    if (cmd === "server_invoke" && a.cmd === "track_side_panel") console.info("[demo] counted", JSON.stringify(a.args));
    return cmd === "server_invoke"
      ? answer(String(a.cmd), (a.args ?? {}) as Record<string, unknown>)
      : answer(cmd, a);
  },
  { shouldMockEvents: true },
);

// After the mock: the app's modules reach for Tauri as they load.
const { default: App } = await import("@/App");

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
