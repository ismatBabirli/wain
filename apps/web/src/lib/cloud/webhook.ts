import { capture } from "../capture.ts";
import { pool } from "../db.ts";
import { CREDIT_PACKS, type PlanId, PLANS, TRIAL_CENTS } from "../plans.ts";
import type { Dodo, DodoPayment } from "./dodo.ts";
import { addCredit, type Db, grantTrial, recordPayment, syncPlan, takeBack, withBilling } from "./ledger.ts";
import { claim } from "./spend.ts";

/// Applies Dodo's webhooks to the ledger (#255). Each is applied once: its
/// `webhook-id` is written in the transaction that applies it, under the
/// org's billing lock, so a redelivery, or two events for one org at once,
/// changes nothing twice. A subscription is always read again from Dodo,
/// never taken from the event, since events arrive out of order.

export type Applied = "applied" | "duplicate" | "ignored";

export type WebhookEvent = { type: string; data: Record<string, unknown> };

type Checkout = { organizationId: string; userId: string | null; kind: string; cents: number | null };

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/// The org an event is about, and the checkout that started it: found by our
/// own records first (the checkout, the payment, the subscription, the
/// org's Dodo customer), the checkout's metadata last.
async function orgOf(event: WebhookEvent): Promise<{ orgId: string | null; checkout: Checkout | null }> {
  const d = event.data;
  const session = str(d.checkout_session_id);
  const checkout = session
    ? ((await pool.query<Checkout>(`select "organizationId", "userId", kind, cents from cloud_checkout where id = $1`, [session])).rows[0] ?? null)
    : null;
  if (checkout) return { orgId: checkout.organizationId, checkout };
  const lookups: [string, string | null][] = [
    [`select "organizationId" from cloud_payment where id = $1`, str(d.payment_id)],
    [`select "organizationId" from cloud_billing where "dodoSubscriptionId" = $1`, str(d.subscription_id)],
    [`select "organizationId" from cloud_billing where "dodoCustomerId" = $1`, str((d.customer as { customer_id?: unknown } | undefined)?.customer_id)],
    [`select id as "organizationId" from organization where id = $1`, str((d.metadata as Record<string, unknown> | undefined)?.wain_org)],
  ];
  for (const [sql, value] of lookups) {
    if (!value) continue;
    const { rows } = await pool.query<{ organizationId: string }>(sql, [value]);
    if (rows[0]) return { orgId: rows[0].organizationId, checkout: null };
  }
  return { orgId: null, checkout: null };
}

/// What a one-time payment sold: its checkout's kind, else its metadata's,
/// else its product's.
function kindOf(dodo: Dodo, p: DodoPayment, checkout: Checkout | null): "credit" | "trial" | null {
  const kind = checkout?.kind ?? str(p.metadata?.wain_kind);
  if (kind === "credit" || kind === "trial") return kind;
  const product = p.product_cart?.[0]?.product_id;
  return product === dodo.products.credit ? "credit" : product === dodo.products.trial ? "trial" : null;
}

const isPack = (cents: unknown): cents is number => CREDIT_PACKS.includes(cents as number);

/// Credits a pack by what was paid: the pack's price, never more than what
/// Dodo charged before tax. The pack is the checkout's, else the one its
/// metadata names, else the one whose price was paid exactly. Null where it
/// is none: the credit product takes any amount through a link of Dodo's
/// own, so nothing but a pack is ever credited. Checkout pins dollars; a
/// charge in another currency is credited at the pack's price, and only
/// with our checkout behind it, since a link's metadata can name any pack.
function packCents(p: DodoPayment, checkout: Checkout | null): number | null {
  if (p.currency !== "USD") {
    if (!checkout?.cents) return null;
    console.error(`cloud billing: payment ${p.payment_id} charged ${p.currency}, credited at its pack's price`);
    return checkout.cents;
  }
  const paid = p.total_amount - (p.tax ?? 0);
  const meta = Number(p.metadata?.wain_cents);
  const pack = checkout?.cents || (isPack(meta) ? meta : isPack(paid) ? paid : null);
  return pack ? Math.min(pack, paid) : null;
}

