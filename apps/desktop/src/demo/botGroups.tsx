// The whole app with bots filed into groups (#183), for the sidebar's group
// headers, their collapse and roll-up, the short names, Move to group, the
// group menu, the New bot picker and the rail. Tauri's IPC is mocked: grouping,
// renaming, ordering and making a bot change the page's own list and announce
// `bots_changed`, as the server does. Each board's state is one URL:
//
// - `?many` adds a bot or two to every group, `?nogroups` files nothing
//   (today's sidebar), `?rollup` has a Chatale AI bot unread and working again.
// - `?old` adds a server from before groups with one bot on it, whose Move to
//   group is disabled.
// - `?fold=chatale ai,jango ai` and `?foldtasks` collapse groups and the task
//   list, `?rail` folds the sidebar to its rail, `?mode=dark` turns it dark.
// - `#menu=<text>` and `#drag=<text>` stand in for a right-click and a drag,
//   which `wain browser` has no verb for (at the end).

import { emit } from "@tauri-apps/api/event";
import { mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import React from "react";
import ReactDOM from "react-dom/client";
import "streamdown/styles.css";

import type { AgentAvailability, AgentEvent, Bot, BotPreview, Model, Project, ServerInfo, SessionIndexItem } from "@/types/events";

const params = new URLSearchParams(location.search);
const MANY = params.has("many");
const NO_GROUPS = params.has("nogroups");
const OLD = params.has("old");
const ROLLUP = params.has("rollup");

const LOCAL = "local";
const OLD_SERVER = "old-box";
const REPO = "/Users/you/code/wain";
const BOTS_DIR = "/Users/you/.wain/bots";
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
const sid = (n: number) => `019a7c00-0000-7000-8000-${String(n).padStart(12, "0")}`;

type Seed = {
  name: string;
  group?: string;
  shape: string;
  hue: number;
  reply: string | null;
  at: number;
  status?: SessionIndexItem["status"];
  replies?: number;
  asking?: boolean;
  /// Under `?rollup`: unread, then working again, so its group rolls up all three marks.
  rollup?: boolean;
  many?: boolean;
  server?: string;
};

const SEEDS: Seed[] = [
  { name: "Wain Bot", shape: "round", hue: 250, reply: "Morning. Two PRs merged overnight and one needs your review.", at: 120 },
  { name: "Research", shape: "triangle", hue: 250, reply: "I found three patterns worth a look.", at: 26, many: true },
  { name: "Wain Manager", group: "Wain", shape: "organic", hue: 145, reply: "The sidebar brief is ready for you.", at: 1 },
  { name: "Wain: Senior Engineer", group: "Wain", shape: "boxy", hue: 295, reply: null, at: 0, status: "in_progress" },
  { name: "Wain: Designer", group: "Wain", shape: "round", hue: 80, reply: "Hi, I'm Wain: Designer. I'll draw the frames.", at: 0, many: true },
  { name: "Wain: QA", group: "Wain", shape: "sun", hue: 145, reply: "The keyboard paths pass.", at: 18, many: true },
  { name: "Chatale AI: Manager", group: "Chatale AI", shape: "hexagon", hue: 25, reply: "Which paywall plan goes first?", at: 4, asking: true },
  { name: "Chatale AI: Engineer", group: "Chatale AI", shape: "capsule", hue: 185, reply: "PR #212 is merged.", at: 180, rollup: true },
  { name: "Chatale AI: Designer", group: "Chatale AI", shape: "sun", hue: 340, reply: "The onboarding frames are up.", at: 56, many: true },
  { name: "Chatale AI: Marketing", group: "Chatale AI", shape: "triangle", hue: 25, reply: "Launch copy is in review.", at: 120, many: true },
  { name: "Jango AI: Manager", group: "Jango AI", shape: "organic", hue: 145, reply: "The retry rollout is on track.", at: 19, many: true },
  { name: "Jango AI: Engineer", group: "Jango AI", shape: "cloud", hue: 340, reply: "Webhook retries are in. Two tests still flake.", at: 12, status: "completed", replies: 2 },
  { name: "Ops", shape: "nub", hue: 200, reply: "The nightly backup ran clean.", at: 40, server: OLD_SERVER },
];

const seeds = SEEDS.filter((s) => (MANY || !s.many) && (OLD || s.server !== OLD_SERVER));

const OLD_INFO: ServerInfo = {
  id: OLD_SERVER,
  name: "old-box",
  named: true,
  url: "ws://old-box:7417",
  ssh: null,
  on: true,
  status: "connected",
  stage: null,
  error: null,
  fix: null,
  release: null,
  beta: false,
  latest: null,
  app: false,
  transcription: false,
  restarting: false,
  boat: null,
  cloud: false,
  via: null,
  liveBrowser: false,
  botGroups: false, botTemplates: false, alerts: false, kind: "linux", cloudBot: false, cloudMachine: null, cloudListedAt: null,
};

function item(sessionId: string, title: string, more: Partial<SessionIndexItem>): SessionIndexItem {
  return {
    sessionId,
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
    created: ago(600),
    modified: ago(600),
    archived: false,
    pinned: false,
    hidden: false,
    aside: false,
    continueOff: false,
    ...more,
  } as SessionIndexItem;
}

const bots = new Map<string, Bot[]>([[LOCAL, []], [OLD_SERVER, []]]);
const index: SessionIndexItem[] = [];
const serverOf = new Map<string, string>();
const previews: Record<string, BotPreview> = {};
const logs = new Map<string, AgentEvent[]>();
let seq = 0;

function event(sessionId: string, payload: object, ts: string): AgentEvent {
  const e = { id: `ev-${seq}`, sessionId, harness: "claude_code", seq: seq++, ts, turnId: null, subagent: null, payload } as AgentEvent;
  logs.set(sessionId, [...(logs.get(sessionId) ?? []), e]);
  return e;
}

seeds.forEach((s, i) => {
  const id = `b${String(i + 1).padStart(7, "0")}`;
  const server = s.server ?? LOCAL;
  const path = `${BOTS_DIR}/${id}`;
  const bot: Bot = {
    id,
    name: s.name,
    path,
    created: ago(3000),
    avatar: { shape: s.shape, hue: s.hue },
    order: bots.get(server)!.length,
    group: NO_GROUPS ? undefined : s.group,
  };
  bots.get(server)!.push(bot);
  const chat = sid(i + 1);
  serverOf.set(chat, server);
  const rolled = ROLLUP && s.rollup;
  index.push(item(chat, s.name, { cwd: path, projectPath: path, created: bot.created, modified: ago(s.at), status: rolled ? "completed" : (s.status ?? "idle") }));
  previews[chat] = { text: s.reply, replies: rolled ? 1 : (s.replies ?? 0) };
  if (s.reply) event(chat, { type: "assistant_text", block: null, text: s.reply }, ago(s.at));
});

[
  { title: "Sidebar search loses focus", at: 0, status: "in_progress" as const },
  { title: "Onboarding copy pass", at: 300 },
  { title: "Renew the TLS certs", at: 1440 },
  { title: "Fix the Linear sync", at: 2, status: "completed" as const },
  { title: "Stripe webhook retries", at: 30 },
].forEach((t, i) => {
  const id = sid(100 + i);
  serverOf.set(id, LOCAL);
  index.push(item(id, t.title, { modified: ago(t.at), created: ago(t.at + 60), status: t.status ?? "idle" }));
});

const ASKING = seeds.flatMap((s, i) => (s.asking ? [sid(i + 1)] : []));
const ROLLED = ROLLUP ? seeds.flatMap((s, i) => (s.rollup ? [sid(i + 1)] : [])) : [];

function changed(server: string) {
  void (server === LOCAL ? emit("bots_changed", null) : emit("server_event", { server, event: "bots_changed", payload: null }));
}

function answer(cmd: string, a: Record<string, unknown>, server: string): unknown {
  const mine = bots.get(server) ?? [];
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
      return server === LOCAL ? PROJECTS : [];
    case "list_models":
      return MODELS;
    case "list_branches":
      return { current: "main", branches: ["main"], defaultBase: "main", dirty: 0 };
    case "list_servers":
      return OLD ? [OLD_INFO] : [];
    case "list_bots":
      return mine;
    case "bot_previews":
      return Object.fromEntries((a.sessionIds as string[]).filter((id) => previews[id]).map((id) => [id, previews[id]]));
    case "list_session_index_items":
      return a.archived ? [] : index.filter((i) => serverOf.get(i.sessionId) === server);
    case "session_index_item":
      return index.find((i) => i.sessionId === a.sessionId) ?? null;
    case "get_session_by_id": {
      const found = index.find((i) => i.sessionId === a.sessionId);
      return found ? { ...found, events: logs.get(found.sessionId) ?? [], olderBefore: null } : null;
    }
    case "get_session_page":
      return { events: [], olderBefore: null };
    case "get_session_since":
      return [];
    case "set_bot_group": {
      const ids = a.ids as string[];
      const group = (a.group as string | null)?.trim() || undefined;
      bots.set(server, mine.map((b) => (ids.includes(b.id) ? { ...b, group } : b)));
      changed(server);
      return null;
    }
    case "set_bot_order": {
      const places = a.places as Record<string, number>;
      bots.set(server, mine.map((b) => (b.id in places ? { ...b, order: places[b.id] } : b)));
      changed(server);
      return null;
    }
    case "edit_bot": {
      const at = mine.findIndex((b) => b.id === a.id);
      const next = { ...mine[at], name: String(a.name), avatar: a.avatar as Bot["avatar"] };
      if (typeof a.group === "string") next.group = a.group.trim() || undefined;
      mine[at] = next;
      changed(server);
      return next;
    }
    case "create_bot": {
      const id = `b${String(100 + mine.length).padStart(7, "0")}`;
      const bot: Bot = {
        id,
        name: String(a.name),
        path: `${BOTS_DIR}/${id}`,
        created: new Date().toISOString(),
        avatar: a.avatar as Bot["avatar"],
        group: (a.group as string | null) ?? undefined,
      };
      mine.push(bot);
      changed(server);
      return bot;
    }
    case "start_bot": {
      const bot = mine.find((b) => b.id === a.id)!;
      const chat = item(sid(500 + index.length), bot.name, { cwd: bot.path, projectPath: bot.path, created: bot.created, modified: bot.created });
      index.push(chat);
      serverOf.set(chat.sessionId, server);
      void (server === LOCAL ? emit("session_changed", chat) : emit("server_event", { server, event: "session_changed", payload: chat }));
      return chat;
    }
    case "pr_marks":
    case "browser_tabs":
    case "list_open_apps":
    case "list_drafts":
    case "list_slash_commands":
    case "check_agent_updates":
    case "list_local_servers":
      return [];
    case "server_caches":
      return {};
    case "get_integrations":
      return { linear: null, github: null };
    case "check_update":
    case "auto_merge_card":
    case "local_server":
      return null;
    default:
      // Writes the app makes in passing: selection, read marks, analytics.
      if (/^(set_|mark_|track_|notify_|warm_|reconnect_|watch_|island_|configure_|save_)/.test(cmd)) return null;
      console.info("[bot-groups] nothing stubbed for", cmd, server, a);
      throw `demo: nothing stubbed for ${cmd}`;
  }
}

