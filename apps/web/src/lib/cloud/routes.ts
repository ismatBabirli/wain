import { after } from "next/server";
import { pool } from "@/lib/db";
import { userForAppToken } from "@/lib/link";
import { requestOrigin } from "@/lib/origin";
import { cloudOpenTo } from "./access.ts";
import { countKeySignIn, listAccounts, machineKeys, removeKey, saveKey, setWay, signInReport } from "./accounts.ts";
import { resyncEnded } from "./checkout.ts";
import { answer, bearer, type Cloud, error, heartbeat, machineRoute, PLAN, routineDue, same, sweep } from "./cloud.ts";
import { dodoFromEnv } from "./dodo.ts";
import { githubToken, grantKey, isSlug, mintForRepo } from "./github.ts";
import { appConfigured } from "./github-app.ts";
import { instaboxProvider } from "./instabox.ts";
import { lapse } from "./lapse.ts";
import { ledgerBilling, settleEnded } from "./ledger.ts";
import {
  deleteMachine,
  dropBotTask,
  listMachines,
  orgBots,
  resizeMachine,
  resumeMachine,
  retireMachine,
  setBotSize,
  startMachine,
  wakeBotTask,
  wakeDue,
  wakeFunded,
} from "./machines.ts";
import { spendNotices } from "./spend.ts";
import { vaultFrom } from "./vault.ts";
import { refundCardChecks } from "./webhook.ts";

/// Wain Cloud as this deployment has it, or null without `INSTABOX_API_KEY`,
/// `WAIN_CLOUD_SECRET`, `WAIN_VAULT_KEY` (which seals users' API keys) and the
/// Wain GitHub App, which is how a repo's org is found and its machine
/// reaches it: every route then answers 404. Env is read per request, so
/// nothing is kept from build time.
export function cloudFromEnv(): Cloud | null {
  const apiKey = process.env.INSTABOX_API_KEY;
  const secret = process.env.WAIN_CLOUD_SECRET;
  const vault = vaultFrom(process.env.WAIN_VAULT_KEY, process.env.WAIN_VAULT_OLD_KEYS);
  if (!apiKey || !secret || !vault || !appConfigured()) return null;
  const provider = instaboxProvider({ apiKey, apiUrl: process.env.INSTABOX_API_URL, plan: PLAN, background: after });
  return { provider, secret, billing: ledgerBilling, vault };
}

/// Wraps a route the signed-in app calls with its own `app_session`
/// credential: 404 where Cloud isn't set up or isn't open to the account,
/// 401 signed out, and a refusal turned into its answer.
function userRoute<P>(handler: (req: Request, cloud: Cloud, userId: string, params: P) => Promise<unknown>) {
  return async (req: Request, ctx: { params: Promise<P> }) => {
    const cloud = cloudFromEnv();
    if (!cloud) return new Response(null, { status: 404 });
    const token = bearer(req);
    const user = token ? await userForAppToken(token, pool, req) : null;
    if (!user) return error(401, "unauthorized");
    if (!cloudOpenTo(user.email)) return new Response(null, { status: 404 });
    const params = (await ctx?.params) ?? ({} as P);
    return answer(cloud.provider.name, async () => Response.json(await handler(req, cloud, user.id, params)));
  };
}

/// The signed-in user's Cloud machines, each with its own serve token.
export const listRoute = userRoute((_req, cloud, userId) => listMachines(cloud, userId));

/// A new machine: `{repo, org?, size?, task?, agent?}` for one task, or
/// `{kind: "bot", name, …}` for a bot's own (#258). Its answer's `signIn`
/// says how `agent` signs in there.
export const startRoute = userRoute(async (req, cloud, userId) => {
  const started = await startMachine(cloud, userId, requestOrigin(req), await req.json().catch(() => null), undefined, req.headers);
  countKeySignIn(started.signIn, req.headers);
  return started;
});

export const resumeRoute = userRoute<{ id: string }>((req, cloud, userId, { id }) => resumeMachine(cloud, userId, id, requestOrigin(req)));

/// `{size, restart?}`: a bot's machine restarted at another size.
export const resizeRoute = userRoute<{ id: string }>(async (req, cloud, userId, { id }) =>
  resizeMachine(cloud, userId, id, await req.json().catch(() => null), req.headers),
);

