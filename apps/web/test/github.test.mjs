import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, describe, test } from "node:test";

import pg from "pg";

import { APP_PAGE, fakeGitHub } from "./fake-github.mjs";
import { openInstabox } from "./fake-instabox.mjs";
import { nextDev } from "./next-dev.mjs";

/// Wain Cloud's GitHub App (#254): connecting GitHub owners to Wain orgs, and
/// the per-repo tokens Cloud machines trade their grants for, under a real
/// `next dev` against a faked GitHub and Instabox. The connected half reads and
/// writes Better Auth's tables, so it needs a throwaway Postgres it may
/// migrate, as `expiry.test.mjs` says how to start:
///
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

const APP_ID = "4242";
const SECRET = "cloud-secret";
const PLAN = { image: "wain-cloud", port: 7417, idleSeconds: 900 };
const MACHINE_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  checks: "read",
  statuses: "read",
  actions: "read",
  metadata: "read",
};

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" });

describe("grants and keys, with no database", () => {
  let github;
  before(async () => {
    github = await import("../src/lib/cloud/github.ts");
  });

  test("a grant reads back only under its own key, whole", async () => {
    const { grantKey, readGrant } = github;
    const key = grantKey(SECRET);
    assert.notEqual(key, grantKey("another-secret"));
    const body = { v: 1, u: "user-1", g: 42, i: 7, r: 1001, s: "acme/app", n: "abc" };
    const enc = Buffer.from(JSON.stringify(body)).toString("base64url");
    const { createHmac } = await import("node:crypto");
    const mac = (k, b) => createHmac("sha256", k).update(`wgg1.${b}`).digest("base64url");
    assert.deepEqual(readGrant(`wgg1.${enc}.${mac(key, enc)}`, key), body);
    assert.equal(readGrant(`wgg1.${enc}.${mac(grantKey("other"), enc)}`, key), null, "another key");
    assert.equal(readGrant(`wgg1.${enc}.${mac(key, enc)}.x`, key), null, "a fourth part");
    const forged = Buffer.from(JSON.stringify({ ...body, r: 1002 })).toString("base64url");
    assert.equal(readGrant(`wgg1.${forged}.${mac(key, enc)}`, key), null, "a body moved under the old mac");
    const bad = Buffer.from(JSON.stringify({ ...body, s: "../etc" })).toString("base64url");
    assert.equal(readGrant(`wgg1.${bad}.${mac(key, bad)}`, key), null, "a slug that is no slug");
    assert.equal(readGrant("", key), null);
  });

  test("a machine's lost access counts once per reason until a token comes back", () => {
    const { lostOnce } = github;
    assert.equal(lostOnce("m1", "unlinked"), true);
    assert.equal(lostOnce("m1", "unlinked"), false, "git asking again");
    assert.equal(lostOnce("m2", "unlinked"), true, "another machine");
    assert.equal(lostOnce("m1", "no_push"), true, "a new reason");
    assert.equal(lostOnce("m1", null), false);
    assert.equal(lostOnce("m1", "no_push"), true, "lost again after a token");
  });

  test("a slug is owner/name and nothing else", () => {
    for (const ok of ["acme/app", "a-b/c.d_e", "Acme/App-2"]) assert.ok(github.isSlug(ok), ok);
    for (const bad of ["acme", "acme/app/x", "../etc", "acme/..", "acme/.", "ac me/app", 7, null]) {
      assert.ok(!github.isSlug(bad), String(bad));
    }
  });

  test("the setup page's cookie reads back only in its own shapes", async () => {
    const { encodeOutcome, readOutcome, reposLine } = await import("../src/lib/cloud/github-setup.ts");
    const good = { org: "Plorigo", owner: { login: "plorigo", type: "Organization", repos: 3 }, message: null };
    assert.deepEqual(readOutcome(encodeOutcome(good)), good);
    for (const owner of [
      { login: "<script>", type: "User", repos: null },
      { login: "x", type: "Enterprise", repos: null },
      { login: "x", type: "User", repos: -1 },
    ]) {
      assert.equal(readOutcome(encodeOutcome({ ...good, owner })), null, JSON.stringify(owner));
    }
    assert.equal(readOutcome(encodeOutcome({ ...good, message: "x".repeat(401) })), null);
    assert.equal(readOutcome("not base64 json"), null);
    assert.equal(readOutcome(undefined), null);
    assert.deepEqual(["all", 1, 3].map(reposLine), ["All repositories", "1 repository", "3 repositories"]);
  });

  test("a PEM flattened by an env store still signs", async () => {
    const { readPem } = await import("../src/lib/cloud/github-app.ts");
    assert.equal(readPem(PEM.replace(/\n/g, "\\n")), PEM);
    assert.equal(readPem(PEM.replace(/\n/g, " ")), PEM);
    assert.equal(readPem(PEM.replace(/\n/g, "")), PEM);
    assert.equal(readPem(PEM), PEM);
  });
});

