import { capture } from "../capture.ts";
import { pool } from "../db.ts";
import { DEFAULT_MACHINE } from "../plans.ts";
import {
  advanceBuild,
  BUILD,
  type BuildStatus,
  baseName,
  buildPlan,
  endBuild,
  envBound,
  givenEnv,
  openEnv,
  type Setup,
  type Step,
} from "./bases.ts";
import type { Cloud } from "./cloud.ts";
import { type App, type Detected, detectSetup, type RuntimeEntry, TOOLS, type Tool } from "./detect.ts";
import { GitHubError, installationFor, mintToken, repoBlob, repoInfo, repoTree, revoke } from "./github-app.ts";
import { isSlug, type RepoRef, RepoRefused, repoAccess } from "./github.ts";
import { admit, cancelRun, checkOffered } from "./meter.ts";
import { Refused } from "./refused.ts";
import type { Vault } from "./vault.ts";

/// Cloud projects (#259): a repo an org uses on Wain Cloud, its setup in four
/// parts — environment variables, runtime, install, apps — and its base. Each
/// part is filled from the repo and marked Detected until someone edits it;
/// Detect again reads the repo again and changes only the parts still marked.
/// Any member of the org sees the setup, env names alone; changing it,
/// building and revealing a value take push access to the repo, as a task
/// does. Env values are sealed in the Vault and revealed one at a time, each
/// reveal and each save written to the project's activity, names only. Plain
/// Node, so tests load it.

export const PARTS = ["env", "runtime", "install", "apps"] as const;
export type Part = (typeof PARTS)[number];

/// What a project shows: its newest build decides, then its base.
export type State = "not_built" | "building" | "ready" | "failed" | "out_of_date" | "stopped";

type ProjectRow = {
  id: string;
  organizationId: string;
  repoId: string;
  slug: string;
  branch: string;
  env: string | null;
  envNames: string[];
  runtime: RuntimeEntry[];
  install: string;
  apps: App[];
  detected: Part[];
  setupAt: Date;
  createdAt: Date;
};
const PROJECT = `p.id, p."organizationId", p."repoId", p.slug, p.branch, p.env, p."envNames", p.runtime, p.install, p.apps, p.detected, p."setupAt", p."createdAt"`;

type BuildRow = {
  id: string;
  projectId: string;
  status: BuildStatus;
  phase: string | null;
  steps: Step[];
  reason: string | null;
  commit: string | null;
  snapshot: string | null;
  startedBy: string | null;
  startedAt: Date;
  endedAt: Date | null;
};

const notFound = () => new Refused(404, "not_found", "No such project.");

const count = (event: string, properties: Record<string, string>, headers?: Headers) => void capture(event, properties, headers ?? new Headers());

/// The org's name, or a 404 for anyone not in it, so nobody learns it exists.
async function memberOf(userId: string, orgId: string): Promise<{ name: string }> {
  const { rows } = await pool.query<{ name: string }>(
    `select o.name from member m join organization o on o.id = m."organizationId" where m."userId" = $1 and m."organizationId" = $2`,
    [userId, orgId],
  );
  if (!rows[0]) throw new Refused(404, "not_found", "No such organization.");
  return rows[0];
}

/// A project of an org `userId` belongs to.
async function projectOf(userId: string, orgId: string, projectId: string): Promise<ProjectRow> {
  await memberOf(userId, orgId);
  const { rows } = await pool.query<ProjectRow>(`select ${PROJECT} from cloud_project p where p.id = $1 and p."organizationId" = $2`, [
    projectId,
    orgId,
  ]);
  if (!rows[0]) throw notFound();
  return rows[0];
}

/// Checks `userId` can push to the project's repo, the one it was added for.
/// Asked of whatever changes what a task of the repo runs: the env reaches
/// every member's task with no build, the rest through the next base. Someone
/// who can push already runs code in those tasks through the repo itself; no
/// list of names could stop anyone else (#259). Asked of a reveal too: a
/// value is what those tasks run with, so it goes to whoever can change it.
async function pushAccess(userId: string, p: ProjectRow) {
  const access = await repoAccess(userId, p.slug).catch((error) => {
    if (error instanceof RepoRefused) editable.delete(`${userId}:${p.id}`);
    throw error;
  });
  if (access.repo.id !== Number(p.repoId)) {
    throw new Refused(409, "repo_replaced", `${p.slug} on GitHub isn't the repo this project was added for. Remove the project and add it again.`);
  }
  return access;
}

/// Cache edit controls so empty progress reads and read-only views stay cheap.
/// Returning build output needs a fresh grant. GitHub out of reach reads as no.
const EDIT_TTL = 60_000;
const editable = new Map<string, { at: number; can: boolean }>();
async function canEdit(userId: string, p: ProjectRow, returningOutput: boolean): Promise<boolean> {
  const key = `${userId}:${p.id}`;
  const hit = editable.get(key);
  if (hit && Date.now() - hit.at < EDIT_TTL && (!returningOutput || !hit.can)) return hit.can;
  let can: boolean;
  try {
    await pushAccess(userId, p);
    can = true;
  } catch (e) {
    if (!(e instanceof RepoRefused || e instanceof Refused)) {
      console.error(`cloud project ${p.id}: push access not read:`, e);
      return false;
    }
    can = false;
  }
  if (editable.size > 10_000) editable.clear();
  editable.set(key, { at: Date.now(), can });
  return can;
}

