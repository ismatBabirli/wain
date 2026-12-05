// Stand-in for the bits of wainhq.com a signed-in wain-serve calls for Wain Cloud (#256 phone
// proof). Seeded orgs, repos and machines; no provider, no billing, no real account.
// The scenario is read from $WAIN_PROOF/scenario.json on every request, so a proof run switches state
// by rewriting that file. Listens on 127.0.0.1 only.
import http from "node:http";
import fs from "node:fs";

const PORT = 47310;
const DIR = (process.env.WAIN_PROOF ?? "/tmp/wain-cloud-proof") + "/";
const scenario = () => {
  try { return JSON.parse(fs.readFileSync(DIR + "scenario.json", "utf8")); } catch { return {}; }
};

const SIZES = [
  { id: "2cpu-4gb", name: "2 vCPU · 4 GB", vcpu: 2, memoryGb: 4, perHourCents: 10 },
  { id: "4cpu-8gb", name: "4 vCPU · 8 GB", vcpu: 4, memoryGb: 8, perHourCents: 20 },
  { id: "8cpu-16gb", name: "8 vCPU · 16 GB", vcpu: 8, memoryGb: 16, perHourCents: 40 },
];
// Scenario files say o1..o3; the phone sees ids whose badge colours match the boards
// (blue Plorigo, amber Chatale AI).
const ID = { o1: "org_plorigo3", o2: "org_chatale4", o3: "org_side5" };
const SHORT = Object.fromEntries(Object.entries(ID).map(([k, v]) => [v, k]));
const TOKENS = { c1: "1256".repeat(16), c2: "2256".repeat(16), c3: "3256".repeat(16), b1: "b156".repeat(16), b3: "b356".repeat(16) };
const PORTS = { c1: 47303, c2: 47304, c3: 47305, b1: 47306, b3: 47308 };
// Bots on Cloud (#258): Plus may run one, Free may not.
const BOTS = { o1: true, o2: false, o3: false };

function orgs(s) {
  const base = [
    { id: "o1", slug: "plorigo", name: "Plorigo", plan: { id: "plus", name: "Plus" }, trial: { open: false, on: false },
      leftCents: 3120, blocked: {} },
    { id: "o2", slug: "chatale", name: "Chatale AI", plan: { id: "free", name: "Free" }, trial: { open: false, on: true },
      leftCents: 90, blocked: { "8cpu-16gb": "Plus and up" } },
    { id: "o3", slug: "side-projects", name: "Side Projects", plan: { id: "free", name: "Free" }, trial: { open: false, on: false },
      leftCents: 0, blocked: { "8cpu-16gb": "Plus and up" } },
  ];
  return base.map((o) => ({ ...o, id: ID[o.id], awake: 1, awakeCap: 10, largest: "8cpu-16gb", manage: true,
    bots: BOTS[o.id], botSize: o.id === "o1" ? botSize : null,
    refused: (s.refused ?? {})[o.id] ?? (o.id === "o3" ? { code: "no_plan", message: "No plan on Side Projects" } : null) }));
}

function repoState(s, slug) {
  if (!slug) return null;
  if (s.repoRefused) return { slug, owner: slug.split("/")[0], orgIds: [], refused: s.repoRefused };
  const held = (s.holds ?? {})[slug] ?? (slug.startsWith("ismat/") ? ["o3"] : ["o1"]);
  return { slug, owner: slug.split("/")[0], orgIds: held.map((o) => ID[o]), refused: null };
}

const OWNERS = { o1: [{ id: 101, login: "plorigo" }], o3: [{ id: 102, login: "ismat" }] };
const REPOS = { 101: ["plorigo/wain", "plorigo/site", "plorigo/infra"], 102: ["ismat/blog", "ismat/recipes"] };

let botSize = "4cpu-8gb";
let botPlaced = false;

