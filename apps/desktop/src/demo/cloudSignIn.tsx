import React, { useEffect, useState, useSyncExternalStore } from "react";
import ReactDOM from "react-dom/client";

import CloudMachineChip from "@/components/CloudMachineChip";
import CloudStartCard, { TaskSignInCard } from "@/components/chat/CloudStart";
import EventRow from "@/components/chat/EventRow";
import UserMessage from "@/components/chat/UserMessage";
import { SignInHint, useSignInHint } from "@/components/composer/ComposerToolbar";
import TerminalPane from "@/components/terminal/TerminalPane";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import { SecretPartiesContext, type SecretParties } from "@/hooks/useSecretParties";
import { askSignIn, beginStart, declineSignIn, notePlaced, setStep, useCloudStart } from "@/lib/cloud";
import { setTerminalOpener } from "@/lib/terminalUi";
import type { AgentEvent, Harness, TerminalInfo } from "@/types/events";
import "../App.css";

/// A Cloud task's agent sign-in (#257), scene by scene, against the "Cloud 4 ·
/// Agent sign-in" boards: the card under a held prompt for Claude and for
/// Codex, its sign-in in the task's own Terminal tab, the line × leaves, the
/// line the first prompt logs once signed in, the machine menu's Sign out,
/// and the composer's hint while Cloud is picked. `bot` is the card a bot's
/// task on a new Cloud machine passes on to the bot's chat (board 3672-1), and
/// `bot-lines` the lines it leaves once answered. `?scene=` opens one, `?big`
/// the largest text. Everything the server would answer is faked here;
/// what a button sent goes in the window title.

const params = new URLSearchParams(location.search);
// `?big` zooms to 150%, as ⌘+ does: the largest text.
if (params.has("big")) document.documentElement.style.zoom = "1.5";
const MACHINE = "cloud-m";
const LINK = "https://claude.ai/oauth/authorize?code=true&state=demo";
const LOGIN =
  "Opening browser to sign in…\r\nIf the browser didn't open, visit:\r\n" +
  `\x1b]8;;${LINK}\x07${LINK}\x1b]8;;\x07\r\n\r\nPaste code here if prompted > `;

const term = (sessionId: string): TerminalInfo =>
  ({
    id: `t-${sessionId}`,
    sessionId,
    number: 1,
    name: "Terminal",
    customName: false,
    openedBy: "user",
    cwd: "/home/wain",
    createdAt: "2026-12-05T13:48:00Z",
    kept: false,
    ended: null,
    command: null,
    lastCommand: null,
    lastExit: null,
    ports: [],
    waiting: null,
    needsYou: false,
    agent: null,
    stopPending: false,
    cols: 100,
    rows: 24,
    driver: null,
    end: LOGIN.length,
    integrated: false,
    private: true,
    background: false,
  }) as TerminalInfo;

const log = (what: string) => {
  document.title = what;
};

(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  transformCallback: () => 0,
  invoke: async (called: string, given: Record<string, unknown>) => {
    const inner = called === "server_invoke" ? (given.args as Record<string, unknown>) : given;
    const cmd = called === "server_invoke" ? (given.cmd as string) : called;
    switch (cmd) {
      case "plugin:event|listen":
        return 0;
      case "plugin:opener|open_url":
        log(`opened ${inner.url}`);
        return null;
      case "list_servers":
        return [SERVER];
      case "cloud_agent_sign_ins":
        return [
          { harness: "claude_code", way: "machine", signingIn: false, needed: false },
          { harness: "codex", way: null, signingIn: false, needed: true },
        ];
      case "cloud_agent_sign_in":
        log(`cloud_agent_sign_in ${inner.harness}`);
        return { terminal: term(String(inner.sessionId)), url: inner.harness === "claude_code" ? LINK : null };
      case "cloud_agent_sign_in_cancel":
        log(`declined ${inner.harness}`);
        return null;
      case "decline_cloud_sign_in":
        log(`declined for the task, card ${inner.requestId}`);
        return null;
      case "check_cloud_sign_in":
        log(`asked the machine to start the task, card ${inner.requestId}`);
        return null;
      case "sign_out_agent":
        log(`sign_out_agent ${inner.harness}`);
        return null;
      case "terminal_attach": {
        const info = term(String(inner.id).slice(2));
        return { info, start: 0, items: [{ id: info.id, at: 0, end: LOGIN.length, data: LOGIN }] };
      }
      case "cloud_accounts":
        return {
          accounts: [
            { provider: "anthropic", name: "Anthropic", agent: "claude_code", agentName: "Claude", key: null, way: "machine" },
            { provider: "openai", name: "OpenAI", agent: "codex", agentName: "Codex", key: null, way: "machine" },
          ],
        };
      default:
        return null;
    }
  },
};