// ── the setup's rules ────────────────────────────────────────────────────────

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/// Names Wain or the agents read for themselves on a Cloud machine. A project
/// setting one could break the machine's own setup, or point another member's
/// agent, and the key it signs in with, somewhere else.
const RESERVED = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "OLDPWD", "TERM", "IFS", "BROWSER", "IS_SANDBOX",
  "GH_TOKEN", "GH_HOST", "GH_ENTERPRISE_TOKEN", "GITHUB_TOKEN", "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
]);
const RESERVED_PREFIX = ["GIT_", "WAIN_", "XDG_", "ANTHROPIC_", "CLAUDE_", "OPENAI_", "CODEX_"];
/// Names a shell, a loader or a tool runs as code, or reads options from that
/// can run some. Only someone who can push changes the env (`pushAccess`), but
/// one of these would run its value in every shell of every member's task,
/// which the repo's own code never does on its own.
const RUNS_CODE = new Set([
  "BASH_ENV", "ENV", "PROMPT_COMMAND", "PS0", "PS1", "PS2", "PS4", "SHELLOPTS", "BASHOPTS",
  "EDITOR", "VISUAL", "PAGER", "MANPAGER", "LESSOPEN", "LESSCLOSE",
  "NODE_OPTIONS", "PERL5OPT", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS",
]);
const RUNS_CODE_PREFIX = ["BASH_", "LD_", "DYLD_", "NPM_CONFIG_"];

/// Why `name` can't be a project's variable, or null where it can.
export function envRefusal(name: string): string | null {
  if (!ENV_NAME.test(name)) return `${name || "A blank name"} isn't a variable name.`;
  const upper = name.toUpperCase();
  if (RUNS_CODE.has(upper) || RUNS_CODE_PREFIX.some((p) => upper.startsWith(p))) {
    return `${name} makes a shell or a tool run code, in every member's tasks. Use another name.`;
  }
  if (RESERVED.has(upper) || RESERVED_PREFIX.some((p) => upper.startsWith(p))) {
    return /^(ANTHROPIC|CLAUDE|OPENAI|CODEX)_/.test(upper)
      ? `${name} would steer the agents themselves. Their keys go in Settings → Cloud → Your accounts.`
      : `Wain sets ${name} itself on Cloud machines. Use another name.`;
  }
  return null;
}

const MAX_VARS = 100;
const MAX_VALUE = 32 * 1024;
const MAX_ENV = 128 * 1024;
const MAX_COMMAND = 2000;
const MAX_APPS = 30;
const VERSION = /^(?:\d+(?:\.\d+){0,3}|stable|beta|nightly|lts)?$/;
const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const bad = (code: string, message: string) => new Refused(400, code, message);

function readRuntime(v: unknown): RuntimeEntry[] {
  if (!Array.isArray(v) || v.length > TOOLS.length) throw bad("invalid_runtime", "Runtime must be a list of tools.");
  const out: RuntimeEntry[] = [];
  for (const e of v) {
    const tool = (e as { tool?: unknown })?.tool;
    const version = String((e as { version?: unknown })?.version ?? "").trim();
    if (!TOOLS.includes(tool as Tool)) throw bad("invalid_runtime", `Wain can't set up ${String(tool)} yet.`);
    if (!VERSION.test(version)) throw bad("invalid_runtime", `${version} isn't a version.`);
    if (out.some((o) => o.tool === tool)) throw bad("invalid_runtime", `${String(tool)} is listed twice.`);
    out.push({ tool: tool as Tool, version });
  }
  return out;
}

function readCommand(v: unknown, what: string): string {
  if (v !== undefined && v !== null && typeof v !== "string") throw bad("invalid_command", `${what} must be a command.`);
  const c = (v ?? "").trim();
  if (c.length > MAX_COMMAND) throw bad("invalid_command", `${what} is too long.`);
  return c;
}

function readApps(v: unknown): App[] {
  if (!Array.isArray(v) || v.length > MAX_APPS) throw bad("invalid_apps", `Apps must be a list of at most ${MAX_APPS}.`);
  const out: App[] = [];
  for (const a of v as Record<string, unknown>[]) {
    const name = String(a?.name ?? "").trim();
    if (!APP_NAME.test(name)) throw bad("invalid_apps", `${name || "A blank name"} isn't an app name.`);
    if (out.some((o) => o.name === name)) throw bad("invalid_apps", `Two apps are named ${name}.`);
    const path = String(a?.path ?? ".").trim() || ".";
    if (path.length > 500 || path.startsWith("/") || path.split("/").includes("..")) throw bad("invalid_apps", `${path} isn't a folder in the repo.`);
    const build = readCommand(a?.build, `${name}'s build`);
    const test = readCommand(a?.test, `${name}'s test`);
    out.push({ name, path, build, test, enabled: a?.enabled !== false });
  }
  return out;
}

