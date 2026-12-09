import { capture } from "../capture.ts";
import { pool } from "../db.ts";
import { allows, DEFAULT_MACHINE, MACHINES, type MachineId, PLANS, type PlanId } from "../plans.ts";
import { signInFor } from "./accounts.ts";
import type { Standing } from "./billing.ts";
import { boatConnection, boatRefusal, CANT_REACH } from "./boat-account.ts";
import {
  BOT_DISK_GB,
  type Cloud,
  diskFullLine,
  expireManualPause,
  type Host,
  machineSecret,
  type PausedFor,
  providerStartEnded,
  providerFor,
  ROW_C,
  type Row,
  reachable,
  reconcileManualPause,
  reconcileMissingMachine,
  serveToken,
  settleProviderStart,
  shortDay,
  sweep,
  WAKE_LEAD,
  withMachineTransition,
} from "./cloud.ts";
import { repoInstallation } from "./github-app.ts";
import { authorFor, bind, connectLine, type Grant, grantKey, isSlug, unreachedLine } from "./github.ts";
import { githubAccount } from "./github-owners.ts";
import { admit, BOTS_NEED_PLAN, botsAllowed, cancelRun, checkOffered, closeRun, isSize, machineSpend, moveRun, sizeNotInPlan, specOf, unavailable } from "./meter.ts";
import { baseFor, noteProject } from "./projects.ts";
import { CreateRejected, type File, type Machine, type Provider, ProviderError } from "./provider.ts";
import { Refused } from "./refused.ts";
import { claimRetirement, finishAbsentRetirement, finishRetirement, retirementBusy, retirementProviderId, verifyRetirementOwner } from "./retirement.ts";

/// Wain Cloud as a signed-in user drives it: their machines, a new one for a
/// task or a bot, waking one, resizing a bot's, deleting one. Every call acts
/// for one user and the org their repo belongs to, or their bot's org. A
/// machine on the user's own Boat (`host: "boat"`, #260) goes through the
/// same calls with none of Wain's billing: no plan, credit, size limit or
/// awake cap, and Boat's own refusal where Boat says no.

const gone = () => new Refused(404, "not_found", "Wain Cloud no longer has that machine.");

async function lookupMachine(provider: Provider, id: string | null) {
  if (!id) return null;
  const result = await provider.lookup(id);
  if (result.kind === "unverified") {
    throw new Refused(409, "provider_unverified", "The provider has not confirmed ownership or removal of this machine.");
  }
  return result.kind === "managed" ? result.machine : null;
}

/// A bot's face as its machine reported it.
export type Avatar = { shape: string; hue: number } | null;

/// What a bot's chat and its row in Settings → Cloud show about its machine,
/// most pressing first, as one sentence every client shows as it is:
/// `deleted` after the 30 days with no plan or credit, `deletes` from 7 days
/// before, `needs_plan` off Plus or Pro, `out_of_time`, `waiting` for a free
/// machine, `disk_full`.
export type BotLine = { kind: "deleted" | "deletes" | "needs_plan" | "out_of_time" | "waiting" | "disk_full"; text: string };

/// A bot machine's own fields. `skipped` is the line for routines Cloud
/// skipped while it slept, from `since`, until the machine itself takes them.
export type BotView = { name: string | null; avatar: Avatar; line: BotLine | null; skipped: { since: string; line: string } | null };

/// How the app reads a machine. `state` is the provider's while awake and
/// `stopped` otherwise, since the app wakes a paused and a saved one the same
/// way; `phase` and `pausedFor` are what the task's header says. `seconds`
/// and `cents` are its time awake and cost so far, over every run, and
/// `perHourCents` the open run's rate, so the menu can count on between
/// listings. On the user's Boat, which Wain doesn't bill, `cents` and
/// `perHourCents` are null and `seconds` is this stretch awake, else null.
/// `deletesAt` is set once the org is inside its last 7 days with no plan or
/// credit (#255); a task or bot deleted for that is listed, `deleted`, until
/// the task is settled or the bot deleted, so it can say why. `unreachable`
/// says why a machine on the user's Boat can't be reached now, as its task
/// shows it. `bot` is set on a bot's own machine, which its bot's server
/// keeps as "<name> on Cloud", so the app's list of task machines skips it.
export type MachineView = {
  id: string;
  kind: Row["kind"];
  repo: string;
  size: string;
  host: Host;
  state: string;
  phase: "awake" | "paused" | "saved" | "deleted";
  pausedFor: PausedFor | null;
  url: string | null;
  token: string;
  seconds: number | null;
  cents: number | null;
  perHourCents: number | null;
  org: { id: string; name: string };
  deletesAt: Date | null;
  deletedAt: Date | null;
  deletedFor: string | null;
  unreachable: { code: string; message: string } | null;
  bot: BotView | null;
};

/// How long before a lapsed org's deletion its saved tasks say the date: the
/// first warning's (#255).
const WARN_BEFORE = 7 * 86_400_000;
const LAPSE = 30 * 86_400_000;

/// A sweep per user at most this often, riding the app's listing; the cron
/// sweeps everyone.
const SWEEP_GAP = 60_000;
const swept = new Map<string, number>();

/// SQL: whether the user in `param` still belongs to the org row `c` bills.
const memberOf = (param: string) => `exists (select 1 from member m where m."organizationId" = c."organizationId" and m."userId" = ${param})`;

type Listed = Row & { avatar: Avatar; updatedAt: Date; deletedFor: string | null; awakeSince: Date | null };

/// The user's machines in orgs they still belong to, each with its serve
/// token, and their lapsed bots until they delete them.
export async function listMachines(cloud: Cloud, userId: string): Promise<{ machines: MachineView[] }> {
  if (Date.now() - (swept.get(userId) ?? 0) > SWEEP_GAP) {
    swept.set(userId, Date.now());
    await sweep(cloud, userId).catch((e) => console.error(`cloud sweep for ${userId}:`, e));
  }
  const { rows } = await pool.query<Listed>(
    `select ${ROW_C}, c.avatar, c."updatedAt", c."deletedFor", c."awakeSince" from cloud_machine c
      where c."userId" = $1 and (c.state <> 'deleted' or c."deletedFor" = 'lapsed') and ${memberOf("$1")} order by c."createdAt"`,
    [userId],
  );
  const listed = rows.some((r) => r.providerId && r.host === "cloud") ? new Map((await cloud.provider.list()).map((m) => [m.id, m])) : new Map();
  for (const row of rows) {
    if (row.providerId && row.state === "awake" && await reconcileManualPause(cloud, row, listed.get(row.providerId))) {
      row.state = "paused";
      row.pausedFor = "manual";
    } else if (await expireManualPause(row)) {
      row.pausedFor = "manual_failed";
    }
  }
  const boat = rows.some((r) => r.host === "boat") ? await boatListing(cloud, userId) : null;
  const spend = await machineSpend(rows.map((r) => r.id));
  const { rows: orgs } = await pool.query<{ id: string; name: string; outSince: Date | null }>(
    `select o.id, o.name, b."outSince" from organization o left join cloud_billing b on b."organizationId" = o.id where o.id = any($1)`,
    [[...new Set(rows.map((r) => r.organizationId))]],
  );
  const now = Date.now();
  const bots = await orgContext(cloud, rows.filter((r) => r.kind === "bot").map((r) => r.organizationId));
  return {
    machines: rows.map((r): MachineView => {
      const onBoat = r.host === "boat";
      const down = !onBoat
        ? null
        : (boat?.down ?? (r.boatAccountId && r.boatAccountId !== boat?.accountId ? { code: "boat_not_connected", message: CANT_REACH } : null));
      const m = r.providerId && !down ? (onBoat ? boat?.listed : listed)?.get(r.providerId) : undefined;
      const { seconds, cents, perHourCents } = spend.get(r.id)!;
      const org = orgs.find((o) => o.id === r.organizationId);
      const deletes = org?.outSince ? org.outSince.getTime() + LAPSE : null;
      const deleted = r.state === "deleted";
      return {
        id: r.id,
        kind: r.kind,
        repo: r.slug,
        size: r.size,
        host: r.host,
        state: r.state === "awake" && !down ? (m?.state ?? "starting") : "stopped",
        phase: r.state as MachineView["phase"],
        pausedFor: r.state === "paused" ? r.pausedFor : null,
        url: m?.url ?? null,
        token: serveToken(cloud, r.id),
        // On a Boat, this stretch awake alone: Boat bills it, so no runs.
        seconds: onBoat ? (r.state === "awake" && r.awakeSince ? Math.round((now - r.awakeSince.getTime()) / 1000) : null) : Math.round(seconds),
        cents: onBoat ? null : Math.round(cents * 100) / 100,
        perHourCents: onBoat ? null : perHourCents,
        org: { id: r.organizationId, name: org?.name ?? "" },
        deletesAt: !onBoat && deletes !== null && !deleted && deletes - now <= WARN_BEFORE ? new Date(deletes) : null,
        deletedAt: deleted ? r.updatedAt : null,
        deletedFor: deleted ? r.deletedFor : null,
        unreachable: down,
        bot: r.kind === "bot" ? botView(r, bots.get(r.organizationId)!) : null,
      };
    }),
  };
}

