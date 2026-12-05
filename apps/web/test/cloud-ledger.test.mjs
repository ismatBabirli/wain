import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, test } from "node:test";
import { verifyWebhook } from "../src/lib/cloud/dodo.ts";
import { advance, month } from "../src/lib/cloud/ledger.ts";
import { leftLine, money, warningOf } from "../src/lib/cloud/spend.ts";
import { usageOf } from "../src/lib/cloud/usage.ts";

/// Wain Cloud billing's arithmetic and checks that need no database: spend
/// from included time then credit, nothing past zero, months that don't roll
/// over, Dodo's webhook signature, and the warning lines.

const H = 3_600_000;
const T0 = new Date("2027-01-01T00:00:00Z");
const at = (hours) => new Date(T0.getTime() + hours * H);
/// A closed run of `hours` from `from` hours after T0, at `rate` cents an hour.
const run = (from, hours, rate = 10) => ({ startedAt: at(from), endedAt: at(from + hours), lastSeenAt: at(from + hours), perHourCents: rate });

const account = (over = {}) => ({
  organizationId: "org",
  plan: "plus",
  status: "active",
  periodStart: T0,
  periodEnd: new Date("2027-02-01T00:00:00Z"),
  includedCents: 2000,
  includedPlan: "plus",
  includedUsedCents: 0,
  creditUsedCents: 0,
  settledAt: T0,
  dodoCustomerId: null,
  dodoSubscriptionId: "sub_1",
  cancelAtPeriodEnd: false,
  nextPlan: null,
  outSince: null,
  lapsedAt: null,
  ...over,
});

describe("spend", () => {
  test("comes from the month's included time first, then credit", () => {
    const out = advance(account(), 2500, [run(0, 250)], at(300));
    assert.equal(out.account.includedUsedCents, 2000);
    assert.equal(out.account.creditUsedCents, 500);
    assert.equal(out.creditCents, 2000);
    assert.deepEqual(out.used, [{ periodStart: T0, cents: 500 }]);
  });

  test("stops at zero: use past included time and credit is never charged", () => {
    const out = advance(account(), 300, [run(0, 500)], at(600));
    assert.deepEqual([out.account.includedUsedCents, out.account.creditUsedCents, out.creditCents], [2000, 300, 0]);
  });

  test("an open run counts to its last beat and a grace, not to now", () => {
    const open = { startedAt: at(0), endedAt: null, lastSeenAt: at(10), perHourCents: 10 };
    const out = advance(account(), 0, [open], at(100));
    assert.equal(out.account.includedUsedCents.toFixed(4), (100 + 10 * (5 / 60)).toFixed(4));
  });

  test("included time doesn't roll over: the next month has none until it is paid for", () => {
    const out = advance(account({ includedUsedCents: 500 }), 1000, [run(31 * 24 + 1, 10)], at(31 * 24 + 20));
    assert.equal(out.account.periodStart.toISOString(), "2027-02-01T00:00:00.000Z");
    assert.equal(out.account.periodEnd.toISOString(), "2027-03-01T00:00:00.000Z");
    assert.deepEqual([out.account.includedCents, out.account.includedUsedCents, out.account.creditUsedCents, out.creditCents], [0, 0, 100, 900]);
  });

  test("credit never expires: months with nothing used leave it whole", () => {
    const out = advance(account({ plan: "free", includedCents: 0, includedPlan: null }), 1000, [], new Date("2027-07-15T00:00:00Z"));
    assert.equal(out.creditCents, 1000);
    assert.equal(out.account.periodStart.toISOString(), "2027-07-01T00:00:00.000Z");
  });

  test("a settle writes whole cents, the part cent left uncharged", () => {
    const out = advance(account(), 0, [run(0, 1.5, 5)], at(2), true);
    assert.equal(out.account.includedUsedCents, 7);
    assert.equal(out.account.settledAt.getTime(), at(2).getTime());
  });

  test("a month is the UTC calendar month", () => {
    const m = month(new Date("2027-03-31T23:59:59Z"));
    assert.deepEqual([m.from.toISOString(), m.to.toISOString()], ["2027-03-01T00:00:00.000Z", "2027-04-01T00:00:00.000Z"]);
  });
});

describe("Dodo's webhook signature", () => {
  const secret = `whsec_${Buffer.from("wain-cloud-test-secret").toString("base64")}`;
  const body = JSON.stringify({ type: "payment.succeeded", data: { payment_id: "pay_1" } });
  const now = 1_800_000_000_000;
  const sign = (id, ts, b, key = "wain-cloud-test-secret") => `v1,${createHmac("sha256", key).update(`${id}.${ts}.${b}`).digest("base64")}`;
  const headers = (over = {}) => ({ id: "msg_1", timestamp: String(now / 1000), signature: sign("msg_1", now / 1000, body), ...over });

  test("is Standard Webhooks' HMAC over id, timestamp and body", () => {
    assert.equal(verifyWebhook(secret, headers(), body, now), true);
    assert.equal(verifyWebhook(secret, headers({ signature: `v1,bm9wZQ== ${sign("msg_1", now / 1000, body)}` }), body, now), true, "any one of several");
  });

  test("refuses another key, another body, another id, an old timestamp and an unknown version", () => {
    assert.equal(verifyWebhook(secret, headers({ signature: sign("msg_1", now / 1000, body, "other") }), body, now), false);
    assert.equal(verifyWebhook(secret, headers(), body.replace("pay_1", "pay_2"), now), false);
    assert.equal(verifyWebhook(secret, headers({ id: "msg_2" }), body, now), false);
    const old = now / 1000 - 301;
    assert.equal(verifyWebhook(secret, headers({ timestamp: String(old), signature: sign("msg_1", old, body) }), body, now), false);
    assert.equal(verifyWebhook(secret, headers({ signature: headers().signature.replace("v1,", "v2,") }), body, now), false);
    assert.equal(verifyWebhook(secret, headers({ signature: "" }), body, now), false);
  });
});