/// The env a save asks for, `[{name, value?}]`: a value left out keeps what is
/// saved under that name, and a saved name left out is removed.
function readEnv(v: unknown, before: Record<string, string>): Record<string, string> {
  if (!Array.isArray(v) || v.length > MAX_VARS) throw bad("invalid_env", `Environment variables must be a list of at most ${MAX_VARS}.`);
  const env: Record<string, string> = {};
  let size = 0;
  for (const e of v as Record<string, unknown>[]) {
    const name = String(e?.name ?? "").trim();
    const refused = envRefusal(name);
    if (refused) throw bad("invalid_env", refused);
    if (name in env) throw bad("invalid_env", `${name} is listed twice.`);
    const value = e?.value;
    if (value !== undefined && value !== null && typeof value !== "string") throw bad("invalid_env", `${name}'s value must be text.`);
    // Never repeated in a refusal: a value is a secret even when it's wrong.
    if (typeof value === "string" && value.length > MAX_VALUE) throw bad("invalid_env", `${name}'s value is too long.`);
    env[name] = typeof value === "string" ? value : (before[name] ?? "");
    size += name.length + env[name].length;
  }
  if (size > MAX_ENV) throw bad("invalid_env", "These environment variables are too long together.");
  return env;
}

/// JSON with each object's keys sorted, since Postgres hands `jsonb` back in its own order.
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

// ── reading the repo ─────────────────────────────────────────────────────────

/// The most files one detection reads, and the largest it reads whole.
const MAX_READS = 80;
const MAX_FILE = 512 * 1024;

/// The repo's setup off its default branch, read through the Wain GitHub App
/// with a token that reads that repo's contents alone. A repo with no commits
/// reads as empty. Names Wain keeps for itself are left out of its env.
async function readRepo(slug: string, repoId?: number): Promise<{ repo: RepoRef; detected: Detected }> {
  const inst = await installationFor(slug);
  if (!inst) throw new Refused(409, "not_installed", `The Wain GitHub App isn't installed on ${slug}.`);
  const minted = await mintToken(inst.id, repoId ? { id: repoId } : { name: slug.split("/")[1] }, { contents: "read", metadata: "read" }).catch((e) => {
    if (e instanceof GitHubError && (e.status === 404 || e.status === 422)) {
      throw new Refused(409, "not_installed", `The Wain GitHub App isn't installed on ${slug}.`);
    }
    throw e;
  });
  try {
    const info = await repoInfo(minted.token, repoId ?? slug);
    const repo: RepoRef = { id: info.id, fullName: info.full_name, defaultBranch: info.default_branch };
    const tree = await repoTree(minted.token, info.full_name, info.default_branch).catch((e) => {
      // 409: an empty repo, which has no tree yet.
      if (e instanceof GitHubError && (e.status === 404 || e.status === 409)) return [];
      throw e;
    });
    const blobs = new Map(tree.map((e) => [e.path, e]));
    let reads = 0;
    const read = async (path: string) => {
      const e = blobs.get(path);
      if (!e || e.size > MAX_FILE || ++reads > MAX_READS) return null;
      return repoBlob(minted.token, info.full_name, e.sha);
    };
    const detected = await detectSetup({ paths: tree.map((e) => e.path), read }, info.full_name.split("/")[1]);
    detected.env = detected.env.filter((name) => !envRefusal(name));
    return { repo, detected };
  } finally {
    await revoke(minted.token);
  }
}

const EMPTY: Detected = { env: [], runtime: [], install: "", apps: [] };

const partsOf = (p: ProjectRow): Record<Part, unknown> => ({ env: p.envNames, runtime: p.runtime, install: p.install, apps: p.apps });

/// The parts of `detected` that differ from what `p` holds and are still
/// marked Detected, each as it is and as the repo says.
function detectedChanges(p: ProjectRow, detected: Detected) {
  const now = partsOf(p);
  return PARTS.filter((part) => p.detected.includes(part) && !same(now[part], detected[part])).map((part) => ({
    part,
    from: now[part],
    to: detected[part],
  }));
}

/// The parts someone edited that the repo now tells differently. Detect again
/// leaves them as they are, and the page says so.
function keptParts(p: ProjectRow, detected: Detected): Part[] {
  const now = partsOf(p);
  return PARTS.filter((part) => !p.detected.includes(part) && !same(now[part], detected[part]));
}

