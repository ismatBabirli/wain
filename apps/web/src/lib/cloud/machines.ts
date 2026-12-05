import { pool } from "../db.ts";
import { DEFAULT_MACHINE, MACHINES, type MachineId } from "../plans.ts";
import { signInFor } from "./accounts.ts";
import { boatConnection, boatRefusal, CANT_REACH } from "./boat-account.ts";
import { type Cloud, type Host, machineSecret, type PausedFor, providerFor, ROW_C, type Row, reachable, serveToken, sweep } from "./cloud.ts";
import { installationFor } from "./github-app.ts";
import { bind, type Grant, grantKey, isSlug } from "./github.ts";
import { admit, cancelRun, checkOffered, closeRun, isSize, machineSpend, specOf, spentOut, unavailable } from "./meter.ts";
import { baseFor, noteProject } from "./projects.ts";
import { type File, type Machine, ProviderError } from "./provider.ts";
import { Refused } from "./refused.ts";

/// Wain Cloud as a signed-in user drives it: their machines, a new one for a
/// task, waking one, deleting a settled task's. Every call acts for one user
/// and the org their repo belongs to. A machine on the user's own Boat
/// (`host: "boat"`, #260) goes through the same calls with none of Wain's
/// billing: no plan, credit, size limit or awake cap, and Boat's own refusal
/// where Boat says no.

const gone = () => new Refused(404, "not_found", "Wain Cloud no longer has that machine.");

/// How the app reads a machine. `state` is the provider's while awake and
/// `stopped` otherwise, since the app wakes a paused and a saved one the same
/// way; `phase` and `pausedFor` are what the task's header says. `seconds`
/// and `cents` are its time awake and cost so far, over every run, and
/// `perHourCents` the open run's rate, so the menu can count on between
/// listings; all three are null on the user's Boat, which Wain doesn't bill.
/// `deletesAt` is set once the org is inside its last 7 days with no plan or
/// credit (#255); a task deleted for that is listed, `deleted`, until its
/// task is settled, so it can say why. `unreachable` says why a machine on
/// the user's Boat can't be reached now, as its task shows it.
export type MachineView = {
  id: string;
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

/// The user's machines in orgs they still belong to, each with its serve token.
export async function listMachines(cloud: Cloud, userId: string): Promise<{ machines: MachineView[] }> {
  if (Date.now() - (swept.get(userId) ?? 0) > SWEEP_GAP) {
    swept.set(userId, Date.now());
    await sweep(cloud, userId).catch((e) => console.error(`cloud sweep for ${userId}:`, e));
  }
  const { rows } = await pool.query<Row & { updatedAt: Date; deletedFor: string | null }>(
    `select ${ROW_C}, c."updatedAt", c."deletedFor" from cloud_machine c
      where c."userId" = $1 and (c.state <> 'deleted' or c."deletedFor" = 'lapsed') and ${memberOf("$1")} order by c."createdAt"`,
    [userId],
  );
  const listed = rows.some((r) => r.providerId && r.host === "cloud") ? new Map((await cloud.provider.list()).map((m) => [m.id, m])) : new Map();
  const boat = rows.some((r) => r.host === "boat") ? await boatListing(cloud, userId) : null;
  const spend = await machineSpend(rows.map((r) => r.id));
  const { rows: orgs } = await pool.query<{ id: string; name: string; outSince: Date | null }>(
    `select o.id, o.name, b."outSince" from organization o left join cloud_billing b on b."organizationId" = o.id where o.id = any($1)`,
    [[...new Set(rows.map((r) => r.organizationId))]],
  );
  const now = Date.now();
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
        repo: r.slug,
        size: r.size,
        host: r.host,
        state: r.state === "awake" && !down ? (m?.state ?? "starting") : "stopped",
        phase: r.state as MachineView["phase"],
        pausedFor: r.state === "paused" ? r.pausedFor : null,
        url: m?.url ?? null,
        token: serveToken(cloud, r.id),
        seconds: onBoat ? null : Math.round(seconds),
        cents: onBoat ? null : Math.round(cents * 100) / 100,
        perHourCents: onBoat ? null : perHourCents,
        org: { id: r.organizationId, name: org?.name ?? "" },
        deletesAt: !onBoat && deletes !== null && !deleted && deletes - now <= WARN_BEFORE ? new Date(deletes) : null,
        deletedAt: deleted ? r.updatedAt : null,
        deletedFor: deleted ? r.deletedFor : null,
        unreachable: down,
      };
    }),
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

