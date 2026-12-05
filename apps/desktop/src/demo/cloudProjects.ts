import { requestCloudProject, type BuildStep, type CloudProject, type ProjectRow, type ProjectState } from "@/lib/cloudProjects";

/// Settings → Cloud → Projects (#259) answered in the page, seeded to the
/// "Cloud 6 · Project bases" boards. `?project=` opens a project's page:
/// `setup` (the H1 board), `ready`, `building`, `failed`, `out_of_date`,
/// `stopped` or `not_built`; `&readonly=1` is a member who can't push, and
/// `&activity=1` adds the Activity list. Edits, reveals, builds and Detect
/// again all answer as the site would, kept in memory until a reload.

const params = new URLSearchParams(location.search);
const opened = params.get("project");
const readonly = params.get("readonly") === "1";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const step = (name: string, state: BuildStep["state"], s: number | null = null, log: string[] = []): BuildStep => ({
  kind: "build",
  name,
  app: null,
  state,
  ms: s === null ? null : s * 1000,
  log,
});

const WAIN_ENV = ["DATABASE_URL", "STRIPE_SECRET_KEY", "NEXT_PUBLIC_SITE_URL"].map((name) => ({ name }));
const BUILT = { buildId: "b-wain", builtAt: "2026-12-03T10:20:00Z", commit: "4f2a9c1", seconds: 372 };

function wain(over: Partial<CloudProject> = {}): CloudProject {
  return {
    id: "p-wain",
    repo: "plorigo/wain",
    branch: "main",
    env: WAIN_ENV,
    runtime: [
      { tool: "node", version: "22" },
      { tool: "pnpm", version: "10" },
      { tool: "rust", version: "stable" },
    ],
    install: "pnpm install --frozen-lockfile\ncargo fetch",
    apps: [
      { name: "desktop", path: "apps/desktop", build: "pnpm --filter desktop build", test: "pnpm --filter desktop test", enabled: true },
      { name: "web", path: "apps/web", build: "pnpm --filter web build", test: "pnpm --filter web test -- --run", enabled: true },
      { name: "docs", path: "apps/docs", build: "pnpm --filter docs build", test: "", enabled: false },
    ],
    detected: ["runtime", "install", "apps"],
    state: "ready",
    base: BUILT,
    build: null,
    activity: [],
    canEdit: !readonly,
    ...over,
  };
}

const SITE_STEPS = (third: BuildStep): BuildStep[] => [
  step("Start the machine", "done", 12),
  step("Install", "done", 100),
  third,
  step("Test web", "waiting"),
  step("Save the base", "waiting"),
];

function site(over: Partial<CloudProject> = {}): CloudProject {
  return {
    id: "p-site",
    repo: "plorigo/wainhq-site",
    branch: "main",
    env: WAIN_ENV,
    runtime: [
      { tool: "node", version: "22" },
      { tool: "pnpm", version: "10" },
    ],
    install: "pnpm install --frozen-lockfile",
    apps: [{ name: "web", path: ".", build: "pnpm build", test: "pnpm test", enabled: true }],
    detected: ["env", "runtime", "install", "apps"],
    state: "building",
    base: null,
    build: {
      id: "b-site",
      status: "building",
      saving: false,
      steps: SITE_STEPS(
        step("Build web", "running", null, [
          "> wainhq-site@0.1.0 build",
          "> next build",
          "Creating an optimized production build …",
          "✓ Compiled successfully in 21.4s",
          "Collecting page data …",
          "Generating static pages (12/31)",
        ]),
      ),
      at: 2,
      reason: null,
      commit: "9b81e07",
      startedAt: ago(2.5),
      endedAt: null,
      seconds: 150,
    },
    activity: [],
    canEdit: !readonly,
    ...over,
  };
}

