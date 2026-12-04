import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";

/// Your accounts on Wain Cloud (#257): API keys sealed in Wain's Vault, the
/// way each agent signs in, what a machine is handed, and the counts, which
/// carry no key, code or token. The vault runs anywhere; the rest needs a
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

// Read by capture.ts at import, so set before anything imports it.
process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
/// Every count posted, by event; anything else goes out as it would.
const counted = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://us.i.posthog.com/")) {
    counted.push({ raw: init.body, ...JSON.parse(init.body) });
    return new Response("{}");
  }
  return realFetch(url, init);
};
/// Counts are fire-and-forget; one tick lets them land.
const settled = () => new Promise((r) => setImmediate(r));

const { vaultFrom } = await import("../src/lib/cloud/vault.ts");

const KEY = randomBytes(32).toString("base64");
const OLD = randomBytes(32).toString("hex");

describe("vault", () => {
  test("seals and opens under the same binding, and nothing else opens it", () => {
    const vault = vaultFrom(KEY);
    const sealed = vault.seal("sk-ant-secret-value", "agent-key:u1:anthropic");
    assert.ok(sealed.startsWith("wv1."));
    assert.ok(!sealed.includes("secret"));
    assert.equal(vault.open(sealed, "agent-key:u1:anthropic"), "sk-ant-secret-value");
    assert.equal(vault.open(sealed, "agent-key:u2:anthropic"), null, "bound to its row");
    const [p, kid, iv, body] = sealed.split(".");
    const flipped = Buffer.from(body, "base64url");
    flipped[0] ^= 1;
    assert.equal(vault.open([p, kid, iv, flipped.toString("base64url")].join("."), "agent-key:u1:anthropic"), null, "tampered");
    assert.equal(vault.open("not sealed", "x"), null);
    assert.equal(vaultFrom(randomBytes(32).toString("base64")).open(sealed, "agent-key:u1:anthropic"), null, "another key");
  });

  test("a rotated key still opens what it sealed; new seals use the new one", () => {
    const sealed = vaultFrom(OLD).seal("v", "b");
    const rotated = vaultFrom(KEY, OLD);
    assert.equal(rotated.open(sealed, "b"), "v");
    assert.notEqual(rotated.seal("v", "b").split(".")[1], sealed.split(".")[1]);
    assert.equal(vaultFrom(KEY).open(sealed, "b"), null);
  });

  test("no key is no vault; a key set wrong says so", () => {
    assert.equal(vaultFrom(undefined), null);
    assert.equal(vaultFrom(""), null);
    assert.throws(() => vaultFrom("too-short"), /WAIN_VAULT_KEY must be 32 bytes/);
    assert.throws(() => vaultFrom(KEY, "nope"), /WAIN_VAULT_OLD_KEYS must be 32 bytes/);
  });
});

const DB = process.env.WAIN_TEST_DATABASE_URL;
const local = DB && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(DB).hostname);
const skip = !DB ? "set WAIN_TEST_DATABASE_URL to a throwaway Postgres" : !local && "WAIN_TEST_DATABASE_URL is not local";

