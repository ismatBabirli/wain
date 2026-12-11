import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../db.ts";
import type { Billing } from "./billing.ts";
import { type BoatSetup, boatConnection } from "./boat-account.ts";
import { refusalResponse } from "./github.ts";
import { botsAllowed, seen } from "./meter.ts";
import { type Machine, type Plan, type Provider, ProviderError } from "./provider.ts";
import { Refused } from "./refused.ts";
import { retirementBusy, sweepRetirements } from "./retirement.ts";
import type { Vault } from "./vault.ts";

/// Wain Cloud's control plane, the machine's side: heartbeats, pauses, disks,
/// and the sweep that saves a task idle a day (`machines.ts` is the user's
/// side). One machine per task, owned by the user who started it and billed
/// to the repo's org, or one per bot on Cloud (#258), billed to the bot's org.
/// A machine is a `cloud_machine` row whose id outlives the provider's
/// machine under it: saved, its disk is a snapshot and the provider's machine
/// is deleted, then made again from the snapshot at the next message. A bot's
/// is never saved: it only pauses, memory kept, and wakes for its routines.
/// A row's `host` says whose machine it is: Wain's provider's, or the
/// starter's own Boat (#260), which Wain neither bills, caps, saves nor
/// deletes for lapsing, since Boat bills it and keeps its disk.

/// `WAIN_CLOUD_IMAGE` names another saved image, a staging build of it say.
export const PLAN: Plan = { image: process.env.WAIN_CLOUD_IMAGE || "wain-cloud", port: 7417, idleSeconds: 900 };

/// Idle time, off the machine's own report, before it is paused.
export const PAUSE_AFTER = 600;
/// Idle time before a paused task is saved and its machine deleted.
export const SAVE_AFTER = 86_400;
/// A machine awake this long with no heartbeat is broken or lost: paused,
/// its run closed at the last beat.
const SILENT = 15 * 60;
/// How long after a wake a provider's "paused" is taken for lag, not a stop.
const WAKING = 120;
const MANUAL_PAUSE_TIMEOUT = 60;
/// How early a paused bot is woken for its routine, and how long before one
/// an idle bot stays awake: the wake job's minute and a resume's seconds.
export const WAKE_LEAD = 120;

/// `later` runs work after the answer has gone (Next's `after`); without it,
/// as in tests, the work is awaited in line. `boat` is Your Boat as this
/// deployment reaches it, null where it is off.
export type Cloud = {
  provider: Provider;
  secret: string;
  billing: Billing;
  vault: Vault;
  later?: (work: () => Promise<void>) => void;
  boat?: BoatSetup | null;
};

/// Derived, never stored: each machine's serve token and heartbeat secret
/// come from `WAIN_CLOUD_SECRET` and the row's id, so one machine's token
/// opens no other, and a restored machine is handed the same two. Rotating
/// the secret strands every machine.
const derive = (secret: string, what: string) => createHmac("sha256", secret).update(what).digest("hex");
export const serveToken = (c: Cloud, id: string) => derive(c.secret, `serve-token:${id}`);
export const machineSecret = (c: Cloud, id: string) => derive(c.secret, `machine:${id}`);

export function same(a: string, b: string) {
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(a), hash(b));
}

export function bearer(req: Request) {
  const auth = req.headers.get("authorization") ?? "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
}

export const error = (status: number, error: string, message?: string, details: Record<string, unknown> = {}) =>
  Response.json(message ? { error, message, ...details } : { error, ...details }, { status });

/// Why a machine is paused. `no_credit` is the org running out, which the
/// header says, and which wakes a machine cut off mid-turn by itself once the
/// org can pay again (`resumeTurn`); `plan` is a bot's org leaving Plus or
/// Pro, which wakes it the same way once the org is back on one.
export type PausedFor = "idle" | "silent" | "no_credit" | "plan" | "manual" | "manual_pending" | "manual_failed";

/// A bot's routines Cloud held back while its machine slept: `waiting`, when
/// one fell due with the org's awake cap full, and `skipped`, a stretch whose
/// routines fell due while the org couldn't pay, from `from` until the wake
/// that ended it (`until`), with the line the bot's chat shows for each.
export type Routines = { waiting?: string; skipped?: { from: string; until?: string; line: string } } | null;

/// A task's disk in the provider's snapshot, by name: asked for at `asked`,
/// `ready` once a machine can be made from it. Sweep records the machine it clears for retirement reconciliation.
export type Saved = {
  snapshot: string | null;
  ready?: boolean;
  asked?: number;
  previousProviderId?: string;
  attempt?: { request: string };
  snapshotIds?: string[];
  obsoleteSnapshotIds?: string[];
  wake?: { id: string; runId: string; providerId?: string; confirmed?: true; restoreOrigin?: string; dispatched?: true };
  /// Once a wake is accepted, this image cannot replace the live disk during idle saving.
  fallback?: true;
  /// Older rows could mark discard before readiness and still need their fallback.
  discard?: boolean;
  cleanupSnapshotIds?: string[];
  legacySave?: { snapshot: string; providerId: string; asked?: number; attempt?: { request: string } };
} | null;
export type RetirementClaim = {
  ticket: string;
  providerId: string | null;
  saved: Saved;
  state: Row["state"];
  snapshotIds: string[] | null;
  runId: string | null;
  deletedFor: "lapsed" | null;
  cascade?: { id: string; providerId: string | null; snapshot: string | null }[];
  ownerFinished?: boolean;
};

export type Host = "cloud" | "boat";