function chatale(over: Partial<CloudProject> = {}): CloudProject {
  return {
    id: "p-chatale",
    repo: "chatale-ai/chatale-app",
    branch: "main",
    env: [{ name: "DATABASE_URL" }, { name: "REVENUECAT_API_KEY" }],
    runtime: [
      { tool: "node", version: "22" },
      { tool: "pnpm", version: "9" },
    ],
    install: "pnpm install --frozen-lockfile",
    apps: [
      { name: "api", path: "apps/api", build: "pnpm --filter api build", test: "pnpm --filter api test", enabled: true },
      { name: "web", path: "apps/web", build: "pnpm --filter web build", test: "", enabled: false },
    ],
    detected: ["runtime", "install", "apps"],
    state: "failed",
    base: null,
    build: {
      id: "b-chatale",
      status: "failed",
      saving: false,
      steps: [
        step("Start the machine", "done", 11),
        step("Install", "done", 112),
        step("Build api", "done", 80),
        step("Test api", "failed", 37, [
          "> chatale-api@1.4.0 test",
          "> vitest run",
          "✓ src/billing.test.ts (12 tests)",
          "✗ src/paywall.test.ts (6 tests | 1 failed)",
          "✗ paywall › unlocks after purchase",
          "AssertionError: expected 'locked' to be 'unlocked'",
          "Test Files 1 failed | 8 passed (9)",
        ]),
        step("Save the base", "waiting"),
      ],
      at: 3,
      reason: null,
      commit: "c03d55e",
      startedAt: "2026-12-03T09:10:00Z",
      endedAt: "2026-12-03T09:14:00Z",
      seconds: 240,
    },
    activity: [],
    canEdit: !readonly,
    ...over,
  };
}

const READY_STEPS = [
  step("Start the machine", "done", 14),
  step("Install", "done", 130),
  step("Build desktop", "done", 110),
  step("Test desktop", "done", 40),
  step("Build web", "done", 48),
  step("Test web", "done", 14),
  step("Save the base", "done", 24),
];

const SEEDS: Record<string, () => CloudProject> = {
  setup: () => wain(),
  ready: () =>
    wain({
      build: { id: "b-wain", status: "ready", saving: false, steps: READY_STEPS, at: null, reason: null, commit: "4f2a9c1", startedAt: "2026-12-03T10:14:00Z", endedAt: "2026-12-03T10:20:00Z", seconds: 372 },
    }),
  out_of_date: () =>
    wain({
      state: "out_of_date",
      runtime: [
        { tool: "node", version: "24" },
        { tool: "pnpm", version: "10" },
        { tool: "rust", version: "stable" },
      ],
      detected: ["install", "apps"],
    }),
  building: () => site(),
  stopped: () =>
    site({
      state: "stopped",
      build: {
        ...site().build!,
        status: "stopped",
        steps: SITE_STEPS(step("Build web", "stopped", 51)),
        reason: "Stopped: Plorigo is out of Cloud time.",
        endedAt: ago(1),
      },
    }),
  failed: () => chatale(),
  not_built: () => wain({ state: "not_built", base: null, build: null }),
};

const ORG_OF_PROJECT: Record<string, string> = { "p-wain": "plorigo", "p-site": "plorigo", "p-chatale": "chatale" };

/// The page's projects by id: one seeded as `?project=` asks, the rest in
/// their boards' states.
const projects: Record<string, CloudProject> = {
  "p-wain": (opened === "setup" || opened === "ready" || opened === "out_of_date" || opened === "not_built" ? SEEDS[opened] : SEEDS.ready)(),
  "p-site": (opened === "stopped" ? SEEDS.stopped : SEEDS.building)(),
  "p-chatale": SEEDS.failed(),
};
if (params.get("activity") === "1") {
  projects["p-wain"].activity = [{ who: { id: "u1", name: "Ismat Babirli" }, action: "set", names: ["DATABASE_URL"], at: ago(60 * 26) }];
}
const opens: Record<string, string> = {
  setup: "p-wain",
  ready: "p-wain",
  out_of_date: "p-wain",
  not_built: "p-wain",
  building: "p-site",
  stopped: "p-site",
  failed: "p-chatale",
};
if (opened && opens[opened]) requestCloudProject(ORG_OF_PROJECT[opens[opened]], opens[opened]);

