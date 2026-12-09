import { pool } from "../db.ts";
import { type RetirementClaim, type Row, ROW } from "./cloud.ts";
import { type Provider, ProviderError } from "./provider.ts";
import { Refused } from "./refused.ts";

export const retirementBusy = () => new Refused(409, "retirement_pending", "Cloud retirement is still pending.");

/// Commit the Delete against the row and provider resources observed by this request.
export async function claimRetirement(provider: Provider, row: Row, deletedFor: RetirementClaim["deletedFor"]): Promise<Row> {
  if (row.retirement) return row;
  if (row.state === "awake" && !row.providerId) throw retirementBusy();
  const snapshotIds = row.saved ? await provider.snapshotIds(row.saved.snapshot) : [];
  if (row.saved && !row.saved.ready && !snapshotIds.length) throw retirementBusy();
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
      where id = $1 and xmin::text = $3 and retirement is null returning ${ROW}`,
    [row.id, claim, row.revision],
  );
  if (!rows[0]) throw retirementBusy();
  return rows[0];
}

const claimedRow = `id = $1 and xmin::text = $2 and retirement->>'ticket' = $3
  and state = $4 and "providerId" is not distinct from $5 and saved is not distinct from $6::jsonb`;

/// Replays only the original request, even after the owner machine is gone.
export async function finishRetirement(provider: Provider, row: Row, claim: RetirementClaim): Promise<boolean> {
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
