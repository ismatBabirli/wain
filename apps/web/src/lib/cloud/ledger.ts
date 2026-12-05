import type { PoolClient } from "pg";
import { pool } from "../db.ts";
import { PLANS, type PlanId, TRIAL_CENTS } from "../plans.ts";
import type { Billing } from "./billing.ts";
import { type Run, spent } from "./meter.ts";

/// Wain Cloud's ledger (#255): what each org may spend, and what it has.
/// Spend comes from the month's included time first, then from credit, and
/// stops at zero: use past both is never charged, since the org's machines
/// pause there. `cloud_billing` holds the org's month settled up to
/// `settledAt`; use after it is read off `machine_run` on every read and
/// written down only when something it is spent against changes (a purchase,
/// a takeback, a plan change, the month's end), so a read never writes and a
/// settle can't charge the same minute twice.

export type Db = Pick<PoolClient, "query">;

export type Account = {
  organizationId: string;
  plan: PlanId;
  status: "active" | "past_due";
  periodStart: Date;
  periodEnd: Date;
  includedCents: number;
  includedPlan: PlanId | null;
  includedUsedCents: number;
  creditUsedCents: number;
  settledAt: Date;
  dodoCustomerId: string | null;
  dodoSubscriptionId: string | null;
  cancelAtPeriodEnd: boolean;
  nextPlan: PlanId | null;
  outSince: Date | null;
  lapsedAt: Date | null;
  endedPlan: PlanId | null;
  endedAt: Date | null;
};

const COLUMNS = `"organizationId", plan, status, "periodStart", "periodEnd", "includedCents", "includedPlan", "includedUsedCents",
  "creditUsedCents", "settledAt", "dodoCustomerId", "dodoSubscriptionId", "cancelAtPeriodEnd", "nextPlan", "outSince", "lapsedAt", "endedPlan", "endedAt"`;

/// The UTC month holding `at`: a month on Free, and a paid plan's while its
/// renewal is still to come.
export function month(at: Date) {
  return {
    from: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)),
    to: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)),
  };
}

/// Runs `work` in a transaction holding the org's billing lock, so a webhook,
/// a checkout and a settle never interleave for one org.
export async function withBilling<T>(orgId: string, work: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtext($1))", [`wain-cloud-billing:${orgId}`]);
    const out = await work(client);
    await client.query("commit");
    return out;
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function readAccount(db: Db, orgId: string): Promise<Account | null> {
  const { rows } = await db.query<Account>(`select ${COLUMNS} from cloud_billing where "organizationId" = $1`, [orgId]);
  return rows[0] ?? null;
}

/// The org's account, made on Free for this month where it has none.
export async function ensureAccount(db: Db, orgId: string, now = new Date()): Promise<Account> {
  const { from, to } = month(now);
  await db.query(
    `insert into cloud_billing (id, "organizationId", plan, status, "periodStart", "periodEnd", "includedCents", "includedUsedCents",
       "creditUsedCents", "settledAt", "cancelAtPeriodEnd", "createdAt", "updatedAt")
     values ($1, $2, 'free', 'active', $3, $4, 0, 0, 0, $3, false, now(), now()) on conflict ("organizationId") do nothing`,
    [crypto.randomUUID(), orgId, from, to],
  );
  return (await readAccount(db, orgId))!;
}

/// The org's runs that count after `from`.
async function runsAfter(db: Db, orgId: string, from: Date): Promise<Run[]> {
  const { rows } = await db.query<Run>(
    `select "startedAt", "endedAt", "lastSeenAt", "perHourCents" from machine_run
      where "organizationId" = $1 and ("endedAt" is null or "endedAt" > $2)`,
    [orgId, from],
  );
  return rows;
}

type Ledger = { creditCents: number; bought: boolean; funded: boolean };

async function ledger(db: Db, orgId: string): Promise<Ledger> {
  const { rows } = await db.query<{ credit: number; bought: boolean | null; funded: boolean | null }>(
    `select coalesce(sum("amountCents"), 0)::int as credit, bool_or(kind = 'pack') as bought, bool_or("amountCents" > 0) as funded
       from cloud_credit where "organizationId" = $1`,
    [orgId],
  );
  return { creditCents: rows[0].credit, bought: !!rows[0].bought, funded: !!rows[0].funded };
}