/// Made-up values, never a real key: what the eye shows.
const VALUES: Record<string, string> = {
  DATABASE_URL: "postgres://wain:demo@db.internal:5432/wain",
  STRIPE_SECRET_KEY: "sk_test_wain_demo_0000000000",
  NEXT_PUBLIC_SITE_URL: "https://wainhq.com",
};

function row(p: CloudProject): ProjectRow {
  const at = p.build?.at ?? null;
  return {
    id: p.id,
    repo: p.repo,
    state: p.state as ProjectState,
    builtAt: p.base?.builtAt ?? null,
    seconds: p.base?.seconds ?? null,
    step: p.state === "building" && p.build && at !== null ? { at, of: p.build.steps.length, name: p.build.steps[at].name } : null,
  };
}

const copy = (p: CloudProject) => ({ project: structuredClone(p) });
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/// Answers a `cloud_project*` or `cloud_repo_projects` call, or `undefined`
/// for any other command.
export async function projectsMock(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  const p = projects[String(args.id)];
  switch (cmd) {
    case "cloud_projects":
      return { projects: Object.values(projects).filter((q) => ORG_OF_PROJECT[q.id] === args.org).map(row) };
    case "cloud_project":
      return copy(p);
    case "cloud_project_add": {
      const id = `p-${String(args.repo).split("/")[1]}`;
      projects[id] = wain({ id, repo: String(args.repo), state: "not_built", base: null, env: [], detected: ["env", "runtime", "install", "apps"] });
      ORG_OF_PROJECT[id] = String(args.org);
      await sleep(600);
      return copy(projects[id]);
    }
    case "cloud_project_save": {
      // A network's delay, so a second edit can go out before the first answers.
      await sleep(300);
      const changes = args.changes as Partial<CloudProject>;
      if (changes.env) changes.env = changes.env.map(({ name }) => ({ name }));
      Object.assign(p, changes);
      p.detected = p.detected.filter((part) => !(part in changes));
      if (p.state === "ready") p.state = "out_of_date";
      return copy(p);
    }
    case "cloud_project_reveal":
      p.activity = [{ who: { id: "u1", name: "Ismat Babirli" }, action: "reveal", names: [String(args.name)], at: new Date().toISOString() }, ...p.activity];
      return { name: args.name, value: VALUES[String(args.name)] ?? "demo-value" };
    case "cloud_project_remove":
      delete projects[p.id];
      return { removed: true };
    case "cloud_project_build":
      Object.assign(p, site({ id: p.id, repo: p.repo, env: p.env, runtime: p.runtime, install: p.install, apps: p.apps, detected: p.detected, base: p.base }));
      return copy(p);
    case "cloud_project_cancel":
      p.state = p.base ? "ready" : "not_built";
      p.build = null;
      return copy(p);
    case "cloud_project_detect": {
      await sleep(500);
      const changes = [
        { part: "runtime", from: p.runtime, to: p.runtime.map((r) => (r.tool === "node" ? { ...r, version: "24" } : r)) },
        { part: "apps", from: p.apps, to: [...p.apps, { name: "cli", path: "apps/cli", build: "cargo build -p wain", test: "cargo test -p wain", enabled: true }] },
      ].filter((c) => p.detected.includes(c.part as never));
      const apply = Array.isArray(args.apply) ? (args.apply as string[]) : [];
      for (const c of changes) if (apply.includes(c.part)) Object.assign(p, { [c.part]: c.to });
      return { changes: apply.length ? [] : changes, kept: p.detected.includes("env") ? [] : ["env"], branch: "main", ...copy(p) };
    }
    case "cloud_repo_projects":
      return { repo: args.repo, orgs: [{ id: "plorigo", name: "Plorigo", project: null }] };
  }
  return undefined;
}