mockConvertFileSrc("macos");
mockIPC(
  async (cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    return cmd === "server_invoke"
      ? answer(String(a.cmd), (a.args ?? {}) as Record<string, unknown>, String(a.server ?? LOCAL))
      : answer(cmd, a, LOCAL);
  },
  { shouldMockEvents: true },
);

// A browser that never ran Wain would open on What's New: the feed is answered
// empty rather than the seen mark moved.
const realFetch = window.fetch;
window.fetch = (input, init) =>
  String(input instanceof Request ? input.url : input).endsWith("/changelog.json")
    ? Promise.resolve(new Response("[]", { headers: { "content-type": "application/json" } }))
    : realFetch(input, init);

// The boards' palette, Default light, unless `?theme=` or `?mode=` names
// another: a fresh origin would otherwise open on Default dark.
localStorage.setItem("ade.theme", params.get("theme") ?? "default");
localStorage.setItem("ade.mode", params.get("mode") ?? "light");
// `?rail` folds the sidebar to its 56px rail; the boards' sidebar otherwise.
localStorage.setItem("ade.sidebarWidth", params.has("rail") ? "56" : "240");
// `?fold=chatale ai,jango ai` collapses those groups and `?foldtasks` the task
// list, so each board's state is one URL; without them all is open.
localStorage.setItem("wain.collapsedBotGroups", JSON.stringify(params.get("fold")?.split(",") ?? []));
localStorage.setItem("wain.tasksCollapsed", JSON.stringify(params.has("foldtasks")));