/// The month after `a`'s: no included time until it is paid for. A paid
/// plan's next month comes from Dodo's renewal, which moves this one's end
/// to the renewal date.
const nextMonth = (a: Account): Account => ({
  ...a,
  periodStart: a.periodEnd,
  periodEnd: month(a.periodEnd).to,
  includedCents: 0,
  includedPlan: null,
  includedUsedCents: 0,
  creditUsedCents: 0,
  settledAt: a.periodEnd,
});

/// Walks `a` from `settledAt` to `now` a month at a time, spending each
/// month's use from its included time left, then from `creditCents`. Use past
/// both is dropped: never charged. `whole` spends whole cents only, the part
/// cent left uncharged, for a settle that writes it down. Answers the account
/// at `now`, the credit left, and the credit each month spent.
export function advance(a: Account, creditCents: number, runs: Run[], now: Date, whole = false) {
  let acc = { ...a };
  let credit = creditCents;
  const used: { periodStart: Date; cents: number }[] = [];
  for (;;) {
    const end = new Date(Math.min(now.getTime(), acc.periodEnd.getTime()));
    if (end > acc.settledAt) {
      const raw = spent(runs, acc.settledAt.getTime(), end.getTime(), now.getTime()).cents;
      const use = whole ? Math.floor(raw) : raw;
      const fromIncluded = Math.min(use, Math.max(0, acc.includedCents - acc.includedUsedCents));
      const fromCredit = Math.min(use - fromIncluded, Math.max(0, credit));
      acc = { ...acc, includedUsedCents: acc.includedUsedCents + fromIncluded, creditUsedCents: acc.creditUsedCents + fromCredit, settledAt: end };
      credit -= fromCredit;
      if (fromCredit > 0) used.push({ periodStart: acc.periodStart, cents: fromCredit });
    }
    if (now < acc.periodEnd) break;
    acc = nextMonth(acc);
  }
  return { account: acc, creditCents: credit, used };
}

/// Writes the account's fields back, all but the ids it is keyed on.
async function writeAccount(db: Db, a: Account) {
  await db.query(
    `update cloud_billing set plan = $2, status = $3, "periodStart" = $4, "periodEnd" = $5, "includedCents" = $6, "includedPlan" = $7,
       "includedUsedCents" = $8, "creditUsedCents" = $9, "settledAt" = $10, "dodoCustomerId" = $11, "dodoSubscriptionId" = $12,
       "cancelAtPeriodEnd" = $13, "nextPlan" = $14, "outSince" = $15, "lapsedAt" = $16, "endedPlan" = $17, "endedAt" = $18, "updatedAt" = now()
     where "organizationId" = $1`,
    [
      a.organizationId,
      a.plan,
      a.status,
      a.periodStart,
      a.periodEnd,
      a.includedCents,
      a.includedPlan,
      a.includedUsedCents,
      a.creditUsedCents,
      a.settledAt,
      a.dodoCustomerId,
      a.dodoSubscriptionId,
      a.cancelAtPeriodEnd,
      a.nextPlan,
      a.outSince,
      a.lapsedAt,
      a.endedPlan,
      a.endedAt,
    ],
  );
}

async function addUsage(db: Db, orgId: string, cents: number, periodStart: Date) {
  await db.query(
    `insert into cloud_credit (id, "organizationId", "amountCents", kind, "periodStart", "createdAt") values ($1, $2, $3, 'usage', $4, now())`,
    [crypto.randomUUID(), orgId, cents, periodStart],
  );
}

/// Writes down the org's use up to `now`, in whole cents. Call it under
/// `withBilling` before changing anything use is spent against, so what was
/// used before the change is spent as things stood.
export async function settle(db: Db, orgId: string, now = new Date()): Promise<Account> {
  const a = await ensureAccount(db, orgId, now);
  const { creditCents } = await ledger(db, orgId);
  const out = advance(a, creditCents, await runsAfter(db, orgId, a.settledAt), now, true);
  for (const u of out.used) await addUsage(db, orgId, -u.cents, u.periodStart);
  await writeAccount(db, out.account);
  return out.account;
}

/// Writes down every account whose month has ended, so a read never walks
/// more than a month of runs: the sweep's.
export async function settleEnded(now = new Date()) {
  const { rows } = await pool.query<{ organizationId: string }>(`select "organizationId" from cloud_billing where "periodEnd" <= $1`, [now]);
  for (const { organizationId } of rows) {
    await withBilling(organizationId, (db) => settle(db, organizationId, now)).catch((e) => console.error(`cloud billing ${organizationId}: not settled:`, e));
  }
}

