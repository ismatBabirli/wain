// The whole app with bots on their own Wain Cloud machines (#258), for New
// bot and the template gallery with Cloud picked, a free org greyed, a bot's
// first chat while its machine starts, Edit bot's size and its restart
// confirm, the lines a bot's machine posts in its chat, and the delete
// confirm. Tauri's IPC is mocked: the page answers what the Mac's server asks
// wainhq.com, and making a bot on Cloud adds its machine to the server list,
// as This Mac's server does. Each board's state is one URL:
//
// - `?orgs=free` puts Plorigo on Free, so New bot greys Cloud with why.
// - `?chat=lines` opens Designer on its machine's three lines, `?chat=deletes`
//   on the lines before and after its machine's deletion.
// - `?busy` has Designer mid-turn, so a size change asks to restart first.
// - `?pace=4` stretches each faked step of a start four times.
// - `?mode=dark` turns it dark; `?big` zooms to 150%, as ⌘+ does.

import { emit } from "@tauri-apps/api/event";
import { mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import React from "react";
import ReactDOM from "react-dom/client";
import "streamdown/styles.css";

import type { CloudState } from "@/lib/cloud";
import type { OrgBots } from "@/lib/cloudBots";
import type { AgentAvailability, AgentEvent, Bot, BotPreview, CloudBotLine, Model, Project, ServerInfo, SessionIndexItem } from "@/types/events";

const params = new URLSearchParams(location.search);
const FREE = params.get("orgs") === "free";
const CHAT = params.get("chat");
const BUSY = params.has("busy");
const PACE = Number(params.get("pace") ?? 1) || 1;

const LOCAL = "local";
const REPO = "/Users/you/code/wain";
const BOTS_DIR = "/home/wain/.wain/bots";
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
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms * PACE));

const PLORIGO = { id: "o1", name: "Plorigo" };
const SIDE = { id: "o2", name: "Side Projects" };
const SIZES = [
  { id: "2cpu-4gb", name: "Small", vcpu: 2, memoryGb: 4, perHourCents: 5 },
  { id: "4cpu-8gb", name: "Medium", vcpu: 4, memoryGb: 8, perHourCents: 10 },
  { id: "8cpu-16gb", name: "Large", vcpu: 8, memoryGb: 16, perHourCents: 20 },
  { id: "16cpu-32gb", name: "Extra large", vcpu: 16, memoryGb: 32, perHourCents: 40 },
];

const orgState = (org: typeof PLORIGO, over: Partial<CloudState["orgs"][number]> = {}): CloudState["orgs"][number] => ({
  ...org,
  slug: org.name.toLowerCase().replace(/ /g, "-"),
  plan: { id: "plus", name: "Plus" },
  trial: { open: false, on: false },
  leftCents: 3120,
  awake: 1,
  awakeCap: 10,
  largest: "8cpu-16gb",
  manage: true,
  blocked: { "16cpu-32gb": "Pro" },
  refused: null,
  bots: true,
  botSize: "4cpu-8gb",
  ...over,
});
const CLOUD_STATE: CloudState = {
  signedIn: true,
  site: "https://wainhq.com",
  sizes: SIZES,
  defaultSize: "4cpu-8gb",
  lastSize: null,
  orgs: FREE
    ? [orgState(PLORIGO, { plan: { id: "free", name: "Free" }, bots: false, blocked: { "8cpu-16gb": "Plus", "16cpu-32gb": "Pro" } })]
    : [orgState(PLORIGO), orgState(SIDE, { plan: { id: "free", name: "Free" }, bots: false, leftCents: 500 })],
  repo: null,
};