/// Writes the parts of `detected` still marked Detected, of those `parts`
/// names, and the branch, onto the project. A part someone edited stays as it
/// is. The marks stay.
async function applyDetected(projectId: string, repo: RepoRef, detected: Detected, parts: readonly Part[] = PARTS) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query<ProjectRow>(`select ${PROJECT} from cloud_project p where p.id = $1 for update`, [projectId]);
    const p = rows[0];
    if (!p) {
      await client.query("rollback");
      return;
    }
    const changes = detectedChanges(p, detected).filter((c) => parts.includes(c.part));
    const moved = changes.length > 0 || p.branch !== repo.defaultBranch;
    const has = (part: Part) => changes.some((c) => c.part === part);
    // Detected env carries names alone, so nothing is sealed.
    await client.query(
      `update cloud_project set slug = $2, branch = $3,
         "envNames" = case when $4 then $5::jsonb else "envNames" end, env = case when $4 then null else env end,
         runtime = case when $6 then $7::jsonb else runtime end, install = case when $8 then $9 else install end,
         apps = case when $10 then $11::jsonb else apps end, "setupAt" = case when $12 then now() else "setupAt" end
       where id = $1`,
      [
        projectId, repo.fullName, repo.defaultBranch,
        has("env"), JSON.stringify(detected.env), has("runtime"), JSON.stringify(detected.runtime),
        has("install"), detected.install, has("apps"), JSON.stringify(detected.apps), moved,
      ],
    );
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ── views ────────────────────────────────────────────────────────────────────

/// The newest build of each project, and the newest that saved a base.
async function buildsOf(projectIds: string[]) {
  const { rows } = await pool.query<BuildRow & { kind: "latest" | "base"; startedByName: string | null }>(
    `select * from (
       select distinct on (b."projectId") 'latest' as kind, ${BUILD}, u.name as "startedByName"
         from cloud_base_build b left join "user" u on u.id = b."startedBy" where b."projectId" = any($1)
        order by b."projectId", b."startedAt" desc) latest
     union all
     select * from (
       select distinct on (b."projectId") 'base' as kind, ${BUILD}, u.name as "startedByName"
         from cloud_base_build b left join "user" u on u.id = b."startedBy"
        where b."projectId" = any($1) and b.status = 'ready' and b.snapshot is not null
        order by b."projectId", b."startedAt" desc) base`,
    [projectIds],
  );
  const latest = new Map<string, (typeof rows)[number]>();
  const base = new Map<string, (typeof rows)[number]>();
  for (const r of rows) (r.kind === "latest" ? latest : base).set(r.projectId, r);
  return { latest, base };
}

/// What a project shows: a build under way, or one that failed or stopped,
/// before its base; a base older than the setup is out of date. A cancelled
/// build shows whatever was there before it.
export function stateOf(setupAt: Date, latest: { status: BuildStatus } | undefined, base: { startedAt: Date } | undefined): State {
  if (latest?.status === "building") return "building";
  if (latest?.status === "failed") return "failed";
  if (latest?.status === "stopped") return "stopped";
  if (!base) return "not_built";
  return setupAt > base.startedAt ? "out_of_date" : "ready";
}

const secondsOf = (b: { startedAt: Date; endedAt: Date | null }) =>
  Math.max(0, Math.round(((b.endedAt ?? new Date()).getTime() - b.startedAt.getTime()) / 1000));

/// A base as the page says it: when it was built, from which commit, and how
/// long the build took.
const baseView = (b: BuildRow) => ({ buildId: b.id, builtAt: b.endedAt, commit: b.commit, seconds: secondsOf(b) });

/// A build as the page draws it: its steps with their logs, which one it is
/// on or failed at (`at`, from 0), and why it ended where no step says so.
function buildView(b: BuildRow & { startedByName: string | null }, mayReadOutput: boolean) {
  const at = b.steps.findIndex((s) => s.state === "running" || s.state === "failed" || s.state === "stopped");
  return {
    id: b.id,
    status: b.status,
    saving: b.phase === "saving",
    steps: mayReadOutput ? b.steps : b.steps.map((step) => ({ ...step, log: [] })),
    at: at === -1 ? null : at,
    reason: mayReadOutput ? b.reason : null,
    commit: b.commit,
    startedBy: b.startedBy ? { id: b.startedBy, name: b.startedByName } : null,
    startedAt: b.startedAt,
    endedAt: b.endedAt,
    seconds: secondsOf(b),
  };
}

/// Reads of a building project move its build on, at most this often: the
/// page polls while it watches.
const ADVANCE_GAP = 2000;
const advanced = new Map<string, number>();
async function moveOn(cloud: Cloud, buildIds: string[]) {
  await Promise.all(
    buildIds.map(async (id) => {
      if (Date.now() - (advanced.get(id) ?? 0) < ADVANCE_GAP) return;
      advanced.set(id, Date.now());
      // The provider out of reach costs this read its news, never the page.
      await advanceBuild(cloud, id).catch((e) => console.error(`base build ${id}: not moved on:`, e));
    }),
  );
}

/// Settings → Cloud → Projects for one org: each repo, its state, when its
/// base was built, and where a build is.
export async function listProjects(cloud: Cloud, userId: string, orgId: string) {
  await memberOf(userId, orgId);
  const read = () => pool.query<ProjectRow>(`select ${PROJECT} from cloud_project p where p."organizationId" = $1 order by lower(p.slug)`, [orgId]);
  let { rows } = await read();
  let builds = await buildsOf(rows.map((r) => r.id));
  const building = [...builds.latest.values()].filter((b) => b.status === "building").map((b) => b.id);
  if (building.length) {
    await moveOn(cloud, building);
    builds = await buildsOf(rows.map((r) => r.id));
  }
  return {
    projects: rows.map((p) => {
      const latest = builds.latest.get(p.id);
      const base = builds.base.get(p.id);
      const state = stateOf(p.setupAt, latest, base);
      const at = latest ? latest.steps.findIndex((s) => s.state === "running" || s.state === "failed") : -1;
      return {
        id: p.id,
        repo: p.slug,
        state,
        builtAt: base?.endedAt ?? null,
        // How long that base took to build: "Built 3 Dec · 6 min".
        seconds: base ? secondsOf(base) : null,
        // "Step 3 of 5, Install" while it builds; the failed step after.
        step: (state === "building" || state === "failed") && latest && at !== -1 ? { at, of: latest.steps.length, name: latest.steps[at].name } : null,
      };
    }),
  };
}

