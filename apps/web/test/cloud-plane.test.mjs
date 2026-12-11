import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import { instaboxProvider } from "../src/lib/cloud/instabox.ts";
import { fakeGitHub } from "./fake-github.mjs";
import { openInstabox } from "./fake-instabox.mjs";

/// Wain Cloud's control plane against the fake provider, a fake billing, a
/// fake GitHub and a real Postgres: a task's machine through start, idle,
/// pause, wake, save a day later and restore, metered all the way. Needs a throwaway database,
/// which it migrates and writes to:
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

const DB = process.env.WAIN_TEST_DATABASE_URL;
const local = DB && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(DB).hostname);
const skip = !DB ? "set WAIN_TEST_DATABASE_URL to a throwaway Postgres" : !local && "WAIN_TEST_DATABASE_URL is not local";

const SECRET = "cloud-secret";
const hmac = (what) => createHmac("sha256", SECRET).update(what).digest("hex");
const PLAN = { image: "wain-cloud", port: 7417, idleSeconds: 900 };
const SITE = "http://site";
const APP_ID = "4242";

describe("cloud plane", { skip }, () => {
  const tag = randomBytes(4).toString("hex");
  const USER = `cp-${tag}`;
  const OTHER_USER = `cq-${tag}`;
  const ORG = `cporg-${tag}`;
  const ORG2 = `cporg2-${tag}`;
  const OWNER = `Owner-${tag}`;
  const REPO = `${OWNER}/app`;
  // GitHub's ids: the repo owner's account and its app install, the repo, and
  // the two users' own accounts, one who can push and one who can't.
  const [OWNER_ID, INSTALL, REPO_ID, OCTO, MONA] = [9_100_001, 9_100_002, 9_100_003, 9_100_004, 9_100_005];
  let db, gh, plane, state, meter, cloudMod, github, fakeProvider, ProviderError, fake, cloud;
  const standings = new Map();
  const billing = { standing: async (org) => standings.get(org) ?? null };

  before(async () => {
    process.env.DATABASE_URL = DB;
    const migrate = spawnSync("node_modules/.bin/auth", ["migrate", "--config", "src/lib/auth.ts", "-y"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, DATABASE_URL: DB, BETTER_AUTH_SECRET: "cloud-plane-secret-cloud-plane-secret" },
      encoding: "utf8",
    });
    assert.equal(migrate.status, 0, migrate.stdout + migrate.stderr);
    // `pnpm db:migrate`'s second half: a fresh database's declared defaults.
    const defaults = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "scripts/column-defaults.mts"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, DATABASE_URL: DB, BETTER_AUTH_SECRET: "cloud-plane-secret-cloud-plane-secret" },
      encoding: "utf8",
    });
    assert.equal(defaults.status, 0, defaults.stdout + defaults.stderr);
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    gh = await fakeGitHub({ appId: APP_ID, publicKey: publicKey.export({ type: "spki", format: "pem" }) });
    gh.installations.set(INSTALL, { account: { id: OWNER_ID, login: OWNER, type: "Organization" }, selection: "all" });
    gh.repos.set(REPO_ID, { name: REPO, installation: INSTALL });
    gh.users.set(OCTO, { login: `octo-${tag}`, push: new Set([REPO_ID]), admin: new Set() });
    gh.users.set(MONA, { login: `mona-${tag}`, push: new Set(), admin: new Set() });
    Object.assign(process.env, {
      WAIN_GITHUB_API_URL: gh.url,
      GITHUB_APP_ID: APP_ID,
      GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    plane = await import("../src/lib/cloud/machines.ts");
    state = await import("../src/lib/cloud/state.ts");
    meter = await import("../src/lib/cloud/meter.ts");
    cloudMod = await import("../src/lib/cloud/cloud.ts");
    ({ fakeProvider } = await import("../src/lib/cloud/fake.ts"));
    ({ ProviderError } = await import("../src/lib/cloud/provider.ts"));
    github = await import("../src/lib/cloud/github.ts");
    db = new pg.Client({ connectionString: DB });
    await db.connect();
    for (const id of [USER, OTHER_USER]) {
      await db.query(`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, 'T', $2, true, now(), now())`, [
        id,
        `${id}@example.com`,
      ]);
    }
    for (const [user, githubId] of [[USER, OCTO], [OTHER_USER, MONA]]) {
      await db.query(`insert into "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") values ($1, $2, 'github', $3, now(), now())`, [
        `${user}-gh`,
        String(githubId),
        user,
      ]);
    }
    for (const [org, name] of [[ORG, "Plorigo"], [ORG2, "Side Projects"]]) {
      await db.query(`insert into organization (id, name, slug, "createdAt") values ($1, $2, $1, now())`, [org, name]);
    }
    await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, 'owner', now())`, [`${ORG}-m`, ORG, USER]);
    await db.query(`insert into org_github_account (id, "organizationId", "githubAccountId", login, "verifiedAt", "createdAt") values ($1, $2, ${OWNER_ID}, $3, now(), now())`, [
      `${ORG}-gh`,
      ORG,
      OWNER.toLowerCase(),
    ]);
  });

  after(async () => {
    for (const t of ["machine_run", "cloud_machine"]) await db?.query(`delete from ${t} where "organizationId" in ($1, $2)`, [ORG, ORG2]);
    await db?.query(`delete from organization where id in ($1, $2)`, [ORG, ORG2]);
    for (const id of [USER, OTHER_USER]) {
      await db?.query(`delete from "account" where "userId" = $1`, [id]);
      await db?.query(`delete from "user" where id = $1`, [id]);
    }
    await db?.end();
    await gh?.close();
    const { pool } = await import("../src/lib/db.ts");
    await pool.end();
  });

  beforeEach(async () => {
    fake = fakeProvider(PLAN);
    cloud = { provider: fake.provider, secret: SECRET, billing };
    standings.clear();
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 2000 });
    await db.query(`delete from machine_run where "organizationId" in ($1, $2)`, [ORG, ORG2]);
    await db.query(`delete from cloud_machine where "organizationId" in ($1, $2)`, [ORG, ORG2]);
  });

  const row = async (id) => (await db.query(`select * from cloud_machine where id = $1`, [id])).rows[0];
  const runs = async (id) => (await db.query(`select * from machine_run where "machineId" = $1 order by "startedAt"`, [id])).rows;
  const count = async (table) => Number((await db.query(`select count(*) from ${table} where "organizationId" = $1`, [ORG])).rows[0].count);
  const beat = (providerId, id, body) =>
    cloudMod.machineRoute(() => cloud, cloudMod.heartbeat)(
      new Request("http://x/api/cloud/heartbeat", {
        method: "POST",
        headers: { Authorization: `Bearer ${hmac(`machine:${id}`)}` },
        body: JSON.stringify({ sandbox: providerId, ...body }),
      }),
    );
  async function snapshotChallenge(providerId, id, echo = { snapshotWake: "request" }) {
    const response = await beat(providerId, id, { busy: true, ...echo });
    assert.equal(response.status, 200);
    const { snapshotWake, snapshotWakeUrl } = await response.json();
    assert.equal(typeof snapshotWake, "string");
    assert.equal(snapshotWakeUrl, fake.held(providerId).url);
    return { snapshotWake, snapshotWakeUrl };
  }
  async function confirmSnapshotWake(providerId, id) {
    const proof = await snapshotChallenge(providerId, id);
    assert.equal((await beat(providerId, id, { busy: true, ...proof })).status, 204);
  }
  const idleFor = (seconds) => ({ busy: false, idle: { idle: true, idleSeconds: seconds } });
  const start = (body = {}, user = USER) => plane.startMachine(cloud, user, SITE, { repo: REPO, ...body });
  const fileOf = (providerId, path) => fake.held(providerId).files.find((f) => f.path === path)?.content;
  /// Starts a machine and has the provider say it runs.
  async function running(body) {
    const { machine } = await start(body);
    const p = (await row(machine.id)).providerId;
    fake.set(p, "running");
    return { id: machine.id, p };
  }

  test("a start writes the machine's own token and secret, opens a run at its size's rate, and lists it", async () => {
    const { machine } = await start({ size: "2cpu-4gb", task: "Fix it" });
    assert.equal(machine.token, hmac(`serve-token:${machine.id}`));
    const r = await row(machine.id);
    assert.deepEqual([r.state, r.size, r.slug, r.title], ["awake", "2cpu-4gb", REPO, "Fix it"]);
    assert.deepEqual(fake.held(r.providerId).spec, { vcpus: 2, memMiB: 4096 });
    assert.equal(fake.held(r.providerId).image, "wain-cloud");
    assert.deepEqual(
      fake.held(r.providerId).files.map((f) => f.path),
      [".wain/serve-token", ".wain/cloud.json"],
    );
    assert.equal(fileOf(r.providerId, ".wain/serve-token"), machine.token);
    const json = JSON.parse(fileOf(r.providerId, ".wain/cloud.json"));
    assert.deepEqual([json.url, json.secret, json.kind], [`${SITE}/api/cloud`, hmac(`machine:${machine.id}`), "task"]);
    assert.deepEqual(json.github.author, { name: `octo-${tag}`, email: `${OCTO}+octo-${tag}@users.noreply.github.com` });
    const grant = github.readGrant(json.github.grant, github.grantKey(SECRET));
    assert.deepEqual([grant.u, grant.g, grant.r, grant.s], [USER, OCTO, REPO_ID, REPO]);
    assert.equal((await fake.provider.tagged(grant.n))?.id, r.providerId, "the grant's tag finds this machine");
    const [run] = await runs(machine.id);
    assert.deepEqual([run.perHourCents, run.size, run.endedAt, run.userId], [5, "2cpu-4gb", null, USER]);
    const [listed] = (await plane.listMachines(cloud, USER)).machines;
    assert.deepEqual([listed.id, listed.repo, listed.size, listed.phase, listed.state, listed.token], [machine.id, REPO, "2cpu-4gb", "awake", "starting", machine.token]);
    assert.deepEqual((await plane.listMachines(cloud, OTHER_USER)).machines, []);
  });

  test("a start says how its agent signs in: on the machine, or with the user's key, which the machine never gets on disk", async () => {
    const { vaultFrom } = await import("../src/lib/cloud/vault.ts");
    const accounts = await import("../src/lib/cloud/accounts.ts");
    const vault = vaultFrom(randomBytes(32).toString("base64"));
    try {
      const first = await start({ agent: "claude_code" });
      assert.deepEqual(first.signIn, {
        agent: "claude_code",
        provider: "anthropic",
        way: "machine",
        message: "You'll sign in to Claude on this machine.",
      });
      const key = `sk-ant-api03-${randomBytes(30).toString("base64url")}`;
      await accounts.saveKey(vault, USER, "anthropic", { key });
      const second = await start({ agent: "claude_code" });
      assert.deepEqual(second.signIn, { agent: "claude_code", provider: "anthropic", way: "key" });
      const files = fake.held((await row(second.machine.id)).providerId).files;
      assert.ok(!JSON.stringify(files).includes(key), "the key rides no file the machine is made with");
      assert.equal((await start({ agent: "pi" })).signIn, null);
      assert.equal((await start()).signIn, null);
    } finally {
      await db.query(`delete from agent_key where "userId" = $1`, [USER]);
    }
  });

  test("the default size is 4 vCPU · 8 GB at 10 cents an hour", async () => {
    const { machine } = await start();
    assert.equal((await row(machine.id)).size, "4cpu-8gb");
    assert.equal((await runs(machine.id))[0].perHourCents, 10);
  });

  test("each refusal says why in one line and leaves no row and no run", async () => {
    await assert.rejects(start({ repo: "stranger/app" }), { code: "no_org", message: "Connect stranger's GitHub to use Cloud." });
    await assert.rejects(start({}, OTHER_USER), { code: "no_org" });
    await assert.rejects(start({ repo: "not a repo" }), { code: "invalid_repo" });
    await assert.rejects(start({ size: "16cpu-32gb" }), { code: "invalid_size" });
    standings.delete(ORG);
    await assert.rejects(start(), { status: 402, code: "no_plan", message: "Plorigo has no Cloud plan or credit." });
    standings.set(ORG, { plan: "free", trial: false, leftCents: 500 });
    await assert.rejects(start({ size: "8cpu-16gb" }), { status: 403, code: "size_not_in_plan", message: "8 vCPU · 16 GB machines need Plus or Pro." });
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 0 });
    await assert.rejects(start(), { status: 402, code: "out_of_time", message: "Plorigo is out of Cloud time." });
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 100 });
    fake.offer([{ vcpus: 4, memMiB: 8192 }]);
    await assert.rejects(start({ size: "2cpu-4gb" }), { status: 409, code: "size_unavailable" });
    assert.equal(fake.calls.filter((c) => c.op === "create").length, 0);
    assert.equal(await count("cloud_machine"), 0);
    assert.equal(await count("machine_run"), 0);
  });

  test("a renamed GitHub owner still finds its org, by account id", async () => {
    const renamed = `Renamed-${tag}`;
    gh.installations.get(INSTALL).account.login = renamed;
    gh.repos.get(REPO_ID).name = `${renamed}/app`;
    try {
      const { machine } = await start({ repo: `${renamed}/app` });
      assert.equal((await row(machine.id)).organizationId, ORG);
    } finally {
      gh.installations.get(INSTALL).account.login = OWNER;
      gh.repos.get(REPO_ID).name = REPO;
    }
  });

  test("a repo moved off a connected owner asks for its new owner, and starts by its old name once that one is held (#339)", async () => {
    const home = `NewHome-${tag}`;
    const [HOME_ID, HOME_INSTALL, MOVED_ID] = [9_100_011, 9_100_012, 9_100_013];
    // Moved and renamed. The checkout's remote still gives the old name, which the app sends in lower case.
    const old = `${OWNER}/platform`.toLowerCase();
    gh.repos.set(MOVED_ID, { name: `${home}/platform-one`, installation: HOME_INSTALL });
    gh.moved.set(old, MOVED_ID);
    gh.users.get(OCTO).push.add(MOVED_ID);
    const repoState = async () => (await state.cloudState(cloud, USER, old)).repo;
    try {
      const moved = "platform moved to another GitHub owner that Wain Cloud can't reach yet. Connect that owner's GitHub to use Cloud.";
      assert.deepEqual((await repoState()).refused, { code: "no_org", message: moved });
      await assert.rejects(start({ repo: old }), { code: "no_org", message: moved });

      gh.installations.set(HOME_INSTALL, { account: { id: HOME_ID, login: home, type: "Organization" }, selection: "all" });
      const connect = `Connect ${home}'s GitHub to use Cloud.`;
      assert.deepEqual((await repoState()).refused, { code: "no_org", message: connect });
      await assert.rejects(start({ repo: old }), { code: "no_org", message: connect });

      await db.query(`insert into org_github_account (id, "organizationId", "githubAccountId", login, "verifiedAt", "createdAt") values ($1, $2, ${HOME_ID}, $3, now(), now())`, [
        `${ORG}-home`,
        ORG,
        home,
      ]);
      const held = await repoState();
      assert.deepEqual([held.orgIds, held.owner, held.refused], [[ORG], home, null]);
      const { machine } = await start({ repo: old });
      assert.equal((await row(machine.id)).organizationId, ORG);
    } finally {
      await db.query(`delete from org_github_account where id = $1`, [`${ORG}-home`]);
      gh.installations.delete(HOME_INSTALL);
      gh.moved.delete(old);
      gh.repos.delete(MOVED_ID);
      gh.users.get(OCTO).push.delete(MOVED_ID);
    }
  });

  test("a repo a connected owner's install doesn't reach names what's missing, never connecting that owner again (#339)", async () => {
    const LEFT_ID = 9_100_021;
    const refused = async (repo) => (await state.cloudState(cloud, USER, repo)).repo.refused;
    // The install takes every repo, so a name it doesn't know isn't there.
    assert.deepEqual(await refused(`${OWNER}/gone`.toLowerCase()), { code: "no_org", message: `${OWNER} has no repository called gone on GitHub.` });
    gh.installations.get(INSTALL).selection = "selected";
    // Public, which any token reads: only a token on the repo itself shows the install leaves it out.
    gh.repos.set(LEFT_ID, { name: `${OWNER}/left`, installation: INSTALL, unpicked: true, public: true });
    gh.users.get(OCTO).push.add(LEFT_ID);
    try {
      const leftOut = (name) => `The Wain GitHub App on ${OWNER} doesn't include ${name}. Add it to the app's repositories on GitHub.`;
      assert.deepEqual(await refused(`${OWNER}/gone`), { code: "no_org", message: leftOut("gone") });
      // Where GitHub still answers the owner's install for a repo it leaves out, the start says the same.
      await assert.rejects(start({ repo: `${OWNER}/left` }), { reason: "not_installed", message: leftOut("left") });
      assert.equal(await count("cloud_machine"), 0);
    } finally {
      gh.installations.get(INSTALL).selection = "all";
      gh.repos.delete(LEFT_ID);
      gh.users.get(OCTO).push.delete(LEFT_ID);
    }
  });

  test("a member who can't push to the repo is refused before anything is written", async () => {
    await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, 'member', now())`, [`${ORG}-m3`, ORG, OTHER_USER]);
    try {
      await assert.rejects(start({}, OTHER_USER), { reason: "no_push", message: `mona-${tag} can't push to ${REPO}.` });
      assert.equal(fake.calls.filter((c) => c.op === "create").length, 0);
      assert.equal(await count("cloud_machine"), 0);
      assert.equal(await count("machine_run"), 0);
    } finally {
      await db.query(`delete from member where id = $1`, [`${ORG}-m3`]);
    }
  });

  test("a repo two of the user's orgs hold asks which pays, then starts on the one named", async () => {
    await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, 'member', now())`, [`${ORG2}-m`, ORG2, USER]);
    await db.query(`insert into org_github_account (id, "organizationId", "githubAccountId", login, "verifiedAt", "createdAt") values ($1, $2, ${OWNER_ID}, $3, now(), now())`, [
      `${ORG2}-gh`,
      ORG2,
      OWNER.toLowerCase(),
    ]);
    try {
      await assert.rejects(start(), (e) => {
        assert.equal(e.code, "choose_org");
        assert.deepEqual(e.details.orgs, [{ id: ORG, name: "Plorigo" }, { id: ORG2, name: "Side Projects" }]);
        return true;
      });
      standings.set(ORG2, { plan: "pro", trial: false, leftCents: 100 });
      const { machine } = await start({ org: ORG2 });
      assert.equal((await row(machine.id)).organizationId, ORG2);
      await assert.rejects(start({ org: "someone-else" }), { code: "choose_org" });
    } finally {
      await db.query(`delete from machine_run where "organizationId" = $1`, [ORG2]);
      await db.query(`delete from cloud_machine where "organizationId" = $1`, [ORG2]);
      await db.query(`delete from org_github_account where id = $1`, [`${ORG2}-gh`]);
      await db.query(`delete from member where id = $1`, [`${ORG2}-m`]);
    }
  });

  test("busy or briefly idle keeps it awake; ten idle minutes pauses it and ends the run", async () => {
    const { id, p } = await running();
    assert.equal((await beat(p, id, { busy: true, idle: { idle: false, idleSeconds: 0 } })).status, 204);
    assert.equal((await beat(p, id, idleFor(120))).status, 204);
    assert.equal(fake.held(p).awake, 2);
    assert.equal((await beat(p, "wrong", { busy: true })).status, 401);
    assert.equal((await beat(p, id, { idle: {} })).status, 400);

    assert.equal((await beat(p, id, idleFor(600))).status, 204);
    const r = await row(id);
    assert.deepEqual([r.state, r.pausedFor, r.resumeTurn], ["paused", "idle", false]);
    assert.equal(fake.held(p).state, "stopping");
    assert.notEqual((await runs(id))[0].endedAt, null);
    const [listed] = (await plane.listMachines(cloud, USER)).machines;
    assert.deepEqual([listed.state, listed.phase, listed.pausedFor], ["stopped", "paused", "idle"]);
  });

  test("manual pause bills through confirmation and wakes the same provider machine", async () => {
    const { id, p } = await running();
    const requestId = randomUUID();
    const pause = (status = false) => cloudMod.machineRoute(() => cloud, cloudMod.manualPause)(
      new Request("http://x/api/cloud/pause", {
        method: "POST",
        headers: { Authorization: `Bearer ${hmac(`machine:${id}`)}` },
        body: JSON.stringify({ sandbox: p, id: requestId, status }),
      }),
    );
    await db.query(`update machine_run set "startedAt" = now() - interval '18 minutes' where "machineId" = $1`, [id]);
    assert.deepEqual(await (await pause()).json(), { status: "pausing" });
    assert.equal((await runs(id))[0].endedAt, null);
    assert.equal((await row(id)).state, "awake");
    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "pause_pending" });
    await beat(p, id, idleFor(900));
    assert.equal((await row(id)).pausedFor, "manual_pending");
    assert.equal((await runs(id))[0].endedAt, null);
    fake.set(p, "stopped");
    const [listed] = (await plane.listMachines(cloud, USER)).machines;
    assert.equal(listed.phase, "paused");
    assert.equal(listed.pausedFor, "manual");
    assert.equal((await row(id)).providerId, p);
    assert.deepEqual(await (await pause(true)).json(), { status: "paused" });
    const [closed] = await runs(id);
    assert.ok(closed.endedAt);
    const fixed = meter.spent([closed], 0, Date.now());
    assert.deepEqual(meter.spent([closed], 0, Date.now() + 3600_000), fixed);
    const { machine } = await plane.resumeMachine(cloud, USER, id, SITE);
    assert.equal(machine.id, id);
    assert.equal((await row(id)).providerId, p);
    assert.equal((await runs(id)).length, 2);
    assert.deepEqual(await (await pause()).json(), { status: "resumed" });
    assert.equal((await runs(id))[1].endedAt, null);
  });

  test("an unconfirmed manual pause keeps the run open and can be retried", async () => {
    const { id, p } = await running();
    const request = { id: randomUUID() };
    const pause = async (body = request) => cloudMod.manualPause(cloud, await row(id), body);
    await pause();
    fake.set(p, "running");
    await db.query(`update cloud_machine set "updatedAt" = now() - interval '2 minutes' where id = $1`, [id]);
    assert.deepEqual(await (await pause({ ...request, status: true })).json(), { status: "failed" });
    assert.equal((await runs(id))[0].endedAt, null);
    assert.deepEqual(await (await pause()).json(), { status: "pausing" });
    assert.equal(fake.held(p).state, "stopping");
  });

  test("a sweep with an old awake row leaves a manual stop and its live bill to confirmation", async () => {
    const { id, p } = await running();
    await db.query(`update machine_run set "startedAt" = now() - interval '18 minutes' where "machineId" = $1`, [id]);
    const list = fake.provider.list;
    fake.provider.list = async () => {
      const response = await cloudMod.manualPause(cloud, await row(id), { id: randomUUID() });
      assert.deepEqual(await response.json(), { status: "pausing" });
      return list();
    };
    try {
      await cloudMod.sweep(cloud, USER);
    } finally {
      fake.provider.list = list;
    }
    assert.equal(fake.held(p).state, "stopping");
    assert.equal((await row(id)).pausedFor, "manual_pending");
    assert.equal((await runs(id))[0].endedAt, null);
    fake.set(p, "stopped");
    await cloudMod.sweep(cloud, USER);
    assert.equal((await row(id)).pausedFor, "manual");
    assert.ok((await runs(id))[0].endedAt);
  });

  test("retirement keeps its captured run when a stale pause observes the provider stop", async () => {
    const { claimRetirement } = await import("../src/lib/cloud/retirement.ts");
    const { id, p } = await running();
    await cloudMod.manualPause(cloud, await row(id), { id: randomUUID() });
    const { rows: [pending] } = await db.query(`select ${cloudMod.ROW_C} from cloud_machine c where c.id = $1`, [id]);
    const claimed = await claimRetirement(fake.provider, pending, null);
    fake.set(p, "stopped");

    assert.equal(await cloudMod.reconcileManualPause(cloud, pending, await fake.provider.get(p)), false);
    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "retirement_pending" });
    const current = await row(id);
    const [run] = await runs(id);
    assert.equal(current.retirement.ticket, claimed.retirement.ticket);
    assert.equal(current.retirement.runId, run.id);
    assert.equal(current.pausedFor, "manual_pending");
    assert.equal(run.endedAt, null);
  });

  test("a wake that read an older awake row cannot resume a provider-confirmed manual stop", async () => {
    const { id, p } = await running();
    const request = { id: randomUUID() };
    const lookup = fake.provider.lookup;
    fake.provider.lookup = async (providerId) => {
      fake.provider.lookup = lookup;
      await cloudMod.manualPause(cloud, await row(id), request);
      fake.set(p, "stopped");
      return lookup(providerId);
    };

    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "pause_pending" });
    assert.equal(fake.held(p).state, "stopped");
    assert.equal((await row(id)).pausedFor, "manual_pending");
    assert.equal((await runs(id))[0].endedAt, null);
    const status = await cloudMod.manualPause(cloud, await row(id), { ...request, status: true });
    assert.deepEqual(await status.json(), { status: "paused" });
    assert.ok((await runs(id))[0].endedAt);
    await plane.resumeMachine(cloud, USER, id, SITE);
    assert.equal((await runs(id)).length, 2);
  });

  test("manual pause waits for the provider wake before it can confirm suspension", async () => {
    const { id, p } = await running();
    fake.set(p, "stopped");
    const resume = fake.provider.resume;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    fake.provider.resume = async (machine) => {
      entered.resolve();
      await release.promise;
      return resume(machine);
    };
    const wake = plane.resumeMachine(cloud, USER, id, SITE);
    const request = { id: randomUUID() };
    let pause;
    try {
      await entered.promise;
      pause = cloudMod.manualPause(cloud, await row(id), request);
      for (let attempt = 0; attempt < 50; attempt++) {
        const { rows: [{ waiting }] } = await db.query(`select exists(select 1 from pg_locks
          where locktype = 'advisory' and not granted) as waiting`);
        if (waiting) break;
        if (attempt === 49) assert.fail("manual pause did not wait for the provider transition");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(fake.held(p).state, "stopped");
      assert.equal((await runs(id))[0].endedAt, null);
    } finally {
      fake.provider.resume = resume;
      release.resolve();
      await wake;
    }
    assert.deepEqual(await (await pause).json(), { status: "pausing" });
    assert.equal(fake.held(p).state, "starting");
    assert.equal((await row(id)).pausedFor, "manual_pending");
    assert.equal((await runs(id))[0].endedAt, null);
    fake.set(p, "running");
    await cloudMod.sweep(cloud, USER);
    assert.equal(fake.held(p).state, "stopping");
    fake.set(p, "stopped");
    assert.deepEqual(await (await cloudMod.manualPause(cloud, await row(id), { ...request, status: true })).json(), { status: "paused" });
    assert.ok((await runs(id))[0].endedAt);
  });

  test("the ordinary sweep cannot close the run while the provider wake is in flight", async () => {
    const { id, p } = await running();
    await db.query(`update machine_run set "startedAt" = now() - interval '18 minutes',
      "lastSeenAt" = now() - interval '18 minutes' where "machineId" = $1`, [id]);
    fake.set(p, "stopped");
    const resume = fake.provider.resume;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    fake.provider.resume = async (machine) => {
      entered.resolve();
      await release.promise;
      return resume(machine);
    };
    const wake = plane.resumeMachine(cloud, USER, id, SITE);
    try {
      await entered.promise;
      await cloudMod.sweep(cloud, USER);
      assert.equal((await row(id)).state, "awake");
      assert.equal((await runs(id))[0].endedAt, null);
    } finally {
      fake.provider.resume = resume;
      release.resolve();
      await wake;
    }
    await cloudMod.sweep(cloud, USER);
    assert.equal(fake.held(p).state, "starting");
    assert.equal((await row(id)).state, "awake");
    assert.equal((await runs(id))[0].endedAt, null);
  });

  test("a stopped read predating an accepted start cannot confirm a manual pause", async () => {
    const { id, p } = await running();
    fake.set(p, "stopped");
    const resume = fake.provider.resume;
    fake.provider.resume = async (m) => ({ ...m, state: "starting" });
    try {
      await plane.resumeMachine(cloud, USER, id, SITE);
    } finally {
      fake.provider.resume = resume;
    }
    assert.ok((await row(id)).providerStart?.key);
    const request = { id: randomUUID() };
    const pause = async (body = request) => cloudMod.manualPause(cloud, await row(id), body);
    assert.deepEqual(await (await pause()).json(), { status: "pausing" });
    assert.deepEqual(await (await pause({ ...request, status: true })).json(), { status: "pausing" });
    await cloudMod.sweep(cloud, USER);
    assert.equal((await runs(id))[0].endedAt, null);

    fake.set(p, "starting");
    await cloudMod.sweep(cloud, USER);
    assert.equal(fake.held(p).state, "starting");
    fake.set(p, "running");
    await cloudMod.sweep(cloud, USER);
    assert.equal(fake.held(p).state, "stopping");
    assert.equal((await runs(id))[0].endedAt, null);
    fake.set(p, "stopped");
    assert.deepEqual(await (await pause({ ...request, status: true })).json(), { status: "paused" });
    assert.ok((await runs(id))[0].endedAt);
  });

  test("a lost start acknowledgement leaves the provider's successful wake billed", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    const resume = fake.provider.resume;
    let key;
    fake.provider.resume = async (machine, request) => {
      key = request;
      await resume(machine);
      throw new ProviderError(502, "instabox_unreachable", "The start response was lost");
    };
    try {
      await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "instabox_unreachable" });
    } finally {
      fake.provider.resume = resume;
    }
    assert.ok(key);
    assert.equal(fake.held(p).state, "starting");
    assert.equal((await row(id)).state, "awake");
    assert.equal((await row(id)).providerStart.key, key);
    assert.equal((await runs(id)).filter((run) => !run.endedAt).length, 1);
  });

  test("a wake whose request was abandoned before transport replays its persisted provider key", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    const key = randomUUID();
    const admitted = await meter.admit(cloud.billing, ORG, { machineId: id, userId: USER, size: "4cpu-8gb", from: "paused" });
    await db.query(`update cloud_machine set "providerStart" = $2 where id = $1`, [id, { key }]);
    const resume = fake.provider.resume;
    fake.provider.resume = async (machine, request) => {
      assert.equal(request, key);
      return resume(machine);
    };
    try {
      await plane.resumeMachine(cloud, USER, id, SITE);
    } finally {
      fake.provider.resume = resume;
    }
    assert.equal(fake.held(p).state, "starting");
    assert.equal((await runs(id)).find((run) => !run.endedAt)?.id, admitted.id);
  });

  test("a terminal provider machine or operation releases the wake fence and opens a new run on retry", async () => {
    for (const state of ["error", "stopped"]) {
      const { id, p } = await running();
      await fake.provider.pause(await fake.provider.get(p));
      fake.set(p, "stopped");
      const resume = fake.provider.resume;
      const startStatus = fake.provider.startStatus;
      const requests = [];
      fake.provider.resume = async (m, key) => {
        requests.push(key);
        if (requests.length === 1) return { ...m, state: "starting", startOperation: "start-fixture" };
        return resume(m);
      };
      try {
        await plane.resumeMachine(cloud, USER, id, SITE);
        assert.equal((await row(id)).providerStart.operation, "start-fixture");
        fake.set(p, state);
        fake.provider.startStatus = async (machine, operation) =>
          machine.id === p && operation === "start-fixture" ? "failed" : "pending";
        await cloudMod.sweep(cloud, USER);
        assert.equal((await row(id)).state, "paused");
        assert.equal((await row(id)).providerStart, null);
        assert.equal((await runs(id)).filter((run) => !run.endedAt).length, 0);
        fake.set(p, "stopped");
        await plane.resumeMachine(cloud, USER, id, SITE);
        assert.equal(requests.length, 2);
        assert.notEqual(requests[0], requests[1]);
        assert.equal((await runs(id)).filter((run) => !run.endedAt).length, 1);
      } finally {
        fake.provider.resume = resume;
        fake.provider.startStatus = startStatus;
      }
    }
  });

  test("retry settles the terminal start before billing a fresh provider wake", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    const resume = fake.provider.resume;
    const startStatus = fake.provider.startStatus;
    const keys = [];
    fake.provider.resume = async (machine, key) => {
      keys.push(key);
      if (keys.length === 1) return { ...machine, state: "starting", startOperation: "failed-start" };
      return resume(machine);
    };
    fake.provider.startStatus = async (_machine, operation) => operation === "failed-start" ? "failed" : "pending";
    try {
      await plane.resumeMachine(cloud, USER, id, SITE);
      const previous = (await runs(id)).find((run) => !run.endedAt);
      await db.query(`update machine_run set "startedAt" = now() - interval '18 minutes',
        "lastSeenAt" = now() - interval '18 minutes' where id = $1`, [previous.id]);
      await plane.resumeMachine(cloud, USER, id, SITE);
      fake.set(p, "running");
      await beat(p, id, { busy: true });
      const all = await runs(id);
      const active = all.find((run) => !run.endedAt);
      const ended = all.find((run) => run.id === previous.id);
      assert.notEqual(active.id, previous.id);
      assert.deepEqual(ended.endedAt, ended.lastSeenAt);
      assert.ok(meter.spent([active], 0, Date.now()).seconds < 60);
      assert.equal(keys.length, 2);
      assert.notEqual(keys[0], keys[1]);
    } finally {
      fake.provider.resume = resume;
      fake.provider.startStatus = startStatus;
    }
  });

  test("an older stopped read keeps the original key and a newer suspension allows a fresh wake", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    const resume = fake.provider.resume;
    const startStatus = fake.provider.startStatus;
    const keys = [];
    fake.provider.resume = async (machine, key) => {
      keys.push(key);
      if (key === keys[0]) return { ...machine, state: "starting", startOperation: "completed-start" };
      return resume(machine);
    };
    fake.provider.startStatus = async () => "succeeded";
    try {
      await plane.resumeMachine(cloud, USER, id, SITE);
      await cloudMod.sweep(cloud, USER);
      assert.equal((await row(id)).providerStart.key, keys[0]);
      await plane.resumeMachine(cloud, USER, id, SITE);
      assert.equal(keys[0], keys[1]);
      fake.provider.startStatus = async () => "inactive_after_start";
      await plane.resumeMachine(cloud, USER, id, SITE);
      assert.equal(fake.held(p).state, "starting");
      assert.equal(keys.length, 3);
      assert.notEqual(keys[0], keys[2]);
      assert.equal((await runs(id)).filter((run) => !run.endedAt).length, 1);
    } finally {
      fake.provider.resume = resume;
      fake.provider.startStatus = startStatus;
    }
  });

  test("terminal evidence from replay closes the run reserved before the acknowledgement was lost", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    const resume = fake.provider.resume;
    const keys = [];
    fake.provider.resume = async (machine, key) => {
      keys.push(key);
      if (keys.length === 1) throw new ProviderError(502, "instabox_unreachable", "The response was lost");
      if (keys.length === 2) throw new ProviderError(502, "start_failed", "The original operation failed");
      return resume(machine);
    };
    try {
      await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "instabox_unreachable" });
      const failed = (await runs(id)).find((run) => !run.endedAt);
      await db.query(`update machine_run set "startedAt" = now() - interval '18 minutes',
        "lastSeenAt" = now() - interval '18 minutes' where id = $1`, [failed.id]);
      await plane.resumeMachine(cloud, USER, id, SITE);
      assert.equal(keys.length, 3);
      assert.equal(keys[0], keys[1]);
      assert.notEqual(keys[0], keys[2]);
      fake.set(p, "running");
      await beat(p, id, { busy: true });
      const active = (await runs(id)).find((run) => !run.endedAt);
      assert.notEqual(failed.id, active.id);
      assert.ok(meter.spent([active], 0, Date.now()).seconds < 60);
    } finally {
      fake.provider.resume = resume;
    }
  });

  test("a concurrent wake rechecks the task when the prior start's run closes", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    const resume = fake.provider.resume;
    const startStatus = fake.provider.startStatus;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let starts = 0;
    fake.provider.resume = async (machine) => {
      starts++;
      if (starts === 1) return { ...machine, state: "starting", startOperation: "failed-start" };
      return resume(machine);
    };
    fake.provider.startStatus = async () => {
      entered.resolve();
      await release.promise;
      return "failed";
    };
    let first, second;
    try {
      await plane.resumeMachine(cloud, USER, id, SITE);
      const wake = () => plane.resumeMachine(cloud, USER, id, SITE).then((value) => value.machine.state, (error) => error.code);
      first = wake();
      await Promise.race([entered.promise, first.then((value) => assert.fail(`unexpected wake result ${value}`))]);
      second = wake();
      for (let attempt = 0; attempt < 50; attempt++) {
        const { rows: [{ waiting }] } = await db.query(`select exists(select 1 from pg_locks
          where locktype = 'advisory' and not granted) as waiting`);
        if (waiting) break;
        if (attempt === 49) assert.fail("second wake did not wait behind the provider transition");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      release.resolve();
      assert.deepEqual(await Promise.all([first, second]), ["starting", "starting"]);
      assert.equal(starts, 2);
      assert.equal((await runs(id)).filter((run) => !run.endedAt).length, 1);
    } finally {
      release.resolve();
      await Promise.all([first, second]);
      fake.provider.resume = resume;
      fake.provider.startStatus = startStatus;
    }
  });

  test("a timed-out manual pause closes at the last beat only after the provider confirms disappearance", async () => {
    const { id, p } = await running();
    const request = { id: randomUUID() };
    await cloudMod.manualPause(cloud, await row(id), request);
    await db.query(`update cloud_machine set "updatedAt" = now() - interval '2 minutes' where id = $1`, [id]);
    const { lastSeenAt } = (await runs(id))[0];
    const list = fake.provider.list;
    fake.provider.list = async () => [];
    try {
      await cloudMod.sweep(cloud, USER);
      assert.equal((await row(id)).pausedFor, "manual_failed");
      assert.equal((await runs(id))[0].endedAt, null);
      await fake.provider.delete({ id: p });
      await cloudMod.sweep(cloud, USER);
      assert.equal((await row(id)).state, "deleted");
      assert.equal((await row(id)).providerId, null);
      assert.deepEqual((await runs(id))[0].endedAt, lastSeenAt);
    } finally {
      fake.provider.list = list;
    }
  });

  test("a manual_failed machine that dies settles on the next sweep instead of holding its run", async () => {
    const { id, p } = await running();
    await cloudMod.manualPause(cloud, await row(id), { id: randomUUID() });
    await db.query(`update cloud_machine set "updatedAt" = now() - interval '2 minutes' where id = $1`, [id]);
    await db.query(`update machine_run set "startedAt" = now() - interval '18 minutes' where "machineId" = $1`, [id]);
    await cloudMod.sweep(cloud, USER);
    assert.equal((await row(id)).pausedFor, "manual_failed");
    assert.equal((await runs(id))[0].endedAt, null);
    fake.set(p, "error");
    await cloudMod.sweep(cloud, USER);
    const settled = await row(id);
    assert.equal(settled.state, "paused");
    assert.equal(settled.pausedFor, "manual_failed");
    assert.ok((await runs(id))[0].endedAt);
  });

  test("a manual request racing the idle pause can still wake its session", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    const request = { id: randomUUID() };
    const pause = async (body = request) => cloudMod.manualPause(cloud, await row(id), body);
    assert.deepEqual(await (await pause()).json(), { status: "paused" });
    assert.equal((await row(id)).pausedFor, "idle");
    fake.set(p, "stopped");
    await plane.resumeMachine(cloud, USER, id, SITE);
    assert.deepEqual(await (await pause({ ...request, status: true })).json(), { status: "resumed" });
  });

  test("a message wakes a paused machine on a new run, and the next beat keeps it awake", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    const { machine } = await plane.resumeMachine(cloud, USER, id, SITE);
    assert.deepEqual([machine.id, machine.state, machine.token], [id, "starting", hmac(`serve-token:${id}`)]);
    const r = await row(id);
    assert.deepEqual([r.state, r.providerId, r.pausedFor, r.idleSince], ["awake", p, null, null]);
    assert.equal((await runs(id)).length, 2);
    fake.set(p, "running");
    await beat(p, id, { busy: true });
    assert.equal((await row(id)).state, "awake");
  });

  test("a day idle saves a task's machine, deletes it once the snapshot is ready, and the next wake restores it", async () => {
    const { id, p: first } = await running();
    await beat(first, id, idleFor(600));
    fake.set(first, "stopped");
    await db.query(`update cloud_machine set "idleSince" = now() - interval '25 hours' where id = $1`, [id]);
    // Two sweeps at once (the cron's and a listing's) ask for one snapshot.
    cloud.provider = {
      ...fake.provider,
      snapshot(machine, name, request) {
        fake.saving.add(name);
        return fake.provider.snapshot(machine, name, request);
      },
    };
    await Promise.all([cloudMod.sweep(cloud), cloudMod.sweep(cloud)]);
    let r = await row(id);
    const name = r.saved.snapshot;
    assert.equal(name, cloudMod.snapshotName(id, r.saved.attempt.request));
    assert.equal(fake.calls.filter((c) => c.op === "snapshot" && c.arg === name).length, 1);
    await cloudMod.sweep(cloud);
    assert.ok(fake.held(first), "kept until the snapshot is ready");

    fake.saving.delete(name);
    await cloudMod.sweep(cloud);
    r = await row(id);
    assert.deepEqual([r.state, r.providerId], ["saved", null]);
    assert.deepEqual(r.saved, { snapshot: name, ready: true, previousProviderId: first, snapshotIds: await fake.provider.snapshotIds(name) });
    assert.equal(fake.held(first), undefined);
    const [listed] = (await plane.listMachines(cloud, USER)).machines;
    assert.deepEqual([listed.state, listed.phase], ["stopped", "saved"]);

    await plane.resumeMachine(cloud, USER, id, SITE);
    r = await row(id);
    assert.equal(r.state, "awake");
    assert.notEqual(r.providerId, first);
    assert.equal(fake.held(r.providerId).image, name);
    assert.deepEqual(fake.held(r.providerId).spec, { vcpus: 4, memMiB: 8192 });
    assert.equal(fileOf(r.providerId, ".wain/serve-token"), hmac(`serve-token:${id}`), "the same token: the app reconnects as before");
    assert.ok(fake.images.has(name), "kept until the new machine is up");

    fake.set(r.providerId, "running");
    await confirmSnapshotWake(r.providerId, id);
    assert.equal(fake.images.has(name), false);
    assert.equal((await row(id)).saved, null);
    assert.equal((await runs(id)).length, 2);
  });

  test("a wake while the snapshot saves keeps the machine and drops the snapshot", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    await db.query(`update cloud_machine set "idleSince" = now() - interval '25 hours' where id = $1`, [id]);
    await cloudMod.sweep(cloud);
    const name = (await row(id)).saved.snapshot;
    fake.saving.add(name);
    await plane.resumeMachine(cloud, USER, id, SITE);
    const r = await row(id);
    assert.deepEqual([r.providerId, r.saved.snapshot, r.saved.wake.providerId, r.saved.wake.confirmed], [p, name, p, undefined]);
    assert.ok(fake.images.has(name));
    fake.saving.delete(name);
    fake.set(p, "running");
    await confirmSnapshotWake(p, id);
    assert.equal((await row(id)).saved, null);
    assert.equal(fake.images.has(name), false);
  });

  test("wake retains an invisible save through a late result and lost cleanup reply", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    await db.query(`update cloud_machine set "idleSince" = now() - interval '25 hours' where id = $1`, [id]);

    const submitted = Promise.withResolvers();
    const released = Promise.withResolvers();
    const wakeRead = Promise.withResolvers();
    const wakeReleased = Promise.withResolvers();
    cloud.provider = {
      ...fake.provider,
      async lookup(machine) {
        if (machine === p) {
          wakeRead.resolve();
          await wakeReleased.promise;
        }
        return fake.provider.lookup(machine);
      },
      async snapshot(machine, name, request) {
        submitted.resolve({ name, request });
        await released.promise;
        return fake.provider.snapshot(machine, name, request);
      },
    };
    const wake = plane.resumeMachine(cloud, USER, id, SITE);
    await wakeRead.promise;
    const sweep = cloudMod.sweep(cloud, USER);
    const { name, request } = await submitted.promise;
    try {
      assert.deepEqual(await fake.provider.snapshotIds(name), []);
      wakeReleased.resolve();
      await wake;
      const woke = await row(id);
      assert.deepEqual([woke.state, woke.providerId], ["awake", p]);
      assert.deepEqual([woke.saved.snapshot, woke.saved.wake.confirmed, woke.saved.attempt.request], [name, undefined, request]);
      assert.equal((await row(id)).retirement, null);
      assert.ok(fake.held(p));
    } finally {
      wakeReleased.resolve();
      released.resolve();
      await sweep;
    }

    const [snapshotId] = await fake.provider.snapshotIds(name);
    const unrelated = cloudMod.snapshotName(id, "unrelated-fixture");
    await fake.provider.snapshot(await fake.provider.get(p), unrelated, "unrelated-fixture");
    const attempts = [];
    cloud = { ...cloud, provider: {
      ...fake.provider,
      async deleteSnapshotById(id) {
        attempts.push(id);
        await fake.provider.deleteSnapshotById(id);
        throw new Error("fixture loses the cleanup acknowledgement");
      },
    } };
    fake.set(p, "running");
    await confirmSnapshotWake(p, id);
    assert.deepEqual(attempts, [snapshotId]);
    assert.deepEqual(await fake.provider.snapshotIds(name), []);
    assert.deepEqual((await row(id)).saved.cleanupSnapshotIds, [snapshotId]);

    cloud = { ...cloud, provider: fake.provider };
    await cloudMod.sweep(cloud, USER);
    assert.deepEqual([(await row(id)).saved, (await row(id)).providerId], [null, p]);
    assert.ok(fake.images.has(unrelated));
    assert.deepEqual(fake.calls.filter(({ op }) => op === "deleteSnapshotById").map(({ arg }) => arg), [snapshotId, snapshotId]);
  });

  test("starting and premature confirmation preserve the fallback across restart and owner loss", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    const snapshot = cloudMod.snapshotName(id, "starting-wake-fixture");
    const original = await fake.provider.get(p);
    await fake.provider.snapshot(original, snapshot, "starting-wake-fixture");
    const ids = await fake.provider.snapshotIds(snapshot);
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, { snapshot, ready: true, snapshotIds: ids }]);

    assert.equal((await plane.resumeMachine(cloud, USER, id, SITE)).machine.state, "starting");
    cloud = { ...cloud, provider: { ...fake.provider } };
    await cloudMod.sweep(cloud, USER);
    assert.equal((await beat(p, id, { busy: true, snapshotWake: "request" })).status, 204);
    assert.ok(fake.images.has(snapshot));
    assert.deepEqual((await row(id)).saved.snapshotIds, ids);

    fake.set(p, "running");
    assert.equal((await beat(p, id, { busy: true })).status, 204);
    assert.ok(fake.images.has(snapshot));
    const early = await snapshotChallenge(p, id);
    fake.set(p, "starting");
    assert.equal((await beat(p, id, { busy: true, ...early })).status, 204);
    assert.ok(fake.images.has(snapshot));
    assert.equal((await row(id)).saved.wake.confirmed, undefined);

    await fake.provider.delete(original);
    await cloudMod.sweep(cloud, USER);
    assert.equal((await row(id)).state, "saved");
    await plane.resumeMachine(cloud, USER, id, SITE);
    const restored = (await row(id)).providerId;
    assert.notEqual(restored, p);
    assert.equal(fake.held(restored).image, snapshot);
    fake.set(restored, "running");
    const challenge = await snapshotChallenge(restored, id, early);
    assert.notEqual(challenge.snapshotWake, early.snapshotWake);
    assert.ok(fake.images.has(snapshot));
    assert.equal((await beat(restored, id, { busy: true, ...challenge })).status, 204);
    assert.equal((await row(id)).saved, null);
    assert.deepEqual(fake.calls.filter(({ op }) => op === "deleteSnapshotById").map(({ arg }) => arg), ids);
  });

  test("wake cleanup waits for the exact published client endpoint", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    const snapshot = cloudMod.snapshotName(id, "unpublished-wake-fixture");
    await fake.provider.snapshot(await fake.provider.get(p), snapshot, "unpublished-wake-fixture");
    const snapshotIds = await fake.provider.snapshotIds(snapshot);
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, { snapshot, ready: true, snapshotIds }]);
    await plane.resumeMachine(cloud, USER, id, SITE);
    fake.set(p, "running");
    const url = fake.held(p).url;
    fake.held(p).url = null;

    const snapshotWake = (await row(id)).saved.wake.id;
    assert.equal((await beat(p, id, { busy: true, snapshotWake: "request" })).status, 204);
    assert.equal((await beat(p, id, { busy: true, snapshotWake, snapshotWakeUrl: url })).status, 204);
    assert.ok(fake.images.has(snapshot));
    assert.equal((await row(id)).saved.wake.confirmed, undefined);

    fake.held(p).url = url;
    const proof = await snapshotChallenge(p, id);
    fake.held(p).url = "wss://changed-fixture.test";
    const current = await snapshotChallenge(p, id, proof);
    assert.ok(fake.images.has(snapshot));
    assert.notEqual(current.snapshotWakeUrl, proof.snapshotWakeUrl);
    assert.equal((await beat(p, id, { busy: true, ...current })).status, 204);
    assert.equal((await row(id)).saved, null);
    assert.deepEqual(fake.calls.filter(({ op }) => op === "deleteSnapshotById").map(({ arg }) => arg), snapshotIds);
  });

  test("confirmed exact snapshot cleanup retries after its owner disappears and across restart", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    const snapshot = cloudMod.snapshotName(id, "cleanup-after-loss");
    const unrelated = cloudMod.snapshotName(id, "cleanup-unrelated");
    const owner = await fake.provider.get(p);
    await fake.provider.snapshot(owner, snapshot, "cleanup-after-loss");
    await fake.provider.snapshot(owner, unrelated, "cleanup-unrelated");
    const snapshotIds = await fake.provider.snapshotIds(snapshot);
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, { snapshot, ready: true, snapshotIds }]);
    await plane.resumeMachine(cloud, USER, id, SITE);
    fake.set(p, "running");
    const attempts = [];
    cloud = { ...cloud, provider: {
      ...fake.provider,
      async deleteSnapshotById(id) {
        attempts.push(id);
        throw new Error("fixture image removal unavailable");
      },
    } };
    await confirmSnapshotWake(p, id);
    assert.deepEqual((await row(id)).saved.cleanupSnapshotIds, snapshotIds);
    assert.deepEqual(attempts, snapshotIds);
    await fake.provider.delete(owner);
    await cloudMod.sweep(cloud, USER);
    const lost = await row(id);
    assert.deepEqual([lost.state, lost.providerId, lost.saved.cleanupSnapshotIds], ["deleted", null, snapshotIds]);
    assert.deepEqual(attempts, [...snapshotIds, ...snapshotIds]);

    cloud = { ...cloud, provider: { ...fake.provider } };
    await cloudMod.sweep(cloud, USER);
    assert.equal((await row(id)).saved, null);
    assert.equal(fake.images.has(snapshot), false);
    assert.ok(fake.images.has(unrelated));
    assert.deepEqual(fake.calls.filter(({ op }) => op === "deleteSnapshotById").map(({ arg }) => arg), snapshotIds);
  });

  for (const [visibility, terminal] of [["invisible", "ready"], ["saving", "failed"]]) {
    test(`a confirmed wake keeps its ${visibility} snapshot cleanup through owner loss and its later ${terminal} result`, async () => {
      const { id, p } = await running();
      await beat(p, id, idleFor(600));
      fake.set(p, "stopped");
      const request = crypto.randomUUID();
      const snapshot = cloudMod.snapshotName(id, request);
      const unrelated = cloudMod.snapshotName(id, "other-attempt");
      const owner = await fake.provider.get(p);
      await fake.provider.snapshot(owner, unrelated, "other-attempt");
      if (visibility === "saving") {
        fake.images.add(snapshot);
        fake.saving.add(snapshot);
      }
      await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, { snapshot, attempt: { request } }]);
      await plane.resumeMachine(cloud, USER, id, SITE);
      fake.set(p, "running");
      await confirmSnapshotWake(p, id);
      const confirmed = (await row(id)).saved;
      assert.equal(confirmed.wake.confirmed, true);
      assert.equal(confirmed.cleanupSnapshotIds, undefined);

      await fake.provider.delete(owner);
      cloud = { ...cloud, provider: { ...fake.provider } };
      await cloudMod.sweep(cloud, USER);
      const lost = await row(id);
      assert.deepEqual([lost.state, lost.providerId, lost.saved], ["deleted", null, { ...confirmed, previousProviderId: p }]);
      await cloudMod.sweep(cloud, USER);
      assert.deepEqual((await row(id)).saved, lost.saved);

      fake.images.add(snapshot);
      fake.saving.delete(snapshot);
      const ids = await fake.provider.snapshotIds(snapshot);
      assert.equal(ids.length, 1);
      const removals = [];
      cloud = { ...cloud, provider: {
        ...fake.provider,
        async snapshotState(name) { return name === snapshot ? terminal : fake.provider.snapshotState(name); },
        async deleteSnapshotById(id) {
          removals.push(id);
          throw new Error("fixture image removal unavailable");
        },
      } };
      await cloudMod.sweep(cloud, USER);
      assert.deepEqual((await row(id)).saved.cleanupSnapshotIds, ids);
      assert.deepEqual(removals, ids);
      cloud = { ...cloud, provider: { ...fake.provider } };
      await cloudMod.sweep(cloud, USER);
      assert.equal((await row(id)).saved, null);
      assert.equal(fake.images.has(snapshot), false);
      assert.ok(fake.images.has(unrelated));
      assert.deepEqual(fake.calls.filter(({ op }) => op === "deleteSnapshotById").map(({ arg }) => arg), ids);
    });
  }

  for (const [endpoint, recover] of [["unpublished", "sweep"], ["challenged", "sweep"], ["unpublished", "direct retry"]]) {
    test(`${recover} handles definitive absence of an attached ${endpoint} restore without losing the fallback`, async () => {
      const { id, p } = await running();
      const other = await running({ task: "Keep its run open" });
      const snapshot = cloudMod.snapshotName(id, "attached-restore-fixture");
      const owner = await fake.provider.get(p);
      await fake.provider.snapshot(owner, snapshot, "attached-restore-fixture");
      const snapshotIds = await fake.provider.snapshotIds(snapshot);
      const fallback = { snapshot, ready: true, snapshotIds };
      await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, fallback]);
      await fake.provider.delete(owner);
      await cloudMod.sweep(cloud, USER);
      const oldRuns = await runs(id);
      const otherRuns = await runs(other.id);

      await plane.resumeMachine(cloud, USER, id, SITE);
      const attached = await row(id);
      const restored = attached.providerId;
      const wake = attached.saved.wake;
      assert.notEqual(restored, p);
      assert.equal(wake.providerId, restored);
      assert.deepEqual((await runs(id)).filter((r) => !r.endedAt).map((r) => r.id), [wake.runId]);
      fake.set(restored, "running");
      if (endpoint === "unpublished") fake.held(restored).url = null;
      const oldProof = endpoint === "challenged" ? await snapshotChallenge(restored, id) : undefined;

      cloud = { ...cloud, provider: {
        ...fake.provider,
        async list() { return (await fake.provider.list()).filter((m) => m.id !== restored); },
        async lookup(id) { return id === restored ? { kind: "unverified" } : fake.provider.lookup(id); },
      } };
      await cloudMod.sweep(cloud, USER);
      assert.deepEqual([(await row(id)).providerId, (await row(id)).saved], [restored, attached.saved]);
      assert.equal((await runs(id)).find((run) => run.id === wake.runId).endedAt, null);

      await fake.provider.delete(await fake.provider.get(restored));
      cloud = { ...cloud, provider: { ...fake.provider } };
      const createCalls = () => fake.calls.filter(({ op }) => op === "create" || op === "restoreReplay").length;
      const before = createCalls();
      if (recover === "sweep") {
        await cloudMod.sweep(cloud, USER);
        await cloudMod.sweep(cloud, USER);
        const lost = await row(id);
        assert.deepEqual([lost.state, lost.providerId, lost.saved], ["saved", null, { ...fallback, previousProviderId: restored }]);
        assert.equal(createCalls(), before);
      }
      await plane.resumeMachine(cloud, USER, id, SITE);
      const current = await row(id);
      assert.notEqual(current.providerId, restored);
      assert.notEqual(current.saved.wake.runId, wake.runId);
      assert.equal(fake.held(current.providerId).image, snapshot);
      const finished = await runs(id);
      assert.ok(finished.find((run) => run.id === wake.runId).endedAt);
      assert.deepEqual(finished.filter((run) => run.id !== wake.runId && run.id !== current.saved.wake.runId), oldRuns);
      assert.deepEqual(finished.filter((run) => !run.endedAt).map((run) => run.id), [current.saved.wake.runId]);
      assert.deepEqual(await runs(other.id), otherRuns);
      assert.ok(fake.images.has(snapshot));

      fake.set(current.providerId, "running");
      const proof = await snapshotChallenge(current.providerId, id, oldProof);
      assert.notEqual(proof.snapshotWake, wake.id);
      assert.ok(fake.images.has(snapshot));
      assert.equal((await beat(current.providerId, id, { busy: true, ...proof })).status, 204);
      assert.equal((await row(id)).saved, null);
      assert.deepEqual(fake.calls.filter(({ op }) => op === "deleteSnapshotById").map(({ arg }) => arg), snapshotIds);
    });
  }

  async function savedOnInstabox(t) {
    const h = await openInstabox({ instaboxProvider, plan: PLAN });
    t.after(() => h.close());
    cloud.provider = h.provider;
    const { machine: { id } } = await start();
    await h.settle();
    const { providerId } = await row(id);
    const snapshot = h.box.addSnapshot(cloudMod.snapshotName(id, "create-reply-fixture"));
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, {
      snapshot: snapshot.name, ready: true, snapshotIds: [snapshot.id],
    }]);
    await h.provider.delete(await h.provider.get(providerId));
    await cloudMod.sweep(cloud, USER);
    const saved = await row(id);
    assert.equal(saved.state, "saved");
    return { h, id, snapshot, saved };
  }

  function interceptRestoreCreate(t, h, reply) {
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const key = init?.headers?.["Idempotency-Key"];
      if (url === `${h.box.url}/v1/machines` && init.method === "POST" && /-create(-default)?$/.test(key)) {
        const response = await reply(key);
        if (response) return response;
      }
      return realFetch(url, init);
    });
  }

  const createRefusal = (status, code) => Response.json({
    error: { code, message: code, retryable: false, operationId: null },
  }, { status });

  test("a confirmed create rejection restores the saved fallback and frees only its run", async (t) => {
    const { h, id, snapshot, saved } = await savedOnInstabox(t);
    const { machine: other } = await start({ task: "Keep its usage slot" });
    await h.settle();
    const otherRuns = await runs(other.id);
    const oldRuns = await runs(id);
    const keys = [];
    let captured;
    interceptRestoreCreate(t, h, async (key) => {
      keys.push(key);
      captured = (await row(id)).saved.wake;
      assert.equal(captured.dispatched, true);
      await assert.rejects(plane.deleteMachine(cloud, USER, id), { code: "retirement_pending" });
      return createRefusal(403, "spec_not_allowed");
    });

    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "size_unavailable" });
    assert.deepEqual(keys, [`${captured.id}-create`, `${captured.id}-create-default`]);
    const current = await row(id);
    assert.deepEqual([current.state, current.providerId, current.saved], ["saved", null, saved.saved]);
    assert.equal(h.box.snapshots.has(snapshot.id), true);
    const finished = await runs(id);
    assert.deepEqual(finished.filter((run) => run.id !== captured.runId), oldRuns);
    const ended = finished.find((run) => run.id === captured.runId);
    assert.ok(ended.endedAt);
    assert.deepEqual(ended.endedAt, ended.startedAt);
    assert.deepEqual(await runs(other.id), otherRuns);
    await plane.deleteMachine(cloud, USER, id);
    assert.equal((await row(id)).state, "deleted");
    assert.equal(h.box.snapshots.has(snapshot.id), false);
  });

  test("an ambiguous create reply keeps the restore and replays its idempotency key", async (t) => {
    const { h, id, snapshot, saved } = await savedOnInstabox(t);
    const keys = [];
    let defaultCalls = 0;
    interceptRestoreCreate(t, h, (key) => {
      keys.push(key);
      if (key.endsWith("-create")) return createRefusal(403, "spec_not_allowed");
      if (++defaultCalls === 1) return createRefusal(503, "not_found");
      if (defaultCalls === 2) return new Response("{", { status: 404 });
    });

    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { status: 503 });
    const pending = await row(id);
    const { wake, ...fallback } = pending.saved;
    assert.deepEqual([pending.state, pending.providerId, wake.dispatched, fallback], ["awake", null, true, saved.saved]);
    await assert.rejects(plane.deleteMachine(cloud, USER, id), { code: "retirement_pending" });
    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "http_404" });
    assert.deepEqual((await row(id)).saved, pending.saved);
    assert.deepEqual((await runs(id)).filter((run) => !run.endedAt).map((run) => run.id), [wake.runId]);

    await cloudMod.sweep(cloud, USER);
    await h.settle();
    const current = await row(id);
    const attempt = [`${wake.id}-create`, `${wake.id}-create-default`];
    assert.deepEqual(keys, [...attempt, ...attempt, ...attempt]);
    assert.equal(h.box.machines.get(current.providerId).snapshot, snapshot.id);
    assert.equal(current.saved.wake.id, wake.id);
    assert.deepEqual((await runs(id)).filter((run) => !run.endedAt).map((run) => run.id), [wake.runId]);
    assert.equal(h.box.snapshots.has(snapshot.id), true);
  });

  test("a delayed create rejection leaves a replacement restore and its run intact", async (t) => {
    const { h, id, snapshot } = await savedOnInstabox(t);
    let replacement, replacementRun;
    interceptRestoreCreate(t, h, async () => {
      const { saved: { wake } } = await row(id);
      await db.query(`update cloud_machine set state = 'saved', saved = saved - 'wake' where id = $1`, [id]);
      await db.query(`update machine_run set "endedAt" = "startedAt" where id = $1`, [wake.runId]);
      const request = crypto.randomUUID();
      replacementRun = await meter.admit(cloud.billing, ORG, {
        machineId: id, userId: USER, size: (await row(id)).size, from: "saved", replacingProvider: true, wakeProviderId: null,
        restore: { id: request, origin: SITE, image: snapshot.name },
      });
      replacement = await row(id);
      return createRefusal(404, "not_found");
    });

    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "not_found" });
    assert.deepEqual(await row(id), replacement);
    assert.deepEqual((await runs(id)).filter((run) => !run.endedAt).map((run) => run.id), [replacementRun.id]);
    assert.equal(h.box.snapshots.has(snapshot.id), true);
  });

  test("the sweep resumes the same restore from admission through lost create reply and unpublished endpoint", async () => {
    const { id, p } = await running();
    const snapshot = cloudMod.snapshotName(id, "interrupted-restore-fixture");
    const original = await fake.provider.get(p);
    await fake.provider.snapshot(original, snapshot, "interrupted-restore-fixture");
    const snapshotIds = await fake.provider.snapshotIds(snapshot);
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, { snapshot, ready: true, snapshotIds }]);
    await fake.provider.delete(original);
    await cloudMod.sweep(cloud, USER);
    const saved = await row(id);
    const request = crypto.randomUUID();
    const run = await meter.admit(cloud.billing, ORG, {
      machineId: id, userId: USER, size: saved.size, from: "saved", replacingProvider: true, wakeProviderId: null,
      restore: { id: request, origin: SITE, image: snapshot },
    });
    const admitted = await row(id);
    assert.deepEqual([admitted.state, admitted.providerId, admitted.saved.wake.id, admitted.saved.wake.runId], ["awake", null, request, run.id]);

    let restored;
    cloud = { ...cloud, provider: {
      ...fake.provider,
      async create(files, tag, options) {
        assert.equal(options.restore.request, request);
        restored = await fake.provider.create(files, tag, options);
        fake.set(restored.id, "running");
        fake.held(restored.id).url = null;
        throw new Error("fixture loses the provider create reply before recording its ID");
      },
    } };
    await cloudMod.sweep(cloud, USER);
    assert.ok(restored);
    assert.equal((await row(id)).providerId, null);
    assert.deepEqual((await row(id)).saved.snapshotIds, snapshotIds);

    cloud = { ...cloud, provider: { ...fake.provider } };
    await cloudMod.sweep(cloud, USER);
    assert.equal((await row(id)).providerId, restored.id);
    assert.equal(fake.held(restored.id).image, snapshot);
    assert.equal(fake.held(restored.id).url, null);
    await cloudMod.sweep(cloud, USER);
    assert.equal(fake.calls.filter(({ op }) => op === "create").length, 2);
    assert.equal(fake.calls.filter(({ op }) => op === "restoreReplay").length, 2);
    assert.deepEqual((await runs(id)).filter((r) => !r.endedAt).map((r) => r.id), [run.id]);
    assert.ok(fake.images.has(snapshot));

    fake.held(restored.id).url = restored.url;
    await confirmSnapshotWake(restored.id, id);
    assert.equal((await row(id)).saved, null);
    assert.equal(fake.images.has(snapshot), false);
  });

  test("an old beat during a resume that later fails cannot release the fallback", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    const snapshot = cloudMod.snapshotName(id, "ready-wake-fixture");
    const original = await fake.provider.get(p);
    await fake.provider.snapshot(original, snapshot, "ready-wake-fixture");
    const saved = { snapshot, ready: true, snapshotIds: await fake.provider.snapshotIds(snapshot) };
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, saved]);
    await plane.resumeMachine(cloud, USER, id, SITE);
    fake.set(p, "running");
    const stale = await snapshotChallenge(p, id);
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");

    const entered = Promise.withResolvers();
    const fail = Promise.withResolvers();
    cloud.provider = {
      ...fake.provider,
      async resume() {
        entered.resolve();
        await fail.promise;
        throw new Error("fixture cannot resume the original machine");
      },
    };
    const waking = assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), /cannot resume/);
    try {
      await entered.promise;
      const pending = (await row(id)).saved.wake;
      assert.notEqual(pending.id, stale.snapshotWake);
      assert.equal(pending.providerId, undefined);
      cloud = { ...cloud, provider: { ...cloud.provider } };
      fake.set(p, "running");
      assert.equal((await beat(p, id, { busy: true, ...stale })).status, 204);
      assert.equal((await beat(p, id, { busy: true, snapshotWake: "request" })).status, 204);
      await cloudMod.sweep(cloud, USER);
      assert.ok(fake.images.has(snapshot));
    } finally {
      fail.resolve();
      await waking;
    }
    const paused = await row(id);
    assert.deepEqual([paused.state, paused.providerId, paused.saved], ["paused", p, { ...saved, fallback: true }]);
    fake.set(p, "stopped");
    await db.query(`update cloud_machine set "idleSince" = now() - interval '25 hours' where id = $1`, [id]);
    await cloudMod.sweep(cloud, USER);
    assert.ok(fake.held(p));
    assert.ok(fake.images.has(snapshot));

    await fake.provider.delete(original);
    cloud = { ...cloud, provider: fake.provider };
    await plane.resumeMachine(cloud, USER, id, SITE);
    const restored = await row(id);
    assert.notEqual(restored.providerId, p);
    assert.equal(fake.held(restored.providerId).image, snapshot);
    fake.set(restored.providerId, "running");
    await confirmSnapshotWake(restored.providerId, id);
    assert.equal(fake.images.has(snapshot), false);
  });

  test("an unreadable wake commit reply keeps the attached replacement and its fallback", async () => {
    const { id, p } = await running();
    const snapshot = cloudMod.snapshotName(id, "uncertain-wake-commit");
    const original = await fake.provider.get(p);
    await fake.provider.snapshot(original, snapshot, "uncertain-wake-commit");
    const snapshotIds = await fake.provider.snapshotIds(snapshot);
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, { snapshot, ready: true, snapshotIds }]);
    await fake.provider.delete(original);
    await cloudMod.sweep(cloud, USER);
    assert.equal((await row(id)).state, "saved");

    const { pool } = await import("../src/lib/db.ts");
    const query = pool.query;
    pool.query = async function (sql, ...args) {
      const result = await query.call(this, sql, ...args);
      if (typeof sql === "string" && sql.includes('set "providerId" = $5, "idleSince" = null') && args[0]?.[0] === id) {
        throw new Error("fixture lost the committed wake reply");
      }
      return result;
    };
    try {
      await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), /lost the committed wake reply/);
    } finally {
      pool.query = query;
    }

    const restored = await row(id);
    assert.equal(restored.state, "awake");
    assert.notEqual(restored.providerId, p);
    assert.equal(fake.held(restored.providerId).image, snapshot);
    assert.ok(fake.images.has(snapshot));
    fake.set(restored.providerId, "running");
    await confirmSnapshotWake(restored.providerId, id);
    assert.equal((await row(id)).saved, null);
    assert.equal(fake.images.has(snapshot), false);
  });

  test("a failed wake leaves the exact pending save recoverable after the original machine disappears", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    const attempt = { request: "pending-wake-fixture" };
    const snapshot = cloudMod.snapshotName(id, attempt.request);
    const original = await fake.provider.get(p);
    const saved = { snapshot, attempt };
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, saved]);
    cloud.provider = {
      ...fake.provider,
      async resume() {
        const pending = (await row(id)).saved;
        assert.equal(pending.snapshot, saved.snapshot);
        assert.equal(pending.wake.providerId, undefined);
        fake.set(p, "running");
        await cloudMod.sweep(cloud, USER);
        assert.deepEqual((await row(id)).saved, pending);
        assert.deepEqual(await fake.provider.snapshotIds(snapshot), []);
        fake.set(p, "stopped");
        throw new Error("fixture refuses to wake");
      },
    };
    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), /refuses to wake/);
    assert.deepEqual([(await row(id)).state, (await row(id)).saved], ["paused", saved]);

    await fake.provider.delete(original);
    cloud = { ...cloud, provider: fake.provider };
    await cloudMod.sweep(cloud, USER);
    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "machine_busy" });
    assert.deepEqual([(await row(id)).state, (await row(id)).providerId, (await row(id)).saved], ["paused", p, saved]);

    fake.images.add(snapshot);
    await cloudMod.sweep(cloud, USER);
    assert.deepEqual([(await row(id)).state, (await row(id)).providerId], ["saved", null]);
    await plane.resumeMachine(cloud, USER, id, SITE);
    const restored = await row(id);
    assert.notEqual(restored.providerId, p);
    assert.equal(fake.held(restored.providerId).image, snapshot);
    assert.equal(restored.saved.previousProviderId, p);
    assert.deepEqual(restored.saved.snapshotIds, await fake.provider.snapshotIds(snapshot));
  });

  test("a disk past 90% grows by half, up to 200 GB", async () => {
    assert.deepEqual([20, 30, 140, 190, 200].map((gb) => cloudMod.grownDisk(gb)), [30, 45, 200, 200, null]);
    const { id, p } = await running();
    const GiB = 2 ** 30;
    await beat(p, id, { busy: true, disk: { usedBytes: 17 * GiB, totalBytes: 20 * GiB } });
    assert.equal(fake.held(p).diskGiB, 20, "85% is left alone");
    await beat(p, id, { busy: true, disk: { usedBytes: 19 * GiB, totalBytes: 20 * GiB } });
    assert.equal(fake.held(p).diskGiB, 30);
  });

  test("a machine the provider stopped on its own is paused; one gone ends its task", async () => {
    const a = await running();
    const b = await running();
    fake.set(a.p, "stopped");
    // Just woken, a provider's "paused" is lag: left awake.
    await cloudMod.sweep(cloud, USER);
    assert.equal((await row(a.id)).state, "awake");
    await db.query(`update machine_run set "startedAt" = now() - interval '3 minutes' where "machineId" = $1`, [a.id]);
    await fake.provider.delete({ id: b.p });
    await cloudMod.sweep(cloud, USER);
    const ra = await row(a.id);
    assert.deepEqual([ra.state, ra.pausedFor], ["paused", "silent"]);
    assert.notEqual((await runs(a.id))[0].endedAt, null);
    assert.equal((await row(b.id)).state, "deleted");
    await assert.rejects(plane.resumeMachine(cloud, USER, b.id, SITE), { code: "not_found" });
  });

  test("a beat with no idle report keeps the plane's own idle clock", async () => {
    const { id, p } = await running();
    await beat(p, id, { busy: false });
    const first = (await row(id)).idleSince;
    assert.ok(first);
    await db.query(`update cloud_machine set "idleSince" = now() - interval '11 minutes' where id = $1`, [id]);
    await beat(p, id, { busy: false });
    assert.deepEqual([(await row(id)).state, (await row(id)).pausedFor], ["paused", "idle"]);
  });

  test("a pause the provider fails ends the run anyway, and the sweep goes on to the next machine", async () => {
    const a = await running();
    const b = await running();
    await db.query(`update machine_run set "lastSeenAt" = now() - interval '20 minutes' where "machineId" in ($1, $2)`, [a.id, b.id]);
    const pause = fake.provider.pause;
    fake.provider.pause = async (m) => {
      if (m.id === a.p) throw new ProviderError(502, "down", "down");
      return pause(m);
    };
    try {
      await cloudMod.sweep(cloud);
    } finally {
      fake.provider.pause = pause;
    }
    for (const { id } of [a, b]) {
      assert.equal((await row(id)).state, "paused");
      assert.ok((await runs(id))[0].endedAt, "its run ended");
    }
  });

  test("a machine paused while last seen busy is still saved a day later", async () => {
    const { id, p } = await running();
    await beat(p, id, { busy: true });
    await db.query(`update machine_run set "lastSeenAt" = now() - interval '20 minutes' where "machineId" = $1`, [id]);
    await cloudMod.sweep(cloud);
    const r = await row(id);
    assert.deepEqual([r.state, r.pausedFor], ["paused", "silent"]);
    assert.ok(r.idleSince, "the pause started the clock");
    fake.set(p, "stopped");
    await db.query(`update cloud_machine set "idleSince" = "idleSince" - interval '25 hours' where id = $1`, [id]);
    await cloudMod.sweep(cloud);
    await cloudMod.sweep(cloud);
    assert.equal((await row(id)).state, "saved");
  });

  test("an open run counts to its last heartbeat and five minutes more; a silent machine is paused and closed there", async () => {
    const { id, p } = await running();
    await db.query(`update machine_run set "startedAt" = now() - interval '2 hours', "lastSeenAt" = now() - interval '1 hour' where "machineId" = $1`, [id]);
    const [open] = await runs(id);
    assert.equal(Math.round(meter.spent([open], 0, Date.now() + 1).seconds / 60), 65);
    const [listed] = (await plane.listMachines(cloud, USER)).machines;
    assert.equal(Math.round(listed.seconds / 60), 65);
    assert.equal(Math.round(listed.cents), 11, "65 minutes at 10 cents an hour");
    await cloudMod.sweep(cloud);
    const [closed] = await runs(id);
    assert.equal(closed.endedAt.getTime(), closed.lastSeenAt.getTime());
    assert.deepEqual([(await row(id)).state, fake.held(p).state], ["paused", "stopping"]);
  });

  test("delete ends the run and takes the machine and its snapshot; asking again is no error", async () => {
    const { id, p } = await running();
    await plane.deleteMachine(cloud, USER, id);
    assert.equal((await row(id)).state, "deleted");
    assert.equal(fake.held(p), undefined);
    assert.notEqual((await runs(id))[0].endedAt, null);
    await plane.deleteMachine(cloud, USER, id);
    assert.deepEqual((await plane.listMachines(cloud, USER)).machines, []);

    const saved = await running();
    await db.query(`update cloud_machine set state = 'saved', "providerId" = null, saved = $2 where id = $1`, [
      saved.id,
      JSON.stringify({ snapshot: "wain-task-gone", ready: true }),
    ]);
    fake.images.add("wain-task-gone");
    await plane.deleteMachine(cloud, USER, saved.id);
    assert.equal(fake.images.has("wain-task-gone"), false);
    assert.deepEqual([(await row(saved.id)).state, (await row(saved.id)).saved], ["deleted", null]);
  });

  test("Delete durably claims the original row before removing resources and never closes a replacement run", async () => {
    const { id, p } = await running();
    const [originalRun] = await runs(id);
    const original = await fake.provider.get(p);
    const replacement = await fake.provider.create([]);
    const replacementRun = crypto.randomUUID();
    const remove = fake.provider.delete;
    cloud.provider = {
      ...fake.provider,
      async delete(machine) {
        const claimed = await row(id);
        assert.equal(claimed.retirement.providerId, p);
        assert.equal(claimed.retirement.runId, originalRun.id);
        await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "retirement_pending" });
        await cloudMod.sweep(cloud, USER);
        assert.deepEqual((await row(id)).retirement, claimed.retirement);
        await remove(machine);
        await db.query(`update cloud_machine set "providerId" = $2 where id = $1`, [id, replacement.id]);
        await db.query(`update machine_run set "endedAt" = now() where id = $1`, [originalRun.id]);
        await db.query(
          `insert into machine_run (id, "organizationId", "userId", "machineId", size, "startedAt", "lastSeenAt", "perHourCents")
            values ($1, $2, $3, $4, '2cpu-4gb', now(), now(), 5)`, [replacementRun, ORG, USER, id],
        );
      },
    };

    await assert.rejects(plane.deleteMachine(cloud, USER, id), { code: "retirement_pending" });
    assert.equal((await row(id)).providerId, replacement.id);
    assert.equal((await runs(id)).find((r) => r.id === replacementRun).endedAt, null);
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "unverified" });
    assert.ok(!fake.held(original.id));
    assert.ok(fake.held(replacement.id));
    assert.equal(fake.calls.filter(({ op }) => op === "delete").length, 1);
  });

  test("Delete rejects a replacement installed while it reads the original snapshot IDs", async () => {
    const { id, p } = await running();
    const current = await fake.provider.get(p);
    const replacement = await fake.provider.create([]);
    const snapshot = cloudMod.snapshotName(id);
    await fake.provider.snapshot(current, snapshot);
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, { snapshot, ready: true }]);
    const readIds = fake.provider.snapshotIds;
    cloud.provider = {
      ...fake.provider,
      async snapshotIds(name) {
        const ids = await readIds(name);
        await db.query(`update cloud_machine set "providerId" = $2 where id = $1`, [id, replacement.id]);
        return ids;
      },
    };
    await assert.rejects(plane.deleteMachine(cloud, USER, id, undefined, p), { code: "retirement_pending" });
    assert.equal((await row(id)).retirement, null);
    assert.ok(fake.held(p) && fake.held(replacement.id) && fake.images.has(snapshot));
    assert.ok(!fake.calls.some(({ op }) => op === "delete" || op === "deleteSnapshotById"));
  });

  test("a delayed reserved Delete cannot claim the owner that replaced it", async () => {
    const { id, p } = await running();
    const replacement = await fake.provider.create([]);
    const newSnapshot = cloudMod.snapshotName(id);
    await fake.provider.snapshot(replacement, newSnapshot);
    await db.query(`update cloud_machine set "providerId" = $2, saved = $3 where id = $1`, [
      id, replacement.id, { snapshot: newSnapshot, ready: true },
    ]);
    const before = fake.calls.length;

    await assert.rejects(plane.deleteMachine(cloud, USER, id, undefined, p), { code: "retirement_owner_changed" });
    await assert.rejects(plane.machineRetirement(cloud, USER, id, p), { code: "retirement_owner_changed" });
    assert.equal(fake.calls.length, before);
    const current = await row(id);
    assert.deepEqual([current.providerId, current.retirement, current.saved.snapshot], [replacement.id, null, newSnapshot]);
    assert.ok(fake.held(replacement.id) && fake.images.has(newSnapshot));
    assert.equal((await runs(id)).at(-1).endedAt, null);
    await assert.rejects(plane.deleteMachine(cloud, OTHER_USER, id, undefined, p), { code: "not_found" });
  });

  test("Delete waits for the current snapshot attempt even when an older snapshot failed", async () => {
    const { id, p } = await running();
    const older = cloudMod.snapshotName(id, "old-attempt");
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    await fake.provider.snapshot(await fake.provider.get(p), older, "old-attempt");
    const [failedId] = await fake.provider.snapshotIds(older);
    await db.query(`update cloud_machine set "idleSince" = now() - interval '25 hours', saved = $2 where id = $1`, [
      id, { snapshot: older, attempt: { request: "old-attempt" } },
    ]);
    const submitted = Promise.withResolvers();
    const resumed = Promise.withResolvers();
    const snapshotNow = fake.provider.snapshot;
    const status = fake.provider.snapshotState;
    cloud.provider = {
      ...fake.provider,
      async snapshotState(name) {
        return name === older ? "failed" : status(name);
      },
      async snapshot(machine, name, requestId) {
        submitted.resolve({ name, requestId });
        await resumed.promise;
        return snapshotNow(machine, name, requestId);
      },
    };
    const sweeping = cloudMod.sweep(cloud, USER);
    const { name, requestId } = await submitted.promise;
    try {
      assert.notEqual(name, older);
      assert.equal(name, cloudMod.snapshotName(id, requestId));
      assert.deepEqual((await row(id)).saved.obsoleteSnapshotIds, [failedId]);
      assert.equal((await row(id)).saved.legacySave, undefined);
      const before = fake.calls.length;
      await assert.rejects(plane.deleteMachine(cloud, USER, id, undefined, p), { code: "retirement_pending" });
      assert.ok(!fake.calls.slice(before).some(({ op }) => ["snapshotIds", "delete", "deleteSnapshotById"].includes(op)));
      assert.equal((await row(id)).retirement.snapshotIds, null);
      assert.equal((await row(id)).retirement.saved.attempt.request, requestId);
    } finally {
      resumed.resolve();
      await sweeping;
    }
    const [newSnapshotId] = await fake.provider.snapshotIds(name);
    assert.notEqual(newSnapshotId, failedId);
    await plane.deleteMachine(cloud, USER, id, undefined, p);
    assert.equal((await row(id)).state, "deleted");
    assert.deepEqual(fake.calls.filter(({ op }) => op === "deleteSnapshotById").map(({ arg }) => arg), [newSnapshotId, failedId]);
  });

  test("sweep resumes an exact Delete claim after the owner disappears before its late snapshot is visible", async () => {
    const { id, p } = await running();
    const original = await fake.provider.get(p);
    const originalRun = (await runs(id))[0];
    const attempt = { request: "owner-lost-save" };
    const snapshot = cloudMod.snapshotName(id, attempt.request);
    const saved = { snapshot, attempt };
    const unrelated = cloudMod.snapshotName(id, "fixture-unrelated-image");
    await fake.provider.snapshot(original, unrelated, "fixture-unrelated-image");
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, saved]);

    await assert.rejects(plane.deleteMachine(cloud, USER, id, undefined, p), { code: "retirement_pending" });
    const claim = (await row(id)).retirement;
    assert.deepEqual([claim.providerId, claim.saved, claim.snapshotIds, claim.runId], [p, saved, null, originalRun.id]);
    await fake.provider.delete(original);
    cloud = { ...cloud, provider: { ...fake.provider } };
    await cloudMod.sweep(cloud, USER);
    assert.deepEqual((await row(id)).retirement, claim);
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id, p), { retirement: "unverified" });

    fake.images.add(snapshot);
    const [snapshotId] = await fake.provider.snapshotIds(snapshot);
    const replacement = await fake.provider.create([]);
    await db.query(`update cloud_machine set "providerId" = $2 where id = $1`, [id, replacement.id]);
    await assert.rejects(plane.machineRetirement(cloud, USER, id, p), { code: "retirement_owner_changed" });
    await cloudMod.sweep(cloud, USER);
    assert.equal((await row(id)).providerId, replacement.id);
    assert.ok(fake.held(replacement.id));
    assert.ok(fake.images.has(snapshot));
    assert.ok(fake.images.has(unrelated));

    // Restore the claimed row after the fault to exercise the original recovery.
    await db.query(`update cloud_machine set "providerId" = $2 where id = $1`, [id, p]);
    await cloudMod.sweep(cloud, USER);
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id, p), { retirement: "retired" });
    assert.deepEqual([(await row(id)).state, (await row(id)).retirement], ["deleted", null]);
    assert.equal((await runs(id))[0].endedAt instanceof Date, true);
    assert.ok(fake.held(replacement.id));
    assert.ok(fake.images.has(unrelated));
    assert.deepEqual(fake.calls.filter(({ op }) => op === "deleteSnapshotById").map(({ arg }) => arg), [snapshotId]);
  });

  test("legacy saves with a reused name or no attempt ID migrate without trusting a ready legacy image", async () => {
    const { id, p } = await running();
    const snapshot = cloudMod.snapshotName(id);
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    await fake.provider.snapshot(await fake.provider.get(p), snapshot, "older");
    await db.query(`update cloud_machine set "idleSince" = now() - interval '25 hours', saved = $2 where id = $1`, [
      id, { snapshot, attempt: { request: "uncertain-new-attempt" } },
    ]);
    await assert.rejects(plane.deleteMachine(cloud, USER, id, undefined, p), { code: "retirement_snapshot_unverified" });
    assert.equal((await row(id)).retirement, null);
    const asked = Date.now();
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, { snapshot, asked }]);

    await cloudMod.sweep(cloud, USER);
    const retry = (await row(id)).saved;
    assert.notEqual(retry.snapshot, snapshot);
    assert.equal(retry.snapshot, cloudMod.snapshotName(id, retry.attempt.request));
    assert.deepEqual(retry.legacySave, { snapshot, providerId: p, asked });
    assert.equal(retry.ready, undefined);
    assert.ok(fake.held(p));
    assert.ok(fake.images.has(snapshot));
    await cloudMod.sweep(cloud, USER);
    assert.deepEqual([(await row(id)).state, (await row(id)).saved.snapshot], ["saved", retry.snapshot]);
    await plane.resumeMachine(cloud, USER, id, SITE);
    const replacement = (await row(id)).providerId;
    assert.notEqual(replacement, p);
    assert.equal(fake.held(replacement).image, retry.snapshot);
    fake.set(replacement, "running");
    await confirmSnapshotWake(replacement, id);
    assert.deepEqual((await row(id)).saved, { snapshot: null, legacySave: retry.legacySave });
    assert.ok(fake.images.has(snapshot));
    assert.equal(fake.images.has(retry.snapshot), false);
    await plane.deleteMachine(cloud, USER, id, undefined, replacement);
    assert.equal((await row(id)).state, "deleted");
    assert.deepEqual((await row(id)).saved, { snapshot: null, legacySave: retry.legacySave });
    assert.ok(fake.images.has(snapshot));
  });

  test("control plane retries the original snapshot after Delete loses the owner", async () => {
    const { id, p } = await running();
    const snapshot = cloudMod.snapshotName(id);
    await fake.provider.snapshot(await fake.provider.get(p), snapshot);
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, { snapshot, ready: true }]);
    const [original] = await fake.provider.snapshotIds(snapshot);
    const attempts = [];
    cloud.provider = {
      ...fake.provider,
      async deleteSnapshotById(snapshotId) {
        attempts.push(snapshotId);
        throw new ProviderError(502, "fixture_snapshot_unavailable", "Retry the snapshot.");
      },
    };
    await assert.rejects(plane.deleteMachine(cloud, USER, id), { code: "fixture_snapshot_unavailable" });
    assert.equal(fake.held(p), undefined);
    assert.ok(fake.images.has(snapshot));
    assert.deepEqual((await row(id)).retirement.snapshotIds, [original]);

    await cloudMod.sweep(cloud, USER);
    assert.equal((await row(id)).providerId, p);
    cloud = { ...cloud, provider: fake.provider };
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "retired" });
    assert.equal(fake.images.has(snapshot), false);
    assert.deepEqual([(await row(id)).state, (await row(id)).retirement], ["deleted", null]);
    assert.notEqual((await runs(id))[0].endedAt, null);
    assert.deepEqual(attempts, [original, original]);
    assert.deepEqual(fake.calls.filter(({ op }) => op === "deleteSnapshotById").map(({ arg }) => arg), [original]);
    assert.equal(fake.calls.filter(({ op }) => op === "delete").length, 1);
  });

  test("Delete waits while a wake restores a new provider machine from the snapshot", async () => {
    const { id, p } = await running();
    const snapshot = cloudMod.snapshotName(id);
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, { snapshot, ready: true }]);
    await fake.provider.snapshot(await fake.provider.get(p), snapshot);
    await fake.provider.delete(await fake.provider.get(p));
    const create = fake.provider.create;
    cloud.provider = {
      ...fake.provider,
      async create(...args) {
        assert.equal((await row(id)).providerId, null);
        await assert.rejects(plane.deleteMachine(cloud, USER, id), { code: "retirement_pending" });
        assert.equal((await row(id)).retirement, null);
        assert.ok(fake.images.has(snapshot));
        return create(...args);
      },
    };

    await plane.resumeMachine(cloud, USER, id, SITE);
    const current = await row(id);
    assert.equal(current.state, "awake");
    assert.ok(fake.held(current.providerId));
    assert.equal((await runs(id)).at(-1).endedAt, null);
  });

  test("retirement reconciles a restored machine only after both resources are confirmed absent", async () => {
    const { id, p } = await running();
    const snapshot = cloudMod.snapshotName(id);
    const saved = { snapshot, ready: true };
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, saved]);
    fake.images.add(snapshot);
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "active" });

    await fake.provider.delete(await fake.provider.get(p));
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "unverified" });
    const pending = await row(id);
    assert.deepEqual([pending.state, pending.providerId, pending.saved], ["awake", p, saved]);
    assert.ok(fake.images.has(snapshot));

    fake.images.delete(snapshot);
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "retired" });
    const complete = await row(id);
    assert.deepEqual([complete.state, complete.providerId, complete.saved], ["deleted", null, null]);
    assert.notEqual((await runs(id))[0].endedAt, null);
    assert.equal(fake.calls.filter(({ op }) => op === "delete").length, 1);
    assert.ok(!fake.calls.some(({ op }) => op === "deleteSnapshot"));
  });

  test("retirement follows the recorded machine after sweep leaves a snapshot-only row", async () => {
    const { id, p } = await running();
    const snapshot = cloudMod.snapshotName(id);
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, { snapshot, ready: true }]);
    fake.images.add(snapshot);
    await fake.provider.delete(await fake.provider.get(p));
    await cloudMod.sweep(cloud, USER);

    const saved = await row(id);
    assert.deepEqual([saved.state, saved.providerId, saved.saved], ["saved", null, { snapshot, ready: true, previousProviderId: p }]);
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "unverified" });
    fake.images.delete(snapshot);
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "retired" });
    const complete = await row(id);
    assert.deepEqual([complete.state, complete.providerId, complete.saved], ["deleted", null, null]);
    assert.equal(fake.calls.filter(({ op }) => op === "delete").length, 1);
    assert.ok(!fake.calls.some(({ op }) => op === "deleteSnapshot"));
  });

  test("retirement waits for the former machine while an idle save deletes it", async () => {
    const { id, p } = await running();
    const snapshot = cloudMod.snapshotName(id);
    await db.query(`update cloud_machine set state = 'paused', "idleSince" = now() - interval '25 hours', saved = $2 where id = $1`, [
      id, { snapshot, ready: true },
    ]);
    const remove = fake.provider.delete;
    cloud.provider = {
      ...fake.provider,
      async delete(machine) {
        const current = await row(id);
        assert.deepEqual([current.providerId, current.saved.previousProviderId], [null, p]);
        assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "unverified" });
        assert.equal((await row(id)).state, "saved");
        await remove(machine);
      },
    };
    await cloudMod.sweep(cloud, USER);
    assert.equal(fake.held(p), undefined);
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "retired" });
  });

  test("an absence check cannot retire a snapshot-only row that wakes during lookup", async () => {
    const { id, p } = await running();
    const snapshot = cloudMod.snapshotName(id);
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [id, { snapshot, ready: true }]);
    await fake.provider.delete(await fake.provider.get(p));
    await cloudMod.sweep(cloud, USER);
    const readSnapshot = fake.provider.snapshotState;
    let replacement;
    // A restored machine wakes and gets a new provider ID after retirement reads the old row.
    cloud.provider = {
      ...fake.provider,
      async snapshotState(name) {
        const result = await readSnapshot(name);
        fake.images.add(snapshot);
        await plane.resumeMachine(cloud, USER, id, SITE);
        replacement = (await row(id)).providerId;
        return result;
      },
    };

    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "unverified" });
    const current = await row(id);
    assert.deepEqual([current.state, current.providerId, current.saved.snapshot], ["awake", replacement, snapshot]);
    assert.ok(fake.held(replacement));
    assert.equal((await runs(id)).at(-1).endedAt, null);
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "active" });
  });

  test("an org out of credit has a busy machine paused at its next beat, kept, and woken by itself once it can pay", async () => {
    const { id, p } = await running();
    const idle = await running();
    await beat(p, id, { busy: true });
    assert.equal((await row(id)).state, "awake");

    standings.set(ORG, { plan: "plus", trial: false, leftCents: 0 });
    assert.equal(await meter.spentOut(billing, ORG), true);
    assert.equal((await beat(p, id, { busy: true })).status, 204);
    assert.equal((await beat(idle.p, idle.id, idleFor(30))).status, 204);
    let r = await row(id);
    assert.deepEqual([r.state, r.pausedFor, r.resumeTurn, r.providerId], ["paused", "no_credit", true, p]);
    assert.deepEqual([(await row(idle.id)).pausedFor, (await row(idle.id)).resumeTurn], ["no_credit", false]);
    assert.ok((await runs(id))[0].endedAt, "its run ended, so it stops costing");

    // Kept as it is however long, to finish its turn.
    fake.set(p, "stopped");
    fake.set(idle.p, "stopped");
    await db.query(`update cloud_machine set "idleSince" = now() - interval '30 days' where id = $1`, [id]);
    await cloudMod.sweep(cloud);
    assert.deepEqual([(await row(id)).state, (await row(id)).providerId], ["paused", p]);
    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "out_of_time" });
    await plane.wakeFunded(cloud, SITE);
    assert.equal((await row(id)).state, "paused", "still out: left for a later minute");

    standings.set(ORG, { plan: "plus", trial: false, leftCents: 1000 });
    await plane.wakeFunded(cloud, SITE);
    r = await row(id);
    assert.deepEqual([r.state, r.providerId, r.resumeTurn, r.pausedFor], ["awake", p, false, null]);
    assert.equal(fake.held(p).state, "starting");
    assert.equal((await runs(id)).length, 2);
    assert.equal((await row(idle.id)).state, "paused", "an idle one waits for its next message");
  });

  test("one org at zero pauses no other's machines", async () => {
    const { id, p } = await running();
    standings.set(ORG2, { plan: "free", trial: false, leftCents: 0 });
    await beat(p, id, { busy: true });
    assert.equal((await row(id)).state, "awake");
  });

  test("the awake cap: 3 on the trial, the plan's own after, paused machines not counted", async () => {
    standings.set(ORG, { plan: "free", trial: true, leftCents: 500 });
    const first = await running();
    for (let i = 0; i < 2; i++) await start();
    await assert.rejects(start(), { status: 429, code: "machine_cap", message: "Plorigo has 3 of 3 Cloud machines awake. Try again when one pauses." });
    await beat(first.p, first.id, idleFor(600));
    await start();
    await assert.rejects(start(), { code: "machine_cap" });

    standings.set(ORG, { plan: "free", trial: false, leftCents: 500 });
    for (let i = 0; i < 7; i++) await start();
    await assert.rejects(start(), { message: "Plorigo has 10 of 10 Cloud machines awake. Try again when one pauses." });
    fake.set((await row(first.id)).providerId, "stopped");
    await assert.rejects(plane.resumeMachine(cloud, USER, first.id, SITE), { code: "machine_cap" }, "a wake counts too");

    standings.set(ORG, { plan: "pro", trial: false, leftCents: 500 });
    for (let i = 0; i < 20; i++) await start();
    await assert.rejects(start(), { message: "Plorigo has 30 of 30 Cloud machines awake. Try again when one pauses." });
  });

  test("two starts at once can't both pass the cap", async () => {
    standings.set(ORG, { plan: "free", trial: true, leftCents: 500 });
    for (let i = 0; i < 2; i++) await start();
    const both = await Promise.allSettled([start(), start()]);
    assert.deepEqual(both.map((s) => s.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(await count("machine_run"), 3);
  });

  test("only its starter wakes a machine, never an admin; an admin can delete it", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, 'admin', now())`, [`${ORG}-m2`, ORG, OTHER_USER]);
    try {
      // Waking answers the serve token, which runs the repo under the starter's GitHub grant.
      await assert.rejects(plane.resumeMachine(cloud, OTHER_USER, id, SITE), { code: "not_found" });
      assert.deepEqual((await plane.listMachines(cloud, OTHER_USER)).machines, []);
      await plane.deleteMachine(cloud, OTHER_USER, id);
      assert.equal((await row(id)).state, "deleted");
    } finally {
      await db.query(`delete from member where id = $1`, [`${ORG}-m2`]);
    }
  });

  test("a starter who left the org can't list or wake its machines, nor the wake job for them", async () => {
    const { id, p } = await running();
    await beat(p, id, { busy: true });
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 0 });
    await beat(p, id, { busy: true });
    assert.deepEqual([(await row(id)).pausedFor, (await row(id)).resumeTurn], ["no_credit", true]);
    fake.set(p, "stopped");
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 1000 });
    await db.query(`delete from member where id = $1`, [`${ORG}-m`]);
    try {
      assert.deepEqual((await plane.listMachines(cloud, USER)).machines, []);
      await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "not_found" });
      await plane.wakeFunded(cloud, SITE);
      assert.equal((await row(id)).state, "paused");
      await plane.deleteMachine(cloud, USER, id);
      assert.equal((await row(id)).state, "deleted", "their own machine they can still stop");
    } finally {
      await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, 'owner', now())`, [`${ORG}-m`, ORG, USER]);
    }
  });

  test("two wakes at once wake a machine once, and make a saved task's machine once", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    const woken = await Promise.all([1, 2].map(() => plane.resumeMachine(cloud, USER, id, SITE)));
    assert.ok(woken.every((w) => w.machine.id === id && w.machine.token === hmac(`serve-token:${id}`)));
    assert.equal(fake.calls.filter((c) => c.op === "resume").length, 1);
    assert.equal((await runs(id)).filter((r) => !r.endedAt).length, 1);

    fake.set(p, "running");
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    await db.query(`update cloud_machine set "idleSince" = now() - interval '25 hours' where id = $1`, [id]);
    await cloudMod.sweep(cloud);
    await cloudMod.sweep(cloud);
    assert.equal((await row(id)).state, "saved");
    const creates = fake.calls.filter((c) => c.op === "create").length;
    await Promise.all([1, 2].map(() => plane.resumeMachine(cloud, USER, id, SITE)));
    assert.equal(fake.calls.filter((c) => c.op === "create").length, creates + 1, "one machine from the snapshot");
    const r = await row(id);
    assert.equal(r.state, "awake");
    assert.ok(fake.held(r.providerId));
    assert.equal((await runs(id)).filter((x) => !x.endedAt).length, 1);
  });

  test("a wake that fails puts the row back as it was and bills nothing", async () => {
    const { id, p } = await running();
    await beat(p, id, idleFor(600));
    fake.set(p, "stopped");
    // Fails at the resume itself, after the wake was admitted.
    const resume = fake.provider.resume;
    fake.provider.resume = async () => {
      fake.provider.resume = resume;
      throw new ProviderError(502, "down", "down");
    };
    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "down" });
    const r = await row(id);
    assert.deepEqual([r.state, r.pausedFor], ["paused", "idle"]);
    assert.equal((await runs(id)).length, 1, "the failed wake's run is taken back");
  });

  test("an org with machine history can't be deleted out from under it", async () => {
    const { id } = await running();
    await assert.rejects(db.query(`delete from organization where id = $1`, [ORG]), /foreign key constraint "cloud_machine_organizationId_fkey"/);
    assert.ok(await row(id));
  });

  test("a failed create takes its run and row back", async () => {
    fake.failNext(new ProviderError(502, "down", "down"));
    await assert.rejects(start());
    assert.equal(await count("machine_run"), 0);
    assert.equal(await count("cloud_machine"), 0);
  });

  test("a failed wake leaves a run it didn't open alone", async () => {
    // Awake with its run open, the machine stopping before a sweep saw it:
    // the wake finds the run already open, and its failure must not take it.
    const { id, p } = await running();
    fake.set(p, "stopping");
    const [before] = await runs(id);
    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "not_stopped" });
    const after = await runs(id);
    assert.deepEqual([after.length, after[0].id, after[0].endedAt], [1, before.id, null]);
  });

  test("a provider's start limit answers that Cloud is busy; a refusal answers its own line", async () => {
    const busy = await cloudMod.answer("fake", async () => {
      throw new ProviderError(429, "rate_limited", "starts per minute");
    });
    assert.equal(busy.status, 429);
    assert.deepEqual(await busy.json(), { error: "cloud_busy", message: "Cloud is busy. Try again in a minute." });
    standings.delete(ORG);
    const refused = await cloudMod.answer("fake", () => start());
    assert.equal(refused.status, 402);
    assert.deepEqual(await refused.json(), { error: "no_plan", message: "Plorigo has no Cloud plan or credit." });
  });
});
