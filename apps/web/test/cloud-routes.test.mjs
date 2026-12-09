import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { instaboxProvider } from "../src/lib/cloud/instabox.ts";
import { fakeBoat } from "./fake-boat.mjs";
import { fakeDodo, PRODUCTS, signWebhook } from "./fake-dodo.mjs";
import { fakeGitHub } from "./fake-github.mjs";
import { openInstabox } from "./fake-instabox.mjs";
import { nextDev } from "./next-dev.mjs";

/// Wain Cloud's routes under a real `next dev`, against fake Instabox, fake
/// GitHub, fake Dodo and a real Postgres: who may call each, that a start or
/// wake is refused until the org can pay, and that Dodo's signed webhook is
/// what lets it. The plane's own behaviour is cloud-plane.test.mjs's, and
/// billing's is cloud-billing.test.mjs's. Needs a throwaway database, which it
/// migrates and writes to:
///
///   docker run -d --name wain-test-pg -e POSTGRES_PASSWORD=wain -p 127.0.0.1:55432:5432 postgres:18-alpine
///   WAIN_TEST_DATABASE_URL=postgres://postgres:wain@127.0.0.1:55432/postgres pnpm test
///
/// Skipped without one. Refuses any database not on this machine.

const DB = process.env.WAIN_TEST_DATABASE_URL;
const local = DB && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(DB).hostname);
const skip = !DB ? "set WAIN_TEST_DATABASE_URL to a throwaway Postgres" : !local && "WAIN_TEST_DATABASE_URL is not local";

const SECRET = "cloud-routes-secret";
const AUTH_SECRET = "cloud-routes-secret-cloud-routes-secret";
const VAULT_KEY = randomBytes(32).toString("base64");
const CRON = "cron-secret";
const DODO_KEY = "dodo_test_routes";
const WEBHOOK_KEY = `whsec_${Buffer.from("cloud-routes-webhook-key").toString("base64")}`;
const PLAN = { image: "wain-cloud", port: 7417, idleSeconds: 900 };
const hmac = (what) => createHmac("sha256", SECRET).update(what).digest("hex");
const hash = (s) => createHash("sha256").update(s).digest("hex");
// Never spawnSync while a fake serves from this process: it would stall it.
const run = promisify(execFile);

