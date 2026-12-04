import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, describe, test } from "node:test";

import pg from "pg";

import { nextDev } from "./next-dev.mjs";

/// App sign-ins lasting 90 days from sign-in, and server links lapsing after
/// 90 days unused, under a real `next dev` against a real Postgres. Needs a
/// throwaway database, which it migrates and writes to:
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

const URL_ = process.env.WAIN_TEST_DATABASE_URL;
const local = URL_ && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(URL_).hostname);
const skip = !URL_ ? "set WAIN_TEST_DATABASE_URL to a throwaway Postgres" : !local && "WAIN_TEST_DATABASE_URL is not local";

const hash = (s) => createHash("sha256").update(s).digest("hex");
const secret = (prefix) => prefix + randomBytes(16).toString("base64url");
const CLOUDFLARE = { "cf-connecting-ip": "203.0.113.7", "cf-ipcountry": "AZ", "cf-ipcity": "Baku" };

describe("credential lifetimes", { skip }, () => {
  let app;
  let db;
  const env = { DATABASE_URL: URL_, BETTER_AUTH_SECRET: "expiry-test-secret-expiry-test-secret" };
  const get = (path, token, headers = {}) =>
    fetch(app.base + path, { headers: { Authorization: `Bearer ${token}`, ...headers } });
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];

  /// What the site's container runs before it starts.
  const migrate = () => {
    const run = spawnSync("pnpm", ["db:migrate"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  };

  before(async () => {
    migrate();
    db = new pg.Client({ connectionString: URL_ });
    await db.connect();
    await db.query(`delete from "user" where id = 'x-user'`);
    await db.query(`delete from organization where id = 'x-org'`);
    await db.query(`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
                    values ('x-user', 'Expiry Test', 'expiry@example.com', true, now(), now())`);
    await db.query(`insert into organization (id, name, slug, "createdAt") values ('x-org', 'Expiry Org', 'expiry-org', now())`);
    await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt")
                    values ('x-member', 'x-org', 'x-user', 'owner', now())`);
    app = await nextDev("/api/app/me", env);
  });
  after(async () => {
    await app?.stop();
    if (db) {
      await db.query(`delete from "user" where id = 'x-user'`);
      await db.query(`delete from organization where id = 'x-org'`);
      await db.end();
    }
  });

  /// An app signed in `days` ago, as `/api/app/token` writes one.
  async function signedIn(days) {
    const token = secret("dra_");
    const id = crypto.randomUUID();
    await db.query(
      `insert into app_session (id, "userId", "tokenHash", name, app, "createdAt")
       values ($1, 'x-user', $2, 'Test Mac', 'desktop', now() - make_interval(days => $3))`,
      [id, hash(token), days],
    );
    return { token, id };
  }

  /// A server linked to the test org and last used `minutes` ago.
  async function linked(minutes) {
    const token = secret("drs_");
    const id = crypto.randomUUID();
    await db.query(
      `insert into server (id, "organizationId", name, "linkedAt", "tokenHash", "lastUsedAt")
       values ($1, 'x-org', 'test-box', now(), $2, now() - make_interval(mins => $3))`,
      [id, hash(token), minutes],
    );
    return { token, id };
  }

  test("rows written the way the previous release writes them still land", async () => {
    // What runs during a deploy, while the old site still serves beside the new schema.
    const server = crypto.randomUUID();
    const session = crypto.randomUUID();
    await db.query(`insert into server (id, "organizationId", name, "linkedAt", "tokenHash") values ($1, 'x-org', 'old', now(), $2)`, [
      server,
      hash(server),
    ]);
    await db.query(`insert into app_session (id, "userId", "tokenHash", name) values ($1, 'x-user', $2, 'old')`, [
      session,
      hash(session),
    ]);
    const s = await one(`select "lastUsedAt" > now() - interval '1 minute' as fresh from server where id = $1`, [server]);
    const a = await one(`select app, "lastUsedAt" from app_session where id = $1`, [session]);
    assert.equal(s.fresh, true, "an old-style link starts a fresh 90 days");
    assert.deepEqual(a, { app: "desktop", lastUsedAt: null });
  });

  test("migrating gives a column the plain default the schema declares, however its table was made", async () => {
    // A table Better Auth created holds none of these; production's `server_link` and `cloud_machine` are such tables.
    const declared = { "app_session.app": "'desktop'::text", "server_link.denied": "false", "cloud_machine.resumeTurn": "false" };
    const defaults = async () => {
      const { rows } = await db.query(
        `select table_name || '.' || column_name as col, column_default from information_schema.columns
          where table_schema = current_schema() and table_name || '.' || column_name = any($1)`,
        [Object.keys(declared)],
      );
      return Object.fromEntries(rows.map((r) => [r.col, r.column_default]));
    };
    for (const col of Object.keys(declared)) {
      const [table, column] = col.split(".");
      await db.query(`alter table ${table} alter column "${column}" drop default`);
    }
    migrate();
    assert.deepEqual(await defaults(), declared);
  });

  test("an app sign-in is refused past 90 days, however recently used", async () => {
    const fresh = await signedIn(89);
    const old = await signedIn(91);
    await db.query(`update app_session set "lastUsedAt" = now() where id = $1`, [old.id]);
    assert.equal((await get("/api/app/me", fresh.token)).status, 200);
    const refused = await get("/api/app/me", old.token);
    assert.equal(refused.status, 401);
    assert.deepEqual(await refused.json(), { error: "invalid_token" });
  });

  test("a use is stamped with where it came from, at most once an hour, and never renews", async () => {
    const { token, id } = await signedIn(10);
    const before = await one(`select "createdAt" from app_session where id = $1`, [id]);
    assert.equal((await get("/api/app/me", token, CLOUDFLARE)).status, 200);
    const seen = await one(`select "createdAt", "lastUsedAt", ip, location from app_session where id = $1`, [id]);
    assert.deepEqual([seen.ip, seen.location], ["203.0.113.7", "Baku, AZ"]);
    assert.ok(seen.lastUsedAt > new Date(Date.now() - 60_000));
    assert.deepEqual(seen.createdAt, before.createdAt, "use never moves the start of its 90 days");

    await get("/api/app/me", token, { "cf-connecting-ip": "198.51.100.9", "cf-ipcountry": "XX" });
    const again = await one(`select "lastUsedAt", ip from app_session where id = $1`, [id]);
    assert.deepEqual(again, { lastUsedAt: seen.lastUsedAt, ip: "203.0.113.7" }, "a second use this hour writes nothing");
  });

  test("a live link is marked used, at most once an hour", async () => {
    const stale = await linked(120);
    const res = await get("/api/link/server", stale.token);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).org.slug, "expiry-org");
    const moved = await one(`select "lastUsedAt" > now() - interval '1 minute' as moved from server where id = $1`, [stale.id]);
    assert.equal(moved.moved, true);

    const recent = await linked(30);
    const was = await one(`select "lastUsedAt" from server where id = $1`, [recent.id]);
    assert.equal((await get("/api/link/server", recent.token)).status, 200);
    assert.deepEqual(await one(`select "lastUsedAt" from server where id = $1`, [recent.id]), was);
  });

  test("a lapsed link is told why once, then unlinked", async () => {
    const live = await linked(89 * 24 * 60);
    assert.equal((await get("/api/link/server", live.token)).status, 200);

    const lapsed = await linked(91 * 24 * 60);
    const told = await get("/api/link/server", lapsed.token);
    assert.equal(told.status, 401);
    assert.deepEqual(await told.json(), { error: "link_expired" });
    assert.equal(await one(`select id from server where id = $1`, [lapsed.id]), undefined);
    const again = await get("/api/link/server", lapsed.token);
    assert.equal(again.status, 401);
    assert.deepEqual(await again.json(), { error: "invalid_token" });
  });

  test("a lapsed server linking again re-keys its own row", async () => {
    const lapsed = await linked(91 * 24 * 60);
    const res = await fetch(app.base + "/api/link", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "test-box", token: lapsed.token }),
    });
    assert.equal(res.status, 200);
    const pending = await one(`select "serverId" from server_link where "serverId" = $1`, [lapsed.id]);
    assert.equal(pending?.serverId, lapsed.id);
  });

  test("a sign-in stamps its app and place, starts the link's 90 days, and sweeps lapsed sign-ins", async () => {
    const lapsed = await signedIn(95);
    const verifier = secret("v");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const claim = async (held) => {
      const code = secret("drc_");
      await db.query(
        `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
         values ($1, $2, $3, now() + interval '5 minutes', now(), now())`,
        [crypto.randomUUID(), `app-auth:${hash(code)}`, JSON.stringify(held)],
      );
      const res = await fetch(app.base + "/api/app/token", {
        method: "POST",
        headers: { "content-type": "application/json", ...CLOUDFLARE },
        body: JSON.stringify({ code, verifier }),
      });
      assert.equal(res.status, 200);
      return res.json();
    };
    const base = { userId: "x-user", challenge, redirect: "http://127.0.0.1:1/auth/callback", name: "Phone" };

    const ios = await claim({ ...base, app: "ios" });
    const row = await one(`select app, ip, location, "lastUsedAt" is not null as used from app_session where "tokenHash" = $1`, [
      hash(ios.account.token),
    ]);
    assert.deepEqual(row, { app: "ios", ip: "203.0.113.7", location: "Baku, AZ", used: true });
    const server = await one(`select "lastUsedAt" > now() - interval '1 minute' as fresh from server where "tokenHash" = $1`, [
      hash(ios.token),
    ]);
    assert.equal(server.fresh, true);
    assert.equal(await one(`select id from app_session where id = $1`, [lapsed.id]), undefined, "the lapsed sign-in is swept");

    // A code minted before the app kind was kept.
    const older = await claim(base);
    const kind = await one(`select app from app_session where "tokenHash" = $1`, [hash(older.account.token)]);
    assert.equal(kind.app, "desktop");
  });
});

describe("reading a sign-in request", () => {
  test("names the app that asked, and desktop where none is named", async () => {
    const { readAppAuth } = await import("../src/lib/app-auth.ts");
    const ask = (extra) =>
      readAppAuth(
        new URLSearchParams({
          provider: "github",
          state: "s".repeat(32),
          challenge: "c".repeat(43),
          redirect: "http://127.0.0.1:4100/auth/callback",
          name: "Mac",
          ...extra,
        }),
      )?.app;
    assert.equal(ask({ app: "ios" }), "ios");
    assert.equal(ask({ app: "android" }), "android");
    assert.equal(ask({ app: "toaster" }), "desktop");
    assert.equal(ask({}), "desktop");
  });
});
