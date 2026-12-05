import { mockIPC } from "@tauri-apps/api/mocks";
import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";

import SettingsPage from "@/components/SettingsPage";
import { TooltipProvider } from "@/components/ui/tooltip";
import { projectsMock } from "@/demo/cloudProjects";
import DemoThemeBar from "@/demo/ThemeBar";
import { useIntegrations } from "@/hooks/useIntegrations";
import { ALL_SETTINGS_TABS, type SettingsTab } from "@/lib/settingsTabs";
import type { LinkState, ServerInfo, ServerKind } from "@/types/events";
import "../App.css";

/// The real Settings page, every tab, with Rust answered in the page: the
/// stills the redesign (#274) is judged by beside its "Settings — …" boards.
/// `?tab=` opens a tab; `?orgs=0` is a reader with no organization linked
/// (one plain Servers card), the default two orgs and an unlinked server.
/// Cloud (#254): `?cloud=notlinked|notconnected|member|none` picks the GitHub
/// card's state, `?org=chatale` opens Chatale AI; `signedout` and `closed` list
/// no Cloud tab, so `?tab=cloud` lands on Servers. `?cloudWait=2000` holds the
/// answer back, for the tab while the site hasn't answered. Projects (#259):
/// `?project=` and the rest are in `cloudProjects.ts`. Bots on Cloud (#258):
/// `?bots=1` adds two bots' Cloud machines, on Servers and Cloud's Bots card;
/// `?bots=deletes` and `?bots=deleted` are the card a week before its
/// machine's deletion and after it.

const params = new URLSearchParams(location.search);
const tab = (ALL_SETTINGS_TABS as readonly string[]).includes(params.get("tab") ?? "")
  ? (params.get("tab") as SettingsTab)
  : "servers";
const withOrgs = params.get("orgs") !== "0";

const server = (id: string, name: string, kind: ServerKind, extra: Partial<ServerInfo> = {}): ServerInfo => ({
  id,
  name,
  named: true,
  url: `wss://${id}.example.dev`,
  ssh: null,
  on: true,
  status: "connected",
  stage: null,
  error: null,
  fix: null,
  release: "0.24.0",
  beta: false,
  latest: null,
  app: false,
  transcription: true,
  restarting: false,
  boat: null,
  cloud: false,
  via: null,
  liveBrowser: false,
  botGroups: true,
  botTemplates: true,
  alerts: true,
  kind,
  cloudBot: false,
  cloudMachine: null,
  cloudListedAt: null,
  ...extra,
});

const LOCAL_INFO = server("local", "Ismat's MacBook Pro", "mac", { url: "", app: true });
const bots = params.get("bots");
const botLine =
  bots === "deletes"
    ? { kind: "deletes", text: "Plorigo has no Cloud plan or credit. Designer's Cloud machine will be deleted on 31 Jan." }
    : bots === "deleted"
      ? { kind: "deleted", text: "Designer's Cloud machine was deleted on 31 Jan: Plorigo had no Cloud plan or credit for 30 days." }
      : null;
/// A bot's own Cloud machine as This Mac's server lists it.
const botServer = (id: string, name: string, phase: string, size: string, seconds: number, cents: number) =>
  server(id, `${name} on Cloud`, "linux", {
    cloudBot: true,
    cloudListedAt: Date.now(),
    cloudMachine: {
      id: `m-${id}`,
      repo: "",
      size,
      state: phase === "awake" ? "running" : "stopped",
      phase,
      pausedFor: phase === "paused" ? "idle" : null,
      seconds,
      cents,
      perHourCents: 10,
      org: { id: "o1", name: "Acme" },
      deletesAt: null,
      deletedAt: null,
      deletedFor: null,
      bot: { name, line: id === "designer" ? botLine : null },
    },
  });
const BOT_SERVERS = !bots
  ? []
  : bots === "1"
    ? [botServer("designer", "Designer", "awake", "4cpu-8gb", 31 * 3600, 310), botServer("docs", "Docs", "paused", "2cpu-4gb", 12 * 3600, 60)]
    : [botServer("designer", "Designer", bots === "deleted" ? "deleted" : "paused", "4cpu-8gb", 0, 0)];
