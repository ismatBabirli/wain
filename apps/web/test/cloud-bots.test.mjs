import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import { fakeGitHub } from "./fake-github.mjs";

/// Bots on Wain Cloud (#258) against the fake provider, a fake billing, a
/// fake GitHub and a real Postgres: a bot's own machine made, paused and
/// never saved, woken for its routines, held for the awake cap, skipped at
/// $0, kept paused off Plus or Pro, resized, its disk grown to 20 GB, its
/// lines before and after the 30-day deletion, its repo tokens, and the Bots
/// card. Needs a throwaway database, which it migrates and writes to:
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
    counted.push(JSON.parse(init.body));
    return new Response("{}");
  }
  return realFetch(url, init);
};
/// Counts are fire-and-forget; one tick lets them land.
const settled = () => new Promise((r) => setImmediate(r));
/// Each count of `event` sent, by its own properties.
const props = (event) =>
  counted.filter((c) => c.event === event).map(({ properties: { source: _, $process_person_profile: __, ...p } }) => p);

const DB = process.env.WAIN_TEST_DATABASE_URL;
const local = DB && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(DB).hostname);
const skip = !DB ? "set WAIN_TEST_DATABASE_URL to a throwaway Postgres" : !local && "WAIN_TEST_DATABASE_URL is not local";

const SECRET = "cloud-bots-secret";
const hmac = (what) => createHmac("sha256", SECRET).update(what).digest("hex");
const PLAN = { image: "wain-cloud", port: 7417, idleSeconds: 900 };
const SITE = "http://site";
const APP_ID = "4343";
const GiB = 2 ** 30;