export type Row = {
  id: string;
  organizationId: string;
  userId: string | null;
  kind: "task" | "bot";
  slug: string;
  /// The repo's GitHub id, null on a machine made before ids were kept.
  repoId: string | null;
  size: string;
  /// The task's title, or the bot's name.
  title: string | null;
  host: Host;
  boatAccountId: string | null;
  state: "awake" | "paused" | "saved" | "deleted";
  providerId: string | null;
  providerStart: { key: string; operation?: string } | null;
  saved: Saved;
  retirement: RetirementClaim | null;
  revision: string;
  idleSince: Date | null;
  pausedFor: PausedFor | null;
  manualPauseId: string | null;
  resumeTurn: boolean;
  wakeAt: Date | null;
  routines: Routines;
  diskFull: boolean;
};

export const ROW = `id, "organizationId", "userId", kind, slug, "repoId", size, title, host, "boatAccountId", state, "providerId", "providerStart", saved, retirement, xmin::text as revision, "idleSince", "pausedFor", "manualPauseId", "resumeTurn", "wakeAt", routines, "diskFull"`;
/// `ROW` with every column on `c.`, for a join.
export const ROW_C = ROW.split(", ")
  .map((c) => `c.${c}`)
  .join(", ");

/// The provider a row's machine lives at: Wain's, or its starter's Boat,
/// refused where that Boat can't be reached as the one the machine was made on.
export async function providerFor(cloud: Cloud, row: Pick<Row, "host" | "userId" | "boatAccountId">): Promise<Provider> {
  return row.host === "boat" ? (await boatConnection(cloud, row.userId, row.boatAccountId)).provider : cloud.provider;
}

/// [`providerFor`], or null where the row's Boat can't be reached: what a
/// job that can leave the machine to Boat's own idle stop wants.
export async function reachable(cloud: Cloud, row: Pick<Row, "host" | "userId" | "boatAccountId">): Promise<Provider | null> {
  return providerFor(cloud, row).catch((e) => {
    if (e instanceof Refused) return null;
    throw e;
  });
}

/// A new save has its own provider name, even when an earlier attempt failed.
export const snapshotName = (id: string, request?: string) => request ? `wain-task-save-${request}` : `wain-task-${id}`;

/// A legacy name reused across requests cannot establish which attempt completed.
export function boundSnapshotAttempt(id: string, saved: NonNullable<Saved>) {
  const request = saved.attempt?.request;
  return request && saved.snapshot === snapshotName(id, request) ? request : undefined;
}

/// An unbound legacy attempt cannot supply an image or authorize cleanup.
export function retainedLegacySave(saved: Saved): Saved {
  return saved?.legacySave ? { snapshot: null, legacySave: saved.legacySave } : null;
}

const updateSaved = (row: Row, saved: Saved) =>
  pool.query(
    `update cloud_machine set saved = $2 where id = $1 and state = $3 and "providerId" is not distinct from $4
      and saved is not distinct from $5::jsonb and retirement is null`,
    [row.id, saved, row.state, row.providerId, row.saved],
  );

/// Replays cleanup only after the exact wake's readiness proof was committed.
async function reconcileWokenSnapshot(provider: Provider, row: Row, machine?: Machine, retryMissing = false) {
  const saved = row.saved;
  const owner = saved?.wake?.providerId;
  if (!saved?.snapshot || !saved.wake?.confirmed || !owner ||
      owner !== (row.providerId ?? saved.previousProviderId) || (machine && machine.id !== owner)) return;
  const request = boundSnapshotAttempt(row.id, saved);
  if (!saved.ready && !request) {
    const legacySave = saved.legacySave ?? { snapshot: saved.snapshot, providerId: owner, asked: saved.asked, attempt: saved.attempt };
    const { obsoleteSnapshotIds } = saved;
    await updateSaved(row, { snapshot: null, legacySave, obsoleteSnapshotIds });
    return;
  }
  let ids = saved.cleanupSnapshotIds;
  if (!ids) {
    if (!saved.ready) {
      const state = await provider.snapshotState(saved.snapshot);
      if (state === null && request && machine && retryMissing) await provider.snapshot(machine, saved.snapshot, request);
      if (state !== "ready" && state !== "failed") return;
    }
    const current = saved.snapshotIds ?? await provider.snapshotIds(saved.snapshot);
    if (!saved.ready && !current.length) return;
    ids = [...new Set([...current, ...(saved.obsoleteSnapshotIds ?? [])])];
    const cleanup = { ...saved, cleanupSnapshotIds: ids };
    if (!(await updateSaved(row, cleanup)).rowCount) return;
    row = { ...row, saved: cleanup };
  }
  await finishSnapshotCleanup(provider, row);
}

async function finishSnapshotCleanup(provider: Provider, row: Row) {
  const saved = row.saved;
  if (!saved?.wake?.confirmed || !saved.cleanupSnapshotIds ||
      saved.wake.providerId !== (row.providerId ?? saved.previousProviderId)) return;
  const current = await pool.query(
    `select 1 from cloud_machine where id = $1 and state = $2 and "providerId" is not distinct from $3
      and saved = $4::jsonb and retirement is null`,
    [row.id, row.state, row.providerId, saved],
  );
  if (!current.rowCount) return;
  for (const id of saved.cleanupSnapshotIds) await provider.deleteSnapshotById(id);
  await updateSaved(row, retainedLegacySave(saved));
}