const REMOTES = [
  server("build", "build-box", "linux", { ssh: "ssh build-box" }),
  server("studio", "Studio Mac", "mac", { url: "wss://studio.opentunnel.xyz" }),
  server("win", "Windows PC", "windows", { status: "disconnected", error: "Not reachable" }),
  ...BOT_SERVERS,
];
const AVATARS: Record<string, { shape: string; hue: number }> = { designer: { shape: "round", hue: 80 }, docs: { shape: "round", hue: 340 } };
const SINCE: Record<string, string> = { "1": "2026-12-01", deletes: "2027-01-01", deleted: "2027-02-01" };
const ACME = { id: "o1", name: "Acme", slug: "acme" };
const SIDE = { id: "o2", name: "Side project", slug: "side" };
const ORG_OF: Record<string, typeof ACME | null> = withOrgs
  ? { local: ACME, build: ACME, studio: SIDE, win: null }
  : {};

const cloud = params.get("cloud");
const CLOUD_ORGS = [
  { id: "plorigo", name: "Plorigo", slug: "plorigo", manage: cloud !== "member" },
  { id: "chatale", name: "Chatale AI", slug: "chatale-ai", manage: true },
  { id: "side", name: "Side Projects", slug: "side-projects", manage: true },
];
if (params.get("org")) localStorage.setItem("wain.cloudOrg", params.get("org")!);
else localStorage.removeItem("wain.cloudOrg");
const SITE = "https://www.wainhq.com";
const owner = (id: number, login: string, repos: "all" | number, extra = {}) => ({
  id,
  login,
  type: "Organization",
  avatar: `https://avatars.githubusercontent.com/u/${id}`,
  state: "connected",
  repos,
  manageUrl: `https://github.com/organizations/${login}/settings/installations/${id + 1}`,
  ...extra,
});
const CLOUD_CARDS: Record<string, unknown> = {
  plorigo: {
    account: cloud === "notlinked" ? null : { id: 42, login: "ismatBabirli" },
    canManage: cloud !== "member",
    owners: [
      owner(500, "plorigo", "all", cloud === "notconnected" ? { type: null, state: "not_installed", repos: null, manageUrl: null } : {}),
    ],
  },
  chatale: { account: { id: 42, login: "ismatBabirli" }, canManage: true, owners: [owner(600, "chatale-ai", 2)] },
  side: { account: { id: 42, login: "ismatBabirli" }, canManage: true, owners: [] },
};
const CLOUD_REPOS: Record<number, unknown> = {
  500: {
    selection: "all",
    repos: [
      { id: 1, fullName: "plorigo/wain", private: false },
      { id: 2, fullName: "plorigo/infra", private: true },
      { id: 5, fullName: "plorigo/wainhq-site", private: true },
      { id: 6, fullName: "plorigo/brand", private: true },
      { id: 7, fullName: "plorigo/notes", private: true },
    ],
  },
  600: {
    selection: "selected",
    repos: [
      { id: 3, fullName: "chatale-ai/chatale-app", private: true },
      { id: 4, fullName: "chatale-ai/chatale-api", private: true },
    ],
  },
};

const link = (id: string): LinkState => {
  const org = ORG_OF[id] ?? null;
  return {
    linked: org && { serverName: id, org, site: "https://wainhq.com" },
    pending: null,
    error: null,
  };
};

