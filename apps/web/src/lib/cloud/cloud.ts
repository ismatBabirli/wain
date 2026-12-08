import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { pool } from "../db.ts";
import type { Billing } from "./billing.ts";
import { type BoatSetup, boatConnection } from "./boat-account.ts";
import { refusalResponse } from "./github.ts";
import { botsAllowed, closeRun, seen } from "./meter.ts";
import { type Machine, type Plan, type Provider, ProviderError } from "./provider.ts";
import { Refused } from "./refused.ts";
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
/// `ready` once a machine can be made from it.
export type Saved = { snapshot: string; ready?: boolean; asked?: number } | null;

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
  saved: Saved;
  idleSince: Date | null;
  pausedFor: PausedFor | null;
  manualPauseId: string | null;
  resumeTurn: boolean;
  wakeAt: Date | null;
  routines: Routines;
  diskFull: boolean;
};

export const ROW = `id, "organizationId", "userId", kind, slug, "repoId", size, title, host, "boatAccountId", state, "providerId", saved, "idleSince", "pausedFor", "manualPauseId", "resumeTurn", "wakeAt", routines, "diskFull"`;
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

/// The snapshot a task's machine is saved under. One per task: a later one replaces it.
export const snapshotName = (id: string) => `wain-task-${id}`;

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
  if (row.pausedFor === "manual_pending") return;
  const provider = await reachable(cloud, row);
  const m = provider && row.providerId ? await provider.get(row.providerId) : null;
  if (m) await provider!.pause(m);
  const { rowCount } = await pool.query(
    `update cloud_machine set state = 'paused', "pausedFor" = $2, "resumeTurn" = $3, "idleSince" = coalesce("idleSince", now()), "updatedAt" = now()
      where id = $1 and state = 'awake' and "pausedFor" is distinct from 'manual_pending'`,
    [row.id, why, resumeTurn],
  );
  if (rowCount) await closeRun(row.id);
}

/// Confirms suspension and closes the same run in one statement, before a wake can claim the row.
export async function confirmManualPause(row: Row, machine: Machine | undefined | null): Promise<boolean> {
  if (machine?.state !== "stopped" || (row.pausedFor !== "manual_pending" && row.pausedFor !== "manual_failed")) return false;
  const { rowCount } = await pool.query(
    `with paused as (
       update cloud_machine set state = 'paused', "pausedFor" = 'manual', "resumeTurn" = false, "idleSince" = now(), "updatedAt" = now()
        where id = $1 and state = 'awake' and "providerId" = $2 and "manualPauseId" = $3
          and "pausedFor" in ('manual_pending', 'manual_failed')
        returning id
     ), closed as (
       update machine_run set "endedAt" = greatest("startedAt", now()) from paused
        where "machineId" = paused.id and "endedAt" is null
     ) select id from paused`,
    [row.id, row.providerId, row.manualPauseId],
  );
  return rowCount === 1;
}

