import { emit } from "@tauri-apps/api/event";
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
import { TAILNET_ONLY } from "@/lib/serverOrgs";
import { ALL_SETTINGS_TABS, type SettingsTab } from "@/lib/settingsTabs";
import type { Bot, LinkState, RemoteAccess, ServerInfo, ServerKind, TailscaleNeed } from "@/types/events";
import "../App.css";

/// The real Settings page, every tab, with Rust answered in the page: the
/// stills the redesign (#274) is judged by beside its "Settings — …" boards.
/// `?tab=` opens a tab; `?orgs=0` is a reader with no organization linked
/// (one plain Servers card), the default two orgs and an unlinked server.
/// Cloud (#254): `?cloud=notlinked|notconnected|member|none` picks the GitHub
/// card's state, `?org=chatale` opens Chatale AI; `signedout` and `closed` list
/// no Cloud tab, so `?tab=cloud` lands on Servers. `?cloudWait=2000` holds the
/// answer back, for the tab while the site hasn't answered. Projects (#259):
/// `?project=` and the rest are in `cloudProjects.ts`.
/// Plans and spend (#255): `?plan=plus|try|low|credit|out|ending|lapse7|lapse1|deleted`
/// picks the shown org's plan card, dated off today; `try` reads best with
/// `?org=side` and `low` with `?org=chatale`, as their boards are drawn.
/// Bots on Cloud (#258): `?bots=1` adds two bots' Cloud machines, on Servers
/// and Cloud's Bots card; `?bots=deletes` and `?bots=deleted` are the card a
/// week before its machine's deletion and after it.
/// Your own Boat (#260): `?boat=none|connected|tasks|key_refused|sign_in_ended|unreachable`,
/// none by default; `tasks` has two tasks with machines there, for Remove's
/// dialog. A key not starting `boat_` is refused, for the key dialog's error.
/// `&terms=0` leaves the Cloud terms unaccepted: Use an API key and Sign in
/// with Boat go through the terms step, and with a connected `?boat=` it is
/// "The Cloud terms changed", asked as the tab opens.
/// Remote access (#312), on This Mac: `?remote=off|tailscale|starting`, or
/// `?need=install|start|sign_in|https|operator|taken` (`&fix=1` for one Wain
/// fixes) for what Tailscale still wants. Picking a way starts it a moment
/// later, as a server does. `starting` starts Studio Mac on the relay too,
/// `?old=1` makes Studio Mac a server from before Tailscale, and
/// `?tailnet=1` puts the unreachable Windows PC on a tailnet address.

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
const TERMS_PAGE = "https://www.wainhq.com/docs/reference/cloud-terms";
let boatState: BoatState = {
  signIn: true,
  available: true,
  terms: { version: "2026-12-04", accepted: params.get("terms") !== "0", url: TERMS_PAGE, changes: `${TERMS_PAGE}#changes` },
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
/// The site's terms step: refused until the version in force is accepted
/// before or sent now, which records it.
function acceptBoatTerms(sent: unknown) {
  const terms = boatState.terms!;
  if (terms.accepted) return;
  if (sent !== terms.version) throw "Accept the Wain Cloud terms to connect your Boat.";
  boatState = { ...boatState, terms: { ...terms, accepted: true } };
}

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
  botSpaces: true,
  botTemplates: true,
  alerts: true,
  kind,
  cloudBot: false,
  cloudMachine: null,
  cloudListedAt: null,
  ...extra,
});

const LOCAL_INFO = server("local", "Ismat's MacBook Pro", "mac", { url: "", app: true });
const botsShown = params.get("bots");
const botLine =
  botsShown === "deletes"
    ? { kind: "deletes", text: "Plorigo has no Cloud plan or credit. Designer's Cloud machine will be deleted on 31 Jan." }
    : botsShown === "deleted"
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
      host: "cloud",
      unreachable: null,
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
const BOT_SERVERS = !botsShown
  ? []
  : botsShown === "1"
    ? [botServer("designer", "Designer", "awake", "4cpu-8gb", 31 * 3600, 310), botServer("docs", "Docs", "paused", "2cpu-4gb", 12 * 3600, 60)]
    : [botServer("designer", "Designer", botsShown === "deleted" ? "deleted" : "paused", "4cpu-8gb", 0, 0)];