/// The user's orgs holding `slug`'s GitHub owner (#254), by name. The owner
/// is matched by the app installation's account id, since a renamed owner's
/// stored login is stale until someone opens its GitHub card.
export async function orgsHolding(userId: string, slug: string): Promise<{ id: string; name: string }[]> {
  const account = (await installationFor(slug))?.account.id;
  if (account === undefined) return [];
  const { rows } = await pool.query<{ id: string; name: string }>(
    `select distinct o.id, o.name from member m join organization o on o.id = m."organizationId"
      where m."userId" = $1 and exists (
        select 1 from org_github_account g where g."organizationId" = o.id and g."githubAccountId" = $2)
      order by o.name`,
    [userId, account],
  );
  return rows;
}

/// The line a repo no org of the user's holds is refused with, picker and start alike.
export const noOrgLine = (slug: string) => `Connect ${slug.split("/")[0]}'s GitHub to use Cloud.`;

/// The org that pays for `slug` for `userId`: one of their orgs holding the
/// repo's GitHub owner. Two ask which, unless `org` names one of them.
async function orgFor(userId: string, slug: string, org: unknown): Promise<string> {
  const rows = await orgsHolding(userId, slug);
  if (typeof org === "string" && rows.some((r) => r.id === org)) return org;
  if (rows.length === 1) return rows[0].id;
  if (!rows.length) throw new Refused(403, "no_org", noOrgLine(slug));
  throw new Refused(409, "choose_org", "Which organization pays?", { orgs: rows });
}

/// Where a machine heartbeats back to. A local site is out of a machine's
/// reach, so `WAIN_CLOUD_PUBLIC_URL` names a tunnel in front of it.
const callback = (origin: string) => `${(process.env.WAIN_CLOUD_PUBLIC_URL || origin).replace(/\/$/, "")}/api/cloud`;

