import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import { fakeDodo, PRODUCTS } from "./fake-dodo.mjs";

/// Wain Cloud billing (#255) against a fake Dodo, the fake provider and a
/// real Postgres: buying plans, credit and the trial, the webhook applying
/// each once, spend from included time then credit, the warnings, the stop
/// at $0 and the wake after a top-up, takebacks, and the 30-day deletion.
/// Needs a throwaway database, which it migrates and writes to:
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

const KEY = "dodo_test_fake";
const SECRET = "cloud-billing-secret";
const PLAN = { image: "wain-cloud", port: 7417, idleSeconds: 900 };
const SITE = "http://site";
const DAY = 86_400_000;
const hmac = (what) => createHmac("sha256", SECRET).update(what).digest("hex");

describe("cloud billing", { skip }, () => {
  const tag = randomBytes(4).toString("hex");
  const OWNER = `bo-${tag}`;
  const MEMBER = `bm-${tag}`;
  const OTHER = `bx-${tag}`;
  const orgs = [];
  const users = [OWNER, MEMBER, OTHER];
  let db, fake, dodo, ledger, checkout, webhook, spend, lapse, meter, plane, cloudMod, page, terms, provider, cloud;
  let mail = [];
  const log = console.log;

  before(async () => {
    process.env.DATABASE_URL = DB;
    delete process.env.EMAIL_PROVIDER;
    process.env.NEXT_PUBLIC_SITE_URL = SITE;
    const migrate = spawnSync("node_modules/.bin/auth", ["migrate", "--config", "src/lib/auth.ts", "-y"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, DATABASE_URL: DB, BETTER_AUTH_SECRET: "cloud-billing-secret-cloud-billing-secret" },
      encoding: "utf8",
    });
    assert.equal(migrate.status, 0, migrate.stdout + migrate.stderr);
    // `pnpm db:migrate`'s second half: a fresh database's declared defaults.
    const defaults = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "scripts/column-defaults.mts"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, DATABASE_URL: DB, BETTER_AUTH_SECRET: "cloud-billing-secret-cloud-billing-secret" },
      encoding: "utf8",
    });
    assert.equal(defaults.status, 0, defaults.stdout + defaults.stderr);
    fake = await fakeDodo({ key: KEY });
    ({ dodoClient: dodo } = await import("../src/lib/cloud/dodo.ts"));
    dodo = dodo({ apiKey: KEY, baseUrl: fake.url, products: PRODUCTS });
    ledger = await import("../src/lib/cloud/ledger.ts");
    checkout = await import("../src/lib/cloud/checkout.ts");
    webhook = await import("../src/lib/cloud/webhook.ts");
    spend = await import("../src/lib/cloud/spend.ts");
    lapse = await import("../src/lib/cloud/lapse.ts");
    meter = await import("../src/lib/cloud/meter.ts");
    plane = await import("../src/lib/cloud/machines.ts");
    cloudMod = await import("../src/lib/cloud/cloud.ts");
    page = await import("../src/lib/cloud/billing-page.ts");
    terms = (await import("../src/lib/cloud/terms.ts")).CLOUD_TERMS;
    db = new pg.Client({ connectionString: DB });
    await db.connect();
    for (const id of users) await addUser(id);
    const { fakeProvider } = await import("../src/lib/cloud/fake.ts");
    provider = fakeProvider(PLAN);
    cloud = { provider: provider.provider, secret: SECRET, billing: ledger.ledgerBilling };
    // The dev mailer prints each mail; the test reads them off the console.
    console.log = (...args) => {
      const line = args.join(" ");
      const m = line.match(/^\[mail\] to ([^:]+): ([^\n]*)\n([\s\S]*)$/);
      if (m) mail.push({ to: m[1], subject: m[2], text: m[3] });
      else log(...args);
    };
  });

  after(async () => {
    console.log = log;
    for (const t of ["cloud_notice", "cloud_billing_event", "cloud_checkout", "cloud_trial", "cloud_payment", "cloud_credit", "cloud_billing", "machine_run", "cloud_machine"]) {
      await db?.query(`delete from ${t} where "organizationId" = any($1)`, [orgs]);
    }
    await db?.query(`delete from member where "organizationId" = any($1)`, [orgs]);
    await db?.query(`delete from organization where id = any($1)`, [orgs]);
    await db?.query(`delete from "user" where id = any($1)`, [users]);
    await db?.end();
    await fake?.close();
    const { pool } = await import("../src/lib/db.ts");
    await pool.end();
  });

  beforeEach(() => {
    mail = [];
  });

  const addUser = (id) =>
    db.query(`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, 'T', $2, true, now(), now())`, [id, `${id}@example.com`]);
  /// A person who has never had the trial.
  async function newUser() {
    const id = `bu-${tag}-${users.length}`;
    users.push(id);
    await addUser(id);
    return id;
  }

  /// A new org named `name`: OWNER owns it, MEMBER is a plain member.
  async function newOrg(name = "Plorigo", owner = OWNER) {
    const id = `borg-${tag}-${orgs.length}`;
    orgs.push(id);
    await db.query(`insert into organization (id, name, slug, "createdAt") values ($1, $2, $1, now())`, [id, name]);
    await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, 'owner', now())`, [`${id}-o`, id, owner]);
    await db.query(`insert into member (id, "organizationId", "userId", role, "createdAt") values ($1, $2, $3, 'member', now())`, [`${id}-m`, id, MEMBER]);
    return id;
  }

  let events = 0;
  const deliver = (type, data, id = `msg_${tag}_${++events}`) => webhook.applyWebhook(dodo, id, { type, data });
  const buy = (org, body, user = OWNER) => checkout.buy(dodo, user, org, { terms, ...body }, SITE);
  /// Buys and pays for something one-off, as Dodo's checkout and webhook would.
  async function paid(org, body, user = OWNER) {
    const { url } = await buy(org, body, user);
    const payment = fake.pay(url.split("/").pop());
    assert.equal(await deliver("payment.succeeded", payment), "applied");
    return payment;
  }
  /// Buys a plan and plays its activation and first payment.
  async function subscribed(org, plan = "plus", start) {
    const { url } = await buy(org, { plan });
    const { sub, payment } = fake.subscribe(url.split("/").pop(), { start });
    assert.equal(await deliver("subscription.active", sub), "applied");
    assert.equal(await deliver("payment.succeeded", payment), "applied");
    return { sub, payment };
  }
  const balance = (org, now) => ledger.balance(db, org, now);
  const account = async (org) => (await db.query(`select * from cloud_billing where "organizationId" = $1`, [org])).rows[0];

  /// Spends `cents` in a run of its own, on a machine row that holds nothing
  /// on Cloud. The run is the 360ms just gone, at `cents` × 10,000 an hour,
  /// so it lies past every settle so far and its cost is exact in floating
  /// point.
  async function spent(org, cents) {
    const id = crypto.randomUUID();
    await db.query(
      `insert into cloud_machine (id, "organizationId", "userId", slug, size, state, "resumeTurn", "createdAt", "updatedAt")
       values ($1, $2, $3, 'o/r', '4cpu-8gb', 'deleted', false, now(), now())`,
      [id, org, OWNER],
    );
    const start = new Date();
    await new Promise((r) => setTimeout(r, 380));
    await db.query(
      `insert into machine_run (id, "organizationId", "userId", "machineId", size, "startedAt", "endedAt", "lastSeenAt", "perHourCents")
       values ($1, $2, $3, $4, '4cpu-8gb', $5, $6, $6, $7)`,
      [crypto.randomUUID(), org, OWNER, id, start, new Date(start.getTime() + 360), cents * 10_000],
    );
  }

  /// A task's machine row, `state` and its provider machine, owned by `user`.
  async function task(org, { state = "paused", user = OWNER, saved = false } = {}) {
    const m = await provider.provider.create([], undefined, { spec: { vcpus: 4, memMiB: 8192 } });
    provider.set(m.id, state === "awake" ? "running" : "stopped");
    const id = crypto.randomUUID();
    await db.query(
      `insert into cloud_machine (id, "organizationId", "userId", slug, size, title, state, "providerId", saved, "idleSince", "resumeTurn", "createdAt", "updatedAt")
       values ($1, $2, $3, 'o/r', '4cpu-8gb', 'Fix it', $4, $5, $6, now(), false, now(), now())`,
      [id, org, user, state === "saved" ? "saved" : state, state === "saved" ? null : m.id, saved || state === "saved" ? JSON.stringify({ snapshot: `wain-task-${id}`, ready: true }) : null],
    );
    return { id, p: m.id };
  }
  const machine = async (id) => (await db.query(`select * from cloud_machine where id = $1`, [id])).rows[0];

  test("an org that never bought anything has no standing; a credit pack gives it one, once", async () => {
    const org = await newOrg();
    assert.equal(await ledger.ledgerBilling.standing(org), null);
    const { url } = await buy(org, { credit: 2500 });
    const sessionId = url.split("/").pop();
    const sent = fake.checkouts.get(sessionId);
    assert.deepEqual(sent.product_cart, [{ product_id: PRODUCTS.credit, quantity: 1, amount: 2500 }]);
    assert.equal(sent.billing_currency, "USD");
    assert.equal(sent.return_url, `${SITE}/app/${org}/billing/done`);
    const row = (await db.query(`select * from cloud_checkout where id = $1`, [sessionId])).rows[0];
    assert.deepEqual([row.organizationId, row.userId, row.kind, row.cents, row.terms], [org, OWNER, "credit", 2500, terms]);
    const accepted = (await db.query(`select version, via from cloud_terms_acceptance where "userId" = $1`, [OWNER])).rows;
    assert.deepEqual(accepted, [{ version: terms, via: "checkout" }], "the buyer's acceptance is theirs, recorded once");

    const payment = fake.pay(sessionId);
    assert.equal(await deliver("payment.succeeded", payment, `msg_${tag}_once`), "applied");
    assert.equal(await deliver("payment.succeeded", payment, `msg_${tag}_once`), "duplicate", "a redelivery changes nothing");
    assert.equal(await deliver("payment.succeeded", payment), "applied", "another event for the same payment credits nothing more");
    assert.deepEqual(await ledger.ledgerBilling.standing(org), { plan: "free", trial: false, leftCents: 2500 });

    await buy(org, { credit: 1000 });
    assert.equal(fake.customers.size, new Set([...fake.checkouts.values()].map((c) => c.customer.customer_id)).size, "one Dodo customer per org");
    assert.equal(fake.customers.get(sent.customer.customer_id).metadata.wain_org, org);
  });

  test("a pack is credited at its price, never more than was paid before tax", async () => {
    const org = await newOrg();
    const { url } = await buy(org, { credit: 5000 });
    const payment = fake.pay(url.split("/").pop(), { total_amount: 4200, tax: 200 });
    await deliver("payment.succeeded", payment);
    assert.equal((await balance(org)).creditLeftCents, 4000);
  });

  /// Runs `fn` with `console.error` collected rather than printed.
  async function errors(fn) {
    const printed = [];
    const error = console.error;
    console.error = (...args) => printed.push(args.join(" "));
    try {
      await fn();
    } finally {
      console.error = error;
    }
    return printed;
  }
  const payment = async (id) => (await db.query(`select kind, "boughtCents", "totalCents", currency from cloud_payment where id = $1`, [id])).rows[0];

  test("our checkout's pack keeps its rule, by its checkout row or else its metadata, at any amount paid", async () => {
    const org = await newOrg();
    // Off a pack's price, as a discount would be: what was paid.
    const { url } = await buy(org, { credit: 2500 });
    await deliver("payment.succeeded", fake.pay(url.split("/").pop(), { total_amount: 2399 }));
    assert.equal((await balance(org)).creditLeftCents, 2399);

    // No checkout row to find: its metadata names the pack, never more than was paid.
    const more = await buy(org, { credit: 1000 });
    const over = fake.pay(more.url.split("/").pop(), { checkout_session_id: null, total_amount: 1500 });
    await deliver("payment.succeeded", over);
    assert.equal((await balance(org)).creditLeftCents, 3399);

    // Charged in another currency: the checkout's pack, at its price.
    const euros = await buy(org, { credit: 5000 });
    const printed = await errors(() => deliver("payment.succeeded", fake.pay(euros.url.split("/").pop(), { total_amount: 4600, currency: "EUR" })));
    assert.equal((await balance(org)).creditLeftCents, 8399);
    assert.equal(printed.length, 1);
    assert.match(printed[0], /charged EUR, credited at its pack's price/);
  });

  test("a credit payment outside our checkout is credited only at a pack's exact price; any other is recorded, logged and not credited", async () => {
    const org = await newOrg();
    await paid(org, { credit: 1000 });
    const { dodoCustomerId: customer_id } = await account(org);

    // A pack's price before tax, through a link of Dodo's own.
    const pack = fake.payLink(PRODUCTS.credit, { customer_id, total_amount: 2700, tax: 200 });
    assert.deepEqual(await errors(() => deliver("payment.succeeded", pack)), []);
    assert.equal((await balance(org)).creditLeftCents, 3500);

    const odd = [
      fake.payLink(PRODUCTS.credit, { customer_id, total_amount: 1_000_000 }),
      fake.payLink(PRODUCTS.credit, { customer_id, total_amount: 2600, tax: 200 }),
      // Metadata a link can carry: an org but no pack, or a pack that isn't one.
      fake.payLink(PRODUCTS.credit, { customer_id: "cus_elsewhere", total_amount: 9999, metadata: { wain_org: org } }),
      fake.payLink(PRODUCTS.credit, { customer_id, total_amount: 123_456, metadata: { wain_kind: "credit", wain_cents: "123456" } }),
      // Another currency, with no checkout to price it.
      fake.payLink(PRODUCTS.credit, { customer_id, total_amount: 2500, currency: "EUR" }),
      fake.payLink(PRODUCTS.credit, { customer_id, total_amount: 100, currency: "INR", metadata: { wain_kind: "credit", wain_cents: "10000" } }),
    ];
    for (const p of odd) {
      const printed = await errors(() => deliver("payment.succeeded", p));
      assert.equal(printed.length, 1, p.payment_id);
      assert.match(printed[0], new RegExp(`payment ${p.payment_id} for ${org} is no credit pack .* refund it by hand`));
      assert.deepEqual(await payment(p.payment_id), { kind: "credit", boughtCents: 0, totalCents: p.total_amount, currency: p.currency });
    }
    assert.equal((await balance(org)).creditLeftCents, 3500, "none of them credited");
    assert.deepEqual(await errors(() => deliver("payment.succeeded", odd[0])), [], "logged once, not on every event");
    assert.equal(await deliver("refund.succeeded", { payment_id: odd[0].payment_id, refund_id: `ref_${tag}_odd`, amount: odd[0].total_amount }), "applied");
    assert.equal((await balance(org)).creditLeftCents, 3500, "its refund takes back nothing it never bought");
  });

  test("only an owner or admin buys, with the terms accepted, and a member is told who can", async () => {
    const org = await newOrg();
    await assert.rejects(buy(org, { credit: 1000 }, MEMBER), { status: 403, code: "not_manager", message: "Ask an admin of Plorigo to change the plan." });
    await assert.rejects(buy(org, { credit: 1000 }, OTHER), { status: 404, code: "not_found" });
    await assert.rejects(checkout.buy(dodo, OWNER, org, { credit: 1000 }, SITE), { status: 400, code: "terms_not_accepted" });
    assert.equal((await db.query(`select 1 from cloud_terms_acceptance where "userId" = $1`, [MEMBER])).rowCount, 0, "a refused buy accepts nothing");
    await assert.rejects(buy(org, { credit: 1234 }), { status: 400, code: "invalid_pack" });
    await assert.rejects(buy(org, { plan: "max" }), { status: 400, code: "invalid_plan" });
    await assert.rejects(checkout.portal(dodo, OWNER, org, SITE), { status: 404, code: "no_billing" });
    await assert.rejects(checkout.portal(dodo, MEMBER, org, SITE), { status: 403 });
    assert.equal(fake.calls.filter((c) => c.path === "/checkouts" && c.body.metadata.wain_org === org).length, 0);
  });

  test("the trial: $1 charged and refunded at once, $5 of credit, once per org and once per user", async () => {
    const org = await newOrg();
    const payment = await paid(org, { trial: true });
    assert.equal(fake.checkouts.get(payment.checkout_session_id).product_cart[0].product_id, PRODUCTS.trial);
    assert.deepEqual(
      fake.refunds.filter((r) => r.payment_id === payment.payment_id).map((r) => r.amount),
      [100],
    );
    assert.ok((await db.query(`select "refundedAt" from cloud_trial where "organizationId" = $1`, [org])).rows[0].refundedAt);
    assert.deepEqual(await ledger.ledgerBilling.standing(org), { plan: "free", trial: true, leftCents: 500 });
    // Dodo's word on the refund Wain made leaves the trial alone.
    assert.equal(await deliver("refund.succeeded", { ...fake.refunds.at(-1) }), "ignored");
    assert.equal((await balance(org)).creditLeftCents, 500);

    await assert.rejects(buy(org, { trial: true }), { status: 409, code: "trial_used" });
    const second = await newOrg("Side Projects");
    await assert.rejects(buy(second, { trial: true }), { status: 409, code: "trial_used" }, "the same person can't trial another org");
    const fresh = await newUser();
    const third = await newOrg("Third", fresh);
    assert.equal(await ledger.trialOpen(db, third, fresh), true);

    // A card check paid twice over, a second org's say, credits nothing more.
    const { url } = await buy(third, { trial: true }, fresh);
    await db.query(`insert into cloud_trial (id, "organizationId", "userId", "paymentId", "createdAt") values ($1, $2, null, 'pay_elsewhere', now())`, [
      crypto.randomUUID(),
      third,
    ]);
    const late = fake.pay(url.split("/").pop());
    await deliver("payment.succeeded", late);
    assert.equal((await balance(third))?.creditLeftCents ?? 0, 0);
    assert.equal(fake.refunds.filter((r) => r.payment_id === late.payment_id).length, 1, "its card check is refunded all the same");

    // Buying credit lifts the trial's cap.
    await paid(org, { credit: 1000 });
    assert.equal((await ledger.ledgerBilling.standing(org)).trial, false);
  });

  test("a card check Dodo can't refund yet is refunded on a later sweep", async () => {
    const user = await newUser();
    const org = await newOrg("Retry", user);
    fake.state.refundFailures = 1;
    const { url } = await buy(org, { trial: true }, user);
    const payment = fake.pay(url.split("/").pop());
    await assert.rejects(deliver("payment.succeeded", payment), /Insufficient funds/);
    assert.equal((await balance(org)).creditLeftCents, 500, "the trial is granted whatever the refund does");
    await db.query(`update cloud_trial set "createdAt" = now() - interval '10 minutes' where "organizationId" = $1`, [org]);
    await webhook.refundCardChecks(dodo);
    assert.equal(fake.refunds.filter((r) => r.payment_id === payment.payment_id).length, 1);
    assert.ok((await db.query(`select "refundedAt" from cloud_trial where "organizationId" = $1`, [org])).rows[0].refundedAt);
  });

  test("the trial starts 4 vCPU at most and 3 at once; bought credit lifts that to Free's 10, and no further", async () => {
    const user = await newUser();
    const org = await newOrg("Capped", user);
    await paid(org, { trial: true }, user);
    const start = async (size = "4cpu-8gb") => {
      const { id } = await task(org, { state: "awake" });
      return meter.admit(ledger.ledgerBilling, org, { machineId: id, userId: user, size });
    };
    await assert.rejects(start("8cpu-16gb"), { code: "size_not_in_plan" });
    for (let i = 0; i < 3; i++) await start();
    await assert.rejects(start(), { code: "machine_cap", message: "Capped has 3 of 3 Cloud machines awake. Try again when one pauses." });
    await paid(org, { credit: 10000 }, user);
    for (let i = 0; i < 7; i++) await start();
    await assert.rejects(start(), { code: "machine_cap", message: "Capped has 10 of 10 Cloud machines awake. Try again when one pauses." });
  });

  test("Plus: $20 of included time a month spent first, warned at $16 and $20, then credit", async () => {
    const org = await newOrg();
    const { sub } = await subscribed(org);
    const a = await account(org);
    assert.deepEqual([a.plan, a.status, a.includedCents, a.dodoSubscriptionId], ["plus", "active", 2000, sub.subscription_id]);
    assert.equal(fake.checkouts.get([...fake.checkouts.keys()].at(-1)).product_cart[0].product_id, PRODUCTS.plus);
    assert.deepEqual((await db.query(`select kind, "boughtCents" from cloud_payment where "organizationId" = $1`, [org])).rows, [{ kind: "plan", boughtCents: 2000 }]);

    await spent(org, 1500);
    await spend.spendNotices();
    assert.deepEqual(mail, []);
    await spent(org, 100);
    await spend.spendNotices();
    assert.deepEqual(
      mail.map((m) => [m.to, m.subject]),
      [[`${OWNER}@example.com`, "Plorigo has used 80% of its Cloud time"]],
    );
    assert.match(mail[0].text, /^Plorigo has used 80% of its Cloud time this month: \$4\.00 left, about 40 hours at 4 vCPU\./);
    assert.match(mail[0].text, /At \$0 its Cloud machines pause\. Add credit or change the plan to keep them running\./);
    assert.match(mail[0].text, new RegExp(`Open Billing: ${SITE}/app/${org}/billing\n\nYou get this because you manage Plorigo's Cloud billing\.`));
    await spend.spendNotices();
    assert.equal(mail.length, 1, "once a month");

    // At $20, every manager hears, and so does the member whose machine paused.
    const theirs = await task(org, { state: "paused", user: MEMBER });
    await db.query(`update cloud_machine set "pausedFor" = 'no_credit' where id = $1`, [theirs.id]);
    await spent(org, 400);
    mail = [];
    await spend.spendNotices();
    assert.deepEqual(mail.map((m) => [m.to, m.subject]).sort(), [
      [`${MEMBER}@example.com`, "Plorigo is out of Cloud time"],
      [`${OWNER}@example.com`, "Plorigo is out of Cloud time"],
    ]);
    assert.ok(mail.every((m) => m.text.startsWith("Plorigo is out of Cloud time. Its Cloud machines are paused.")));
    assert.ok(mail.every((m) => !m.text.includes("30 days")), "a paid plan at $0 waits for its next month");
    assert.match(mail.find((m) => m.to.startsWith(MEMBER)).text, /Ask an admin of Plorigo/);
    assert.deepEqual(await ledger.ledgerBilling.standing(org), { plan: "plus", trial: false, leftCents: 0 });

    // Credit bought: the month's warnings can come again, and credit takes over.
    await paid(org, { credit: 2500 });
    mail = [];
    await spent(org, 10);
    await spend.spendNotices();
    assert.deepEqual(
      mail.map((m) => [m.subject, m.text.split("\n")[0]]),
      [["Plorigo is now spending its Cloud credit", "Plus's $20 is used up. Cloud is now spending Plorigo's credit: $24.90 left."]],
    );
    const summary = await spend.planSummary(MEMBER, org);
    assert.deepEqual(
      [summary.plan.name, summary.includedCents, summary.includedUsedCents, summary.creditCents, summary.left, summary.manage, summary.warning.kind],
      ["Plus", 2000, 2000, 2490, "$24.90 left · about 249 hours at 4 vCPU", false, "credit"],
    );
    assert.equal(summary.renewsAt.getTime(), new Date(sub.next_billing_date).getTime());
  });

  test("upgrading is at once with the new plan's whole time, its month restarted; downgrading and cancelling wait for the month's end", async () => {
    const org = await newOrg();
    const { sub } = await subscribed(org);
    await paid(org, { credit: 1000 });
    await spent(org, 2300);
    assert.equal((await balance(org)).creditLeftCents, 700);

    await buy(org, { plan: "pro" });
    const change = fake.calls.findLast((c) => c.path.endsWith("/change-plan"));
    assert.deepEqual(change.body, {
      product_id: PRODUCTS.pro,
      quantity: 1,
      cancel_scheduled_change_plan: false,
      proration_billing_mode: "prorated_immediately",
      effective_at: "immediately",
      on_payment_failure: "prevent_change",
    });
    // Dodo restarts the month at the change and bills Pro's month less Plus's unused part.
    let b = await balance(org);
    assert.equal(b.account.periodStart.toISOString(), fake.subscriptions.get(sub.subscription_id).previous_billing_date);
    assert.deepEqual([b.account.plan, b.account.includedCents, b.includedLeftCents, b.creditLeftCents], ["pro", 12000, 12000, 700]);
    const charge = [...fake.payments.values()].at(-1);
    assert.ok(charge.total_amount >= 8000 && charge.total_amount < 10000, `charged ${charge.total_amount}`);
    assert.equal(await deliver("payment.succeeded", charge), "applied");
    const bought = (await db.query(`select "boughtCents" from cloud_payment where id = $1`, [charge.payment_id])).rows[0].boughtCents;
    assert.equal(bought, Math.round((12000 * charge.total_amount) / 10000), "it bought Pro's time in proportion to what it paid");

    await buy(org, { plan: "plus" });
    assert.deepEqual(
      [fake.calls.at(-2).body.effective_at, fake.calls.at(-2).body.proration_billing_mode],
      ["next_billing_date", "full_immediately"],
    );
    assert.deepEqual([(await account(org)).plan, (await account(org)).nextPlan], ["pro", "plus"]);
    await buy(org, { plan: "pro" });
    assert.ok(fake.calls.some((c) => c.method === "DELETE" && c.path.endsWith("/change-plan/scheduled")));
    assert.equal((await account(org)).nextPlan, null);

    await buy(org, { plan: "free" });
    assert.equal((await account(org)).cancelAtPeriodEnd, true);
    assert.equal((await spend.planSummary(OWNER, org)).endsAt.getTime(), new Date(fake.subscriptions.get(sub.subscription_id).next_billing_date).getTime());
    await buy(org, { plan: "pro" });
    assert.equal((await account(org)).cancelAtPeriodEnd, false);

    // Dodo ends it: Free, with the credit kept.
    fake.subscriptions.get(sub.subscription_id).status = "cancelled";
    await deliver("subscription.cancelled", { subscription_id: sub.subscription_id });
    b = await balance(org);
    assert.deepEqual([b.account.plan, b.account.dodoSubscriptionId, b.includedLeftCents, b.creditLeftCents], ["free", null, 0, 700]);
    const ended = await spend.planSummary(OWNER, org);
    assert.deepEqual([ended.plan, ended.ended.plan, !!ended.ended.at], [{ id: "free", name: "Free", priceCents: 0 }, "Pro", true]);
  });

  test("the summary carries the month's usage: a bar per day, hours by size, and what spent it with who started it", async () => {
    const org = await newOrg();
    await paid(org, { credit: 2500 });
    const bot = crypto.randomUUID();
    await db.query(
      `insert into cloud_machine (id, "organizationId", "userId", kind, slug, size, title, state, "resumeTurn", "createdAt", "updatedAt")
       values ($1, $2, $3, 'bot', '', '4cpu-8gb', 'Senior Engineer', 'paused', false, now(), now())`,
      [bot, org, OWNER],
    );
    const fix = crypto.randomUUID();
    await db.query(
      `insert into cloud_machine (id, "organizationId", "userId", slug, size, title, "botId", state, "resumeTurn", "createdAt", "updatedAt")
       values ($1, $2, $3, 'o/r', '8cpu-16gb', 'Fix the login redirect loop', $4, 'paused', false, now(), now())`,
      [fix, org, OWNER, bot],
    );
    await db.query(`update "user" set name = 'Ismat Babirli' where id = $1`, [MEMBER]);
    const docs = crypto.randomUUID();
    await db.query(
      `insert into cloud_machine (id, "organizationId", "userId", slug, size, title, state, "resumeTurn", "createdAt", "updatedAt")
       values ($1, $2, $3, 'o/r', '4cpu-8gb', 'Write the Cloud docs', 'paused', false, now(), now())`,
      [docs, org, MEMBER],
    );
    const { periodStart } = (await balance(org)).account;
    const hour = 3_600_000;
    const run = (machine, size, from, hours, rate) =>
      db.query(
        `insert into machine_run (id, "organizationId", "userId", "machineId", size, "startedAt", "endedAt", "lastSeenAt", "perHourCents")
         values ($1, $2, null, $3, $4, $5, $6, $6, $7)`,
        [crypto.randomUUID(), org, machine, size, new Date(periodStart.getTime() + from * hour), new Date(periodStart.getTime() + (from + hours) * hour), rate],
      );
    await run(fix, "8cpu-16gb", 1, 2, 20);
    await run(docs, "4cpu-8gb", 2, 3, 10);
    await run(docs, "4cpu-8gb", 30, 1, 10);
    const { usage } = await spend.planSummary(MEMBER, org);
    assert.deepEqual([usage.days[0], usage.days[1], usage.totalCents], [70, 10, 80]);
    assert.deepEqual(
      usage.sizes.map((s) => [s.size, s.seconds / 3600, s.cents]),
      [["4cpu-8gb", 4, 40], ["8cpu-16gb", 2, 40]],
    );
    assert.deepEqual(
      usage.spenders.map((s) => [s.kind, s.title, s.by, s.size, s.seconds / 3600, s.cents]),
      [
        ["task", "Write the Cloud docs", "Ismat", "4cpu-8gb", 4, 40],
        ["task", "Fix the login redirect loop", "Senior Engineer", "8cpu-16gb", 2, 40],
      ],
    );
  });

  test("a change inside a month Dodo keeps, as the portal may make, moves included time by the part of the month left", async () => {
    const org = await newOrg();
    // Bought as the org's Free month began, so part of the month is gone.
    const start = ledger.month(new Date()).from;
    const { sub } = await subscribed(org, "plus", start);
    await paid(org, { credit: 1000 });
    await spent(org, 2300);
    const end = new Date(fake.subscriptions.get(sub.subscription_id).next_billing_date);
    await dodo.changePlan(sub.subscription_id, {
      product_id: PRODUCTS.pro,
      quantity: 1,
      proration_billing_mode: "prorated_immediately_keep_cycle",
      effective_at: "immediately",
    });
    const left = (end - Date.now()) / (end - start);
    assert.equal(await deliver("subscription.plan_changed", { subscription_id: sub.subscription_id }), "applied");
    const b = await balance(org);
    assert.equal(b.account.periodStart.getTime(), start.getTime(), "the same month");
    assert.ok(Math.abs(b.account.includedCents - (2000 + 10000 * left)) < 5, `${b.account.includedCents} for ${left} of a month`);
    assert.equal(Math.round(b.creditLeftCents), 1000, "credit spent this month goes back onto the time added");
    const charge = [...fake.payments.values()].at(-1);
    await deliver("payment.succeeded", charge);
    const bought = (await db.query(`select "boughtCents" from cloud_payment where id = $1`, [charge.payment_id])).rows[0].boughtCents;
    assert.ok(bought < 10000 * left, "a part month's charge never counts as Pro's whole month");
  });

  test("a renewal brings a fresh month of included time, and nothing rolls over", async () => {
    const org = await newOrg();
    const start = new Date(Date.now() - 31 * DAY);
    const { sub } = await subscribed(org, "plus", start);
    // The month ended with no renewal heard: the org waits at what credit it has.
    let b = await balance(org);
    assert.deepEqual([b.includedLeftCents, b.leftCents], [0, 0]);
    const s = fake.subscriptions.get(sub.subscription_id);
    s.previous_billing_date = s.next_billing_date;
    s.next_billing_date = new Date(new Date(s.next_billing_date).getTime() + 30 * DAY).toISOString();
    await deliver("subscription.renewed", { subscription_id: sub.subscription_id });
    b = await balance(org);
    assert.equal(b.account.periodStart.toISOString(), s.previous_billing_date);
    assert.deepEqual([b.account.includedCents, b.account.includedUsedCents, b.leftCents], [2000, 0, 2000]);
  });

  test("a second subscription takes over and the first is cancelled", async () => {
    const org = await newOrg();
    const first = await subscribed(org);
    const { url } = await buy(org, { plan: "pro" }).catch(() => ({ url: null }));
    // With a live subscription, a pick changes it in place rather than checking out again.
    assert.equal(url, `${SITE}/app/${org}/billing`);
    // A checkout made elsewhere, the portal's say, makes a second one.
    const session = [...fake.checkouts.keys()].at(-1);
    const { sub } = fake.subscribe(session);
    fake.subscriptions.get(sub.subscription_id).product_id = PRODUCTS.pro;
    await deliver("subscription.active", sub);
    assert.equal(fake.subscriptions.get(first.sub.subscription_id).status, "cancelled");
    assert.deepEqual([(await account(org)).plan, (await account(org)).dodoSubscriptionId], ["pro", sub.subscription_id]);
  });

  test("a refund or dispute takes back what its payment bought, as much as is left, once", async () => {
    const org = await newOrg();
    const pack = await paid(org, { credit: 5000 });
    await spent(org, 2000);
    await deliver("refund.succeeded", { refund_id: "ref_x1", payment_id: pack.payment_id, amount: 5000 });
    assert.equal((await balance(org)).creditLeftCents, 0);
    // Credit bought later never pays back what was let go.
    await paid(org, { credit: 1000 });
    await deliver("dispute.lost", { dispute_id: "dsp_x1", payment_id: pack.payment_id });
    await deliver("refund.succeeded", { refund_id: "ref_x1", payment_id: pack.payment_id, amount: 5000 });
    assert.equal((await balance(org)).creditLeftCents, 1000);

    const part = await paid(org, { credit: 2500 });
    await deliver("refund.succeeded", { refund_id: "ref_x2", payment_id: part.payment_id, amount: 1000 });
    assert.equal((await balance(org)).creditLeftCents, 2500);

    const plus = await newOrg("Disputed");
    const { payment } = await subscribed(plus);
    await spent(plus, 500);
    await deliver("dispute.lost", { dispute_id: "dsp_x2", payment_id: payment.payment_id });
    const b = await balance(plus);
    assert.deepEqual([b.account.includedCents, b.includedLeftCents], [500, 0]);
  });

  test("at $0 a machine pauses on its next beat, busy or not, and wakes by itself after a top-up", async () => {
    const org = await newOrg();
    await ledger.withBilling(org, (q) => ledger.addCredit(q, org, 100, "grant", { sourceId: `grant-${org}` }));
    const { id, p } = await task(org, { state: "awake" });
    await meter.admit(ledger.ledgerBilling, org, { machineId: id, userId: OWNER, size: "4cpu-8gb" });
    await spent(org, 100);
    const beat = await cloudMod.machineRoute(() => cloud, cloudMod.heartbeat)(
      new Request("http://x/api/cloud/heartbeat", {
        method: "POST",
        headers: { Authorization: `Bearer ${hmac(`machine:${id}`)}` },
        body: JSON.stringify({ sandbox: p, busy: true }),
      }),
    );
    assert.equal(beat.status, 204);
    const r = await machine(id);
    assert.deepEqual([r.state, r.pausedFor, r.resumeTurn], ["paused", "no_credit", true]);
    assert.ok(provider.calls.some((c) => c.op === "pause" && c.id === p));
    assert.equal((await db.query(`select count(*)::int as n from machine_run where "machineId" = $1 and "endedAt" is null`, [id])).rows[0].n, 0);
    await assert.rejects(meter.admit(ledger.ledgerBilling, org, { machineId: id, userId: OWNER, size: "4cpu-8gb", from: "paused" }), {
      code: "out_of_time",
      message: "Plorigo is out of Cloud time.",
    });

    provider.set(p, "stopped");
    await plane.wakeFunded(cloud, SITE);
    assert.equal((await machine(id)).state, "paused", "still out");
    await paid(org, { credit: 1000 });
    await plane.wakeFunded(cloud, SITE);
    assert.deepEqual([(await machine(id)).state, (await machine(id)).resumeTurn], ["awake", false]);
  });

  test("30 days with no plan and no credit: warned 7 days and 1 day before, then what it holds is deleted", async () => {
    const org = await newOrg();
    await ledger.withBilling(org, (q) => ledger.addCredit(q, org, 300, "grant", { sourceId: `grant-${org}` }));
    await spent(org, 300);
    const mine = await task(org, { state: "paused" });
    const saved = await task(org, { state: "saved" });
    const theirs = await task(org, { state: "paused", user: MEMBER });
    // A project with a saved base, which goes with them (#259).
    const project = crypto.randomUUID();
    await db.query(
      `insert into cloud_project (id, "organizationId", "repoId", slug, branch, "envNames", runtime, install, apps, detected, "setupAt", "createdAt")
       values ($1, $2, 1, 'acme/app', 'main', '[]', '[]', '', '[]', '[]', now(), now())`,
      [project, org],
    );
    await db.query(
      `insert into cloud_base_build (id, "projectId", status, steps, setup, snapshot, "startedAt", "progressAt") values ($1, $2, 'ready', '[]', '{}', $3, now(), now())`,
      [crypto.randomUUID(), project, `wain-base-${project}`],
    );
    const now = Date.now();
    const on = (days) => new Date(now + days * DAY);

    await lapse.lapse(cloud, on(0));
    const since = (await account(org)).outSince;
    assert.ok(since);
    await lapse.lapse(cloud, on(22));
    assert.deepEqual(mail, []);

    await lapse.lapse(cloud, on(23.5));
    const deletesOn = new Date(since.getTime() + 30 * DAY).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
    const toOwner = mail.find((m) => m.to.startsWith(OWNER));
    assert.equal(toOwner.subject, `Plorigo's Cloud tasks and bots will be deleted on ${deletesOn}`);
    assert.match(toOwner.text, /- 3 saved Cloud tasks\n- 1 Cloud project's setup and base\n/);
    assert.match(toOwner.text, /Open Billing: /);
    const toMember = mail.find((m) => m.to.startsWith(MEMBER));
    assert.match(toMember.text, /- 1 saved Cloud task\n\n/, "a project is the org's, so only its managers hear of it");
    assert.match(toMember.text, /Ask an admin of Plorigo to add credit or pick a plan\./);
    assert.match(toOwner.text, new RegExp(`To keep everything, add credit or pick a plan before ${deletesOn}\.`));
    assert.ok(!toMember.text.includes("Open Billing") && !toMember.text.includes("To keep everything"), "a member can't buy");
    assert.match(toMember.text, /You get this because you have Cloud tasks in Plorigo\.\n$/);
    assert.equal(mail.length, 2);
    await lapse.lapse(cloud, on(24));
    assert.equal(mail.length, 2, "each warning once");

    await lapse.lapse(cloud, on(29.5));
    assert.deepEqual(
      mail.slice(2).map((m) => m.subject),
      ["Tomorrow: Plorigo's Cloud tasks and bots will be deleted", "Tomorrow: Plorigo's Cloud tasks and bots will be deleted"],
    );
    assert.match(mail[2].text, new RegExp(`^Tomorrow, ${deletesOn}, we'll delete what Plorigo still has on Wain Cloud:`));
    assert.equal((await machine(mine.id)).state, "paused", "nothing deleted before day 30");

    await lapse.lapse(cloud, on(30.1));
    for (const t of [mine, saved, theirs]) assert.deepEqual([(await machine(t.id)).state, (await machine(t.id)).deletedFor], ["deleted", "lapsed"]);
    assert.ok(provider.calls.some((c) => c.op === "snapshotIds" && c.arg === `wain-task-${saved.id}`));
    assert.equal(provider.images.has(`wain-task-${saved.id}`), false);
    assert.ok(provider.calls.some((c) => c.op === "deleteSnapshot" && c.arg === `wain-base-${project}`));
    assert.equal((await db.query(`select count(*)::int as n from cloud_project where id = $1`, [project])).rows[0].n, 0);
    const a = await account(org);
    assert.deepEqual([a.outSince, !!a.lapsedAt], [null, true]);
    assert.ok((await spend.planSummary(OWNER, org)).lapsedAt);
  });

  test("a purchase before day 30 stops the clock; Plus at $0 and an org holding nothing are never on it", async () => {
    const org = await newOrg();
    await ledger.withBilling(org, (q) => ledger.addCredit(q, org, 100, "grant", { sourceId: `grant-${org}` }));
    await spent(org, 100);
    const t = await task(org);
    const now = Date.now();
    await lapse.lapse(cloud, new Date(now));
    await lapse.lapse(cloud, new Date(now + 29.5 * DAY));
    assert.equal(mail.filter((m) => m.subject.startsWith("Tomorrow")).length, 1);
    await paid(org, { credit: 1000 });
    await paid(org, { credit: 1000 });
    const wonBack = await db.query(`select key from cloud_notice where "organizationId" = $1 and kind = 'won_back'`, [org]);
    assert.equal(wonBack.rowCount, 1, "bought after a deletion warning, counted once");
    assert.equal((await account(org)).outSince, null);
    await lapse.lapse(cloud, new Date(now + 31 * DAY));
    assert.equal((await machine(t.id)).state, "paused");

    const plus = await newOrg("Waiting");
    await subscribed(plus);
    await spent(plus, 2000);
    await task(plus);
    await lapse.lapse(cloud, new Date(now));
    assert.equal((await account(plus)).outSince, null);

    const empty = await newOrg("Empty");
    await ledger.withBilling(empty, (q) => ledger.addCredit(q, empty, 100, "grant", { sourceId: `grant-${empty}` }));
    await spent(empty, 100);
    mail = [];
    await lapse.lapse(cloud, new Date(now + 29.5 * DAY));
    assert.equal((await account(empty)).outSince, null);
    assert.deepEqual(mail, []);
  });

  test("the portal opens on the org's own Dodo customer, back to its Billing page", async () => {
    const org = await newOrg();
    await paid(org, { credit: 1000 });
    const { url } = await checkout.portal(dodo, OWNER, org, SITE);
    const customer = (await account(org)).dodoCustomerId;
    assert.equal(url, `https://test.customer.dodopayments.com/${customer}?return=${encodeURIComponent(`${SITE}/app/${org}/billing`)}`);
  });

  test("an org with a paid plan or Cloud history can't be deleted; one that only opened a checkout can", async () => {
    const plus = await newOrg("Paying");
    await subscribed(plus);
    assert.equal(await ledger.releaseCloudBilling(plus, "Paying"), "Cancel Paying's Wain Cloud plan before deleting it.");
    const credited = await newOrg("Credited");
    await paid(credited, { credit: 1000 });
    assert.equal(await ledger.releaseCloudBilling(credited, "Credited"), "Credited has Wain Cloud history, so it can't be deleted.");
    const browsed = await newOrg("Browsed");
    await buy(browsed, { credit: 1000 });
    assert.equal(await ledger.releaseCloudBilling(browsed, "Browsed"), null);
    assert.equal((await db.query(`select count(*)::int as n from cloud_checkout where "organizationId" = $1`, [browsed])).rows[0].n, 0);
  });

  test("the Billing page: this month by size, receipts naming the plan, the card and the terms, for those who manage alone", async () => {
    const org = await newOrg();
    const fresh = await page.billingPage(OWNER, org, dodo);
    assert.deepEqual([fresh.termsAccepted, fresh.receipts, fresh.card, fresh.month.spent, fresh.payments], [false, [], null, false, true]);

    const start = new Date(Date.now() - 3 * DAY);
    await subscribed(org, "plus", start);
    await paid(org, { credit: 2500 });
    await spent(org, 100);
    fake.cards.set((await account(org)).dodoCustomerId, [
      { payment_method_id: "pm_1", payment_method: "card", card: { last4_digits: "4242", card_network: "VISA", expiry_month: "8", expiry_year: "2028" } },
    ]);
    const month = new Date().toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
    const first = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
    // Named by Dodo's month, which started three days ago, unless that was the 1st.
    const since = spend.day(start) === spend.day(first) ? month : `Since ${spend.day(start)}`;
    const mine = await page.billingPage(OWNER, org, dodo);
    assert.equal(mine.termsAccepted, true);
    assert.deepEqual(mine.month, { title: `${since}: $1.00`, sizes: [{ name: "4 vCPU · 8 GB", hours: "0 h", cost: "$1.00" }], spent: true });
    assert.equal(fresh.month.title, `${month}: $0.00`, "a Free org's month is the calendar's");
    assert.deepEqual(mine.receipts.map((r) => [r.label, r.amount]).sort(), [["Credit", "$25.00"], [`Plus, ${month}`, "$20.00"]]);
    assert.deepEqual(mine.card, { label: "Visa ····4242", expires: "08/28" });

    const theirs = await page.billingPage(MEMBER, org, dodo);
    assert.deepEqual([theirs.summary.manage, theirs.termsAccepted, theirs.receipts, theirs.card], [false, false, [], null]);
    assert.deepEqual(theirs.month, mine.month);
    assert.equal(page.receiptLabel("trial", null, new Date()), "Trial card check, refunded");
  });

  test("back from checkout: what the org bought once its webhook lands, waiting till then, never another org's", async () => {
    const org = await newOrg();
    assert.deepEqual(await page.bought(OWNER, org, { status: "failed", payment_id: "pay_x" }), { kind: "failed" });

    const credit = await buy(org, { credit: 2500 });
    const payment = fake.pay(credit.url.split("/").pop());
    assert.deepEqual(await page.bought(OWNER, org, { payment_id: payment.payment_id, status: "succeeded" }), { kind: "pending" });
    await deliver("payment.succeeded", payment);
    assert.deepEqual(await page.bought(OWNER, org, { payment_id: payment.payment_id, status: "succeeded" }), {
      kind: "credit",
      heading: "$25 credit added to Plorigo.",
      detail: "$25.00 left · about 250 hours at 4 vCPU",
    });

    const plan = await buy(org, { plan: "plus" });
    const { sub, payment: first } = fake.subscribe(plan.url.split("/").pop());
    assert.deepEqual(await page.bought(OWNER, org, { subscription_id: sub.subscription_id, status: "active" }), { kind: "pending" });
    await deliver("subscription.active", sub);
    await deliver("payment.succeeded", first);
    const active = await page.bought(OWNER, org, { subscription_id: sub.subscription_id, status: "active" });
    assert.equal(active.heading, "Plus is active for Plorigo.");
    assert.equal(active.detail, `Plus · $20 a month, plus tax · Renews ${spend.day(new Date(sub.next_billing_date))}`);

    const buyer = await newUser();
    const side = await newOrg("Side Projects", buyer);
    const trial = await paid(side, { trial: true }, buyer);
    assert.deepEqual(await page.bought(buyer, side, { payment_id: trial.payment_id }), {
      kind: "trial",
      heading: "Trial started: $5 added. Your $1 is refunded.",
      detail: "$5.00 left · about 50 hours at 4 vCPU",
    });
    assert.deepEqual(await page.bought(OWNER, org, { payment_id: trial.payment_id }), { kind: "pending" }, "another org's payment");
  });

  test("a receipt is Dodo's PDF of the org's own payment, for those who manage it", async () => {
    const org = await newOrg();
    const payment = await paid(org, { credit: 1000 });
    const pdf = await page.receipt(dodo, OWNER, org, payment.payment_id);
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.equal(await pdf.text(), `%PDF-1.4 invoice ${payment.payment_id}`);
    await assert.rejects(page.receipt(dodo, MEMBER, org, payment.payment_id), { status: 403, code: "not_manager" });
    await assert.rejects(page.receipt(dodo, OTHER, org, payment.payment_id), { status: 404 });
    const elsewhere = await newOrg("Elsewhere");
    await assert.rejects(page.receipt(dodo, OWNER, elsewhere, payment.payment_id), { status: 404, code: "not_found" });
  });
});