export const deleteRoute = userRoute<{ id: string }>((req, cloud, userId, { id }) => deleteMachine(cloud, userId, id, req.headers));

/// Settings → Cloud → Bots for one org (#258).
export const botsRoute = userRoute<{ org: string }>((_req, cloud, userId, { org }) => orgBots(cloud, userId, org));

/// `{defaultSize}`: the org's size for new bots on Cloud.
export const botSizeRoute = userRoute<{ org: string }>(async (req, cloud, userId, { org }) =>
  setBotSize(cloud, userId, org, await req.json().catch(() => null)),
);

export const heartbeatRoute = machineRoute(cloudFromEnv, heartbeat);

/// A bot's machine asks whether a routine it finds late was skipped while
/// it slept (#258).
export const routineRoute = machineRoute(cloudFromEnv, routineDue);

/// A bot's machine starts a task on a new Cloud machine of its own org,
/// billed as a task, for the bot's starter: `{sandbox, repo, size?, task?, agent?}`.
export const botTaskRoute = machineRoute(cloudFromEnv, async (cloud, row, body, req) => {
  if (row.kind !== "bot" || row.state !== "awake" || !row.userId) return error(403, "not_a_bot");
  const task = { repo: body.repo, size: body.size, task: body.task, agent: body.agent };
  return Response.json(await startMachine(cloud, row.userId, requestOrigin(req), task, row));
});

/// `{sandbox, id}`: a bot's machine wakes a task's machine it started.
export const botWakeRoute = machineRoute(cloudFromEnv, async (cloud, row, body, req) =>
  Response.json(await wakeBotTask(cloud, row, body.id, requestOrigin(req))),
);

/// `{sandbox, id}`: a bot's machine deletes a task's machine it started.
export const botDropRoute = machineRoute(cloudFromEnv, async (cloud, row, body) => {
  await dropBotTask(cloud, row, body.id);
  return new Response(null, { status: 204 });
});

/// A bot's machine whose bot was deleted on it deletes itself (#258).
export const retireRoute = machineRoute(cloudFromEnv, async (cloud, row) => {
  await retireMachine(cloud, row);
  return new Response(null, { status: 204 });
});

/// `{sandbox, repo}`: an hour's token on one repo for a bot's own machine.
export const repoTokenRoute = machineRoute(cloudFromEnv, async (_cloud, row, body) => {
  if (row.kind !== "bot") return error(403, "not_a_bot");
  if (!isSlug(body.repo)) return error(400, "invalid_repo", "That isn't a GitHub repo.");
  return Response.json(await mintForRepo(row, body.repo), { headers: { "cache-control": "no-store" } });
});

/// The user's own accounts for Cloud's agents (#257): each provider's key by
/// its last four, and which way their Cloud tasks sign in.
export const accountsRoute = userRoute((_req, _cloud, userId) => listAccounts(userId));

/// `{key}`: adds or replaces the user's key for one provider, sealed.
export const saveKeyRoute = userRoute<{ provider: string }>(async (req, cloud, userId, { provider }) =>
  saveKey(cloud.vault, userId, provider, await req.json().catch(() => null), req.headers),
);

/// `{way}`: `key` or `machine`, for one provider's agent.
export const setWayRoute = userRoute<{ provider: string }>(async (req, _cloud, userId, { provider }) =>
  setWay(userId, provider, await req.json().catch(() => null)),
);

export const removeKeyRoute = userRoute<{ provider: string }>((req, _cloud, userId, { provider }) => removeKey(userId, provider, req.headers));

/// A machine asks for its starter's keys, which it holds in memory alone.
export const agentKeysRoute = machineRoute(cloudFromEnv, async (cloud, row) =>
  Response.json(await machineKeys(cloud.vault, row), { headers: { "cache-control": "no-store" } }),
);

/// A machine says how an agent's own sign-in there ended, for the counts.
export const signInReportRoute = machineRoute(cloudFromEnv, async (_cloud, _row, body) => {
  signInReport(body);
  return new Response(null, { status: 204 });
});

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
/// org can pay, bots woken for their routines, and spend warnings sent.
export const wakeRoute = cronRoute(async (cloud, req) => {
  await wakeFunded(cloud, requestOrigin(req));
  await wakeDue(cloud, requestOrigin(req));
  await spendNotices();
});