const REMOTES = [
  server("build", "build-box", "linux", { ssh: "ssh build-box" }),
  server("studio", "Studio Mac", "mac", { url: "wss://studio.relay.wainhq.com" }),
  params.get("tailnet")
    ? server("win", "Dev server", "linux", { url: "wss://dev-server.tail1a2b.ts.net", status: "disconnected", error: TAILNET_ONLY })
    : server("win", "Windows PC", "windows", { status: "disconnected", error: "Not reachable" }),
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
// Your accounts (#257): `?accounts=none` has no keys, `claude` a Claude key in
// use and Codex on each machine, `both` a key for each with Codex's off, as
// Vault's Cloud keys board draws them (`?tab=secrets`). The site's own rules:
// a save makes the key the way, and a refused paste never echoes it.
const PROVIDERS = [
  { provider: "anthropic", name: "Anthropic", agent: "claude_code", agentName: "Claude", fits: /^sk-ant-[A-Za-z0-9_-]{20,}$/ },
  { provider: "openai", name: "OpenAI", agent: "codex", agentName: "Codex", fits: /^sk-(?!ant-)[A-Za-z0-9_-]{20,}$/ },
] as const;
const claudeKey = { anthropic: { last4: "4f2a", addedAt: "2026-12-01T10:00:00Z", on: true } };
const keys: Record<string, { last4: string; addedAt: string; on: boolean }> =
  params.get("accounts") === "claude"
    ? claudeKey
    : params.get("accounts") === "both"
      ? { ...claudeKey, openai: { last4: "9c1e", addedAt: "2026-12-02T10:00:00Z", on: false } }
      : {};
const accountView = (p: (typeof PROVIDERS)[number]) => {
  const k = keys[p.provider];
  const { fits: _, ...rest } = p;
  return { ...rest, key: k ? { last4: k.last4, addedAt: k.addedAt } : null, way: k?.on ? "key" : "machine" };
};
function accountsMock(cmd: string, args: Record<string, unknown>) {
  if (cmd === "cloud_accounts") return { accounts: PROVIDERS.map(accountView) };
  const p = PROVIDERS.find((p) => p.provider === args.provider);
  if (!p) throw "Wain Cloud takes no API key for that.";
  if (cmd === "cloud_account_save") {
    const key = String(args.key ?? "").trim();
    if (!p.fits.test(key)) throw `That isn't an ${p.name} API key.`;
    keys[p.provider] = { last4: key.slice(-4), addedAt: new Date().toISOString(), on: true };
  } else if (cmd === "cloud_account_way") {
    if (!keys[p.provider] && args.way === "key") throw `Add an ${p.name} API key first.`;
    if (keys[p.provider]) keys[p.provider].on = args.way === "key";
  } else if (cmd === "cloud_account_remove") {
    delete keys[p.provider];
  }
  return { account: accountView(p) };
}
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

const DAY = 86_400_000;
const today = new Date();
const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
const monthEnd = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1));
const iso = (d: Date) => d.toISOString();
const daysIn = Math.round((monthEnd.getTime() - monthStart.getTime()) / DAY);
const spentDays = [250, 410, 180, 270, 160, 90, 220];
const spender = (key: string, title: string, by: string, size: string, h: number) => ({
  key,
  kind: "task",
  title,
  by,
  size,
  seconds: h * 3600,
  cents: h * (size === "8cpu-16gb" ? 20 : 10),
});
const USAGE = {
  from: iso(monthStart),
  to: iso(monthEnd),
  days: Array.from({ length: daysIn }, (_, i) => (i <= today.getUTCDate() - 1 ? (spentDays[i] ?? 120) : 0)),
  totalCents: 1380,
  sizes: [
    { size: "4cpu-8gb", seconds: 96 * 3600, cents: 960 },
    { size: "8cpu-16gb", seconds: 21 * 3600, cents: 420 },
  ],
  spenders: [
    spender("a", "Fix the login redirect loop", "Senior Engineer", "8cpu-16gb", 14),
    spender("b", "Redo the settings cards", "Ismat", "4cpu-8gb", 22),
    spender("c", "Write the Cloud docs", "Manager", "4cpu-8gb", 9),
    spender("d", "Stripe webhook retries", "Engineer", "8cpu-16gb", 4),
    spender("e", "Renew the TLS certs", "Ismat", "4cpu-8gb", 8),
    spender("f", "Onboarding copy pass", "Designer", "4cpu-8gb", 8),
    spender("g", "Sidebar search loses focus", "Ismat", "4cpu-8gb", 8),
    spender("h", "Fix the Linear sync", "Senior Engineer", "4cpu-8gb", 8),
    spender("i", "Paywall plan goes first", "Manager", "4cpu-8gb", 8),
    spender("j", "PR #212 follow-up", "Engineer", "4cpu-8gb", 8),
    spender("k", "Webhook retries", "Engineer", "4cpu-8gb", 6),
    spender("l", "Docs screenshots", "Ismat", "4cpu-8gb", 5),
    spender("m", "Island tab", "Designer", "4cpu-8gb", 3),
    spender("n", "Changelog pass", "Manager", "4cpu-8gb", 1),
  ],
};
const plan = params.get("plan") ?? "plus";
const PLUS = { id: "plus", name: "Plus", priceCents: 2000 };
const FREE = { id: "free", name: "Free", priceCents: 0 };
function billing(orgId: string) {
  const org = CLOUD_ORGS.find((o) => o.id === orgId) ?? CLOUD_ORGS[0];
  const base = {
    organization: { id: org.id, name: org.name },
    plan: PLUS,
    status: "active",
    period: { start: iso(monthStart), end: iso(monthEnd) },
    renewsAt: iso(monthEnd),
    endsAt: null as string | null,
    nextPlan: null,
    includedCents: 2000,
    includedUsedCents: 1380,
    creditCents: 2500,
    leftCents: 3120,
    left: "$31.20 left · about 312 hours at 4 vCPU",
    trial: { open: false, on: false, cents: 500 },
    awakeCap: 10,
    warning: null as { kind: string; text: string } | null,
    deletesAt: null as string | null,
    lapsedAt: null as string | null,
    ended: null as { plan: string; at: string } | null,
    usage: USAGE as typeof USAGE | null,
    manage: org.manage,
  };
  const free = { ...base, plan: FREE, renewsAt: null, includedCents: 0, includedUsedCents: 0, creditCents: 0, leftCents: 0, left: "$0.00 left · about 0 hours at 4 vCPU", usage: null };
  const lapsing = (days: number) => ({
    ...free,
    ended: { plan: "Plus", at: iso(new Date(today.getTime() - (30 - days) * DAY)) },
    deletesAt: iso(new Date(today.getTime() + days * DAY)),
  });
  switch (plan) {
    case "try":
      return { ...free, trial: { open: true, on: false, cents: 500 } };
    case "low":
      return {
        ...free,
        trial: { open: false, on: true, cents: 500 },
        creditCents: 90,
        leftCents: 90,
        left: "$0.90 left · about 9 hours at 4 vCPU",
        warning: { kind: "low", text: `${org.name} has used 80% of its Cloud time this month: $0.90 left, about 9 hours at 4 vCPU.` },
        usage: { ...USAGE, totalCents: 410 },
      };
    case "credit":
      return {
        ...base,
        includedUsedCents: 2000,
        leftCents: 2500,
        left: "$25.00 left · about 250 hours at 4 vCPU",
        warning: { kind: "credit", text: `Plus's $20 is used up. Cloud is now spending ${org.name}'s credit: $25.00 left.` },
      };
    case "out":
      return {
        ...base,
        includedUsedCents: 2000,
        creditCents: 0,
        leftCents: 0,
        left: "$0.00 left · about 0 hours at 4 vCPU",
        warning: { kind: "out", text: `${org.name} is out of Cloud time. Its Cloud machines are paused.` },
      };
    case "ending":
      return { ...base, renewsAt: null, endsAt: iso(monthEnd) };
    case "lapse7":
      return lapsing(6.5);
    case "lapse1":
      return lapsing(0.6);
    case "deleted":
      return { ...free, ended: { plan: "Plus", at: iso(new Date(today.getTime() - 33 * DAY)) }, lapsedAt: iso(new Date(today.getTime() - 3 * DAY)) };
    default:
      return base;
  }
}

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