type Activity = { who: { id: string; name: string } | null; action: "reveal" | "set" | "remove"; names: string[]; at: Date };

async function activityOf(projectId: string): Promise<Activity[]> {
  const { rows } = await pool.query<{ userId: string | null; name: string | null; action: Activity["action"]; names: string[]; createdAt: Date }>(
    `select a."userId", u.name, a.action, a.names, a."createdAt" from cloud_project_activity a left join "user" u on u.id = a."userId"
      where a."projectId" = $1 order by a."createdAt" desc limit 100`,
    [projectId],
  );
  return rows.map((r) => ({ who: r.userId ? { id: r.userId, name: r.name ?? "" } : null, action: r.action, names: r.names, at: r.createdAt }));
}

async function view(p: ProjectRow, userId: string) {
  const builds = await buildsOf([p.id]);
  const latest = builds.latest.get(p.id);
  const base = builds.base.get(p.id);
  const hasOutput = latest !== undefined && (latest.reason !== null || latest.steps.some((step) => step.log.length > 0));
  const mayEdit = await canEdit(userId, p, hasOutput);
  return {
    id: p.id,
    organizationId: p.organizationId,
    repo: p.slug,
    branch: p.branch,
    // Names alone: a value is read by revealing it, which is logged.
    env: p.envNames.map((name) => ({ name })),
    runtime: p.runtime,
    install: p.install,
    apps: p.apps,
    detected: p.detected,
    // Whether the reader can push, so the page draws edit controls: changes
    // are checked again either way.
    canEdit: mayEdit,
    setupAt: p.setupAt,
    state: stateOf(p.setupAt, latest, base),
    // The base Cloud tasks start from, whatever the newest build did.
    base: base ? baseView(base) : null,
    build: latest ? buildView(latest, mayEdit) : null,
    activity: await activityOf(p.id),
  };
}

/// One project's setup page: the four parts, which are still Detected, the
/// state, its base, the newest build with its steps and logs, and activity.
export async function getProject(cloud: Cloud, userId: string, orgId: string, projectId: string) {
  let p = await projectOf(userId, orgId, projectId);
  const { rows } = await pool.query<{ id: string }>(`select id from cloud_base_build where "projectId" = $1 and status = 'building'`, [p.id]);
  if (rows.length) {
    await moveOn(cloud, rows.map((r) => r.id));
    p = await projectOf(userId, orgId, projectId);
  }
  return { project: await view(p, userId) };
}

// ── adding and removing ──────────────────────────────────────────────────────

/// Whether `orgId` holds the GitHub owner `ownerId`: what makes a repo the
/// org's to set up, as it is to run tasks in.
async function holdsOwner(orgId: string, ownerId: number) {
  const { rowCount } = await pool.query(`select 1 from org_github_account where "organizationId" = $1 and "githubAccountId" = $2`, [orgId, ownerId]);
  return !!rowCount;
}

/// Add project: `{repo}`, one of the org's connected repos the user can push
/// to, filled from the repo and marked Detected. A repo already added answers
/// its project as it is.
export async function addProject(cloud: Cloud, userId: string, orgId: string, body: unknown, headers?: Headers) {
  const org = await memberOf(userId, orgId);
  const slug = (body as { repo?: unknown } | null)?.repo;
  if (!isSlug(slug)) throw bad("invalid_repo", "That isn't a GitHub repo.");
  const access = await repoAccess(userId, slug);
  if (!(await holdsOwner(orgId, access.ownerId))) {
    throw new Refused(403, "not_org_repo", `${slug.split("/")[0]} isn't one of ${org.name}'s GitHub accounts.`);
  }
  const existing = await pool.query<{ id: string }>(`select id from cloud_project where "organizationId" = $1 and "repoId" = $2`, [orgId, access.repo.id]);
  if (existing.rows[0]) return getProject(cloud, userId, orgId, existing.rows[0].id);
  const { repo, detected } = await readRepo(access.repo.fullName, access.repo.id);
  const id = await insertProject(orgId, userId, repo, detected);
  if (id.added) count("cloud_project_added", { via: "add" }, headers);
  return getProject(cloud, userId, orgId, id.id);
}

