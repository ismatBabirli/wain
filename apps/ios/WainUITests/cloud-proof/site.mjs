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
const TOKENS = { c1: "1256".repeat(16), c2: "2256".repeat(16), c3: "3256".repeat(16) };
const PORTS = { c1: 47303, c2: 47304, c3: 47305 };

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
  if (path.match(/^\/api\/app\/cloud\/orgs\/\w+\/github\/connect$/)) return [200, { url: "https://github.com/apps/wain-cloud/installations/new?state=proof" }];
  if (path === "/api/app/cloud/machines" && req.method === "GET") {
    const ids = ["c1", "c2", ...(placed ? ["c3"] : [])];
    return [200, { machines: ids.map((id) => machine(s, id)) }];
  }
  if (path === "/api/app/cloud/machines" && req.method === "POST") {
    if (s.place === "busy") return [503, {}];
    placed = true;
    return [200, { machine: { id: "c3", state: "starting", url: null } }];
  }
  m = path.match(/^\/api\/app\/cloud\/machines\/(\w+)\/resume$/);
  if (m) return [200, { machine: { id: m[1], state: "running", url: `ws://127.0.0.1:${PORTS[m[1]]}` } }];
  m = path.match(/^\/api\/app\/cloud\/machines\/(\w+)$/);
  if (m && req.method === "DELETE") { if (m[1] === "c3") placed = false; return [200, {}]; }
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