// After the mock: the app's modules reach for Tauri as they load.
const { default: App } = await import("@/App");

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

/// The sidebar button reading `text` whole, else the first holding it.
function rowWith(text: string): Element | undefined {
  const buttons = [...document.querySelectorAll("aside button")];
  return buttons.find((b) => b.textContent?.trim() === text) ?? buttons.find((b) => b.textContent?.includes(text));
}

// `wain browser` has no right-click: `#menu=<text>` opens the menu of the
// sidebar row or header whose text holds that.
function openMenu() {
  const text = decodeURIComponent(/^#menu=(.+)$/.exec(location.hash)?.[1] ?? "");
  const el = text && rowWith(text);
  if (!el) return;
  const box = el.getBoundingClientRect();
  el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: box.x + 40, clientY: box.y + box.height / 2 }));
}
window.addEventListener("hashchange", openMenu);

// Nor a drag: `#drag=<text>` presses that row or group header and carries it
// one row down, `#drag=<text>><target>` carries its middle onto the top of
// the row or header reading `<target>`, held for a screenshot, and `#drop`
// lets go.
let held: { el: Element; x: number; y: number } | null = null;
const pointer = (x: number, y: number, buttons: number) =>
  ({ pointerId: 1, pointerType: "mouse", isPrimary: true, bubbles: true, button: 0, buttons, clientX: x, clientY: y }) as const;