/// Writes a new project, every part marked Detected. Answers the row there
/// already, where one is.
async function insertProject(orgId: string, userId: string | null, repo: RepoRef, d: Detected) {
  const { rows } = await pool.query<{ id: string; added: boolean }>(
    `insert into cloud_project (id, "organizationId", "repoId", slug, branch, env, "envNames", runtime, install, apps, detected, "setupAt", "createdBy", "createdAt")
     values ($1, $2, $3, $4, $5, null, $6, $7, $8, $9, $10, now(), $11, now())
     on conflict ("organizationId", "repoId") do update set slug = excluded.slug
     returning id, (xmax = 0) as added`,
    [
      crypto.randomUUID(), orgId, repo.id, repo.fullName, repo.defaultBranch, JSON.stringify(d.env), JSON.stringify(d.runtime),
      d.install, JSON.stringify(d.apps), JSON.stringify(PARTS), userId,
    ],
  );
  return rows[0];
}

/// A Cloud task's first start on a repo adds its project. The repo is read in
/// the background, since the task waits on nothing here; a failed read leaves
/// every part empty and marked Detected, for Detect again to fill.
export async function noteProject(cloud: Cloud, orgId: string, userId: string, repo: RepoRef) {
  const { id, added } = await insertProject(orgId, userId, repo, EMPTY);
  if (!added) return;
  count("cloud_project_added", { via: "task" });
  const fill = async () => {
    try {
      const read = await readRepo(repo.fullName, repo.id);
      await applyDetected(id, read.repo, read.detected);
    } catch (e) {
      console.error(`cloud project ${id}: not read from GitHub:`, e);
    }
  };
  if (cloud.later) cloud.later(fill);
  else await fill();
}

/// Deletes a project, its setup and every base it saved, cancelling a build
/// under way. The snapshots go first: the rows are their only record, so a
/// provider failing leaves the project to be removed again.
export async function dropProject(cloud: Cloud, projectId: string) {
  await dropProjectLocked(cloud, projectId, true);
}

const projectBuildLock = (id: string) => `wain-base-project:${id}`;
const RUNNING_BUILD = `select id from cloud_base_build where "projectId" = $1 and status = 'building'`;

/// Keep starts blocked through provider cleanup while committing each cancellation
/// before its resources go. If removal fails, a retry sees the build already ended.
async function dropProjectLocked(cloud: Cloud, projectId: string, mayCancel: boolean) {
  const client = await pool.connect();
  const key = projectBuildLock(projectId);
  try {
    await client.query("select pg_advisory_lock(hashtext($1))", [key]);
    const { rows: active } = await client.query<{ id: string }>(RUNNING_BUILD, [projectId]);
    if (active.length && !mayCancel) return false;
    for (const build of active) await endBuild(cloud, build.id, "cancelled", null, undefined, client);
    const { rows } = await client.query<{ snapshot: string }>(
      `select snapshot from cloud_base_build where "projectId" = $1 and snapshot is not null`,
      [projectId],
    );
    for (const { snapshot } of rows) await cloud.provider.deleteSnapshot(snapshot);
    await client.query(`delete from cloud_project where id = $1`, [projectId]);
    return true;
  } finally {
    const unlocked = await client.query("select pg_advisory_unlock(hashtext($1))", [key]).catch(() => null);
    client.release(!unlocked);
  }
}

/// Remove the project's setup and base. An active build requires push access.
export async function removeProject(cloud: Cloud, userId: string, orgId: string, projectId: string) {
  const p = await projectOf(userId, orgId, projectId);
  if (!(await dropProjectLocked(cloud, p.id, false))) {
    await pushAccess(userId, p);
    await dropProject(cloud, p.id);
  }
  return {};
}

// ── editing ──────────────────────────────────────────────────────────────────

async function log(db: { query: typeof pool.query }, projectId: string, userId: string, action: Activity["action"], names: string[]) {
  if (!names.length) return;
  await db.query(`insert into cloud_project_activity (id, "projectId", "userId", action, names, "createdAt") values ($1, $2, $3, $4, $5, now())`, [
    crypto.randomUUID(),
    projectId,
    userId,
    action,
    JSON.stringify([...names].sort()),
  ]);
}