describe("cloud accounts", { skip }, () => {
  const tag = randomBytes(4).toString("hex");
  const [USER, OTHER] = [`ca-${tag}`, `cb-${tag}`];
  const ORG = `caorg-${tag}`;
  const ANTHROPIC = `sk-ant-api03-${randomBytes(30).toString("base64url")}`;
  const OPENAI = `sk-proj-${randomBytes(30).toString("base64url")}`;
  let db, accounts, vault, Refused;

  before(async () => {
    process.env.DATABASE_URL = DB;
    const migrate = spawnSync("node_modules/.bin/auth", ["migrate", "--config", "src/lib/auth.ts", "-y"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, BETTER_AUTH_SECRET: "cloud-accounts-secret-cloud-accounts" },
      encoding: "utf8",
    });
    assert.equal(migrate.status, 0, migrate.stdout + migrate.stderr);
    accounts = await import("../src/lib/cloud/accounts.ts");
    ({ Refused } = await import("../src/lib/cloud/refused.ts"));
    vault = vaultFrom(KEY);
    db = new pg.Client({ connectionString: DB });
    await db.connect();
    for (const id of [USER, OTHER]) {
      await db.query(`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, 'T', $2, true, now(), now())`, [
        id,
        `${id}@example.com`,
      ]);
    }
    await db.query(`insert into organization (id, name, slug, "createdAt") values ($1, 'Plorigo', $1, now())`, [ORG]);
    for (const id of [USER, OTHER]) {
      await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, 'member', now())`, [`${id}-m`, ORG, id]);
    }
  });

  after(async () => {
    await db?.query(`delete from organization where id = $1`, [ORG]);
    for (const id of [USER, OTHER]) await db?.query(`delete from "user" where id = $1`, [id]);
    await db?.end();
    const { pool } = await import("../src/lib/db.ts");
    await pool.end();
  });

  beforeEach(async () => {
    await db.query(`delete from agent_key where "userId" in ($1, $2)`, [USER, OTHER]);
    counted.length = 0;
  });

  /// A `cloud_machine` row as the plane reads one.
  const machine = (over = {}) => ({ id: "m1", organizationId: ORG, userId: USER, state: "awake", ...over });
  const refusal = (code) => (e) => e instanceof Refused && e.code === code;

  test("with nothing saved, both agents sign in on the machine", async () => {
    const { accounts: list } = await accounts.listAccounts(USER);
    assert.deepEqual(
      list.map((a) => [a.provider, a.agent, a.key, a.way]),
      [
        ["anthropic", "claude_code", null, "machine"],
        ["openai", "codex", null, "machine"],
      ],
    );
    assert.deepEqual(await accounts.signInFor(USER, "claude_code"), {
      agent: "claude_code",
      provider: "anthropic",
      way: "machine",
      message: "You'll sign in to Claude on this machine.",
    });
    assert.equal(await accounts.signInFor(USER, "pi"), null, "no key serves pi, so nothing to say");
    assert.deepEqual((await accounts.machineKeys(vault, machine())).env, {});
  });

  test("a saved key is sealed, shown by its last four alone, and becomes the way", async () => {
    const { account } = await accounts.saveKey(vault, USER, "anthropic", { key: `  ${ANTHROPIC}\n` });
    assert.deepEqual(account.key.last4, ANTHROPIC.slice(-4));
    assert.equal(account.way, "key");
    assert.ok(!JSON.stringify(account).includes(ANTHROPIC.slice(0, -4)), "the answer carries no more than four");
    const { rows } = await db.query(`select * from agent_key where "userId" = $1`, [USER]);
    assert.equal(rows.length, 1);
    assert.ok(!JSON.stringify(rows).includes(ANTHROPIC.slice(0, -4)), "the database holds it sealed");
    assert.equal((await accounts.signInFor(USER, "claude_code")).way, "key");
    assert.deepEqual((await accounts.machineKeys(vault, machine())).env, { ANTHROPIC_API_KEY: ANTHROPIC });
  });

  test("a key that isn't the provider's is refused without repeating it", async () => {
    for (const [provider, key] of [
      ["anthropic", OPENAI],
      ["openai", ANTHROPIC],
      ["openai", "hello"],
      ["anthropic", `sk-ant-${"a".repeat(600)}`],
    ]) {
      await assert.rejects(accounts.saveKey(vault, USER, provider, { key }), (e) => refusal("invalid_key")(e) && !e.message.includes(key));
    }
    await assert.rejects(accounts.saveKey(vault, USER, "anthropic", null), refusal("invalid_key"));
    await assert.rejects(accounts.saveKey(vault, USER, "google", { key: ANTHROPIC }), refusal("unknown_provider"));
    assert.equal((await db.query(`select count(*) from agent_key where "userId" = $1`, [USER])).rows[0].count, "0");
  });

  test("signing in on each machine keeps the key but hands it to no machine", async () => {
    await accounts.saveKey(vault, USER, "openai", { key: OPENAI });
    const { account } = await accounts.setWay(USER, "openai", { way: "machine" });
    assert.equal(account.way, "machine");
    assert.equal(account.key.last4, OPENAI.slice(-4));
    assert.equal((await accounts.signInFor(USER, "codex")).way, "machine");
    assert.deepEqual((await accounts.machineKeys(vault, machine())).env, {});
    assert.equal((await accounts.setWay(USER, "openai", { way: "key" })).account.way, "key");
    assert.deepEqual((await accounts.machineKeys(vault, machine())).env, { OPENAI_API_KEY: OPENAI });
    await assert.rejects(accounts.setWay(USER, "anthropic", { way: "key" }), refusal("no_key"));
    await assert.rejects(accounts.setWay(USER, "anthropic", { way: "sometimes" }), refusal("invalid_way"));
    assert.equal((await accounts.setWay(USER, "anthropic", { way: "machine" })).account.way, "machine", "already so");
  });

  test("a key is its user's: no other member sees it or gets it on their machines", async () => {
    await accounts.saveKey(vault, USER, "anthropic", { key: ANTHROPIC });
    assert.deepEqual(
      (await accounts.listAccounts(OTHER)).accounts.map((a) => a.key),
      [null, null],
    );
    assert.deepEqual((await accounts.machineKeys(vault, machine({ userId: OTHER }))).env, {});
    assert.equal((await accounts.signInFor(OTHER, "claude_code")).way, "machine");
    // A sealed key moved onto another user's row opens nothing.
    await db.query(
      `insert into agent_key (id, "userId", provider, sealed, last4, "useOnCloud", "createdAt", "updatedAt")
       select $2, $3, provider, sealed, last4, true, now(), now() from agent_key where "userId" = $1`,
      [USER, crypto.randomUUID(), OTHER],
    );
    const error = console.error;
    const said = [];
    console.error = (...a) => said.push(a.join(" "));
    try {
      assert.deepEqual((await accounts.machineKeys(vault, machine({ userId: OTHER }))).env, {});
    } finally {
      console.error = error;
    }
    assert.ok(said.some((s) => s.includes("would not open")));
    assert.ok(!said.join("").includes(ANTHROPIC));
  });

  test("only an awake machine whose starter is still in its org is handed keys", async () => {
    await accounts.saveKey(vault, USER, "anthropic", { key: ANTHROPIC });
    for (const state of ["paused", "saved", "deleted"]) {
      assert.deepEqual((await accounts.machineKeys(vault, machine({ state }))).env, {}, state);
    }
    assert.deepEqual((await accounts.machineKeys(vault, machine({ userId: null }))).env, {});
    await db.query(`delete from member where "userId" = $1`, [USER]);
    try {
      assert.deepEqual((await accounts.machineKeys(vault, machine())).env, {}, "a leaver's machine");
    } finally {
      await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, 'member', now())`, [`${USER}-m`, ORG, USER]);
    }
  });

  test("remove deletes the key, and the next task signs in on the machine", async () => {
    await accounts.saveKey(vault, USER, "anthropic", { key: ANTHROPIC });
    const { account } = await accounts.removeKey(USER, "anthropic");
    assert.equal(account.key, null);
    assert.equal(account.way, "machine");
    assert.equal((await db.query(`select count(*) from agent_key where "userId" = $1`, [USER])).rows[0].count, "0");
    assert.equal((await accounts.signInFor(USER, "claude_code")).way, "machine");
    await accounts.removeKey(USER, "anthropic");
  });

  test("the counts carry a provider, a way or an action, never a key or who", async () => {
    await accounts.saveKey(vault, USER, "anthropic", { key: ANTHROPIC });
    await accounts.saveKey(vault, USER, "anthropic", { key: `${ANTHROPIC}x` });
    accounts.countKeySignIn(await accounts.signInFor(USER, "claude_code"));
    accounts.countKeySignIn(await accounts.signInFor(USER, "codex"));
    await accounts.removeKey(USER, "anthropic");
    await accounts.removeKey(USER, "openai");
    accounts.signInReport({ agent: "codex", outcome: "signed_in" });
    accounts.signInReport({ agent: "claude_code", outcome: "declined" });
    assert.throws(() => accounts.signInReport({ agent: "pi", outcome: "signed_in" }), refusal("unknown_agent"));
    assert.throws(() => accounts.signInReport({ agent: "codex", outcome: "token-abc" }), refusal("invalid_outcome"));
    await settled();
    assert.deepEqual(
      counted.map((c) => [c.event, c.properties.provider, c.properties.way ?? c.properties.action ?? null]),
      [
        ["cloud_api_key", "anthropic", "added"],
        ["cloud_api_key", "anthropic", "replaced"],
        ["cloud_sign_in", "anthropic", "key"],
        ["cloud_api_key", "anthropic", "removed"],
        ["cloud_sign_in", "openai", "machine"],
        ["cloud_sign_in_declined", "anthropic", null],
      ],
      "a removal with no key counts nothing, nor does a task signing in on the machine before it has",
    );
    for (const c of counted) {
      assert.ok(!c.raw.includes(ANTHROPIC.slice(10)), "no key");
      assert.ok(!c.raw.includes(USER), "no user");
      assert.equal(c.properties.$process_person_profile, false);
    }
  });
});
