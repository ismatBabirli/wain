import { capture } from "../capture.ts";
import { pool } from "../db.ts";
import { CREDIT_PACKS, PLANS, planById, type PlanId } from "../plans.ts";
import type { Dodo } from "./dodo.ts";
import { ensureAccount, readAccount, syncPlan, trialOpen, withBilling } from "./ledger.ts";
import { Refused } from "./refused.ts";

/// Buying Wain Cloud (#255), on wainhq.com only and only by an org's owners
/// and admins: a plan, a credit pack or the trial through Dodo's hosted
/// checkout, a plan change in place once the org has a subscription, and
/// Dodo's customer portal for cards and invoices. What a checkout bought
/// reaches the ledger by webhook (`webhook.ts`).

/// The version of the Cloud terms a buyer accepts to start a checkout,
/// recorded on each one. Moves when the published terms change.
export const CLOUD_TERMS = "2026-12-04";

/// The org's Billing page on the site, where checkout and the portal return.
export const billingPath = (slug: string) => `/app/${slug}/billing`;

export type Purchase = { kind: "plan"; plan: PlanId } | { kind: "credit"; cents: number } | { kind: "trial" };

type Org = { id: string; name: string; slug: string };

/// `{plan}`, `{credit}` (a pack, in cents) or `{trial: true}`.
export function readPurchase(body: unknown): Purchase {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.plan !== undefined) {
    const plan = planById(b.plan);
    if (!plan) throw new Refused(400, "invalid_plan", "That isn't a Wain Cloud plan.");
    return { kind: "plan", plan: plan.id };
  }
  if (b.credit !== undefined) {
    if (!CREDIT_PACKS.includes(b.credit as number)) throw new Refused(400, "invalid_pack", "That isn't a credit pack.");
    return { kind: "credit", cents: b.credit as number };
  }
  if (b.trial === true) return { kind: "trial" };
  throw new Refused(400, "invalid_purchase", "Pick a plan, a credit pack or the trial.");
}

/// The org, where `userId` owns or administers it: a member who doesn't is
/// told who can, anyone else that it doesn't exist.
export async function managed(userId: string, orgId: string): Promise<Org> {
  const { rows } = await pool.query<Org & { role: string }>(
    `select o.id, o.name, o.slug, m.role from member m join organization o on o.id = m."organizationId" where m."userId" = $1 and o.id = $2`,
    [userId, orgId],
  );
  const org = rows[0];
  if (!org) throw new Refused(404, "not_found", "No such organization.");
  if (!org.role.split(",").some((r) => r.trim() === "owner" || r.trim() === "admin")) {
    throw new Refused(403, "not_manager", `Ask an admin of ${org.name} to change the plan.`);
  }
  return org;
}

/// Reads the subscription from Dodo and writes it onto the org's account,
/// under its lock: never an event's own copy, since events arrive out of
/// order. A second subscription that took over has the first cancelled, or
/// it would bill for a plan the org no longer reads.
export async function syncSubscription(dodo: Dodo, orgId: string, subscriptionId: string) {
  const { replaced } = await withBilling(orgId, async (db) => syncPlan(db, orgId, dodo.read(await dodo.subscription(subscriptionId))));
  if (replaced) await dodo.updateSubscription(replaced, { status: "cancelled" });
}

/// Paid orgs whose month ended with no renewal heard, read again from Dodo
/// in case a webhook was lost: the sweep's.
export async function resyncEnded(dodo: Dodo, now = new Date()) {
  const { rows } = await pool.query<{ organizationId: string; dodoSubscriptionId: string }>(
    `select "organizationId", "dodoSubscriptionId" from cloud_billing
      where "dodoSubscriptionId" is not null and ("periodEnd" < $1 or ("includedPlan" is null and "periodStart" < $1))`,
    [new Date(now.getTime() - 3_600_000)],
  );
  for (const r of rows) {
    await syncSubscription(dodo, r.organizationId, r.dodoSubscriptionId).catch((e) => console.error(`cloud billing ${r.organizationId}: not resynced:`, e));
  }
}

const LIVE = new Set(["active", "on_hold", "past_due", "paused"]);

/// Moves an org that has a subscription to `target`: an upgrade at once,
/// its included time there straight away, which restarts Dodo's billing
/// month and charges the new plan's month less the old plan's unused time; a
/// downgrade or Free at the end of the paid month. Picking the plan it is on
/// undoes either. Answers false where the org has no live subscription, so a
/// paid plan needs a checkout.
async function changePlan(dodo: Dodo, org: Org, target: PlanId): Promise<boolean> {
  const id = (await readAccount(pool, org.id))?.dodoSubscriptionId;
  const sub = id ? await dodo.subscription(id) : null;
  if (!id || !sub || !LIVE.has(sub.status)) return target === "free";
  const current = dodo.planOf(sub.product_id) ?? "free";
  const undoCancel = () => (sub.cancel_at_next_billing_date ? dodo.updateSubscription(id, { cancel_at_next_billing_date: false }) : null);
  if (target === "free") {
    if (sub.scheduled_change) await dodo.cancelScheduledChange(id);
    if (!sub.cancel_at_next_billing_date) await dodo.updateSubscription(id, { cancel_at_next_billing_date: true });
  } else if (target === current) {
    if (sub.scheduled_change) await dodo.cancelScheduledChange(id);
    await undoCancel();
  } else {
    await undoCancel();
    const upgrade = PLANS[target].priceCents > PLANS[current].priceCents;
    await dodo.changePlan(id, {
      product_id: dodo.products[target],
      quantity: 1,
      cancel_scheduled_change_plan: !!sub.scheduled_change,
      ...(upgrade
        ? { proration_billing_mode: "prorated_immediately", effective_at: "immediately", on_payment_failure: "prevent_change" }
        : // The new plan's full price at the renewal, in place of the old one's.
          { proration_billing_mode: "full_immediately", effective_at: "next_billing_date" }),
    });
  }
  await syncSubscription(dodo, org.id, id);
  void capture("cloud_plan_changed", { from: current, to: target }, new Headers());
  return true;
}