/// What a bot's lines need to know of its org: its name, its standing, and
/// when what it holds on Cloud is deleted, where it is on the 30-day clock.
type OrgContext = { name: string; standing: Standing | null; deletesAt: Date | null };

async function orgContext(cloud: Cloud, ids: string[]): Promise<Map<string, OrgContext>> {
  const out = new Map<string, OrgContext>();
  const unique = [...new Set(ids)];
  if (!unique.length) return out;
  const { rows } = await pool.query<{ id: string; name: string; outSince: Date | null }>(
    `select o.id, o.name, b."outSince" from organization o left join cloud_billing b on b."organizationId" = o.id where o.id = any($1)`,
    [unique],
  );
  for (const r of rows) {
    out.set(r.id, {
      name: r.name,
      standing: await cloud.billing.standing(r.id),
      deletesAt: r.outSince ? new Date(r.outSince.getTime() + 30 * 86_400_000) : null,
    });
  }
  return out;
}

const DAY = 86_400_000;

/// The one line a bot's machine shows, most pressing first (`BotLine`).
export function botLine(r: Pick<Listed, "title" | "state" | "pausedFor" | "routines" | "diskFull" | "updatedAt">, org: OrgContext, now = Date.now()): BotLine | null {
  const name = r.title ?? "This bot";
  if (r.state === "deleted") {
    return { kind: "deleted", text: `${name}'s Cloud machine was deleted on ${shortDay(r.updatedAt)}: ${org.name} had no Cloud plan or credit for 30 days.` };
  }
  if (org.deletesAt && now >= org.deletesAt.getTime() - 7 * DAY) {
    return { kind: "deletes", text: `${org.name} has no Cloud plan or credit. ${name}'s Cloud machine will be deleted on ${shortDay(org.deletesAt)}.` };
  }
  if (!botsAllowed(org.standing)) return { kind: "needs_plan", text: `${org.name} is on ${PLANS[org.standing?.plan ?? "free"].name}. ${BOTS_NEED_PLAN}` };
  if (r.pausedFor === "no_credit" || (org.standing?.leftCents ?? 0) <= 0) return { kind: "out_of_time", text: `${org.name} is out of Cloud time.` };
  if (r.routines?.waiting) return { kind: "waiting", text: "Waiting for a free Cloud machine" };
  if (r.diskFull) return { kind: "disk_full", text: diskFullLine() };
  return null;
}

function botView(r: Listed, org: OrgContext): BotView {
  const skipped = r.routines?.skipped;
  return {
    name: r.title,
    avatar: r.avatar,
    line: botLine(r, org),
    skipped: skipped ? { since: skipped.from, line: skipped.line } : null,
  };
}

/// The user's Boat machines as Boat lists them, or why their Boat can't be
/// reached, which fails none of their Cloud machines.
async function boatListing(cloud: Cloud, userId: string) {
  try {
    const conn = await boatConnection(cloud, userId);
    return { listed: new Map((await conn.provider.list()).map((m) => [m.id, m])), accountId: conn.accountId, down: null };
  } catch (e) {
    const why = await boatRefusal(e, userId);
    if (!(why instanceof Refused)) throw why;
    return { listed: new Map<string, Machine>(), accountId: null, down: { code: why.code, message: why.message } };
  }
}

/// The user's orgs holding `slug`'s GitHub owner (#254), by name, and where
/// none does, the line saying what's missing, picker and start alike. The
/// owner is the app installation's account, matched by id since a renamed
/// owner's stored login is stale until someone opens its GitHub card, and
/// named as GitHub names it today: a moved repo still answers to its old
/// `owner/`, which may well be connected already (#339).
export async function repoHolders(
  userId: string,
  slug: string,
): Promise<{ orgs: { id: string; name: string }[]; owner: string | null; missing: string | null }> {
  const { installation, moved } = await repoInstallation(slug);
  if (!installation) return { orgs: [], owner: null, missing: await unreachedLine(slug, moved) };
  const { rows } = await pool.query<{ id: string; name: string }>(
    `select distinct o.id, o.name from member m join organization o on o.id = m."organizationId"
      where m."userId" = $1 and exists (
        select 1 from org_github_account g where g."organizationId" = o.id and g."githubAccountId" = $2)
      order by o.name`,
    [userId, installation.account.id],
  );
  const owner = installation.account.login;
  return { orgs: rows, owner, missing: rows.length ? null : connectLine(owner) };
}

/// The org that pays for `slug` for `userId`: one of their orgs holding the
/// repo's GitHub owner. Two ask which, unless `org` names one of them.
/// `only`, a bot's org when its machine starts a task, is the one org that
/// may pay.
async function orgFor(userId: string, slug: string, org: unknown, only?: string): Promise<string> {
  const { orgs: rows, owner, missing } = await repoHolders(userId, slug);
  if (only) {
    if (rows.some((r) => r.id === only)) return only;
    throw new Refused(403, "no_org", owner ? `${owner} isn't one of this organization's GitHub accounts on Wain Cloud.` : missing!);
  }
  if (typeof org === "string" && rows.some((r) => r.id === org)) return org;
  if (rows.length === 1) return rows[0].id;
  if (!rows.length) throw new Refused(403, "no_org", missing!);
  throw new Refused(409, "choose_org", "Which organization pays?", { orgs: rows });
}

/// The org a bot's machine bills: one of the user's on Plus or Pro (#258),
/// `org` naming it by id, slug or name. The refusals carry every org of
/// theirs with its plan and whether it takes bots, for the picker to grey
/// the rest.
async function orgForBot(cloud: Cloud, userId: string, org: unknown): Promise<string> {
  const { rows } = await pool.query<{ id: string; name: string; slug: string }>(
    `select o.id, o.name, o.slug from member m join organization o on o.id = m."organizationId" where m."userId" = $1 order by o.name`,
    [userId],
  );
  const asked = typeof org === "string" && org.trim() ? org.trim().toLowerCase() : null;
  const named = asked ? rows.filter((r) => r.id === org || r.slug.toLowerCase() === asked || r.name.toLowerCase() === asked) : rows;
  if (asked && !named.length) throw new Refused(404, "no_org", `You aren't in an organization called ${String(org).trim()}.`);
  const orgs = await Promise.all(
    named.map(async (r) => {
      const plan: PlanId | null = (await cloud.billing.standing(r.id))?.plan ?? null;
      return { id: r.id, name: r.name, plan, bots: !!plan && PLANS[plan].bots };
    }),
  );
  const able = orgs.filter((o) => o.bots);
  if (able.length === 1) return able[0].id;
  if (!able.length) throw new Refused(403, "bots_need_plan", BOTS_NEED_PLAN, { orgs });
  throw new Refused(409, "choose_org", "Which organization pays for this bot?", { orgs });
}