export type Balance = {
  /// The account as it stands at the read, use since `settledAt` spent.
  account: Account;
  includedLeftCents: number;
  creditLeftCents: number;
  /// Included time left, then credit: what the org can still spend.
  leftCents: number;
  /// Spent this month, included time and credit.
  spentCents: number;
  /// On Plus or Pro, past due or not.
  paid: boolean;
  /// On Free with the trial's credit only: its awake cap stays the trial's.
  trial: boolean;
  /// Has ever had a paid plan's time or credit: an org that never did has no
  /// Cloud at all, where one that spent it is out of Cloud time.
  funded: boolean;
};

/// The org's balance at `now`, read without writing; null where it has no
/// account, so has never bought anything.
export async function balance(db: Db, orgId: string, now = new Date()): Promise<Balance | null> {
  const a = await readAccount(db, orgId);
  if (!a) return null;
  const [l, runs, trialled] = await Promise.all([
    ledger(db, orgId),
    runsAfter(db, orgId, a.settledAt),
    db.query(`select 1 from cloud_trial where "organizationId" = $1`, [orgId]),
  ]);
  const { account, creditCents } = advance(a, l.creditCents, runs, now);
  const includedLeftCents = Math.max(0, account.includedCents - account.includedUsedCents);
  const creditLeftCents = Math.max(0, creditCents);
  const paid = account.plan !== "free";
  return {
    account,
    includedLeftCents,
    creditLeftCents,
    leftCents: includedLeftCents + creditLeftCents,
    spentCents: account.includedUsedCents + account.creditUsedCents,
    paid,
    trial: !paid && !!trialled.rowCount && !l.bought,
    funded: paid || l.funded || account.includedCents > 0,
  };
}

/// Billing as the machine plane asks it: an org with no plan and no credit,
/// ever, has no standing; one that spent it all stands at zero.
export const ledgerBilling: Billing = {
  async standing(orgId) {
    const b = await balance(pool, orgId);
    if (!b?.funded) return null;
    return { plan: b.account.plan, trial: b.trial, leftCents: b.leftCents };
  },
};

/// Spend warnings this month, which a purchase sends again once it runs low.
export async function resetSpendNotices(db: Db, a: Account) {
  await db.query(`delete from cloud_notice where "organizationId" = $1 and kind in ('low', 'out', 'credit') and key = $2`, [
    a.organizationId,
    a.periodStart.toISOString(),
  ]);
}

export type CreditKind = "pack" | "trial" | "grant";

/// Adds credit once per `sourceId`, the Dodo object that paid for it, after
/// settling, so it never pays for what was used before it came. A purchase
/// stops the 30-day clock and lets the month's warnings come again. Answers
/// whether it was added.
export async function addCredit(db: Db, orgId: string, cents: number, kind: CreditKind, ids: { paymentId?: string; sourceId?: string } = {}, now = new Date()) {
  const a = await settle(db, orgId, now);
  const { rowCount } = await db.query(
    `insert into cloud_credit (id, "organizationId", "amountCents", kind, "paymentId", "sourceId", "createdAt")
     values ($1, $2, $3, $4, $5, $6, now()) on conflict ("sourceId") do nothing`,
    [crypto.randomUUID(), orgId, cents, kind, ids.paymentId ?? null, ids.sourceId ?? null],
  );
  if (!rowCount) return false;
  await purchased(db, a);
  return true;
}

/// After anything bought: the 30-day clock stops, and the warnings can come again.
async function purchased(db: Db, a: Account) {
  await db.query(`update cloud_billing set "outSince" = null where "organizationId" = $1`, [a.organizationId]);
  await resetSpendNotices(db, a);
}

/// Whether `userId` may start the trial for the org: it is on Free, and
/// neither it nor they ever took one.
export async function trialOpen(db: Db, orgId: string, userId: string | null): Promise<boolean> {
  const a = await readAccount(db, orgId);
  if (a && a.plan !== "free") return false;
  const { rowCount } = await db.query(`select 1 from cloud_trial where "organizationId" = $1 or "userId" = $2`, [orgId, userId]);
  return !rowCount;
}

/// The trial's credit, once the card check `paymentId` is paid, where it is
/// still open to the org and the user. The unique columns hold it to one per
/// org and per user even with two orgs' webhooks at once.
export async function grantTrial(db: Db, orgId: string, userId: string | null, paymentId: string, now = new Date()): Promise<boolean> {
  if (!(await trialOpen(db, orgId, userId))) return false;
  const { rowCount } = await db.query(
    `insert into cloud_trial (id, "organizationId", "userId", "paymentId", "createdAt") values ($1, $2, $3, $4, now()) on conflict do nothing`,
    [crypto.randomUUID(), orgId, userId, paymentId],
  );
  if (!rowCount) return false;
  return addCredit(db, orgId, TRIAL_CENTS, "trial", { paymentId, sourceId: paymentId }, now);
}

