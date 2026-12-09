import { after } from "next/server";
import { auth } from "@/lib/auth";
import { pool } from "@/lib/db";
import { appKindFor, userForAppToken } from "@/lib/link";
import { requestOrigin } from "@/lib/origin";
import { DEFAULT_MACHINE } from "@/lib/plans";
import { cloudOpenTo } from "./access.ts";
import { countKeySignIn, listAccounts, machineKeys, removeKey, saveKey, setWay, signInReport } from "./accounts.ts";
import { BOAT_API, BOAT_OAUTH } from "./boat.ts";
import {
  acceptBoatTerms,
  type BoatSetup,
  boatAuthorize,
  boatCallback,
  boatConnectUrl,
  boatDevice,
  boatStatus,
  countBoatRefused,
  countBoatStart,
  type Outcome,
  removeBoat,
  saveBoatKey,
  testBoat,
} from "./boat-account.ts";
import { resyncEnded } from "./checkout.ts";
import { answer, bearer, type Cloud, error, heartbeat, machineRoute, manualPause, PLAN, routineDue, same, sweep } from "./cloud.ts";
import { dodoFromEnv } from "./dodo.ts";
import { type Alive, githubToken, grantKey, isSlug, mintForRepo } from "./github.ts";
import { appConfigured } from "./github-app.ts";
import { advanceBuilds } from "./bases.ts";
import { instaboxProvider } from "./instabox.ts";
import { lapse } from "./lapse.ts";
import { ledgerBilling, settleEnded } from "./ledger.ts";
import {
  botTaskRetirement,
  deleteMachine,
  dropBotTask,
  listMachines,
  machineAlive,
  machineRetirement,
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
import { isSize } from "./meter.ts";
import { Refused } from "./refused.ts";
import {
  addProject,
  cancelBuild,
  detectAgain,
  getProject,
  listProjects,
  removeProject,
  repoProjects,
  revealEnv,
  saveProject,
  startBuild,
} from "./projects.ts";
import { spendNotices } from "./spend.ts";
import { cloudState } from "./state.ts";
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
  return { provider, secret, billing: ledgerBilling, vault, boat: boatFromEnv(), later: (work) => after(work) };
}

/// Your Boat (#260) as this deployment reaches it. `WAIN_BOAT_IMAGE` is
/// Wain's image as a Boat share code, without which no task starts on a Boat;
/// `WAIN_BOAT_CLIENT_ID` and `WAIN_BOAT_CLIENT_SECRET` are Wain's OAuth app on
/// Boat, without which a Boat connects by API key alone. `WAIN_BOAT_PORT_URL`
/// moves where machines answer, for a fake Boat on this machine.
function boatFromEnv(): BoatSetup {
  const id = process.env.WAIN_BOAT_CLIENT_ID;
  const secret = process.env.WAIN_BOAT_CLIENT_SECRET;
  return {
    apiUrl: process.env.WAIN_BOAT_API_URL || BOAT_API,
    oauthUrl: process.env.WAIN_BOAT_OAUTH_URL || BOAT_OAUTH,
    plan: { ...PLAN, image: process.env.WAIN_BOAT_IMAGE || "" },
    client: id && secret ? { id, secret } : null,
    background: after,
    portUrl: process.env.WAIN_BOAT_PORT_URL || undefined,
  };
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

/// What the machine picker draws: sizes, the user's orgs and why Cloud is
/// greyed in each, and with `?repo=owner/name` which of them hold it.
export const stateRoute = userRoute((req, cloud, userId) => cloudState(cloud, userId, new URL(req.url).searchParams.get("repo")));

/// A new machine: `{repo, org?, size?, task?, agent?, host?}` for one task,
/// or `{kind: "bot", name, …}` for a bot's own (#258). Its answer's `signIn`
/// says how `agent` signs in there.
export const startRoute = userRoute(async (req, cloud, userId) => {
  const body = await req.json().catch(() => null);
  try {
    const started = await startMachine(cloud, userId, requestOrigin(req), body, undefined, req.headers);
    countKeySignIn(started.signIn, req.headers);
    if (started.machine.host === "boat") {
      countBoatStart(isSize(body?.size) ? body.size : DEFAULT_MACHINE, boatDevice(body?.device, await appKindFor(bearer(req))), req.headers);
    }
    return started;
  } catch (e) {
    countBoatRefused(e, req.headers);
    throw e;
  }
});

export const resumeRoute = userRoute<{ id: string }>((req, cloud, userId, { id }) =>
  resumeMachine(cloud, userId, id, requestOrigin(req)).catch((e) => {
    countBoatRefused(e, req.headers);
    throw e;
  }),
);

/// `{size, restart?}`: a bot's machine restarted at another size.
export const resizeRoute = userRoute<{ id: string }>(async (req, cloud, userId, { id }) =>
  resizeMachine(cloud, userId, id, await req.json().catch(() => null), req.headers),
);

export const deleteRoute = userRoute<{ id: string }>((req, cloud, userId, { id }) => deleteMachine(cloud, userId, id, req.headers));
export const retirementRoute = userRoute<{ id: string }>((_req, cloud, userId, { id }) => machineRetirement(cloud, userId, id));

const validProviderId = (id: unknown): id is string => typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id);