/// A missing machine still has a recoverable disk if its exact save finishes.
export async function reconcileMissingMachine(provider: Provider, row: Row, client: Pick<PoolClient, "query"> = pool) {
  let saved = row.saved;
  if (saved?.snapshot && !saved.ready && !saved.wake?.confirmed && boundSnapshotAttempt(row.id, saved)) {
    const state = await provider.snapshotState(saved.snapshot);
    if (state !== "ready" && state !== "failed") return;
    if (state === "ready") {
      const snapshotIds = await provider.snapshotIds(saved.snapshot);
      if (!snapshotIds.length) return;
      saved = { ...saved, ready: true, snapshotIds };
    }
  }
  if (saved && row.providerId) saved = { ...saved, previousProviderId: row.providerId };
  const state = saved?.ready && !saved.wake?.confirmed ? "saved" : "deleted";
  if (state === "saved" && saved?.wake) {
    saved = { ...saved };
    delete saved.wake;
    delete saved.fallback;
  }
  const { rows: [current] } = await client.query<Row>(
    `with missing as (
        update cloud_machine c set state = $2, "providerId" = null, "providerStart" = null, saved = $5, "updatedAt" = now()
          where id = $1 and state = $3 and "providerId" is not distinct from $4
            and saved is not distinct from $6::jsonb and c.xmin::text = $8 and retirement is null returning ${ROW_C}
      ), closed as (
        update machine_run set "endedAt" = greatest("startedAt", coalesce("lastSeenAt", "startedAt"))
          where "machineId" in (select id from missing) and "endedAt" is null and ($7::text is null or id = $7)
      )
      select * from missing`,
    [row.id, state, row.state, row.providerId, saved, row.saved, row.saved?.wake?.runId ?? null, row.revision],
  );
  return current;
}

/// "31 Jan", as the lines about a deletion name the day.
export const shortDay = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/// A time a machine reported, or null for anything not one. Kept within a
/// year either side, so a broken clock can't park a wake for good.
export function dateOf(v: unknown): Date | null {
  if (typeof v !== "string" || v.length > 40) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) && Math.abs(t - Date.now()) < 366 * 86_400_000 ? new Date(t) : null;
}

/// Turns a failure into its answer. A refusal keeps its status and line;
/// GitHub's is answered as the GitHub App's routes answer it; a provider's
/// start limit is Cloud being busy; a provider's other 404 or 409 passes;
/// anything else is a 502.
export async function answer(name: string, work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof Refused) return error(e.status, e.code, e.message, e.details);
    const github = refusalResponse(e);
    if (github) return github;
    if (!(e instanceof ProviderError)) throw e;
    console.error(`${name} ${e.status} ${e.code}: ${e.message}`);
    if (e.status === 429) return error(429, "cloud_busy", "Cloud is busy. Try again in a minute.");
    return error([404, 409].includes(e.status) ? e.status : 502, e.code, e.message);
  }
}

/// The row of the provider machine `sandbox`, where the bearer is its own secret.
async function machineRow(cloud: Cloud, req: Request, sandbox: string) {
  const { rows } = await pool.query<Row>(`select ${ROW} from cloud_machine where "providerId" = $1 and state <> 'deleted'`, [sandbox]);
  const row = rows[0];
  return row && same(bearer(req), machineSecret(cloud, row.id)) ? row : null;
}

/// Wraps a route a machine calls: the body's `sandbox` names its provider
/// machine, and the bearer must be that machine's own secret.
export function machineRoute(
  pick: () => Cloud | null,
  handler: (cloud: Cloud, row: Row, body: Record<string, unknown>, req: Request) => Promise<Response>,
) {
  return async (req: Request) => {
    const cloud = pick();
    if (!cloud) return new Response(null, { status: 404 });
    const body = await req.json().catch(() => null);
    if (typeof body?.sandbox !== "string") return error(400, "invalid_body");
    const row = await machineRow(cloud, req, body.sandbox);
    if (!row) return error(401, "unauthorized");
    return answer(cloud.provider.name, () => handler(cloud, row, body, req));
  };
}

/// Pauses an awake machine and ends its run. A machine already paused, or
/// deleted meanwhile, is left as it is. A pause starts the clock to its save
/// where no idle report did, or a machine last seen busy would never be saved.
/// A Boat out of reach is left to stop the machine itself, at its own idle
/// limit, which only a heartbeat moves on.
export async function pauseRow(cloud: Cloud, row: Row, why: PausedFor, resumeTurn = false) {
  if (row.retirement || row.pausedFor === "manual_pending") return;
  const provider = await reachable(cloud, row);
  await withMachineTransition(row.id, async (client) => {
    const current = await transitionRow(client, row);
    if (current?.state !== "awake" || current.retirement || current.pausedFor === "manual_pending") return;
    const m = provider && current.providerId ? await provider.get(current.providerId) : null;
    if (current.providerStart && m?.state !== "running") return;
    if (m) await provider!.pause(m);
    await client.query(
      `with paused as (
        update cloud_machine set state = 'paused', "providerStart" = null, "pausedFor" = $2, "resumeTurn" = $3,
            "idleSince" = coalesce("idleSince", now()), "updatedAt" = now()
         where id = $1 and state = 'awake' and retirement is null and "pausedFor" is distinct from 'manual_pending'
           and "providerId" is not distinct from $4
         returning id
      ) update machine_run set "endedAt" = greatest("startedAt", now())
        where "machineId" in (select id from paused) and "endedAt" is null`,
      [row.id, why, resumeTurn, current.providerId],
    );
  }, false);
}

/// Holds the same machine lock through a provider transition and its accounting.
export function withMachineTransition<T>(id: string, work: (client: PoolClient) => Promise<T>): Promise<T>;
export function withMachineTransition<T>(id: string, work: (client: PoolClient) => Promise<T>, wait: false): Promise<T | undefined>;
export async function withMachineTransition<T>(id: string, work: (client: PoolClient) => Promise<T>, wait = true) {
  const client = await pool.connect();
  const key = `wain-provider-transition:${id}`;
  let locked = false;
  try {
    if (wait) {
      await client.query("select pg_advisory_lock(hashtextextended($1, 0))", [key]);
      locked = true;
    } else {
      const { rows: [attempt] } = await client.query<{ ok: boolean }>("select pg_try_advisory_lock(hashtextextended($1, 0)) as ok", [key]);
      locked = attempt.ok;
      if (!locked) return;
    }
    return await work(client);
  } finally {
    const unlocked = !locked || await client.query<{ ok: boolean }>(
      "select pg_advisory_unlock(hashtextextended($1, 0)) as ok", [key],
    ).then(({ rows }) => rows[0]?.ok === true, () => false);
    client.release(!unlocked);
  }
}

