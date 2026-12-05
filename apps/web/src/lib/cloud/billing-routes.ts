import { auth } from "@/lib/auth";
import { pool } from "@/lib/db";
import { bearer, userForAppToken } from "@/lib/link";
import { requestOrigin } from "@/lib/origin";
import { cloudOpenTo } from "./access.ts";
import { receipt } from "./billing-page.ts";
import { buy, portal } from "./checkout.ts";
import { error } from "./cloud.ts";
import { type Dodo, DodoError, dodoFromEnv, verifyWebhook } from "./dodo.ts";
import { Refused } from "./refused.ts";
import { planSummary } from "./spend.ts";
import { applyWebhook } from "./webhook.ts";

/// Wain Cloud billing's routes (#255): Dodo's webhook, buying and the portal
/// for the site's Billing page, and the plan summary the apps read.

/// A refusal keeps its status and line; Dodo failing is a 502 the page can
/// say plainly.
async function answer(work: () => Promise<unknown>): Promise<Response> {
  try {
    return Response.json(await work());
  } catch (e) {
    if (e instanceof Refused) return error(e.status, e.code, e.message, e.details);
    if (e instanceof DodoError) {
      console.error(`dodo ${e.status} ${e.code}: ${e.message}`);
      return error(502, "payments_unavailable", "Payments aren't answering. Try again in a minute.");
    }
    throw e;
  }
}

/// Wraps a route the site's Billing page posts to, signed in with the site's
/// own session: 404 where payments aren't set up or Cloud isn't open to the
/// account, 401 signed out. JSON only, which a cross-site form can't send, so
/// a page elsewhere can't buy with the reader's cookie.
function siteRoute(handler: (dodo: Dodo, userId: string, orgId: string, body: unknown, origin: string) => Promise<unknown>) {
  return async (req: Request, ctx: { params: Promise<{ org: string }> }) => {
    const dodo = dodoFromEnv();
    if (!dodo) return new Response(null, { status: 404 });
    if (!req.headers.get("content-type")?.startsWith("application/json")) return error(415, "json_only");
    const session = await auth.api.getSession({ headers: req.headers });
    if (!session) return error(401, "unauthorized");
    if (!cloudOpenTo(session.user.email)) return new Response(null, { status: 404 });
    const { org } = await ctx.params;
    const body = await req.json().catch(() => null);
    return answer(() => handler(dodo, session.user.id, org, body, requestOrigin(req)));
  };
}

/// `{plan} | {credit} | {trial: true}` and `terms`: where to send the buyer.
export const checkoutRoute = siteRoute((dodo, userId, orgId, body, origin) => buy(dodo, userId, orgId, body, origin));

/// Dodo's customer portal for the org's payment method and invoices.
export const portalRoute = siteRoute((dodo, userId, orgId, _body, origin) => portal(dodo, userId, orgId, origin));

/// A receipt's PDF, Dodo's invoice for one of the org's payments, for those
/// who manage it, signed in to the site; 404 where Cloud isn't open to the
/// account.
export async function receiptRoute(req: Request, ctx: { params: Promise<{ org: string; payment: string }> }) {
  const dodo = dodoFromEnv();
  if (!dodo) return new Response(null, { status: 404 });
  const session = await auth.api.getSession({ headers: req.headers });
  if (!session) return error(401, "unauthorized");
  if (!cloudOpenTo(session.user.email)) return new Response(null, { status: 404 });
  const { org, payment } = await ctx.params;
  try {
    const pdf = await receipt(dodo, session.user.id, org, payment);
    return new Response(pdf.body, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="wain-cloud-receipt-${payment.replace(/[^\w-]/g, "")}.pdf"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (e) {
    if (e instanceof Refused) return error(e.status, e.code, e.message);
    if (e instanceof DodoError) {
      console.error(`dodo invoice ${payment} ${e.status}: ${e.message}`);
      return error(502, "payments_unavailable", "Payments aren't answering. Try again in a minute.");
    }
    throw e;
  }
}

/// Settings → Cloud's plan card, for any member, with the app's own sign-in;
/// 404 where Cloud isn't open to the account.
export async function summaryRoute(req: Request, ctx: { params: Promise<{ org: string }> }) {
  const token = bearer(req);
  const user = token ? await userForAppToken(token, pool, req) : null;
  if (!user) return error(401, "unauthorized");
  if (!cloudOpenTo(user.email)) return new Response(null, { status: 404 });
  const { org } = await ctx.params;
  return answer(() => planSummary(user.id, org));
}

/// Dodo's webhooks, checked against `DODO_PAYMENTS_WEBHOOK_KEY` over the raw
/// body before anything is read from it. A failure applying a good one is a
/// 500, which Dodo delivers again, and applying is safe to repeat.
export async function webhookRoute(req: Request) {
  const dodo = dodoFromEnv();
  const secret = process.env.DODO_PAYMENTS_WEBHOOK_KEY;
  if (!dodo || !secret) return new Response(null, { status: 404 });
  const body = await req.text();
  const headers = {
    id: req.headers.get("webhook-id") ?? "",
    timestamp: req.headers.get("webhook-timestamp") ?? "",
    signature: req.headers.get("webhook-signature") ?? "",
  };
  if (!verifyWebhook(secret, headers, body)) return error(401, "bad_signature");
  const event = (() => {
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  })();
  if (typeof event?.type !== "string" || typeof event.data !== "object" || !event.data) return error(400, "invalid_body");
  try {
    return Response.json({ applied: await applyWebhook(dodo, headers.id, event) });
  } catch (e) {
    console.error(`dodo webhook ${event.type} ${headers.id}:`, e);
    return error(500, "failed");
  }
}