/// The files a new provider machine starts with, in the order written:
/// wain-serve starts once both exist. The repo's access comes from the Wain
/// GitHub App: a grant the machine trades for an hour's token, and the tag
/// that ties the grant to this machine. A machine whose starter has left
/// wakes with no grant.
async function filesFor(cloud: Cloud, row: { id: string; slug: string }, actor: string | null, origin: string) {
  const github = actor ? await bind(actor, row.slug, grantKey(cloud.secret)) : undefined;
  const files: File[] = [
    { path: ".wain/serve-token", content: serveToken(cloud, row.id) },
    {
      path: ".wain/cloud.json",
      content: JSON.stringify({
        url: callback(origin),
        secret: machineSecret(cloud, row.id),
        kind: "task",
        ...(github && { github: { grant: github.grant, author: github.author } }),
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

/// A new machine for one task: `{repo, org?, size?, task?, agent?, host?}`,
/// billed to the repo's org, `task` its title, `agent` the harness it runs.
/// Refused where the org can't pay, the size is past its plan, or its awake
/// cap is reached, and before anything is written where the user can't push
/// to the repo. `host: "boat"` makes it on the user's own Boat instead, which
/// Boat bills: still bound to the repo's org for its GitHub access, but never
/// billed or capped, and refused with Boat's own reason where Boat says no.
/// The row comes before the provider machine and goes after it: it is the
/// only record of one. The answer's `signIn` says whether `agent` signs in
/// with the user's key or on the machine (#257), null for an agent no key
/// serves. On Wain's own provider, a repo whose project has a base starts
/// from it (#259), and a repo with no project yet gets one.
export async function startMachine(cloud: Cloud, userId: string, origin: string, body: unknown) {
  const b = (body ?? {}) as Record<string, unknown>;
  if (!isSlug(b.repo)) throw new Refused(400, "invalid_repo", "That isn't a GitHub repo.");
  if (b.size !== undefined && b.size !== null && !isSize(b.size)) {
    throw new Refused(400, "invalid_size", `That isn't a machine size. Pick ${MACHINES.map((m) => m.id).join(", ")}.`);
  }
  if (b.host !== undefined && b.host !== null && b.host !== "cloud" && b.host !== "boat") throw new Refused(400, "invalid_host", "That isn't a place to run a machine.");
  const host: Host = b.host === "boat" ? "boat" : "cloud";
  const size: MachineId = isSize(b.size) ? b.size : DEFAULT_MACHINE;
  const title = typeof b.task === "string" ? b.task.slice(0, 200) : null;
  const slug = b.repo;
  const orgId = await orgFor(userId, slug, b.org);
  const boat = host === "boat" ? await boatToStart(cloud, userId) : null;
  const provider = boat?.provider ?? cloud.provider;
  await (boat ? onBoat(checkOffered(provider, size, host === "boat"), userId) : checkOffered(provider, size, host === "boat"));
  const signIn = await signInFor(userId, b.agent);
  const id = crypto.randomUUID();
  const { files, tag, repo } = await filesFor(cloud, { id, slug }, userId, origin);
  await pool.query(
    `insert into cloud_machine (id, "organizationId", "userId", slug, "repoId", size, title, host, "boatAccountId", state, "resumeTurn", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'awake', false, now(), now())`,
    [id, orgId, userId, slug, repo!.id, size, title, host, boat?.accountId ?? null],
  );
  let run: { id: string; opened: boolean } | null = null;
  let made: Machine | null = null;
  try {
    if (!boat) run = await admit(cloud.billing, orgId, { machineId: id, userId, size });
    // A base is a snapshot on Wain's own provider, so a task on a Boat starts bare.
    let base = boat ? null : await baseFor(orgId, repo!.id);
    const create = (image?: string) => provider.create(files, tag, { image, spec: specOf(size) });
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
    if (!boat) await noteProject(cloud, orgId, userId, repo!).catch((e) => console.error(`cloud ${id}: project not noted:`, e));
    return { machine: { id, host, state: made.state, url: made.url, token: serveToken(cloud, id), fromBase: base !== null }, signIn };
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
async function deletableRow(userId: string, id: string): Promise<Row | null> {
  const { rows } = await pool.query<Row>(
    `select ${ROW_C} from cloud_machine c
      where c.id = $1 and (c."userId" = $2 or exists (
        select 1 from member m where m."organizationId" = c."organizationId" and m."userId" = $2 and m.role in ('owner', 'admin')))`,
    [id, userId],
  );
  return rows[0] ?? null;
}

/// Wakes a machine for its next message: resumes a paused one, or makes a
/// saved task's again from its snapshot. A wake is a new run, so it passes
/// the same checks a start does. A snapshot still saving when the machine
/// wakes is dropped: the machine itself carries on.
export async function resumeMachine(cloud: Cloud, userId: string, id: string, origin: string) {
  const row = await starterRow(userId, id);
  if (!row || row.state === "deleted") throw gone();
  return row.host === "boat" ? onBoat(resumeBoat(cloud, row), row.userId) : resumeRow(cloud, row, origin);
}

/// Marks a row's task deleted where its machine is gone, ending any run.
async function lost(id: string) {
  await pool.query(`update cloud_machine set state = 'deleted', "providerId" = null, "updatedAt" = now() where id = $1`, [id]);
  await closeRun(id, true);
}

/// [`resumeMachine`] on the user's Boat: the stopped machine started again,
/// disk as it was. Refused, with Connect again, while their Boat can't be
/// reached as the account the machine was made on. Two wakes at once wake it
/// once: each claims the row over the state it read, and a second resume
/// Boat refuses is answered with the machine the first started.
async function resumeBoat(cloud: Cloud, row: Row) {
  const id = row.id;
  const view = (m: { state: string; url: string | null }) => ({ machine: { id, host: row.host, state: m.state, url: m.url, token: serveToken(cloud, id) } });
  const provider = await providerFor(cloud, row);
  const m = row.providerId ? await provider.get(row.providerId) : null;
  if (!m) {
    await lost(id);
    throw gone();
  }
  const up = (x: Machine | null) => x?.state === "running" || x?.state === "starting";
  const from = row.state === "awake" ? null : row.state;
  if (from) {
    const { rowCount } = await pool.query(
      `update cloud_machine set state = 'awake', "idleSince" = null, "pausedFor" = null, "resumeTurn" = false, "updatedAt" = now()
        where id = $1 and state = $2`,
      [id, from],
    );
    if (!rowCount) return view({ state: "starting", url: m.url });
  }
  if (up(m)) return view(m);
  try {
    return view(await provider.resume(m));
  } catch (e) {
    if (e instanceof ProviderError && e.code === "snapshot_data_expired") {
      await lost(id);
      throw new Refused(404, "not_found", "Boat no longer keeps that machine's disk.");
    }
    const now = await provider.get(m.id).catch(() => null);
    if (up(now)) return view(now!);
    if (from) await pool.query(`update cloud_machine set state = $2, "updatedAt" = now() where id = $1 and state = 'awake'`, [id, from]);
    throw e;
  }
}

/// [`resumeMachine`] for a row already read. Two wakes at once (the app and a
/// phone, say) wake it once: `admit` moves the row to awake with its run, and
/// the second finds the run open and answers the machine as starting.
async function resumeRow(cloud: Cloud, row: Row, origin: string) {
  const id = row.id;
  const view = (m: { state: string; url: string | null }) => ({ machine: { id, state: m.state, url: m.url, token: serveToken(cloud, id) } });
  let m = row.providerId ? await cloud.provider.get(row.providerId) : null;
  if (row.state === "awake") {
    // No provider machine yet: another wake is making it from the snapshot.
    if (!row.providerId) return view({ state: "starting", url: null });
    if (m && (m.state === "running" || m.state === "starting")) return view(m);
  }
  if (!m && !row.saved?.ready) {
    await lost(id);
    throw gone();
  }
  const size = isSize(row.size) ? row.size : DEFAULT_MACHINE;
  const from = row.state === "paused" || row.state === "saved" ? row.state : undefined;
  const run = await admit(cloud.billing, row.organizationId, { machineId: id, userId: row.userId, size, from });
  if (from && !run.opened) return view({ state: "starting", url: m?.url ?? null });
  let made: Machine | null = null;
  try {
    let saved = row.saved;
    if (m) {
      if (m.state !== "running" && m.state !== "starting") m = await cloud.provider.resume(m);
      if (saved) {
        await cloud.provider.deleteSnapshot(saved.snapshot).catch((e) => console.error(`cloud ${id}: snapshot not dropped:`, e));
        saved = null;
      }
    } else {
      // From its snapshot the disk is the task's as it was, conversation and
      // all; the snapshot goes once the new machine beats.
      const { files, tag } = await filesFor(cloud, row, row.userId, origin);
      m = made = await cloud.provider.create(files, tag, { image: row.saved!.snapshot, spec: specOf(size) }).catch(sizeRefused(size));
    }
    const { rowCount } = await pool.query(
      `update cloud_machine set "providerId" = $2, saved = $3, "idleSince" = null, "pausedFor" = null, "resumeTurn" = false, "updatedAt" = now()
        where id = $1 and state = 'awake'`,
      [id, m.id, saved === null ? null : JSON.stringify(saved)],
    );
    // Deleted while it woke.
    if (!rowCount) throw gone();
    return view(m);
  } catch (e) {
    if (made) {
      const left = made;
      await cloud.provider.delete(left).catch((err) => console.error(`cloud ${id}: could not delete ${left.id} after a failed wake`, err));
    }
    if (run.opened) {
      await cancelRun(run.id);
      if (from) await pool.query(`update cloud_machine set state = $2, "updatedAt" = now() where id = $1 and state = 'awake'`, [id, from]);
    }
    throw e;
  }
}

/// Wakes every machine paused mid-turn for no credit whose org can pay again,
/// so its turn finishes with no message needed; run each minute by the wake
/// job. An org still out is skipped until a later minute; a refusal for any
/// other reason (the cap, say) is tried again next minute too. A starter who
/// left the org has nothing woken.
export async function wakeFunded(cloud: Cloud, origin: string) {
  const { rows } = await pool.query<Row>(
    `select ${ROW_C} from cloud_machine c where c.state = 'paused' and c."resumeTurn" and c.host = 'cloud' and ${memberOf(`c."userId"`)} order by c."updatedAt"`,
  );
  const out = new Map<string, boolean>();
  for (const row of rows) {
    if (!out.has(row.organizationId)) out.set(row.organizationId, await spentOut(cloud.billing, row.organizationId));
    if (out.get(row.organizationId)) continue;
    try {
      await resumeRow(cloud, row, origin);
    } catch (e) {
      console.error(`cloud ${row.id}: not woken to finish its turn:`, e);
    }
  }
}

/// Deletes a settled task's machine and its snapshot for good, then marks the
/// row deleted, which stays as its runs' record. Each step answers the same
/// when already done, so the app asks again after a failure and nothing of
/// the task is left behind. `leftOnBoat` says a machine on the user's Boat
/// stayed there, since their Boat couldn't be reached as its account.
export async function deleteMachine(cloud: Cloud, userId: string, id: string) {
  const row = await deletableRow(userId, id);
  // A task deleted for its org's lapse is listed until it is settled: this.
  if (row?.state === "deleted") await pool.query(`update cloud_machine set "deletedFor" = null where id = $1`, [id]);
  if (!row || row.state === "deleted") return {};
  return dropRow(cloud, row);
}

/// Deletes a machine and its snapshot at the provider, then marks its row
/// deleted, `deletedFor` saying why where Wain did it rather than a settle.
/// A machine on a Boat that can't be reached is left to it (`left_on_boat`):
/// Boat stops it at its own idle limit, and the task is the user's to let go.
export async function dropRow(cloud: Cloud, row: Row, deletedFor: "lapsed" | null = null) {
  const provider = await reachable(cloud, row);
  if (provider) {
    const m = row.providerId ? await provider.get(row.providerId) : null;
    if (m) await provider.delete(m);
    if (row.saved) await provider.deleteSnapshot(row.saved.snapshot);
  }
  await pool.query(`update cloud_machine set state = 'deleted', "providerId" = null, saved = null, "deletedFor" = $2, "updatedAt" = now() where id = $1`, [
    row.id,
    provider ? deletedFor : "left_on_boat",
  ]);
  await closeRun(row.id);
  return provider ? {} : { leftOnBoat: true };
}