/// Confirms suspension and closes the same run in one statement, before a wake can claim the row.
async function confirmManualPause(row: Row, machine: Machine | undefined | null, client: Pick<PoolClient, "query">): Promise<boolean> {
  if (machine?.state !== "stopped" || row.providerStart ||
      (row.pausedFor !== "manual_pending" && row.pausedFor !== "manual_failed")) return false;
  const { rowCount } = await client.query(
    `with paused as (
       update cloud_machine set state = 'paused', "pausedFor" = 'manual', "resumeTurn" = false, "idleSince" = now(), "updatedAt" = now()
        where id = $1 and state = 'awake' and "providerId" = $2 and "manualPauseId" = $3 and "providerStart" is null
          and retirement is null and "pausedFor" in ('manual_pending', 'manual_failed')
        returning id
     ), closed as (
       update machine_run set "endedAt" = greatest("startedAt", now()) from paused
        where "machineId" = paused.id and "endedAt" is null
     ) select id from paused`,
    [row.id, row.providerId, row.manualPauseId],
  );
  return rowCount === 1;
}

/// Rechecks a listed stop under the provider lock before settling the pause.
export async function reconcileManualPause(cloud: Cloud, row: Row, observed: Machine | undefined | null) {
  if ((!row.providerStart && observed?.state !== "stopped") || !row.providerId || row.retirement ||
      (row.pausedFor !== "manual_pending" && row.pausedFor !== "manual_failed")) return false;
  return await withMachineTransition(row.id, async (client) => {
    const current = await transitionRow(client, row);
    if (!current?.providerId || current.retirement || current.manualPauseId !== row.manualPauseId) return false;
    return progressManualPause(cloud.provider, current, await cloud.provider.get(current.providerId), client);
  }, false) ?? false;
}

async function progressManualPause(provider: Provider, row: Row, machine: Machine | null, client: PoolClient, requested = false) {
  if (!machine) return false;
  if (row.providerStart && machine.state !== "running") {
    if (!await providerStartEnded(provider, row, machine)) return false;
    if (machine.state !== "stopped") {
      await settleProviderStart(row, client);
      return false;
    }
  }
  if ((requested || row.providerStart) && machine.state !== "stopped" && machine.state !== "stopping") {
    machine = await provider.pause(machine);
  }
  if (row.providerStart) {
    await client.query(`update cloud_machine set "providerStart" = null
      where id = $1 and "providerId" = $2 and "manualPauseId" = $3 and retirement is null`,
    [row.id, row.providerId, row.manualPauseId]);
    row = { ...row, providerStart: null };
  }
  return confirmManualPause(row, machine, client);
}

async function transitionRow(client: PoolClient, expected: Row) {
  const { rows: [row] } = await client.query<Row>(`select ${ROW_C} from cloud_machine c
    where c.id = $1 and c."providerId" is not distinct from $2`, [expected.id, expected.providerId]);
  return row;
}

/// A provider that never confirms a stop leaves the live run open and the pause retryable.
export async function expireManualPause(row: Row, client: Pick<PoolClient, "query"> = pool) {
  if (row.pausedFor !== "manual_pending") return false;
  const { rowCount } = await client.query(
    `update cloud_machine set "pausedFor" = 'manual_failed' where id = $1 and state = 'awake'
      and retirement is null and "manualPauseId" = $2 and "pausedFor" = 'manual_pending'
      and "updatedAt" < now() - make_interval(secs => $3)`,
    [row.id, row.manualPauseId, MANUAL_PAUSE_TIMEOUT],
  );
  return rowCount === 1;
}

/// A task server requests a manual pause only after it has fenced off its next turn.
export async function manualPause(cloud: Cloud, row: Row, body: Record<string, unknown>) {
  if (row.kind !== "task" || row.host !== "cloud" || !row.providerId) return error(404, "unsupported_machine");
  const id = body.id;
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) return error(400, "invalid_body");
  return withMachineTransition(row.id, async (client) => {
    const current = await transitionRow(client, row);
    if (!current?.providerId) return error(404, "unsupported_machine");
    return pauseTask(cloud, current, current.providerId, id, body.status === true, client);
  });
}

async function pauseTask(cloud: Cloud, row: Row, providerId: string, id: string, statusOnly: boolean, client: PoolClient) {
  if (statusOnly) {
    if (row.manualPauseId === id && row.pausedFor === "manual_pending") {
      if (await progressManualPause(cloud.provider, row, await cloud.provider.get(providerId), client)) return Response.json({ status: "paused" });
      if (await expireManualPause(row, client)) return Response.json({ status: "failed" });
    }
    const status = row.manualPauseId !== id ? "unknown"
      : row.pausedFor === "manual_pending" ? "pausing"
      : row.pausedFor === "manual_failed" ? "failed"
      : row.state === "paused" ? "paused" : "resumed";
    return Response.json({ status });
  }
  if (row.retirement) throw retirementBusy();
  if (row.manualPauseId === id && row.pausedFor !== "manual_pending" && row.pausedFor !== "manual_failed") {
    return Response.json({ status: row.state === "paused" ? "paused" : "resumed" });
  }
  const { rowCount } = await client.query(
    `update cloud_machine set "manualPauseId" = $2, "pausedFor" = 'manual_pending', "updatedAt" = now()
      where id = $1 and state = 'awake' and retirement is null and "pausedFor" is distinct from 'manual_pending'
        and ("manualPauseId" is distinct from $2 or "pausedFor" = 'manual_failed')`,
    [row.id, id],
  );
  if (!rowCount) {
    // Idle pause can win between the task fencing its queue and this request reaching Cloud.
    const paused = await client.query(
      `update cloud_machine set "manualPauseId" = $2 where id = $1 and state = 'paused' and retirement is null
        and "manualPauseId" is distinct from $2`,
      [row.id, id],
    );
    return Response.json({ status: paused.rowCount || row.state === "paused" ? "paused" : "pausing" });
  }
  const pending: Row = { ...row, manualPauseId: id, pausedFor: "manual_pending" };
  try {
    const machine = await cloud.provider.get(providerId);
    if (!machine) throw new Refused(404, "machine_gone", "Cloud no longer has this machine.");
    if (await progressManualPause(cloud.provider, pending, machine, client, true)) return Response.json({ status: "paused" });
    // The list and the sweep can confirm the stop while this machine's connection is suspended.
    return Response.json({ status: "pausing" });
  } catch (e) {
    await client.query(
      `update cloud_machine set "pausedFor" = 'manual_failed'
        where id = $1 and state = 'awake' and retirement is null and "manualPauseId" = $2 and "pausedFor" = 'manual_pending'`,
      [row.id, id],
    );
    throw e;
  }
}

