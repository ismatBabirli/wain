import { createHmac } from "node:crypto";
import { createServer } from "node:http";

/// A stand-in for the Dodo Payments calls Wain Cloud billing makes
/// (https://docs.dodopayments.com/api-reference): customers, hosted
/// checkouts, the customer portal, subscriptions and their plan changes,
/// payments and refunds, saved cards and invoice PDFs. It wants the API key
/// on every call, refuses a second refund of a payment as Dodo does, and
/// refuses `refundFailures` refunds first, as Dodo does while its balance is
/// short. `calls` holds every call.
///
/// Dodo's side of a purchase is played by the test: `pay` turns a checkout
/// into the payment Dodo would send, `payLink` makes one with no checkout,
/// and `subscribe` turns a plan's checkout into its subscription.

export const PRODUCTS = { plus: "pdt_plus", pro: "pdt_pro", credit: "pdt_credit", trial: "pdt_trial" };
const PRICES = { pdt_plus: 2000, pdt_pro: 10000, pdt_trial: 100 };

export async function fakeDodo({ key }) {
  const customers = new Map();
  const checkouts = new Map();
  const subscriptions = new Map();
  const payments = new Map();
  const refunds = [];
  /// Saved cards by customer, as Dodo's payment-methods list answers them.
  const cards = new Map();
  const calls = [];
  const state = { refundFailures: 0 };
  let n = 0;
  const next = (prefix) => `${prefix}_${++n}`;

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://x");
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    const send = (status, json) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(json === undefined ? undefined : JSON.stringify(json));
    };
    if (req.headers.authorization !== `Bearer ${key}`) return send(401, { code: "UNAUTHORIZED", message: "bad key" });
    const p = url.pathname;
    let m;
    if (req.method === "POST" && p === "/customers") {
      if (!body?.email || !body?.name) return send(422, { code: "INVALID", message: "name and email" });
      const c = { customer_id: next("cus"), name: body.name, email: body.email, metadata: body.metadata ?? {} };
      customers.set(c.customer_id, c);
      return send(200, c);
    }
    if (req.method === "POST" && p === "/checkouts") {
      if (!body?.product_cart?.length) return send(422, { code: "INVALID", message: "product_cart" });
      if (body.customer?.customer_id && !customers.has(body.customer.customer_id)) return send(404, { code: "NOT_FOUND", message: "customer" });
      const id = next("cks");
      checkouts.set(id, body);
      return send(200, { session_id: id, checkout_url: `https://test.checkout.dodopayments.com/session/${id}` });
    }
    if (req.method === "POST" && (m = p.match(/^\/customers\/([^/]+)\/customer-portal\/session$/))) {
      if (!customers.has(m[1])) return send(404, { code: "NOT_FOUND", message: "customer" });
      return send(200, { link: `https://test.customer.dodopayments.com/${m[1]}?return=${encodeURIComponent(url.searchParams.get("return_url") ?? "")}` });
    }
    if ((m = p.match(/^\/subscriptions\/([^/]+)(\/change-plan(\/scheduled)?)?$/))) {
      const sub = subscriptions.get(m[1]);
      if (!sub) return send(404, { code: "NOT_FOUND", message: "subscription" });
      if (req.method === "GET" && !m[2]) return send(200, sub);
      if (req.method === "PATCH" && !m[2]) {
        if (body.status === "cancelled") Object.assign(sub, { status: "cancelled" });
        if (body.cancel_at_next_billing_date !== undefined) sub.cancel_at_next_billing_date = body.cancel_at_next_billing_date;
        return send(200, sub);
      }
      if (req.method === "DELETE" && m[3]) {
        if (!sub.scheduled_change) return send(404, { code: "NOT_FOUND", message: "No scheduled plan change found" });
        sub.scheduled_change = null;
        return send(204);
      }
      if (req.method === "POST" && m[2] && !m[3]) {
        for (const k of ["product_id", "quantity", "proration_billing_mode"]) if (body[k] === undefined) return send(422, { code: "INVALID", message: k });
        if (sub.scheduled_change && !body.cancel_scheduled_change_plan) return send(409, { code: "PENDING_PLAN_CHANGE_EXISTS", message: "scheduled" });
        if (body.effective_at === "next_billing_date") {
          sub.scheduled_change = { product_id: body.product_id, effective_at: sub.next_billing_date };
          return send(200, { payment_id: null });
        }
        changeNow(sub, body.product_id, body.proration_billing_mode);
        return send(200, { payment_id: null });
      }
    }
    if (req.method === "GET" && (m = p.match(/^\/customers\/([^/]+)\/payment-methods$/))) {
      if (!customers.has(m[1])) return send(404, { code: "NOT_FOUND", message: "customer" });
      return send(200, { items: cards.get(m[1]) ?? [] });
    }
    if (req.method === "GET" && (m = p.match(/^\/invoices\/payments\/([^/]+)$/))) {
      if (!payments.has(m[1])) return send(404, { code: "NOT_FOUND", message: "payment" });
      res.writeHead(200, { "Content-Type": "application/pdf" });
      return res.end(`%PDF-1.4 invoice ${m[1]}`);
    }
    if (req.method === "GET" && (m = p.match(/^\/payments\/([^/]+)$/))) {
      const pay = payments.get(m[1]);
      return pay ? send(200, pay) : send(404, { code: "NOT_FOUND", message: "payment" });
    }
    if (req.method === "POST" && p === "/refunds") {
      const pay = payments.get(body?.payment_id);
      if (!pay) return send(404, { code: "NOT_FOUND", message: "payment" });
      if (pay.refunds.some((r) => r.status === "succeeded")) return send(400, { code: "REFUND_EXCEEDS", message: "already refunded" });
      if (state.refundFailures > 0) {
        state.refundFailures--;
        return send(409, { code: "CONFLICT", message: "Insufficient funds in wallet" });
      }
      const refund = { refund_id: next("ref"), payment_id: pay.payment_id, amount: pay.total_amount, status: "succeeded", is_partial: false };
      pay.refunds.push(refund);
      refunds.push(refund);
      return send(200, refund);
    }
    send(404, { code: "NOT_FOUND", message: `${req.method} ${p}` });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));

  /// A plan change that applies at once, billed as Dodo's docs say each mode
  /// is: `prorated_immediately_keep_cycle` charges the price difference for
  /// the part of the month left and keeps the month; the others restart the
  /// month today, `prorated_immediately` charging the new plan's month less
  /// the old one's unused part. The charge is a payment of its own, as Dodo
  /// makes one off-session after the call.
  function changeNow(sub, productId, mode) {
    const now = new Date();
    const [start, end] = [new Date(sub.previous_billing_date), new Date(sub.next_billing_date)];
    const left = Math.max(0, Math.min(1, (end - now) / (end - start)));
    const [old, price] = [PRICES[sub.product_id], PRICES[productId]];
    let amount;
    if (mode === "prorated_immediately_keep_cycle") amount = Math.round((price - old) * left);
    else {
      amount = mode === "prorated_immediately" ? price - Math.round(old * left) : mode === "difference_immediately" ? price - old : price;
      const next = new Date(now);
      next.setUTCMonth(next.getUTCMonth() + 1);
      Object.assign(sub, { previous_billing_date: now.toISOString(), next_billing_date: next.toISOString() });
    }
    Object.assign(sub, { product_id: productId, scheduled_change: null });
    if (amount <= 0) return;
    const payment = {
      payment_id: next("pay"),
      status: "succeeded",
      total_amount: amount,
      tax: 0,
      currency: "USD",
      created_at: now.toISOString(),
      customer: sub.customer,
      subscription_id: sub.subscription_id,
      checkout_session_id: null,
      metadata: {},
      product_cart: null,
      refunds: [],
    };
    payments.set(payment.payment_id, payment);
  }

  /// The payment Dodo makes when a checkout is paid: its amount (or the
  /// product's price), its customer, the session's id and metadata.
  function pay(sessionId, extra = {}) {
    const c = checkouts.get(sessionId);
    const item = c.product_cart[0];
    const payment = {
      payment_id: next("pay"),
      status: "succeeded",
      total_amount: item.amount ?? PRICES[item.product_id],
      tax: 0,
      currency: "USD",
      created_at: new Date().toISOString(),
      customer: { customer_id: c.customer.customer_id },
      subscription_id: null,
      checkout_session_id: sessionId,
      metadata: c.metadata,
      product_cart: [{ product_id: item.product_id, quantity: 1 }],
      refunds: [],
      ...extra,
    };
    payments.set(payment.payment_id, payment);
    return payment;
  }

  /// A payment made through a Dodo link of its own, outside Wain's checkout:
  /// no session, and whatever amount and metadata the link carried.
  function payLink(productId, { customer_id, ...extra }) {
    const payment = {
      payment_id: next("pay"),
      status: "succeeded",
      total_amount: PRICES[productId],
      tax: 0,
      currency: "USD",
      created_at: new Date().toISOString(),
      customer: { customer_id },
      subscription_id: null,
      checkout_session_id: null,
      metadata: {},
      product_cart: [{ product_id: productId, quantity: 1 }],
      refunds: [],
      ...extra,
    };
    payments.set(payment.payment_id, payment);
    return payment;
  }

  /// The subscription a plan's checkout makes, and its first payment.
  function subscribe(sessionId, { start = new Date(), months = 1 } = {}) {
    const c = checkouts.get(sessionId);
    const end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + months);
    const sub = {
      subscription_id: next("sub"),
      status: "active",
      product_id: c.product_cart[0].product_id,
      customer: { customer_id: c.customer.customer_id },
      previous_billing_date: start.toISOString(),
      next_billing_date: end.toISOString(),
      cancel_at_next_billing_date: false,
      scheduled_change: null,
      metadata: {},
    };
    subscriptions.set(sub.subscription_id, sub);
    return { sub, payment: pay(sessionId, { subscription_id: sub.subscription_id, metadata: {} }) };
  }

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    customers,
    checkouts,
    subscriptions,
    payments,
    refunds,
    cards,
    calls,
    state,
    pay,
    payLink,
    subscribe,
    close: () => new Promise((r) => server.close(r)),
  };
}

/// Standard Webhooks' signature for `body`, as Dodo sends it.
export function signWebhook(secret, id, body, at = Math.floor(Date.now() / 1000)) {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${at}.${body}`).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": String(at), "webhook-signature": `v1,${sig}` };
}