describe("cloud bots", { skip }, () => {
  const tag = randomBytes(4).toString("hex");
  const USER = `cb-${tag}`;
  const MEMBER = `cbm-${tag}`;
  const ORG = `cborg-${tag}`;
  const ORG2 = `cborg2-${tag}`;
  const OWNER = `BotOwner-${tag}`;
  const STRANGER = `Stranger-${tag}`;
  const REPO = `${OWNER}/app`;
  const [OWNER_ID, INSTALL, REPO_ID, OCTO, STRANGER_ID, INSTALL2, REPO2_ID] = [9_200_001, 9_200_002, 9_200_003, 9_200_004, 9_200_005, 9_200_006, 9_200_007];
  let db, gh, plane, cloudMod, github, fakeProvider, fake, cloud;
  const standings = new Map();
  const billing = { standing: async (org) => standings.get(org) ?? null };

  before(async () => {
    process.env.DATABASE_URL = DB;
    const migrate = spawnSync("node_modules/.bin/auth", ["migrate", "--config", "src/lib/auth.ts", "-y"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, DATABASE_URL: DB, BETTER_AUTH_SECRET: "cloud-bots-secret-cloud-bots-secret" },
      encoding: "utf8",
    });
    assert.equal(migrate.status, 0, migrate.stdout + migrate.stderr);
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    gh = await fakeGitHub({ appId: APP_ID, publicKey: publicKey.export({ type: "spki", format: "pem" }) });
    gh.installations.set(INSTALL, { account: { id: OWNER_ID, login: OWNER, type: "Organization" }, selection: "all" });
    gh.installations.set(INSTALL2, { account: { id: STRANGER_ID, login: STRANGER, type: "Organization" }, selection: "all" });
    gh.repos.set(REPO_ID, { name: REPO, installation: INSTALL });
    gh.repos.set(REPO2_ID, { name: `${STRANGER}/app`, installation: INSTALL2 });
    gh.users.set(OCTO, { login: `octo-${tag}`, push: new Set([REPO_ID, REPO2_ID]), admin: new Set() });
    Object.assign(process.env, {
      WAIN_GITHUB_API_URL: gh.url,
      GITHUB_APP_ID: APP_ID,
      GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    plane = await import("../src/lib/cloud/machines.ts");
    cloudMod = await import("../src/lib/cloud/cloud.ts");
    github = await import("../src/lib/cloud/github.ts");
    ({ fakeProvider } = await import("../src/lib/cloud/fake.ts"));
    db = new pg.Client({ connectionString: DB });
    await db.connect();
    for (const id of [USER, MEMBER]) {
      await db.query(
        `insert into "user" (id, name, email, "emailVerified", "githubLogin", "createdAt", "updatedAt") values ($1, 'T', $2, true, $3, now(), now())`,
        [id, `${id}@example.com`, id === USER ? `octo-${tag}` : null],
      );
    }
    await db.query(`insert into "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") values ($1, $2, 'github', $3, now(), now())`, [
      `${USER}-gh`,
      String(OCTO),
      USER,
    ]);
    for (const [org, name] of [[ORG, "Plorigo"], [ORG2, "Side Projects"]]) {
      await db.query(`insert into organization (id, name, slug, "createdAt") values ($1, $2, $1, now())`, [org, name]);
    }
    for (const [org, user, role] of [[ORG, USER, "owner"], [ORG2, USER, "owner"], [ORG, MEMBER, "member"]]) {
      await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, $4, now())`, [`${org}-${user}`, org, user, role]);
    }
    await db.query(`insert into org_github_account (id, "organizationId", "githubAccountId", login, "verifiedAt", "createdAt") values ($1, $2, ${OWNER_ID}, $3, now(), now())`, [
      `${ORG}-gh`,
      ORG,
      OWNER.toLowerCase(),
    ]);
  });

  after(async () => {
    for (const t of ["machine_run", "cloud_machine", "cloud_settings"]) await db?.query(`delete from ${t} where "organizationId" in ($1, $2)`, [ORG, ORG2]);
    await db?.query(`delete from organization where id in ($1, $2)`, [ORG, ORG2]);
    for (const id of [USER, MEMBER]) {
      await db?.query(`delete from "account" where "userId" = $1`, [id]);
      await db?.query(`delete from "user" where id = $1`, [id]);
    }
    await db?.end();
    await gh?.close();
    globalThis.fetch = realFetch;
    const { pool } = await import("../src/lib/db.ts");
    await pool.end();
  });

  beforeEach(async () => {
    fake = fakeProvider(PLAN);
    cloud = { provider: fake.provider, secret: SECRET, billing };
    standings.clear();
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 2000 });
    counted.length = 0;
    for (const t of ["machine_run", "cloud_machine", "cloud_settings"]) await db.query(`delete from ${t} where "organizationId" in ($1, $2)`, [ORG, ORG2]);
  });

  const row = async (id) => (await db.query(`select *, xmin::text as revision from cloud_machine where id = $1`, [id])).rows[0];
  const runs = async (id) => (await db.query(`select * from machine_run where "machineId" = $1 order by "startedAt"`, [id])).rows;
  const machineCall = (handler, providerId, id, body) =>
    cloudMod.machineRoute(() => cloud, handler)(
      new Request("http://x/api/cloud/x", {
        method: "POST",
        headers: { Authorization: `Bearer ${hmac(`machine:${id}`)}` },
        body: JSON.stringify({ sandbox: providerId, ...body }),
      }),
    );
  const beat = (p, id, body) => machineCall(cloudMod.heartbeat, p, id, body);
  const idleFor = (seconds) => ({ busy: false, idle: { idle: true, idleSeconds: seconds } });
  const newBot = (body = {}) => plane.startMachine(cloud, USER, SITE, { kind: "bot", name: "Designer", ...body });
  /// A bot's machine the provider says runs.
  async function runningBot(body) {
    const { machine } = await newBot(body);
    const p = (await row(machine.id)).providerId;
    fake.set(p, "running");
    return { id: machine.id, p };
  }
  /// A bot's machine paused idle, its provider machine stopped.
  async function pausedBot(body) {
    const b = await runningBot(body);
    await beat(b.p, b.id, idleFor(700));
    assert.equal((await row(b.id)).state, "paused");
    fake.set(b.p, "stopped");
    return b;
  }
  const listed = async (id) => (await plane.listMachines(cloud, USER)).machines.find((m) => m.id === id);
  const soon = (seconds) => new Date(Date.now() + seconds * 1000);

  test("a bot's machine: its org on Plus picked, a 10 GB disk, no repo grant, its author and zone, listed with its face", async () => {
    const started = await newBot({ avatar: { shape: "blob", hue: 210 }, timezone: "Europe/Istanbul", device: "iphone", agent: "claude_code" });
    assert.equal(started.machine.kind, "bot");
    assert.equal(started.machine.token, hmac(`serve-token:${started.machine.id}`));
    const r = await row(started.machine.id);
    assert.deepEqual([r.kind, r.organizationId, r.slug, r.title, r.size, r.state], ["bot", ORG, "", "Designer", "4cpu-8gb", "awake"]);
    assert.deepEqual(r.avatar, { shape: "blob", hue: 210 });
    const held = fake.held(r.providerId);
    assert.equal(held.diskGiB, 10);
    assert.equal(held.tag, undefined, "no grant to tie a tag to");
    const json = JSON.parse(held.files.find((f) => f.path === ".wain/cloud.json").content);
    assert.deepEqual(json, {
      url: `${SITE}/api/cloud`,
      secret: hmac(`machine:${r.id}`),
      kind: "bot",
      github: { author: { name: `octo-${tag}`, email: `${OCTO}+octo-${tag}@users.noreply.github.com` } },
      timezone: "Europe/Istanbul",
    });
    assert.equal((await runs(r.id))[0].perHourCents, 10);
    const view = await listed(r.id);
    assert.deepEqual([view.kind, view.repo, view.phase], ["bot", "", "awake"]);
    assert.deepEqual(view.bot, { name: "Designer", avatar: { shape: "blob", hue: 210 }, line: null, skipped: null });
    await settled();
    assert.deepEqual(props("cloud_bot_created"), [{ size: "4cpu-8gb", device: "iphone" }]);
    await assert.rejects(newBot({ name: "  " }), { code: "invalid_name" });
    await assert.rejects(newBot({ kind: "pet" }), { code: "invalid_kind" });
    await assert.rejects(newBot({ host: "boat" }), { code: "invalid_host" });
    await newBot({ timezone: "Mars/Olympus", device: "toaster" }).then(async ({ machine }) => {
      const files = fake.held((await row(machine.id)).providerId).files;
      assert.equal(JSON.parse(files[1].content).timezone, undefined, "a zone that isn't one is left out");
    });
    await settled();
    assert.equal(props("cloud_bot_created").at(-1).device, "other");
  });

  test("the org: the one on Plus or Pro, asked between two, named by name or slug, and refused on Free with each org's plan", async () => {
    standings.set(ORG2, { plan: "pro", trial: false, leftCents: 12000 });
    await assert.rejects(newBot(), (e) => {
      assert.equal(e.code, "choose_org");
      assert.deepEqual(
        e.details.orgs.map((o) => [o.name, o.plan, o.bots]),
        [["Plorigo", "plus", true], ["Side Projects", "pro", true]],
      );
      return true;
    });
    assert.equal((await row((await newBot({ org: "side projects" })).machine.id)).organizationId, ORG2);
    assert.equal((await row((await newBot({ org: ORG })).machine.id)).organizationId, ORG);
    await assert.rejects(newBot({ org: "Nowhere" }), { code: "no_org" });
    standings.set(ORG, { plan: "free", trial: false, leftCents: 500 });
    standings.delete(ORG2);
    await assert.rejects(newBot(), (e) => {
      assert.equal(e.code, "bots_need_plan");
      assert.equal(e.message, "Bots on Cloud need Plus or Pro.");
      assert.deepEqual(
        e.details.orgs.map((o) => [o.name, o.plan, o.bots]),
        [["Plorigo", "free", false], ["Side Projects", null, false]],
      );
      return true;
    });
  });

  test("the org's default size for bots: set by its owners and admins alone, used unless a size is named", async () => {
    await assert.rejects(plane.setBotSize(cloud, MEMBER, ORG, { defaultSize: "2cpu-4gb" }), { code: "not_admin" });
    await assert.rejects(plane.setBotSize(cloud, USER, ORG, { defaultSize: "16cpu" }), { code: "invalid_size" });
    assert.deepEqual(await plane.setBotSize(cloud, USER, ORG, { defaultSize: "2cpu-4gb" }), { defaultSize: "2cpu-4gb" });
    assert.equal((await row((await newBot()).machine.id)).size, "2cpu-4gb");
    assert.equal((await row((await newBot({ size: "8cpu-16gb" })).machine.id)).size, "8cpu-16gb");
    await plane.setBotSize(cloud, USER, ORG, { defaultSize: "8cpu-16gb" });
    const card = await plane.orgBots(cloud, MEMBER, ORG);
    assert.deepEqual([card.defaultSize, card.manage], ["8cpu-16gb", false]);
    assert.equal((await plane.orgBots(cloud, USER, ORG)).manage, true);
    await assert.rejects(plane.orgBots(cloud, MEMBER, ORG2), { code: "not_found" });
  });

  test("the picker's state says, per org, whether it may run a bot on Cloud and the size one starts at", async () => {
    const { cloudState } = await import("../src/lib/cloud/state.ts");
    await plane.setBotSize(cloud, USER, ORG, { defaultSize: "8cpu-16gb" });
    standings.set(ORG2, { plan: "free", trial: false, leftCents: 500 });
    const orgs = (await cloudState(cloud, USER, null)).orgs.filter((o) => [ORG, ORG2].includes(o.id));
    assert.deepEqual(
      orgs.map((o) => [o.name, o.bots, o.botSize]),
      [["Plorigo", true, "8cpu-16gb"], ["Side Projects", false, "4cpu-8gb"]],
    );
  });

  test("a bot's machine only pauses: a day paused and idle, it is never saved, and wakes on the same machine", async () => {
    const { id, p } = await pausedBot();
    assert.equal((await row(id)).pausedFor, "idle");
    await db.query(`update cloud_machine set "idleSince" = "idleSince" - interval '8 days' where id = $1`, [id]);
    await cloudMod.sweep(cloud);
    await cloudMod.sweep(cloud);
    assert.equal((await row(id)).state, "paused");
    assert.ok(!fake.calls.some((c) => c.op === "snapshot"), "nothing saved");
    const woke = await plane.resumeMachine(cloud, USER, id, SITE);
    assert.equal(woke.machine.state, "starting");
    assert.equal((await row(id)).providerId, p, "the same machine, memory and all");
    assert.equal(fake.calls.filter((c) => c.op === "create").length, 1, "nothing made again");
    assert.equal((await runs(id)).length, 2);
  });

  test("a routine under two minutes away keeps an idle bot awake; the wake job wakes a paused one for it", async () => {
    const { id, p } = await runningBot();
    await beat(p, id, { ...idleFor(700), nextRoutineAt: soon(60).toISOString() });
    assert.equal((await row(id)).state, "awake");
    await beat(p, id, { ...idleFor(700), nextRoutineAt: soon(-3600).toISOString() });
    assert.equal((await row(id)).state, "paused", "a time already past holds nothing up");
    await db.query(`update cloud_machine set state = 'awake' where id = $1`, [id]);
    await db.query(`update machine_run set "endedAt" = null where "machineId" = $1`, [id]);
    await beat(p, id, { ...idleFor(700), nextRoutineAt: soon(1800).toISOString() });
    const r = await row(id);
    assert.equal(r.state, "paused");
    assert.ok(Math.abs(r.wakeAt.getTime() - soon(1800).getTime()) < 5000, "its next routine kept");
    fake.set(p, "stopped");
    await plane.wakeDue(cloud, SITE);
    assert.equal((await row(id)).state, "paused", "not due yet");
    await db.query(`update cloud_machine set "wakeAt" = now() + interval '90 seconds' where id = $1`, [id]);
    await plane.wakeDue(cloud, SITE);
    const woken = await row(id);
    assert.deepEqual([woken.state, woken.wakeAt, fake.held(p).state], ["awake", null, "starting"]);
    assert.equal((await runs(id)).filter((r) => !r.endedAt).length, 1);
    await settled();
    assert.deepEqual(props("cloud_bot_routine"), [{ outcome: "woken" }]);
  });

  test("with the awake cap full a due routine waits, its chat says so, and runs once a machine pauses", async () => {
    standings.set(ORG, { plan: "plus", trial: true, leftCents: 2000 });
    const { id } = await pausedBot();
    const others = [await runningBot({ name: "A" }), await runningBot({ name: "B" }), await runningBot({ name: "C" })];
    await db.query(`update cloud_machine set "wakeAt" = now() + interval '60 seconds' where id = $1`, [id]);
    await plane.wakeDue(cloud, SITE);
    await plane.wakeDue(cloud, SITE);
    assert.equal((await row(id)).state, "paused");
    assert.ok((await row(id)).routines.waiting);
    assert.deepEqual((await listed(id)).bot.line, { kind: "waiting", text: "Waiting for a free Cloud machine" });
    await beat(others[0].p, others[0].id, idleFor(700));
    await plane.wakeDue(cloud, SITE);
    const r = await row(id);
    assert.equal(r.state, "awake");
    assert.equal(r.routines, null, "no longer waiting");
    await settled();
    assert.deepEqual(props("cloud_bot_routine"), [{ outcome: "waiting" }, { outcome: "woken" }]);
  });

  test("at $0 a due routine is skipped with its line, which the machine is told once time is back", async () => {
    const { id, p } = await pausedBot();
    // Fell due ten minutes ago, the org out of time all along.
    const due = soon(-600);
    await db.query(`update cloud_machine set "wakeAt" = $2 where id = $1`, [id, due]);
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 0 });
    await plane.wakeDue(cloud, SITE);
    await plane.wakeDue(cloud, SITE);
    let r = await row(id);
    assert.equal(r.state, "paused");
    assert.deepEqual(r.routines, { skipped: { from: due.toISOString(), line: "Skipped: Plorigo is out of Cloud time." } });
    assert.deepEqual((await listed(id)).bot.skipped, { since: due.toISOString(), line: "Skipped: Plorigo is out of Cloud time." });
    assert.equal((await listed(id)).bot.line.kind, "out_of_time");
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 500 });
    await plane.wakeDue(cloud, SITE);
    r = await row(id);
    assert.equal(r.state, "awake", "its next wake once the org can pay");
    assert.ok(r.routines.skipped.until, "the stretch ended at the wake");
    const ask = async (at) => (await (await machineCall(cloudMod.routineDue, p, id, { due: at.toISOString() })).json()).skip;
    assert.equal(await ask(due), "Skipped: Plorigo is out of Cloud time.");
    assert.equal(await ask(soon(3600)), null, "a slot after the wake runs");
    await settled();
    assert.deepEqual(props("cloud_bot_routine"), [{ outcome: "skipped" }, { outcome: "woken" }]);
    await db.query(`update cloud_machine set routines = jsonb_set(routines, '{skipped,until}', to_jsonb($2::text)) where id = $1`, [id, soon(-7200).toISOString()]);
    assert.equal(await ask(due), null, "forgotten an hour after the wake");
    assert.equal((await row(id)).routines, null);
  });

  test("with no plan or credit, the skip says so; a task's machine has no routines", async () => {
    const { id } = await pausedBot();
    await db.query(`update cloud_machine set "wakeAt" = now() + interval '30 seconds' where id = $1`, [id]);
    standings.delete(ORG);
    await plane.wakeDue(cloud, SITE);
    assert.equal((await row(id)).routines.skipped.line, "Skipped: Plorigo has no Cloud plan or credit.");
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 2000 });
    const task = await plane.startMachine(cloud, USER, SITE, { repo: REPO });
    const r = await row(task.machine.id);
    const res = await machineCall(cloudMod.routineDue, r.providerId, r.id, { due: new Date().toISOString() });
    assert.equal(res.status, 409);
  });

  test("off Plus or Pro a bot pauses, can't wake, says why, isn't deleted, and finishes its turn once back on one", async () => {
    const { id, p } = await runningBot();
    standings.set(ORG, { plan: "free", trial: false, leftCents: 500 });
    await beat(p, id, { busy: true });
    let r = await row(id);
    assert.deepEqual([r.state, r.pausedFor, r.resumeTurn], ["paused", "plan", true]);
    fake.set(p, "stopped");
    assert.deepEqual((await listed(id)).bot.line, {
      kind: "needs_plan",
      text: "Plorigo is on Free. Bots on Cloud need Plus or Pro.",
    });
    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), { code: "bots_need_plan" });
    assert.equal((await row(id)).state, "paused", "the refused wake put it back");
    await plane.wakeFunded(cloud, SITE);
    assert.equal((await row(id)).state, "paused");
    await cloudMod.sweep(cloud);
    assert.ok(fake.held(p), "kept, paused");
    standings.set(ORG, { plan: "pro", trial: false, leftCents: 12000 });
    await plane.wakeFunded(cloud, SITE);
    r = await row(id);
    assert.deepEqual([r.state, r.resumeTurn, r.pausedFor], ["awake", false, null]);
  });

  test("a size change restarts the machine at the new size and rate, asking first while busy", async () => {
    const { id, p } = await runningBot();
    await beat(p, id, { busy: true });
    await assert.rejects(plane.resizeMachine(cloud, USER, id, { size: "8cpu-16gb" }), (e) => {
      assert.equal(e.code, "bot_busy");
      assert.equal(e.message, "Designer is working. Changing its size restarts its machine.");
      return true;
    });
    const done = await plane.resizeMachine(cloud, USER, id, { size: "8cpu-16gb", restart: true });
    assert.deepEqual([done.machine.size, done.machine.state], ["8cpu-16gb", "starting"]);
    assert.deepEqual(fake.held(p).spec, { vcpus: 8, memMiB: 16384 });
    assert.equal((await row(id)).size, "8cpu-16gb");
    const [old, now] = await runs(id);
    assert.ok(old.endedAt);
    assert.deepEqual([now.size, now.perHourCents, now.endedAt], ["8cpu-16gb", 20, null]);
    await settled();
    assert.deepEqual(props("cloud_bot_resized"), [{ size: "8cpu-16gb" }]);

    const paused = await pausedBot({ name: "Sleepy" });
    await plane.resizeMachine(cloud, MEMBER, paused.id, { size: "2cpu-4gb" }).then(
      () => assert.fail("a member who didn't start it can't"),
      (e) => assert.equal(e.code, "not_found"),
    );
    await plane.resizeMachine(cloud, USER, paused.id, { size: "2cpu-4gb" });
    const r = await row(paused.id);
    assert.deepEqual([r.state, r.size, r.pausedFor], ["awake", "2cpu-4gb", null]);
    assert.deepEqual(fake.held(paused.p).spec, { vcpus: 2, memMiB: 4096 });
    assert.equal((await runs(paused.id)).at(-1).perHourCents, 5);

    const broke = await pausedBot({ name: "Broke" });
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 0 });
    await assert.rejects(plane.resizeMachine(cloud, USER, broke.id, { size: "8cpu-16gb" }), { code: "out_of_time" });
    assert.deepEqual([(await row(broke.id)).state, (await row(broke.id)).size], ["paused", "4cpu-8gb"]);
    standings.set(ORG, { plan: "plus", trial: false, leftCents: 2000 });
    const task = await plane.startMachine(cloud, USER, SITE, { repo: REPO });
    await assert.rejects(plane.resizeMachine(cloud, USER, task.machine.id, { size: "2cpu-4gb" }), { code: "not_a_bot" });
  });

  test("a bot's disk grows 10 → 15 → 20 GB, and full at 20 its chat is told once", async () => {
    assert.deepEqual([10, 15, 20].map((gb) => cloudMod.grownDisk(gb, "bot")), [15, 20, null]);
    const { id, p } = await runningBot();
    const res = await beat(p, id, { busy: true, disk: { usedBytes: 9.5 * GiB, totalBytes: 10 * GiB } });
    assert.equal(res.status, 204);
    assert.equal(fake.held(p).diskGiB, 15);
    const full = { busy: true, disk: { usedBytes: 19 * GiB, totalBytes: 20 * GiB } };
    const said = await beat(p, id, full);
    assert.deepEqual(await said.json(), { say: [cloudMod.diskFullLine()] });
    assert.equal((await beat(p, id, full)).status, 204, "said once");
    assert.equal((await row(id)).diskFull, true);
    assert.equal((await listed(id)).bot.line.kind, "disk_full");
    await beat(p, id, { busy: true, disk: { usedBytes: 5 * GiB, totalBytes: 20 * GiB } });
    assert.equal((await row(id)).diskFull, false);
  });

  test("the machine's beats keep the bot's name and face, so a rename follows", async () => {
    const { id, p } = await runningBot();
    await beat(p, id, { busy: false, bot: { name: "Designer Two", avatar: { shape: "star", hue: 30 } } });
    const r = await row(id);
    assert.deepEqual([r.title, r.avatar], ["Designer Two", { shape: "star", hue: 30 }]);
    assert.equal((await listed(id)).bot.name, "Designer Two");
    await beat(p, id, { busy: false, bot: { name: "" } });
    assert.equal((await row(id)).title, "Designer Two", "a blank name changes nothing");
  });

  test("the lines before and after the 30-day deletion; Delete takes a deleted bot off the list", async () => {
    const day = 86_400_000;
    const now = Date.parse("2027-01-25T12:00:00Z");
    const bot = { title: "Designer", state: "paused", pausedFor: "no_credit", routines: null, diskFull: false, updatedAt: new Date(now) };
    const org = { name: "Plorigo", standing: null, deletesAt: new Date("2027-01-31T09:00:00Z") };
    assert.deepEqual(plane.botLine(bot, org, now), {
      kind: "deletes",
      text: "Plorigo has no Cloud plan or credit. Designer's Cloud machine will be deleted on 31 Jan.",
    });
    assert.equal(plane.botLine(bot, org, now - 2 * day).kind, "needs_plan", "not before the 7-day warning");
    assert.equal(plane.botLine(bot, { ...org, deletesAt: null, standing: { plan: "plus", trial: false, leftCents: 0 } }, now).kind, "out_of_time");

    const { id, p } = await pausedBot();
    await plane.dropRow(cloud, await row(id), "lapsed");
    assert.equal(fake.held(p), undefined, "machine and disk deleted");
    const view = await listed(id);
    assert.equal(view.phase, "deleted");
    assert.match(view.bot.line.text, /^Designer's Cloud machine was deleted on \d{1,2} [A-Z][a-z]{2}: Plorigo had no Cloud plan or credit for 30 days\.$/);
    const task = await plane.startMachine(cloud, USER, SITE, { repo: REPO });
    await plane.dropRow(cloud, await row(task.machine.id), "lapsed");
    assert.equal((await listed(task.machine.id)).phase, "deleted", "a lapsed task is listed until it is settled, as a bot is");
    await plane.deleteMachine(cloud, USER, id);
    assert.equal(await listed(id), undefined);
    assert.equal((await row(id)).deletedFor, null);
  });

  test("deleting a bot deletes its machine, by the app or by the machine itself, and is counted", async () => {
    const a = await runningBot();
    await plane.deleteMachine(cloud, USER, a.id);
    assert.deepEqual([(await row(a.id)).state, fake.held(a.p)], ["deleted", undefined]);
    const b = await runningBot({ name: "Other" });
    await plane.retireMachine(cloud, await row(b.id));
    assert.equal((await row(b.id)).state, "deleted");
    const task = await plane.startMachine(cloud, USER, SITE, { repo: REPO });
    await assert.rejects(plane.retireMachine(cloud, await row(task.machine.id)), { code: "not_a_bot" });
    await settled();
    assert.deepEqual(props("cloud_bot_deleted"), [{ why: "deleted" }, { why: "deleted" }]);
  });

  test("sweep finishes a child's persisted retirement after the initiating bot disappears", async () => {
    const bot = await runningBot();
    const { machine: child } = await plane.startMachine(cloud, USER, SITE, { repo: REPO }, await row(bot.id));
    const original = (await row(child.id)).providerId;
    const snapshot = cloudMod.snapshotName(child.id);
    await fake.provider.snapshot(await fake.provider.get(original), snapshot);
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [child.id, { snapshot, ready: true }]);
    const [snapshotId] = await fake.provider.snapshotIds(snapshot);
    const attempts = [];
    cloud.provider = {
      ...fake.provider,
      async deleteSnapshotById(id) {
        attempts.push(id);
        throw new Error("fixture provider unavailable");
      },
    };
    await plane.retireMachine(cloud, await row(bot.id));
    assert.equal((await row(bot.id)).state, "deleted");
    assert.equal(fake.held(bot.p), undefined);
    assert.equal(fake.held(original), undefined);
    assert.deepEqual((await row(child.id)).retirement.snapshotIds, [snapshotId]);
    assert.deepEqual(attempts, [snapshotId]);

    cloud = { ...cloud, provider: fake.provider };
    await cloudMod.sweep(cloud);
    const current = await row(child.id);
    assert.deepEqual([current.state, current.retirement, current.saved], ["deleted", null, null]);
    assert.equal((await runs(child.id)).at(-1).endedAt instanceof Date, true);
    assert.deepEqual(fake.calls.filter(({ op }) => op === "deleteSnapshotById").map(({ arg }) => arg), [snapshotId]);
  });

  test("sweep recovers a parent claim and its unstarted child cascade after the owner is gone", async () => {
    const bot = await runningBot();
    const { machine: child } = await plane.startMachine(cloud, USER, SITE, { repo: REPO }, await row(bot.id));
    const childProvider = (await row(child.id)).providerId;
    const snapshot = cloudMod.snapshotName(child.id, "fixture-attempt");
    await fake.provider.snapshot(await fake.provider.get(childProvider), snapshot);
    const [snapshotId] = await fake.provider.snapshotIds(snapshot);
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [child.id, { snapshot, ready: true }]);

    cloud.provider = {
      ...fake.provider,
      async delete(machine) {
        if (machine.id === bot.p) throw new Error("fixture stops before parent deletion");
        return fake.provider.delete(machine);
      },
    };
    await assert.rejects(plane.retireMachine(cloud, await row(bot.id)), /before parent deletion/);
    const claim = (await row(bot.id)).retirement;
    assert.deepEqual(claim.cascade, [{ id: child.id, providerId: childProvider, snapshot }]);
    assert.equal((await row(child.id)).retirement, null);
    assert.ok(fake.held(bot.p));
    await assert.rejects(plane.startMachine(cloud, USER, SITE, { repo: REPO }, await row(bot.id)), { code: "retirement_pending" });

    cloud = { ...cloud, provider: {
      ...fake.provider,
      async snapshotIds(name) {
        if (name === snapshot) throw new Error("fixture stops before acquiring the child claim");
        return fake.provider.snapshotIds(name);
      },
    } };
    await cloudMod.sweep(cloud, USER);
    const parent = await row(bot.id);
    assert.equal(parent.state, "deleted");
    assert.deepEqual(parent.retirement, { ...claim, ownerFinished: true });
    assert.equal(fake.held(bot.p), undefined);
    assert.ok((await runs(bot.id)).at(-1).endedAt instanceof Date);
    assert.equal((await row(child.id)).retirement, null);
    assert.ok(fake.held(childProvider));

    cloud = { ...cloud, provider: fake.provider };
    await cloudMod.sweep(cloud, USER);
    assert.equal((await row(bot.id)).retirement, null);
    assert.equal((await row(child.id)).state, "deleted");
    assert.equal(fake.held(childProvider), undefined);
    assert.ok((await runs(child.id)).at(-1).endedAt instanceof Date);
    assert.deepEqual(fake.calls.filter(({ op }) => op === "deleteSnapshotById").map(({ arg }) => arg), [snapshotId]);
  });

  test("child retirement follows a snapshot retry in the same provider generation and preserves a replacement", async () => {
    const bot = await runningBot();
    const { machine: child } = await plane.startMachine(cloud, USER, SITE, { repo: REPO }, await row(bot.id));
    const { machine: other } = await plane.startMachine(cloud, USER, SITE, { repo: REPO }, await row(bot.id));
    const original = (await row(child.id)).providerId;
    const otherOriginal = (await row(other.id)).providerId;
    const older = cloudMod.snapshotName(child.id, "older-child-attempt");
    const otherSnapshot = cloudMod.snapshotName(other.id, "other-child-attempt");
    await fake.provider.snapshot(await fake.provider.get(original), older);
    await fake.provider.snapshot(await fake.provider.get(otherOriginal), otherSnapshot);
    const [olderId] = await fake.provider.snapshotIds(older);
    fake.set(original, "stopped");
    await db.query(`update cloud_machine set state = 'paused', "idleSince" = now() - interval '25 hours', saved = $2 where id = $1`, [
      child.id, { snapshot: older, attempt: { request: "older-child-attempt" } },
    ]);
    await db.query(`update cloud_machine set saved = $2 where id = $1`, [other.id, { snapshot: otherSnapshot, ready: true }]);
    let checked = false;
    cloud.provider = {
      ...fake.provider,
      async snapshotState(name) {
        if (name !== older) return fake.provider.snapshotState(name);
        if (checked) return "failed";
        checked = true;
        return "saving";
      },
      async snapshotIds(name) {
        if (name === otherSnapshot) throw new Error("fixture interrupts the other child before its claim");
        return fake.provider.snapshotIds(name);
      },
    };
    await plane.retireMachine(cloud, await row(bot.id));
    const parent = (await row(bot.id)).retirement;
    assert.equal(parent.ownerFinished, true);
    assert.deepEqual(parent.cascade, [
      { id: child.id, providerId: original, snapshot: older },
      { id: other.id, providerId: otherOriginal, snapshot: otherSnapshot },
    ].sort((a, b) => a.id.localeCompare(b.id)));
    assert.equal((await row(child.id)).retirement, null);
    assert.equal((await row(other.id)).retirement, null);

    // Another captured child has a newer provider generation when the parent retries.
    await db.query(`update cloud_machine set state = 'awake', "providerId" = null where id = $1`, [other.id]);
    checked = false;
    await cloudMod.sweep(cloud, USER);
    const resumed = (await row(child.id)).saved;
    assert.notEqual(resumed.snapshot, older);
    assert.deepEqual(resumed.obsoleteSnapshotIds, [olderId]);
    const [nextId] = await fake.provider.snapshotIds(resumed.snapshot);
    assert.equal((await row(child.id)).providerId, original);
    assert.deepEqual((await row(bot.id)).retirement.cascade, parent.cascade);

    const replacement = await fake.provider.create([]);
    await db.query(`update cloud_machine set "providerId" = $2 where id = $1`, [other.id, replacement.id]);
    cloud = { ...cloud, provider: fake.provider };
    await cloudMod.sweep(cloud, USER);
    assert.equal((await row(bot.id)).retirement, null);
    assert.equal((await row(child.id)).state, "deleted");
    assert.equal(fake.held(original), undefined);
    assert.equal((await row(other.id)).providerId, replacement.id);
    assert.ok(fake.held(replacement.id));
    assert.ok(fake.images.has(otherSnapshot));
    assert.deepEqual(fake.calls.filter(({ op }) => op === "deleteSnapshotById").map(({ arg }) => arg), [nextId, olderId]);
  });

  test("a bot's machine gets an hour's token on a repo of an owner its org holds, and is told why for one it doesn't", async () => {
    const { id } = await runningBot();
    const r = await row(id);
    const minted = await github.mintForRepo(r, REPO);
    assert.equal(minted.repo, REPO);
    assert.ok(minted.token && minted.expiresAt > Date.now() / 1000);
    // A repo renamed on GitHub still answers to its old name (#339).
    gh.moved.set(`${OWNER}/old-app`.toLowerCase(), REPO_ID);
    try {
      assert.equal((await github.mintForRepo(r, `${OWNER}/old-app`.toLowerCase())).repo, REPO);
    } finally {
      gh.moved.delete(`${OWNER}/old-app`.toLowerCase());
    }
    // Asked in lower case, as a checkout's remote gives it: the line names the owner as GitHub does.
    await assert.rejects(github.mintForRepo(r, `${STRANGER}/app`.toLowerCase()), (e) => {
      assert.equal(e.reason, "not_held");
      assert.equal(
        e.message,
        `${STRANGER} isn't one of Plorigo's GitHub accounts on Wain Cloud, so this bot can't reach ${STRANGER.toLowerCase()}/app. An owner or admin of Plorigo can connect it in Settings → Cloud.`,
      );
      return true;
    });
    await assert.rejects(github.mintForRepo(r, `Nobody-${tag}/x`), { reason: "not_installed" });
    await assert.rejects(github.mintForRepo({ ...r, state: "paused" }, REPO), { reason: "machine_gone" });
    gh.users.get(OCTO).push.delete(REPO_ID);
    try {
      await assert.rejects(github.mintForRepo(r, REPO), { reason: "no_push" });
    } finally {
      gh.users.get(OCTO).push.add(REPO_ID);
    }
  });

  test("a bot's machine starts a task on a new Cloud machine billed to its own org alone, and wakes and deletes only its own", async () => {
    const bot = await runningBot();
    const other = await runningBot({ name: "Other" });
    const botRow = await row(bot.id);
    standings.set(ORG2, { plan: "pro", trial: false, leftCents: 12000 });
    const task = await plane.startMachine(cloud, USER, SITE, { repo: REPO }, botRow);
    const r = await row(task.machine.id);
    assert.deepEqual([r.kind, r.organizationId, r.slug, r.botId], ["task", ORG, REPO, bot.id]);
    await assert.rejects(plane.startMachine(cloud, USER, SITE, { repo: REPO }, { ...botRow, organizationId: ORG2 }), { code: "no_org" });

    fake.set(r.providerId, "running");
    await cloudMod.pauseRow(cloud, await row(r.id), "idle");
    fake.set(r.providerId, "stopped");
    const woken = await plane.wakeBotTask(cloud, botRow, r.id, SITE);
    assert.equal(woken.machine.id, r.id);
    assert.equal((await row(r.id)).state, "awake");

    const mine = await plane.startMachine(cloud, USER, SITE, { repo: REPO });
    for (const [by, id] of [[botRow, mine.machine.id], [await row(other.id), r.id]]) {
      await assert.rejects(plane.wakeBotTask(cloud, by, id, SITE), { code: "not_found" });
      await plane.dropBotTask(cloud, by, id);
      assert.notEqual((await row(id)).state, "deleted");
    }
    await assert.rejects(plane.dropBotTask(cloud, await row(mine.machine.id), r.id), { code: "not_a_bot" });

    await plane.dropBotTask(cloud, botRow, r.id);
    assert.equal((await row(r.id)).state, "deleted");
    await plane.dropBotTask(cloud, botRow, r.id);

    // Only the bot's machine knew its tasks, so they go with it, however it goes.
    const left = await plane.startMachine(cloud, USER, SITE, { repo: REPO }, botRow);
    await plane.retireMachine(cloud, botRow);
    assert.equal((await row(left.machine.id)).state, "deleted");
    assert.equal(fake.held((await row(left.machine.id)).providerId), undefined);
    assert.notEqual((await row(mine.machine.id)).state, "deleted", "the user's own task stays");
    const second = await runningBot({ name: "Second", org: ORG });
    const secondTask = await plane.startMachine(cloud, USER, SITE, { repo: REPO }, await row(second.id));
    await plane.deleteMachine(cloud, USER, second.id);
    assert.equal((await row(secondTask.machine.id)).state, "deleted");
  });

  test("the Bots card lists the org's bots on Cloud with size, state and this month's hours and cost", async () => {
    const a = await runningBot({ avatar: { shape: "blob", hue: 1 } });
    const b = await pausedBot({ name: "Night owl" });
    const runId = (await runs(a.id))[0].id;
    await db.query(`update machine_run set "startedAt" = date_trunc('month', now()) + interval '1 hour', "lastSeenAt" = date_trunc('month', now()) + interval '3 hours', "endedAt" = date_trunc('month', now()) + interval '3 hours' where id = $1`, [runId]);
    await db.query(
      `insert into machine_run (id, "organizationId", "userId", "machineId", size, "startedAt", "lastSeenAt", "endedAt", "perHourCents")
       values ($1, $2, $3, $4, '4cpu-8gb', date_trunc('month', now()) - interval '5 days', date_trunc('month', now()) - interval '4 days', date_trunc('month', now()) - interval '4 days', 10)`,
      [crypto.randomUUID(), ORG, USER, a.id],
    );
    const card = await plane.orgBots(cloud, MEMBER, ORG);
    assert.deepEqual(
      card.bots.map((x) => [x.name, x.size, x.phase, x.mine]),
      [["Designer", "4cpu-8gb", "awake", false], ["Night owl", "4cpu-8gb", "paused", false]],
    );
    const first = card.bots[0];
    assert.deepEqual([first.seconds, first.cents, first.avatar], [7200, 20, { shape: "blob", hue: 1 }], "two hours this month at 10 cents; last month's day left out");
    assert.equal(card.bots[1].pausedFor, "idle");
    const now = new Date();
    assert.equal(card.since, new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(), "no billing row: the month so far");
    assert.equal((await plane.orgBots(cloud, USER, ORG)).bots[0].mine, true);
    void b;
  });
});
