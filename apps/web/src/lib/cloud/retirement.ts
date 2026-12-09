import { pool } from "../db.ts";
import { type Cloud, reachable, type RetirementClaim, type Row, ROW, ROW_C } from "./cloud.ts";
import { type Provider, ProviderError } from "./provider.ts";
import { Refused } from "./refused.ts";

export const retirementBusy = () => new Refused(409, "retirement_pending", "Cloud retirement is still pending.");

/// A saved checkout can still name the exact provider machine that owned it.
export function retirementProviderId(row: Row) {
  return row.providerId ?? (row.state === "saved" || row.state === "deleted" ? row.saved?.previousProviderId : null);
}

/// Refuse a delayed retirement before touching a replacement's resources.
export function verifyRetirementOwner(row: Row, expected?: string) {
  if (expected && retirementProviderId(row) !== expected) {
    throw new Refused(409, "retirement_owner_changed", "The Cloud owner changed before retirement.");
  }
}

/// Commit the Delete against the row and provider resources observed by this request.
export async function claimRetirement(provider: Provider, row: Row, deletedFor: RetirementClaim["deletedFor"], expected?: string): Promise<Row> {
  verifyRetirementOwner(row, expected);
  if (row.retirement) return row;
  if (row.state === "awake" && !row.providerId) throw retirementBusy();
  const attempt = row.saved && !row.saved.ready ? row.saved.attempt : null;
  if (row.saved && !row.saved.ready) {
    if (!attempt) throw retirementBusy();
    const state = await provider.snapshotState(row.saved.snapshot, attempt.priorIds);
    if (state !== "ready" && state !== "failed") throw retirementBusy();
  }
  const snapshotIds = row.saved ? await provider.snapshotIds(row.saved.snapshot) : [];
  if (attempt && !snapshotIds.some((id) => !attempt.priorIds.includes(id))) throw retirementBusy();
  const claim = {
    ticket: crypto.randomUUID(),
    providerId: row.providerId,
    saved: row.saved,
    state: row.state,
    snapshotIds,
    deletedFor,
  };
  const { rows } = await pool.query<Row>(
    `update cloud_machine set retirement = $2::jsonb || jsonb_build_object('runId', (
        select id from machine_run where "machineId" = $1 and "endedAt" is null limit 1))
      where id = $1 and xmin::text = $3 and retirement is null
        and ($4::text is null or $4 = coalesce("providerId", case when state in ('saved', 'deleted') then saved->>'previousProviderId' end))
      returning ${ROW}`,
    [row.id, claim, row.revision, expected ?? null],
  );
  if (!rows[0]) throw retirementBusy();
  return rows[0];
}

const claimedRow = `id = $1 and xmin::text = $2 and retirement->>'ticket' = $3
  and state = $4 and "providerId" is not distinct from $5 and saved is not distinct from $6::jsonb`;

/// Replays only the original request, even after the owner machine is gone.
export async function finishRetirement(provider: Provider, row: Row, claim: RetirementClaim): Promise<boolean> {
  if (claim.saved && !claim.saved.ready && !claim.saved.attempt) return false;
  const args = [row.id, row.revision, claim.ticket, claim.state, claim.providerId, claim.saved];
  const check = () => pool.query(`select 1 from cloud_machine where ${claimedRow}`, args);
  if (!(await check()).rowCount) return false;

  const providerId = claim.providerId ?? claim.saved?.previousProviderId;
  if (providerId) {
    const target = await provider.lookup(providerId);
    if (target.kind === "unverified") return false;
    if (target.kind === "managed") {
      if (!(await check()).rowCount) return false;
      await provider.delete(target.machine).catch((e) => {
        if (!(e instanceof ProviderError && e.status === 404)) throw e;
      });
      if ((await provider.lookup(providerId)).kind !== "absent") return false;
    }
  }
  for (const snapshotId of claim.snapshotIds) {
    if (!(await check()).rowCount) return false;
    await provider.deleteSnapshotById(snapshotId);
  }
  const { rows } = await pool.query<{ marked: boolean }>(
    `with finished as (
        update cloud_machine set state = 'deleted', "providerId" = null, saved = null, retirement = null, "deletedFor" = $7, "updatedAt" = now()
          where ${claimedRow} returning id
      ), closed as (
        update machine_run set "endedAt" = greatest("startedAt", now())
          where id = $8 and "machineId" in (select id from finished) and "endedAt" is null
      )
      select exists(select 1 from finished) as marked`,
    [...args, claim.deletedFor, claim.runId],
  );
  return rows[0].marked;
}

/// An older attempt can reconcile confirmed absence without acquiring a new Delete.
export async function finishAbsentRetirement(row: Row, runId: string | null): Promise<boolean> {
  const { rows } = await pool.query<{ marked: boolean }>(
    `with finished as (
        update cloud_machine set state = 'deleted', "providerId" = null, saved = null, "deletedFor" = null, "updatedAt" = now()
          where id = $1 and xmin::text = $2 and retirement is null returning id
      ), closed as (
        update machine_run set "endedAt" = greatest("startedAt", coalesce("lastSeenAt", "startedAt"))
          where id = $3 and "machineId" in (select id from finished) and "endedAt" is null
      )
      select exists(select 1 from finished) as marked`,
    [row.id, row.revision, runId],
  );
  return rows[0].marked;
}

/// The ordinary sweep finishes claimed child Deletes once their bot has gone.
export async function sweepRetirements(cloud: Cloud, userId?: string) {
  const { rows } = await pool.query<Row>(
    `select ${ROW_C} from cloud_machine c
      where c.retirement is not null and c."botId" is not null
        and not exists (select 1 from cloud_machine b where b.id = c."botId" and b.state <> 'deleted')
        ${userId ? `and c."userId" = $1` : ""}`,
    userId ? [userId] : [],
  );
  for (const row of rows) {
    try {
      const provider = await reachable(cloud, row);
      if (provider && row.retirement) await finishRetirement(provider, row, row.retirement);
    } catch (e) {
      console.error(`cloud ${row.id}: retirement is still pending:`, e);
    }
  }
}