/// Saves the parts a body names: `env` as `[{name, value?}]`, `runtime` as
/// `[{tool, version}]`, `install`, and `apps`. A part that changes loses its
/// Detected mark and moves `setupAt`, which puts a built base out of date.
/// Each env name given a new value is logged as set, each dropped as removed.
export async function saveProject(cloud: Cloud, userId: string, orgId: string, projectId: string, body: unknown, headers?: Headers) {
  await pushAccess(userId, await projectOf(userId, orgId, projectId));
  const b = (body ?? {}) as Record<string, unknown>;
  const client = await pool.connect();
  const edited: Part[] = [];
  try {
    await client.query("begin");
    // Locked, so two members saving at once can't each seal over the other.
    const { rows } = await client.query<ProjectRow>(`select ${PROJECT} from cloud_project p where p.id = $1 for update`, [projectId]);
    const p = rows[0];
    if (!p) throw notFound();
    const before = openEnv(cloud.vault, p.id, p.env);
    if (before === null && b.env !== undefined) throw new Refused(409, "env_unreadable", "The saved values couldn't be opened. Enter them again.");
    const next = {
      env: b.env === undefined ? null : readEnv(b.env, before ?? {}),
      runtime: b.runtime === undefined ? p.runtime : readRuntime(b.runtime),
      install: b.install === undefined ? p.install : readCommand(b.install, "Install"),
      apps: b.apps === undefined ? p.apps : readApps(b.apps),
    };
    const set = next.env ? Object.keys(next.env).filter((n) => !(n in (before ?? {})) || before![n] !== next.env![n]) : [];
    const removed = next.env ? Object.keys(before ?? {}).filter((n) => !(n in next.env!)) : [];
    const envChanged = next.env !== null && (set.length > 0 || removed.length > 0 || !same(p.envNames, Object.keys(next.env)));
    if (envChanged) edited.push("env");
    if (!same(p.runtime, next.runtime)) edited.push("runtime");
    if (p.install !== next.install) edited.push("install");
    if (!same(p.apps, next.apps)) edited.push("apps");
    if (edited.length) {
      const env = next.env ?? before ?? {};
      await client.query(
        `update cloud_project set env = case when $2 then $3 else env end, "envNames" = case when $2 then $4::jsonb else "envNames" end,
           runtime = $5, install = $6, apps = $7, detected = $8, "setupAt" = now() where id = $1`,
        [
          p.id,
          envChanged,
          Object.keys(env).length ? cloud.vault.seal(JSON.stringify(env), envBound(p.id)) : null,
          JSON.stringify(Object.keys(env)),
          JSON.stringify(next.runtime),
          next.install,
          JSON.stringify(next.apps),
          JSON.stringify(p.detected.filter((part) => !edited.includes(part))),
        ],
      );
      await log(client, p.id, userId, "set", set);
      await log(client, p.id, userId, "remove", removed);
    }
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  for (const part of edited) count("cloud_project_edited", { part }, headers);
  return getProject(cloud, userId, orgId, projectId);
}

/// The eye: one value, opened, for someone who can push to the repo. Logged
/// before it leaves, so a reveal the activity list can't hold doesn't happen.
export async function revealEnv(cloud: Cloud, userId: string, orgId: string, projectId: string, body: unknown, headers?: Headers) {
  const p = await projectOf(userId, orgId, projectId);
  await pushAccess(userId, p);
  const name = (body as { name?: unknown } | null)?.name;
  if (typeof name !== "string" || !p.envNames.includes(name)) throw new Refused(404, "no_variable", "That variable isn't in this project.");
  const env = openEnv(cloud.vault, p.id, p.env);
  if (env === null) throw new Refused(409, "env_unreadable", "The saved values couldn't be opened. Enter them again.");
  await log(pool, p.id, userId, "reveal", [name]);
  count("cloud_env_revealed", {}, headers);
  return { name, value: env[name] ?? "" };
}

/// Detect again: reads the repo and answers what would change in the parts
/// still marked Detected, and which edited parts it leaves (`kept`). With
/// `{apply: true}` it writes them, or with `{apply: [part…]}` those it names,
/// as the page's dialog ticks them; a part someone edited is left as it is
/// either way.
export async function detectAgain(cloud: Cloud, userId: string, orgId: string, projectId: string, body: unknown, headers?: Headers) {
  const p = await projectOf(userId, orgId, projectId);
  const asked = (body as { apply?: unknown } | null)?.apply;
  const apply = asked === true ? PARTS : Array.isArray(asked) ? PARTS.filter((part) => asked.includes(part)) : [];
  if (apply.length) await pushAccess(userId, p);
  const { repo, detected } = await readRepo(p.slug, Number(p.repoId));
  const changes = detectedChanges(p, detected);
  if (apply.length) await applyDetected(p.id, repo, detected, apply);
  count("cloud_project_detect", { applied: apply.length ? "yes" : "no", parts: String(changes.length) }, headers);
  return { changes, kept: keptParts(p, detected), branch: repo.defaultBranch, ...(await getProject(cloud, userId, orgId, projectId)) };
}

// ── building ─────────────────────────────────────────────────────────────────

/// Build base, or Rebuild: a machine at the default size runs the setup as it
/// is now. Billed like any Cloud machine and refused the way a task's start is
/// (no plan, out of time, the awake cap), and while another build of the
/// project runs. Only someone who can push to the repo builds it, as only
/// they can run its tasks.
export async function startBuild(cloud: Cloud, userId: string, orgId: string, projectId: string) {
  const p = await projectOf(userId, orgId, projectId);
  const access = await pushAccess(userId, p);
  await checkOffered(cloud.provider, DEFAULT_MACHINE);
  const runningRefusal = () => new Refused(409, "build_running", `A base build of ${p.slug} is already running.`);
  // Said before a slot is taken, so a full cap doesn't hide the reason.
  if ((await pool.query(`select 1 from cloud_base_build where "projectId" = $1 and status = 'building'`, [p.id])).rowCount) throw runningRefusal();
  const setup: Setup = { branch: access.repo.defaultBranch, runtime: p.runtime, install: p.install, apps: p.apps };
  const buildId = crypto.randomUUID();
  const run = await admit(cloud.billing, orgId, { buildId, userId, size: DEFAULT_MACHINE });
  const client = await pool.connect();
  try {
    await client.query("begin");
    // One build at a time per project, whatever presses Build at once.
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [projectBuildLock(p.id)]);
    const present = await client.query(`select 1 from cloud_project where id = $1`, [p.id]);
    if (!present.rowCount) throw notFound();
    const running = await client.query(RUNNING_BUILD, [p.id]);
    if (running.rowCount) throw runningRefusal();
    await client.query(
      `insert into cloud_base_build (id, "projectId", status, phase, steps, setup, "startedBy", "startedAt", "progressAt")
       values ($1, $2, 'building', 'machine', $3, $4, $5, now(), now())`,
      [buildId, p.id, JSON.stringify(buildPlan(setup).map((s) => s.step)), JSON.stringify(setup), userId],
    );
    await client.query(`update cloud_project set branch = $2, slug = $3 where id = $1`, [p.id, setup.branch, access.repo.fullName]);
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    await cancelRun(run.id, client);
    throw e;
  } finally {
    client.release();
  }
  await advanceBuild(cloud, buildId);
  return getProject(cloud, userId, orgId, projectId);
}