const RELAY_AT = (id: string) => `wss://${id}-7f3a.relay.wainhq.com`;
const TAILNET_AT = (id: string) => `https://${id}.tail1a2b.ts.net`;
const wanted = params.get("need") as TailscaleNeed["kind"] | null;
const fixable = params.get("fix") === "1";
const NEED: TailscaleNeed | null = (() => {
  switch (wanted) {
    case "install":
    case "start":
      return { kind: wanted, fix: fixable };
    case "sign_in":
      return { kind: "sign_in", fix: fixable, url: null };
    case "https":
      return { kind: "https", url: null };
    case "operator":
      return { kind: "operator", user: "ismat" };
    case "taken":
      return { kind: "taken", target: "http://127.0.0.1:3000" };
    default:
      return null;
  }
})();
const remoteMode = params.get("remote");
const remotes: Record<string, RemoteAccess> = {
  local: (() => {
    if (NEED) return { on: true, tailscale: true, transport: "tailscale", address: null, error: null, need: NEED, used: true };
    switch (remoteMode) {
      case "off":
        return { on: false, tailscale: false, transport: "relay", address: null, error: null, need: null, used: true };
      case "tailscale":
        return { on: true, tailscale: true, transport: "tailscale", address: TAILNET_AT("ismat-mbp"), error: null, need: null, used: true };
      case "starting":
        return { on: true, tailscale: true, transport: "tailscale", address: null, error: null, need: null, used: true };
      default:
        return { on: true, tailscale: false, transport: "relay", address: RELAY_AT("ismat-mbp"), error: null, need: null, used: true };
    }
  })(),
  build: { on: false, tailscale: false, transport: "relay", address: null, error: null, need: null, used: false },
  studio:
    remoteMode === "starting"
      ? { on: true, tailscale: false, transport: "relay", address: null, error: null, need: null, used: true }
      : { on: false, tailscale: false, transport: "relay", address: null, error: null, need: null, used: true },
};
// A server from before Tailscale answers the three fields it had.
const answer = (id: string) => {
  const now = remotes[id] ?? { on: false, tailscale: false, transport: "relay", address: null, error: null, need: null, used: true };
  return id === "studio" && params.get("old") ? { on: now.on, address: now.address, error: now.error } : now;
};
const announce = (id: string) => {
  const payload = answer(id);
  void (id === "local" ? emit("remote_access_changed", payload) : emit("server_event", { server: id, event: "remote_access_changed", payload }));
};
const serve = (id: string) =>
  setTimeout(() => {
    const now = remotes[id];
    if (!now?.on || now.address || now.need) return;
    remotes[id] = { ...now, address: now.tailscale ? TAILNET_AT(id) : RELAY_AT(id) };
    announce(id);
  }, 1500);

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
      return answer(call.server);
    case "set_remote_access": {
      const was = remotes[call.server];
      const on = Boolean(call.args.on);
      const tailscale = params.get("old") && call.server === "studio" ? false : ((call.args.tailscale as boolean | undefined) ?? was?.tailscale ?? false);
      remotes[call.server] = { on, tailscale, transport: tailscale ? "tailscale" : "relay", address: null, error: null, need: on && tailscale && call.server === "local" ? NEED : null, used: (was?.used ?? true) || on };
      // As the server does: every view of it hears the switch, not just the caller.
      setTimeout(() => announce(call.server));
      if (on) serve(call.server);
      return answer(call.server);
    }
    case "remote_access_fix":
      await new Promise((done) => setTimeout(done, 2000));
      remotes[call.server] = { ...remotes[call.server], need: null };
      announce(call.server);
      serve(call.server);
      return null;
    case "remote_access_qr":
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="white"/><rect x="1" y="1" width="3" height="3"/><rect x="6" y="1" width="3" height="3"/><rect x="1" y="6" width="3" height="3"/></svg>`;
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
        { name: "GITHUB_TOKEN", modified: "2026-12-01T12:00:00Z", always: true },
        { name: "OPENAI_API_KEY", modified: "2026-11-28T12:00:00Z" },
        { name: "NPM_TOKEN", modified: "2026-11-14T12:00:00Z", always: true },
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
      acceptBoatTerms(call.args.terms);
      return (boatState = { ...boatState, boat: boatAccount({}) });
    case "cloud_boat_connect":
      acceptBoatTerms(call.args.terms);
      return { url: `${SITE}/api/cloud/boat/start` };
    case "cloud_boat_terms":
      acceptBoatTerms(call.args.terms);
      return boatState;
    case "cloud_boat_remove":
      return (boatState = { ...boatState, boat: null });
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
      if (!botsShown) throw "Not found";
      return {
        defaultSize: "4cpu-8gb",
        manage: cloud !== "member",
        since: `${SINCE[botsShown]}T00:00:00.000Z`,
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
    case "cloud_billing":
      return billing(String(call.args.org));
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
    case "cloud_accounts":
    case "cloud_account_save":
    case "cloud_account_way":
    case "cloud_account_remove":
      return accountsMock(call.cmd, call.args);
    case "notify_state":
      return { toggles: { asks: true, messages: true, ready: true, failures: false, at: null }, chats: [] };
    default:
      return null;
  }
}, { shouldMockEvents: true });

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
