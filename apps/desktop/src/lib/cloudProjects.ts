/// Settings → Cloud → Projects (#259), as the site answers it through This
/// Mac's server (`cloud_projects`, `cloud_project`…): an org's Cloud projects,
/// each a repo with its setup and its base. The site's JSON passes through
/// whole; what the page says about it is worked out here, so it can be tested.

export type ProjectState = "not_built" | "building" | "ready" | "failed" | "out_of_date" | "stopped";
export type Part = "env" | "runtime" | "install" | "apps";
export type Tool = "node" | "pnpm" | "yarn" | "bun" | "python" | "uv" | "poetry" | "rust" | "go";
export type RuntimeEntry = { tool: Tool; version: string };
export type ProjectApp = { name: string; path: string; build: string; test: string; enabled: boolean };
export type StepState = "waiting" | "running" | "done" | "failed" | "stopped";
export type BuildStep = { kind: string; name: string; app: string | null; state: StepState; ms: number | null; log: string[] };

export type Build = {
  id: string;
  status: "building" | "ready" | "failed" | "cancelled" | "stopped";
  saving: boolean;
  steps: BuildStep[];
  /// The step it is on, failed at or stopped at, from 0.
  at: number | null;
  /// Why it ended where no step says so, in the site's own words.
  reason: string | null;
  commit: string | null;
  startedAt: string;
  endedAt: string | null;
  seconds: number;
};

export type ProjectBase = { buildId: string; builtAt: string | null; commit: string | null; seconds: number };
export type Activity = { who: { id: string; name: string } | null; action: "reveal" | "set" | "remove"; names: string[]; at: string };

export type CloudProject = {
  id: string;
  repo: string;
  branch: string;
  /// Names alone: a value is read by revealing it, which the site logs.
  env: { name: string }[];
  runtime: RuntimeEntry[];
  install: string;
  apps: ProjectApp[];
  /// The parts still as Wain read them from the repo.
  detected: Part[];
  /// Whether the reader can push to the repo, which changing the setup and
  /// building take. Absent from a site from before it was sent.
  canEdit?: boolean;
  state: ProjectState;
  base: ProjectBase | null;
  build: Build | null;
  activity: Activity[];
};

export type ProjectRow = {
  id: string;
  repo: string;
  state: ProjectState;
  builtAt: string | null;
  seconds?: number | null;
  step: { at: number; of: number; name: string } | null;
};

export type DetectChange = { part: Part; from: unknown; to: unknown };
export type Detected = { changes: DetectChange[]; kept?: Part[]; branch: string; project: CloudProject };

/// `cloud_repo_projects`: each of the reader's orgs holding the repo's owner.
export type RepoProjects = {
  repo: string;
  canPush?: boolean;
  orgs: { id: string; name: string; project: { id: string; state: ProjectState; hasBase: boolean } | null }[];
};

export const TOOL_LABELS: Record<Tool, string> = {
  node: "Node.js",
  pnpm: "pnpm",
  yarn: "Yarn",
  bun: "Bun",
  python: "Python",
  uv: "uv",
  poetry: "Poetry",
  rust: "Rust",
  go: "Go",
};

/// What the version menu offers for each tool, newest first.
const VERSIONS: Record<Tool, string[]> = {
  node: ["24", "22", "20", "18"],
  pnpm: ["10", "9", "8"],
  yarn: ["4", "3", "1"],
  bun: ["1"],
  python: ["3.13", "3.12", "3.11", "3.10"],
  uv: [],
  poetry: ["2", "1.8"],
  rust: ["stable", "beta", "nightly"],
  go: ["1.25", "1.24", "1.23"],
};

/// The versions the menu offers for `tool`, the current one among them, and
/// "" last: whatever the machine's image has.
export function versionChoices(tool: Tool, current: string): string[] {
  const list = VERSIONS[tool].includes(current) || !current ? [...VERSIONS[tool]] : [current, ...VERSIONS[tool]];
  return [...list, ""];
}

/// "" names no version, so the image's own stands.
export const versionLabel = (version: string) => version || "Default";

/// A step's time: "12 s", "1 min 40 s", "2 min".
export function stepTime(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
}