/// The org's Dodo customer, made under its lock the first time it buys
/// anything, so two first checkouts at once make one. One per org, so its
/// portal shows that org's invoices alone.
async function customerFor(dodo: Dodo, org: Org, email: string): Promise<string> {
  return withBilling(org.id, async (db) => {
    const a = await ensureAccount(db, org.id);
    if (a.dodoCustomerId) return a.dodoCustomerId;
    const { customer_id } = await dodo.createCustomer({ name: org.name, email, metadata: { wain_org: org.id } });
    await db.query(`update cloud_billing set "dodoCustomerId" = $2, "updatedAt" = now() where "organizationId" = $1`, [org.id, customer_id]);
    return customer_id;
  });
}

/// What Buy does on the Billing page: answers the URL to send the buyer to,
/// Dodo's checkout or straight back to the page where nothing needs paying
/// now. `terms` must be the Cloud terms' current version.
export async function buy(dodo: Dodo, userId: string, orgId: string, body: unknown, origin: string): Promise<{ url: string }> {
  const org = await managed(userId, orgId);
  const purchase = readPurchase(body);
  if ((body as { terms?: unknown }).terms !== CLOUD_TERMS) {
    throw new Refused(400, "terms_not_accepted", "Accept the Wain Cloud terms to buy.");
  }
  const back = new URL(billingPath(org.slug), origin).toString();
  if (purchase.kind === "plan" && (await changePlan(dodo, org, purchase.plan))) return { url: back };
  if (purchase.kind === "trial" && !(await trialOpen(pool, org.id, userId))) {
    throw new Refused(409, "trial_used", `The Cloud trial is once per organization and once per person, and ${org.name} or you have had it.`);
  }
  const { rows } = await pool.query<{ email: string }>(`select email from "user" where id = $1`, [userId]);
  const customer = await customerFor(dodo, org, rows[0].email);
  const product =
    purchase.kind === "plan" ? dodo.products[purchase.plan as "plus" | "pro"] : purchase.kind === "credit" ? dodo.products.credit : dodo.products.trial;
  const session = await dodo.checkout({
    product_cart: [{ product_id: product, quantity: 1, ...(purchase.kind === "credit" && { amount: purchase.cents }) }],
    customer: { customer_id: customer },
    // The return page, which says what was bought; Dodo adds the payment's
    // or subscription's id and status.
    return_url: `${back}/done`,
    // Plans and packs are priced in dollars, and the ledger credits dollars.
    billing_currency: "USD",
    metadata: {
      wain_org: org.id,
      wain_user: userId,
      wain_kind: purchase.kind,
      ...(purchase.kind === "plan" && { wain_plan: purchase.plan }),
      ...(purchase.kind === "credit" && { wain_cents: String(purchase.cents) }),
    },
  });
  if (!session.checkout_url) throw new Error(`Dodo answered checkout ${session.session_id} with no URL`);
  void capture(
    "cloud_checkout_started",
    { kind: purchase.kind, ...(purchase.kind === "plan" && { plan: purchase.plan }), ...(purchase.kind === "credit" && { pack: String(purchase.cents) }) },
    new Headers(),
  );
  await pool.query(
    `insert into cloud_checkout (id, "organizationId", "userId", kind, plan, cents, terms, "createdAt") values ($1, $2, $3, $4, $5, $6, $7, now())`,
    [
      session.session_id,
      org.id,
      userId,
      purchase.kind,
      purchase.kind === "plan" ? purchase.plan : null,
      purchase.kind === "credit" ? purchase.cents : null,
      CLOUD_TERMS,
    ],
  );
  return { url: session.checkout_url };
}

/// Dodo's customer portal for the org's payment method and invoices.
export async function portal(dodo: Dodo, userId: string, orgId: string, origin: string): Promise<{ url: string }> {
  const org = await managed(userId, orgId);
  const customer = (await readAccount(pool, org.id))?.dodoCustomerId;
  if (!customer) throw new Refused(404, "no_billing", `${org.name} hasn't bought anything on Wain Cloud yet.`);
  return { url: await dodo.portal(customer, new URL(billingPath(org.slug), origin).toString()) };
}