function requiredProviderId(id: unknown): string {
  if (!validProviderId(id)) throw new Refused(400, "invalid_provider_id", "A valid Cloud provider identity is required.");
  return id;
}

const retirementSupport = () => ({ boundRetirement: true });

/// Read-only capability check, deliberately distinct from retiring or checking a claim.
export const retirementSupportRoute = userRoute<{ id: string }>(async (req) => {
  requiredProviderId((await body(req))?.providerId);
  return retirementSupport();
});

/// Automatic Delete uses a route that requires the exact reserved provider machine.
export const retireReservedRoute = userRoute<{ id: string }>(async (req, cloud, userId, { id }) =>
  deleteMachine(cloud, userId, id, req.headers, requiredProviderId((await body(req))?.providerId)),
);

export const reservedRetirementRoute = userRoute<{ id: string }>(async (req, cloud, userId, { id }) =>
  machineRetirement(cloud, userId, id, requiredProviderId((await body(req))?.providerId)),
);

/// Settings → Cloud → Bots for one org (#258).
export const botsRoute = userRoute<{ org: string }>((_req, cloud, userId, { org }) => orgBots(cloud, userId, org));

/// `{defaultSize}`: the org's size for new bots on Cloud.
export const botSizeRoute = userRoute<{ org: string }>(async (req, cloud, userId, { org }) =>
  setBotSize(cloud, userId, org, await req.json().catch(() => null)),
);

export const heartbeatRoute = machineRoute(cloudFromEnv, heartbeat);
export const manualPauseRoute = machineRoute(cloudFromEnv, manualPause);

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

export const botTaskRetirementRoute = machineRoute(cloudFromEnv, async (cloud, row, body) =>
  Response.json(await botTaskRetirement(cloud, row, body.id)),
);

/// The bot authenticates itself, and the provider ID selects its reserved task machine.
export const botRetireReservedRoute = machineRoute(cloudFromEnv, async (cloud, row, body) => {
  if (!validProviderId(body.providerId)) return error(400, "invalid_provider_id");
  await dropBotTask(cloud, row, body.id, body.providerId);
  return new Response(null, { status: 204 });
});

export const botReservedRetirementRoute = machineRoute(cloudFromEnv, async (cloud, row, body) => {
  if (!validProviderId(body.providerId)) return error(400, "invalid_provider_id");
  return Response.json(await botTaskRetirement(cloud, row, body.id, body.providerId));
});