/// A bot's Cloud machine as This Mac's server lists it.
function cloudServer(id: string, name: string, phase: string, size: string, line: CloudBotLine | null = null): ServerInfo {
  return {
    id,
    name: `${name} on Cloud`,
    named: true,
    url: `wss://${id}.cloud.wainhq.com`,
    ssh: null,
    on: true,
    status: phase === "deleted" ? "disconnected" : "connected",
    stage: null,
    error: null,
    fix: null,
    release: "0.20.0",
    beta: false,
    latest: null,
    app: false,
    transcription: false,
    restarting: false,
    boat: null,
    cloud: false,
    via: null,
    liveBrowser: false,
    botGroups: true,
    botTemplates: true,
    alerts: true,
    kind: "linux",
    cloudBot: true,
    cloudMachine: {
      id: `m-${id}`,
      repo: "",
      host: "cloud",
      unreachable: null,
      size,
      state: phase === "awake" ? "running" : "stopped",
      phase,
      pausedFor: phase === "paused" ? "idle" : null,
      seconds: 31 * 3600,
      cents: 310,
      perHourCents: 10,
      org: PLORIGO,
      deletesAt: null,
      deletedAt: phase === "deleted" ? new Date("2027-01-31T00:00:00").toISOString() : null,
      deletedFor: null,
      bot: { name, line },
    },
    cloudListedAt: Date.now(),
  };
}

const DELETED_LINE = { kind: "deleted", text: "Designer's Cloud machine was deleted on 31 Jan: Plorigo had no Cloud plan or credit for 30 days." };
const NEEDS_PLAN = { kind: "needs_plan", text: "Plorigo is on Free. Bots on Cloud need Plus or Pro." };
let servers: ServerInfo[] = [
  CHAT === "deletes"
    ? cloudServer("designer", "Designer", "deleted", "4cpu-8gb", DELETED_LINE)
    : cloudServer("designer", "Designer", CHAT === "lines" ? "paused" : "awake", "4cpu-8gb", CHAT === "lines" ? NEEDS_PLAN : null),
  cloudServer("docs", "Docs", "paused", "2cpu-4gb"),
];

const bots = new Map<string, Bot[]>([[LOCAL, []]]);
const index: SessionIndexItem[] = [];
const serverOf = new Map<string, string>();
const previews: Record<string, BotPreview> = {};
const logs = new Map<string, AgentEvent[]>();
let seq = 0;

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

function event(sessionId: string, payload: object, ts: string): AgentEvent {
  const e = { id: `ev-${seq}`, sessionId, harness: "claude_code", seq: seq++, ts, turnId: null, subagent: null, payload } as AgentEvent;
  logs.set(sessionId, [...(logs.get(sessionId) ?? []), e]);
  return e;
}
const said = (chat: string, text: string, at: string) =>
  event(chat, { type: "user_message", text, images: [], issues: [], baseline: null, from: null, cwd: null }, at);
const replied = (chat: string, text: string, at: string) => event(chat, { type: "assistant_text", block: null, text }, at);
const notice = (chat: string, text: string, at: string) => event(chat, { type: "notice", text, model: null }, at);
const MORNING = { name: "Morning check", prompt: "Check yesterday's merged PRs for design issues." };
/// A run of the routine reporting back, as `sender` stamps it.
const ran = (chat: string, run: string, at: string) =>
  event(chat, { type: "user_message", text: "Two PRs changed the settings cards.", images: [], issues: [], baseline: null, cwd: null,
    from: { sessionId: run, title: MORNING.name, routine: true, prompt: MORNING.prompt } }, at);
/// A run Wain skipped, its routine riding the notice.
const skipped = (chat: string, text: string, at: string) => event(chat, { type: "notice", text, model: null, routine: MORNING }, at);

/// One bot with its chat on `server`, its log written by `write`.
function seed(server: string, n: number, name: string, avatar: Bot["avatar"], at: number, reply: string, write?: (chat: string) => void) {
  const id = `b${String(n).padStart(7, "0")}`;
  const dir = server === LOCAL ? `/Users/you/.wain/bots/${id}` : `${BOTS_DIR}/${id}`;
  const bot: Bot = { id, name, path: dir, created: ago(30_000), avatar };
  bots.set(server, [...(bots.get(server) ?? []), bot]);
  const chat = sid(n);
  serverOf.set(chat, server);
  index.push(item(chat, name, { cwd: dir, projectPath: dir, created: bot.created, modified: ago(at), status: BUSY && n === 1 ? "in_progress" : "idle" }));
  if (write) write(chat);
  else replied(chat, reply, ago(at));
  previews[chat] = { text: reply, replies: 0 };
}

