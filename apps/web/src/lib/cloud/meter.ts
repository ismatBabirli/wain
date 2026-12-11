import type { PoolClient } from "pg";
import { pool } from "../db.ts";
import { allows, MACHINES, machineById, type MachineId, PLANS, TRIAL_AWAKE } from "../plans.ts";
import type { Billing, Standing } from "./billing.ts";
import type { Provider, Spec } from "./provider.ts";
import { Refused } from "./refused.ts";

/// Wain Cloud's meter. `machine_run` is the one record of spend: a run per
/// awake period, at its size's rate when it started, and every usage figure
/// is read off it. An open run counts to its machine's last heartbeat, not to
/// now, so a machine that went quiet stops costing. Paused and saved are
/// never a run.

export const isSize = (v: unknown): v is MachineId => !!machineById(v);

export function specOf(size: MachineId): Spec {
  const m = machineById(size)!;
  return { vcpus: m.vcpu, memMiB: m.memoryGb * 1024 };
}

export const unavailable = (size: MachineId) =>
  new Refused(409, "size_unavailable", `${machineById(size)!.name} machines aren't available on Wain Cloud yet.`);

/// A size the provider can't make here is the reader's to change, not a
/// failure. `onBoat` where the provider is the user's own Boat.
export async function checkOffered(provider: Provider, size: MachineId, onBoat = false) {
  const offered = await provider.sizes();
  const spec = specOf(size);
  if (offered && !offered.some((o) => o.vcpus === spec.vcpus && o.memMiB === spec.memMiB)) {
    if (onBoat) throw new Refused(409, "size_unavailable", `Your Boat doesn't offer ${machineById(size)!.name} machines.`);
    throw unavailable(size);
  }
}

/// How long past its last heartbeat an open run still counts: a beat is a
/// minute apart, so this covers a few missed ones and no more.
export const GRACE = 5 * 60_000;

export type Run = { startedAt: Date; endedAt: Date | null; lastSeenAt: Date | null; perHourCents: number };

/// Where a run stops counting: its end, or for an open one its last sign of
/// life plus [`GRACE`], never past `now`.
export const runEnd = (r: Run, now: number) => r.endedAt?.getTime() ?? Math.min(now, (r.lastSeenAt ?? r.startedAt).getTime() + GRACE);

/// Seconds and cents of `runs` inside `[from, to)`.
export function spent(runs: Run[], from: number, to: number, now = Date.now()) {
  let seconds = 0;
  let cents = 0;
  for (const r of runs) {
    const s = Math.max(r.startedAt.getTime(), from);
    const e = Math.min(runEnd(r, now), to);
    if (e <= s) continue;
    seconds += (e - s) / 1000;
    cents += ((e - s) / 3_600_000) * Number(r.perHourCents);
  }
  return { seconds, cents };
}

const RUN = `"startedAt", "endedAt", "lastSeenAt", "perHourCents"`;

/// What the org's machines cost inside `[from, to)`: billing's one read of spend.
export async function orgSpend(orgId: string, from: Date, to: Date, now = Date.now()) {
  const { rows } = await pool.query<Run>(
    `select ${RUN} from machine_run where "organizationId" = $1 and "startedAt" < $3 and ("endedAt" is null or "endedAt" > $2)`,
    [orgId, from, to],
  );
  return spent(rows, from.getTime(), to.getTime(), now);
}

/// What the org's machines cost inside `[from, to)`, per size, for the
/// Billing page's hours by size.
export async function sizeSpend(orgId: string, from: Date, to: Date, now = Date.now()) {
  const { rows } = await pool.query<Run & { size: string }>(
    `select size, ${RUN} from machine_run where "organizationId" = $1 and "startedAt" < $3 and ("endedAt" is null or "endedAt" > $2)`,
    [orgId, from, to],
  );
  return MACHINES.map((m) => ({ size: m.id, name: m.name, ...spent(rows.filter((r) => r.size === m.id), from.getTime(), to.getTime(), now) }));
}

/// Each machine's time awake and cost over all its runs, or from `from` (ms),
/// and its open run's rate.
export async function machineSpend(ids: string[], now = Date.now(), from = 0) {
  const { rows } = await pool.query<Run & { machineId: string }>(`select "machineId", ${RUN} from machine_run where "machineId" = any($1)`, [ids]);
  const out = new Map<string, { seconds: number; cents: number; perHourCents: number | null }>();
  for (const id of ids) {
    const mine = rows.filter((r) => r.machineId === id);
    const open = mine.find((r) => !r.endedAt);
    out.set(id, { ...spent(mine, from, Infinity, now), perHourCents: open ? Number(open.perHourCents) : null });
  }
  return out;
}

