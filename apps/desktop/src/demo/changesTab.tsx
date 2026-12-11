// The whole app for #248: a file picked in the side panel's Changes list
// opens in one "Changes · <file>" tab in the session's row, at the chat's
// width. Picking another file shows it in that same tab; closing the tab
// leaves the list as it was. One task has a finished turn that changed three
// files. Tauri's IPC is mocked, and anything not named below rejects the way
// `invoke` does outside Tauri.

import { mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import React from "react";
import ReactDOM from "react-dom/client";
import "streamdown/styles.css";

import type { AgentAvailability, AgentEvent, ChangeSet, FileVersions, Model, Project, SessionIndexItem } from "@/types/events";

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
    sleeping: false,
    continueOff: false,
  }) as SessionIndexItem;

const SESSION = "019a7c00-0000-7000-8000-0000000000a1";
const TASKS: SessionIndexItem[] = [
  task(SESSION, "Fix the login redirect loop", ago(20), "fix/login-redirect"),
  task("019a7c00-0000-7000-8000-0000000000a2", "Settings: search box", ago(120)),
];

// The panel shown, on Changes since no task has a pull request.
localStorage.removeItem("ade.panelOpen");
localStorage.setItem("ade.panelInNewTasks", JSON.stringify([{ at: ago(60 * 24 * 3), shown: true }]));

let seq = 0;
const event = (payload: object): AgentEvent =>
  ({ id: `ev-${seq}`, sessionId: SESSION, harness: "claude_code", seq: seq++, ts: ago(20), turnId: null, subagent: null, payload }) as AgentEvent;

const EVENTS: AgentEvent[] = [
  event({
    type: "user_message",
    text: "Signing in on the web app sends me back to /login forever. Find out why and fix it.",
    images: [],
    issues: [],
    baseline: "tree-before",
    queued: false,
    from: null,
    cwd: null,
  }),
  event({
    type: "assistant_text",
    block: null,
    text: "Fixed it. The redirect checked the old cookie name. I changed `auth/session.ts` and added a test.",
  }),
  event({
    type: "turn_completed",
    status: "success",
    stopReason: "end_turn",
    finalText: null,
    usage: null,
    durationMs: 41000,
    head: "tree-after",
    authFailed: false,
  }),
];

const SESSION_OLD = `import { verify } from "./token";

export function readSession(req) {
  const raw = req.cookies["wain_session"];
  if (!raw) return null;
  return verify(raw);
}

export function clearSession(res) {
  res.clearCookie("wain_session");
}

export const COOKIE = "wain_session";
export default COOKIE;
`;

const SESSION_NEW = `import { verify } from "./token";
export const SESSION_COOKIE = "wain_sid";

export function readSession(req) {
  const raw = req.cookies[SESSION_COOKIE];
  if (!raw) return null;
  return verify(raw);
}

export function clearSession(res) {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
}

export function writeSession(res, id) {
  res.cookie(SESSION_COOKIE, id, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
  });
}

/** @deprecated use SESSION_COOKIE */
export const COOKIE = SESSION_COOKIE;
`;

const TEST_NEW = `import { describe, expect, it, vi } from "vitest";
import * as auth from "./session";

describe("readSession", () => {
  it("reads the session cookie", () => {
    const req = { cookies: { wain_sid: "abc" } };
    expect(auth.readSession(req)).not.toBeNull();
  });

  it("ignores the old cookie name", () => {
    const req = { cookies: { wain_session: "x" } };
    expect(auth.readSession(req)).toBeNull();
  });
});

describe("writeSession", () => {
  it("sets the cookie on the root path", () => {
    const res = { cookie: vi.fn() };
    auth.writeSession(res, "abc");
    expect(res.cookie).toHaveBeenCalledWith(
      auth.SESSION_COOKIE,
      "abc",
      expect.objectContaining({ path: "/" }),
    );
  });
});
`;

const HANDLER_OLD = `export function loginRedirect(req, res) {
  const next = req.query.next ?? "/";
  if (!req.cookies.wain_session) return res.redirect("/login");
  return res.redirect(next);
}
`;

const HANDLER_NEW = `import { readSession } from "../auth/session";

export function loginRedirect(req, res) {
  const next = req.query.next ?? "/";
  if (!readSession(req)) return res.redirect("/login");
  return res.redirect(next);
}
`;

const FILES: Record<string, FileVersions> = {
  "apps/desktop/src/auth/session.ts": { oldText: SESSION_OLD, newText: SESSION_NEW, unreadable: null },
  "apps/desktop/src/auth/session.test.ts": { oldText: null, newText: TEST_NEW, unreadable: null },
  "apps/desktop/src/routes/login-redirect-handler.ts": { oldText: HANDLER_OLD, newText: HANDLER_NEW, unreadable: null },
};

const CHANGES: ChangeSet = {
  base: "tree-before",
  head: "tree-after",
  added: 53,
  removed: 7,
  files: [
    { path: "apps/desktop/src/auth/session.ts", oldPath: null, status: "modified", added: 12, removed: 4, binary: false },
    { path: "apps/desktop/src/auth/session.test.ts", oldPath: null, status: "added", added: 38, removed: 0, binary: false },
    { path: "apps/desktop/src/routes/login-redirect-handler.ts", oldPath: null, status: "modified", added: 3, removed: 3, binary: false },
  ],
};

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
      const events = a.sessionId === SESSION ? EVENTS : [];
      return found ? { ...found, events, olderBefore: null, lite: false } : null;
    }
    case "changes_since":
      return CHANGES;
    case "file_change":
      return FILES[String(a.path)] ?? { oldText: null, newText: null, unreadable: null };
    case "prs_for_branch":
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
