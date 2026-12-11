// The whole app with three tasks in the sidebar, for Settings → Shortcuts'
// Show shortcut hints switch: flip it and look at the sidebar's hint rows, its
// New Task keys, a tooltip and a menu. Tauri's IPC is mocked, and anything not
// named below rejects the way `invoke` does outside Tauri. The switch lives in
// this origin's storage, so a reload keeps the last pick.

import { mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import React from "react";
import ReactDOM from "react-dom/client";
import "streamdown/styles.css";

import type { AgentAvailability, Model, Project, SessionIndexItem } from "@/types/events";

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

const TASKS: SessionIndexItem[] = [
  "Settings: search box for shortcuts",
  "Fix the flaky worktree test",
  "Homepage: bots hero",
].map(
  (title, i) =>
    ({
      sessionId: `019a7c00-0000-7000-8000-00000000000${i + 1}`,
      harness: "claude_code",
      cwd: REPO,
      projectPath: REPO,
      branch: null,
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
      created: ago(60 * (i + 1)),
      modified: ago(20 * (i + 1)),
      archived: false,
      pinned: false,
      hidden: false,
      aside: false,
      sleeping: false,
      continueOff: false,
    }) as SessionIndexItem,
);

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
      return found ? { ...found, events: [], olderBefore: null } : null;
    }
    case "list_servers":
    case "list_drafts":
    case "list_slash_commands":
    case "check_agent_updates":
      return [];
    case "set_app_selection":
    case "reconnect_servers":
    case "warm_file_index":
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