mockIPC(async (cmd, args) => {
  const call =
    cmd === "server_invoke"
      ? (args as { server: string; cmd: string; args: Record<string, unknown> })
      : { server: "local", cmd, args: args as Record<string, unknown> };
  switch (call.cmd) {
    case "local_server":
      return LOCAL_INFO;
    case "list_servers":
      return REMOTES;
    case "org_link_state":
      return link(call.server);
    case "get_remote_access":
      return call.server === "local"
        ? { on: true, address: "wss://ismat-mbp.relay.wainhq.com", error: null }
        : { on: false, address: null, error: null };
    case "share_machines":
    case "set_share_machines":
      return { on: Boolean(call.args?.on ?? false) };
    case "account_state":
      return {
        user: {
          id: "u1",
          name: "Ismat Babirli",
          email: "ismat@example.com",
          username: "ismat",
          githubLogin: "ismat",
          image: null,
          providers: ["github"],
        },
        signingIn: null,
        finishing: false,
        error: null,
        emailOff: false,
      };
    case "agent_availability":
      return [
        { harness: "claude_code", available: true, label: "Claude Code", reason: "", installCommand: null, docsUrl: null, loginCommand: "claude", loginHint: null },
        { harness: "codex", available: true, label: "Codex", reason: "", installCommand: null, docsUrl: null, loginCommand: "codex login", loginHint: null },
        { harness: "pi", available: false, label: "pi", reason: "Not installed", installCommand: "npm i -g pi", docsUrl: null, loginCommand: "pi", loginHint: null },
      ];
    case "agent_accounts":
      return [
        {
          harness: "claude_code",
          label: "Claude Code",
          installed: true,
          accounts: [{ provider: null, label: "ismat@example.com", state: "logged_in", detail: "Max plan", authType: "oauth", canSignOut: true, canChangeMethod: false, signsInElsewhere: false }],
          providers: [],
          providerFreeform: false,
          loginHint: null,
          error: null,
        },
        {
          harness: "codex",
          label: "Codex",
          installed: true,
          accounts: [{ provider: null, label: "ChatGPT Pro", state: "logged_in", detail: null, authType: "chatgpt", canSignOut: true, canChangeMethod: false, signsInElsewhere: false }],
          providers: [],
          providerFreeform: false,
          loginHint: null,
          error: null,
        },
      ];
    case "agent_auth_options":
    case "check_agent_updates":
    case "mcp_assistants":
    case "list_local_servers":
    case "list_bots":
      return [];
    case "list_secrets":
      return [
        { name: "GITHUB_TOKEN", modified: new Date(Date.now() - 3 * 86400e3).toISOString(), always: true },
        { name: "OPENAI_API_KEY", modified: new Date(Date.now() - 20 * 86400e3).toISOString() },
      ];
    case "transcription_status":
      return {
        models: [
          { id: "parakeet", name: "Parakeet V3", description: "Fast and accurate, English and 24 European languages", repo: "", revision: "", filename: "", sizeBytes: 478e6, sha256: "", languages: "25 languages", speed: 0.9, accuracy: 0.85 },
          { id: "whisper-turbo", name: "Whisper Turbo", description: "Every language Whisper knows", repo: "", revision: "", filename: "", sizeBytes: 1.6e9, sha256: "", languages: "99 languages", speed: 0.6, accuracy: 0.9 },
        ],
        installed: ["parakeet"],
        selectedModel: "parakeet",
        recommended: "parakeet",
        devices: [{ name: "MacBook Pro Microphone", isDefault: true }],
        selectedDevice: null,
        muteWhileRecording: true,
        ready: true,
        downloads: [],
        unsupported: null,
        transcribeOn: null,
      };
    case "island_prefs":
      return { "island.tap": "double", "island.placement": "notch", "island.mode": "compact" };
    case "privacy_settings":
      return { usage: true, crashReports: true, lockedBy: null };
    case "chromium_status":
      return { state: "ready", version: "138.0.7204.0", sizeBytes: 300e6 };
    case "get_integrations":
      return {
        linear: { tracker: "linear", userId: "u", userName: "Jane", orgName: "Acme" },
        github: null,
        linearWorkspace: null,
      };
    case "cloud_orgs":
      await new Promise((done) => setTimeout(done, Number(params.get("cloudWait") ?? 0)));
      return {
        signedIn: cloud !== "signedout",
        open: cloud !== "closed",
        orgs: cloud === "none" || cloud === "signedout" || cloud === "closed" ? [] : CLOUD_ORGS,
        siteUrl: SITE,
        createOrgUrl: `${SITE}/app/new`,
        linkGithubUrl: `${SITE}/app/link-github`,
      };
    case "cloud_github":
      return CLOUD_CARDS[String(call.args.org)];
    case "cloud_info":
      return { on: true, error: null };
    case "cloud_state":
      return {
        signedIn: true,
        sizes: [
          { id: "2cpu-4gb", name: "Small", vcpu: 2, memoryGb: 4, perHourCents: 5 },
          { id: "4cpu-8gb", name: "Medium", vcpu: 4, memoryGb: 8, perHourCents: 10 },
          { id: "8cpu-16gb", name: "Large", vcpu: 8, memoryGb: 16, perHourCents: 20 },
          { id: "16cpu-32gb", name: "Extra large", vcpu: 16, memoryGb: 32, perHourCents: 40 },
        ],
        defaultSize: "4cpu-8gb",
        lastSize: null,
        orgs: CLOUD_ORGS.map((o) => ({
          ...o,
          plan: { id: "plus", name: "Plus" },
          trial: { open: false, on: false },
          leftCents: 3120,
          awake: 1,
          awakeCap: 10,
          largest: "8cpu-16gb",
          blocked: { "16cpu-32gb": "Pro" },
          refused: null,
          bots: true,
          botSize: "4cpu-8gb",
        })),
        repo: null,
      };
    case "cloud_org_bots":
      if (!bots) throw "Not found";
      return {
        defaultSize: "4cpu-8gb",
        manage: cloud !== "member",
        since: `${SINCE[bots]}T00:00:00.000Z`,
        bots: BOT_SERVERS.map((s) => ({
          id: s.cloudMachine!.id,
          name: s.cloudMachine!.bot!.name,
          avatar: AVATARS[s.id],
          size: s.cloudMachine!.size,
          phase: s.cloudMachine!.phase,
          pausedFor: s.cloudMachine!.pausedFor,
          line: s.cloudMachine!.bot!.line,
          seconds: s.cloudMachine!.seconds,
          cents: s.cloudMachine!.cents,
          mine: true,
        })),
      };
    case "set_cloud_bot_size":
      return { defaultSize: call.args.size };
    case "cloud_github_repos":
      return CLOUD_REPOS[Number(call.args.owner)];
    case "cloud_github_connect":
      return { url: "https://github.com/apps/wain-cloud/installations/new?state=demo" };
    case "cloud_github_disconnect":
      return { removed: true };
    case "cloud_projects":
    case "cloud_project":
    case "cloud_project_add":
    case "cloud_project_save":
    case "cloud_project_remove":
    case "cloud_project_detect":
    case "cloud_project_reveal":
    case "cloud_project_build":
    case "cloud_project_cancel":
    case "cloud_repo_projects":
      return projectsMock(call.cmd, call.args);
    case "notify_state":
      return { toggles: { asks: true, messages: true, ready: true, failures: false, at: null }, chats: [] };
    default:
      return null;
  }
});