/// A disk this full is grown.
const DISK_FULL = 0.9;
/// The most a task's disk grows to: Instabox Pro's per-machine cap.
const MAX_DISK_GB = 200;
/// A bot's disk: where it starts, and the steps it grows by. Included, never
/// billed, so it stops at the last (#258).
export const BOT_DISK_GB = [10, 15, 20];
/// A grow asked for, by row, so a heartbeat a minute apart asks once.
const grown = new Map<string, number>();
const GROW_GAP = 10 * 60_000;

/// The size a disk this full grows to, or null where it is at its most: a
/// task's half again in whole 5 GB up to the cap, a bot's next step.
export function grownDisk(totalGb: number, kind: Row["kind"] = "task"): number | null {
  if (kind === "bot") return BOT_DISK_GB.find((gb) => gb > totalGb + 0.5) ?? null;
  const next = Math.min(MAX_DISK_GB, Math.ceil((totalGb * 1.5) / 5) * 5);
  return next > totalGb + 0.5 ? next : null;
}

/// The line a bot's chat shows once its disk is full at its largest.
export const diskFullLine = () =>
  `This bot's disk is full: ${BOT_DISK_GB.at(-1)} GB is the most a bot's Cloud machine has. Ask it to delete what it no longer needs.`;

/// Grows a machine's disk past `DISK_FULL`, off the heartbeat's report, and
/// marks a bot's full at its largest, answering the line its chat shows the
/// first time it is. Failures are said and left: a plan that sizes no disk
/// refuses every time. A Boat machine's disk comes with its size, so it is
/// never grown.
async function growDisk(cloud: Cloud, row: Row, m: Machine, disk: unknown): Promise<string | null> {
  if (row.host === "boat") return null;
  const d = disk as { usedBytes?: unknown; totalBytes?: unknown } | null;
  const used = Number(d?.usedBytes);
  const total = Number(d?.totalBytes);
  if (!(total > 0) || !(used >= 0)) return null;
  const target = used / total < DISK_FULL ? null : grownDisk(total / 2 ** 30, row.kind);
  let line: string | null = null;
  if (row.kind === "bot") {
    const full = used / total >= DISK_FULL && !target;
    if (full !== row.diskFull) {
      await pool.query(`update cloud_machine set "diskFull" = $2 where id = $1`, [row.id, full]);
      if (full) line = diskFullLine();
    }
  }
  if (!target || Date.now() - (grown.get(row.id) ?? 0) < GROW_GAP) return line;
  grown.set(row.id, Date.now());
  await cloud.provider
    .resizeDisk(m, target)
    .then(() => console.log(`cloud ${row.id}: disk grown to ${target} GB`))
    .catch((e) => console.error(`cloud ${row.id}: disk not grown to ${target} GB: ${e instanceof Error ? e.message : e}`));
  return line;
}

/// A bot's name and face as its machine reports them, kept for its server
/// row and the Bots card, so a rename follows with no client involved.
async function keepBot(row: Row, bot: unknown) {
  const b = bot as { name?: unknown; avatar?: { shape?: unknown; hue?: unknown } | null } | null;
  const name = typeof b?.name === "string" && b.name.trim() ? b.name.trim().slice(0, 200) : null;
  if (!name) return;
  const a = b?.avatar;
  const avatar =
    typeof a?.shape === "string" && a.shape.length <= 32 && typeof a.hue === "number" && Number.isFinite(a.hue) ? { shape: a.shape, hue: a.hue } : null;
  await pool.query(
    `update cloud_machine set title = $2, avatar = $3::jsonb where id = $1 and (title is distinct from $2 or avatar is distinct from $3::jsonb)`,
    [row.id, name, avatar === null ? null : JSON.stringify(avatar)],
  );
}

/// A beat's answer: lines for a bot's chat, where there are any.
const answered = (say: (string | null)[], snapshotWake?: { id: string; url: string }) => {
  const lines = say.filter((l): l is string => !!l);
  if (snapshotWake) return Response.json({ say: lines, snapshotWake: snapshotWake.id, snapshotWakeUrl: snapshotWake.url });
  return lines.length ? Response.json({ say: lines }) : new Response(null, { status: 204 });
};

async function confirmSnapshotWake(provider: Provider, row: Row, machine: Machine, body: Record<string, unknown>) {
  const saved = row.saved;
  const wake = saved?.wake;
  if (!saved?.snapshot || wake?.providerId !== machine.id) return;
  if (!wake.confirmed) {
    if (machine.state !== "running" || !machine.url?.startsWith("wss://") || typeof body.snapshotWake !== "string") return;
    const args = [row.id, row.providerId, saved, wake.runId];
    const current = `id = $1 and "providerId" = $2 and state = 'awake' and saved = $3::jsonb and retirement is null
      and exists (select 1 from machine_run where id = $4 and "machineId" = $1 and "endedAt" is null)`;
    if (body.snapshotWake !== wake.id || body.snapshotWakeUrl !== machine.url) {
      if ((await pool.query(`select 1 from cloud_machine where ${current}`, args)).rowCount) return { id: wake.id, url: machine.url };
      return;
    }
    const confirmed: Saved = { ...saved, wake: { ...wake, confirmed: true } };
    const { rowCount } = await pool.query(`update cloud_machine set saved = $5 where ${current}`, [...args, confirmed]);
    if (!rowCount) return;
    row = { ...row, saved: confirmed };
  }
  await reconcileWokenSnapshot(provider, row, machine);
}