/// A whole build's time, to the minute past one: "40 s", "6 min", "1 h 5 min".
export function buildTime(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))} s`;
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
}

/// "3 Dec": the boards' day, in the same words on every machine.
export const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/// "now", "5m", "2h", "1d": how long ago, as the Activity list says it.
export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/// "Step 3 of 5 · Build web", from the step a build is on.
const stepOf = (at: number, of: number, name: string) => `Step ${at + 1} of ${of} · ${name}`;

/// The base card's first line: the state, or the step a build failed at.
export function stateTitle(p: Pick<CloudProject, "state" | "build">): string {
  const b = p.build;
  switch (p.state) {
    case "ready":
      return "Ready";
    case "out_of_date":
      return "Out of date";
    case "building":
      return "Building";
    case "not_built":
      return "Not built";
    case "stopped":
      return b?.reason ?? "Stopped";
    case "failed":
      return b && b.at !== null && b.steps[b.at]?.state === "failed" ? `Failed at ${b.steps[b.at].name}` : "Failed";
  }
}

/// The base card's second line, under its state.
export function baseLine(p: Pick<CloudProject, "state" | "build" | "base" | "branch">): string {
  const b = p.build;
  const built = p.base?.builtAt ? `Built ${day(p.base.builtAt)} from ${p.branch} · ${buildTime(p.base.seconds)}` : "";
  switch (p.state) {
    case "ready":
      return built;
    case "out_of_date":
      return `The setup changed since the last build.${built ? ` ${built}` : ""}`;
    case "building":
      return b && b.at !== null ? stepOf(b.at, b.steps.length, b.steps[b.at].name) : b?.saving ? "Saving the base" : "Starting";
    case "stopped":
      return b && b.at !== null ? `At step ${b.at + 1} of ${b.steps.length} · ${b.steps[b.at].name}` : "";
    case "failed":
      if (b && (b.at === null || b.steps[b.at]?.state !== "failed") && b.reason) return b.reason;
      return b ? `${day(b.startedAt)} from ${p.branch} · after ${buildTime(b.seconds)}` : "";
    case "not_built":
      return "No base yet";
  }
}

/// A Projects row's line after its state word: "Built 3 Dec · 6 min".
export function rowLine(row: ProjectRow): string {
  switch (row.state) {
    case "ready":
      return [row.builtAt && `Built ${day(row.builtAt)}`, row.seconds != null && buildTime(row.seconds)].filter(Boolean).join(" · ");
    case "out_of_date":
      return row.builtAt ? `Built ${day(row.builtAt)}` : "";
    case "building":
      return row.step ? stepOf(row.step.at, row.step.of, row.step.name) : "";
    case "failed":
      return row.step ? `At ${row.step.name}` : "";
    case "stopped":
      return "Out of Cloud time";
    case "not_built":
      return "No base yet";
  }
}

/// A Projects row's state word, which `not_built` has none of.
export const STATE_WORDS: Record<ProjectState, string | null> = {
  ready: "Ready",
  out_of_date: "Out of date",
  building: "Building",
  failed: "Failed",
  stopped: "Stopped",
  not_built: null,
};

/// How a log line is drawn: a command echo steps back, a failure is red.
export function logTone(line: string): "echo" | "bad" | "plain" {
  if (/^\s*>/.test(line)) return "echo";
  if (/^\s*(✗|×|✕|✖|FAIL\b|ERR!|error\b|Error:)/.test(line)) return "bad";
  return "plain";
}

/// The heading a Detect again change sits under.
export const PART_LABELS: Record<Part, string> = { env: "Environment variables", runtime: "Runtime", install: "Install", apps: "Apps" };

/// The line for an edited part Detect again leaves as it is.
export const keptLine = (part: Part) =>
  part === "env" || part === "apps" ? `${PART_LABELS[part]} were edited, so they stay.` : `${PART_LABELS[part]} was edited, so it stays.`;

/// One thing a Detect again change does, as its dialog lists it.
export type ChangeItem =
  | { kind: "version"; tool: Tool; from: string; to: string }
  | { kind: "tool_added"; tool: Tool; to: string }
  | { kind: "tool_removed"; tool: Tool }
  | { kind: "app_added"; app: ProjectApp }
  | { kind: "app_removed"; name: string }
  | { kind: "command"; app: string; field: "build" | "test"; from: string; to: string }
  | { kind: "install"; from: string; to: string }
  | { kind: "env_added"; names: string[] }
  | { kind: "env_removed"; names: string[] };

/// A part's change cut into what moved inside it: one tool's version, a new
/// app, a command, the variables added.
export function changeItems(change: DetectChange): ChangeItem[] {
  switch (change.part) {
    case "runtime": {
      const from = (change.from ?? []) as RuntimeEntry[];
      const to = (change.to ?? []) as RuntimeEntry[];
      const out: ChangeItem[] = [];
      for (const t of to) {
        const was = from.find((f) => f.tool === t.tool);
        if (!was) out.push({ kind: "tool_added", tool: t.tool, to: t.version });
        else if (was.version !== t.version) out.push({ kind: "version", tool: t.tool, from: was.version, to: t.version });
      }
      for (const f of from) if (!to.some((t) => t.tool === f.tool)) out.push({ kind: "tool_removed", tool: f.tool });
      return out;
    }
    case "apps": {
      const from = (change.from ?? []) as ProjectApp[];
      const to = (change.to ?? []) as ProjectApp[];
      const out: ChangeItem[] = [];
      for (const a of to) {
        const was = from.find((f) => f.name === a.name);
        if (!was) {
          out.push({ kind: "app_added", app: a });
          continue;
        }
        for (const field of ["build", "test"] as const) {
          if (was[field] !== a[field]) out.push({ kind: "command", app: a.name, field, from: was[field], to: a[field] });
        }
      }
      for (const f of from) if (!to.some((a) => a.name === f.name)) out.push({ kind: "app_removed", name: f.name });
      return out;
    }
    case "install":
      return [{ kind: "install", from: String(change.from ?? ""), to: String(change.to ?? "") }];
    case "env": {
      const from = (change.from ?? []) as string[];
      const to = (change.to ?? []) as string[];
      const added = to.filter((n) => !from.includes(n));
      const removed = from.filter((n) => !to.includes(n));
      return [
        ...(added.length ? [{ kind: "env_added" as const, names: added }] : []),
        ...(removed.length ? [{ kind: "env_removed" as const, names: removed }] : []),
      ];
    }
  }
}

/// An Activity row's words: who did it, by first name, and what.
export function activityLine(a: Activity): { who: string; verb: string } {
  const who = a.who?.name.trim().split(/\s+/)[0] || "Someone";
  return { who, verb: a.action === "reveal" ? "revealed" : a.action === "set" ? "saved" : "removed" };
}

/// The site's own rule for a variable's name, so a bad one is said before a save.
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

// ── the composer's no-base notice ───────────────────────────────────────────

export const BASE_BENEFIT = "Set up once so future Cloud sessions start with dependencies installed.";

const SKIPPED = "wain.cloudBaseNoticeSkipped";

function skippedList(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(SKIPPED) ?? "[]");
    return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

/// Don't ask for this project: the notice stays away for `repo` on this Mac.
export function skipBaseNotice(repo: string) {
  const list = skippedList();
  if (!list.includes(repo.toLowerCase())) localStorage.setItem(SKIPPED, JSON.stringify([...list, repo.toLowerCase()]));
}

export const baseNoticeSkipped = (repo: string) => skippedList().includes(repo.toLowerCase());

/// Where the notice's Build base goes, or null where no notice is due: a Cloud
/// task of `answer.repo` would start bare in every org that could run it.
/// `org`, where the composer knows who pays, picks that org alone. No org
/// holding the repo's owner means Cloud can't run it at all, which isn't this
/// notice's to say.
export function baseNotice(answer: RepoProjects, org?: string | null): { org: string; project: string | null } | null {
  const orgs = org ? answer.orgs.filter((o) => o.id === org) : answer.orgs;
  if (!orgs.length || orgs.some((o) => o.project?.hasBase)) return null;
  const pick = orgs.find((o) => o.project) ?? orgs[0];
  return { org: pick.id, project: pick.project?.id ?? null };
}

// ── opening a project from elsewhere ────────────────────────────────────────

let pendingOpen: { org: string; project: string } | null = null;

/// Asks Settings → Cloud to open on this project the next time it mounts:
/// the notice's Build base, which opens Settings itself.
export function requestCloudProject(org: string, project: string) {
  pendingOpen = { org, project };
}

/// The project Settings → Cloud should open on, once.
export function takeCloudProject(): { org: string; project: string } | null {
  const open = pendingOpen;
  pendingOpen = null;
  return open;
}