/// The included time a plan payment bought: the plan's month in proportion
/// to what was paid before tax, so a charge for part of a month, or one net
/// of the old plan's unused time, never counts as a whole month when it is
/// refunded.
function planCents(p: DodoPayment, plan: PlanId): number {
  const { priceCents, includedCents } = PLANS[plan];
  if (p.currency !== "USD" || priceCents <= 0) return includedCents;
  return Math.min(includedCents, Math.round((includedCents * Math.max(0, p.total_amount - (p.tax ?? 0))) / priceCents));
}

/// Applies one payment that succeeded, inside the event's transaction. A
/// plan's is read through its subscription; a pack's and the trial's are
/// credited. Answers the subscription a second one replaced, if any.
async function applyPayment(dodo: Dodo, db: Db, orgId: string, p: DodoPayment, checkout: Checkout | null, now: Date) {
  const userId = checkout?.userId ?? str(p.metadata?.wain_user);
  const record = (kind: "plan" | "credit" | "trial", boughtCents: number, plan: PlanId | null = null) =>
    recordPayment(db, {
      id: p.payment_id,
      orgId,
      userId,
      kind,
      plan,
      boughtCents,
      totalCents: p.total_amount,
      currency: p.currency,
      paidAt: new Date(p.created_at),
    });
  if (p.subscription_id) {
    const sub = dodo.read(await dodo.subscription(p.subscription_id));
    const { replaced } = await syncPlan(db, orgId, sub, now);
    if (sub.plan) await record("plan", planCents(p, sub.plan), sub.plan);
    return replaced;
  }
  const kind = kindOf(dodo, p, checkout);
  if (kind === "credit") {
    const cents = packCents(p, checkout);
    if ((await record("credit", cents ?? 0)) && cents === null) {
      console.error(
        `cloud billing: payment ${p.payment_id} for ${orgId} is no credit pack (${p.total_amount} ${p.currency}, tax ${p.tax ?? 0}, minor units): recorded, not credited; refund it by hand`,
      );
    }
    if (cents) await addCredit(db, orgId, cents, "pack", { paymentId: p.payment_id, sourceId: p.payment_id }, now);
  } else if (kind === "trial") {
    const granted = await grantTrial(db, orgId, userId, p.payment_id, now);
    await record("trial", granted ? TRIAL_CENTS : 0);
  }
  return null;
}

const LOST = new Set(["dispute.lost", "dispute.accepted"]);

/// Applies one verified webhook, `id` being its `webhook-id`. The trial's
/// card check is refunded after the transaction, on every delivery until it
/// is: Dodo refunds out of its balance, which a fresh payment may not have
/// reached yet, and a redelivery or the sweep finishes it.
export async function applyWebhook(dodo: Dodo, id: string, event: WebhookEvent, now = new Date()): Promise<Applied> {
  const d = event.data;
  const p = d as unknown as DodoPayment;
  const { orgId, checkout } = await orgOf(event);
  const cardCheck = event.type === "payment.succeeded" && !p.subscription_id && kindOf(dodo, p, checkout) === "trial";

  const apply = async (db: Db): Promise<{ applied: Applied; replaced?: string | null }> => {
    const objectId = str(d.subscription_id) ?? str(d.dispute_id) ?? str(d.refund_id) ?? str(d.payment_id);
    const fresh = await db.query(
      `insert into cloud_billing_event (id, type, "organizationId", "objectId", "receivedAt") values ($1, $2, $3, $4, now()) on conflict (id) do nothing`,
      [id, event.type, orgId, objectId],
    );
    if (!fresh.rowCount) return { applied: "duplicate" };
    if (!orgId) return { applied: "ignored" };
    if (event.type === "payment.succeeded") return { applied: "applied", replaced: await applyPayment(dodo, db, orgId, p, checkout, now) };
    const subscription = str(d.subscription_id);
    if (event.type.startsWith("subscription.") && subscription) {
      return { applied: "applied", ...(await syncPlan(db, orgId, dodo.read(await dodo.subscription(subscription)), now)) };
    }
    const payment = str(d.payment_id);
    if (event.type === "refund.succeeded" && payment && str(d.refund_id)) {
      const { rows } = await db.query<{ kind: string; totalCents: number }>(`select kind, "totalCents" from cloud_payment where id = $1`, [payment]);
      // The trial's card check is refunded by Wain itself, and keeps the trial.
      if (!rows[0] || rows[0].kind === "trial") return { applied: "ignored" };
      const amount = typeof d.amount === "number" ? d.amount : rows[0].totalCents;
      await takeBack(db, orgId, payment, rows[0].totalCents > 0 ? amount / rows[0].totalCents : 1, str(d.refund_id)!, now);
      return { applied: "applied" };
    }
    if (LOST.has(event.type) && payment && str(d.dispute_id)) {
      await takeBack(db, orgId, payment, 1, str(d.dispute_id)!, now);
      return { applied: "applied" };
    }
    return { applied: "ignored" };
  };
  // An event for no org of Wain's is still recorded, so it is never looked at twice.
  const { applied, replaced } = await withBilling(orgId ?? `event:${id}`, apply);
  // Counted first: a Dodo call below that throws gets the event redelivered,
  // and a redelivery is a duplicate, which counts nothing.
  if (applied === "applied" && orgId) await countPurchase(dodo, orgId, event, checkout).catch((e) => console.error(`cloud billing ${orgId}: not counted:`, e));
  if (replaced) await dodo.updateSubscription(replaced, { status: "cancelled" });
  if (cardCheck) await refundCardCheck(dodo, p.payment_id);
  return applied;
}