function Demo() {
  const integrations = useIntegrations(true);
  const [side, setSide] = useState<"left" | "right">("right");
  const [autoHide, setAutoHide] = useState(false);
  const [panelInNew, setPanelInNew] = useState(true);
  const [channel, setChannel] = useState<"stable" | "beta">("stable");
  useEffect(() => {
    document.title = `Settings — ${tab}`;
  }, []);
  return (
    <div className="flex h-screen flex-col">
      <div className="flex shrink-0 items-center gap-4 border-b border-border px-4 py-2">
        <DemoThemeBar />
      </div>
      <div className="relative min-h-0 flex-1">
        <SettingsPage
          open
          onClose={() => {}}
          initialTab={tab}
          projects={[
            { path: "/Users/ismat/projects/wain", name: "wain", space: "Work" },
            { path: "/Users/ismat/projects/site", name: "site", space: null },
          ] as never}
          spaces={["Work", "Personal"]}
          sessionItems={[]}
          onSetProjectSpace={() => {}}
          onRemoveProject={() => {}}
          onCreateSpace={() => {}}
          onRenameSpace={() => {}}
          onRemoveSpace={() => {}}
          onMoveSpace={() => {}}
          onMoveProject={() => {}}
          panelInNewTasks={panelInNew}
          onPanelInNewTasksChange={setPanelInNew}
          autoHidePanel={autoHide}
          onAutoHidePanelChange={setAutoHide}
          panelSide={side}
          onPanelSideChange={setSide}
          integrations={integrations}
          updateStatus={null}
          updateManual={"idle" as never}
          updateBlocked={false}
          onCheckUpdates={() => {}}
          onInstallUpdate={() => {}}
          updateChannel={channel}
          onUpdateChannelChange={setChannel}
          cwd="/Users/ismat/projects/wain"
        />
      </div>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <TooltipProvider>
      <Demo />
    </TooltipProvider>
  </React.StrictMode>,
);