const SERVER = {
  id: MACHINE,
  name: "cloud-3f2c9a1b",
  status: "connected",
  cloud: true,
  cloudListedAt: Date.now() - 7_800_000,
  cloudMachine: {
    id: "3f2c9a1b",
    repo: "plorigo/wain",
    size: "8cpu-16gb",
    state: "awake",
    phase: "awake",
    pausedFor: null,
    seconds: 7_800,
    cents: 43,
    perHourCents: 20,
    org: { id: "plorigo", name: "Plorigo" },
    deletesAt: null,
    deletedAt: null,
    deletedFor: null,
  },
};

const PROMPT = "The login page sends you back to itself after sign-in. Fix it and open a PR.";

function held(sessionId: string, harness: Harness) {
  beginStart({
    sessionId,
    repo: "plorigo/wain",
    size: "8cpu-16gb",
    org: { id: "plorigo", name: "Plorigo" },
    harness,
    projectPath: "/Users/ismat/projects/wain",
    eventId: `p-${sessionId}`,
    message: PROMPT,
    attachments: [],
    baseRef: null,
    placed: null,
  });
  // The board's timings: each step stamped as if it had taken that long.
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  for (const [step, took] of [["machine", 9], ["clone", 12], ["agent", 4]] as const) {
    setStep(sessionId, step, "running");
    now += took * 1000;
    setStep(sessionId, step, "done");
  }
  Date.now = real;
  notePlaced(sessionId, { machine: MACHINE, path: "/home/wain/wain", projects: [] });
  askSignIn(sessionId);
}
held("claude", "claude_code");
held("codex", "codex");
held("declined", "claude_code");
declineSignIn("declined");

const signedIn: AgentEvent = {
  id: "s1",
  sessionId: "signed",
  harness: "claude_code",
  seq: 2,
  ts: "2026-12-05T13:49:00Z",
  turnId: null,
  subagent: null,
  payload: { type: "agent_signed_in", harness: "claude_code" },
} as AgentEvent;

const TASK = { sessionId: "task", title: "Redo the settings cards", machine: "cloud-3f2c9a1b", machineId: MACHINE, requestId: "r1" };
const answered = (id: string, outcome: "started" | "declined" | "failed"): AgentEvent =>
  ({
    id,
    sessionId: "bot",
    harness: "claude_code",
    seq: 3,
    ts: "2026-12-05T13:52:00Z",
    turnId: null,
    subagent: null,
    payload: { type: "agent_sign_in_answered", requestId: id, harness: "claude_code", outcome, task: TASK },
  }) as AgentEvent;

const SCENES = ["claude", "codex", "terminal", "signed", "declined", "menu", "hint", "bot", "bot-lines"] as const;
type Scene = (typeof SCENES)[number];

let shown: Scene = (SCENES as readonly string[]).includes(params.get("scene") ?? "") ? (params.get("scene") as Scene) : "claude";
const listeners = new Set<() => void>();
const show = (scene: Scene) => {
  shown = scene;
  listeners.forEach((l) => l());
};
const useScene = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => shown,
  );