describe("cloud routes", { skip }, () => {
  const tag = randomBytes(4).toString("hex");
  const USER = `cr-${tag}`;
  const ORG = `crorg-${tag}`;
  const OWNER = `routes-${tag}`;
  const REPO = `${OWNER}/app`;
  const [OWNER_ID, INSTALL, REPO_ID, OCTO] = [9_200_001, 9_200_002, 9_200_003, 9_200_004];
  const TOKEN = `app_${randomBytes(16).toString("base64url")}`;
  // An owner of the same org that WAIN_CLOUD_ACCOUNTS leaves out.
  const OUTSIDER = `cro-${tag}`;
  const OUT_TOKEN = `app_${randomBytes(16).toString("base64url")}`;
  let app, db, gh, h, dodo, boat;

  const call = (method, path, { token = TOKEN, body } = {}) =>
    fetch(app.base + path, {
      method,
      headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
  /// The site's own session cookie for `userId`, signed the way Better Auth
  /// signs it, for the routes the website's Billing page posts to.
  async function siteCookie(userId) {
    const token = randomBytes(24).toString("base64url");
    await db.query(
      `insert into session (id, "expiresAt", token, "createdAt", "updatedAt", "userId") values ($1, now() + interval '1 day', $2, now(), now(), $3)`,
      [crypto.randomUUID(), token, userId],
    );
    const signature = createHmac("sha256", AUTH_SECRET).update(token).digest("base64");
    return `better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
  }
  const site = (path, cookie, body = { credit: 1000 }) =>
    fetch(app.base + path, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
  const row = async (id) => (await db.query(`select * from cloud_machine where id = $1`, [id])).rows[0];
  const callsTo = (method, path) => h.box.calls.filter((c) => c.method === method && c.path === path);

  /// A machine as a start leaves one, written here so a test needs no
  /// credit: awake on Instabox with its run open.
  async function machine() {
    const m = await h.provider.create([], undefined, { spec: { vcpus: 2, memMiB: 4096 } });
    await h.settle();
    h.setState(m.id, "running");
    const id = crypto.randomUUID();
    await db.query(
      `insert into cloud_machine (id, "organizationId", "userId", slug, size, state, "providerId", "resumeTurn", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, '2cpu-4gb', 'awake', $5, false, now(), now())`,
      [id, ORG, USER, REPO, m.id],
    );
    await db.query(
      `insert into machine_run (id, "organizationId", "userId", "machineId", size, "startedAt", "perHourCents")
       values ($1, $2, $3, $4, '2cpu-4gb', now(), 5)`,
      [crypto.randomUUID(), ORG, USER, id],
    );
    return { id, p: m.id };
  }

  before(async () => {
    const env = { DATABASE_URL: DB, BETTER_AUTH_SECRET: AUTH_SECRET };
    const migrate = spawnSync("node_modules/.bin/auth", ["migrate", "--config", "src/lib/auth.ts", "-y"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    assert.equal(migrate.status, 0, migrate.stdout + migrate.stderr);
    // `pnpm db:migrate`'s second half: a fresh database's declared defaults.
    const defaults = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "scripts/column-defaults.mts"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    assert.equal(defaults.status, 0, defaults.stdout + defaults.stderr);
    db = new pg.Client({ connectionString: DB });
    await db.connect();
    await db.query(`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, 'T', $2, true, now(), now())`, [
      USER,
      `${USER}@example.com`,
    ]);
    await db.query(`insert into "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") values ($1, $2, 'github', $3, now(), now())`, [
      `${USER}-gh`,
      String(OCTO),
      USER,
    ]);
    await db.query(`insert into app_session (id, "userId", "tokenHash", name, app) values ($1, $2, $3, 'Test Mac', 'desktop')`, [
      crypto.randomUUID(),
      USER,
      hash(TOKEN),
    ]);
    await db.query(`insert into organization (id, name, slug, "createdAt") values ($1, 'Plorigo', $1, now())`, [ORG]);
    await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, 'owner', now())`, [`${ORG}-m`, ORG, USER]);
    await db.query(`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, 'O', $2, true, now(), now())`, [
      OUTSIDER,
      `${OUTSIDER}@example.com`,
    ]);
    await db.query(`insert into app_session (id, "userId", "tokenHash", name, app) values ($1, $2, $3, 'Other Mac', 'desktop')`, [
      crypto.randomUUID(),
      OUTSIDER,
      hash(OUT_TOKEN),
    ]);
    await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, 'owner', now())`, [`${ORG}-o`, ORG, OUTSIDER]);
    await db.query(
      `insert into org_github_account (id, "organizationId", "githubAccountId", login, "verifiedAt", "createdAt") values ($1, $2, $3, $4, now(), now())`,
      [`${ORG}-gh`, ORG, OWNER_ID, OWNER],
    );

    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    gh = await fakeGitHub({ appId: "4243", publicKey: publicKey.export({ type: "spki", format: "pem" }) });
    gh.installations.set(INSTALL, { account: { id: OWNER_ID, login: OWNER, type: "Organization" }, selection: "all" });
    gh.repos.set(REPO_ID, { name: REPO, installation: INSTALL });
    gh.users.set(OCTO, { login: `octo-${tag}`, push: new Set([REPO_ID]), admin: new Set() });
    h = await openInstabox({ instaboxProvider, plan: PLAN });
    dodo = await fakeDodo({ key: DODO_KEY });
    boat = await fakeBoat({ client: { id: "boatapp_wain", secret: "boatsecret_wain", redirectUri: null } });
    boat.addShare("bsh_wain");

    app = await nextDev("/api/app/me", {
      ...env,
      INSTABOX_API_KEY: "ibk_test",
      INSTABOX_API_URL: h.box.url,
      WAIN_CLOUD_SECRET: SECRET,
      WAIN_VAULT_KEY: VAULT_KEY,
      CRON_SECRET: CRON,
      WAIN_GITHUB_API_URL: gh.url,
      GITHUB_APP_ID: "4243",
      // Flattened, as an env store keeps it.
      GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).replace(/\n/g, "\\n"),
      DODO_PAYMENTS_API_KEY: DODO_KEY,
      DODO_PAYMENTS_BASE_URL: dodo.url,
      DODO_PAYMENTS_WEBHOOK_KEY: WEBHOOK_KEY,
      WAIN_CLOUD_PRODUCT_PLUS: PRODUCTS.plus,
      WAIN_CLOUD_PRODUCT_PRO: PRODUCTS.pro,
      WAIN_CLOUD_PRODUCT_CREDIT: PRODUCTS.credit,
      WAIN_CLOUD_PRODUCT_TRIAL: PRODUCTS.trial,
      WAIN_BOAT_API_URL: boat.apiUrl,
      WAIN_BOAT_OAUTH_URL: boat.oauthUrl,
      WAIN_BOAT_IMAGE: "bsh_wain",
      WAIN_BOAT_CLIENT_ID: "boatapp_wain",
      WAIN_BOAT_CLIENT_SECRET: "boatsecret_wain",
      // Spaced and cased unlike the stored email, which must still match.
      WAIN_CLOUD_ACCOUNTS: ` nobody@example.com ,  ${USER.toUpperCase()}@Example.COM `,
    });
  });

  after(async () => {
    await app?.stop();
    const tables = ["cloud_notice", "cloud_billing_event", "cloud_checkout", "cloud_payment", "cloud_credit", "cloud_billing", "machine_run", "cloud_machine"];
    for (const t of tables) await db?.query(`delete from ${t} where "organizationId" = $1`, [ORG]);
    await db?.query(`delete from agent_key where "userId" = $1`, [USER]);
    await db?.query(`delete from boat_account where "userId" = $1`, [USER]);
    await db?.query(`delete from organization where id = $1`, [ORG]);
    await db?.query(`delete from "account" where "userId" = $1`, [USER]);
    await db?.query(`delete from "user" where id = any($1)`, [[USER, OUTSIDER]]);
    await db?.end();
    await gh?.close();
    await h?.close();
    await dodo?.close();
    await boat?.close();
  });

  test("the app's routes want its sign-in", async () => {
    assert.equal((await call("GET", "/api/app/cloud/machines", { token: null })).status, 401);
    assert.equal((await call("GET", "/api/app/cloud/machines", { token: "app_wrong" })).status, 401);
    const listed = await call("GET", "/api/app/cloud/machines");
    assert.equal(listed.status, 200);
    assert.deepEqual(await listed.json(), { machines: [] });
  });

  test("signed-in bound retirement rejects malformed identity and probes without changing the machine", async () => {
    const { id, p } = await machine();
    const path = `/api/app/cloud/machines/${id}/retirement`;
    const before = h.box.calls.length;
    for (const method of ["DELETE", "PUT", "PATCH"]) {
      for (const body of [undefined, {}, { providerId: 42 }, { providerId: "../other" }]) {
        const refused = await call(method, path, { body });
        assert.equal(refused.status, 400);
        assert.equal((await refused.json()).error, "invalid_provider_id");
      }
    }
    const supported = await call("PATCH", path, { body: { providerId: p } });
    assert.equal(supported.status, 200);
    assert.deepEqual(await supported.json(), { boundRetirement: true });
    assert.deepEqual(h.box.calls.slice(before), []);
    const current = await row(id);
    assert.deepEqual([current.providerId, current.state, current.retirement], [p, "awake", null]);
    assert.equal((await call("DELETE", `/api/app/cloud/machines/${id}`)).status, 200);
  });

  test("the picker's state names each org's plan and why Cloud is greyed, and which orgs hold a repo", async () => {
    assert.equal((await call("GET", "/api/app/cloud/state", { token: null })).status, 401);
    const state = await (await call("GET", `/api/app/cloud/state?repo=${REPO}`)).json();
    assert.deepEqual(state.sizes.map((s) => s.id), ["2cpu-4gb", "4cpu-8gb", "8cpu-16gb"]);
    assert.equal(state.defaultSize, "4cpu-8gb");
    const org = state.orgs.find((o) => o.id === ORG);
    assert.deepEqual(org.refused, { code: "no_plan", message: "No plan on Plorigo" });
    assert.deepEqual(org.blocked, { "8cpu-16gb": "Plus and up" });
    assert.equal(org.trial.open, true);
    assert.equal(org.manage, true);
    assert.deepEqual(state.repo, { slug: REPO, owner: OWNER, orgIds: [ORG], refused: null });
    const stranger = await (await call("GET", "/api/app/cloud/state?repo=nobody-holds/app")).json();
    assert.deepEqual(stranger.repo.refused, { code: "no_org", message: "Connect nobody-holds's GitHub to use Cloud." });
    assert.equal((await call("GET", "/api/app/cloud/state?repo=not a repo")).status, 400);
  });

  test("a start is refused until billing says the org can pay, and makes nothing", async () => {
    const before = h.box.machines.size;
    const res = await call("POST", "/api/app/cloud/machines", { body: { repo: REPO, size: "2cpu-4gb" } });
    assert.equal(res.status, 402);
    assert.deepEqual(await res.json(), { error: "no_plan", message: "Plorigo has no Cloud plan or credit." });
    assert.equal(h.box.machines.size, before);
    const stranger = await call("POST", "/api/app/cloud/machines", { body: { repo: "stranger/app" } });
    assert.deepEqual([stranger.status, (await stranger.json()).error], [403, "no_org"]);
  });

  test("your Boat wants the app's sign-in; a key connects it once the terms are accepted, a task starts there with no plan, and Remove asks about it", async () => {
    assert.equal((await call("GET", "/api/app/cloud/boat", { token: null })).status, 401);
    const first = await (await call("GET", "/api/app/cloud/boat")).json();
    const { url, changes } = first.terms;
    assert.deepEqual(first, { signIn: true, available: true, terms: { version: first.terms.version, accepted: false, url, changes }, boat: null });
    assert.match(first.terms.version, /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual([new URL(url).pathname, new URL(changes).hash], ["/docs/reference/cloud-terms", "#changes"]);
    const bad = await call("PUT", "/api/app/cloud/boat", { body: { key: "nope" } });
    assert.deepEqual([bad.status, (await bad.json()).error], [400, "invalid_key"]);
    const unaccepted = await call("PUT", "/api/app/cloud/boat", { body: { key: "boat_test_key" } });
    assert.deepEqual([unaccepted.status, await unaccepted.json()], [
      400,
      { error: "terms_not_accepted", message: "Accept the Wain Cloud terms to connect your Boat.", terms: first.terms.version },
    ]);
    assert.equal((await db.query(`select 1 from boat_account where "userId" = $1`, [USER])).rowCount, 0);
    const put = await call("PUT", "/api/app/cloud/boat", { body: { key: "boat_test_key", terms: first.terms.version } });
    assert.equal(put.status, 200);
    const connected = await put.json();
    assert.deepEqual([connected.boat.account, connected.terms.accepted], [{ id: "usr_1", name: "ada" }, true]);
    // The terms move on: the connection stays, and accepting them is its own call.
    await db.query(`delete from cloud_terms_acceptance where "userId" = $1`, [USER]);
    const stale = await call("POST", "/api/app/cloud/boat/terms", { body: { terms: "2026-01-01" } });
    assert.deepEqual([stale.status, (await stale.json()).error], [400, "terms_not_accepted"]);
    const agreed = await (await call("POST", "/api/app/cloud/boat/terms", { body: { terms: first.terms.version } })).json();
    assert.deepEqual([agreed.boat.account.name, agreed.terms.accepted], ["ada", true]);
    const shown = await (await fetch(`${app.base}/cloud/boat?boat=connected`, { headers: { Cookie: await siteCookie(USER) } })).text();
    assert.match(shown, /Your tasks can now run on your Boat account\.[\s\S]*ada[\s\S]*Boat account · Billed by Boat/, "the return page names the account");
    const tested = await call("POST", "/api/app/cloud/boat/test");
    assert.equal((await tested.json()).boat.broken, null);
    const started = await call("POST", "/api/app/cloud/machines", { body: { repo: REPO, host: "boat", size: "2cpu-4gb" } });
    assert.equal(started.status, 200, "no plan needed on the user's Boat");
    const { machine } = await started.json();
    assert.equal(machine.host, "boat");
    const listed = (await (await call("GET", "/api/app/cloud/machines")).json()).machines.find((m) => m.id === machine.id);
    assert.deepEqual([listed.host, listed.cents, listed.unreachable], ["boat", null, null]);
    const ask = await call("DELETE", "/api/app/cloud/boat");
    const asked = await ask.json();
    assert.deepEqual([ask.status, asked.error, asked.tasks.map((t) => t.id)], [409, "has_tasks", [machine.id]]);
    const removed = await call("DELETE", "/api/app/cloud/boat?machines=delete");
    assert.deepEqual([removed.status, await removed.json()], [200, { boat: null }]);
    assert.equal(boat.sandboxes.size, 0);
    assert.equal((await row(machine.id)).state, "deleted");
  });

  test("Sign in with Boat starts in the app and goes through the site's own sign-in", async () => {
    const { terms } = await (await call("GET", "/api/app/cloud/boat")).json();
    const res = await call("POST", "/api/app/cloud/boat/connect", { body: { terms: terms.version } });
    const { url } = await res.json();
    assert.match(url, new RegExp(`^${app.base}/api/cloud/boat/start\\?state=wbs_`));
    const hop = await fetch(url, { redirect: "manual" });
    assert.equal(hop.status, 303);
    const login = new URL(hop.headers.get("location"));
    assert.equal(login.pathname, "/login");
    assert.equal(login.searchParams.get("next"), new URL(url).pathname + new URL(url).search, "signed out, the browser signs in and comes back");
    const back = await fetch(`${app.base}/api/cloud/boat/callback?code=x&state=y`, { redirect: "manual" });
    const landed = new URL(back.headers.get("location"));
    assert.deepEqual([landed.pathname, landed.search], ["/cloud/boat", "?boat=failed&reason=signed_out"], "codes only, never text");
    const page = await (await fetch(landed)).text();
    assert.match(page, /Couldn(&#x27;|')t connect Boat[\s\S]*Sign in to Wain in this browser/);
    const moved = await (await fetch(`${app.base}/cloud/boat?boat=failed&reason=terms_not_accepted`)).text();
    assert.match(moved, /Accept the Wain Cloud terms in Wain, then connect again\./, "the terms moving mid sign-in has its own line");
  });

  test("a heartbeat wants the machine's own secret; with no billing it pauses the machine to finish later", async () => {
    const { id, p } = await machine();
    const beat = (secret, body) =>
      fetch(`${app.base}/api/cloud/heartbeat`, { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: JSON.stringify(body) });
    assert.equal((await beat(hmac("machine:other"), { sandbox: p, busy: true })).status, 401);
    assert.equal((await beat(hmac(`machine:${id}`), { sandbox: p })).status, 400);
    assert.equal((await beat(hmac(`machine:${id}`), { sandbox: p, busy: true })).status, 204);
    const r = await row(id);
    assert.deepEqual([r.state, r.pausedFor, r.resumeTurn], ["paused", "no_credit", true]);
    assert.equal(callsTo("POST", `/v1/machines/${p}/suspend`).length, 1);

    const woken = await call("POST", `/api/app/cloud/machines/${id}/resume`);
    assert.deepEqual([woken.status, (await woken.json()).error], [402, "no_plan"]);
  });

  test("your accounts want the app's sign-in, and a key goes in sealed and comes back as its last four", async () => {
    const key = `sk-ant-api03-${randomBytes(30).toString("base64url")}`;
    assert.equal((await call("GET", "/api/app/cloud/accounts", { token: null })).status, 401);
    assert.equal((await call("PUT", "/api/app/cloud/accounts/anthropic", { token: "app_wrong", body: { key } })).status, 401);
    const empty = await (await call("GET", "/api/app/cloud/accounts")).json();
    assert.deepEqual(
      empty.accounts.map((a) => [a.provider, a.key, a.way]),
      [
        ["anthropic", null, "machine"],
        ["openai", null, "machine"],
      ],
    );
    const bad = await call("PUT", "/api/app/cloud/accounts/anthropic", { body: { key: "sk-proj-not-anthropic-at-all-0000" } });
    assert.deepEqual([bad.status, (await bad.json()).error], [400, "invalid_key"]);
    const unknown = await call("PUT", "/api/app/cloud/accounts/google", { body: { key } });
    assert.deepEqual([unknown.status, (await unknown.json()).error], [404, "unknown_provider"]);
    const saved = await call("PUT", "/api/app/cloud/accounts/anthropic", { body: { key } });
    const text = await saved.text();
    assert.equal(saved.status, 200);
    assert.ok(!text.includes(key.slice(0, -4)));
    assert.equal(JSON.parse(text).account.key.last4, key.slice(-4));
    const { rows } = await db.query(`select sealed from agent_key where "userId" = $1`, [USER]);
    assert.ok(rows[0].sealed.startsWith("wv1.") && !rows[0].sealed.includes(key));
    const off = await call("PATCH", "/api/app/cloud/accounts/anthropic", { body: { way: "machine" } });
    assert.equal((await off.json()).account.way, "machine");
    const noKey = await call("PATCH", "/api/app/cloud/accounts/openai", { body: { way: "key" } });
    assert.deepEqual([noKey.status, (await noKey.json()).error], [409, "no_key"]);
    await call("PATCH", "/api/app/cloud/accounts/anthropic", { body: { way: "key" } });

    // The machine asks for its starter's keys with its own secret, and holds them in memory.
    const { id, p } = await machine();
    const keys = (secret, body = { sandbox: p }) =>
      fetch(`${app.base}/api/cloud/agent-keys`, { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: JSON.stringify(body) });
    assert.equal((await keys(hmac("machine:other"))).status, 401);
    assert.equal((await keys(hmac(`machine:${id}`), {})).status, 400);
    const handed = await keys(hmac(`machine:${id}`));
    assert.equal(handed.status, 200);
    assert.equal(handed.headers.get("cache-control"), "no-store");
    assert.deepEqual(await handed.json(), { env: { ANTHROPIC_API_KEY: key }, project: {} });
    await db.query(`update cloud_machine set state = 'paused' where id = $1`, [id]);
    assert.deepEqual(await (await keys(hmac(`machine:${id}`))).json(), { env: {}, project: {} }, "a paused machine is handed nothing");
    await db.query(`update cloud_machine set state = 'awake' where id = $1`, [id]);

    // How a sign-in on the machine ended, counted and nothing kept.
    const report = (body) =>
      fetch(`${app.base}/api/cloud/sign-in`, {
        method: "POST",
        headers: { Authorization: `Bearer ${hmac(`machine:${id}`)}` },
        body: JSON.stringify({ sandbox: p, ...body }),
      });
    assert.equal((await report({ agent: "codex", outcome: "signed_in" })).status, 204);
    assert.equal((await report({ agent: "codex", outcome: "declined" })).status, 204);
    assert.equal((await report({ agent: "codex", outcome: "sk-proj-123" })).status, 400);

    const removed = await call("DELETE", "/api/app/cloud/accounts/anthropic");
    assert.equal((await removed.json()).account.key, null);
    assert.deepEqual(await (await keys(hmac(`machine:${id}`))).json(), { env: {}, project: {} });

    // Gone, its run costing nothing, so the billing tests start from an untouched balance.
    await db.query(`update machine_run set "endedAt" = "startedAt" where "machineId" = $1`, [id]);
    await db.query(`update cloud_machine set state = 'deleted', "providerId" = null where id = $1`, [id]);
  });

  test("WAIN_CLOUD_ACCOUNTS answers every user route 404 for an account it doesn't list, as if Cloud weren't set up", async () => {
    const machines = h.box.machines.size;
    const key = `sk-ant-api03-${randomBytes(30).toString("base64url")}`;
    const someMachine = crypto.randomUUID();
    const userRoutes = [
      ["GET", "/api/app/cloud/orgs"],
      ["GET", "/api/app/cloud/machines"],
      ["POST", "/api/app/cloud/machines", { repo: REPO, size: "2cpu-4gb" }],
      ["POST", `/api/app/cloud/machines/${someMachine}/resume`],
      ["DELETE", `/api/app/cloud/machines/${someMachine}`],
      ["GET", "/api/app/cloud/accounts"],
      ["PUT", "/api/app/cloud/accounts/anthropic", { key }],
      ["PATCH", "/api/app/cloud/accounts/anthropic", { way: "machine" }],
      ["DELETE", "/api/app/cloud/accounts/anthropic"],
      ["GET", `/api/app/cloud/orgs/${ORG}/billing`],
      ["GET", `/api/app/cloud/orgs/${ORG}/github`],
      ["POST", `/api/app/cloud/orgs/${ORG}/github`, { login: OWNER }],
      ["POST", `/api/app/cloud/orgs/${ORG}/github/connect`],
      ["GET", `/api/app/cloud/orgs/${ORG}/github/${OWNER_ID}/repos`],
      ["DELETE", `/api/app/cloud/orgs/${ORG}/github/${OWNER_ID}`],
      ["GET", "/api/app/cloud/boat"],
      ["PUT", "/api/app/cloud/boat", { key: `boat_${randomBytes(16).toString("base64url")}` }],
      ["POST", "/api/app/cloud/boat/test"],
      ["POST", "/api/app/cloud/boat/connect"],
      ["DELETE", "/api/app/cloud/boat"],
    ];
    for (const [method, path, body] of userRoutes) {
      const res = await call(method, path, { token: OUT_TOKEN, body });
      assert.deepEqual([res.status, await res.text()], [404, ""], `${method} ${path}`);
    }
    const outside = await siteCookie(OUTSIDER);
    for (const path of [`/api/cloud/billing/orgs/${ORG}/checkout`, `/api/cloud/billing/orgs/${ORG}/portal`]) {
      const res = await site(path, outside);
      assert.deepEqual([res.status, await res.text()], [404, ""], path);
    }
    for (const path of ["/api/cloud/boat/start?state=wbs_x", "/api/cloud/boat/callback?state=wbs_x&code=c"]) {
      const res = await fetch(app.base + path, { headers: { Cookie: outside }, redirect: "manual" });
      assert.deepEqual([res.status, await res.text()], [404, ""], path);
    }
    assert.equal((await db.query(`select 1 from boat_account where "userId" = $1`, [OUTSIDER])).rowCount, 0);
    assert.equal(h.box.machines.size, machines);
    assert.equal((await db.query(`select 1 from agent_key where "userId" = $1`, [OUTSIDER])).rowCount, 0);
    assert.equal((await db.query(`select 1 from org_github_account where "organizationId" = $1`, [ORG])).rowCount, 1);
    // Signed out is still told to sign in, as before.
    assert.equal((await call("GET", "/api/app/cloud/machines", { token: null })).status, 401);

    // The listed account, an owner of the same org, gets through each wrapper.
    assert.equal((await call("GET", "/api/app/cloud/orgs")).status, 200);
    assert.equal((await call("GET", "/api/app/cloud/machines")).status, 200);
    assert.equal((await call("GET", "/api/app/cloud/accounts")).status, 200);
    assert.equal((await call("GET", `/api/app/cloud/orgs/${ORG}/billing`)).status, 200);
    const card = await call("GET", `/api/app/cloud/orgs/${ORG}/github`);
    assert.equal(card.status, 200, await card.clone().text());
    const inside = await siteCookie(USER);
    const checkout = await site(`/api/cloud/billing/orgs/${ORG}/checkout`, inside);
    assert.deepEqual([checkout.status, (await checkout.json()).error], [400, "terms_not_accepted"]);
    const portal = await site(`/api/cloud/billing/orgs/${ORG}/portal`, inside);
    assert.deepEqual([portal.status, (await portal.json()).error], [404, "no_billing"]);
  });

  const webhook = (body, headers) =>
    fetch(`${app.base}/api/cloud/billing/webhook`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });

  test("buying and the portal want the site's sign-in, sent as JSON", async () => {
    for (const path of [`/api/cloud/billing/orgs/${ORG}/checkout`, `/api/cloud/billing/orgs/${ORG}/portal`]) {
      const form = await fetch(app.base + path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "credit=1000" });
      assert.equal(form.status, 415);
      assert.equal((await call("POST", path, { token: null, body: { credit: 1000 } })).status, 401);
    }
  });

  test("Dodo's webhook wants its signature; a paid pack applies once and lets a start through", async () => {
    // A pack checkout as the Billing page leaves one.
    dodo.checkouts.set("cks_routes", { product_cart: [{ product_id: PRODUCTS.credit, quantity: 1, amount: 1000 }], customer: {}, metadata: {} });
    await db.query(
      `insert into cloud_checkout (id, "organizationId", "userId", kind, cents, terms, "createdAt") values ('cks_routes', $1, $2, 'credit', 1000, 'test', now())`,
      [ORG, USER],
    );
    const body = JSON.stringify({ type: "payment.succeeded", data: dodo.pay("cks_routes") });
    const signed = signWebhook(WEBHOOK_KEY, `msg_${tag}`, body);
    assert.equal((await webhook(body, { ...signed, "webhook-signature": "v1,bm9wZQ==" })).status, 401);
    assert.equal((await webhook(body.replace("1000", "9000"), signed)).status, 401);
    assert.equal((await webhook(body, signWebhook(WEBHOOK_KEY, `msg_${tag}`, body, Math.floor(Date.now() / 1000) - 600))).status, 401);
    const first = await webhook(body, signed);
    assert.deepEqual([first.status, await first.json()], [200, { applied: "applied" }]);
    assert.deepEqual(await (await webhook(body, signed)).json(), { applied: "duplicate" });

    assert.equal((await call("GET", `/api/app/cloud/orgs/${ORG}/billing`, { token: null })).status, 401);
    const summary = await (await call("GET", `/api/app/cloud/orgs/${ORG}/billing`)).json();
    assert.deepEqual(
      [summary.plan.id, summary.creditCents, summary.left, summary.manage, summary.awakeCap],
      ["free", 1000, "$10.00 left · about 100 hours at 4 vCPU", true, 10],
    );
    assert.equal((await call("GET", `/api/app/cloud/orgs/crorg-nobody/billing`)).status, 404);

    const started = await call("POST", "/api/app/cloud/machines", { body: { repo: REPO, size: "2cpu-4gb" } });
    assert.equal(started.status, 200, await started.clone().text());
    const { machine: m } = await started.json();
    assert.equal((await row(m.id)).state, "awake");
    await call("DELETE", `/api/app/cloud/machines/${m.id}`);
  });

  const cron = (job, secret) =>
    run("node", ["scripts/cloud-cron.mjs", job], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, CRON_SECRET: secret, PORT: new URL(app.base).port },
    });

  test("the scheduled jobs want CRON_SECRET, and the script calls them", async () => {
    for (const job of ["sweep", "wake"]) {
      assert.equal((await call("POST", `/api/cloud/${job}`, { token: null })).status, 401);
      assert.equal((await call("POST", `/api/cloud/${job}`, { token: SECRET })).status, 401);
      await cron(job, CRON);
    }
    await assert.rejects(cron("sweep", "nope"), { code: 1 });
  });

  test("delete takes the machine off Instabox for good, and again is no error", async () => {
    const { id, p } = await machine();
    for (let i = 0; i < 2; i++) {
      const res = await call("DELETE", `/api/app/cloud/machines/${id}`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {});
    }
    assert.equal(await h.provider.get(p), null);
    assert.equal(callsTo("DELETE", `/v1/machines/${p}`)[0].headers["x-confirm-delete"], p);
    assert.equal((await row(id)).state, "deleted");
    const { machines } = await (await call("GET", "/api/app/cloud/machines")).json();
    assert.ok(!machines.some((m) => m.id === id), "a deleted task's machine is no longer listed");
  });

  test("a listing names the org and the open run's rate, and a task its org lapsed stays listed as deleted until settled", async () => {
    const { id } = await machine();
    let { machines } = await (await call("GET", "/api/app/cloud/machines")).json();
    const awake = machines.find((m) => m.id === id);
    assert.equal(awake.perHourCents, 5);
    assert.deepEqual(awake.org, { id: ORG, name: "Plorigo" });
    assert.equal(awake.deletedAt, null);
    await db.query(`update cloud_machine set state = 'deleted', "providerId" = null, "deletedFor" = 'lapsed' where id = $1`, [id]);
    await db.query(`update machine_run set "endedAt" = now() where "machineId" = $1`, [id]);
    ({ machines } = await (await call("GET", "/api/app/cloud/machines")).json());
    const gone = machines.find((m) => m.id === id);
    assert.equal(gone.phase, "deleted");
    assert.equal(gone.deletedFor, "lapsed");
    assert.ok(gone.deletedAt);
    assert.equal(gone.perHourCents, null);
    assert.equal((await call("DELETE", `/api/app/cloud/machines/${id}`)).status, 200);
    ({ machines } = await (await call("GET", "/api/app/cloud/machines")).json());
    assert.ok(!machines.some((m) => m.id === id), "settling it takes it off the list");
  });
});