/// Every minute from a machine: `{sandbox, busy, idle, disk?}`, `idle` being
/// its own idle report, and from a bot's `bot` (its name and face) and
/// `nextRoutineAt`. Busy, idle under `PAUSE_AFTER`, or a bot's routine under
/// `WAKE_LEAD` away keeps it awake; past that it is paused. An org with
/// nothing left to spend has it paused whatever it is doing, as has a bot's
/// org off Plus or Pro, and a busy one is woken again by itself once the org
/// can. A disk past 90% is grown. A running owner must echo the challenge
/// for its acknowledged wake before Cloud drops its snapshot. A user's Boat is
/// never paused for credit, and while its Boat can't be reached nothing is
/// kept awake, so Boat stops it at its own idle limit. Answers `{say}`, lines
/// for a bot's chat, where there are any.
export async function heartbeat(cloud: Cloud, row: Row, body: Record<string, unknown>) {
  if (typeof body.busy !== "boolean") return error(400, "invalid_body");
  if (row.retirement) return new Response(null, { status: 204 });
  if (row.state !== "awake") return new Response(null, { status: 204 });
  if (row.pausedFor === "manual_pending") {
    await seen(row.id);
    return new Response(null, { status: 204 });
  }
  const bot = row.kind === "bot";
  const reported = (body.idle as { idleSeconds?: unknown } | undefined)?.idleSeconds;
  // A beat with no idle report keeps the clock already running, or a machine
  // whose report is missing would never pause.
  const since = body.busy
    ? null
    : typeof reported === "number" && Number.isFinite(reported)
      ? new Date(Date.now() - Math.max(0, reported) * 1000)
      : (row.idleSince ?? new Date());
  const idleSeconds = since ? (Date.now() - since.getTime()) / 1000 : 0;
  const wakeAt = bot ? dateOf(body.nextRoutineAt) : null;
  const updated = await pool.query(
    `update cloud_machine set "idleSince" = $2, "wakeAt" = $3, "updatedAt" = now()
      where id = $1 and "providerId" = $4 and retirement is null`,
    [row.id, since, wakeAt, row.providerId],
  );
  if (!updated.rowCount) return new Response(null, { status: 204 });
  if (bot) await keepBot(row, body.bot);
  await seen(row.id);
  if (row.host === "cloud") {
    const standing = await cloud.billing.standing(row.organizationId);
    if (!standing || standing.leftCents <= 0) {
      await pauseRow(cloud, row, "no_credit", body.busy);
      return new Response(null, { status: 204 });
    }
    if (bot && !botsAllowed(standing)) {
      await pauseRow(cloud, row, "plan", body.busy);
      return new Response(null, { status: 204 });
    }
  }
  const provider = await reachable(cloud, row);
  const m = provider && row.providerId ? await provider.get(row.providerId) : null;
  if (!provider || !m) return new Response(null, { status: 204 });
  const snapshotWake = await confirmSnapshotWake(provider, row, m, body).catch((e) => {
    console.error(`cloud ${row.id}: snapshot cleanup still pending:`, e);
    return undefined;
  });
  const full = await growDisk(cloud, row, m, body.disk);
  // A time already past keeps nothing awake, or a stale report would hold the machine up for good.
  const routineSoon = !!wakeAt && Math.abs(wakeAt.getTime() - Date.now()) < WAKE_LEAD * 1000;
  if (snapshotWake || body.busy || idleSeconds < PAUSE_AFTER || routineSoon) {
    if (m.state === "running" || m.state === "starting") await provider.keepAwake(m);
    return answered([full], snapshotWake);
  }
  await pauseRow(cloud, row, "idle");
  return answered([full]);
}

/// A bot's machine asks, before running a routine late, whether Cloud skipped
/// it: `{sandbox, due}`. Skipped where `due` falls in the stretch its org
/// couldn't pay, answered with the line its chat shows; else `{skip: null}`,
/// and it runs, late, as one held for the awake cap does. A stretch is
/// forgotten an hour after the wake that ended it.
export async function routineDue(_cloud: Cloud, row: Row, body: Record<string, unknown>) {
  if (row.kind !== "bot") return error(409, "not_a_bot", "Only a bot's machine has routines on Cloud.");
  const due = dateOf(body.due);
  if (!due) return error(400, "invalid_body");
  const skipped = row.routines?.skipped;
  if (!skipped) return Response.json({ skip: null });
  const from = Date.parse(skipped.from);
  const until = skipped.until ? Date.parse(skipped.until) : Date.now();
  if (Date.now() - until > 3_600_000) {
    await pool.query(`update cloud_machine set routines = nullif(routines - 'skipped', '{}'::jsonb) where id = $1`, [row.id]);
    return Response.json({ skip: null });
  }
  // A slot a little before the stretch began is the one it began with: the
  // wake job notes it at most a minute and `WAKE_LEAD` early.
  const inside = due.getTime() >= from - (WAKE_LEAD + 60) * 1000 && due.getTime() <= until;
  return Response.json({ skip: inside ? skipped.line : null });
}

