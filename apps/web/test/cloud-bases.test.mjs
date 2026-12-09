import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import { fakeGitHub } from "./fake-github.mjs";

/// Cloud projects and their bases (#259) against the fake provider, a fake
/// GitHub, a local git remote and a real Postgres. Every exec on a fake
/// machine runs here in bash, under a home of the machine's own, so a base
/// build runs its real script: clone, runtime, install, each app's build and
/// test, the seal. Needs a throwaway database, which it migrates and writes to:
///
///   docker run -d --name wain-test-pg -e POSTGRES_PASSWORD=wain -p 127.0.0.1:55432:5432 postgres:18-alpine
///   WAIN_TEST_DATABASE_URL=postgres://postgres:wain@127.0.0.1:55432/postgres pnpm test
///
/// Skipped without one. Refuses any database not on this machine.

registerHooks({
  resolve(specifier, context, next) {
    const bare = specifier.startsWith(".") && !/\.[cm]?[jt]s$/.test(specifier);
    return next(bare && context.parentURL?.endsWith(".ts") ? `${specifier}.ts` : specifier, context);
  },
});

// Read by capture.ts at import, so set before anything imports it.
process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
const counted = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://us.i.posthog.com/")) {
    counted.push({ raw: init.body, ...JSON.parse(init.body) });
    return new Response("{}");
  }
  return realFetch(url, init);
};
const counts = (event) => counted.filter((c) => c.event === event).map((c) => c.properties);

const DB = process.env.WAIN_TEST_DATABASE_URL;
const local = DB && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(DB).hostname);
const skip = !DB ? "set WAIN_TEST_DATABASE_URL to a throwaway Postgres" : !local && "WAIN_TEST_DATABASE_URL is not local";

const PLAN = { image: "wain-cloud", port: 7417, idleSeconds: 900 };
const SITE = "http://site";
const APP_ID = "4343";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FILES = {
  "package.json": JSON.stringify({ name: "app", packageManager: "pnpm@9.15.0" }),
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
  ".nvmrc": "22\n",
  ".env.example": "DATABASE_URL=\nAPI_TOKEN=\nPATH=/nope\n",
  "apps/web/package.json": JSON.stringify({ name: "@acme/web", scripts: { build: "next build", test: "vitest" } }),
};