const day = (d: string) => new Date(`${d}T09:00:00`).toISOString();
seed("designer", 1, "Designer", { shape: "round", hue: 80 }, 60, "Two PRs changed the settings cards. Both match the design system.", (chat) => {
  if (CHAT === "lines") {
    ran(chat, "run-1", day("2026-12-30"));
    notice(chat, "Waiting for a free Cloud machine", day("2026-12-30"));
    replied(chat, "Two PRs changed the settings cards. Both match the design system.", day("2026-12-30"));
    skipped(chat, "Skipped: Plorigo is out of Cloud time.", day("2026-12-31"));
    skipped(chat, NEEDS_PLAN.text, day("2027-01-01"));
  } else if (CHAT === "deletes") {
    skipped(chat, NEEDS_PLAN.text, day("2027-01-01"));
    notice(chat, "Plorigo has no Cloud plan or credit. Designer's Cloud machine will be deleted on 31 Jan.", day("2027-01-24"));
  } else {
    said(chat, "What changed in the settings cards today?", ago(62));
    replied(chat, "Two PRs changed the settings cards. Both match the design system.", ago(60));
  }
});
seed(LOCAL, 2, "Ops", { shape: "capsule", hue: 185 }, 34, "0.36.0 is out on all three platforms.");
seed("docs", 3, "Docs", { shape: "round", hue: 340 }, 60, "Updated the Spaces page for the new switcher.");
[
  { title: "Settings: dark-mode toggle", at: 6 },
  { title: "Island: quieter send sound", at: 0, status: "in_progress" as const },
  { title: "Homepage: bots hero", at: 40 },
  { title: "Settings: search box", at: 120 },
].forEach((t, i) => {
  const id = sid(100 + i);
  serverOf.set(id, LOCAL);
  index.push(item(id, t.title, { modified: ago(t.at), created: ago(t.at + 60), status: t.status ?? "idle" }));
});

const orgBots = (): OrgBots => ({
  defaultSize: "4cpu-8gb",
  manage: true,
  since: new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString(),
  bots: servers.flatMap((s) => {
    const m = s.cloudMachine;
    if (!m?.bot) return [];
    return [{ id: m.id, name: m.bot.name ?? s.name, avatar: null, size: m.size, phase: m.phase, pausedFor: m.pausedFor, line: m.bot.line, seconds: m.seconds, cents: m.cents, mine: true }];
  }),
});

function emitFrom(server: string, name: string, payload: unknown) {
  void (server === LOCAL ? emit(name, payload) : emit("server_event", { server, event: name, payload }));
}
const serversChanged = () => void emit("servers_changed", servers);