const orgName = async (q: Pick<PoolClient, "query">, orgId: string) =>
  (await q.query<{ name: string }>(`select name from organization where id = $1`, [orgId])).rows[0]?.name ?? "This organization";

/// A size past the org's plan, refused with the plans that take it.
export const sizeNotInPlan = (size: MachineId) =>
  new Refused(
    403,
    "size_not_in_plan",
    `${machineById(size)!.name} machines need ${Object.values(PLANS)
      .filter((p) => allows(p, size))
      .map((p) => p.name)
      .join(" or ")}.`,
  );

/// Runs `work` in a transaction holding the org's lock, so two starts can't
/// both pass the cap, and a machine never gets two open runs.
async function locked<T>(orgId: string, work: (q: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtext($1))", [`wain-cloud-org:${orgId}`]);
    const out = await work(client);
    await client.query("commit");
    return out;
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/// What a run is of: a task's or a bot's machine, `from` the state a wake
/// moves its row out of back to awake and `bot` marking a bot's own, which
/// runs only on a plan that takes bots; or one build of a project's base
/// (#259), whose machine is no `cloud_machine`.
export type RunStart = { userId: string | null; size: MachineId } & (
  | { machineId: string; from?: "paused" | "saved"; bot?: boolean; replacingProvider?: boolean; wakeProviderId?: string | null;
      restore?: { id: string; origin: string; image: string } }
  | { buildId: string }
);

/// Whether an org standing so may run bots on Cloud: Plus or Pro (#258). A
/// Free org with credit keeps its bots, paused.
export const botsAllowed = (standing: Standing | null) => !!standing && PLANS[standing.plan].bots;

export const BOTS_NEED_PLAN = "Bots on Cloud need Plus or Pro.";

/// Opens a run for a machine about to start or wake, once billing's standing
/// allows it. Answers the run's id, and `opened` false where the machine
/// already had one open: only the caller that opened a run may cancel it, or
/// a failed wake would take back time another wake is billing. Every run is
/// opened here, under the org's lock, which is what keeps one open run per
/// machine. A wake's row goes back to awake in the same transaction, so a
/// second wake at once finds the run open and leaves the machine to the
/// first. Refused with the line the reader sees: no plan or credit, a size
/// past the plan, nothing left, or the awake cap reached.
export async function admit(billing: Billing, orgId: string, run: RunStart): Promise<{ id: string; opened: boolean }> {
  const standing = await billing.standing(orgId);
  const [column, of] = "buildId" in run ? ['"buildId"', run.buildId] : ['"machineId"', run.machineId];
  return locked(orgId, async (q) => {
    if ("machineId" in run) {
      const row = await q.query<{ pausedFor: string | null }>(`select "pausedFor" from cloud_machine where id = $1 and state <> 'deleted' and retirement is null for update`, [run.machineId]);
      if (!row.rowCount) throw new Refused(409, "machine_busy", "That machine is busy. Try again in a moment.");
      if (row.rows[0].pausedFor === "manual_pending") {
        throw new Refused(409, "pause_pending", "The Cloud machine is still pausing.");
      }
    }
    const open = await q.query<{ id: string }>(`select id from machine_run where ${column} = $1 and "endedAt" is null`, [of]);
    if (open.rows[0]) return { id: open.rows[0].id, opened: false };
    const id = crypto.randomUUID();
    if ("machineId" in run) {
      // A restore and its billing run must survive together before any provider call.
      const claimed = await q.query(
        `update cloud_machine set state = 'awake', "providerId" = case when $3 then null else "providerId" end,
            saved = case when $6::jsonb is not null then saved || $6::jsonb else saved end, "updatedAt" = now()
          where id = $1 and state = $2 and retirement is null
            and (not $4::boolean or "providerId" is not distinct from $5)
            and ($7::text is null or (saved->>'snapshot' = $7 and saved->'ready' = 'true'::jsonb
              and saved->'wake'->'confirmed' is distinct from 'true'::jsonb))`,
        [run.machineId, run.from ?? "awake", run.replacingProvider === true, run.wakeProviderId !== undefined, run.wakeProviderId ?? null,
          run.restore ? { wake: { id: run.restore.id, runId: id, restoreOrigin: run.restore.origin } } : null, run.restore?.image ?? null],
      );
      if (!claimed.rowCount) throw new Refused(409, "machine_busy", "That machine is busy. Try again in a moment.");
    }
    if (!standing) throw new Refused(402, "no_plan", `${await orgName(q, orgId)} has no Cloud plan or credit.`);
    if ("machineId" in run && run.bot && !botsAllowed(standing)) throw new Refused(403, "bots_need_plan", BOTS_NEED_PLAN);
    const plan = PLANS[standing.plan];
    const size = machineById(run.size)!;
    if (!allows(plan, run.size)) throw sizeNotInPlan(run.size);
    if (standing.leftCents <= 0) throw new Refused(402, "out_of_time", `${await orgName(q, orgId)} is out of Cloud time.`);
    const cap = standing.trial ? TRIAL_AWAKE : plan.awake;
    const awake = Number((await q.query(`select count(*) as n from machine_run where "organizationId" = $1 and "endedAt" is null`, [orgId])).rows[0].n);
    if (awake >= cap) {
      const name = await orgName(q, orgId);
      throw new Refused(429, "machine_cap", `${name} has ${awake} of ${cap} Cloud machines awake. Try again when one pauses.`);
    }
    await q.query(
      `insert into machine_run (id, "organizationId", "userId", ${column}, size, "startedAt", "lastSeenAt", "perHourCents")
       values ($1, $2, $3, $4, $5, now(), now(), $6)`,
      [id, orgId, run.userId, of, run.size, size.perHourCents],
    );
    return { id, opened: true };
  });
}

/// Moves an awake machine's billing to another size: its open run ends now
/// and a new one opens at the new size's rate, under the org's lock. The
/// machine stays one awake machine, so the cap is not asked again. Refused
/// where nothing is open: a paused machine's resize is a wake (`admit`).
export async function moveRun(orgId: string, run: { machineId: string; userId: string | null; size: MachineId }): Promise<void> {
  await locked(orgId, async (q) => {
    const row = await q.query(`select id from cloud_machine where id = $1 and state <> 'deleted' and retirement is null for update`, [run.machineId]);
    if (!row.rowCount) throw new Refused(409, "machine_busy", "That machine is busy. Try again in a moment.");
    await q.query(`update cloud_machine set "updatedAt" = now() where id = $1`, [run.machineId]);
    const { rows } = await q.query<{ id: string }>(
      `update machine_run set "endedAt" = greatest("startedAt", now()) where "machineId" = $1 and "endedAt" is null returning id`,
      [run.machineId],
    );
    if (!rows.length) throw new Refused(409, "machine_busy", "That machine is busy. Try again in a moment.");
    await q.query(
      `insert into machine_run (id, "organizationId", "userId", "machineId", size, "startedAt", "lastSeenAt", "perHourCents")
       values ($1, $2, $3, $4, $5, now(), now(), $6)`,
      [crypto.randomUUID(), orgId, run.userId, run.machineId, run.size, machineById(run.size)!.perHourCents],
    );
  });
}

/// Whether the org can't spend any more: its awake machines are paused on
/// it, and `admit` refuses to wake them until billing says otherwise.
export async function spentOut(billing: Billing, orgId: string): Promise<boolean> {
  const standing = await billing.standing(orgId);
  return !standing || standing.leftCents <= 0;
}

/// Takes back a run whose machine never started, so it costs nothing.
export async function cancelRun(runId: string, db: Pick<typeof pool, "query"> = pool) {
  await db.query(`delete from machine_run where id = $1`, [runId]);
}

/// A heartbeat: the machine's open run counts on to now.
export async function seen(machineId: string) {
  await pool.query(`update machine_run set "lastSeenAt" = now() where "machineId" = $1 and "endedAt" is null`, [machineId]);
}

/// A base build moved on: its open run counts on to now, as a heartbeat does
/// a machine's. A build nobody moves on stops costing [`GRACE`] later.
export async function seenBuild(buildId: string) {
  await pool.query(`update machine_run set "lastSeenAt" = now() where "buildId" = $1 and "endedAt" is null`, [buildId]);
}

/// Ends a base build's run now, however the build ended, and never later
/// than an open run would have counted to.
export async function closeBuildRun(buildId: string, db: Pick<typeof pool, "query"> = pool) {
  await db.query(
    `update machine_run set "endedAt" = greatest("startedAt", least(now(), coalesce("lastSeenAt", "startedAt") + make_interval(secs => $2)))
      where "buildId" = $1 and "endedAt" is null`,
    [buildId, GRACE / 1000],
  );
}

/// Ends the machine's open run: now, or at its last heartbeat where the
/// machine stopped without saying so.
export async function closeRun(machineId: string, atLastSeen = false) {
  await pool.query(
    `update machine_run set "endedAt" = greatest("startedAt", ${atLastSeen ? `coalesce("lastSeenAt", "startedAt")` : "now()"})
      where "machineId" = $1 and "endedAt" is null`,
    [machineId],
  );
}