describe("without the GitHub App", () => {
  let app;
  before(async () => {
    app = await nextDev("/api/cloud/github/setup", {
      GITHUB_APP_ID: "",
      GITHUB_APP_PRIVATE_KEY: "",
      WAIN_CLOUD_SECRET: SECRET,
      INSTABOX_API_KEY: "ibk_test",
    });
  });
  after(() => app?.stop());

  test("every GitHub route answers 404", async () => {
    for (const [method, path] of [
      ["POST", "/api/cloud/github/token"],
      ["GET", "/api/cloud/github/setup?state=x&installation_id=1"],
      ["GET", "/api/app/cloud/orgs/o/github"],
      ["POST", "/api/app/cloud/orgs/o/github"],
      ["POST", "/api/app/cloud/orgs/o/github/connect"],
      ["DELETE", "/api/app/cloud/orgs/o/github/1"],
      ["GET", "/api/app/cloud/orgs/o/github/1/repos"],
    ]) {
      const res = await fetch(app.base + path, { method, headers: { Authorization: "Bearer x" }, redirect: "manual" });
      assert.equal(res.status, 404, `${method} ${path}`);
    }
  });
});

describe("with the GitHub App", { skip }, () => {
  const run = randomBytes(3).toString("hex");
  const id = (what) => `gh-${run}-${what}`;
  // Wain users: `octo` on GitHub (42), `mona` (43), and one with no GitHub.
  const OCTO = 42;
  const MONA = 43;
  const USERS = { ismat: id("ismat"), mona: id("mona"), nolink: id("nolink"), stranger: id("stranger") };
  const ORGS = { acme: id("org-acme"), second: id("org-second"), mona: id("org-mona") };
  // GitHub: the app on org acme (500), user octo (42), org other-co (600)
  // where octo is no admin, and org nomem (700) without Members (read).
  const ACME = 500;
  const OTHER = 600;
  const NOMEM = 700;
  const INSTALL = { acme: 7, octo: 8, other: 9, nomem: 10 };
  const REPO = { app: 1001, readonly: 1002, unpicked: 1003, mine: 1004, mine2: 1005, elsewhere: 1006 };

  let app;
  let box;
  let gh;
  let db;
  let github;
  let setup;
  const tokens = {};

  const hash = (s) => createHash("sha256").update(s).digest("hex");
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const linkGitHub = (user, githubId) =>
    db.query(
      `insert into "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
       values ($1, $2, 'github', $3, now(), now())`,
      [randomBytes(8).toString("hex"), String(githubId), user],
    );
  const unlinkGitHub = (user) => db.query(`delete from "account" where "userId" = $1`, [user]);

  async function call(method, path, { as = "ismat", body } = {}) {
    const res = await fetch(app.base + path, {
      method,
      headers: { Authorization: `Bearer ${tokens[as]}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }

  /// Connect GitHub as `as`, then GitHub's return to the setup URL with
  /// `installation`: where the browser is sent next.
  async function connect(org, installation, as = "ismat") {
    const started = await call("POST", `/api/app/cloud/orgs/${org}/github/connect`, { as });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    const url = new URL(started.json.url);
    assert.equal(`${url.origin}${url.pathname}`, `${APP_PAGE}/installations/new`);
    const state = url.searchParams.get("state");
    const back = await fetch(
      `${app.base}/api/cloud/github/setup?installation_id=${installation}&setup_action=install&state=${encodeURIComponent(state)}`,
      { redirect: "manual" },
    );
    assert.equal(back.status, 303);
    const to = new URL(back.headers.get("location"));
    const cookie = back.headers.get("set-cookie");
    const value = cookie?.match(/^wain_github_setup=([^;]+);/)?.[1];
    return { state, path: to.pathname, query: Object.fromEntries(to.searchParams), cookie, outcome: setup.readOutcome(value) };
  }

  before(async () => {
    const env = { DATABASE_URL: DB, BETTER_AUTH_SECRET: "github-test-secret-github-test-secret" };
    const migrate = spawnSync("node_modules/.bin/auth", ["migrate", "--config", "src/lib/auth.ts", "-y"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    assert.equal(migrate.status, 0, migrate.stdout + migrate.stderr);
    db = new pg.Client({ connectionString: DB });
    await db.connect();
    for (const [name, user] of Object.entries(USERS)) {
      await db.query(
        `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt", "githubLogin")
         values ($1, $2, $3, true, now(), now(), $4)`,
        [user, name, `${user}@example.com`, name === "ismat" ? "octo" : null],
      );
      tokens[name] = `dra_${randomBytes(16).toString("base64url")}`;
      await db.query(
        `insert into app_session (id, "userId", "tokenHash", name, app) values ($1, $2, $3, 'Test Mac', 'desktop')`,
        [crypto.randomUUID(), user, hash(tokens[name])],
      );
    }
    await linkGitHub(USERS.ismat, OCTO);
    await linkGitHub(USERS.mona, MONA);
    const members = [
      [ORGS.acme, USERS.ismat, "owner"],
      [ORGS.acme, USERS.mona, "member"],
      [ORGS.acme, USERS.nolink, "admin"],
      [ORGS.second, USERS.ismat, "owner"],
      [ORGS.mona, USERS.mona, "owner"],
    ];
    for (const orgId of Object.values(ORGS)) {
      await db.query(`insert into organization (id, name, slug, "createdAt") values ($1, $1, $1, now())`, [orgId]);
    }
    for (const [orgId, user, role] of members) {
      await db.query(
        `insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, $4, now())`,
        [crypto.randomUUID(), orgId, user, role],
      );
    }
    // Rows a run before this one left under the same GitHub ids.
    await db.query(`delete from github_installation where "githubAccountId" = any($1)`, [[ACME, OCTO, OTHER, NOMEM]]);

    gh = await fakeGitHub({ appId: APP_ID, publicKey: publicKey.export({ type: "spki", format: "pem" }) });
    gh.installations.set(INSTALL.acme, { account: { id: ACME, login: "acme", type: "Organization" }, selection: "all" });
    gh.installations.set(INSTALL.octo, { account: { id: OCTO, login: "octo", type: "User" }, selection: "selected" });
    gh.installations.set(INSTALL.other, { account: { id: OTHER, login: "other-co", type: "Organization" }, selection: "all" });
    gh.installations.set(INSTALL.nomem, {
      account: { id: NOMEM, login: "nomem", type: "Organization" },
      selection: "all",
      noMembers: true,
    });
    gh.repos.set(REPO.app, { name: "acme/app", installation: INSTALL.acme, private: true });
    gh.repos.set(REPO.readonly, { name: "acme/readonly", installation: INSTALL.acme });
    gh.repos.set(REPO.unpicked, { name: "octo/unpicked", installation: INSTALL.octo, unpicked: true });
    gh.repos.set(REPO.mine, { name: "octo/mine", installation: INSTALL.octo });
    gh.repos.set(REPO.mine2, { name: "octo/mine2", installation: INSTALL.octo });
    gh.repos.set(REPO.elsewhere, { name: "other-co/repo", installation: INSTALL.other });
    gh.users.set(OCTO, { login: "octo", push: new Set([REPO.app, REPO.mine, REPO.elsewhere]), admin: new Set(["acme"]) });
    gh.users.set(MONA, { login: "mona", push: new Set(), admin: new Set(), member: new Set(["acme"]) });

    const { instaboxProvider } = await import("../src/lib/cloud/instabox.ts");
    box = await openInstabox({ instaboxProvider, plan: PLAN });
    const appEnv = {
      WAIN_GITHUB_API_URL: gh.url,
      GITHUB_APP_ID: APP_ID,
      // Flattened, as an env store keeps it.
      GITHUB_APP_PRIVATE_KEY: PEM.replace(/\n/g, "\\n"),
    };
    app = await nextDev("/api/app/me", {
      ...env,
      ...appEnv,
      WAIN_CLOUD_SECRET: SECRET,
      WAIN_VAULT_KEY: randomBytes(32).toString("base64"),
      INSTABOX_API_KEY: "ibk_test",
      INSTABOX_API_URL: box.box.url,
    });
    // `bind` runs in the machine plane's process; here it runs in this one.
    Object.assign(process.env, env, appEnv);
    github = await import("../src/lib/cloud/github.ts");
    setup = await import("../src/lib/cloud/github-setup.ts");
  });

  after(async () => {
    await app?.stop();
    await box?.close();
    await gh?.close();
    if (github) (await import("../src/lib/db.ts")).pool.end();
    if (db) {
      await db.query(`delete from organization where id = any($1)`, [Object.values(ORGS)]);
      await db.query(`delete from "user" where id = any($1)`, [Object.values(USERS)]);
      await db.query(`delete from github_installation where "githubAccountId" = any($1)`, [[ACME, OCTO, OTHER, NOMEM]]);
      await db.end();
    }
  });

  test("the organization picker lists the user's own orgs alone", async () => {
    assert.equal((await call("GET", "/api/app/cloud/orgs", { as: "nobody" })).status, 401);
    const mine = await call("GET", "/api/app/cloud/orgs");
    assert.equal(mine.status, 200, JSON.stringify(mine.json));
    assert.deepEqual(mine.json.orgs, [
      { id: ORGS.acme, name: ORGS.acme, slug: ORGS.acme, manage: true },
      { id: ORGS.second, name: ORGS.second, slug: ORGS.second, manage: true },
    ]);
    const mona = await call("GET", "/api/app/cloud/orgs", { as: "mona" });
    assert.deepEqual(
      mona.json.orgs.map((o) => [o.id, o.manage]),
      [
        [ORGS.acme, false],
        [ORGS.mona, true],
      ],
    );
    assert.deepEqual((await call("GET", "/api/app/cloud/orgs", { as: "stranger" })).json, { orgs: [] });
  });

  test("the card answers members alone, with the user's own GitHub account", async () => {
    assert.equal((await call("GET", `/api/app/cloud/orgs/${ORGS.acme}/github`, { as: "nobody" })).status, 401);
    assert.equal((await call("GET", `/api/app/cloud/orgs/${ORGS.acme}/github`, { as: "stranger" })).status, 404);
    const { status, json } = await call("GET", `/api/app/cloud/orgs/${ORGS.acme}/github`);
    assert.equal(status, 200, JSON.stringify(json));
    assert.deepEqual(json, { account: { id: OCTO, login: "octo" }, canManage: true, owners: [] });
    const member = await call("GET", `/api/app/cloud/orgs/${ORGS.acme}/github`, { as: "mona" });
    assert.deepEqual(member.json, { account: { id: MONA, login: null }, canManage: false, owners: [] });
  });

  test("only a manager with GitHub linked can start a connect", async () => {
    const member = await call("POST", `/api/app/cloud/orgs/${ORGS.acme}/github/connect`, { as: "mona" });
    assert.equal(member.status, 403);
    assert.equal(member.json.error, "not_manager");
    const unlinked = await call("POST", `/api/app/cloud/orgs/${ORGS.acme}/github/connect`, { as: "nolink" });
    assert.equal(unlinked.status, 409);
    assert.deepEqual(unlinked.json, { error: "github_not_linked", message: "Link GitHub to your Wain account first." });
  });

  test("an admin of a GitHub org connects it, once per state", async () => {
    const done = await connect(ORGS.acme, INSTALL.acme);
    assert.equal(done.path, "/cloud/github");
    assert.deepEqual(done.query, { github: "connected" }, "no owner in a URL PostHog records");
    assert.deepEqual(done.outcome, {
      org: ORGS.acme,
      owner: { login: "acme", type: "Organization", repos: "all" },
      message: null,
    });
    assert.match(done.cookie, /; Path=\/cloud\/github; Max-Age=600; HttpOnly; SameSite=Lax/);
    const row = await one(`select * from org_github_account where "organizationId" = $1`, [ORGS.acme]);
    assert.equal(Number(row.githubAccountId), ACME);
    assert.equal(row.login, "acme");
    assert.equal(row.verifiedBy, USERS.ismat);
    const install = await one(`select * from github_installation where "githubAccountId" = $1`, [ACME]);
    assert.equal(Number(install.installationId), INSTALL.acme);
    // Every token the check minted was revoked, and only members:read asked.
    const minted = gh.calls.filter((c) => c.path === `/app/installations/${INSTALL.acme}/access_tokens`);
    assert.deepEqual(minted.at(-1).body, { permissions: { members: "read" } });
    assert.ok([...gh.tokens.values()].every((t) => t.revoked));

    const again = await fetch(
      `${app.base}/api/cloud/github/setup?installation_id=${INSTALL.acme}&setup_action=install&state=${encodeURIComponent(done.state)}`,
      { redirect: "manual" },
    );
    assert.deepEqual(Object.fromEntries(new URL(again.headers.get("location")).searchParams), {
      github: "refused",
      reason: "expired",
    });
  });

  test("nobody but an admin or the account itself is let in", async () => {
    const notAdmin = await connect(ORGS.acme, INSTALL.other);
    assert.deepEqual(notAdmin.query, { github: "refused", reason: "not_admin" });
    assert.deepEqual(notAdmin.outcome, {
      org: ORGS.acme,
      owner: { login: "other-co", type: "Organization", repos: null },
      message: "Only an admin of other-co on GitHub can connect it. Ask one of them to connect it from Wain.",
    });
    const notMe = await connect(ORGS.mona, INSTALL.octo, "mona");
    assert.deepEqual(notMe.query, { github: "refused", reason: "not_account" });
    assert.equal(notMe.outcome.message, "Only octo can connect it. Ask them to connect it from Wain.");
    // GitHub hands the browser the id, so a made-up one proves nothing.
    const spoofed = await connect(ORGS.acme, 987654);
    assert.deepEqual(spoofed.query, { github: "refused", reason: "not_installed" });
    const noMembers = await connect(ORGS.acme, INSTALL.nomem);
    assert.deepEqual(noMembers.query, { github: "refused", reason: "members_permission" });
    const held = await db.query(`select login from org_github_account where "organizationId" = any($1)`, [
      [ORGS.acme, ORGS.mona],
    ]);
    assert.deepEqual(held.rows.map((r) => r.login), ["acme"]);
  });

  test("a personal account is connected by its own user", async () => {
    const done = await connect(ORGS.acme, INSTALL.octo);
    assert.deepEqual(done.query, { github: "connected" });
    assert.deepEqual(done.outcome.owner, { login: "octo", type: "User", repos: 2 }, "a chosen list is counted");
    const held = await db.query(`select login from org_github_account where "organizationId" = $1 order by login`, [ORGS.acme]);
    assert.deepEqual(held.rows.map((r) => r.login), ["acme", "octo"]);
  });

  test("GitHub failing on the way back still lands on the setup page, with a code", async () => {
    gh.outage = /^\/app\/installations\/\d+$/;
    try {
      const down = await connect(ORGS.mona, INSTALL.octo, "mona");
      assert.equal(down.path, "/cloud/github");
      assert.deepEqual(down.query, { github: "refused", reason: "github_unavailable" });
    } finally {
      gh.outage = null;
    }
  });

  test("an owner already installed is linked to a second org with no second install", async () => {
    const before = gh.calls.length;
    const linked = await call("POST", `/api/app/cloud/orgs/${ORGS.second}/github`, { body: { login: "ACME" } });
    assert.equal(linked.status, 200, JSON.stringify(linked.json));
    assert.deepEqual(linked.json, { id: ACME, login: "acme" });
    assert.ok(!gh.calls.slice(before).some((c) => c.path.endsWith("/installations/new")));
    const orgs = await db.query(`select "organizationId" from org_github_account where "githubAccountId" = $1`, [ACME]);
    assert.deepEqual(orgs.rows.map((r) => r.organizationId).sort(), [ORGS.acme, ORGS.second].sort());
    assert.equal((await one(`select count(*)::int as n from github_installation where "githubAccountId" = $1`, [ACME])).n, 1);
    const refused = await call("POST", `/api/app/cloud/orgs/${ORGS.second}/github`, { body: { login: "other-co" } });
    assert.equal(refused.status, 403);
    assert.equal(refused.json.message, "Only an admin of other-co on GitHub can connect it. Ask one of them to connect it from Wain.");
    const nowhere = await call("POST", `/api/app/cloud/orgs/${ORGS.second}/github`, { body: { login: "nobody-here" } });
    assert.equal(nowhere.json.error, "not_installed");
    const bad = await call("POST", `/api/app/cloud/orgs/${ORGS.second}/github`, { body: { login: "../x" } });
    assert.equal(bad.status, 400);
  });

  test("each owner shows its repos, read from GitHub every time", async () => {
    const { json } = await call("GET", `/api/app/cloud/orgs/${ORGS.acme}/github`);
    assert.deepEqual(json.owners, [
      {
        id: ACME,
        login: "acme",
        type: "Organization",
        avatar: `https://avatars.githubusercontent.com/u/${ACME}`,
        state: "connected",
        repos: "all",
        manageUrl: `https://github.com/organizations/acme/settings/installations/${INSTALL.acme}`,
      },
      {
        id: OCTO,
        login: "octo",
        type: "User",
        avatar: `https://avatars.githubusercontent.com/u/${OCTO}`,
        state: "connected",
        repos: 2,
        manageUrl: `https://github.com/settings/installations/${INSTALL.octo}`,
      },
    ]);
    const repos = await call("GET", `/api/app/cloud/orgs/${ORGS.acme}/github/${OCTO}/repos`, { as: "mona" });
    assert.deepEqual(repos.json, {
      selection: "selected",
      repos: [
        { id: REPO.mine, fullName: "octo/mine", private: false },
        { id: REPO.mine2, fullName: "octo/mine2", private: false },
      ],
    });
    // A repo picked on GitHub shows on the next read.
    gh.repos.get(REPO.unpicked).unpicked = false;
    assert.equal((await call("GET", `/api/app/cloud/orgs/${ORGS.acme}/github`)).json.owners[1].repos, 3);
    gh.repos.get(REPO.unpicked).unpicked = true;
    assert.equal((await call("GET", `/api/app/cloud/orgs/${ORGS.second}/github/${OCTO}/repos`)).status, 404);
  });

  test("a rename, a suspension and an uninstall on GitHub all show", async () => {
    const acme = gh.installations.get(INSTALL.acme);
    acme.account.login = "acme-inc";
    const owner = async () => (await call("GET", `/api/app/cloud/orgs/${ORGS.acme}/github`)).json.owners[0];
    assert.equal((await owner()).login, "acme-inc");
    const logins = await db.query(`select login from org_github_account where "githubAccountId" = $1`, [ACME]);
    assert.deepEqual([...new Set(logins.rows.map((r) => r.login))], ["acme-inc"], "a repo's owner/ finds its org again");
    acme.account.login = "acme";
    await owner();
    acme.suspended = true;
    assert.deepEqual([(await owner()).state, (await owner()).repos], ["suspended", null]);
    acme.suspended = false;
    gh.installations.delete(INSTALL.acme);
    const gone = await owner();
    assert.deepEqual([gone.state, gone.repos, gone.manageUrl, gone.type], ["not_installed", null, null, null]);
    gh.installations.set(INSTALL.acme, acme);
    assert.equal((await owner()).state, "connected");
  });

  test("disconnect drops the owner from one org and keeps the install", async () => {
    const member = await call("DELETE", `/api/app/cloud/orgs/${ORGS.second}/github/${ACME}`, { as: "mona" });
    assert.equal(member.status, 404, "mona isn't in that org");
    const notManager = await call("DELETE", `/api/app/cloud/orgs/${ORGS.acme}/github/${ACME}`, { as: "mona" });
    assert.equal(notManager.status, 403);
    const done = await call("DELETE", `/api/app/cloud/orgs/${ORGS.second}/github/${ACME}`);
    assert.deepEqual(done.json, { removed: true });
    assert.deepEqual((await call("DELETE", `/api/app/cloud/orgs/${ORGS.second}/github/${ACME}`)).json, { removed: false });
    assert.equal((await call("DELETE", `/api/app/cloud/orgs/${ORGS.second}/github/abc`)).status, 404);
    const left = await db.query(`select "organizationId" from org_github_account where "githubAccountId" = $1`, [ACME]);
    assert.deepEqual(left.rows.map((r) => r.organizationId), [ORGS.acme]);
    assert.ok(await one(`select 1 from github_installation where "githubAccountId" = $1`, [ACME]));
  });

  // A machine for acme/app, as the machine plane makes one: bound, its grant
  // signed, and the machine tagged with the grant's nonce.
  let machine;
  let grant;
  const key = () => github.grantKey(SECRET);
  const token = (bearer) =>
    fetch(`${app.base}/api/cloud/github/token`, { method: "POST", headers: { Authorization: `Bearer ${bearer}` } }).then(
      async (res) => ({ status: res.status, json: await res.json().catch(() => null) }),
    );

  test("bind checks push access and makes a grant for one repo", async () => {
    const bound = await github.bind(USERS.ismat, "acme/app", key());
    grant = bound.grant;
    assert.deepEqual(bound.author, { name: "octo", email: "42+octo@users.noreply.github.com" });
    assert.deepEqual({ ...github.readGrant(grant, key()), n: "?" }, {
      v: 1,
      u: USERS.ismat,
      g: OCTO,
      i: INSTALL.acme,
      r: REPO.app,
      s: "acme/app",
      n: "?",
    });
    // Read over the whole install, never scoped by name, which a rename would
    // miss; then checked with a token on the repo's id, which a public repo the
    // install leaves out can't pass.
    const lookups = gh.calls.filter((c) => c.path.endsWith("/access_tokens")).slice(-2);
    assert.deepEqual(
      lookups.map((c) => c.body),
      [{ permissions: { metadata: "read" } }, { repository_ids: [REPO.app], permissions: { metadata: "read" } }],
    );
    assert.ok([...gh.tokens.values()].every((t) => t.revoked));
    machine = await box.provider.create([], bound.nonce);
    await box.settle();
    box.setState(machine.id, "running");

    const refused = async (user, slug) => {
      const e = await github.bind(user, slug, key()).then(() => null, (e) => e);
      assert.ok(e instanceof github.RepoRefused, String(e));
      return [e.reason, e.message];
    };
    assert.deepEqual(await refused(USERS.ismat, "acme/readonly"), ["no_push", "octo can't push to acme/readonly."]);
    assert.deepEqual(await refused(USERS.ismat, "octo/unpicked"), ["not_installed", "The Wain GitHub App on octo doesn't include unpicked. Add it to the app's repositories on GitHub."]);
    assert.deepEqual(await refused(USERS.ismat, "nowhere/repo"), ["not_installed", "The Wain GitHub App isn't installed on nowhere/repo."]);
    assert.deepEqual(await refused(USERS.nolink, "acme/app"), ["unlinked", "Link GitHub to your Wain account to run tasks on Cloud."]);
  });

  test("the grant buys an hour on that one repo, never workflows", async () => {
    const { status, json } = await token(grant);
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.repo, "acme/app");
    const left = json.expiresAt - Date.now() / 1000;
    assert.ok(left > 3500 && left <= 3600, String(left));
    const held = gh.tokens.get(json.token);
    assert.deepEqual(held.permissions, MACHINE_PERMISSIONS);
    assert.deepEqual([...held.ids], [REPO.app]);
    assert.ok(!("workflows" in held.permissions) && !("members" in held.permissions));
    assert.equal(held.revoked, false);
    // The token reaches its repo and no other, even one on the same install.
    const ask = (path) =>
      fetch(gh.url + path, { headers: { Authorization: `Bearer ${json.token}`, "X-GitHub-Api-Version": "2022-11-28" } });
    assert.equal((await ask(`/repositories/${REPO.app}`)).status, 200);
    assert.equal((await ask(`/repositories/${REPO.readonly}`)).status, 404);
    assert.equal((await ask(`/orgs/acme/memberships/octo`)).status, 403);
    // Minted by id, so a rename can't move it onto another repo.
    assert.deepEqual(gh.calls.filter((c) => c.path.endsWith("/access_tokens")).at(-1).body, {
      repository_ids: [REPO.app],
      permissions: MACHINE_PERMISSIONS,
    });
  });

  test("a grant that isn't ours buys nothing", async () => {
    const [p, body, mac] = grant.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url")), r: REPO.readonly })).toString("base64url");
    for (const bearer of ["", "wgg1.x.y", `${p}.${forged}.${mac}`, `${grant}x`]) {
      assert.equal((await token(bearer)).status, 401, bearer);
    }
    const otherKey = await github.bind(USERS.ismat, "acme/app", github.grantKey("another-secret"));
    assert.equal((await token(otherKey.grant)).status, 401);
  });

  test("access stops at the next mint, with the line that says why", async () => {
    const lost = async () => {
      const before = new Set(gh.tokens.keys());
      const { status, json } = await token(grant);
      assert.equal(status, 409, JSON.stringify(json));
      // A token minted before a later check failed is revoked at once.
      assert.ok([...gh.tokens].every(([t, h]) => before.has(t) || h.revoked));
      return json;
    };
    await unlinkGitHub(USERS.ismat);
    assert.deepEqual(await lost(), {
      error: "github",
      reason: "unlinked",
      repo: "acme/app",
      message: "Lost access to acme/app: your GitHub account is no longer linked.",
    });
    // Linking a different GitHub account doesn't bring it back.
    await linkGitHub(USERS.ismat, MONA);
    assert.equal((await lost()).reason, "unlinked");
    await unlinkGitHub(USERS.ismat);
    await linkGitHub(USERS.ismat, OCTO);
    assert.equal((await token(grant)).status, 200);

    gh.users.get(OCTO).push.delete(REPO.app);
    assert.deepEqual(await lost(), {
      error: "github",
      reason: "no_push",
      repo: "acme/app",
      message: "Lost access to acme/app: you can't push to it any more.",
    });
    gh.users.get(OCTO).push.add(REPO.app);

    const removed = "Lost access to acme/app: the Wain GitHub App was removed from acme.";
    const acme = gh.installations.get(INSTALL.acme);
    for (const [cut, mend] of [
      [() => (acme.suspended = true), () => (acme.suspended = false)],
      [() => (gh.repos.get(REPO.app).unpicked = true), () => (gh.repos.get(REPO.app).unpicked = false)],
      [() => gh.installations.delete(INSTALL.acme), () => gh.installations.set(INSTALL.acme, acme)],
    ]) {
      cut();
      const json = await lost();
      assert.deepEqual([json.reason, json.message], ["app_removed", removed]);
      mend();
    }
    assert.equal((await token(grant)).status, 200);

    box.setState(machine.id, "stopped");
    assert.deepEqual(await lost(), {
      error: "github",
      reason: "machine_gone",
      repo: "acme/app",
      message: "Lost access to acme/app: this machine is no longer part of Wain Cloud.",
    });
    box.setState(machine.id, "running");
    box.box.machines.delete(machine.id);
    assert.equal((await lost()).reason, "machine_gone");
  });
});
