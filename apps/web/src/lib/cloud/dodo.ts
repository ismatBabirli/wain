import { createHmac, timingSafeEqual } from "node:crypto";
import type { PlanId } from "../plans.ts";
import type { Subscription } from "./ledger.ts";

/// Dodo Payments, Wain Cloud's merchant of record (#255): the calls billing
/// makes, as REST against https://docs.dodopayments.com/api-reference. Test
/// mode unless `DODO_PAYMENTS_ENVIRONMENT` is `live_mode`, so a missing
/// setting can never charge a card. `DODO_PAYMENTS_BASE_URL` points it at a
/// fake in tests.

const HOSTS = { test_mode: "https://test.dodopayments.com", live_mode: "https://live.dodopayments.com" };

export class DodoError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/// A subscription as Dodo answers it: only the fields Wain reads.
export type DodoSubscription = {
  subscription_id: string;
  status: string;
  product_id: string;
  customer: { customer_id: string };
  previous_billing_date: string;
  next_billing_date: string;
  cancel_at_next_billing_date: boolean;
  scheduled_change?: { product_id: string } | null;
};

export type DodoPayment = {
  payment_id: string;
  status?: string | null;
  total_amount: number;
  tax?: number | null;
  currency: string;
  created_at: string;
  customer: { customer_id: string };
  subscription_id?: string | null;
  checkout_session_id?: string | null;
  metadata?: Record<string, unknown> | null;
  product_cart?: { product_id: string; quantity: number }[] | null;
  refunds?: { refund_id: string; status: string }[] | null;
};

/// A saved payment method: only the fields the Billing page shows.
export type DodoPaymentMethod = {
  payment_method_id: string;
  payment_method: string;
  card?: { last4_digits?: string | null; card_network?: string | null; expiry_month?: string | null; expiry_year?: string | null } | null;
};

export type Products = { plus: string; pro: string; credit: string; trial: string };

export type Dodo = ReturnType<typeof dodoClient>;

/// Dodo's product ids for Wain Cloud, one env var each, made in Dodo's
/// dashboard: the Plus and Pro subscriptions, the pay-what-you-want product
/// credit packs are sold through, and the $1 card check.
export function productsFromEnv(): Products | null {
  const env = process.env;
  const p = {
    plus: env.WAIN_CLOUD_PRODUCT_PLUS,
    pro: env.WAIN_CLOUD_PRODUCT_PRO,
    credit: env.WAIN_CLOUD_PRODUCT_CREDIT,
    trial: env.WAIN_CLOUD_PRODUCT_TRIAL,
  };
  return p.plus && p.pro && p.credit && p.trial ? (p as Products) : null;
}

/// Dodo as this deployment has it, or null without its key and products:
/// checkout and the webhook then answer 404.
export function dodoFromEnv() {
  const apiKey = process.env.DODO_PAYMENTS_API_KEY;
  const products = productsFromEnv();
  if (!apiKey || !products) return null;
  const host = process.env.DODO_PAYMENTS_ENVIRONMENT === "live_mode" ? HOSTS.live_mode : HOSTS.test_mode;
  return dodoClient({ apiKey, baseUrl: process.env.DODO_PAYMENTS_BASE_URL || host, products });
}

export function dodoClient({ apiKey, baseUrl, products }: { apiKey: string; baseUrl: string; products: Products }) {
  async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}${path}`, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    }).catch((e: Error) => {
      throw new DodoError(502, "dodo_unreachable", e.message);
    });
    if (res.status === 204) return undefined as T;
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new DodoError(res.status, json?.code ?? `http_${res.status}`, json?.message ?? res.statusText);
    return json as T;
  }

  /// The plan a subscription product sells, or null for any other product.
  const planOf = (productId: string | undefined | null): PlanId | null =>
    productId === products.plus ? "plus" : productId === products.pro ? "pro" : null;

  return {
    products,
    planOf,
    createCustomer: (body: { name: string; email: string; metadata: Record<string, string> }) =>
      api<{ customer_id: string }>("POST", "/customers", body),
    checkout: (body: Record<string, unknown>) => api<{ session_id: string; checkout_url: string | null }>("POST", "/checkouts", body),
    /// A link into Dodo's customer portal, which comes back to `returnUrl`.
    portal: async (customerId: string, returnUrl: string) =>
      (
        await api<{ link: string }>(
          "POST",
          `/customers/${encodeURIComponent(customerId)}/customer-portal/session?${new URLSearchParams({ return_url: returnUrl })}`,
        )
      ).link,
    /// The customer's saved payment methods, the card ones carrying `card`.
    paymentMethods: async (customerId: string) =>
      (await api<{ items: DodoPaymentMethod[] }>("GET", `/customers/${encodeURIComponent(customerId)}/payment-methods`)).items,
    /// A payment's invoice, as Dodo's own PDF.
    invoice: async (paymentId: string): Promise<Response> => {
      const res = await fetch(`${baseUrl.replace(/\/$/, "")}/invoices/payments/${encodeURIComponent(paymentId)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        cache: "no-store",
        signal: AbortSignal.timeout(30_000),
      }).catch((e: Error) => {
        throw new DodoError(502, "dodo_unreachable", e.message);
      });
      if (!res.ok) throw new DodoError(res.status, `http_${res.status}`, res.statusText);
      return res;
    },
    subscription: (id: string) => api<DodoSubscription>("GET", `/subscriptions/${encodeURIComponent(id)}`),
    updateSubscription: (id: string, body: Record<string, unknown>) => api<DodoSubscription>("PATCH", `/subscriptions/${encodeURIComponent(id)}`, body),
    changePlan: (id: string, body: Record<string, unknown>) => api<unknown>("POST", `/subscriptions/${encodeURIComponent(id)}/change-plan`, body),
    cancelScheduledChange: (id: string) => api<void>("DELETE", `/subscriptions/${encodeURIComponent(id)}/change-plan/scheduled`),
    payment: (id: string) => api<DodoPayment>("GET", `/payments/${encodeURIComponent(id)}`),
    refund: (paymentId: string, reason: string) => api<{ refund_id: string; status: string }>("POST", "/refunds", { payment_id: paymentId, reason }),
    /// A subscription as the ledger reads it.
    read: (s: DodoSubscription): Subscription => ({
      id: s.subscription_id,
      customerId: s.customer.customer_id,
      status: s.status,
      plan: planOf(s.product_id),
      start: new Date(s.previous_billing_date),
      end: new Date(s.next_billing_date),
      cancelAtPeriodEnd: !!s.cancel_at_next_billing_date,
      nextPlan: s.scheduled_change ? planOf(s.scheduled_change.product_id) : null,
    }),
  };
}

/// How far a webhook's timestamp may be from now, as Standard Webhooks allows.
const TOLERANCE = 5 * 60;

/// Whether a webhook is Dodo's: Standard Webhooks, an HMAC-SHA256 over
/// `id.timestamp.body` under the endpoint's secret (base64 after `whsec_`),
/// any one of the header's space-separated `v1,<signature>` matching, sent
/// within five minutes of now.
export function verifyWebhook(secret: string, headers: { id: string; timestamp: string; signature: string }, body: string, now = Date.now()): boolean {
  const { id, timestamp, signature } = headers;
  const ts = Number(timestamp);
  if (!id || !/^\d+$/.test(timestamp) || Math.abs(now / 1000 - ts) > TOLERANCE) return false;
  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest();
  return signature.split(" ").some((part) => {
    const [version, sig] = part.split(",", 2);
    if (version !== "v1" || !sig) return false;
    const given = Buffer.from(sig, "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
