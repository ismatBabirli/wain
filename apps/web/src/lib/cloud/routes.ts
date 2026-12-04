import { after } from "next/server";
import { pool } from "@/lib/db";
import { userForAppToken } from "@/lib/link";
import { requestOrigin } from "@/lib/origin";
import { resyncEnded } from "./checkout.ts";
import { answer, bearer, type Cloud, error, heartbeat, machineRoute, PLAN, same, sweep } from "./cloud.ts";
import { dodoFromEnv } from "./dodo.ts";
import { githubToken, grantKey } from "./github.ts";
import { appConfigured } from "./github-app.ts";
import { instaboxProvider } from "./instabox.ts";
import { lapse } from "./lapse.ts";
import { ledgerBilling, settleEnded } from "./ledger.ts";
import { deleteMachine, listMachines, resumeMachine, startMachine, wakeFunded } from "./machines.ts";
import { spendNotices } from "./spend.ts";
import { refundCardChecks } from "./webhook.ts";

/// Wain Cloud as this deployment has it, or null without `INSTABOX_API_KEY`,
/// `WAIN_CLOUD_SECRET` and the Wain GitHub App, which is how a repo's org is
/// found and its machine reaches it: every route then answers 404. Env is
/// read per request, so nothing is kept from build time.
export function cloudFromEnv(): Cloud | null {
  const apiKey = process.env.INSTABOX_API_KEY;
  const secret = process.env.WAIN_CLOUD_SECRET;
  if (!apiKey || !secret || !appConfigured()) return null;
  const provider = instaboxProvider({ apiKey, apiUrl: process.env.INSTABOX_API_URL, plan: PLAN, background: after });
  return { provider, secret, billing: ledgerBilling };
}

/// Wraps a route the signed-in app calls with its own `app_session`
/// credential: 404 where Cloud isn't set up, 401 signed out, and a refusal
/// turned into its answer.
function userRoute<P>(handler: (req: Request, cloud: Cloud, userId: string, params: P) => Promise<unknown>) {
  return async (req: Request, ctx: { params: Promise<P> }) => {
    const cloud = cloudFromEnv();
    if (!cloud) return new Response(null, { status: 404 });
    const token = bearer(req);
    const user = token ? await userForAppToken(token, pool, req) : null;
    if (!user) return error(401, "unauthorized");
    const params = (await ctx?.params) ?? ({} as P);
    return answer(cloud.provider.name, async () => Response.json(await handler(req, cloud, user.id, params)));
  };
}

/// The signed-in user's Cloud machines, each with its own serve token.
export const listRoute = userRoute((_req, cloud, userId) => listMachines(cloud, userId));

/// A new machine for one task: `{repo, org?, size?, task?}`.
export const startRoute = userRoute(async (req, cloud, userId) =>
  startMachine(cloud, userId, requestOrigin(req), await req.json().catch(() => null)),
);

export const resumeRoute = userRoute<{ id: string }>((req, cloud, userId, { id }) => resumeMachine(cloud, userId, id, requestOrigin(req)));

export const deleteRoute = userRoute<{ id: string }>((_req, cloud, userId, { id }) => deleteMachine(cloud, userId, id));

export const heartbeatRoute = machineRoute(cloudFromEnv, heartbeat);

/// A machine trades its GitHub grant for an hour's token on its one repo
/// (#254), only while the machine made with the grant's nonce as its tag is
/// starting or running: a paused, saved or deleted task's grant buys nothing.
export async function githubTokenRoute(req: Request) {
  const cloud = cloudFromEnv();
  if (!cloud) return new Response(null, { status: 404 });
  const alive = async (nonce: string) => {
    const m = await cloud.provider.tagged(nonce);
    return m?.state === "starting" || m?.state === "running";
  };
  return answer(cloud.provider.name, () => githubToken(req, { key: grantKey(cloud.secret), alive }));
}

/// Wraps a scheduled job, called with `CRON_SECRET` as its bearer (Coolify's
/// scheduled tasks, through `scripts/cloud-cron.mjs`): 404 where Cloud or the
/// secret isn't set up, 401 for another bearer, 204 once done.
function cronRoute(job: (cloud: Cloud, req: Request) => Promise<void>) {
  return async (req: Request) => {
    const cloud = cloudFromEnv();
    const secret = process.env.CRON_SECRET;
    if (!cloud || !secret) return new Response(null, { status: 404 });
    if (!same(bearer(req), secret)) return error(401, "unauthorized");
    return answer(cloud.provider.name, async () => {
      await job(cloud, req);
      return new Response(null, { status: 204 });
    });
  };
}

/// Every ten minutes: every user's machines brought in line, tasks idle a
/// day saved, and billing kept up: months ended written down, a renewal
/// whose webhook was lost read again, card checks refunded, and the 30-day
/// clock of orgs with no plan or credit moved on.
export const sweepRoute = cronRoute(async (cloud) => {
  await sweep(cloud);
  const dodo = dodoFromEnv();
  if (dodo) {
    await resyncEnded(dodo);
    await refundCardChecks(dodo);
  }
  await settleEnded();
  await lapse(cloud);
});

/// Every minute: machines cut off mid-turn for no credit woken once their
/// org can pay, and spend warnings sent.
export const wakeRoute = cronRoute(async (cloud, req) => {
  await wakeFunded(cloud, requestOrigin(req));
  await spendNotices();
});
