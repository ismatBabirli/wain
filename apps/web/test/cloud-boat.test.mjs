import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import { fakeBoat } from "./fake-boat.mjs";
import { fakeGitHub } from "./fake-github.mjs";

/// Your Boat (#260) against a fake Boat, a fake GitHub and a real Postgres:
/// connecting by key and by Boat's sign-in, the Cloud terms step before
/// either, a task's machine on the user's Boat through start, refusal, idle
/// stop, wake, sweep and settle, a broken connection, and Remove. Needs a throwaway database, which it migrates and
/// writes to:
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

const SECRET = "cloud-boat-secret";
const hmac = (what) => createHmac("sha256", SECRET).update(what).digest("hex");
const PLAN = { image: "wain-cloud", port: 7417, idleSeconds: 900 };
const SITE = "http://site";
const APP_ID = "4343";
const KEY = "boat_test_key";
const OTHER_KEY = "boat_other_key";
const CLIENT = { id: "boatapp_wain", secret: "boatsecret_wain", redirectUri: `${SITE}/api/cloud/boat/callback` };

describe("your boat", { skip }, () => {
  const tag = randomBytes(4).toString("hex");
  const USER = `cb-${tag}`;
  const OTHER_USER = `cc-${tag}`;
  const ORG = `cborg-${tag}`;
  const OWNER = `BoatOwner-${tag}`;
  const REPO = `${OWNER}/app`;
  const [OWNER_ID, INSTALL, REPO_ID, OCTO] = [9_300_001, 9_300_002, 9_300_003, 9_300_004];
  let db, gh, boat, plane, cloudMod, account, github, terms, fakeProvider, vault, cloud, pending;
  // No plan and no credit, all through: nothing on a Boat needs them.
  const billing = { standing: async () => null };

  before(async () => {
    process.env.DATABASE_URL = DB;
    const env = { ...process.env, DATABASE_URL: DB, BETTER_AUTH_SECRET: "cloud-boat-secret-cloud-boat-secret" };
    const cwd = new URL("..", import.meta.url);
    const migrate = spawnSync("node_modules/.bin/auth", ["migrate", "--config", "src/lib/auth.ts", "-y"], { cwd, env, encoding: "utf8" });
    assert.equal(migrate.status, 0, migrate.stdout + migrate.stderr);
    const defaults = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "scripts/column-defaults.mts"], { cwd, env, encoding: "utf8" });
    assert.equal(defaults.status, 0, defaults.stdout + defaults.stderr);
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    gh = await fakeGitHub({ appId: APP_ID, publicKey: publicKey.export({ type: "spki", format: "pem" }) });
    gh.installations.set(INSTALL, { account: { id: OWNER_ID, login: OWNER, type: "Organization" }, selection: "all" });
    gh.repos.set(REPO_ID, { name: REPO, installation: INSTALL });
    gh.users.set(OCTO, { login: `octo-${tag}`, push: new Set([REPO_ID]), admin: new Set() });
    Object.assign(process.env, {
      WAIN_GITHUB_API_URL: gh.url,
      GITHUB_APP_ID: APP_ID,
      GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    plane = await import("../src/lib/cloud/machines.ts");
    cloudMod = await import("../src/lib/cloud/cloud.ts");
    account = await import("../src/lib/cloud/boat-account.ts");
    github = await import("../src/lib/cloud/github.ts");
    terms = await import("../src/lib/cloud/terms.ts");
    ({ fakeProvider } = await import("../src/lib/cloud/fake.ts"));
    const { vaultFrom } = await import("../src/lib/cloud/vault.ts");
    vault = vaultFrom(randomBytes(32).toString("base64"));
    db = new pg.Client({ connectionString: DB });
    await db.connect();
    for (const id of [USER, OTHER_USER]) {
      await db.query(`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, 'T', $2, true, now(), now())`, [
        id,
        `${id}@example.com`,
      ]);
    }
    await db.query(`insert into "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") values ($1, $2, 'github', $3, now(), now())`, [
      `${USER}-gh`,
      String(OCTO),
      USER,
    ]);
    await db.query(`insert into organization (id, name, slug, "createdAt") values ($1, 'Plorigo', $1, now())`, [ORG]);
    await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, 'owner', now())`, [`${ORG}-m`, ORG, USER]);
    await db.query(`insert into org_github_account (id, "organizationId", "githubAccountId", login, "verifiedAt", "createdAt") values ($1, $2, ${OWNER_ID}, $3, now(), now())`, [
      `${ORG}-gh`,
      ORG,
      OWNER.toLowerCase(),
    ]);
  });

  after(async () => {
    for (const t of ["machine_run", "cloud_machine", "cloud_checkout"]) await db?.query(`delete from ${t} where "organizationId" = $1`, [ORG]);
    await db?.query(`delete from organization where id = $1`, [ORG]);
    for (const id of [USER, OTHER_USER]) {
      await db?.query(`delete from boat_account where "userId" = $1`, [id]);
      await db?.query(`delete from verification where value like $1`, [`%${id}%`]);
      await db?.query(`delete from "account" where "userId" = $1`, [id]);
      await db?.query(`delete from "user" where id = $1`, [id]);
    }
    await db?.end();
    await gh?.close();
    await boat?.close();
    const { pool } = await import("../src/lib/db.ts");
    await pool.end();
  });

  beforeEach(async () => {
    await boat?.close();
    boat = await fakeBoat({ keys: [KEY, OTHER_KEY], users: { [OTHER_KEY]: { id: "usr_2", login: "grace", accountStatus: "active" } }, client: CLIENT });
    boat.addShare("bsh_wain");
    pending = [];
    cloud = {
      provider: fakeProvider(PLAN).provider,
      secret: SECRET,
      billing,
      vault,
      boat: { apiUrl: boat.apiUrl, oauthUrl: boat.oauthUrl, plan: { ...PLAN, image: "bsh_wain" }, client: CLIENT, background: (t) => pending.push(t) },
    };
    await db.query(`delete from machine_run where "organizationId" = $1`, [ORG]);
    await db.query(`delete from cloud_machine where "organizationId" = $1`, [ORG]);
    await db.query(`delete from boat_account where "userId" in ($1, $2)`, [USER, OTHER_USER]);
    await db.query(`delete from cloud_checkout where "organizationId" = $1`, [ORG]);
    // Both have accepted the current Cloud terms, bar where a test says otherwise.
    await db.query(`delete from cloud_terms_acceptance where "userId" in ($1, $2)`, [USER, OTHER_USER]);
    for (const user of [USER, OTHER_USER]) await terms.acceptTerms(user, "boat");
  });

  /// Runs the work left for after the answer, as Next's `after` would.
  const settle = async () => {
    while (pending.length) await pending.shift()();
  };
  const row = async (id) => (await db.query(`select * from cloud_machine where id = $1`, [id])).rows[0];
  const connection = async (user = USER) => (await db.query(`select * from boat_account where "userId" = $1`, [user])).rows[0];
  const runs = async (id) => (await db.query(`select * from machine_run where "machineId" = $1`, [id])).rows;
  const acceptances = async (user = USER) =>
    (await db.query(`select version, via, "acceptedAt" from cloud_terms_acceptance where "userId" = $1 order by "acceptedAt"`, [user])).rows;
  /// Forgets that `user` accepted the Cloud terms, as for someone who never has.
  const unaccepted = (user = USER) => db.query(`delete from cloud_terms_acceptance where "userId" = $1`, [user]);
  const refused = (code, extra = {}) => (e) => {
    assert.equal(e.code, code, e.message);
    for (const [k, v] of Object.entries(extra)) assert.deepEqual(k === "message" || k === "status" ? e[k] : e.details[k], v, k);
    return true;
  };
  const beat = (providerId, id, body) =>
    cloudMod.machineRoute(() => cloud, cloudMod.heartbeat)(
      new Request("http://x/api/cloud/heartbeat", {
        method: "POST",
        headers: { Authorization: `Bearer ${hmac(`machine:${id}`)}` },
        body: JSON.stringify({ sandbox: providerId, ...body }),
      }),
    );
  const start = (body = {}) => plane.startMachine(cloud, USER, SITE, { repo: REPO, host: "boat", ...body });
  /// Connects USER's Boat by key and starts a task there, running.
  async function running(body) {
    await account.saveBoatKey(cloud, USER, { key: KEY });
    const { machine } = await start(body);
    await settle();
    const p = (await row(machine.id)).providerId;
    return { id: machine.id, p };
  }

  test("a key Boat refuses isn't saved; one it takes is sealed and shows its account", async () => {
    await assert.rejects(account.saveBoatKey(cloud, USER, { key: "sk-nope" }), refused("invalid_key"));
    await assert.rejects(account.saveBoatKey(cloud, USER, { key: "boat_revoked0000" }), refused("key_refused", { message: "Boat refused the key. Check it and try again." }));
    boat.dropNext();
    await assert.rejects(account.saveBoatKey(cloud, USER, { key: KEY }), refused("boat_unreachable", { status: 502, message: "Couldn't reach Boat." }));
    assert.equal(await connection(), undefined);
    const status = await account.saveBoatKey(cloud, USER, { key: KEY });
    assert.deepEqual([status.boat.way, status.boat.account, status.boat.broken, status.signIn, status.available], ["key", { id: "usr_1", name: "ada" }, null, true, true]);
    assert.deepEqual(status.boat.sizes, ["2cpu-4gb", "4cpu-8gb", "8cpu-16gb"], "xlarge has no Cloud size");
    assert.equal(status.boat.unreachable, false);
    const saved = await connection();
    assert.ok(!saved.sealed.includes(KEY), "the key is kept sealed");
    assert.equal(vault.open(saved.sealed, `boat-account:${USER}`), JSON.stringify({ key: KEY }));
    assert.equal((await account.boatStatus(cloud, OTHER_USER)).boat, null, "the connection is its user's alone");
  });

  test("a first connect without the Cloud terms is refused and saves nothing; with the current version it saves and records them", async () => {
    await unaccepted();
    const status = await account.boatStatus(cloud, USER);
    const links = { url: "https://www.wainhq.com/docs/reference/cloud-terms", changes: "https://www.wainhq.com/docs/reference/cloud-terms#changes" };
    assert.deepEqual(status.terms, { version: terms.CLOUD_TERMS, accepted: false, ...links }, "the app knows to show the step, and what to link");
    const ask = refused("terms_not_accepted", { status: 400, message: "Accept the Wain Cloud terms to connect your Boat.", terms: terms.CLOUD_TERMS });
    await assert.rejects(account.saveBoatKey(cloud, USER, { key: KEY }), ask);
    await assert.rejects(account.saveBoatKey(cloud, USER, { key: KEY, terms: "2026-01-01" }), ask, "an old version is no acceptance");
    assert.equal(await connection(), undefined);
    assert.deepEqual(await acceptances(), []);
    assert.ok(!boat.calls.some((c) => c.path.endsWith("/me")), "the key never reached Boat");

    await assert.rejects(account.saveBoatKey(cloud, USER, { key: "boat_revoked0000", terms: terms.CLOUD_TERMS }), refused("key_refused"));
    assert.deepEqual(await acceptances(), [], "a key Boat refuses records no acceptance either");

    const before = Date.now();
    const saved = await account.saveBoatKey(cloud, USER, { key: KEY, terms: terms.CLOUD_TERMS });
    assert.deepEqual([saved.boat.account.name, saved.terms], ["ada", { version: terms.CLOUD_TERMS, accepted: true, ...links }]);
    const [accepted] = await acceptances();
    assert.deepEqual([accepted.version, accepted.via], [terms.CLOUD_TERMS, "boat"]);
    assert.ok(accepted.acceptedAt.getTime() >= before - 1000, "when it was accepted");

    await account.removeBoat(cloud, USER, {});
    await account.saveBoatKey(cloud, USER, { key: OTHER_KEY });
    assert.equal((await connection()).accountName, "grace", "asked once: connecting again needs no terms");
    await account.saveBoatKey(cloud, USER, { key: KEY, terms: terms.CLOUD_TERMS });
    assert.deepEqual((await acceptances()).map((a) => a.acceptedAt.getTime()), [accepted.acceptedAt.getTime()], "the first acceptance is the one kept");
  });

  test("a user who accepted the current terms at a checkout connects without being asked; an older version asks again", async () => {
    await unaccepted();
    const checkout = (id, version) =>
      db.query(`insert into cloud_checkout (id, "organizationId", "userId", kind, cents, terms, "createdAt") values ($1, $2, $3, 'credit', 1000, $4, now())`, [
        `cks_${tag}_${id}`,
        ORG,
        USER,
        version,
      ]);
    await checkout("old", "2026-01-01");
    await db.query(`insert into cloud_terms_acceptance (id, "userId", version, via, "acceptedAt") values ($1, $2, '2026-01-01', 'boat', now())`, [`t-${tag}`, USER]);
    assert.equal((await account.boatStatus(cloud, USER)).terms.accepted, false);
    await assert.rejects(account.saveBoatKey(cloud, USER, { key: KEY }), refused("terms_not_accepted"), "an older version, anywhere, asks again");

    await checkout("now", terms.CLOUD_TERMS);
    assert.equal((await account.boatStatus(cloud, USER)).terms.accepted, true, "a checkout before acceptances had their own record counts");
    await account.saveBoatKey(cloud, USER, { key: KEY });
    assert.equal((await connection()).accountName, "ada");
    assert.deepEqual((await acceptances()).map((a) => a.version), ["2026-01-01"], "nothing new to record");
  });

  test("someone connected on an earlier version keeps their Boat, and accepts the new one alone", async () => {
    await account.saveBoatKey(cloud, USER, { key: KEY });
    await unaccepted();
    const status = await account.boatStatus(cloud, USER);
    assert.deepEqual([status.boat.account.name, status.terms.accepted], ["ada", false], "connected, and asked again");
    await assert.rejects(account.acceptBoatTerms(cloud, USER, {}), refused("terms_not_accepted", { terms: terms.CLOUD_TERMS }));
    await assert.rejects(account.acceptBoatTerms(cloud, USER, { terms: "2026-01-01" }), refused("terms_not_accepted"), "an old version is no acceptance");
    assert.deepEqual(await acceptances(), []);
    const accepted = await account.acceptBoatTerms(cloud, USER, { terms: terms.CLOUD_TERMS });
    assert.deepEqual([accepted.boat.account.name, accepted.terms.accepted], ["ada", true], "the connection is untouched");
    assert.deepEqual((await acceptances()).map((a) => [a.version, a.via]), [[terms.CLOUD_TERMS, "boat"]]);
  });

  test("Sign in with Boat asks for the terms before the browser leaves, and checks them again on the return", async () => {
    await unaccepted();
    await assert.rejects(account.boatConnectUrl(cloud, USER, SITE), refused("terms_not_accepted", { terms: terms.CLOUD_TERMS }));
    await assert.rejects(account.boatConnectUrl(cloud, USER, SITE, { terms: "2026-01-01" }), refused("terms_not_accepted"));
    assert.equal((await signIn(USER, USER, { terms: terms.CLOUD_TERMS })).boat, "connected");
    assert.deepEqual((await acceptances()).map((a) => [a.version, a.via]), [[terms.CLOUD_TERMS, "boat"]]);

    await account.removeBoat(cloud, USER, {});
    await unaccepted();
    const seen = boat.calls.length;
    // The terms move while the user is on Boat's page: what they accepted is old by the return.
    const moved = await signIn(USER, USER, { terms: terms.CLOUD_TERMS }, () =>
      db.query(`update verification set value = jsonb_set(value::jsonb, '{terms}', '"2026-01-01"')::text where value like $1`, [`%"userId":"${USER}"%`]),
    );
    assert.deepEqual([moved.boat, moved.reason], ["failed", "terms_not_accepted"]);
    assert.ok(!boat.calls.slice(seen).some((c) => c.path === "/api/boat/oauth2/token"), "the code is never traded");
    assert.equal(await connection(), undefined);
    assert.deepEqual(await acceptances(), []);
  });

  test("a task starts on the user's Boat with no plan, credit or cap, and Wain bills nothing", async () => {
    await assert.rejects(start(), refused("boat_not_connected", { message: "Connect your Boat first." }));
    await account.saveBoatKey(cloud, USER, { key: KEY });
    await assert.rejects(plane.startMachine(cloud, USER, SITE, { repo: REPO }), refused("no_plan"), "Wain's Cloud still wants a plan");
    const { machine } = await start({ size: "2cpu-4gb", task: "Fix it" });
    assert.equal(machine.host, "boat");
    const r = await row(machine.id);
    assert.deepEqual([r.host, r.boatAccountId, r.state, r.size, r.title], ["boat", "usr_1", "awake", "2cpu-4gb", "Fix it"]);
    assert.deepEqual(await runs(machine.id), [], "no run: Boat bills it");
    const made = boat.sandboxes.get(r.providerId);
    assert.deepEqual([made.from, made.type, made.noEnv, made.labels.wain], ["bsh_wain", "small", true, "cloud"]);
    assert.deepEqual([...made.files.keys()], [".wain/serve-token", ".wain/cloud.json"]);
    assert.equal(made.files.get(".wain/serve-token"), hmac(`serve-token:${machine.id}`));
    const json = JSON.parse(made.files.get(".wain/cloud.json"));
    assert.deepEqual([json.url, json.secret, json.kind], [`${SITE}/api/cloud`, hmac(`machine:${machine.id}`), "task"]);
    const grant = github.readGrant(json.github.grant, github.grantKey(SECRET));
    assert.equal(made.labels["wain-tag"], grant.n, "the grant's tag is on the machine");
    assert.equal(made.hosted.get(7417).relay, false, "a create's hosted port isn't relayed yet");
    await settle();
    assert.equal(made.hosted.get(7417).relay, true, "hosted again once it runs");
    const conn = await account.boatConnection(cloud, USER);
    assert.equal((await conn.provider.tagged(grant.n))?.id, r.providerId);
    const [listed] = (await plane.listMachines(cloud, USER)).machines;
    assert.deepEqual(
      [listed.host, listed.state, listed.url, listed.cents, listed.perHourCents, listed.unreachable],
      ["boat", "running", `wss://${made.subdomain}-7417.on.boat.dev`, null, null, null],
    );
    await db.query(`update cloud_machine set "awakeSince" = now() - interval '2 hours 10 minutes' where id = $1`, [machine.id]);
    const [awake] = (await plane.listMachines(cloud, USER)).machines;
    assert.ok(Math.abs(awake.seconds - 7800) < 5, "its menu says how long it has been awake, with no run behind it");
    await assert.rejects(start({ size: "nope" }), refused("invalid_size"));
    cloud.boat.portUrl = "ws://127.0.0.1:9/{subdomain}?port={port}";
    const [moved] = (await plane.listMachines(cloud, USER)).machines;
    assert.equal(moved.url, `ws://127.0.0.1:9/${made.subdomain}?port=7417`, "a stand-in Boat moves where the port answers");
  });

  test("a Boat start counts the client the app's server names, else the app its sign-in is for", () => {
    assert.deepEqual(
      [["iphone", "desktop"], ["ipad", "desktop"], ["android", "desktop"], ["cli", null], [undefined, "desktop"], ["toString", "ios"], ["ghp_x", null]].map(
        ([sent, kind]) => account.boatDevice(sent, kind),
      ),
      ["ios", "ios", "android", "cli", "desktop", "ios", "unknown"],
    );
  });

  test("Boat's refusal of a start shows Boat's own line and reason, and leaves nothing", async () => {
    await account.saveBoatKey(cloud, USER, { key: KEY });
    boat.refuseNext("create", 429, "limit_reached", "You've reached your machine limit.");
    await assert.rejects(start(), refused("boat_refused", { status: 429, message: "You've reached your machine limit.", reason: "limit_reached" }));
    boat.refuseNext("create", 418, "something_new", "Odd.");
    await assert.rejects(start(), refused("boat_refused", { reason: "other" }));
    boat.machineTypes[2].available = false;
    await assert.rejects(start({ size: "8cpu-16gb" }), refused("size_unavailable", { message: "Your Boat doesn't offer 8 vCPU · 16 GB machines." }));
    const { rows } = await db.query(`select id from cloud_machine where "userId" = $1 and state <> 'deleted'`, [USER]);
    assert.deepEqual(rows, []);
    assert.equal(boat.sandboxes.size, 0);
  });

  test("after 10 idle minutes the machine stops, whatever the org's credit; a message wakes it", async () => {
    const { id, p } = await running();
    assert.equal((await beat(p, id, { busy: true })).status, 204);
    assert.equal((await row(id)).state, "awake", "an org with no credit doesn't pause a Boat machine");
    const patch = boat.calls.findLast((c) => c.method === "PATCH");
    assert.deepEqual(patch.body, { ttlSeconds: 900, extendOnly: true });
    await beat(p, id, { busy: false, idle: { idle: true, idleSeconds: 700 } });
    assert.deepEqual([(await row(id)).state, (await row(id)).pausedFor], ["paused", "idle"]);
    assert.ok(["archiving", "archived"].includes(boat.sandboxes.get(p).state));
    await new Promise((r) => setImmediate(r));
    const woke = await plane.resumeMachine(cloud, USER, id, SITE);
    assert.deepEqual([woke.machine.host, woke.machine.state], ["boat", "starting"]);
    assert.deepEqual([(await row(id)).state, (await row(id)).pausedFor, (await row(id)).providerId], ["awake", null, p]);
    assert.deepEqual(await runs(id), []);
    boat.sandboxes.get(p).hosted.get(7417).relay = false;
    await settle();
    assert.equal(boat.sandboxes.get(p).hosted.get(7417).relay, true, "the port is hosted again after a wake");
    const again = await plane.resumeMachine(cloud, USER, id, SITE);
    assert.equal(again.machine.state, "running", "a second wake finds it up");
  });

  test("a wake Boat refuses puts the task back, and a disk Boat dropped ends it", async () => {
    const { id, p } = await running();
    await db.query(`update cloud_machine set state = 'paused', "pausedFor" = 'idle' where id = $1`, [id]);
    boat.set(p, "stopped");
    boat.refuseNext("resume", 402, "billing_required", "Add a payment method on Boat.");
    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), refused("boat_refused", { status: 402, reason: "billing_required" }));
    assert.equal((await row(id)).state, "paused");
    boat.sandboxes.get(p).dataExpired = true;
    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), refused("not_found"));
    assert.equal((await row(id)).state, "deleted");
  });

  test("a revoked key shows why on the connection and the task; Couldn't reach Boat changes nothing", async () => {
    const { id, p } = await running();
    boat.dropNext();
    await assert.rejects(account.testBoat(cloud, USER), refused("boat_unreachable"));
    assert.equal((await connection()).brokenFor, null, "out of reach isn't broken");
    boat.dropNext();
    const down = (await account.boatStatus(cloud, USER)).boat;
    assert.deepEqual([down.unreachable, down.broken, down.sizes], [true, null, null], "Settings says Couldn't reach Boat");
    boat.revoke(KEY);
    await db.query(`update cloud_machine set state = 'paused' where id = $1`, [id]);
    const message = "Boat refused the key. It may have been revoked.";
    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), refused("boat_key_refused", { message }));
    assert.equal((await connection()).brokenFor, "key_refused");
    const status = await account.testBoat(cloud, USER);
    assert.deepEqual([status.boat.broken, status.boat.unreachable], [{ reason: "key_refused", message }, false]);
    const [listed] = (await plane.listMachines(cloud, USER)).machines;
    assert.deepEqual([listed.state, listed.unreachable], ["stopped", { code: "boat_key_refused", message }]);
    assert.equal((await beat(p, id, { busy: true })).status, 204, "a beat keeps nothing awake on a broken Boat");
    await account.saveBoatKey(cloud, USER, { key: OTHER_KEY });
    const [other] = (await plane.listMachines(cloud, USER)).machines;
    assert.deepEqual(other.unreachable, { code: "boat_not_connected", message: "Can't reach your Boat." }, "another account never reaches it");
  });

  test("the sweep pauses a machine Boat stopped and ends a task whose machine Boat deleted, never saving one", async () => {
    const { id, p } = await running();
    boat.set(p, "stopped");
    await db.query(`update cloud_machine set "updatedAt" = now() - interval '5 minutes' where id = $1`, [id]);
    await cloudMod.sweep(cloud, USER);
    assert.deepEqual([(await row(id)).state, (await row(id)).pausedFor], ["paused", "silent"]);
    await db.query(`update cloud_machine set "idleSince" = now() - interval '2 days' where id = $1`, [id]);
    await cloudMod.sweep(cloud, USER);
    assert.deepEqual([(await row(id)).state, (await row(id)).saved], ["paused", null], "Boat keeps the disk; nothing is saved");
    boat.sandboxes.delete(p);
    await cloudMod.sweep(cloud, USER);
    assert.equal((await row(id)).state, "deleted");
  });

  test("a GitHub grant mints only while its task's machine on the user's Boat runs", async () => {
    const { id, p } = await running();
    const machine = boat.sandboxes.get(p);
    const json = JSON.parse(machine.files.get(".wain/cloud.json"));
    const grant = github.readGrant(json.github.grant, github.grantKey(SECRET));
    assert.equal(await plane.machineAlive(cloud, grant), true);
    assert.equal(await plane.machineAlive(cloud, { ...grant, u: OTHER_USER }), false, "only the grant's user's Boat is asked");
    assert.equal(await plane.machineAlive(cloud, { ...grant, s: `${OWNER}/other` }), false, "only for the task's own repo");
    await beat(p, id, { busy: false, idle: { idle: true, idleSeconds: 700 } });
    assert.equal(await plane.machineAlive(cloud, grant), false, "a stopped machine's grant buys nothing");
    // The user can label any sandbox on their own Boat like a task's machine.
    await plane.deleteMachine(cloud, USER, id);
    boat.sandboxes.set("bx_22222222", { ...machine, id: "bx_22222222", state: "running" });
    const { provider } = await account.boatConnection(cloud, USER);
    assert.equal((await provider.tagged(grant.n))?.state, "running", "the labelled sandbox answers the tag");
    assert.equal(await plane.machineAlive(cloud, grant), false, "a settled task's grant stays dead");
  });

  test("30 days with no plan and no credit never touch tasks on the user's Boat", async () => {
    const { lapse } = await import("../src/lib/cloud/lapse.ts");
    const { id } = await running();
    await db.query(`update cloud_machine set state = 'paused' where id = $1`, [id]);
    await lapse(cloud, new Date());
    await lapse(cloud, new Date(Date.now() + 31 * 86_400_000));
    assert.equal((await row(id)).state, "paused");
    const { rows } = await db.query(`select "outSince" from cloud_billing where "organizationId" = $1`, [ORG]);
    assert.ok(!rows[0]?.outSince, "no clock starts for an org holding only Boat tasks");
  });

  test("settling deletes the machine on Boat", async () => {
    const { id, p } = await running();
    assert.deepEqual(await plane.deleteMachine(cloud, USER, id), {});
    assert.equal(boat.sandboxes.has(p), false);
    assert.equal((await row(id)).state, "deleted");
    const del = boat.calls.findLast((c) => c.method === "DELETE");
    assert.equal(del.headers["x-ascii-confirm-delete"], p);
  });

  test("Remove lists the tasks, then keeps their machines or deletes them", async () => {
    const first = await running({ task: "One" });
    await assert.rejects(
      account.removeBoat(cloud, USER, {}),
      refused("has_tasks", { message: "1 task has its machine on your Boat.", tasks: [{ id: first.id, repo: REPO, title: "One", state: "awake" }] }),
    );
    assert.deepEqual(await account.removeBoat(cloud, USER, { machines: "keep" }), { boat: null });
    assert.equal(await connection(), undefined);
    assert.ok(boat.sandboxes.has(first.p), "kept on Boat");
    const [listed] = (await plane.listMachines(cloud, USER)).machines;
    assert.deepEqual(listed.unreachable, { code: "boat_not_connected", message: "Can't reach your Boat." });
    await assert.rejects(plane.resumeMachine(cloud, USER, first.id, SITE), refused("boat_not_connected", { message: "Can't reach your Boat." }));
    assert.deepEqual(await plane.deleteMachine(cloud, USER, first.id), { leftOnBoat: true });
    assert.deepEqual([(await row(first.id)).state, (await row(first.id)).deletedFor], ["deleted", "left_on_boat"]);
    assert.ok(boat.sandboxes.has(first.p), "a settle with no Boat leaves the machine to it");

    const second = await running({ task: "Two" });
    assert.deepEqual(await account.removeBoat(cloud, USER, { machines: "delete" }), { boat: null });
    assert.equal(boat.sandboxes.has(second.p), false);
    assert.equal((await row(second.id)).state, "deleted");
    assert.equal(await connection(), undefined);
  });

  test("pending retirement keeps the original Boat identity until the provider confirms removal", async () => {
    const { id, p } = await running();
    await account.removeBoat(cloud, USER, { machines: "keep" });
    assert.deepEqual(await plane.deleteMachine(cloud, USER, id), { leftOnBoat: true });
    assert.deepEqual(await plane.deleteMachine(cloud, USER, id), { leftOnBoat: true });
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "left_on_boat" });
    assert.equal((await row(id)).providerId, p);

    await account.saveBoatKey(cloud, USER, { key: OTHER_KEY });
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "left_on_boat" });
    await account.saveBoatKey(cloud, USER, { key: KEY });
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "left_on_boat" });
    assert.ok(boat.sandboxes.has(p));
    assert.deepEqual(await plane.deleteMachine(cloud, USER, id), {});
    assert.equal(boat.sandboxes.has(p), false);
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "retired" });
  });

  test("retirement reconciles a vanished provider machine without needing its owner", async () => {
    const { id, p } = await running();
    boat.sandboxes.delete(p);
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "retired" });
    assert.deepEqual([(await row(id)).state, (await row(id)).providerId], ["deleted", null]);
    await assert.rejects(plane.machineRetirement(cloud, OTHER_USER, id), refused("not_found"));
  });

  test("retirement, sweep and wake keep a present sandbox with missing labels unresolved", async () => {
    const { id, p } = await running();
    delete boat.sandboxes.get(p).labels.wain;

    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "unverified" });
    await assert.rejects(plane.deleteMachine(cloud, USER, id), refused("provider_unverified"));
    await cloudMod.sweep(cloud, USER);
    await assert.rejects(plane.resumeMachine(cloud, USER, id, SITE), refused("provider_unverified"));
    assert.equal((await row(id)).providerId, p);
    assert.ok(boat.sandboxes.has(p));

    boat.sandboxes.delete(p);
    assert.deepEqual(await plane.machineRetirement(cloud, USER, id), { retirement: "retired" });
    assert.deepEqual([(await row(id)).state, (await row(id)).providerId], ["deleted", null]);
  });

  test("Boat disconnect with Delete retains an unverified sandbox and its connection", async () => {
    const { id, p } = await running();
    delete boat.sandboxes.get(p).labels.wain;

    await assert.rejects(account.removeBoat(cloud, USER, { machines: "delete" }), refused("boat_unreachable"));
    assert.equal((await row(id)).providerId, p);
    assert.ok(await connection());

    await account.removeBoat(cloud, USER, { machines: "keep" });
    assert.deepEqual(await plane.deleteMachine(cloud, USER, id), { leftOnBoat: true });
    await account.saveBoatKey(cloud, USER, { key: KEY });
    await assert.rejects(account.removeBoat(cloud, USER, {}), refused("has_tasks"));
    await assert.rejects(account.removeBoat(cloud, USER, { machines: "delete" }), refused("boat_unreachable"));
    assert.deepEqual([(await row(id)).deletedFor, (await row(id)).providerId], ["left_on_boat", p]);
    assert.ok(await connection());
    assert.ok(!boat.calls.some((call) => call.method === "DELETE" && call.path.endsWith(`/${p}`)));

    boat.sandboxes.delete(p);
    assert.deepEqual(await account.removeBoat(cloud, USER, { machines: "delete" }), { boat: null });
    assert.deepEqual([(await row(id)).deletedFor, (await row(id)).providerId], [null, null]);
    assert.equal(await connection(), undefined);
  });

  /// Runs Boat's sign-in as a browser would, answering Boat's page the way
  /// the fake is set to, and hands the return to the callback. `onBoat` runs
  /// while the browser is on Boat's page.
  async function signIn(user = USER, session = user, body = undefined, onBoat = async () => {}) {
    const { url } = await account.boatConnectUrl(cloud, user, SITE, body);
    const state = new URL(url).searchParams.get("state");
    const to = await account.boatAuthorize(cloud, state, session);
    if (!to.url) return to;
    const res = await fetch(to.url, { redirect: "manual" });
    const back = new URL(res.headers.get("location"));
    assert.equal(back.origin + back.pathname, CLIENT.redirectUri);
    await onBoat();
    const outcome = await account.boatCallback(cloud, back.searchParams, session);
    return { ...outcome, back };
  }

  test("Sign in with Boat connects the user who started it, with every scope Wain asks for", async () => {
    assert.deepEqual(await signIn(USER, OTHER_USER), { boat: "failed", reason: "wrong_account" });
    const done = await signIn();
    assert.equal(done.boat, "connected");
    const auth = boat.calls.find((c) => c.path === "/api/boat/oauth2/authorize");
    const q = new URL(auth.path + auth.query, "http://boat").searchParams;
    assert.deepEqual([q.get("code_challenge_method"), q.get("redirect_uri")], ["S256", CLIENT.redirectUri]);
    assert.deepEqual(q.get("scope").split(" "), account.BOAT_SCOPES);
    assert.deepEqual(await account.boatCallback(cloud, done.back.searchParams, USER), { boat: "failed", reason: "expired" }, "a return works once");
    const status = await account.boatStatus(cloud, USER);
    assert.deepEqual([status.boat.way, status.boat.account.name], ["sign_in", "ada"]);
    const saved = JSON.parse(vault.open((await connection()).sealed, `boat-account:${USER}`));
    assert.match(saved.access, /^boat_/);
    assert.match(saved.refresh, /^boatrt_/);
  });

  test("a cancelled or narrowed sign-in saves nothing", async () => {
    boat.oauth.deny = true;
    assert.deepEqual((({ back, ...o }) => o)(await signIn()), { boat: "cancelled" });
    boat.oauth.deny = false;
    boat.oauth.untick = ["host"];
    assert.deepEqual((({ back, ...o }) => o)(await signIn()), { boat: "failed", reason: "missing_scope" });
    assert.equal(await connection(), undefined);
    await settle();
    assert.ok(boat.calls.some((c) => c.path === "/api/boat/oauth2/revoke"), "the narrowed grant is given back");
  });

  test("a sign-in refreshes once however many callers want it, and an ended one says so", async () => {
    await signIn();
    await db.query(`update boat_account set "accessExpiresAt" = now() + interval '30 seconds' where "userId" = $1`, [USER]);
    const old = JSON.parse(vault.open((await connection()).sealed, `boat-account:${USER}`));
    await Promise.all([account.boatConnection(cloud, USER), account.boatConnection(cloud, USER), account.boatStatus(cloud, USER)]);
    assert.equal(boat.oauth.refreshes, 1, "one refresh: Boat ends a sign-in whose refresh token is used twice");
    const now = JSON.parse(vault.open((await connection()).sealed, `boat-account:${USER}`));
    assert.notEqual(now.refresh, old.refresh);
    assert.ok((await connection()).accessExpiresAt > new Date(Date.now() + 50 * 60_000));
    const { provider } = await account.boatConnection(cloud, USER);
    assert.deepEqual(await provider.list(), []);

    boat.revoke(now.access);
    await assert.rejects(provider.list(), (e) => e.code === "credential_refused");
    const message = "Your Boat sign-in ended.";
    assert.deepEqual((await account.boatStatus(cloud, USER)).boat.broken, { reason: "sign_in_ended", message });
    await assert.rejects(start(), refused("boat_sign_in_ended", { message }));
    assert.equal((await signIn()).boat, "connected", "signing in again mends it");
    assert.equal((await connection()).brokenFor, null);
    await account.removeBoat(cloud, USER, {});
    await settle();
    assert.ok(boat.calls.filter((c) => c.path === "/api/boat/oauth2/revoke").length >= 1, "Remove gives the grant back");
  });
});