/// Cancel: the build stops and its machine is deleted. The project shows what
/// it had before.
export async function cancelBuild(cloud: Cloud, userId: string, orgId: string, projectId: string) {
  const p = await projectOf(userId, orgId, projectId);
  await pushAccess(userId, p);
  const { rows } = await pool.query<{ id: string }>(RUNNING_BUILD, [p.id]);
  for (const b of rows) await endBuild(cloud, b.id, "cancelled", null);
  return getProject(cloud, userId, orgId, projectId);
}

// ── what tasks read ──────────────────────────────────────────────────────────

/// The base a new task of the repo starts from in `orgId`: its newest saved
/// one, out of date or not, and whatever builds failed since.
export async function baseFor(orgId: string, repoId: number): Promise<string | null> {
  const { rows } = await pool.query<{ snapshot: string }>(
    `select b.snapshot from cloud_base_build b join cloud_project p on p.id = b."projectId"
      where p."organizationId" = $1 and p."repoId" = $2 and b.status = 'ready' and b.snapshot is not null
      order by b."startedAt" desc limit 1`,
    [orgId, repoId],
  );
  return rows[0]?.snapshot ?? null;
}

/// The env a Cloud task's machine gets: its project's names with values, base
/// or not. Matched by repo id, or by name on a machine from before ids were kept.
export async function taskEnv(vault: Vault, orgId: string, repoId: string | null, slug: string): Promise<Record<string, string>> {
  const { rows } = await pool.query<{ id: string; env: string | null }>(
    `select id, env from cloud_project where "organizationId" = $1 and ("repoId" = $2 or ($2 is null and lower(slug) = lower($3)))`,
    [orgId, repoId, slug],
  );
  if (!rows[0]?.env) return {};
  const env = openEnv(vault, rows[0].id, rows[0].env);
  // Sealed under a key no longer in env: the project saves them again.
  if (env === null) console.error(`cloud project ${rows[0].id}: env would not open`);
  return givenEnv(env ?? {});
}

/// For the composer's no-base notice: each of the user's orgs that holds the
/// repo's GitHub owner, with its project of the repo, if any, and whether a
/// task would start from a base. Set up opens the project, adding it first
/// where there is none yet.
export async function repoProjects(userId: string, slug: unknown, checkPush = false) {
  if (!isSlug(slug)) throw bad("invalid_repo", "That isn't a GitHub repo.");
  const owner = (await installationFor(slug))?.account.id;
  if (owner === undefined) return { repo: slug, orgs: [] };
  const { rows } = await pool.query<{ id: string; name: string; projectId: string | null; setupAt: Date | null }>(
    `select o.id, o.name, p.id as "projectId", p."setupAt" from member m join organization o on o.id = m."organizationId"
       left join cloud_project p on p."organizationId" = o.id and lower(p.slug) = lower($3)
      where m."userId" = $1 and exists (select 1 from org_github_account g where g."organizationId" = o.id and g."githubAccountId" = $2)
      order by o.name`,
    [userId, owner, slug],
  );
  const [builds, canPush] = await Promise.all([
    buildsOf(rows.flatMap((r) => (r.projectId ? [r.projectId] : []))),
    checkPush && rows.length ? repoAccess(userId, slug).then(
      () => true,
      (error) => error instanceof RepoRefused && error.reason === "no_push" ? false : undefined,
    ) : undefined,
  ]);
  if (canPush !== undefined) {
    for (const { projectId } of rows) {
      if (!projectId) continue;
      const key = `${userId}:${projectId}`;
      // Setup rechecks access against the saved GitHub repository ID.
      if (editable.get(key)?.can !== canPush) editable.delete(key);
    }
  }
  return {
    repo: slug,
    canPush,
    orgs: rows.map((r) => ({
      id: r.id,
      name: r.name,
      project: r.projectId
        ? {
            id: r.projectId,
            state: stateOf(r.setupAt!, builds.latest.get(r.projectId), builds.base.get(r.projectId)),
            hasBase: builds.base.has(r.projectId),
          }
        : null,
    })),
  };
}

export { baseName };