/// Brings rows in line with the provider, for one user's machines or all. A
/// machine the provider stopped on its own, or one silent past `SILENT`, is
/// paused and its run ended at its last heartbeat; one gone ends its task,
/// unless it was saved. A task paused past `SAVE_AFTER` is snapshotted, and
/// its machine deleted once the snapshot is ready. One paused mid-turn for no
/// credit is kept as it is, to wake and finish. Machines on users' own Boats
/// are read per user, and a user whose Boat can't be reached is skipped.
export async function sweep(cloud: Cloud, userId?: string) {
  await sweepRetirements(cloud, userId);
  // A Boat row has no run; its last write stands in for the wake, which a
  // wake and every heartbeat move.
  const { rows } = await pool.query<SweptRow>(
    `select ${ROW_C}, r."lastSeenAt", coalesce(r."startedAt", case when c.host = 'boat' then c."updatedAt" end) as "wokeAt"
       from cloud_machine c left join machine_run r on r."machineId" = c.id and r."endedAt" is null
      where c.retirement is null and (
        (c.state in ('awake', 'paused') and c."providerId" is not null)
        or (c.host = 'cloud' and c.saved->'wake'->'confirmed' = 'true'::jsonb and c.saved->>'snapshot' is not null)
        or (c.state = 'awake' and c.saved->'wake'->>'restoreOrigin' is not null)
      ) ${userId ? `and c."userId" = $1` : ""}`,
    userId ? [userId] : [],
  );
  const now = Date.now();
  const sweepAll = async (provider: Provider, mine: SweptRow[]) => {
    const listed = new Map((await provider.list()).map((m) => [m.id, m]));
    for (const row of mine) {
      // One machine's failure is said and left to the next sweep.
      await sweepRow(cloud, provider, row, row.providerId ? listed.get(row.providerId) : undefined, now)
        .catch((e) => console.error(`cloud ${row.id}: not swept:`, e));
    }
  };
  const ours = rows.filter((r) => r.host !== "boat");
  if (ours.length) await sweepAll(cloud.provider, ours);
  const boats = Map.groupBy(
    rows.filter((r) => r.host === "boat"),
    (r) => r.userId,
  );
  for (const [owner, mine] of boats) {
    try {
      const conn = await boatConnection(cloud, owner);
      await sweepAll(
        conn.provider,
        mine.filter((r) => !r.boatAccountId || r.boatAccountId === conn.accountId),
      );
    } catch (e) {
      if (!(e instanceof Refused)) console.error(`cloud: ${owner}'s Boat not swept:`, e);
    }
  }
}

type SweptRow = Row & { lastSeenAt: Date | null; wokeAt: Date | null };

/// [`sweep`] for one row at `provider`, `m` its machine where the list has it.
async function sweepRow(cloud: Cloud, provider: Provider, row: SweptRow, m: Machine | undefined, now: number) {
  if (!m && row.providerId) {
    const result = await provider.lookup(row.providerId);
    if (result.kind === "unverified") return;
    if (result.kind === "managed") m = result.machine;
  }
  if (!m && row.providerId) {
    const current = await withMachineTransition(row.id, async (client) => {
      const fresh = await transitionRow(client, row);
      if (!fresh?.providerId || fresh.retirement || (await provider.lookup(fresh.providerId)).kind !== "absent") return;
      return reconcileMissingMachine(provider, fresh, client);
    }, false);
    if (current) {
      console.error(`cloud ${row.id}: ${row.providerId} is gone from ${provider.name}`);
      await reconcileWokenSnapshot(provider, current);
    }
    return;
  }
  if (row.state === "awake" && row.saved?.wake?.restoreOrigin && !row.saved.wake.confirmed && (!m || !m.url)) {
    const { reconcileRestore } = await import("./machines.ts");
    await reconcileRestore(cloud, row);
    return;
  }
  if (!m) {
    await reconcileWokenSnapshot(provider, row);
    return;
  }
  const idleFor = row.idleSince ? (now - row.idleSince.getTime()) / 1000 : 0;
  const idleSave = row.host === "cloud" && row.kind === "task" && !row.resumeTurn && idleFor >= SAVE_AFTER;
  if (row.saved?.wake?.confirmed) {
    const retryMissing = m.state === "running" || (row.state === "paused" && idleSave);
    await reconcileWokenSnapshot(provider, row, m, retryMissing).catch((e) => console.error(`cloud ${row.id}: snapshot cleanup still pending:`, e));
    if (row.state === "paused") return;
  }
  if (row.state === "awake") {
    await settleSweptAwake(provider, row, now);
    return;
  }
  if (!idleSave || row.saved?.wake || row.saved?.fallback || row.saved?.discard) return;
  if (!row.saved?.ready) {
    let saved = row.saved;
    let request = saved ? boundSnapshotAttempt(row.id, saved) : undefined;
    const state = saved?.snapshot && request ? await provider.snapshotState(saved.snapshot) : null;
    if (state === "saving") return;
    if (state !== "ready") {
      // Persist the attempt before asking the provider. A retry of an unreadable reply uses the same idempotency key.
      if (!request || state === "failed") {
        const failedIds = state === "failed" && saved?.snapshot ? await provider.snapshotIds(saved.snapshot) : [];
        if (state === "failed" && !failedIds.length) return;
        const obsoleteSnapshotIds = [...new Set([...(saved?.obsoleteSnapshotIds ?? []), ...failedIds])];
        const legacySave = saved?.legacySave ?? (!request && saved?.snapshot ? {
          snapshot: saved.snapshot, providerId: m.id, asked: saved.asked, attempt: saved.attempt,
        } : undefined);
        request = crypto.randomUUID();
        saved = {
          snapshot: snapshotName(row.id, request), asked: now, attempt: { request },
          ...(obsoleteSnapshotIds.length ? { obsoleteSnapshotIds } : {}),
          ...(legacySave ? { legacySave } : {}),
        };
        const { rowCount } = await updateSaved(row, saved);
        if (!rowCount) return;
      }
      const name = saved?.snapshot;
      if (name) await provider.snapshot(m, name, request).catch((e) => console.error(`cloud ${row.id}: snapshot ${name} not saved:`, e));
      return;
    }
    if (!saved?.snapshot) return;
    const snapshotIds = await provider.snapshotIds(saved.snapshot);
    if (!snapshotIds.length) return;
    const ready = {
      snapshot: saved.snapshot, ready: true, snapshotIds,
      ...(saved.obsoleteSnapshotIds?.length ? { obsoleteSnapshotIds: saved.obsoleteSnapshotIds } : {}),
      ...(saved.legacySave ? { legacySave: saved.legacySave } : {}),
    };
    const { rowCount } = await updateSaved(row, ready);
    if (!rowCount) return;
    row.saved = ready;
  }
  const saved = { ...row.saved, previousProviderId: m.id };
  const { rowCount } = await pool.query(
    `update cloud_machine set state = 'saved', "providerId" = null, saved = $3, "updatedAt" = now()
      where id = $1 and state = 'paused' and "providerId" = $2 and saved is not distinct from $4::jsonb and retirement is null`,
    [row.id, m.id, saved, row.saved],
  );
  if (!rowCount) return;
  // Claimed first, so a wake landing now finds it saved and restores rather
  // than resuming a machine about to go; put back if the delete fails, for
  // the next sweep to try again.
  await provider.delete(m).catch(async (e) => {
    console.error(`cloud ${row.id}: ${row.providerId} not deleted after its save:`, e);
    await pool.query(
      `update cloud_machine set state = 'paused', "providerId" = $2, saved = $3
        where id = $1 and state = 'saved' and "providerId" is null and saved = $4::jsonb and retirement is null`,
      [row.id, m.id, row.saved, saved],
    );
  });
}