async function answer(cmd: string, a: Record<string, unknown>, server: string): Promise<unknown> {
  const mine = bots.get(server) ?? [];
  switch (cmd) {
    case "agent_availability":
      return [
        { harness: "claude_code", label: "Claude Code", available: true, reason: "", installCommand: null, docsUrl: null, loginCommand: "", loginHint: null } satisfies AgentAvailability,
      ];
    case "list_projects":
      return server === LOCAL ? PROJECTS : [];
    case "list_models":
      return MODELS;
    case "list_branches":
      return { current: "main", branches: ["main"], defaultBase: "main", dirty: 0 };
    case "list_servers":
      return servers;
    case "cloud_info":
      return { on: true, error: null };
    case "cloud_state":
      return CLOUD_STATE;
    case "cloud_org_bots":
      return orgBots();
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
    case "start_cloud_bot": {
      await wait(9000);
      const id = `new${servers.length}`;
      const made = cloudServer(id, String(a.name), "awake", String(a.size));
      servers = [...servers, { ...made, status: "connecting" }];
      serversChanged();
      setTimeout(() => {
        servers = servers.map((s) => (s.id === id ? made : s));
        serversChanged();
        announce(id);
      }, 4000 * PACE);
      return { server: id, name: made.name };
    }
    case "create_bot":
    case "create_template_bot": {
      const id = `b${String(200 + mine.length).padStart(7, "0")}`;
      const bot: Bot = { id, name: String(a.name ?? "Designer"), path: `${BOTS_DIR}/${id}`, created: new Date().toISOString(), avatar: (a.avatar as Bot["avatar"]) ?? { shape: "round", hue: 80 } };
      bots.set(server, [...mine, bot]);
      emitFrom(server, "bots_changed", null);
      return bot;
    }
    case "start_bot": {
      await wait(3000);
      const bot = mine.find((b) => b.id === a.id)!;
      // On the agent the start asked for, as the server's `start_bot` starts it.
      const agent = { harness: a.harness, model: a.model, effort: a.effort, permissionMode: a.permissionMode, fast: a.fast } as Partial<SessionIndexItem>;
      const chat = item(sid(500 + index.length), bot.name, { ...agent, cwd: bot.path, projectPath: bot.path, created: bot.created, modified: bot.created });
      index.push(chat);
      serverOf.set(chat.sessionId, server);
      emitFrom(server, "session_changed", chat);
      return chat;
    }
    case "send_msg": {
      const sent = said(String(a.sessionId), String(a.prompt ?? ""), new Date().toISOString());
      emitFrom(server, "agent_event", sent);
      return { snapshot: null, queued: null, issues: [] };
    }
    case "resize_cloud_bot":
      if (BUSY && !a.restart) return { busy: "Designer is working. Restart its machine now?" };
      // The machine restarts at the new size: nothing reaches it until it is back.
      servers = servers.map((s) => (s.cloudMachine?.id === a.id ? { ...s, status: "connecting", cloudMachine: { ...s.cloudMachine!, size: String(a.size) } } : s));
      serversChanged();
      setTimeout(() => {
        servers = servers.map((s) => (s.cloudMachine?.id === a.id ? { ...s, status: "connected" } : s));
        serversChanged();
      }, 4000 * PACE);
      return {};
    case "edit_bot": {
      const at = mine.findIndex((b) => b.id === a.id);
      mine[at] = { ...mine[at], name: String(a.name), avatar: a.avatar as Bot["avatar"] };
      emitFrom(server, "bots_changed", null);
      return mine[at];
    }
    case "delete_bot":
      bots.set(server, mine.filter((b) => b.id !== a.id));
      emitFrom(server, "bots_changed", null);
      return null;
    case "drop_cloud_bot":
      servers = servers.filter((s) => s.id !== a.server);
      serversChanged();
      return null;
    case "pr_marks":
    case "browser_tabs":
    case "list_open_apps":
    case "list_drafts":
    case "list_slash_commands":
    case "check_agent_updates":
    case "list_local_servers":
    case "list_routines":
    case "browser_pins":
    case "held_session_flags":
      return [];
    case "server_caches":
      return {};
    case "get_integrations":
      return { linear: null, github: null };
    case "check_update":
    case "auto_merge_card":
    case "local_server":
    case "chromium_status":
    case "cloud_transcript":
    case "idle_seconds":
      return null;
    default:
      if (/^(set_|mark_|track_|notify_|warm_|reconnect_|watch_|island_|configure_|save_)/.test(cmd)) return null;
      console.info("[bots-on-cloud] nothing stubbed for", cmd, server, a);
      throw `demo: nothing stubbed for ${cmd}`;
  }
}

mockConvertFileSrc("macos");
mockIPC(
  async (cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    const to = cmd === "server_invoke" ? servers.find((s) => s.id === a.server) : undefined;
    // As `server_invoke` answers a machine still starting or restarting.
    if (to?.status === "connecting") throw `${to.name} is not connected`;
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

localStorage.setItem("ade.theme", params.get("theme") ?? "default");
localStorage.setItem("ade.mode", params.get("mode") ?? "light");
localStorage.setItem("ade.sidebarWidth", "240");
localStorage.setItem("wain.phoneAppSeen", "true");
// The app's largest text is the webview's zoom, which a browser page has
// none of: CSS zoom stands in, at Safari's 150% step.
if (params.has("big")) document.documentElement.style.zoom = "1.5";

const { default: App } = await import("@/App");

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

// A remote is read on its connect, which its `live_state` frame says and the
// mock has none of; also sent for a machine a start adds.
const announce = (server: string) => emitFrom(server, "live_state", { asks: [], tasks: [], secrets: [], logins: [] });
setTimeout(() => servers.forEach((s) => announce(s.id)), 2500);