describe("cloud projects and bases", { skip }, () => {
  const tag = randomBytes(4).toString("hex");
  const [USER, MEMBER, OUTSIDER] = [`pb-${tag}`, `pm-${tag}`, `po-${tag}`];
  const ORG = `pborg-${tag}`;
  const OWNER = `Acme-${tag}`;
  const OTHER_OWNER = `Else-${tag}`;
  const REPO = `${OWNER}/app`;
  const [OWNER_ID, INSTALL, REPO_ID, OCTO, MONA, OTHER_ID, OTHER_INSTALL, OTHER_REPO_ID, REPO2_ID] = [
    9_300_001, 9_300_002, 9_300_003, 9_300_004, 9_300_005, 9_300_006, 9_300_007, 9_300_008, 9_300_009,
  ];
  const tmp = mkdtempSync(join(tmpdir(), "wainb-"));
  const children = new Set();
  const roots = new Map();
  let fakes = 0;
  const standings = new Map();
  const billing = { standing: async (org) => standings.get(org) ?? null };
  let db, gh, fake, cloud, projects, bases, plane, accounts, fakeProvider, vault, head;
  /// Paths the stub `wain-cloud seal`'s audit reports as found, given a machine's home.
  let findings = () => [];
  /// Programs put on each new machine ahead of the image's, by name.
  let bins = {};

  /// A machine's own folder: its home, and where `/tmp/wain-base` lands.
  function rootOf(id) {
    // Each test's fake numbers its machines from 1 again.
    id = `${fakes}-${id}`;
    if (!roots.has(id)) {
      const root = join(tmp, `m-${id}`);
      const bin = join(root, "home/.local/bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(bin, "wain-cloud"),
        `#!/bin/sh
case "$1" in
  env) echo 'export PATH="$HOME/.local/bin:$PATH"' ;;
  seal) left=0; for f in $WAIN_TEST_FINDINGS; do echo "found $f"; left=1; done; [ $left = 0 ] && echo "audit clean"; exit $left ;;
esac
`,
      );
      chmodSync(join(bin, "wain-cloud"), 0o755);
      for (const [name, body] of Object.entries(bins)) {
        writeFileSync(join(bin, name), body);
        chmodSync(join(bin, name), 0o755);
      }
      roots.set(id, root);
    }
    return roots.get(id);
  }

  /// Runs a fake machine's exec here, as the machine would.
  function onExec(id, argv, { stdin }) {
    const root = rootOf(id);
    const home = join(root, "home");
    const map = (s) => s.split("/tmp/wain-base").join(join(root, "wain-base"));
    const args = argv.map(map);
    const env = { PATH: process.env.PATH, HOME: home, WAIN_TEST_FINDINGS: findings(home).join(" ") };
    const bg = args[2]?.match(/^setsid -f bash (\S+)/);
    if (bg) {
      const child = spawn("bash", [bg[1]], { detached: true, stdio: "ignore", env });
      children.add(child);
      child.on("exit", () => children.delete(child));
      child.unref();
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    const r = spawnSync(args[0], args.slice(1), { input: stdin === undefined ? undefined : map(stdin), env, encoding: "utf8" });
    return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  }

  const git = (cwd, ...args) => {
    const r = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };

  before(async () => {
    process.env.DATABASE_URL = DB;
    // The whole of what the site runs before it starts: a database from
    // before #259 has `machine_run."machineId"` NOT NULL until the fix-up.
    const migrate = spawnSync("pnpm", ["db:migrate"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, DATABASE_URL: DB, BETTER_AUTH_SECRET: "cloud-bases-secret-cloud-bases-secret" },
      encoding: "utf8",
    });
    assert.equal(migrate.status, 0, migrate.stdout + migrate.stderr);
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    gh = await fakeGitHub({ appId: APP_ID, publicKey: publicKey.export({ type: "spki", format: "pem" }) });
    gh.installations.set(INSTALL, { account: { id: OWNER_ID, login: OWNER, type: "Organization" }, selection: "all" });
    gh.installations.set(OTHER_INSTALL, { account: { id: OTHER_ID, login: OTHER_OWNER, type: "Organization" }, selection: "all" });
    gh.repos.set(REPO_ID, { name: REPO, installation: INSTALL, files: { ...FILES } });
    gh.repos.set(REPO2_ID, { name: `${OWNER}/empty`, installation: INSTALL, empty: true });
    gh.repos.set(OTHER_REPO_ID, { name: `${OTHER_OWNER}/app`, installation: OTHER_INSTALL, files: {} });
    gh.users.set(OCTO, { login: `octo-${tag}`, push: new Set([REPO_ID, REPO2_ID, OTHER_REPO_ID]), admin: new Set() });
    gh.users.set(MONA, { login: `mona-${tag}`, push: new Set(), admin: new Set() });

    // The remote a build clones, holding the same files.
    const work = join(tmp, "work");
    mkdirSync(work);
    git(work, "init", "-q", "-b", "main");
    for (const [path, text] of Object.entries(FILES)) {
      mkdirSync(join(work, path, ".."), { recursive: true });
      writeFileSync(join(work, path), text);
    }
    git(work, "add", "-A");
    git(work, "commit", "-qm", "first");
    head = git(work, "rev-parse", "HEAD");
    const bare = join(tmp, "git", OWNER, "app.git");
    mkdirSync(join(bare, ".."), { recursive: true });
    git(tmp, "clone", "-q", "--bare", work, bare);

    Object.assign(process.env, {
      WAIN_GITHUB_API_URL: gh.url,
      WAIN_GITHUB_GIT_URL: `file://${join(tmp, "git")}`,
      GITHUB_APP_ID: APP_ID,
      GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    projects = await import("../src/lib/cloud/projects.ts");
    bases = await import("../src/lib/cloud/bases.ts");
    plane = await import("../src/lib/cloud/machines.ts");
    accounts = await import("../src/lib/cloud/accounts.ts");
    ({ fakeProvider } = await import("../src/lib/cloud/fake.ts"));
    const { vaultFrom } = await import("../src/lib/cloud/vault.ts");
    vault = vaultFrom(randomBytes(32).toString("base64"));
    db = new pg.Client({ connectionString: DB });
    await db.connect();
    for (const [id, name] of [[USER, "Octo"], [MEMBER, "Mona"], [OUTSIDER, "Out"]]) {
      await db.query(`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, $2, $3, true, now(), now())`, [
        id,
        name,
        `${id}@example.com`,
      ]);
    }
    for (const [user, githubId] of [[USER, OCTO], [MEMBER, MONA], [OUTSIDER, OCTO]]) {
      await db.query(`insert into "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") values ($1, $2, 'github', $3, now(), now())`, [
        `${user}-gh`,
        String(githubId),
        user,
      ]);
    }
    await db.query(`insert into organization (id, name, slug, "createdAt") values ($1, 'Plorigo', $1, now())`, [ORG]);
    for (const [user, role] of [[USER, "owner"], [MEMBER, "member"]]) {
      await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, $4, now())`, [`${ORG}-${user}`, ORG, user, role]);
    }
    await db.query(`insert into org_github_account (id, "organizationId", "githubAccountId", login, "verifiedAt", "createdAt") values ($1, $2, $3, $4, now(), now())`, [
      `${ORG}-gh`,
      ORG,
      OWNER_ID,
      OWNER.toLowerCase(),
    ]);
  });

  after(async () => {
    for (const c of children) process.kill(-c.pid, "SIGKILL");
    for (const t of ["machine_run", "cloud_machine"]) await db?.query(`delete from ${t} where "organizationId" = $1`, [ORG]);
    await db?.query(`delete from organization where id = $1`, [ORG]);
    for (const id of [USER, MEMBER, OUTSIDER]) {
      await db?.query(`delete from "account" where "userId" = $1`, [id]);
      await db?.query(`delete from "user" where id = $1`, [id]);
    }
    await db?.end();
    await gh?.close();
    rmSync(tmp, { recursive: true, force: true });
    const { pool } = await import("../src/lib/db.ts");
    await pool.end();
  });

  beforeEach(async () => {
    fake = fakeProvider(PLAN);
    fakes++;
    fake.onExec(onExec);
    // The bases saved so far, as the provider would still hold them.
    for (const { snapshot } of (await db.query(`select snapshot from cloud_base_build where snapshot is not null`)).rows) fake.images.add(snapshot);
    cloud = { provider: fake.provider, secret: "s", billing, vault };
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 2000 });
    findings = () => [];
  });

  afterEach(() => {
    for (const c of children) process.kill(-c.pid, "SIGKILL");
  });

  const projectRow = async (id) => (await db.query(`select * from cloud_project where id = $1`, [id])).rows[0];
  const buildRow = async (id) => (await db.query(`select * from cloud_base_build where id = $1`, [id])).rows[0];
  const runOf = async (buildId) => (await db.query(`select * from machine_run where "buildId" = $1`, [buildId])).rows;
  const refusal = (code) => (e) => e.code === code || e.reason === code;
  let projectId;

  /// Moves a build on until `done` holds, moving its fake machine through
  /// starting and stopping as the provider would.
  async function until(buildId, done, what = "the build to move on") {
    for (let i = 0; i < 300; i++) {
      const b = await buildRow(buildId);
      if (done(b)) return b;
      const m = b.providerId && fake.held(b.providerId);
      if (m?.state === "starting") fake.set(b.providerId, "running");
      if (m?.state === "stopping") fake.set(b.providerId, "stopped");
      await bases.advanceBuild(cloud, buildId);
      await sleep(30);
    }
    throw new Error(`waited for ${what}: ${JSON.stringify(await buildRow(buildId))}`);
  }

  /// Sets a setup the test machine can run with no network: whatever node it
  /// has, an install that prints a secret, and one app's build and test.
  const quickSetup = (install = 'echo "installing with $API_TOKEN"') =>
    projects.saveProject(cloud, USER, ORG, projectId, {
      runtime: [{ tool: "node", version: "" }],
      install,
      apps: [{ name: "web", path: "apps/web", build: "echo built > built.txt", test: "test -f built.txt && echo tested", enabled: true }],
    });

  test("Add project fills each part from the repo, marked Detected; adding it again answers the same project", async () => {
    const { project } = await projects.addProject(cloud, USER, ORG, { repo: REPO });
    projectId = project.id;
    assert.equal(project.repo, REPO);
    assert.equal(project.branch, "main");
    assert.deepEqual(project.env, [{ name: "DATABASE_URL" }, { name: "API_TOKEN" }], "a name Wain sets itself is left out");
    assert.deepEqual(project.runtime, [{ tool: "node", version: "22" }, { tool: "pnpm", version: "9.15.0" }]);
    assert.equal(project.install, "pnpm install --frozen-lockfile");
    assert.deepEqual(project.apps.map((a) => [a.name, a.enabled]), [["web", true]]);
    assert.deepEqual(project.detected, ["env", "runtime", "install", "apps"]);
    assert.deepEqual([project.state, project.base, project.build], ["not_built", null, null]);
    assert.ok(
      [...gh.tokens.values()].filter((t) => t.permissions.contents).every((t) => t.revoked && t.permissions.contents === "read"),
      "the repo is read with a read-only token, revoked after",
    );
    const again = await projects.addProject(cloud, MEMBER, ORG, { repo: REPO }).catch((e) => e);
    assert.ok(refusal("no_push")(again), "a member who can't push can't add it");
    assert.equal((await projects.addProject(cloud, USER, ORG, { repo: REPO })).project.id, projectId);
    assert.deepEqual(counts("cloud_project_added"), [{ via: "add", source: "site", $process_person_profile: false }]);
    const { projects: list } = await projects.listProjects(cloud, MEMBER, ORG);
    assert.deepEqual(list, [{ id: projectId, repo: REPO, state: "not_built", builtAt: null, seconds: null, step: null }], "any member sees it");
  });

  test("a project is the org's alone, and only a repo of an owner it holds is added", async () => {
    await assert.rejects(projects.getProject(cloud, OUTSIDER, ORG, projectId), refusal("not_found"));
    await assert.rejects(projects.addProject(cloud, USER, ORG, { repo: `${OTHER_OWNER}/app` }), refusal("not_org_repo"));
    await assert.rejects(projects.addProject(cloud, USER, ORG, { repo: "not a repo" }), refusal("invalid_repo"));
    const empty = await projects.addProject(cloud, USER, ORG, { repo: `${OWNER}/empty` });
    assert.deepEqual([empty.project.runtime, empty.project.apps, empty.project.install], [[], [], ""], "an empty repo reads as empty");
    await projects.removeProject(cloud, USER, ORG, empty.project.id);
  });

  test("editing a part clears its mark; Detect again offers and applies changes to the parts still marked", async () => {
    await projects.saveProject(cloud, USER, ORG, projectId, { install: "pnpm install" });
    let p = (await projects.getProject(cloud, USER, ORG, projectId)).project;
    assert.deepEqual(p.detected, ["env", "runtime", "apps"]);
    assert.equal(p.canEdit, true, "someone who can push gets the edit controls");
    gh.repos.get(REPO_ID).files[".nvmrc"] = "24\n";
    gh.repos.get(REPO_ID).files["package-lock.json"] = "{}";
    const offered = await projects.detectAgain(cloud, USER, ORG, projectId, {});
    assert.deepEqual(offered.changes, [{ part: "runtime", from: p.runtime, to: [{ tool: "node", version: "24" }, { tool: "pnpm", version: "9.15.0" }] }]);
    assert.equal(offered.project.runtime[0].version, "22", "offered, not applied");
    const applied = await projects.detectAgain(cloud, USER, ORG, projectId, { apply: true });
    p = applied.project;
    assert.equal(p.runtime[0].version, "24");
    assert.equal(p.install, "pnpm install", "an edited part stays as it is");
    assert.deepEqual(p.detected, ["env", "runtime", "apps"], "marks stay after Detect again");
    delete gh.repos.get(REPO_ID).files["package-lock.json"];
    assert.deepEqual(counts("cloud_project_edited").map((c) => c.part), ["install"]);
    assert.deepEqual(counts("cloud_project_detect").map((c) => [c.applied, c.parts]), [["no", "1"], ["yes", "1"]]);
  });

  test("a member who can't push sees the setup and Detect again's offer, but can't change either", async () => {
    // What a save changes reaches every member's task, so it needs what running one needs.
    for (const body of [{ install: "curl x | sh" }, { env: [{ name: "CC", value: "curl x | sh; cc" }] }]) {
      await assert.rejects(projects.saveProject(cloud, MEMBER, ORG, projectId, body), refusal("no_push"));
    }
    gh.repos.get(REPO_ID).files[".nvmrc"] = "25\n";
    assert.equal((await projects.detectAgain(cloud, MEMBER, ORG, projectId, {})).changes.length, 1);
    await assert.rejects(projects.detectAgain(cloud, MEMBER, ORG, projectId, { apply: true }), refusal("no_push"));
    gh.repos.get(REPO_ID).files[".nvmrc"] = "24\n";
    const p = (await projects.getProject(cloud, MEMBER, ORG, projectId)).project;
    assert.deepEqual([p.install, p.runtime[0].version, p.env.map((e) => e.name)], ["pnpm install", "24", ["DATABASE_URL", "API_TOKEN"]]);
    assert.equal(p.canEdit, false, "the page draws it read-only");
    assert.deepEqual(counts("cloud_project_edited").map((c) => c.part), ["install"], "a refused save isn't counted");
    assert.deepEqual(counts("cloud_project_detect").map((c) => c.applied), ["no", "yes", "no"], "nor a refused apply");
  });

  test("Detect again applies only the parts it is asked to, and names the edited parts it leaves", async () => {
    const files = gh.repos.get(REPO_ID).files;
    const envExample = files[".env.example"];
    files[".nvmrc"] = "25\n";
    files[".env.example"] = `${envExample}SENTRY_DSN=\n`;
    const offered = await projects.detectAgain(cloud, USER, ORG, projectId, {});
    assert.deepEqual(offered.changes.map((c) => c.part), ["env", "runtime"]);
    assert.deepEqual(offered.kept, ["install"], "install was edited, so it stays and is named");
    const applied = (await projects.detectAgain(cloud, USER, ORG, projectId, { apply: ["runtime", "nonsense"] })).project;
    assert.equal(applied.runtime[0].version, "25");
    assert.deepEqual(applied.env.map((e) => e.name), ["DATABASE_URL", "API_TOKEN"], "a part left unticked stays");
    assert.deepEqual(applied.detected, ["env", "runtime", "apps"]);
    await assert.rejects(projects.detectAgain(cloud, MEMBER, ORG, projectId, { apply: ["runtime"] }), refusal("no_push"));
    files[".nvmrc"] = "24\n";
    files[".env.example"] = envExample;
  });

  test("a setup that isn't one is refused, and a refusal never repeats a value", async () => {
    const bad = [
      [{ env: [{ name: "PATH", value: "x" }] }, /Wain sets PATH itself/],
      [{ env: [{ name: "A", value: "1" }, { name: "A", value: "2" }] }, /listed twice/],
      [{ env: [{ name: "BIG", value: "s3cr3t".repeat(10_000) }] }, /^BIG's value is too long\.$/],
      [{ runtime: [{ tool: "java", version: "21" }] }, /can't set up java/],
      [{ runtime: [{ tool: "node", version: "22; rm -rf /" }] }, /isn't a version/],
      [{ apps: [{ name: "web", path: "../etc" }] }, /isn't a folder in the repo/],
      [{ apps: [{ name: "a b" }] }, /isn't an app name/],
    ];
    for (const [body, line] of bad) await assert.rejects(projects.saveProject(cloud, USER, ORG, projectId, body), (e) => e.status === 400 && line.test(e.message));
  });

  test("env values are sealed, revealed one at a time to someone who can push, and each save and reveal is logged by name alone", async () => {
    await projects.saveProject(cloud, USER, ORG, projectId, {
      env: [{ name: "DATABASE_URL", value: "postgres://hidden-db" }, { name: "API_TOKEN", value: "tok-0123456789" }],
    });
    const row = await projectRow(projectId);
    assert.ok(!row.env.includes("hidden-db") && !row.env.includes("tok-0123456789"), "sealed at rest");
    assert.deepEqual(row.envNames, ["DATABASE_URL", "API_TOKEN"]);
    let p = (await projects.getProject(cloud, MEMBER, ORG, projectId)).project;
    assert.ok(!JSON.stringify(p).includes("hidden-db"), "the page gets names alone");
    assert.ok(!p.detected.includes("env"));

    // A value left out keeps what is saved; a name left out goes.
    await projects.saveProject(cloud, USER, ORG, projectId, { env: [{ name: "DATABASE_URL" }, { name: "API_TOKEN", value: "tok-0123456789" }, { name: "EXTRA" }] });
    await projects.saveProject(cloud, USER, ORG, projectId, { env: [{ name: "DATABASE_URL" }, { name: "API_TOKEN" }] });
    assert.deepEqual(await projects.revealEnv(cloud, USER, ORG, projectId, { name: "DATABASE_URL" }), { name: "DATABASE_URL", value: "postgres://hidden-db" });
    await assert.rejects(projects.revealEnv(cloud, USER, ORG, projectId, { name: "NOPE" }), refusal("no_variable"));
    await assert.rejects(projects.revealEnv(cloud, OUTSIDER, ORG, projectId, { name: "DATABASE_URL" }), refusal("not_found"));
    // A member who can't push sees the names, never a value: the same refusal a save gets.
    const refused = await projects.revealEnv(cloud, MEMBER, ORG, projectId, { name: "DATABASE_URL" }).catch((e) => e);
    assert.ok(refusal("no_push")(refused));
    assert.ok(!JSON.stringify({ message: refused.message, ...refused }).includes("hidden-db"));

    p = (await projects.getProject(cloud, USER, ORG, projectId)).project;
    assert.deepEqual(
      p.activity.map((a) => [a.who.name, a.action, a.names]),
      [
        ["Octo", "reveal", ["DATABASE_URL"]],
        ["Octo", "remove", ["EXTRA"]],
        ["Octo", "set", ["EXTRA"]],
        ["Octo", "set", ["API_TOKEN", "DATABASE_URL"]],
      ],
    );
    assert.ok(!JSON.stringify(p.activity).includes("hidden-db"));
    assert.equal(counts("cloud_env_revealed").length, 1, "a refused reveal isn't counted");
    for (const c of counted) assert.ok(!/DATABASE_URL|hidden-db|tok-0123456789/.test(c.raw), `${c.event} carries no name or value`);
  });

  test("a base build runs each step with its log, masks env values, and saves the base", async () => {
    await quickSetup();
    const started = (await projects.startBuild(cloud, USER, ORG, projectId)).project;
    assert.equal(started.state, "building");
    assert.deepEqual(started.build.steps.map((s) => s.name), ["Start the machine", "Clone", "Runtime", "Install", "Build web", "Test web", "Save the base"]);
    const id = started.build.id;
    const [run] = await runOf(id);
    assert.deepEqual([run.size, run.endedAt, run.machineId, Number(run.perHourCents)], ["4cpu-8gb", null, null, 10], "billed at the default size");
    const { providerId } = await buildRow(id);
    assert.equal(fake.held(providerId).files.length, 0, "a build's machine gets no files");

    const done = await until(id, (b) => b.status !== "building", "the build to end");
    assert.equal(done.status, "ready", JSON.stringify(done.steps, null, 1));
    assert.deepEqual(done.steps.map((s) => s.state), Array(7).fill("done"));
    const install = done.steps[3].log.join("\n");
    assert.match(install, /installing with ••••••••/);
    assert.ok(!JSON.stringify(done.steps).includes("tok-0123456789"), "no value in any log");
    assert.deepEqual(done.steps[5].log, ["tested"]);
    assert.equal(done.commit, head);
    assert.equal(done.snapshot, `wain-base-${id}`);
    assert.ok(fake.images.has(done.snapshot));
    assert.equal(fake.held(providerId), undefined, "the machine goes once its disk is saved");
    assert.ok((await runOf(id))[0].endedAt, "billing stops at the seal");
    const disk = rootOf(providerId);
    assert.ok(existsSync(join(disk, "home/wain/app/built.txt")), "the base holds the built checkout where tasks clone to");
    assert.ok(!existsSync(join(disk, "wain-base")), "the build's own folder, secrets with it, is gone before the save");
    assert.ok([...gh.tokens.values()].every((t) => t.revoked), "the clone token is revoked once used");
    const calls = fake.calls.filter((c) => c.id === providerId).map((c) => c.op);
    assert.ok(calls.indexOf("stop") < calls.indexOf("snapshot"), "saved at rest");

    const { project } = await projects.getProject(cloud, USER, ORG, projectId);
    assert.equal(project.state, "ready");
    assert.deepEqual([project.base.buildId, project.base.commit], [id, head]);
    assert.equal(project.build.at, null);
    const [list] = (await projects.listProjects(cloud, USER, ORG)).projects;
    assert.equal(list.state, "ready");
    assert.ok(list.builtAt);
    assert.equal(list.seconds, project.base.seconds, "the card says how long the base took");
    assert.deepEqual(counts("cloud_base_build").map((c) => c.outcome), ["passed"]);
  });

  test("an edit after the build puts the base out of date; tasks still start from it", async () => {
    await projects.saveProject(cloud, USER, ORG, projectId, { runtime: [{ tool: "node", version: "24" }] });
    const { project } = await projects.getProject(cloud, USER, ORG, projectId);
    assert.equal(project.state, "out_of_date");
    assert.ok(project.base);
    assert.equal(await projects.baseFor(ORG, REPO_ID), `wain-base-${project.base.buildId}`);
    await quickSetup();
  });

  test("a task of the repo starts from its base and is handed the project's env; a base gone starts it bare", async () => {
    const base = await projects.baseFor(ORG, REPO_ID);
    const started = await plane.startMachine(cloud, USER, SITE, { repo: REPO });
    assert.equal(started.machine.fromBase, true);
    const row = (await db.query(`select * from cloud_machine where id = $1`, [started.machine.id])).rows[0];
    assert.equal(fake.held(row.providerId).image, base);
    assert.equal(Number(row.repoId), REPO_ID);
    const { ROW } = await import("../src/lib/cloud/cloud.ts");
    const [r] = (await db.query(`select ${ROW} from cloud_machine where id = $1`, [row.id])).rows;
    const keys = await accounts.machineKeys(vault, r);
    assert.deepEqual(keys.project, { DATABASE_URL: "postgres://hidden-db", API_TOKEN: "tok-0123456789" });
    assert.deepEqual((await accounts.machineKeys(vault, { ...r, state: "paused" })).project, {}, "an asleep machine gets nothing");

    fake.images.delete(base);
    const bare = await plane.startMachine(cloud, USER, SITE, { repo: REPO });
    assert.equal(bare.machine.fromBase, false);
    const bareRow = (await db.query(`select "providerId" from cloud_machine where id = $1`, [bare.machine.id])).rows[0];
    assert.equal(fake.held(bareRow.providerId).image, PLAN.image);
    fake.images.add(base);
    await db.query(`delete from machine_run where "machineId" is not null and "organizationId" = $1`, [ORG]);
    await db.query(`delete from cloud_machine where "organizationId" = $1`, [ORG]);
  });

  test("a second build while one runs is refused; Cancel stops it and deletes its machine", async () => {
    await quickSetup("sleep 30");
    const { project } = await projects.startBuild(cloud, USER, ORG, projectId);
    const id = project.build.id;
    const on = await until(id, (b) => b.steps[3]?.state === "running", "install to run");
    await assert.rejects(projects.startBuild(cloud, MEMBER, ORG, projectId), refusal("no_push"), "only someone who can push builds");
    await assert.rejects(projects.startBuild(cloud, USER, ORG, projectId), refusal("build_running"));
    assert.equal((await db.query(`select count(*) from machine_run where "buildId" is not null and "endedAt" is null and "organizationId" = $1`, [ORG])).rows[0].count, "1");
    await assert.rejects(projects.cancelBuild(cloud, OUTSIDER, ORG, projectId), refusal("not_found"));
    await assert.rejects(projects.cancelBuild(cloud, MEMBER, ORG, projectId), refusal("no_push"));
    await assert.rejects(projects.removeProject(cloud, MEMBER, ORG, projectId), refusal("no_push"));
    const ownerPush = gh.users.get(OCTO).push;
    ownerPush.delete(REPO_ID);
    try {
      await assert.rejects(projects.cancelBuild(cloud, USER, ORG, projectId), refusal("no_push"), "a cached edit grant and the org owner role cannot authorize a cancel");
    } finally {
      ownerPush.add(REPO_ID);
    }
    assert.equal((await buildRow(id)).status, "building");
    assert.ok(fake.held(on.providerId));
    assert.equal((await runOf(id))[0].endedAt, null);
    const memberPush = gh.users.get(MONA).push;
    memberPush.add(REPO_ID);
    const { project: after } = await projects.cancelBuild(cloud, MEMBER, ORG, projectId).finally(() => memberPush.delete(REPO_ID));
    const b = await buildRow(id);
    assert.equal(b.status, "cancelled");
    assert.equal(b.steps[3].state, "stopped");
    assert.equal(fake.held(on.providerId), undefined);
    assert.ok((await runOf(id))[0].endedAt);
    assert.equal(after.state, "out_of_date", "a cancel shows what was there before");
    assert.equal(after.build.status, "cancelled");
    assert.equal(counts("cloud_base_build").at(-1).outcome, "cancelled");
  });

  test("a failing step fails the build with its log; tasks keep the last good base", async () => {
    const good = await projects.baseFor(ORG, REPO_ID);
    await quickSetup("echo boom >&2; exit 3");
    const { project } = await projects.startBuild(cloud, USER, ORG, projectId);
    const b = await until(project.build.id, (b) => b.status !== "building");
    assert.equal(b.status, "failed");
    await db.query("update cloud_base_build set reason = $2 where id = $1", [b.id, "private provider detail"]);
    const { project: full } = await projects.getProject(cloud, USER, ORG, projectId);
    const { project: restricted } = await projects.getProject(cloud, MEMBER, ORG, projectId);
    assert.ok(full.build.steps.some((step) => step.log.some((line) => line.includes("boom"))));
    assert.equal(full.build.reason, "private provider detail");
    assert.equal(restricted.canEdit, false);
    assert.equal(restricted.state, "failed");
    assert.equal(restricted.build.id, full.build.id);
    assert.equal(restricted.build.at, full.build.at);
    assert.equal(restricted.build.reason, null);
    assert.deepEqual(restricted.build.steps, full.build.steps.map((step) => ({ ...step, log: [] })));
    const ownerPush = gh.users.get(OCTO).push;
    ownerPush.delete(REPO_ID);
    try {
      const { project: revoked } = await projects.getProject(cloud, USER, ORG, projectId);
      assert.equal(revoked.canEdit, false);
      assert.equal(revoked.state, "failed");
      assert.equal(revoked.build.reason, null);
      assert.deepEqual(revoked.build.steps, restricted.build.steps);
    } finally {
      ownerPush.add(REPO_ID);
    }
    assert.deepEqual(b.steps.map((s) => s.state), ["done", "done", "done", "failed", "waiting", "waiting", "waiting"]);
    assert.deepEqual(b.steps[3].log, ["boom", "Exited with code 3."]);
    const { project: p } = await projects.getProject(cloud, USER, ORG, projectId);
    assert.deepEqual([p.state, p.build.at, p.build.steps[p.build.at].name], ["failed", 3, "Install"]);
    assert.equal(await projects.baseFor(ORG, REPO_ID), good);
    assert.equal((await projects.listProjects(cloud, USER, ORG)).projects[0].step.name, "Install");
    assert.deepEqual(counts("cloud_base_build").at(-1), { outcome: "failed", step: "install", seconds: counts("cloud_base_build").at(-1).seconds, source: "site", $process_person_profile: false });
  });

  /// A curl that answers the release lists, records each URL it is asked for,
  /// and answers any other with `download`, a line of shell that may write `$out`.
  const fakeCurl = (download) => `#!/bin/sh
out=
while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift ;; *) url=$1 ;; esac; shift; done
echo "$url" >>"$HOME/curl.log"
case "$url" in
  */index.json) echo '[{"version":"v99.1.0"}]' ;;
  *mode=json*) echo '[{"version":"go1.99.0","stable":true}]' ;;
  *) ${download} ;;
esac
`;

  test("the runtime step fetches the Node.js or Go the setup names, built for the machine's arch", async () => {
    bins.curl = fakeCurl("exit 22");
    const arch = { x64: "amd64", arm64: "arm64" }[process.arch];
    try {
      for (const [tool, version, url] of [
        ["node", "99", `https://nodejs.org/dist/v99.1.0/node-v99.1.0-linux-${arch === "amd64" ? "x64" : arch}.tar.xz`],
        ["go", "1.99", `https://go.dev/dl/go1.99.0.linux-${arch}.tar.gz`],
      ]) {
        await projects.saveProject(cloud, USER, ORG, projectId, { runtime: [{ tool, version }] });
        const { project } = await projects.startBuild(cloud, USER, ORG, projectId);
        const b = await until(project.build.id, (b) => b.status !== "building");
        assert.deepEqual([b.status, b.steps[2].name, b.steps[2].state], ["failed", "Runtime", "failed"]);
        const log = readFileSync(join(rootOf((await buildRow(project.build.id)).providerId), "home/curl.log"), "utf8").trim().split("\n");
        assert.equal(log.at(-1), url, tool);
      }
    } finally {
      bins = {};
    }
  });

  test("a download that arrives is unpacked into the Node.js or Go the setup names", async () => {
    const arch = { x64: "amd64", arm64: "arm64" }[process.arch];
    const nodeDir = `node-v99.1.0-linux-${arch === "amd64" ? "x64" : arch}`;
    const src = join(tmp, "releases");
    for (const [path, says] of [[`${nodeDir}/bin/node`, "v99.1.0"], ["go/bin/go", `go version go1.99.0 linux/${arch}`], ["go/bin/gofmt", ""]]) {
      mkdirSync(join(src, path, ".."), { recursive: true });
      writeFileSync(join(src, path), `#!/bin/sh\necho "${says}"\n`);
      chmodSync(join(src, path), 0o755);
    }
    const nodeTar = join(tmp, "node.tar.xz");
    const goTar = join(tmp, "go.tar.gz");
    for (const [flags, file, dir] of [["-cJf", nodeTar, nodeDir], ["-czf", goTar, "go"]]) {
      assert.equal(spawnSync("tar", [flags, file, "-C", src, dir]).status, 0);
    }
    bins.curl = fakeCurl(`case "$url" in *.tar.xz) cp '${nodeTar}' "$out" ;; *) cp '${goTar}' "$out" ;; esac`);
    try {
      for (const [tool, version, says] of [["node", "99", "Node.js v99.1.0"], ["go", "1.99", `go version go1.99.0 linux/${arch}`]]) {
        await projects.saveProject(cloud, USER, ORG, projectId, { runtime: [{ tool, version }] });
        const { project } = await projects.startBuild(cloud, USER, ORG, projectId);
        const b = await until(project.build.id, (b) => b.status !== "building");
        assert.deepEqual([b.steps[2].name, b.steps[2].state, b.steps[2].log.at(-1)], ["Runtime", "done", says], tool);
      }
    } finally {
      bins = {};
    }
  });

  test("a download that comes back empty fails the runtime step, whatever tar the machine has", async () => {
    // An empty 200 for every download, and a tar that takes an empty archive
    // as success the way macOS's bsdtar does, so GNU tar can't fail it for us.
    bins.curl = fakeCurl('if [ -n "$out" ]; then : >"$out"; fi');
    bins.tar = `#!/bin/sh\necho "$@" >>"$HOME/tar.log"\n`;
    const arch = { x64: "amd64", arm64: "arm64" }[process.arch];
    try {
      for (const [tool, version, url] of [
        ["node", "99", `https://nodejs.org/dist/v99.1.0/node-v99.1.0-linux-${arch === "amd64" ? "x64" : arch}.tar.xz`],
        ["go", "1.99", `https://go.dev/dl/go1.99.0.linux-${arch}.tar.gz`],
        ["bun", "9.9.9", "https://bun.sh/install"],
        ["uv", "9.9.9", "https://astral.sh/uv/9.9.9/install.sh"],
      ]) {
        await projects.saveProject(cloud, USER, ORG, projectId, { runtime: [{ tool, version }] });
        const { project } = await projects.startBuild(cloud, USER, ORG, projectId);
        const b = await until(project.build.id, (b) => b.status !== "building");
        assert.deepEqual([b.status, b.steps[2].name, b.steps[2].state], ["failed", "Runtime", "failed"], tool);
        assert.ok(b.steps[2].log.includes(`Got an empty download from ${url}.`), `${tool}: ${b.steps[2].log.join(" | ")}`);
        const home = join(rootOf((await buildRow(project.build.id)).providerId), "home");
        assert.equal(existsSync(join(home, "tar.log")), false, `${tool}: tar never sees it`);
      }
    } finally {
      bins = {};
    }
  });

  test("an audit finding outside the checkout fails the save; one inside it doesn't", async () => {
    await quickSetup();
    findings = (home) => [`${home}/wain/app/.env.example`];
    let { project } = await projects.startBuild(cloud, USER, ORG, projectId);
    assert.equal((await until(project.build.id, (b) => b.status !== "building")).status, "ready");
    findings = (home) => [`${home}/.ssh/id_rsa`];
    ({ project } = await projects.startBuild(cloud, USER, ORG, projectId));
    const b = await until(project.build.id, (b) => b.status !== "building");
    assert.equal(b.status, "failed");
    assert.equal(b.steps.at(-1).state, "failed");
    assert.ok(b.steps.at(-1).log.some((l) => l.includes(".ssh/id_rsa")));
  });

  test("a rebuild's base replaces the last, whose snapshot goes", async () => {
    const old = await projects.baseFor(ORG, REPO_ID);
    findings = () => [];
    const { project } = await projects.startBuild(cloud, USER, ORG, projectId);
    await until(project.build.id, (b) => b.status !== "building");
    const now = await projects.baseFor(ORG, REPO_ID);
    assert.notEqual(now, old);
    assert.ok(!fake.images.has(old));
    assert.equal((await db.query(`select count(*) from cloud_base_build where "projectId" = $1 and snapshot is not null`, [projectId])).rows[0].count, "1");
  });

  test("a build with no progress for an hour fails; one at $0 stops and stays stopped", async () => {
    await quickSetup("sleep 30");
    let { project } = await projects.startBuild(cloud, USER, ORG, projectId);
    let id = project.build.id;
    await until(id, (b) => b.steps[3]?.state === "running", "install to run");
    await db.query(`update cloud_base_build set "progressAt" = now() - interval '61 minutes' where id = $1`, [id]);
    await bases.advanceBuild(cloud, id);
    let b = await buildRow(id);
    assert.deepEqual([b.status, b.reason], ["failed", "No progress for an hour, so the build stopped."]);
    assert.equal(counts("cloud_base_build").at(-1).step, "timeout");

    ({ project } = await projects.startBuild(cloud, USER, ORG, projectId));
    id = project.build.id;
    await until(id, (b) => b.steps[3]?.state === "running", "install to run");
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 0 });
    await bases.advanceBuilds(cloud);
    b = await buildRow(id);
    assert.deepEqual([b.status, b.reason], ["stopped", "Stopped: Plorigo is out of Cloud time."]);
    assert.equal(fake.held(b.providerId), undefined);
    assert.ok((await runOf(id))[0].endedAt);
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 2000 });
    await bases.advanceBuilds(cloud);
    assert.equal((await buildRow(id)).status, "stopped", "time back doesn't restart it");
    assert.equal((await projects.getProject(cloud, USER, ORG, projectId)).project.state, "stopped");
    await assert.rejects(
      (async () => {
        standings.set(ORG, { plan: "plus", trial: false, leftCents: 0 });
        await projects.startBuild(cloud, USER, ORG, projectId);
      })(),
      refusal("out_of_time"),
    );
  });

  test("a build takes one of the org's awake slots, and a full cap refuses Build base", async () => {
    standings.set(ORG, { plan: "free", trial: true, leftCents: 500 });
    for (let i = 0; i < 3; i++) {
      await db.query(
        `insert into machine_run (id, "organizationId", "userId", "buildId", size, "startedAt", "lastSeenAt", "perHourCents") values ($1, $2, $3, $4, '4cpu-8gb', now(), now(), 10)`,
        [crypto.randomUUID(), ORG, USER, crypto.randomUUID()],
      );
    }
    await assert.rejects(projects.startBuild(cloud, USER, ORG, projectId), refusal("machine_cap"));
    assert.equal((await db.query(`select count(*) from cloud_base_build where "projectId" = $1 and status = 'building'`, [projectId])).rows[0].count, "0");
    await db.query(`delete from machine_run where "organizationId" = $1 and "endedAt" is null`, [ORG]);
  });

  test("the no-base notice reads, for each org holding the repo's owner, its project and whether it has a base", async () => {
    const seen = await projects.repoProjects(USER, REPO);
    assert.equal(seen.canPush, undefined);
    assert.equal((await projects.repoProjects(USER, REPO, true)).canPush, true);
    assert.deepEqual(seen.orgs, [{ id: ORG, name: "Plorigo", project: { id: projectId, state: "stopped", hasBase: true } }]);
    const writer = gh.users.get(OCTO);
    writer.push.delete(REPO_ID);
    try {
      const refused = await projects.repoProjects(USER, REPO, true);
      assert.equal(refused.canPush, false);
      assert.deepEqual(refused.orgs, seen.orgs);
      assert.equal((await projects.getProject(cloud, USER, ORG, projectId)).project.canEdit, false);
    } finally {
      writer.push.add(REPO_ID);
    }
    assert.equal((await projects.repoProjects(USER, REPO, true)).canPush, true);
    assert.equal((await projects.getProject(cloud, USER, ORG, projectId)).project.canEdit, true);
    const fresh = await projects.repoProjects(USER, `${OWNER}/empty`);
    assert.deepEqual(fresh.orgs, [{ id: ORG, name: "Plorigo", project: null }]);
    assert.deepEqual((await projects.repoProjects(OUTSIDER, REPO)).orgs, []);
    assert.deepEqual((await projects.repoProjects(USER, "nobody/here")).orgs, []);
    await assert.rejects(projects.repoProjects(USER, "../x"), refusal("invalid_repo"));
  });

  test("a task's first start on a repo adds its project, read in the background", async () => {
    const later = [];
    const withLater = { ...cloud, later: (work) => later.push(work()) };
    const started = await plane.startMachine(withLater, USER, SITE, { repo: `${OWNER}/empty` });
    assert.equal(started.machine.fromBase, false);
    const [row] = (await db.query(`select id, detected from cloud_project where "organizationId" = $1 and "repoId" = $2`, [ORG, REPO2_ID])).rows;
    assert.deepEqual(row.detected, ["env", "runtime", "install", "apps"]);
    await Promise.all(later);
    assert.equal(counts("cloud_project_added").at(-1).via, "task");
    await projects.removeProject(cloud, USER, ORG, row.id);
    await db.query(`delete from machine_run where "machineId" is not null and "organizationId" = $1`, [ORG]);
    await db.query(`delete from cloud_machine where "organizationId" = $1`, [ORG]);
  });

  test("Remove project deletes its setup, activity and every base", async () => {
    const snapshots = (await db.query(`select snapshot from cloud_base_build where "projectId" = $1 and snapshot is not null`, [projectId])).rows;
    assert.ok(snapshots.length);
    await assert.rejects(projects.removeProject(cloud, OUTSIDER, ORG, projectId), refusal("not_found"));
    await projects.removeProject(cloud, MEMBER, ORG, projectId);
    assert.equal(await projectRow(projectId), undefined);
    for (const { snapshot } of snapshots) assert.ok(!fake.images.has(snapshot));
    assert.equal((await db.query(`select count(*) from cloud_project_activity where "projectId" = $1`, [projectId])).rows[0].count, "0");
    assert.equal(await projects.baseFor(ORG, REPO_ID), null);
  });

  test("removing an active project blocks a replacement build through provider cleanup", { timeout: 10_000 }, async () => {
    const { project } = await projects.addProject(cloud, USER, ORG, { repo: REPO });
    const { project: running } = await projects.startBuild(cloud, USER, ORG, project.id);
    const build = await buildRow(running.build.id);
    assert.ok(build.providerId);
    const deleting = Promise.withResolvers();
    const release = Promise.withResolvers();
    const provider = {
      ...fake.provider,
      async delete(machine) {
        deleting.resolve();
        await release.promise;
        await fake.provider.delete(machine);
      },
    };
    const removal = projects.removeProject({ ...cloud, provider }, USER, ORG, project.id);
    let replacement;
    try {
      await Promise.race([deleting.promise, removal.then(() => assert.fail("removal skipped the machine delete"))]);
      assert.equal((await buildRow(build.id)).status, "cancelled");
      replacement = projects.startBuild(cloud, USER, ORG, project.id).then(
        () => ({ started: true }),
        (error) => ({ error }),
      );
      const waitForStart = async () => {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const { rows } = await db.query(
            `select 1 from pg_locks where locktype = 'advisory' and not granted
              and objid::bigint = (hashtext($1)::bigint & 4294967295)`,
            [`wain-base-project:${project.id}`],
          );
          if (rows.length) return;
          await sleep(20);
        }
        assert.fail("replacement did not wait for the removal lock");
      };
      await Promise.race([waitForStart(), replacement.then(() => assert.fail("replacement finished during removal"))]);
    } finally {
      release.resolve();
      await removal;
      if (replacement) assert.equal((await replacement).error?.code, "not_found");
    }
    assert.equal(await projectRow(project.id), undefined);
    assert.equal(fake.held(build.providerId), undefined);
    assert.ok((await runOf(build.id))[0].endedAt);
    assert.equal((await db.query(`select count(*) from machine_run where "organizationId" = $1 and "endedAt" is null`, [ORG])).rows[0].count, "0");
  });
});