// Sign in with Claude puts the task's Terminal tab up, as App does.
setTerminalOpener(() => show("terminal"));
const PARTIES: SecretParties = {
  botOf: () => ({ id: "bot", title: "Designer" }),
  open: (party) => log(`opened ${party.title}`),
  browserOf: (id) => id,
  showBrowser: () => {},
  showChat: () => {},
  showTerminal: () => show("terminal"),
};

function Held({ sessionId }: { sessionId: string }) {
  const start = useCloudStart(sessionId);
  if (!start) return null;
  return (
    <>
      <UserMessage text={PROMPT} eventId={`p-${sessionId}`} />
      <CloudStartCard start={start} harness={start.harness} onRetry={() => log("sent the held prompt")} />
    </>
  );
}

function Chat({ scene }: { scene: Scene }) {
  return (
    <div className="mx-auto flex w-full max-w-[768px] flex-col gap-[14px] px-4 pt-[26px] pb-10">
      <p className="text-center text-xs text-muted-foreground">Today 13:48</p>
      {scene === "bot" ? (
        <TaskSignInCard chatId="bot" requestId="r1" harness="claude_code" task={TASK} />
      ) : scene === "bot-lines" ? (
        <>
          <EventRow event={answered("a1", "started")} resultByCallId={new Map()} />
          <EventRow event={answered("a2", "declined")} resultByCallId={new Map()} />
          <EventRow event={answered("a3", "failed")} resultByCallId={new Map()} />
        </>
      ) : scene === "signed" ? (
        <>
          <UserMessage text={PROMPT} />
          <EventRow event={signedIn} resultByCallId={new Map()} />
        </>
      ) : (
        <Held sessionId={scene === "menu" ? "claude" : scene} />
      )}
    </div>
  );
}

function Terminal() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    import("@/lib/terminals").then(({ adoptTerminal }) => {
      adoptTerminal(term("claude"), MACHINE);
      setReady(true);
    });
  }, []);
  return (
    <div className="flex h-[480px] flex-col overflow-hidden border-t border-border">
      {ready && <TerminalPane id="t-claude" active agent="Claude Code" />}
    </div>
  );
}

/// The new-task composer with Cloud picked, as a stand-in box over the real
/// hint, which reads the reader's accounts the way the toolbar does.
function Hint() {
  const hint = useSignInHint(true, "claude_code");
  return (
    <div className="mx-auto flex w-full max-w-[768px] flex-col gap-1.5 px-4 pt-[180px]">
      <div className="flex h-[88px] flex-col justify-between rounded-2xl bg-card px-4 py-3 text-sm shadow-[inset_0_0_0_1px_var(--border)]">
        Fix the login redirect loop and open a PR.
      </div>
      <p className="px-2.5 text-xs text-muted-foreground">Cloud · 8 vCPU · 16 GB &nbsp; Opus 5.5 High &nbsp; main &nbsp; Auto</p>
      {hint && <SignInHint text={hint} />}
    </div>
  );
}

function Demo() {
  const scene = useScene();
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        <DemoThemeBar />
        {SCENES.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => show(s)}
            className={`rounded-md px-2 py-1 text-ui ${s === scene ? "bg-accent font-medium" : "text-muted-foreground"}`}
          >
            {s}
          </button>
        ))}
      </div>
      {scene === "menu" && (
        <div className="flex justify-end border-b border-border px-4 py-1.5">
          <CloudMachineChip sessionId="menu" server={MACHINE} harness="claude_code" />
        </div>
      )}
      {scene === "terminal" ? <Terminal /> : scene === "hint" ? <Hint /> : <Chat scene={scene} />}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <TooltipProvider>
      <SecretPartiesContext.Provider value={PARTIES}>
        <Demo />
      </SecretPartiesContext.Provider>
    </TooltipProvider>
  </React.StrictMode>,
);