describe("what an org is told", () => {
  const balance = (over) => ({
    account: account(),
    includedLeftCents: 0,
    creditLeftCents: 0,
    leftCents: 0,
    spentCents: 0,
    paid: true,
    trial: false,
    funded: true,
    ...over,
  });

  test("in dollars with hours at 4 vCPU beside them", () => {
    assert.equal(leftLine(640), "$6.40 left · about 64 hours at 4 vCPU");
    assert.equal(leftLine(10), "$0.10 left · about 1 hour at 4 vCPU");
    assert.equal(money(123456), "$1,234.56");
    assert.equal(money(-5), "$0.00");
  });

  test("Plus with no credit is warned at $16 spent and at $20", () => {
    assert.equal(warningOf(balance({ spentCents: 1500, includedLeftCents: 500, leftCents: 500 }), "Plorigo"), null);
    assert.deepEqual(warningOf(balance({ spentCents: 1600, includedLeftCents: 400, leftCents: 400 }), "Plorigo"), {
      kind: "low",
      text: "Plorigo has used 80% of its Cloud time this month: $4.00 left, about 40 hours at 4 vCPU.",
    });
    assert.deepEqual(warningOf(balance({ spentCents: 2000 }), "Plorigo"), { kind: "out", text: "Plorigo is out of Cloud time. Its Cloud machines are paused." });
  });

  test("the trial is warned at $4 and $5", () => {
    const trial = { account: account({ plan: "free", includedCents: 0, includedPlan: null }), paid: false, trial: true };
    assert.equal(warningOf(balance({ ...trial, spentCents: 390, creditLeftCents: 110, leftCents: 110 }), "Plorigo"), null);
    assert.equal(warningOf(balance({ ...trial, spentCents: 400, creditLeftCents: 100, leftCents: 100 }), "Plorigo")?.kind, "low");
    assert.equal(warningOf(balance({ ...trial, spentCents: 500 }), "Plorigo")?.kind, "out");
  });

  test("once Plus's time is used up, credit taking over is a line of its own", () => {
    assert.deepEqual(warningOf(balance({ spentCents: 2000, creditLeftCents: 2500, leftCents: 2500 }), "Plorigo"), {
      kind: "credit",
      text: "Plus's $20 is used up. Cloud is now spending Plorigo's credit: $25.00 left.",
    });
  });

  test("an org that never had a plan or credit is told nothing", () => {
    assert.equal(warningOf(balance({ funded: false, paid: false }), "Plorigo"), null);
  });
});

describe("usage", () => {
  const of = (key, size, from, hours, rate, over = {}) => ({ ...run(from, hours, rate), key, size, kind: "task", title: key, by: "Ismat", ...over });
  const end = new Date("2027-02-01T00:00:00Z");

  test("is a figure per day of the month, with today's open run counted to its last beat", () => {
    const open = { ...of("b", "4cpu-8gb", 49, 0, 10), endedAt: null, lastSeenAt: at(50) };
    const u = usageOf([of("a", "4cpu-8gb", 23, 2, 10), open], T0, end, at(51));
    assert.equal(u.days.length, 31);
    // The open run's hour, plus the five-minute grace past its last beat.
    assert.deepEqual(u.days.slice(0, 4), [10, 10, 10.83, 0]);
    assert.equal(u.days.slice(3).reduce((a, b) => a + b, 0), 0);
  });

  test("sums hours by size, and puts the biggest spender first at the size it ran longest", () => {
    const u = usageOf(
      [of("fix", "8cpu-16gb", 0, 14, 20), of("fix", "4cpu-8gb", 20, 1, 10), of("docs", "4cpu-8gb", 0, 22, 10), of("idle", "2cpu-4gb", 40, 0, 5)],
      T0,
      end,
      at(100),
    );
    assert.deepEqual(
      u.sizes.map((s) => [s.size, s.seconds / 3600, s.cents]),
      [["4cpu-8gb", 23, 230], ["8cpu-16gb", 14, 280]],
    );
    assert.equal(u.totalCents, 510);
    assert.deepEqual(
      u.spenders.map((s) => [s.key, s.size, s.seconds / 3600, s.cents]),
      [["fix", "8cpu-16gb", 15, 290], ["docs", "4cpu-8gb", 22, 220]],
    );
  });
});