/// A bot's own machine: Designer's b1, its phase and line from the scenario, or the one New bot made.
function botMachine(s, id) {
  const phase = (s.phases ?? {})[id] ?? "awake";
  const awake = phase === "awake";
  return {
    id, kind: "bot", repo: "", size: "4cpu-8gb", host: "cloud", org: { id: ID.o1, name: "Plorigo" }, phase,
    state: awake ? "running" : "stopped", pausedFor: phase === "paused" ? "idle" : null,
    seconds: 111600, cents: 310, perHourCents: awake ? 20 : null,
    deletesAt: null, deletedAt: phase === "deleted" ? "2027-01-31T00:00:00.000Z" : null,
    deletedFor: phase === "deleted" ? "lapsed" : null, unreachable: null,
    bot: { name: id === "b1" ? "Designer" : "New bot", line: id === "b1" ? (s.botLine ?? null) : null },
    url: awake ? `ws://127.0.0.1:${PORTS[id]}` : null, token: TOKENS[id],
  };
}

/// Settings → Cloud's Bots section for Plorigo: the scenario's rows, or Designer awake and Docs paused.
function orgBots(s) {
  const bots = s.orgBots ?? [
    { id: "b1", name: "Designer", avatar: { shape: "round", hue: 80 }, size: "4cpu-8gb", phase: "awake", pausedFor: null,
      line: null, seconds: 111600, cents: 310, mine: true },
    { id: "b9", name: "Docs", avatar: { shape: "boxy", hue: 340 }, size: "2cpu-4gb", phase: "paused", pausedFor: "idle",
      line: null, seconds: 43200, cents: 60, mine: false },
  ];
  return { defaultSize: botSize, manage: true, since: s.since ?? "2026-12-01T00:00:00.000Z", bots };
}

function machine(s, id) {
  const org = { id: ID.o1, name: "Plorigo" };
  const phase = (s.phases ?? {})[id] ?? "awake";
  const m = {
    c1: { repo: "plorigo/wain", size: "8cpu-16gb", seconds: 7800, cents: 43, perHourCents: 20 },
    c2: { repo: "plorigo/wain", size: "4cpu-8gb", seconds: 3600, cents: 20, perHourCents: 20 },
    c3: { repo: "plorigo/wain", size: "4cpu-8gb", seconds: 9, cents: 0, perHourCents: 20 },
  }[id];
  const awake = phase === "awake";
  return {
    id, ...m, org, phase, state: awake ? "running" : "stopped", pausedFor: phase === "paused" ? "idle" : null,
    perHourCents: awake ? m.perHourCents : null,
    deletesAt: phase === "saved" ? "2027-01-31T12:00:00.000Z" : null,
    deletedAt: phase === "deleted" ? "2027-01-31T12:00:00.000Z" : null,
    deletedFor: phase === "deleted" ? "lapsed" : null,
    url: awake ? `ws://127.0.0.1:${PORTS[id]}` : null,
    token: awake ? TOKENS[id] : null,
  };
}

let placed = false;

// Your accounts (#257): held here per run, reset whenever the scenario names `accounts`
// ({anthropic: {last4, way}}). Keys are made-up `sk-ant-proof…` strings, never real ones.
const PROVIDERS = [
  { provider: "anthropic", name: "Anthropic", agent: "claude_code", agentName: "Claude", env: "ANTHROPIC_API_KEY", fits: /^sk-ant-[A-Za-z0-9_-]{20,}$/ },
  { provider: "openai", name: "OpenAI", agent: "codex", agentName: "Codex", env: "OPENAI_API_KEY", fits: /^sk-(?!ant-)[A-Za-z0-9_-]{20,}$/ },
];
let keys = {};
let keysFrom = null;
function accountKeys(s) {
  const seed = JSON.stringify(s.accounts ?? null);
  if (s.accounts && seed !== keysFrom) {
    keys = Object.fromEntries(Object.entries(s.accounts).map(([p, k]) => [p, { last4: k.last4, way: k.way ?? "key", key: "sk-ant-proof-" + "0".repeat(20) + k.last4 }]));
    keysFrom = seed;
  }
  return keys;
}
const account = (p, k) => ({ provider: p.provider, name: p.name, agent: p.agent, agentName: p.agentName,
  key: k ? { last4: k.last4, addedAt: "2026-12-01T10:00:00.000Z" } : null, way: k?.way === "key" ? "key" : "machine" });

