import { pool } from "../db.ts";
import { PLANS, type PlanId } from "../plans.ts";
import { managed } from "./checkout.ts";
import { type Dodo, dodoFromEnv } from "./dodo.ts";
import { month, readAccount } from "./ledger.ts";
import { sizeSpend } from "./meter.ts";
import { Refused } from "./refused.ts";
import { day, leftLine, money, planSummary, price } from "./spend.ts";
import { CLOUD_TERMS } from "./terms.ts";

/// What the site's Billing page (#255) reads for one org, beyond Settings →
/// Cloud's plan summary: this month's spend by size, and for those who
/// manage the org, its receipts, its card, and whether the reader has
/// accepted the current Cloud terms.

/// "December".
const monthName = (d: Date) => d.toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });

export type Receipt = { id: string; date: string; label: string; amount: string };

/// A payment's line on the Billing page.
export function receiptLabel(kind: string, plan: string | null, paidAt: Date) {
  if (kind === "plan") return `${plan && Object.hasOwn(PLANS, plan) ? PLANS[plan as PlanId].name : "Plan"}, ${monthName(paidAt)}`;
  return kind === "trial" ? "Trial card check, refunded" : "Credit";
}

/// What Dodo charged, said in its own currency: dollars as everywhere else.
const charged = (cents: number, currency: string) => (currency === "USD" ? money(cents) : `${(cents / 100).toFixed(2)} ${currency}`);

/// "Visa ····4242" and "08/28" off Dodo's newest card, or null without one.
async function cardOf(dodo: Dodo, customerId: string) {
  const methods = await dodo.paymentMethods(customerId).catch((e) => {
    console.error(`cloud billing: payment methods of ${customerId} not read:`, e);
    return [];
  });
  const card = methods.find((m) => m.card?.last4_digits)?.card;
  if (!card) return null;
  const network = card.card_network ? card.card_network.charAt(0).toUpperCase() + card.card_network.slice(1).toLowerCase() : "Card";
  const expires = card.expiry_month && card.expiry_year ? `${card.expiry_month.padStart(2, "0")}/${card.expiry_year.slice(-2)}` : null;
  return { label: `${network} ····${card.last4_digits}`, expires };
}

export async function billingPage(userId: string, orgId: string, dodo: Dodo | null = dodoFromEnv(), now = new Date()) {
  const summary = await planSummary(userId, orgId, now);
  const calendar = month(now).from;
  const from = summary.period ? new Date(summary.period.start) : calendar;
  const sizes = (await sizeSpend(orgId, from, now, now.getTime())).filter((s) => s.cents >= 0.5);
  const spentCents = sizes.reduce((sum, s) => sum + Math.round(s.cents), 0);
  const base = {
    summary,
    month: {
      // A paid plan's month is Dodo's, which can start on any day.
      title: `${day(from) === day(calendar) ? monthName(now) : `Since ${day(from)}`}: ${money(spentCents)}`,
      sizes: sizes.map((s) => ({ name: s.name, hours: `${Math.round(s.seconds / 3600).toLocaleString("en-US")} h`, cost: money(Math.round(s.cents)) })),
      spent: spentCents > 0,
    },
    terms: CLOUD_TERMS,
    payments: !!dodo,
  };
  if (!summary.manage) return { ...base, termsAccepted: false, receipts: [] as Receipt[], card: null };
  const [accepted, payments, account] = await Promise.all([
    pool.query(`select 1 from cloud_checkout where "organizationId" = $1 and "userId" = $2 and terms = $3 limit 1`, [orgId, userId, CLOUD_TERMS]),
    pool.query<{ id: string; kind: string; plan: string | null; totalCents: number; currency: string; paidAt: Date }>(
      `select id, kind, plan, "totalCents", currency, "paidAt" from cloud_payment where "organizationId" = $1 order by "paidAt" desc limit 12`,
      [orgId],
    ),
    readAccount(pool, orgId),
  ]);
  return {
    ...base,
    termsAccepted: !!accepted.rowCount,
    receipts: payments.rows.map((p) => ({
      id: p.id,
      date: p.paidAt.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }),
      label: receiptLabel(p.kind, p.plan, p.paidAt),
      amount: charged(p.totalCents, p.currency),
    })),
    card: dodo && account?.dodoCustomerId ? await cardOf(dodo, account.dodoCustomerId) : null,
  };
}

/// Dodo's invoice PDF for one of the org's own payments, for those who
/// manage it: Refused for anyone else, or another org's payment.
export async function receipt(dodo: Dodo, userId: string, orgId: string, paymentId: string): Promise<Response> {
  await managed(userId, orgId);
  const { rowCount } = await pool.query(`select 1 from cloud_payment where id = $1 and "organizationId" = $2`, [paymentId, orgId]);
  if (!rowCount) throw new Refused(404, "not_found", "No such receipt.");
  return dodo.invoice(paymentId);
}

export type Bought =
  | { kind: "plan"; heading: string; detail: string }
  | { kind: "credit" | "trial"; heading: string; detail: string }
  | { kind: "pending" }
  | { kind: "failed" };

const FAILED = new Set(["failed", "cancelled", "expired"]);

/// What a buyer coming back from Dodo's checkout bought, by the ids Dodo
/// adds to the return URL, once its webhook has landed: `pending` until it
/// has. Only what the org itself bought is ever named.
export async function bought(userId: string, orgId: string, q: { payment_id?: string; subscription_id?: string; status?: string }): Promise<Bought> {
  if (q.status && FAILED.has(q.status)) return { kind: "failed" };
  const s = await planSummary(userId, orgId);
  const org = s.organization.name;
  if (q.subscription_id) {
    const a = await readAccount(pool, orgId);
    if (a?.dodoSubscriptionId !== q.subscription_id || a.plan === "free") return { kind: "pending" };
    const plan = PLANS[a.plan];
    const when = s.renewsAt ? ` · Renews ${day(new Date(s.renewsAt))}` : s.endsAt ? ` · Ends ${day(new Date(s.endsAt))}` : "";
    return { kind: "plan", heading: `${plan.name} is active for ${org}.`, detail: `${plan.name} · ${price(plan.priceCents)} a month, plus tax${when}` };
  }
  if (!q.payment_id) return { kind: "pending" };
  const { rows } = await pool.query<{ kind: string; boughtCents: number }>(
    `select kind, "boughtCents" from cloud_payment where id = $1 and "organizationId" = $2`,
    [q.payment_id, orgId],
  );
  const p = rows[0];
  if (!p) return { kind: "pending" };
  const detail = leftLine(s.leftCents);
  if (p.kind === "trial") {
    // Granted nothing: the org or the buyer had the trial already.
    const heading = p.boughtCents > 0 ? `Trial started: ${price(p.boughtCents)} added. Your $1 is refunded.` : `${org} or you had the trial already. Your $1 is refunded.`;
    return { kind: "trial", heading, detail };
  }
  if (p.kind === "credit") return { kind: "credit", heading: `${price(p.boughtCents)} credit added to ${org}.`, detail };
  return { kind: "pending" };
}