/// The size a bot made on Cloud starts at: its org's pick in Settings →
/// Cloud → Bots, else the default.
export async function botSize(orgId: string): Promise<MachineId> {
  const { rows } = await pool.query<{ botSize: string | null }>(`select "botSize" from cloud_settings where "organizationId" = $1`, [orgId]);
  const size = rows[0]?.botSize;
  return isSize(size) ? size : DEFAULT_MACHINE;
}

/// An IANA zone the app named, which a bot's routines keep time in.
function zoneOf(v: unknown): string | null {
  if (typeof v !== "string" || !v || v.length > 64) return null;
  try {
    return new Intl.DateTimeFormat("en", { timeZone: v }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/// Where a machine heartbeats back to. A local site is out of a machine's
/// reach, so `WAIN_CLOUD_PUBLIC_URL` names a tunnel in front of it.
const callback = (origin: string) => `${(process.env.WAIN_CLOUD_PUBLIC_URL || origin).replace(/\/$/, "")}/api/cloud`;

/// The files a new provider machine starts with, in the order written:
/// wain-serve starts once both exist. A task's repo access comes from the
/// Wain GitHub App: a grant the machine trades for an hour's token, and the
/// tag that ties the grant to this machine. A machine whose starter has left
/// wakes with no grant. A bot's machine has no one repo, so no grant: it asks
/// a token per repo with its own secret, and is given only whom its commits
/// name, and the zone its routines keep time in.
async function filesFor(
  cloud: Cloud,
  row: { id: string; slug: string; kind: Row["kind"] },
  actor: string | null,
  origin: string,
  timezone: string | null = null,
  nonce?: string,
) {
  const bot = row.kind === "bot";
  const github = actor && !bot ? await bind(actor, row.slug, grantKey(cloud.secret), nonce) : undefined;
  const account = actor && bot ? await githubAccount(actor) : null;
  const author = account?.login ? authorFor(account.id, account.login) : null;
  const files: File[] = [
    { path: ".wain/serve-token", content: serveToken(cloud, row.id) },
    {
      path: ".wain/cloud.json",
      content: JSON.stringify({
        url: callback(origin),
        secret: machineSecret(cloud, row.id),
        kind: row.kind,
        ...(github && { github: { grant: github.grant, author: github.author } }),
        ...(author && { github: { author } }),
        ...(timezone && { timezone }),
      }),
    },
  ];
  return { files, tag: github?.nonce, repo: github?.repo };
}

/// `work` on the user's Boat, its failures as a task shows them.
const onBoat = <T>(work: Promise<T>, userId: string | null) =>
  work.catch(async (e) => {
    throw await boatRefusal(e, userId);
  });

/// The user's Boat, to start a task on: refused where tasks on a Boat aren't
/// set up here, or the user has no working connection.
async function boatToStart(cloud: Cloud, userId: string) {
  if (!cloud.boat?.plan.image) throw new Refused(409, "boat_unavailable", "Tasks on your Boat aren't available yet.");
  return boatConnection(cloud, userId).catch((e) => {
    if (e instanceof Refused && e.code === "boat_not_connected") throw new Refused(409, e.code, "Connect your Boat first.");
    throw e;
  });
}

function sizeRefused(size: MachineId) {
  return (e: unknown): never => {
    if (e instanceof ProviderError && e.code === "spec_not_allowed") throw unavailable(size);
    throw e;
  };
}

/// The devices a bot on Cloud is counted by; anything else counts as `other`.
const DEVICES = new Set(["mac", "windows", "linux", "iphone", "android", "cli"]);

/// One anonymous count of a bot on Cloud. Only closed values ride one.
export const countBot = (event: string, properties: Record<string, string> = {}, headers = new Headers()) => void capture(event, properties, headers);

/// A new machine: `{repo, org?, size?, task?, agent?, host?}` for one task, billed
/// to the repo's org, `task` its title, `agent` the harness it runs; or
/// `{kind: "bot", name, avatar?, org?, size?, agent?, timezone?, device?}`
/// for a bot's own (#258), billed to one of the user's orgs on Plus or Pro,
/// at the org's size for bots unless `size` names one, on a 10 GB disk that
/// grows to 20. Refused where the org can't pay, the size is past its plan,
/// or its awake cap is reached, and for a task before anything is written
/// where the user can't push to the repo. The row comes before the provider
/// machine and goes after it: it is the only record of one. The answer's
/// `signIn` says whether `agent` signs in with the user's key or on the
/// machine (#257), null for an agent no key serves. `by` is the bot's own
/// machine starting a task: only in its org, and the task marked as its own.
/// `host: "boat"` makes a task's machine on the user's own Boat instead,
/// which Boat bills: still bound to the repo's org for its GitHub access,
/// but never billed or capped, and refused with Boat's own reason where Boat
/// says no. A bot's own machine runs on Wain Cloud alone. On Wain's own
/// provider, a task's repo whose project has a base starts from it (#259),
/// and a repo with no project yet gets one.
export async function startMachine(cloud: Cloud, userId: string, origin: string, body: unknown, by?: Row, headers?: Headers) {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.kind !== undefined && b.kind !== "task" && b.kind !== "bot") throw new Refused(400, "invalid_kind", "That isn't a kind of Cloud machine.");
  const bot = b.kind === "bot";
  if (!bot && !isSlug(b.repo)) throw new Refused(400, "invalid_repo", "That isn't a GitHub repo.");
  if (b.size !== undefined && b.size !== null && !isSize(b.size)) {
    throw new Refused(400, "invalid_size", `That isn't a machine size. Pick ${MACHINES.map((m) => m.id).join(", ")}.`);
  }
  if (b.host !== undefined && b.host !== null && b.host !== "cloud" && b.host !== "boat") throw new Refused(400, "invalid_host", "That isn't a place to run a machine.");
  const host: Host = b.host === "boat" ? "boat" : "cloud";
  if (host === "boat" && (bot || by)) throw new Refused(400, "invalid_host", "A bot's machines run on Wain Cloud.");
  const name = typeof b.name === "string" ? b.name.trim().slice(0, 200) : "";
  if (bot && !name) throw new Refused(400, "invalid_name", "A bot on Cloud needs a name.");
  const title = bot ? name : typeof b.task === "string" ? b.task.slice(0, 200) : null;
  const slug = bot ? "" : (b.repo as string);
  const orgId = bot ? await orgForBot(cloud, userId, b.org) : await orgFor(userId, slug, b.org, by?.organizationId);
  const size: MachineId = isSize(b.size) ? b.size : bot ? await botSize(orgId) : DEFAULT_MACHINE;
  const boat = host === "boat" ? await boatToStart(cloud, userId) : null;
  const provider = boat?.provider ?? cloud.provider;
  await (boat ? onBoat(checkOffered(provider, size, host === "boat"), userId) : checkOffered(provider, size, host === "boat"));
  const signIn = await signInFor(userId, b.agent);
  const id = crypto.randomUUID();
  const kind: Row["kind"] = bot ? "bot" : "task";
  const { files, tag, repo } = await filesFor(cloud, { id, slug, kind }, userId, origin, bot ? zoneOf(b.timezone) : null);
  const avatar = b.avatar as { shape?: unknown; hue?: unknown } | null | undefined;
  const face = bot && typeof avatar?.shape === "string" && typeof avatar.hue === "number" ? { shape: avatar.shape.slice(0, 32), hue: avatar.hue } : null;
  const { rowCount } = await pool.query(
    `with bot as (
       update cloud_machine set "updatedAt" = now()
        where id = $10 and "providerId" = $13 and state = 'awake' and retirement is null returning id
     )
     insert into cloud_machine (id, "organizationId", "userId", kind, slug, "repoId", size, title, avatar, "botId", host, "boatAccountId", state, "resumeTurn", "diskFull", "awakeSince", "createdAt", "updatedAt")
     select $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, 'awake', false, false, case when $11 = 'boat' then now() end, now(), now()
       where $10::text is null or exists (select id from bot)`,
    [
      id, orgId, userId, kind, slug, repo?.id ?? null, size, title, face, bot ? null : (by?.id ?? null),
      host, boat?.accountId ?? null, by?.providerId ?? null,
    ],
  );
  if (!rowCount) throw retirementBusy();
  let run: { id: string; opened: boolean } | null = null;
  let made: Machine | null = null;
  try {
    if (!boat) run = await admit(cloud.billing, orgId, { machineId: id, userId, size, bot });
    // A base is a snapshot on Wain's own provider, so a task on a Boat starts
    // bare; a bot's machine has no one repo to have one.
    let base = boat || bot ? null : await baseFor(orgId, repo!.id);
    const create = (image?: string) => provider.create(files, tag, { image, spec: specOf(size), ...(bot && { diskGiB: BOT_DISK_GB[0] }) });
    const onCloud = (image?: string) => create(image).catch(sizeRefused(size));
    made = await (boat
      ? onBoat(create(), userId)
      : base
        ? onCloud(base).catch((e) => {
            // A base the provider can't start from costs the task its head start, never the task.
            if (e instanceof Refused || (e instanceof ProviderError && e.status === 429)) throw e;
            console.error(`cloud ${id}: not started from ${base}, starting bare:`, e);
            base = null;
            return onCloud();
          })
        : onCloud());
    await pool.query(`update cloud_machine set "providerId" = $2, "updatedAt" = now() where id = $1`, [id, made.id]);
    // A project is there to give the repo's tasks a base here; a Boat-only org gets none, nor the lapse clock with it.
    if (!boat && !bot) await noteProject(cloud, orgId, userId, repo!).catch((e) => console.error(`cloud ${id}: project not noted:`, e));
    if (bot) countBot("cloud_bot_created", { size, device: typeof b.device === "string" && DEVICES.has(b.device) ? b.device : "other" }, headers);
    return { machine: { id, kind, host, state: made.state, url: made.url, token: serveToken(cloud, id), fromBase: base !== null }, signIn };
  } catch (e) {
    if (made) {
      const m = made;
      await provider.delete(m).catch((err) => console.error(`cloud ${id}: could not delete ${m.id} after a failed start`, err));
    }
    if (run?.opened) await cancelRun(run.id);
    await pool.query(`delete from cloud_machine where id = $1`, [id]);
    throw e;
  }
}

/// Whether a GitHub grant's machine is starting or running, for its mint
/// (#254). Wain's provider is asked by the grant's tag alone. A Boat is the
/// user's own, where they can label any sandbox, so there the tagged sandbox
/// must also be the machine of a live task of theirs, on the Boat it was made
/// on, for the grant's repo. A Boat that can't be reached holds nothing alive.
export async function machineAlive(cloud: Cloud, grant: Grant) {
  const live = (m: Machine | null | undefined): m is Machine => m?.state === "starting" || m?.state === "running";
  if (live(await cloud.provider.tagged(grant.n))) return true;
  const boat = await boatConnection(cloud, grant.u).catch((e) => {
    if (e instanceof Refused) return null;
    throw e;
  });
  const m = await boat?.provider.tagged(grant.n);
  if (!boat || !live(m)) return false;
  const { rowCount } = await pool.query(
    `select 1 from cloud_machine
      where "userId" = $1 and host = 'boat' and state <> 'deleted' and "providerId" = $2 and "boatAccountId" = $3 and lower(slug) = lower($4)`,
    [grant.u, m.id, boat.accountId, grant.s],
  );
  return rowCount === 1;
}

/// A machine its starter may wake: theirs, in an org they still belong to.
/// Its serve token runs the repo under their own GitHub grant, so nobody else
/// gets it, and a member who left bills the org no more.
async function starterRow(userId: string, id: string): Promise<Row | null> {
  const { rows } = await pool.query<Row>(`select ${ROW_C} from cloud_machine c where c.id = $1 and c."userId" = $2 and ${memberOf("$2")}`, [
    id,
    userId,
  ]);
  return rows[0] ?? null;
}

/// A machine `userId` may delete: one they started, or any in an org they own
/// or administer, so a removed member's machines can still be stopped.
type RetirementRow = Row & { deletedFor: string | null; openRunId: string | null };
const RETIREMENT_ROW = `${ROW_C}, c."deletedFor", (
  select r.id from machine_run r where r."machineId" = c.id and r."endedAt" is null limit 1
) as "openRunId"`;

async function deletableRow(userId: string, id: string): Promise<RetirementRow | null> {
  const { rows } = await pool.query<RetirementRow>(
    `select ${RETIREMENT_ROW} from cloud_machine c
      where c.id = $1 and (c."userId" = $2 or exists (
        select 1 from member m where m."organizationId" = c."organizationId" and m."userId" = $2 and m.role in ('owner', 'admin')))`,
    [id, userId],
  );
  return rows[0] ?? null;
}

/// Wakes a machine for its next message: resumes a paused one, or makes a
/// saved task's again from its snapshot. A wake is a new run, so it passes
/// the same checks a start does. A save still in flight is kept until its
/// result can be cleaned up without losing the identity of a late snapshot.
export async function resumeMachine(cloud: Cloud, userId: string, id: string, origin: string) {
  const row = await starterRow(userId, id);
  if (!row || row.state === "deleted") throw gone();
  return row.host === "boat" ? onBoat(resumeBoat(cloud, row), row.userId) : resumeRow(cloud, row, origin);
}

/// Marks a row's task deleted where its machine is gone, ending any run.
async function lost(row: Row) {
  const { rowCount } = await pool.query(
    `update cloud_machine set "providerId" = null, "updatedAt" = now(),
        state = case when saved->'ready' = 'true'::jsonb and saved->'wake'->'confirmed' is distinct from 'true'::jsonb then 'saved' else 'deleted' end,
        saved = case when saved is not null and "providerId" is not null
                     then saved || jsonb_build_object('previousProviderId', "providerId") else saved end
      where id = $1 and "providerId" is not distinct from $2 and retirement is null`,
    [row.id, row.providerId],
  );
  if (rowCount) await closeRun(row.id, true);
}

/// [`resumeMachine`] on the user's Boat: the stopped machine started again,
/// disk as it was. Refused, with Connect again, while their Boat can't be
/// reached as the account the machine was made on. Two wakes at once wake it
/// once: each claims the row over the state it read, and a second resume
/// Boat refuses is answered with the machine the first started.
async function resumeBoat(cloud: Cloud, row: Row) {
  if (row.retirement) throw retirementBusy();
  const id = row.id;
  const view = (m: { state: string; url: string | null }) => ({ machine: { id, host: row.host, state: m.state, url: m.url, token: serveToken(cloud, id) } });
  const provider = await providerFor(cloud, row);
  const m = await lookupMachine(provider, row.providerId);
  if (!m) {
    await lost(row);
    throw gone();
  }
  const up = (x: Machine | null) => x?.state === "running" || x?.state === "starting";
  const from = row.state === "awake" ? null : row.state;
  if (from) {
    const { rowCount } = await pool.query(
      `update cloud_machine set state = 'awake', "idleSince" = null, "pausedFor" = null, "resumeTurn" = false, "awakeSince" = now(), "updatedAt" = now()
        where id = $1 and state = $2 and retirement is null`,
      [id, from],
    );
    if (!rowCount) return view({ state: "starting", url: m.url });
  }
  if (up(m)) return view(m);
  try {
    return view(await provider.resume(m));
  } catch (e) {
    if (e instanceof ProviderError && e.code === "snapshot_data_expired") {
      await lost(row);
      throw new Refused(404, "not_found", "Boat no longer keeps that machine's disk.");
    }
    const now = await provider.get(m.id).catch(() => null);
    if (up(now)) return view(now!);
    if (from) await pool.query(`update cloud_machine set state = $2, "updatedAt" = now() where id = $1 and state = 'awake' and retirement is null`, [id, from]);
    throw e;
  }
}

/// Continues only the restore recorded with this snapshot and billing run.
export async function reconcileRestore(cloud: Cloud, row: Row): Promise<Machine | undefined> {
  const saved = row.saved;
  const wake = saved?.wake;
  if (row.state !== "awake" || !saved?.snapshot || !wake?.restoreOrigin || wake.confirmed || row.retirement) return;
  const args = [row.id, wake.id, wake.runId, saved.snapshot];
  const active = `id = $1 and state = 'awake' and retirement is null and saved->>'snapshot' = $4
    and saved->'wake'->>'id' = $2 and saved->'wake'->>'runId' = $3
    and saved->'wake'->'confirmed' is distinct from 'true'::jsonb
    and exists (select 1 from machine_run where id = $3 and "machineId" = $1 and "endedAt" is null)`;
  const { rows: [current] } = await pool.query<{ providerId: string | null }>(
    `select "providerId" from cloud_machine where ${active}`, args,
  );
  if (!current) return;
  const nonce = wake.id.replaceAll("-", "").slice(0, 24);
  let files: File[];
  try {
    ({ files } = await filesFor(cloud, row, row.userId, wake.restoreOrigin, null, nonce));
  } catch (e) {
    await pool.query(
      `with cancelled as (
         update cloud_machine set state = 'saved', saved = saved - 'wake', "updatedAt" = now()
          where ${active} and "providerId" is null and saved->'wake'->'dispatched' is distinct from 'true'::jsonb returning id
       )
       delete from machine_run where id = $3 and "machineId" in (select id from cancelled)`, args,
    );
    throw e;
  }
  const dispatched = await pool.query(
    `update cloud_machine set saved = jsonb_set(saved, '{wake,dispatched}', 'true'::jsonb)
        where ${active} and "providerId" is not distinct from $5`,
    [...args, current.providerId],
  );
  if (!dispatched.rowCount) return;
  const size = isSize(row.size) ? row.size : DEFAULT_MACHINE;
  const machine = await cloud.provider.create(files, nonce, {
    image: saved.snapshot, spec: specOf(size),
    restore: { request: wake.id, providerId: current.providerId ?? undefined },
  }).catch(async (e: unknown) => {
    if (e instanceof CreateRejected && current.providerId === null) {
      await pool.query(
        `with rejected as (
           update cloud_machine set state = 'saved', saved = saved - 'wake', "updatedAt" = now()
            where ${active} and "providerId" is null and saved->'wake'->>'providerId' is null returning id
         )
         update machine_run set "endedAt" = "startedAt"
          where id = $3 and "machineId" in (select id from rejected) and "endedAt" is null`,
        args,
      );
    }
    return sizeRefused(size)(e);
  });
  if (current.providerId) return current.providerId === machine.id ? machine : undefined;
  const { rowCount } = await pool.query(
    `update cloud_machine set "providerId" = $5, "idleSince" = null, "pausedFor" = null, "resumeTurn" = false, "wakeAt" = null,
        saved = jsonb_set(saved, '{wake,providerId}', to_jsonb($5::text)) || '{"fallback":true}'::jsonb,
        "updatedAt" = now()
      where ${active} and "providerId" is null`,
    [...args, machine.id],
  );
  if (rowCount) return machine;
  const attached = await pool.query(`select 1 from cloud_machine where ${active} and "providerId" = $5`, [...args, machine.id]);
  if (attached.rowCount) return machine;
}

/// [`resumeMachine`] for a row already read. Two wakes at once (the app and a
/// phone, say) wake it once: `admit` moves the row to awake with its run, and
/// the second finds the run open and answers the machine as starting. A
/// bot's wake ends any stretch of skipped routines, which its machine asks
/// about as it runs them, and clears its next routine until a beat names it.
async function resumeRow(cloud: Cloud, row: Row, origin: string, reconciled = false): Promise<{ machine: { id: string; state: string; url: string | null; token: string } }> {
  if (row.retirement) throw retirementBusy();
  if (row.state === "awake" && row.pausedFor === "manual_pending") {
    throw new Refused(409, "pause_pending", "The Cloud machine is still pausing.");
  }
  const id = row.id;
  const view = (m: { state: string; url: string | null }) => ({ machine: { id, state: m.state, url: m.url, token: serveToken(cloud, id) } });
  let m = await lookupMachine(cloud.provider, row.providerId);
  if (row.state === "awake") {
    if (!row.providerId || (m && !m.url)) {
      const restored = await reconcileRestore(cloud, row);
      if (restored) return view(restored);
    }
    if (!row.providerId) return view({ state: "starting", url: null });
    if (m && (m.state === "running" || m.state === "starting")) return view(m);
  }
  let image = row.saved?.ready && !row.saved.wake?.confirmed ? row.saved.snapshot : null;
  if (!m && (!image || row.saved?.wake?.restoreOrigin)) {
    const current = await reconcileMissingMachine(cloud.provider, row);
    if (!current) throw new Refused(409, "machine_busy", "That machine is busy. Try again in a moment.");
    if (current.state !== "saved" || !current.saved?.snapshot) throw gone();
    row = current;
    image = current.saved.snapshot;
  }
  const size = isSize(row.size) ? row.size : DEFAULT_MACHINE;
  const from = row.state === "paused" || row.state === "saved" ? row.state : undefined;
  const replacingProvider = !m;
  const wake = crypto.randomUUID();
  const run = await admit(cloud.billing, row.organizationId, {
    machineId: id, userId: row.userId, size, from, replacingProvider, wakeProviderId: row.providerId, bot: row.kind === "bot",
    restore: replacingProvider && image ? { id: wake, origin, image } : undefined,
  });
  if ((from || replacingProvider) && !run.opened) return view({ state: "starting", url: m?.url ?? null });
  if (!m) {
    const { rows: [current] } = await pool.query<Row>(`select ${ROW_C} from cloud_machine c where c.id = $1 and c.saved->'wake'->>'id' = $2`, [id, wake]);
    const restored = current && await reconcileRestore(cloud, current);
    if (!restored) throw gone();
    return view(restored);
  }
  let providerMachine = m;
  const result = await withMachineTransition(id, async (client) => {
    const args = [id, row.providerId, run.id, wake];
    const ownsRun = `id = $1 and state = 'awake' and retirement is null and "providerId" is not distinct from $2
      and exists (select 1 from machine_run where id = $3 and "machineId" = $1 and "endedAt" is null)`;
    const canWake = `${ownsRun} and "pausedFor" is distinct from 'manual_pending'`;
    const lostWake = async () => {
      const { rows: [current] } = await client.query<{ pausedFor: string | null }>(`select "pausedFor" from cloud_machine where id = $1`, [id]);
      return current?.pausedFor === "manual_pending"
        ? new Refused(409, "pause_pending", "The Cloud machine is still pausing.")
        : gone();
    };
    const ownsWake = `(saved->>'snapshot' is null or saved->'wake'->'confirmed' = 'true'::jsonb
      or (saved->'wake'->>'id' = $4 and saved->'wake'->>'providerId' is null))`;
    let requested = false;
    let accepted = false;
    try {
      const { rows: [claimed] } = await client.query<Row>(
        `select ${ROW_C} from cloud_machine c where ${canWake}`, args.slice(0, 3),
      );
      if (!claimed) throw await lostWake();
      let providerStart = claimed.providerStart;
      if (providerMachine.state !== "running" && providerMachine.state !== "starting") {
        const current = await lookupMachine(cloud.provider, providerMachine.id);
        if (!current) throw gone();
        if (await providerStartEnded(cloud.provider, claimed, current)) {
          if (!await settleProviderStart(claimed, client, run.id)) throw await lostWake();
          return null;
        }
        providerMachine = current;
      }
      const start = providerMachine.state !== "starting" && providerMachine.state !== "running";
      if (start) providerStart ??= { key: wake };
      // Withhold the challenge until this provider operation has answered successfully.
      const { rowCount } = await client.query(
        `update cloud_machine set saved = case when saved->>'snapshot' is not null and saved->'wake'->'confirmed' is distinct from 'true'::jsonb
            then saved || jsonb_build_object('wake', jsonb_build_object('id', $4::text, 'runId', $3::text)) else saved end,
           "providerStart" = $5::jsonb where ${canWake}`,
        [...args, providerStart],
      );
      if (!rowCount) throw await lostWake();
      if (start && providerStart) {
        requested = true;
        providerMachine = await cloud.provider.resume(providerMachine, providerStart.key);
        accepted = true;
        // Acknowledging a start does not make an old stopped read fresh.
        const visible = await cloud.provider.get(providerMachine.id).catch(() => null);
        providerStart = visible?.state === "running" ? null :
          { ...providerStart, operation: providerMachine.startOperation ?? providerStart.operation };
      } else if (providerMachine.state === "running") {
        providerStart = null;
      }
      const { rowCount: woken } = await client.query(
        `update cloud_machine set "providerId" = $5, "idleSince" = null, "pausedFor" = null, "resumeTurn" = false, "wakeAt" = null,
                "providerStart" = $7::jsonb,
                saved = case when saved->'wake'->>'id' = $4
                             then jsonb_set(saved, '{wake,providerId}', to_jsonb($5::text)) || '{"fallback":true}'::jsonb else saved end,
                routines = nullif(case when routines ? 'skipped' and not (routines -> 'skipped' ? 'until')
                                       then jsonb_set(routines - 'waiting', '{skipped,until}', to_jsonb($6::text))
                                       else routines - 'waiting' end, '{}'::jsonb),
                "updatedAt" = now()
          where ${canWake} and ${ownsWake}`,
        [...args, providerMachine.id, new Date().toISOString(), providerStart],
      );
      // Deleted while it woke.
      if (!woken) throw await lostWake();
      return view(providerMachine);
    } catch (e) {
      // The provider can apply a start whose response was lost; keep its request and run.
      if (accepted || (requested && e instanceof ProviderError &&
          (e.code === "instabox_unreachable" || e.code === "instabox_start_unconfirmed"))) throw e;
      await client.query(
        `with rolled_back as (
            update cloud_machine set state = case when $7::boolean then $5 else state end,
                "providerId" = case when $7 then $6 else "providerId" end,
                "providerStart" = case when $8::boolean then null else "providerStart" end,
                saved = case when saved->'wake'->>'id' = $4 then saved - 'wake' else saved end, "updatedAt" = now()
              where ${canWake} and ${ownsWake} returning id
          ), cancelled as (
            delete from machine_run where $7 and id = $3 and "machineId" in (select id from rolled_back)
          )
          select exists(select 1 from rolled_back) as restored`,
        [...args, from ?? "awake", row.providerId, run.opened, requested],
      );
      throw e;
    }
  });
  if (result) return result;
  if (reconciled) throw new Refused(409, "machine_busy", "That machine is busy. Try again in a moment.");
  const { rows: [fresh] } = await pool.query<Row>(`select ${ROW_C} from cloud_machine c where c.id = $1 and c.state <> 'deleted'`, [id]);
  if (!fresh) throw gone();
  return resumeRow(cloud, fresh, origin, true);
}

/// Whether an org standing so can run a machine of this kind right now.
const canRun = (standing: Standing | null, bot: boolean) => !!standing && standing.leftCents > 0 && (!bot || botsAllowed(standing));

/// Wakes every machine paused mid-turn for no credit whose org can pay again,
/// or a bot's paused for its org leaving Plus or Pro once it is back on one,
/// so its turn finishes with no message needed; run each minute by the wake
/// job. An org still out is skipped until a later minute; a refusal for any
/// other reason (the cap, say) is tried again next minute too. A starter who
/// left the org has nothing woken.
export async function wakeFunded(cloud: Cloud, origin: string) {
  const { rows } = await pool.query<Row>(
    `select ${ROW_C} from cloud_machine c where c.state = 'paused' and c."resumeTurn" and c.host = 'cloud' and ${memberOf(`c."userId"`)} order by c."updatedAt"`,
  );
  const standings = new Map<string, Standing | null>();
  for (const row of rows) {
    if (!standings.has(row.organizationId)) standings.set(row.organizationId, await cloud.billing.standing(row.organizationId));
    if (!canRun(standings.get(row.organizationId)!, row.kind === "bot")) continue;
    try {
      await resumeRow(cloud, row, origin);
    } catch (e) {
      console.error(`cloud ${row.id}: not woken to finish its turn:`, e);
    }
  }
}

/// Why a bot's routine couldn't wake it, as the line its chat shows.
function skipLine(org: string, standing: Standing | null) {
  if (!standing) return `Skipped: ${org} has no Cloud plan or credit.`;
  if (!botsAllowed(standing)) return `Skipped: ${org} isn't on Plus or Pro.`;
  return `Skipped: ${org} is out of Cloud time.`;
}

/// Wakes every paused bot whose next routine is under [`WAKE_LEAD`] away, so
/// it starts on time with no computer of the user's awake (#258); run each
/// minute by the wake job. With the org's awake cap full the routine waits,
/// tried each minute, and its chat says so. With the org unable to pay it is
/// skipped, its line kept until the machine next wakes and asks; the bot's
/// next routine stays where it was, so the first wake once the org can pay
/// again lets the machine note the skips and name its next one. A starter
/// who left the org has nothing woken.
export async function wakeDue(cloud: Cloud, origin: string) {
  const { rows } = await pool.query<Row & { orgName: string }>(
    `select ${ROW_C}, o.name as "orgName" from cloud_machine c join organization o on o.id = c."organizationId"
      where c.kind = 'bot' and c.state = 'paused' and c."wakeAt" <= now() + make_interval(secs => $1) and ${memberOf(`c."userId"`)}
      order by c."wakeAt"`,
    [WAKE_LEAD],
  );
  const standings = new Map<string, Standing | null>();
  for (const row of rows) {
    if (!standings.has(row.organizationId)) standings.set(row.organizationId, await cloud.billing.standing(row.organizationId));
    const standing = standings.get(row.organizationId)!;
    const due = row.wakeAt!.toISOString();
    if (!canRun(standing, true)) {
      await skipRoutines(row, due, skipLine(row.orgName, standing));
      continue;
    }
    try {
      await resumeRow(cloud, row, origin);
      countBot("cloud_bot_routine", { outcome: "woken" });
    } catch (e) {
      if (e instanceof Refused && e.code === "machine_cap") {
        const { rowCount } = await pool.query(
          `update cloud_machine set routines = coalesce(routines, '{}'::jsonb) || jsonb_build_object('waiting', $2::text)
            where id = $1 and state = 'paused' and not coalesce(routines ? 'waiting', false)`,
          [row.id, due],
        );
        if (rowCount) countBot("cloud_bot_routine", { outcome: "waiting" });
      } else if (e instanceof Refused && ["no_plan", "bots_need_plan", "out_of_time"].includes(e.code)) {
        await skipRoutines(row, due, skipLine(row.orgName, standings.get(row.organizationId)!));
      } else {
        console.error(`cloud ${row.id}: not woken for its routine:`, e);
      }
    }
  }
}

/// Opens a stretch of skipped routines on a paused bot, once: its first
/// skipped routine's time and line. Counted once per stretch.
async function skipRoutines(row: Row, due: string, line: string) {
  const { rowCount } = await pool.query(
    `update cloud_machine set routines = (coalesce(routines, '{}'::jsonb) - 'waiting') || jsonb_build_object('skipped', jsonb_build_object('from', $2::text, 'line', $3::text))
      where id = $1 and state = 'paused' and (routines is null or not (routines ? 'skipped') or routines -> 'skipped' ? 'until')`,
    [row.id, due, line],
  );
  if (rowCount) countBot("cloud_bot_routine", { outcome: "skipped" });
}

/// Restarts a bot's machine at another size: `{size, restart?}` (#258). A
/// busy bot, by its last heartbeat, is refused `bot_busy` unless `restart` is
/// true, so the app asks first. Awake, its run moves to the new size's rate;
/// paused, the restart is a wake, with a wake's checks. Its starter or the
/// org's owners and admins may.
export async function resizeMachine(cloud: Cloud, userId: string, id: string, body: unknown, headers?: Headers) {
  const b = (body ?? {}) as Record<string, unknown>;
  if (!isSize(b.size)) throw new Refused(400, "invalid_size", "That isn't a machine size.");
  const size = b.size;
  const row = await deletableRow(userId, id);
  if (!row || row.state === "deleted") throw gone();
  if (row.retirement) throw retirementBusy();
  if (row.kind !== "bot") throw new Refused(409, "not_a_bot", "Only a bot's machine changes size.");
  const view = (m: { state: string; url: string | null }) => ({ machine: { id, size, state: m.state, url: m.url, token: serveToken(cloud, id) } });
  if (row.size === size) return view({ state: row.state === "awake" ? "running" : "stopped", url: null });
  await checkOffered(cloud.provider, size);
  const standing = await cloud.billing.standing(row.organizationId);
  if (standing && !allows(PLANS[standing.plan], size)) throw sizeNotInPlan(size);
  const awake = row.state === "awake";
  if (awake && row.idleSince === null && b.restart !== true) {
    throw new Refused(409, "bot_busy", `${row.title ?? "This bot"} is working. Changing its size restarts its machine.`);
  }
  let m = row.providerId ? await cloud.provider.get(row.providerId) : null;
  if (!m) throw gone();
  if (awake) {
    m = await cloud.provider.resize(m, specOf(size)).catch(sizeRefused(size));
    await moveRun(row.organizationId, { machineId: id, userId: row.userId, size });
    await pool.query(`update cloud_machine set size = $2, "idleSince" = null, "updatedAt" = now() where id = $1`, [id, size]);
  } else {
    const run = await admit(cloud.billing, row.organizationId, { machineId: id, userId: row.userId, size, from: "paused", bot: true });
    try {
      m = await cloud.provider.resize(m, specOf(size)).catch(sizeRefused(size));
    } catch (e) {
      if (run.opened) {
        await cancelRun(run.id);
        await pool.query(`update cloud_machine set state = 'paused', "updatedAt" = now() where id = $1 and state = 'awake'`, [id]);
      }
      throw e;
    }
    await pool.query(
      `update cloud_machine set size = $2, "idleSince" = null, "pausedFor" = null, "resumeTurn" = false, "wakeAt" = null, "updatedAt" = now() where id = $1`,
      [id, size],
    );
  }
  countBot("cloud_bot_resized", { size }, headers);
  return view(m);
}

/// Deletes a machine and its snapshot for good, then marks the row deleted,
/// which stays as its runs' record: a settled task's, or a deleted bot's
/// (#258), with the tasks its machine started. Each step answers the same
/// when already done, so the app asks again after a failure and nothing of
/// the task is left behind. A machine already deleted after 30 days with no
/// plan or credit stays listed until then, and this takes it off the list.
/// `leftOnBoat` says a machine on the user's Boat stayed there, since their
/// Boat couldn't be reached as its account.
export async function deleteMachine(cloud: Cloud, userId: string, id: string, headers?: Headers, expected?: string) {
  const row = await deletableRow(userId, id);
  if (!row) {
    if (expected !== undefined) throw gone();
    return {};
  }
  if (!row.retirement && row.state === "deleted" && !row.providerId && !row.saved?.snapshot && !row.saved?.obsoleteSnapshotIds?.length) {
    if (row.deletedFor === "left_on_boat") return { leftOnBoat: true };
    await pool.query(`update cloud_machine set "deletedFor" = null where id = $1 and xmin::text = $2`, [id, row.revision]);
    return {};
  }
  const dropped = await dropRow(cloud, row, null, expected);
  if (dropped.marked && row.kind === "bot") countBot("cloud_bot_deleted", { why: "deleted" }, headers);
  return dropped.leftOnBoat ? { leftOnBoat: true } : {};
}

async function retirementStatus(cloud: Cloud, row: RetirementRow | null, expected?: string) {
  if (!row) throw gone();
  if (!row.retirement && row.state === "deleted" && row.deletedFor !== "left_on_boat" && !row.providerId &&
      !row.saved?.snapshot && !row.saved?.obsoleteSnapshotIds?.length) return { retirement: "retired" };
  verifyRetirementOwner(row, expected);
  if (row.retirement) {
    const provider = row.retirement.ownerFinished ? null : await reachable(cloud, row);
    if (!provider && !row.retirement.ownerFinished) return { retirement: "left_on_boat" };
    if (!await finishRetirement(cloud, provider, row)) return { retirement: "unverified" };
    return { retirement: "retired" };
  }
  // A wake can have no new provider ID yet. The saved machine's ID only applies to a stopped row.
  const providerId = retirementProviderId(row);
  if (providerId) {
    const provider = await reachable(cloud, row);
    const result = provider && await provider.lookup(providerId);
    if (result?.kind === "unverified" || (!row.providerId && result?.kind === "managed")) return { retirement: "unverified" };
    if (provider && result?.kind === "absent") {
      if (row.saved?.obsoleteSnapshotIds?.length || (row.saved?.snapshot &&
          (!row.saved.ready || await provider.snapshotState(row.saved.snapshot) !== null))) {
        return { retirement: "unverified" };
      }
      return { retirement: await finishAbsentRetirement(row, row.openRunId) ? "retired" : "unverified" };
    }
  }
  return { retirement: row.deletedFor === "left_on_boat" ? "left_on_boat" : "active" };
}

/// Confirms retirement from the control plane without requiring the owner server.
export async function machineRetirement(cloud: Cloud, userId: string, id: string, expected?: string) {
  return retirementStatus(cloud, await deletableRow(userId, id), expected);
}

/// A task's machine the bot on `bot` started (#258), while its starter still
/// belongs to the org: all a bot's machine may wake or delete.
async function botTask(bot: Row, id: unknown, includeDeleted = false): Promise<RetirementRow | null> {
  if (bot.kind !== "bot") throw new Refused(403, "not_a_bot", "Only a bot's machine starts tasks of its own.");
  if (typeof id !== "string") throw new Refused(400, "invalid_id", "Name the task's machine.");
  const { rows } = await pool.query<RetirementRow>(
    `select ${RETIREMENT_ROW} from cloud_machine c where c.id = $1 and c."botId" = $2 and c.kind = 'task' and c.host = 'cloud' and ($3 or c.state <> 'deleted') and ${memberOf(`c."userId"`)}`,
    [id, bot.id, includeDeleted],
  );
  return rows[0] ?? null;
}

/// Checks a task machine the authenticated bot was authorized to retire.
export async function botTaskRetirement(cloud: Cloud, bot: Row, id: unknown, expected?: string) {
  return retirementStatus(cloud, await botTask(bot, id, true), expected);
}

/// Wakes a task's machine the bot on `bot` started, as its starter would.
export async function wakeBotTask(cloud: Cloud, bot: Row, id: unknown, origin: string) {
  const row = await botTask(bot, id);
  if (!row) throw gone();
  return resumeRow(cloud, row, origin);
}

/// Deletes a task's machine the bot on `bot` started; one already gone is done.
export async function dropBotTask(cloud: Cloud, bot: Row, id: unknown, expected?: string) {
  const row = await botTask(bot, id, expected !== undefined);
  if (!row && expected !== undefined) throw gone();
  if (row && (row.state !== "deleted" || row.retirement || row.providerId || row.saved?.snapshot || row.saved?.obsoleteSnapshotIds?.length)) {
    await dropRow(cloud, row, null, expected);
  }
}

/// A bot's machine whose bot was deleted there deletes itself (#258), so the
/// machine goes whichever client deleted the bot.
export async function retireMachine(cloud: Cloud, row: Row) {
  if (row.kind !== "bot") throw new Refused(409, "not_a_bot", "Only a bot's machine goes with its bot.");
  const { rows: [current] } = await pool.query<Row>(`select ${ROW_C} from cloud_machine c where c.id = $1`, [row.id]);
  if (!current) throw gone();
  if ((await dropRow(cloud, current, null, row.providerId ?? undefined)).marked) countBot("cloud_bot_deleted", { why: "deleted" });
}

/// Deletes a machine and its snapshot at the provider, then marks its row
/// deleted, `deletedFor` saying why where Wain did it rather than a settle.
/// A machine on a Boat that can't be reached is left to it (`left_on_boat`):
/// Boat stops it at its own idle limit, and the task is the user's to let go.
/// `marked` is true for the call that marked the row, so two deletes at once
/// count it once. A bot's machine takes the task machines it started with it.
export async function dropRow(cloud: Cloud, row: Row, deletedFor: "lapsed" | null = null, expected?: string) {
  verifyRetirementOwner(row, expected);
  if (row.retirement?.ownerFinished) {
    await finishRetirement(cloud, null, row);
    return { marked: false, leftOnBoat: false };
  }
  const provider = await reachable(cloud, row);
  if (!provider) {
    if (row.retirement || row.state === "deleted") return { marked: false, leftOnBoat: true };
    const { rowCount } = await pool.query(
      `update cloud_machine set state = 'deleted', "deletedFor" = 'left_on_boat', "updatedAt" = now()
        where id = $1 and xmin::text = $2 and retirement is null
          and ($3::text is null or $3 = coalesce("providerId", case when state = 'saved' then saved->>'previousProviderId' end))`,
      [row.id, row.revision, expected ?? null],
    );
    if (!rowCount) throw retirementBusy();
    return { marked: true, leftOnBoat: true };
  }
  if (!row.retirement) await lookupMachine(provider, row.providerId ?? row.saved?.previousProviderId ?? null);
  const claimed = await claimRetirement(provider, row, deletedFor, expected);
  if (!await finishRetirement(cloud, provider, claimed)) throw retirementBusy();
  return { marked: !claimed.retirement?.ownerFinished, leftOnBoat: false };
}

/// The org's role for `userId`, refused where they aren't a member.
async function roleIn(userId: string, orgId: string): Promise<{ name: string; manage: boolean }> {
  const { rows } = await pool.query<{ name: string; role: string }>(
    `select o.name, m.role from member m join organization o on o.id = m."organizationId" where m."userId" = $1 and o.id = $2`,
    [userId, orgId],
  );
  if (!rows[0]) throw new Refused(404, "not_found", "No such organization.");
  return { name: rows[0].name, manage: rows[0].role.split(",").some((r) => ["owner", "admin"].includes(r.trim())) };
}

/// One bot on Cloud as the Bots card lists it: its face and name, size and
/// state, its line, and its time awake and cost this billing period (this
/// calendar month, UTC, for an org with no plan). `mine` says whether its
/// chat is the reader's to open.
export type BotRow = {
  id: string;
  name: string | null;
  avatar: Avatar;
  size: string;
  phase: MachineView["phase"];
  pausedFor: PausedFor | null;
  line: BotLine | null;
  seconds: number;
  cents: number;
  mine: boolean;
};

/// Settings → Cloud → Bots for one org, for any member (#258): the default
/// size for bots, whether the reader may change it, since when its hours
/// count, and every bot on Cloud in the org, a lapsed one too until its
/// starter deletes it.
export async function orgBots(cloud: Cloud, userId: string, orgId: string, now = new Date()) {
  const { manage } = await roleIn(userId, orgId);
  const { rows } = await pool.query<Listed>(
    `select ${ROW_C}, c.avatar, c."updatedAt", c."deletedFor", c."awakeSince" from cloud_machine c
      where c."organizationId" = $1 and c.kind = 'bot'
        and (c.state <> 'deleted' or c."deletedFor" = 'lapsed')
      order by c."createdAt"`,
    [orgId],
  );
  const { rows: period } = await pool.query<{ periodStart: Date }>(`select "periodStart" from cloud_billing where "organizationId" = $1`, [orgId]);
  const from = period[0]?.periodStart ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const spend = await machineSpend(rows.map((r) => r.id), now.getTime(), from.getTime());
  const org = (await orgContext(cloud, [orgId])).get(orgId)!;
  return {
    defaultSize: await botSize(orgId),
    manage,
    // Where the hours and costs start counting: the billing period's start.
    since: from.toISOString(),
    bots: rows.map((r): BotRow => {
      const { seconds, cents } = spend.get(r.id)!;
      return {
        id: r.id,
        name: r.title,
        avatar: r.avatar,
        size: r.size,
        phase: r.state as MachineView["phase"],
        pausedFor: r.state === "paused" ? r.pausedFor : null,
        line: botLine(r, org, now.getTime()),
        seconds: Math.round(seconds),
        cents: Math.round(cents * 100) / 100,
        mine: r.userId === userId,
      };
    }),
  };
}

/// `{defaultSize}`: the size a bot made on Cloud in this org starts at. Its
/// owners and admins alone may, and only a size its plan takes.
export async function setBotSize(cloud: Cloud, userId: string, orgId: string, body: unknown) {
  const size = (body as { defaultSize?: unknown } | null)?.defaultSize;
  if (!isSize(size)) throw new Refused(400, "invalid_size", "That isn't a machine size.");
  const { name, manage } = await roleIn(userId, orgId);
  if (!manage) throw new Refused(403, "not_admin", `Only an owner or admin of ${name} can change this.`);
  const standing = await cloud.billing.standing(orgId);
  if (standing && !allows(PLANS[standing.plan], size)) throw sizeNotInPlan(size);
  await pool.query(
    `insert into cloud_settings (id, "organizationId", "botSize", "updatedAt") values ($1, $2, $3, now())
     on conflict ("organizationId") do update set "botSize" = excluded."botSize", "updatedAt" = now()`,
    [crypto.randomUUID(), orgId, size],
  );
  return { defaultSize: size };
}