/// A Dodo subscription as the ledger reads it.
export type Subscription = {
  id: string;
  customerId: string;
  /// Dodo's status: `active`, `on_hold`, `past_due`, `paused`, `pending`,
  /// `cancelled`, `expired` or `failed`.
  status: string;
  /// The plan its product sells, or null for a product that is no plan.
  plan: PlanId | null;
  start: Date;
  end: Date;
  cancelAtPeriodEnd: boolean;
  nextPlan: PlanId | null;
};

const LIVE: Record<string, Account["status"]> = { active: "active", on_hold: "past_due", past_due: "past_due", paused: "past_due" };
const ENDED = new Set(["cancelled", "expired", "failed"]);

/// Writes a subscription, as Dodo has it now, onto the org's account. An
/// ended one moves the org to Free at once, keeping its credit; its month's
/// included time left goes with it. A live one sets the plan, and a month
/// Dodo has been paid for gets the plan's included time, once per plan: an
/// upgrade mid-month gets the new plan's at once. Credit spent this month
/// before that time came is moved back onto it. A second subscription
/// taking over answers the one it replaced, for the caller to cancel.
export async function syncPlan(db: Db, orgId: string, sub: Subscription, now = new Date()): Promise<{ replaced: string | null }> {
  let a = await settle(db, orgId, now);
  const ours = a.dodoSubscriptionId === sub.id;
  if (ENDED.has(sub.status)) {
    if (!ours) return { replaced: null };
    const { to } = month(now);
    a = {
      ...a,
      endedPlan: a.plan === "free" ? a.endedPlan : a.plan,
      endedAt: a.plan === "free" ? a.endedAt : now,
      plan: "free",
      status: "active",
      dodoSubscriptionId: null,
      cancelAtPeriodEnd: false,
      nextPlan: null,
      periodStart: now,
      periodEnd: to,
      includedCents: 0,
      includedPlan: null,
      includedUsedCents: 0,
      creditUsedCents: 0,
      settledAt: now,
    };
    await writeAccount(db, a);
    return { replaced: null };
  }
  const status = LIVE[sub.status];
  if (!status || !sub.plan) return { replaced: null };
  // A second subscription takes over only once it is active; until then the
  // org's own stands.
  if (!ours && a.dodoSubscriptionId && sub.status !== "active") return { replaced: null };
  const replaced = !ours ? a.dodoSubscriptionId : null;
  const bought = a.plan !== sub.plan;
  a = { ...a, plan: sub.plan, status, dodoSubscriptionId: sub.id, cancelAtPeriodEnd: sub.cancelAtPeriodEnd, nextPlan: sub.nextPlan };
  a.dodoCustomerId ??= sub.customerId;
  if (sub.start > a.periodStart) {
    // A new month, from a renewal or a change that restarts the cycle. Use
    // before now is already settled into the month it was in.
    a = { ...a, periodStart: sub.start, periodEnd: sub.end, includedCents: 0, includedPlan: null, includedUsedCents: 0, creditUsedCents: 0 };
    a.settledAt = sub.start > now ? sub.start : now;
  } else if (sub.start.getTime() === a.periodStart.getTime()) {
    a.periodEnd = sub.end;
  }
  // Dodo's month behind ours is a renewal not yet paid: the gap month stands.
  const thisMonth = sub.start.getTime() === a.periodStart.getTime();
  let back = 0;
  if (status === "active" && thisMonth && a.includedPlan !== sub.plan) {
    // A month's first plan brings its whole included time. A change inside a
    // month Dodo keeps (the portal's) is billed for the part of the month
    // left, so it moves included time by that part alone. The Billing page's
    // upgrade restarts Dodo's month instead, and lands in the branch above.
    const full = PLANS[sub.plan].includedCents;
    const span = a.periodEnd.getTime() - a.periodStart.getTime();
    const left = span > 0 ? Math.min(1, Math.max(0, (a.periodEnd.getTime() - now.getTime()) / span)) : 0;
    a.includedCents = a.includedPlan
      ? Math.max(0, Math.round(a.includedCents + (full - PLANS[a.includedPlan].includedCents) * left))
      : full;
    a.includedPlan = sub.plan;
    back = Math.min(a.creditUsedCents, Math.max(0, a.includedCents - a.includedUsedCents));
    a.includedUsedCents += back;
    a.creditUsedCents -= back;
  }
  await writeAccount(db, a);
  if (back > 0) await addUsage(db, orgId, back, a.periodStart);
  if (bought) await purchased(db, a);
  return { replaced };
}