/// Counts what an applied event bought, once per event: a plan when its
/// subscription first turns active, a credit pack by its size, the trial.
/// No amount tied to anyone, no org.
async function countPurchase(dodo: Dodo, orgId: string, event: WebhookEvent, checkout: Checkout | null) {
  const d = event.data;
  if (event.type === "subscription.active") {
    void capture("cloud_bought", { kind: "plan", plan: dodo.planOf(str(d.product_id)) ?? undefined }, new Headers());
    return countWonBack(orgId);
  }
  const p = d as unknown as DodoPayment;
  if (event.type !== "payment.succeeded" || p.subscription_id) return;
  const kind = kindOf(dodo, p, checkout);
  if (kind === "trial") void capture("cloud_bought", { kind }, new Headers());
  if (kind === "credit") {
    const pack = checkout?.cents || Number(p.metadata?.wain_cents);
    void capture("cloud_bought", { kind, pack: isPack(pack) ? String(pack) : "other" }, new Headers());
    return countWonBack(orgId);
  }
}

/// Counts an org buying a plan or credit after a deletion warning, once per
/// warning: the newest one sent in the last 30 days.
async function countWonBack(orgId: string) {
  const { rows } = await pool.query<{ kind: string; key: string }>(
    `select kind, key from cloud_notice where "organizationId" = $1 and kind in ('lapse7', 'lapse1') and "sentAt" > now() - interval '30 days' order by "sentAt" desc limit 1`,
    [orgId],
  );
  const w = rows[0];
  if (w && (await claim(pool, orgId, "won_back", w.key))) void capture("cloud_bought_after_warning", { warning: w.kind }, new Headers());
}

/// Refunds the trial's $1 card check, unless it was refunded already.
export async function refundCardCheck(dodo: Dodo, paymentId: string) {
  const p = await dodo.payment(paymentId);
  if (!(p.refunds ?? []).some((r) => r.status !== "failed")) await dodo.refund(paymentId, "Wain Cloud trial card check");
  await pool.query(`update cloud_trial set "refundedAt" = now() where "paymentId" = $1 and "refundedAt" is null`, [paymentId]);
}

/// Card checks whose refund Dodo refused, tried again: the sweep's.
export async function refundCardChecks(dodo: Dodo) {
  const { rows } = await pool.query<{ paymentId: string }>(
    `select "paymentId" from cloud_trial where "refundedAt" is null and "createdAt" < now() - interval '5 minutes'`,
  );
  for (const { paymentId } of rows) await refundCardCheck(dodo, paymentId).catch((e) => console.error(`cloud trial ${paymentId}: not refunded:`, e));
}