/// A sweep only settles current provider evidence once it owns the wake fence.
async function settleSweptAwake(provider: Provider, row: SweptRow, now: number) {
  await withMachineTransition(row.id, async (client) => {
    const { rows: [current] } = await client.query<SweptRow>(
      `select ${ROW_C}, r."lastSeenAt", coalesce(r."startedAt", case when c.host = 'boat' then c."updatedAt" end) as "wokeAt"
        from cloud_machine c left join machine_run r on r."machineId" = c.id and r."endedAt" is null
        where c.id = $1 and c."providerId" = $2 and c.state = 'awake' and c.retirement is null`,
      [row.id, row.providerId],
    );
    if (!current?.providerId) return;
    const machine = await provider.get(current.providerId);
    if (current.pausedFor === "manual_pending" || current.pausedFor === "manual_failed") {
      if (await progressManualPause(provider, current, machine, client)) return;
      if (current.pausedFor === "manual_pending") { await expireManualPause(current, client); return; }
      // A failed pause that cannot confirm falls through: a machine now
      // stopped/error or silent settles like any other awake row below.
    }
    if (!machine) return;
    if (current.providerStart) {
      if (machine.state === "running") {
        await client.query(`update cloud_machine set "providerStart" = null where id = $1 and "providerId" = $2`,
          [current.id, current.providerId]);
      } else if (await providerStartEnded(provider, current, machine)) {
        await settleProviderStart(current, client);
      }
      return;
    }
    const waking = !!current.wokeAt && now - current.wokeAt.getTime() < WAKING * 1000;
    const stopped = !waking && (machine.state === "stopped" || machine.state === "stopping" || machine.state === "error");
    const silent = machine.state !== "starting" && !!current.lastSeenAt && (now - current.lastSeenAt.getTime()) / 1000 > SILENT;
    if ((stopped || silent) && await pauseSweptRow(current, client) && !stopped) {
      await provider.pause(machine).catch((e) => console.error(`cloud ${row.id}: not paused:`, e));
    }
  }, false);
}

/// Checks that the original start failed or its machine later became inactive.
export async function providerStartEnded(provider: Provider, row: Pick<Row, "providerStart">, machine: Machine) {
  if (!row.providerStart || (machine.state !== "error" && machine.state !== "stopped")) return false;
  const operation = row.providerStart.operation;
  if (!provider.startStatus) return machine.state === "error";
  if (!operation) return false;
  const result = await provider.startStatus(machine, operation);
  return result === "failed" || result === "inactive_after_start";
}

/// Closes the prior provider attempt before admitting another wake.
export async function settleProviderStart(row: Row, client: PoolClient, runId?: string) {
  return row.providerStart ? pauseSweptRow(row, client, row.providerStart, runId) : false;
}

/// An older sweep cannot close a run claimed by retirement or an unconfirmed manual stop.
async function pauseSweptRow(row: Row, client: PoolClient, providerStart: Row["providerStart"] = null, runId?: string) {
  const { rowCount } = await client.query(
    `with settled as (
       update cloud_machine set state = 'paused', "providerStart" = null, "updatedAt" = now(),
           "pausedFor" = case when "pausedFor" in ('manual_pending', 'manual_failed') then 'manual_failed' else 'silent' end,
           "idleSince" = coalesce("idleSince", now())
         where id = $1 and state = 'awake' and "providerId" = $2 and retirement is null
           and "pausedFor" is not distinct from $3 and "providerStart" is not distinct from $4::jsonb
           and ($4::jsonb is not null or "pausedFor" is null or "pausedFor" <> 'manual_pending')
           and ($5::text is null or exists (select 1 from machine_run r where r.id = $5 and r."machineId" = $1 and r."endedAt" is null))
         returning id
     ), closed as (
       update machine_run set "endedAt" = greatest("startedAt", coalesce("lastSeenAt", "startedAt")) from settled
         where "machineId" = settled.id and "endedAt" is null and ($5::text is null or machine_run.id = $5)
     ) select id from settled`,
    [row.id, row.providerId, row.pausedFor, providerStart, runId ?? null],
  );
  return rowCount === 1;
}