// The reader's own Boat (#260), by the scenario's `boat`: absent is not connected, else
// `connected`, `key_refused`, `sign_in_ended` or `unreachable`. `boatTasks` lists tasks with
// machines there, `boatOff` turns Boat off on the site, `termsUnaccepted` leaves the terms open.
const BROKEN = {
  key_refused: { reason: "key_refused", message: "Boat refused the key. It may have been revoked." },
  sign_in_ended: { reason: "sign_in_ended", message: "Your Boat sign-in ended." },
};
function boat(s) {
  const kind = s.boat;
  const account = kind && {
    way: kind === "sign_in_ended" ? "sign_in" : "key", account: { id: "usr_1", name: "plorigo-boat" },
    broken: BROKEN[kind] ?? null, unreachable: kind === "unreachable",
    checkedAt: "2026-12-05T09:00:00.000Z", connectedAt: "2026-12-01T09:00:00.000Z",
    sizes: kind === "unreachable" ? null : ["2cpu-4gb", "4cpu-8gb"], tasks: s.boatTasks ?? [],
  };
  return { signIn: true, available: !s.boatOff, terms: { version: "2026-12-04", accepted: !s.termsUnaccepted }, boat: account ?? null };
}

// Cloud projects (#259), as apps/web/src/lib/cloud/projects.ts answers them. Kept in memory so a
// save, reveal or build lands; `projects` in the scenario picks the build states and who can edit.
const ENV = ["DATABASE_URL", "STRIPE_SECRET_KEY", "NEXT_PUBLIC_SITE_URL"];
const VALUES = { DATABASE_URL: "postgres://127.0.0.1/proof", STRIPE_SECRET_KEY: "proof-only-not-a-key", NEXT_PUBLIC_SITE_URL: "http://127.0.0.1:3000" };
const step = (kind, name, app, state, ms, log = []) => ({ kind, name, app, state, ms, log });
const builtAt = "2026-12-03T12:00:00.000Z";
function setup(repo, apps) {
  return {
    branch: "main", env: ENV.map((name) => ({ name })),
    runtime: [{ tool: "node", version: "22" }, { tool: "pnpm", version: "10" }, { tool: "rust", version: "stable" }],
    install: "pnpm install --frozen-lockfile\ncargo fetch", apps, detected: ["runtime", "install", "apps"],
    setupAt: "2026-12-02T09:00:00.000Z", activity: [], repo,
  };
}
const PROJECTS = {
  p_wain: { id: "p_wain", org: "o1", ...setup("plorigo/wain", [
    { name: "desktop", path: "apps/desktop", build: "pnpm --filter desktop build", test: "pnpm --filter desktop test", enabled: true },
    { name: "web", path: "apps/web", build: "pnpm --filter web build", test: "pnpm --filter web test -- --run", enabled: true },
    { name: "docs", path: "apps/docs", build: "pnpm --filter docs build", test: "", enabled: false },
  ]), state: "ready" },
  p_site: { id: "p_site", org: "o1", ...setup("plorigo/wainhq-site", [
    { name: "web", path: ".", build: "pnpm build", test: "pnpm test -- --run", enabled: true },
  ]), state: "building" },
  p_chat: { id: "p_chat", org: "o2", ...setup("chatale-ai/chatale-app", [
    { name: "api", path: "apps/api", build: "pnpm --filter api build", test: "pnpm --filter api test", enabled: true },
  ]), state: "failed" },
};
// `noBase` in the scenario takes plorigo/wain's base away, for New task's notice.
const stateOf = (p, s) => (s.noBase && p.id === "p_wain" ? "not_built" : p.state);
function build(p) {
  const started = new Date(Date.now() - 190_000).toISOString();
  if (p.state === "building") return { id: "b_site", status: "building", saving: false, at: 2, reason: null, commit: null, startedBy: null,
    startedAt: started, endedAt: null, seconds: null, steps: [
      step("start", "Start the machine", null, "done", 12_000), step("install", "Install", null, "done", 100_000),
      step("build", "Build web", "web", "running", null, ["> wainhq-site@0.1.0 build", "> next build", "Creating an optimized production build …",
        "✓ Compiled successfully in 21.4s", "Collecting page data …", "Generating static pages (12/31)"]),
      step("test", "Test web", "web", "waiting", null), step("save", "Save the base", null, "waiting", null)] };
  if (p.state === "failed") return { id: "b_chat", status: "failed", saving: false, at: 3, reason: null, commit: "abc1234", startedBy: null,
    startedAt: "2026-12-03T10:00:00.000Z", endedAt: "2026-12-03T10:04:00.000Z", seconds: 240, steps: [
      step("start", "Start the machine", null, "done", 11_000), step("install", "Install", null, "done", 112_000),
      step("build", "Build api", "api", "done", 80_000),
      step("test", "Test api", "api", "failed", 37_000, ["> chatale-api@1.4.0 test", "> vitest run", "✓ src/billing.test.ts (12 tests)",
        "× src/paywall.test.ts (6 tests | 1 failed)", "× paywall › unlocks after purchase", "AssertionError: expected 'locked' to be 'unlocked'",
        "Test Files 1 failed | 8 passed (9)"]),
      step("save", "Save the base", null, "waiting", null)] };
  return null;
}
function view(p, s) {
  const state = stateOf(p, s);
  const b = build({ ...p, state });
  const based = state === "ready" || state === "out_of_date";
  return { id: p.id, organizationId: ID[p.org], repo: p.repo, branch: p.branch, env: p.env, runtime: p.runtime, install: p.install,
    apps: p.apps, detected: p.detected, canEdit: !(s.readOnly ?? false), setupAt: p.setupAt, state,
    base: based ? { buildId: "b0", builtAt, commit: "abc1234", seconds: 372 } : null, build: b, activity: p.activity };
}
function row(p) {
  const b = build(p);
  const at = b?.at ?? null;
  return { id: p.id, repo: p.repo, state: p.state, builtAt: p.state === "ready" ? builtAt : null, seconds: p.state === "ready" ? 372 : null,
    step: at === null ? null : { at, of: b.steps.length, name: b.steps[at].name } };
}
function projectRoute(req, s, org, rest, body) {
  const mine = Object.values(PROJECTS).filter((p) => ID[p.org] === org);
  if (rest === "" && req.method === "GET") return [200, { projects: mine.map((p) => row({ ...p, state: stateOf(p, s) })) }];
  if (rest === "" && req.method === "POST") {
    const repo = JSON.parse(body || "{}").repo;
    const id = "p_" + repo.split("/")[1].replace(/\W/g, "");
    PROJECTS[id] ??= { id, org: SHORT[org], ...setup(repo, [{ name: "web", path: ".", build: "pnpm build", test: "pnpm test", enabled: true }]), state: "not_built" };
    return [200, { project: view(PROJECTS[id], s) }];
  }
  const m = rest.match(/^\/(\w+)(\/\w+)?$/);
  const p = m && PROJECTS[m[1]];
  if (!p || ID[p.org] !== org) return [404, { error: "not_found" }];
  const tail = m[2] ?? "";
  const edit = !(s.readOnly ?? false);
  if (tail === "" && req.method === "GET") return [200, { project: view(p, s) }];
  if (!edit) return [403, { error: "Only someone who can push to the repo can change its setup." }];
  if (tail === "" && req.method === "PATCH") {
    const changes = JSON.parse(body || "{}");
    if (changes.env) { p.env = changes.env.map(({ name }) => ({ name })); for (const e of changes.env) if (e.value !== undefined) VALUES[e.name] = e.value; }
    for (const part of ["runtime", "install", "apps"]) if (changes[part] !== undefined) p[part] = changes[part];
    p.detected = p.detected.filter((d) => changes[d] === undefined);
    if (p.state === "ready") p.state = "out_of_date";
    if (changes.env) p.activity.unshift({ who: { id: "u1", name: "Ismat Babirli" }, action: "set", names: changes.env.filter((e) => e.value !== undefined).map((e) => e.name), at: new Date().toISOString() });
    return [200, { project: view(p, s) }];
  }
  if (tail === "" && req.method === "DELETE") { delete PROJECTS[p.id]; return [200, {}]; }
  if (tail === "/reveal") {
    const name = JSON.parse(body || "{}").name;
    p.activity.unshift({ who: { id: "u1", name: "Ismat Babirli" }, action: "reveal", names: [name], at: new Date().toISOString() });
    return [200, { name, value: VALUES[name] ?? "" }];
  }
  if (tail === "/detect") {
    const apply = JSON.parse(body || "{}").apply;
    const change = { part: "runtime", from: p.runtime, to: p.runtime.map((r) => (r.tool === "node" ? { ...r, version: "24" } : r)) };
    const changes = p.detected.includes("runtime") ? [change] : [];
    if (apply) { if (changes.length) p.runtime = change.to; return [200, { changes: [], kept: [], branch: p.branch, project: view(p, s) }]; }
    return [200, { changes, kept: ["env"], branch: p.branch, project: view(p, s) }];
  }
  if (tail === "/build" && req.method === "POST") { p.state = "building"; return [200, { project: view(p, s) }]; }
  if (tail === "/build" && req.method === "DELETE") { p.state = "stopped"; return [200, { project: view(p, s) }]; }
  return [404, {}];
}