/// Takes back what a refund or dispute of `paymentId` reverses: `share` of
/// what it bought, once per `sourceId`, never more than it bought and never
/// more than is left. A plan's month gives back included time only while it
/// is still the month the payment paid for; credit gives back credit. What
/// is not there to take is let go, so later credit never pays for it.
export async function takeBack(db: Db, orgId: string, paymentId: string, share: number, sourceId: string, now = new Date()) {
  const { rows } = await db.query<{ kind: string; boughtCents: number; takenBackCents: number; paidAt: Date }>(
    `select kind, "boughtCents", "takenBackCents", "paidAt" from cloud_payment where id = $1 and "organizationId" = $2`,
    [paymentId, orgId],
  );
  const p = rows[0];
  if (!p) return 0;
  const done = await db.query(`select 1 from cloud_credit where "sourceId" = $1`, [sourceId]);
  if (done.rowCount) return 0;
  const a = await settle(db, orgId, now);
  const want = Math.min(Math.round(p.boughtCents * Math.min(1, Math.max(0, share))), p.boughtCents - p.takenBackCents);
  if (want <= 0) return 0;
  let taken = 0;
  if (p.kind === "plan") {
    // Paid for this month: a renewal is charged at or just before its start.
    const thisMonth = p.paidAt.getTime() >= a.periodStart.getTime() - 86_400_000 && a.includedPlan !== null;
    taken = thisMonth ? Math.min(want, Math.max(0, a.includedCents - a.includedUsedCents)) : 0;
    if (taken) await db.query(`update cloud_billing set "includedCents" = "includedCents" - $2 where "organizationId" = $1`, [orgId, taken]);
  } else {
    taken = Math.min(want, Math.max(0, (await ledger(db, orgId)).creditCents));
  }
  // A row even for nothing taken, so the same refund is never taken twice.
  await db.query(
    `insert into cloud_credit (id, "organizationId", "amountCents", kind, "paymentId", "sourceId", "createdAt")
     values ($1, $2, $3, 'takeback', $4, $5, now())`,
    [crypto.randomUUID(), orgId, p.kind === "plan" ? 0 : -taken, paymentId, sourceId],
  );
  await db.query(`update cloud_payment set "takenBackCents" = "takenBackCents" + $2 where id = $1`, [paymentId, want]);
  return taken;
}

/// Records what a payment bought, once.
export async function recordPayment(
  db: Db,
  p: {
    id: string;
    orgId: string;
    userId: string | null;
    kind: "plan" | "credit" | "trial";
    plan?: PlanId | null;
    boughtCents: number;
    totalCents: number;
    currency: string;
    paidAt: Date;
  },
) {
  const { rowCount } = await db.query(
    `insert into cloud_payment (id, "organizationId", "userId", kind, plan, "boughtCents", "totalCents", currency, "paidAt", "takenBackCents")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0) on conflict (id) do nothing`,
    [p.id, p.orgId, p.userId, p.kind, p.plan ?? null, p.boughtCents, p.totalCents, p.currency, p.paidAt],
  );
  return !!rowCount;
}


/// Before an org is deleted: the reason it can't be, or null once what Cloud
/// held of it is gone. Refused while it has a paid plan, and while it has
/// anything Cloud keeps a record of (machines, payments, credit), since
/// those outlive the org; one that only opened a checkout loses that.
export async function releaseCloudBilling(orgId: string, name: string): Promise<string | null> {
  return withBilling(orgId, async (db) => {
    const a = await readAccount(db, orgId);
    if (a && a.plan !== "free") return `Cancel ${name}'s Wain Cloud plan before deleting it.`;
    const { rows } = await db.query<{ kept: boolean }>(
      `select exists (select 1 from cloud_machine where "organizationId" = $1)
           or exists (select 1 from cloud_payment where "organizationId" = $1)
           or exists (select 1 from cloud_credit where "organizationId" = $1) as kept`,
      [orgId],
    );
    if (rows[0].kept) return `${name} has Wain Cloud history, so it can't be deleted.`;
    for (const table of ["cloud_checkout", "cloud_billing"]) await db.query(`delete from ${table} where "organizationId" = $1`, [orgId]);
    return null;
  });
}