/// The bot checks the same capability before fencing any owner, including itself.
export const botRetirementSupportRoute = machineRoute(cloudFromEnv, async (_cloud, bot, body) => {
  if (bot.kind !== "bot") return error(403, "not_a_bot");
  requiredProviderId(body.providerId);
  return Response.json(retirementSupport());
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

type Org = { org: string };
type Project = { org: string; id: string };
const body = (req: Request) => req.json().catch(() => null);

/// Settings → Cloud → Projects (#259): the org's projects with their states.
export const projectsRoute = userRoute<Org>((_req, cloud, userId, { org }) => listProjects(cloud, userId, org));

/// Add project: `{repo}`, one of the org's connected repos.
export const addProjectRoute = userRoute<Org>(async (req, cloud, userId, { org }) => addProject(cloud, userId, org, await body(req), req.headers));

/// One project: its setup, state, base, newest build and activity.
export const projectRoute = userRoute<Project>((_req, cloud, userId, { org, id }) => getProject(cloud, userId, org, id));

/// Saves the setup parts the body names.
export const saveProjectRoute = userRoute<Project>(async (req, cloud, userId, { org, id }) =>
  saveProject(cloud, userId, org, id, await body(req), req.headers),
);

export const removeProjectRoute = userRoute<Project>((_req, cloud, userId, { org, id }) => removeProject(cloud, userId, org, id));

/// Detect again: `{apply?}`.
export const detectRoute = userRoute<Project>(async (req, cloud, userId, { org, id }) =>
  detectAgain(cloud, userId, org, id, await body(req), req.headers),
);

/// The eye: `{name}`, one value, logged.
export const revealRoute = userRoute<Project>(async (req, cloud, userId, { org, id }) => revealEnv(cloud, userId, org, id, await body(req), req.headers));

/// Build base, or Rebuild.
export const buildRoute = userRoute<Project>((_req, cloud, userId, { org, id }) => startBuild(cloud, userId, org, id));

export const cancelBuildRoute = userRoute<Project>((_req, cloud, userId, { org, id }) => cancelBuild(cloud, userId, org, id));

/// `?repo=owner/name`: what the composer's no-base notice reads.
export const repoProjectsRoute = userRoute((req, _cloud, userId) => {
  const query = new URL(req.url).searchParams;
  return repoProjects(userId, query.get("repo"), query.get("checkPush") === "1");
});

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
/// Wain's provider is asked first, then the grant's user's own Boat.
export async function githubTokenRoute(req: Request) {
  const cloud = cloudFromEnv();
  if (!cloud) return new Response(null, { status: 404 });
  const alive: Alive = (grant) => machineAlive(cloud, grant);
  return answer(cloud.provider.name, () => githubToken(req, { key: grantKey(cloud.secret), alive }));
}

/// Settings → Cloud → Your accounts → Boat (#260): the user's own Boat as
/// last checked, the tasks with machines there, and whether sign-in and tasks
/// on a Boat are set up here.
export const boatRoute = userRoute((_req, cloud, userId) => boatStatus(cloud, userId));

/// `{key, terms?}`: connects the user's Boat by API key, once the terms step
/// and Boat take it.
export const saveBoatKeyRoute = userRoute(async (req, cloud, userId) => saveBoatKey(cloud, userId, await req.json().catch(() => null), req.headers));

/// `{terms}`: accepts the current Cloud terms, for someone already connected.
export const boatTermsRoute = userRoute(async (req, cloud, userId) => acceptBoatTerms(cloud, userId, await req.json().catch(() => null)));

/// Test: asks Boat about the connection again.
export const testBoatRoute = userRoute((_req, cloud, userId) => testBoat(cloud, userId));

/// Remove, `{machines}` or `?machines=`: `delete` or `keep`, asked for
/// where tasks still have machines on the user's Boat.
export const removeBoatRoute = userRoute(async (req, cloud, userId) => {
  const machines = new URL(req.url).searchParams.get("machines");
  const body = machines ? { machines } : await req.json().catch(() => null);
  return removeBoat(cloud, userId, body, req.headers);
});

/// `{terms?}`: Sign in with Boat, from the app: the site's page to open in
/// the browser.
export const boatConnectRoute = userRoute(async (req, cloud, userId) =>
  boatConnectUrl(cloud, userId, requestOrigin(req), await req.json().catch(() => null)),
);

/// Where a connect lands on the site, as codes, never as text: the site's
/// pageviews send the URL whole to PostHog.
const landing = (req: Request, outcome: Outcome) => Response.redirect(`${requestOrigin(req)}/cloud/boat?${new URLSearchParams(outcome)}`, 303);

/// `GET /api/cloud/boat/start?state=`: the site's page between the app's
/// Sign in with Boat and Boat's own. Signed out, the browser signs in to the
/// site first and comes back here.
export async function boatStartRoute(req: Request) {
  const cloud = cloudFromEnv();
  if (!cloud) return new Response(null, { status: 404 });
  const state = new URL(req.url).searchParams.get("state") ?? "";
  const session = await auth.api.getSession({ headers: req.headers });
  if (!session) {
    const next = `/api/cloud/boat/start?${new URLSearchParams({ state })}`;
    return Response.redirect(`${requestOrigin(req)}/login?${new URLSearchParams({ next })}`, 303);
  }
  if (!cloudOpenTo(session.user.email)) return new Response(null, { status: 404 });
  const to = await boatAuthorize(cloud, state, session.user.id);
  return "url" in to ? Response.redirect(to.url, 303) : landing(req, to);
}

/// `GET /api/cloud/boat/callback`: Boat's return after its sign-in, the
/// redirect URI registered with Boat.
export async function boatCallbackRoute(req: Request) {
  const cloud = cloudFromEnv();
  if (!cloud) return new Response(null, { status: 404 });
  const session = await auth.api.getSession({ headers: req.headers });
  if (!session) return landing(req, { boat: "failed", reason: "signed_out" });
  if (!cloudOpenTo(session.user.email)) return new Response(null, { status: 404 });
  return landing(req, await boatCallback(cloud, new URL(req.url).searchParams, session.user.id, req.headers));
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
/// org can pay, bots woken for their routines, spend warnings sent, and
/// every base build moved on, so one nobody watches still ends, times out or
/// stops at $0.
export const wakeRoute = cronRoute(async (cloud, req) => {
  await wakeFunded(cloud, requestOrigin(req));
  await wakeDue(cloud, requestOrigin(req));
  await spendNotices();
  await advanceBuilds(cloud);
});