function answer(req, body) {
  const s = scenario();
  const url = new URL(req.url, "http://x");
  const path = url.pathname;
  const auth = req.headers.authorization;
  if (path.startsWith("/api/app/") && auth !== "Bearer proof-app-session") return [401, { error: "invalid_token" }];
  if (path === "/api/app/me") return [200, { id: "u1", name: "Ismat", username: "ismat", githubLogin: "ismat", image: null, providers: ["github"] }];
  if (s.closed && path.startsWith("/api/app/cloud")) return [404, {}];
  // The spare machine's own calls, on its cloud.json secret: the keys it is handed, and a sign-in's count.
  if (path.startsWith("/api/cloud/")) {
    if (auth !== "Bearer proof-machine-secret") return [401, {}];
    if (path === "/api/cloud/agent-keys") {
      const env = {};
      for (const p of PROVIDERS) { const k = accountKeys(s)[p.provider]; if (k?.way === "key") env[p.env] = k.key; }
      return [200, { env, project: {} }];
    }
    if (path === "/api/cloud/sign-in") return [200, {}];
    return [200, {}];
  }
  if (path === "/api/app/cloud/accounts") return [200, { accounts: PROVIDERS.map((p) => account(p, accountKeys(s)[p.provider])) }];
  if (path === "/api/app/cloud/state") {
    return [200, { sizes: SIZES, defaultSize: "4cpu-8gb", orgs: orgs(s), repo: repoState(s, url.searchParams.get("repo")), site: "http://127.0.0.1:47310" }];
  }
  if (path === "/api/app/cloud/orgs") return [200, { orgs: orgs(s).map(({ id, name, slug, manage }) => ({ id, name, slug, manage })) }];
  let m = path.match(/^\/api\/app\/cloud\/accounts\/(\w+)$/);
  if (m) {
    const p = PROVIDERS.find((p) => p.provider === m[1]);
    if (!p) return [404, { error: "unknown_provider", message: "Wain Cloud takes no API key for that." }];
    const held = accountKeys(s);
    const sent = (() => { try { return JSON.parse(body || "{}"); } catch { return {}; } })();
    if (req.method === "PUT") {
      const key = typeof sent.key === "string" ? sent.key.trim() : "";
      if (!p.fits.test(key)) return [400, { error: "invalid_key", message: `That isn't an ${p.name} API key.` }];
      held[p.provider] = { last4: key.slice(-4), way: "key", key };
    } else if (req.method === "PATCH") {
      if (!held[p.provider] && sent.way === "key") return [409, { error: "no_key", message: `Add an ${p.name} API key first.` }];
      if (held[p.provider]) held[p.provider].way = sent.way;
    } else if (req.method === "DELETE") {
      delete held[p.provider];
    }
    return [200, { account: account(p, held[p.provider]) }];
  }
  m = path.match(/^\/api\/app\/cloud\/orgs\/(\w+)\/github$/);
  if (m) {
    return [200, { account: { login: "ismatBabirli" }, canManage: true,
      owners: (OWNERS[SHORT[m[1]]] ?? []).map((o) => ({ ...o, type: "Organization", avatar: "", state: "connected", repos: "all", manageUrl: null })) }];
  }
  m = path.match(/^\/api\/app\/cloud\/orgs\/(\w+)\/github\/(\d+)\/repos$/);
  if (m) return [200, { selection: "all", repos: (REPOS[m[2]] ?? []).map((fullName, i) => ({ id: i + 1, fullName, private: true })) }];
  m = path.match(/^\/api\/app\/cloud\/orgs\/(\w+)\/projects(.*)$/);
  if (m) return projectRoute(req, s, m[1], m[2], body);
  if (path === "/api/app/cloud/projects") {
    const repo = (url.searchParams.get("repo") ?? "").toLowerCase();
    const held = repoState(s, repo)?.orgIds ?? [];
    return [200, { repo, orgs: held.map((id) => {
      const p = Object.values(PROJECTS).find((x) => ID[x.org] === id && x.repo === repo);
      const state = p && stateOf(p, s);
      return { id, name: { [ID.o1]: "Plorigo", [ID.o2]: "Chatale AI", [ID.o3]: "Side Projects" }[id],
        project: p ? { id: p.id, state, hasBase: state === "ready" || state === "out_of_date" } : null };
    }) }];
  }
  if (path.match(/^\/api\/app\/cloud\/orgs\/\w+\/github\/connect$/)) return [200, { url: "https://github.com/apps/wain-cloud/installations/new?state=proof" }];
  if (path === "/api/app/cloud/boat" && req.method === "GET") return [200, boat(s)];
  if (path === "/api/app/cloud/boat" && req.method === "PUT") return [200, boat({ ...s, boat: "connected" })];
  if (path === "/api/app/cloud/boat/test") return [200, boat(s)];
  if (path === "/api/app/cloud/boat/connect") return [200, { url: "http://127.0.0.1:47310/boat/authorize?state=proof" }];
  if (path === "/api/app/cloud/boat" && req.method === "DELETE") {
    if ((s.boatTasks ?? []).length && !url.searchParams.get("machines")) {
      return [409, { error: "has_tasks", message: "Tasks still have machines on your Boat." }];
    }
    return [200, {}];
  }
  if (path === "/api/app/cloud/machines" && req.method === "GET") {
    const ids = ["c1", "c2", ...(placed ? ["c3"] : [])];
    const bots = ["b1", ...(botPlaced ? ["b3"] : [])];
    return [200, { machines: [...ids.map((id) => machine(s, id)), ...bots.map((id) => botMachine(s, id))] }];
  }
  if (path === "/api/app/cloud/machines" && req.method === "POST" && JSON.parse(body || "{}").kind === "bot") {
    if (s.botStart === "busy") return [503, {}];
    botPlaced = true;
    return [200, { machine: { id: "b3", state: "running", url: `ws://127.0.0.1:${PORTS.b3}`, token: TOKENS.b3 } }];
  }
  m = path.match(/^\/api\/app\/cloud\/orgs\/(\w+)\/bots$/);
  if (m && req.method === "GET") return SHORT[m[1]] === "o1" ? [200, orgBots(s)] : [200, { defaultSize: "4cpu-8gb", manage: true, bots: [] }];
  if (m && req.method === "PUT") { botSize = JSON.parse(body || "{}").defaultSize ?? botSize; return [200, {}]; }
  if (path === "/api/app/cloud/machines" && req.method === "POST") {
    if (s.place === "busy") return [503, {}];
    placed = true;
    return [200, { machine: { id: "c3", state: "starting", url: null } }];
  }
  m = path.match(/^\/api\/app\/cloud\/machines\/(\w+)\/resume$/);
  if (m) return [200, { machine: { id: m[1], state: "running", url: `ws://127.0.0.1:${PORTS[m[1]]}` } }];
  m = path.match(/^\/api\/app\/cloud\/machines\/(\w+)$/);
  if (m && req.method === "DELETE") { if (m[1] === "c3") placed = false; if (m[1] === "b3") botPlaced = false; return [200, {}]; }
  return [404, {}];
}

http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const [status, body] = answer(req, raw);
    console.log(new Date().toISOString(), req.method, req.url, status);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
}).listen(PORT, "127.0.0.1", () => console.log(`stand-in site on ${PORT}`));