window.addEventListener("hashchange", async () => {
  const [text, target] = decodeURIComponent(/^#drag=(.+)$/.exec(location.hash)?.[1] ?? "").split(">");
  if (location.hash === "#drop" && held) {
    held.el.dispatchEvent(new PointerEvent("pointerup", pointer(held.x, held.y, 0)));
    held = null;
  }
  const el = text && rowWith(text);
  if (!el) return;
  const box = el.getBoundingClientRect();
  const x = box.x + 40;
  const y0 = box.y + box.height / 2;
  const onto = target ? rowWith(target) : undefined;
  const dy = onto ? onto.getBoundingClientRect().y - y0 : box.height * 1.2;
  const steps = onto ? 40 : 10;
  el.dispatchEvent(new PointerEvent("pointerdown", pointer(x, y0, 1)));
  for (let i = 1; i <= steps; i++) {
    el.dispatchEvent(new PointerEvent("pointermove", pointer(x, y0 + (dy * i) / steps, 1)));
    await new Promise(requestAnimationFrame);
  }
  held = { el, x, y: y0 + dy };
});

// The asking bot's card, sent once the app listens, as a live turn's would be.
setTimeout(() => {
  for (const chat of ASKING) {
    void emit("agent_event", {
      id: `ask-${chat}`,
      sessionId: chat,
      harness: "claude_code",
      seq: seq++,
      ts: new Date().toISOString(),
      turnId: null,
      subagent: null,
      payload: {
        type: "permission_requested",
        requestId: `req-${chat}`,
        toolUseId: `tool-${chat}`,
        toolName: "Bash",
        displayName: null,
        title: null,
        description: null,
        input: { command: "stripe prices list" },
        blockedPath: null,
        decisionReason: null,
        decisionClassification: null,
        options: [],
        agentId: null,
      },
    });
  }
  for (const chat of ROLLED) {
    void emit("session_status", { sessionId: chat, status: "in_progress", modified: new Date().toISOString() });
  }
}, 1500);

// A remote's bots are read on its connect, which the mock has none of; later
// than the rest, once the app's own listener is up.
if (OLD) setTimeout(() => changed(OLD_SERVER), 3000);