/// A provider that never confirms a stop leaves the live run open and the pause retryable.
export async function expireManualPause(row: Row) {
  if (row.pausedFor !== "manual_pending") return false;
  const { rowCount } = await pool.query(
    `update cloud_machine set "pausedFor" = 'manual_failed' where id = $1 and state = 'awake'
      and "manualPauseId" = $2 and "pausedFor" = 'manual_pending'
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
  if (body.status === true) {
    if (row.manualPauseId === id && row.pausedFor === "manual_pending") {
      if (await confirmManualPause(row, await cloud.provider.get(row.providerId))) return Response.json({ status: "paused" });
      if (await expireManualPause(row)) return Response.json({ status: "failed" });
    }
    const status = row.manualPauseId !== id ? "unknown"
      : row.pausedFor === "manual_pending" ? "pausing"
      : row.pausedFor === "manual_failed" ? "failed"
      : row.state === "paused" ? "paused" : "resumed";
    return Response.json({ status });
  }
  if (row.manualPauseId === id && row.pausedFor !== "manual_pending" && row.pausedFor !== "manual_failed") {
    return Response.json({ status: row.state === "paused" ? "paused" : "resumed" });
  }
  const { rowCount } = await pool.query(
    `update cloud_machine set "manualPauseId" = $2, "pausedFor" = 'manual_pending', "updatedAt" = now()
      where id = $1 and state = 'awake' and "pausedFor" is distinct from 'manual_pending'
        and ("manualPauseId" is distinct from $2 or "pausedFor" = 'manual_failed')`,
    [row.id, id],
  );
  if (!rowCount) {
    // Idle pause can win between the task fencing its queue and this request reaching Cloud.
    const paused = await pool.query(
      `update cloud_machine set "manualPauseId" = $2 where id = $1 and state = 'paused'
        and "manualPauseId" is distinct from $2`,
      [row.id, id],
    );
    return Response.json({ status: paused.rowCount || row.state === "paused" ? "paused" : "pausing" });
  }
  const pending: Row = { ...row, manualPauseId: id, pausedFor: "manual_pending" };
  try {
    let machine = await cloud.provider.get(row.providerId);
    if (!machine) throw new Refused(404, "machine_gone", "Cloud no longer has this machine.");
    if (machine.state !== "stopped" && machine.state !== "stopping") machine = await cloud.provider.pause(machine);
    if (await confirmManualPause(pending, machine)) return Response.json({ status: "paused" });
    // The list and the sweep can confirm the stop while this machine's connection is suspended.
    return Response.json({ status: "pausing" });
  } catch (e) {
    await pool.query(
      `update cloud_machine set "pausedFor" = 'manual_failed'
        where id = $1 and state = 'awake' and "manualPauseId" = $2 and "pausedFor" = 'manual_pending'`,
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
const answered = (say: (string | null)[]) => {
  const lines = say.filter((l): l is string => !!l);
  return lines.length ? Response.json({ say: lines }) : new Response(null, { status: 204 });
};

/// Every minute from a machine: `{sandbox, busy, idle, disk?}`, `idle` being
/// its own idle report, and from a bot's `bot` (its name and face) and
/// `nextRoutineAt`. Busy, idle under `PAUSE_AFTER`, or a bot's routine under
/// `WAKE_LEAD` away keeps it awake; past that it is paused. An org with
/// nothing left to spend has it paused whatever it is doing, as has a bot's
/// org off Plus or Pro, and a busy one is woken again by itself once the org
/// can. A disk past 90% is grown. The first beat from a machine made from a
/// task's snapshot deletes the snapshot. A machine on the user's Boat is
/// never paused for credit, and while its Boat can't be reached nothing is
/// kept awake, so Boat stops it at its own idle limit. Answers `{say}`, lines
/// for a bot's chat, where there are any.
export async function heartbeat(cloud: Cloud, row: Row, body: Record<string, unknown>) {
  if (typeof body.busy !== "boolean") return error(400, "invalid_body");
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
  await pool.query(`update cloud_machine set "idleSince" = $2, "wakeAt" = $3, "updatedAt" = now() where id = $1`, [row.id, since, wakeAt]);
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
  if (row.saved?.ready) {
    await provider.deleteSnapshot(row.saved.snapshot);
    await pool.query(`update cloud_machine set saved = null where id = $1`, [row.id]);
  }
  const full = await growDisk(cloud, row, m, body.disk);
  // A time already past keeps nothing awake, or a stale report would hold the machine up for good.
  const routineSoon = !!wakeAt && Math.abs(wakeAt.getTime() - Date.now()) < WAKE_LEAD * 1000;
  if (body.busy || idleSeconds < PAUSE_AFTER || routineSoon) {
    if (m.state === "running" || m.state === "starting") await provider.keepAwake(m);
    return answered([full]);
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
  // A Boat row has no run; its last write stands in for the wake, which a
  // wake and every heartbeat move.
  const { rows } = await pool.query<SweptRow>(
    `select ${ROW_C}, r."lastSeenAt", coalesce(r."startedAt", case when c.host = 'boat' then c."updatedAt" end) as "wokeAt"
       from cloud_machine c left join machine_run r on r."machineId" = c.id and r."endedAt" is null
      where c.state in ('awake', 'paused') and c."providerId" is not null ${userId ? `and c."userId" = $1` : ""}`,
    userId ? [userId] : [],
  );
  const now = Date.now();
  const sweepAll = async (provider: Provider, mine: SweptRow[]) => {
    const listed = new Map((await provider.list()).map((m) => [m.id, m]));
    for (const row of mine) {
      // One machine's failure is said and left to the next sweep.
      await sweepRow(provider, row, listed.get(row.providerId!), now).catch((e) => console.error(`cloud ${row.id}: not swept:`, e));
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
async function sweepRow(provider: Provider, row: SweptRow, m: Machine | undefined, now: number) {
  // Confirm a missing listing for a machine whose stop the provider may still be processing.
  if (!m && (row.pausedFor === "manual_pending" || row.pausedFor === "manual_failed")) {
    m = (await provider.get(row.providerId!)) ?? undefined;
  }
  if (!m) {
    console.error(`cloud ${row.id}: ${row.providerId} is gone from ${provider.name}`);
    await settleSweptRow(row, row.saved?.ready ? "saved" : "deleted");
    return;
  }
  if (row.state === "awake") {
    if (await confirmManualPause(row, m)) return;
    if (row.pausedFor === "manual_pending") {
      await expireManualPause(row);
      return;
    }
    // Just woken, the provider's list can still say paused for a moment.
    const waking = !!row.wokeAt && now - row.wokeAt.getTime() < WAKING * 1000;
    const stopped = !waking && (m.state === "stopped" || m.state === "stopping" || m.state === "error");
    const silent = !!row.lastSeenAt && (now - row.lastSeenAt.getTime()) / 1000 > SILENT;
    if (stopped || silent) {
      if (!await settleSweptRow(row, "paused")) return;
      if (!stopped) await provider.pause(m).catch((e) => console.error(`cloud ${row.id}: not paused:`, e));
    }
    return;
  }
  // Boat keeps a stopped machine's disk itself, so nothing is saved.
  if (row.host === "boat") return;
  const idleFor = row.idleSince ? (now - row.idleSince.getTime()) / 1000 : 0;
  // A bot's machine only ever pauses: never saved and deleted for being idle.
  if (row.kind === "bot" || row.resumeTurn || idleFor < SAVE_AFTER) return;
  if (!row.saved?.ready) {
    const name = snapshotName(row.id);
    const state = row.saved ? await provider.snapshotState(name) : null;
    if (state === "saving") return;
    if (state !== "ready") {
      // None yet, or the last failed: save one, and look again next sweep.
      // Claimed over what this sweep read, so two sweeps at once save one.
      const { rowCount } = await pool.query(
        `update cloud_machine set saved = $2 where id = $1 and state = 'paused' and saved is not distinct from $3::jsonb`,
        [row.id, JSON.stringify({ snapshot: name, asked: now }), row.saved === null ? null : JSON.stringify(row.saved)],
      );
      if (!rowCount) return;
      if (state === "failed") console.error(`cloud ${row.id}: snapshot ${name} failed; saving again`);
      await provider.snapshot(m, name).catch((e) => console.error(`cloud ${row.id}: snapshot ${name} not saved:`, e));
      return;
    }
    row.saved = { snapshot: name, ready: true };
    await pool.query(`update cloud_machine set saved = $2 where id = $1 and state = 'paused'`, [row.id, JSON.stringify(row.saved)]);
  }
  const { rowCount } = await pool.query(
    `update cloud_machine set state = 'saved', "providerId" = null, "updatedAt" = now() where id = $1 and state = 'paused' and "providerId" = $2`,
    [row.id, row.providerId],
  );
  if (!rowCount) return;
  // Claimed first, so a wake landing now finds it saved and restores rather
  // than resuming a machine about to go; put back if the delete fails, for
  // the next sweep to try again.
  await provider.delete(m).catch(async (e) => {
    console.error(`cloud ${row.id}: ${row.providerId} not deleted after its save:`, e);
    await pool.query(`update cloud_machine set state = 'paused', "providerId" = $2 where id = $1 and state = 'saved'`, [row.id, row.providerId]);
  });
}

/// A stale provider listing must leave a manual pause and its open run to confirmation.
async function settleSweptRow(row: SweptRow, state: "paused" | "saved" | "deleted") {
  const { rowCount } = await pool.query(
    `with settled as (
       update cloud_machine set state = $2, "updatedAt" = now(),
         "providerId" = case when $2 = 'paused' then "providerId" else null end,
         "pausedFor" = case when $2 = 'paused' then 'silent' else "pausedFor" end,
         "idleSince" = case when $2 = 'paused' then coalesce("idleSince", now()) else "idleSince" end
         where id = $1 and state = $3 and "providerId" = $4 and "pausedFor" is not distinct from $5
           and ($2 <> 'paused' or "pausedFor" is null or "pausedFor" not in ('manual_pending', 'manual_failed'))
         returning id
     ), closed as (
       update machine_run set "endedAt" = greatest("startedAt", coalesce("lastSeenAt", "startedAt")) from settled
         where "machineId" = settled.id and "endedAt" is null
     ) select id from settled`,
    [row.id, state, row.state, row.providerId, row.pausedFor],
  );
  return rowCount === 1;
}
