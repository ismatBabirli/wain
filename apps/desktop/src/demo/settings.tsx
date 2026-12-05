import { mockIPC } from "@tauri-apps/api/mocks";
import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";

import SettingsPage from "@/components/SettingsPage";
import { TooltipProvider } from "@/components/ui/tooltip";
import { projectsMock } from "@/demo/cloudProjects";
import type { BoatAccount, BoatState } from "@/lib/cloudBoat";
import DemoThemeBar from "@/demo/ThemeBar";
import { useIntegrations } from "@/hooks/useIntegrations";
import { refreshBots } from "@/lib/bots";
import { ALL_SETTINGS_TABS, type SettingsTab } from "@/lib/settingsTabs";
import type { Bot, LinkState, ServerInfo, ServerKind } from "@/types/events";
import "../App.css";

/// The real Settings page, every tab, with Rust answered in the page: the
/// stills the redesign (#274) is judged by beside its "Settings — …" boards.
/// `?tab=` opens a tab; `?orgs=0` is a reader with no organization linked
/// (one plain Servers card), the default two orgs and an unlinked server.
/// Cloud (#254): `?cloud=notlinked|notconnected|member|none` picks the GitHub
/// card's state, `?org=chatale` opens Chatale AI; `signedout` and `closed` list
/// no Cloud tab, so `?tab=cloud` lands on Servers. `?cloudWait=2000` holds the
/// answer back, for the tab while the site hasn't answered. Projects (#259):
/// `?project=` and the rest are in `cloudProjects.ts`. Your own Boat (#260):
/// `?boat=none|connected|tasks|key_refused|sign_in_ended|unreachable`, none by
/// default; `tasks` has two tasks with machines there, for Remove's dialog. A
/// key not starting `boat_` is refused, for the key dialog's error.

const params = new URLSearchParams(location.search);

const boatAccount = (over: Partial<BoatAccount>): BoatAccount => ({
  way: "key",
  account: { id: "acct_demo", name: "plorigo-boat" },
  broken: null,
  unreachable: false,
  checkedAt: new Date().toISOString(),
  connectedAt: new Date().toISOString(),
  sizes: ["2cpu-4gb", "4cpu-8gb", "8cpu-16gb"],
  tasks: [],
  ...over,
});
let boatState: BoatState = {
  signIn: true,
  available: true,
  boat: (() => {
    switch (params.get("boat")) {
      case "connected":
        return boatAccount({});
      case "tasks":
        return boatAccount({
          tasks: [
            { id: "m1", repo: "plorigo/wain", title: "Onboarding copy pass", state: "awake" },
            { id: "m2", repo: "plorigo/wain", title: "Stripe webhook retries", state: "paused" },
          ],
        });
      case "key_refused":
        return boatAccount({ broken: { reason: "key_refused", message: "Boat refused the key. It may have been revoked." }, sizes: null });
      case "sign_in_ended":
        return boatAccount({ way: "sign_in", broken: { reason: "sign_in_ended", message: "Your Boat sign-in ended." }, sizes: null });
      case "unreachable":
        return boatAccount({ unreachable: true, sizes: null });
      default:
        return null;
    }
  })(),
};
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
  cloudMachine: null,
  cloudListedAt: null,
  ...extra,
});

const LOCAL_INFO = server("local", "Ismat's MacBook Pro", "mac", { url: "", app: true });
const REMOTES = [
  server("build", "build-box", "linux", { ssh: "ssh build-box" }),
  server("studio", "Studio Mac", "mac", { url: "wss://studio.opentunnel.xyz" }),
  server("win", "Windows PC", "windows", { status: "disconnected", error: "Not reachable" }),
];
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

// Auto merge's group on Accounts (#295): Senior Engineer is on, and the
// Codex bot (no `autoMerge`) is left out.
let bots: Bot[] = [
  { id: "wain", name: "Wain Bot", path: "/Users/ismat/bots/wain", created: "2026-10-01T10:00:00Z", autoMerge: false },
  { id: "manager", name: "Wain ADE: Manager", group: "Wain ADE", path: "/Users/ismat/bots/manager", created: "2026-11-01T10:00:00Z", autoMerge: false },
  { id: "engineer", name: "Wain ADE: Senior Engineer", group: "Wain ADE", path: "/Users/ismat/bots/engineer", created: "2026-11-02T10:00:00Z", autoMerge: true },
  { id: "designer", name: "Designer", path: "/Users/ismat/bots/designer", created: "2026-11-03T10:00:00Z" },
];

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
      return [];
    case "list_bots":
      return call.server === "local" ? bots : [];
    case "set_bot_auto_merge":
      bots = bots.map((b) => (b.id === call.args.id ? { ...b, autoMerge: Boolean(call.args.on) } : b));
      return null;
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
    case "cloud_info":
      return { on: cloud !== "signedout", error: null };
    case "cloud_boat":
    case "cloud_boat_test":
      return boatState;
    case "cloud_boat_key":
      if (!/^boat_/.test(String(call.args.key ?? ""))) throw "Boat refused the key. Check it and try again.";
      return (boatState = { ...boatState, boat: boatAccount({}) });
    case "cloud_boat_connect":
      return { url: `${SITE}/api/cloud/boat/start` };
    case "cloud_boat_remove":
      return (boatState = { ...boatState, boat: null });
    case "cloud_github":
      return CLOUD_CARDS[String(call.args.org)];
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

void refreshBots();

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
