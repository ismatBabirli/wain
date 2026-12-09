import { pool } from "../db.ts";
import { boundSnapshotAttempt, type Cloud, reachable, retainedLegacySave, type RetirementClaim, type Row, ROW, ROW_C } from "./cloud.ts";
import { type Provider, ProviderError } from "./provider.ts";
import { Refused } from "./refused.ts";

export const retirementBusy = () => new Refused(409, "retirement_pending", "Cloud retirement is still pending.");

/// A saved checkout can still name the exact provider machine that owned it.
export function retirementProviderId(row: Row) {
  if (row.retirement?.ownerFinished) return row.retirement.providerId ?? row.retirement.saved?.previousProviderId;
  return row.providerId ?? (row.state === "saved" || row.state === "deleted" ? row.saved?.previousProviderId : null);
}

const providerIdOf = (alias: "c" | "child") =>
  `coalesce(${alias}."providerId", case when ${alias}.state in ('saved', 'deleted') then ${alias}.saved->>'previousProviderId' end)`;

const botCascade = `jsonb_build_object('cascade', coalesce((
  select jsonb_agg(jsonb_build_object('id', child.id, 'providerId', ${providerIdOf("child")}, 'snapshot', child.saved->>'snapshot') order by child.id)
    from cloud_machine child where child."botId" = c.id and child.state <> 'deleted'
), '[]'::jsonb))`;
const childrenSettled = `not exists (
  select 1 from cloud_machine child where child."botId" = c.id and child.state = 'awake' and child."providerId" is null
)`;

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
  const saved = row.saved;
  const pendingSnapshot = saved?.snapshot && !saved.ready && !saved.cleanupSnapshotIds ? saved.snapshot : null;
  if (saved && pendingSnapshot && !boundSnapshotAttempt(row.id, saved)) {
    throw new Refused(409, "retirement_snapshot_unverified", "The original Cloud snapshot attempt could not be verified.");
  }
  const currentIds = pendingSnapshot ? null : saved?.cleanupSnapshotIds ?? saved?.snapshotIds ??
    (saved?.snapshot ? await provider.snapshotIds(saved.snapshot) : []);
  const claim = {
    ticket: crypto.randomUUID(),
    providerId: row.providerId,
    saved: row.saved,
    state: row.state,
    snapshotIds: currentIds && [...new Set([...currentIds, ...(saved?.obsoleteSnapshotIds ?? [])])],
    deletedFor,
  };
  const { rows } = await pool.query<Row>(
    `update cloud_machine c set retirement = $2::jsonb || jsonb_build_object('runId', (
        select id from machine_run where "machineId" = $1 and "endedAt" is null limit 1))
        || case when c.kind = 'bot' then ${botCascade} else '{}'::jsonb end
      where c.id = $1 and c.xmin::text = $3 and c.retirement is null
        and ($4::text is null or $4 = ${providerIdOf("c")})
        and (c.kind <> 'bot' or ${childrenSettled})
      returning ${ROW_C}`,
    [row.id, claim, row.revision, expected ?? null],
  );
  if (!rows[0]) throw retirementBusy();
  return rows[0];
}

const claimedRow = `id = $1 and xmin::text = $2 and retirement->>'ticket' = $3
  and state = $4 and "providerId" is not distinct from $5 and saved is not distinct from $6::jsonb`;

const claimArgs = (row: Row, claim: RetirementClaim) =>
  [row.id, row.revision, claim.ticket, claim.state, claim.providerId, claim.saved];

async function bindPendingSnapshot(provider: Provider, row: Row, claim: RetirementClaim, retryMissing: boolean) {
  const saved = claim.saved;
  const request = saved && boundSnapshotAttempt(row.id, saved);
  if (!request || !saved?.snapshot) return;
  const args = claimArgs(row, claim);
  const stillClaimed = async () => (await pool.query(`select 1 from cloud_machine where ${claimedRow}`, args)).rowCount;
  if (!await stillClaimed()) return;

  const state = await provider.snapshotState(saved.snapshot);
  if (state !== "ready" && state !== "failed") {
    const id = claim.providerId ?? saved.previousProviderId;
    if (retryMissing && state === null && id) {
      const owner = await provider.lookup(id);
      if (owner.kind === "managed" && await stillClaimed()) await provider.snapshot(owner.machine, saved.snapshot, request);
    }
    return;
  }
  const currentIds = await provider.snapshotIds(saved.snapshot);
  if (!currentIds.length) return;
  const ids = [...new Set([...currentIds, ...(saved.obsoleteSnapshotIds ?? [])])];
  const { rows: [bound] } = await pool.query<Row>(
    `update cloud_machine c set retirement = jsonb_set(retirement, '{snapshotIds}', to_jsonb($7::text[]))
       where ${claimedRow} returning ${ROW_C}`,
    [...args, ids],
  );
  return bound;
}

async function finishResources(provider: Provider, row: Row, claim: RetirementClaim): Promise<boolean> {
  if (!claim.snapshotIds) return false;
  if (claim.saved?.snapshot && !claim.saved.ready && !boundSnapshotAttempt(row.id, claim.saved)) return false;
  const args = claimArgs(row, claim);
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
        update cloud_machine set state = 'deleted', "providerId" = null, saved = $9, "deletedFor" = $7, "updatedAt" = now(),
          retirement = case when jsonb_array_length(retirement->'cascade') > 0
                            then retirement || '{"ownerFinished":true}'::jsonb else null end
          where ${claimedRow} returning id
      ), closed as (
        update machine_run set "endedAt" = greatest("startedAt", now())
          where id = $8 and "machineId" in (select id from finished) and "endedAt" is null
      )
      select exists(select 1 from finished) as marked`,
    [...args, claim.deletedFor, claim.runId, retainedLegacySave(claim.saved)],
  );
  return rows[0].marked;
}

/// Previously persisted bot claims still need a cascade before their row can be finalized.
async function prepareCascade(row: Row, claim: RetirementClaim): Promise<Row | undefined> {
  const { rows } = await pool.query<Row>(
    `update cloud_machine c set retirement = c.retirement || ${botCascade}
      where ${claimedRow} and ${childrenSettled} returning ${ROW_C}`,
    [row.id, row.revision, claim.ticket, claim.state, claim.providerId, claim.saved],
  );
  return rows[0];
}

async function finishChildren(cloud: Cloud, parent: Row, claim: RetirementClaim) {
  for (const target of claim.cascade ?? []) {
    try {
      const { rows: [child] } = await pool.query<Row>(
        `select ${ROW_C} from cloud_machine c where c.id = $1 and c."botId" = $2`,
        [target.id, parent.id],
      );
      if (child?.state === "awake" && !child.providerId) continue;
      const owner = child && retirementProviderId(child);
      const matches = target.providerId
        ? owner === target.providerId
        : !owner && !!target.snapshot && child?.saved?.snapshot === target.snapshot;
      if (matches && child && (child.state !== "deleted" || child.retirement || child.providerId || child.saved?.snapshot)) {
        const provider = await reachable(cloud, child);
        if (!provider) continue;
        const claimed = await claimRetirement(provider, child, claim.deletedFor, target.providerId ?? undefined);
        if (!await finishRetirement(cloud, provider, claimed)) continue;
      }
      await pool.query(
        `update cloud_machine c set retirement = (
            select case when count(*) = 0 then null else jsonb_set(c.retirement, '{cascade}', jsonb_agg(target))
                   end from jsonb_array_elements(c.retirement->'cascade') target where target->>'id' <> $3
          ) where c.id = $1 and c.retirement->>'ticket' = $2 and c.retirement->>'ownerFinished' = 'true'`,
        [parent.id, claim.ticket, target.id],
      );
    } catch (e) {
      console.error(`cloud ${target.id}: retirement with its bot is still pending:`, e);
    }
  }
}

const finishing = new Set<string>();

/// Replays exact captured resources and retains unfinished children after the owner is gone.
export async function finishRetirement(cloud: Cloud, provider: Provider | null, row: Row, retryMissing = false): Promise<boolean> {
  if (!row.retirement || finishing.has(row.id)) return false;
  finishing.add(row.id);
  try {
    let prepared = row.kind === "bot" && !row.retirement.cascade ? await prepareCascade(row, row.retirement) : row;
    let claim = prepared?.retirement;
    if (!prepared || !claim) return false;
    if (provider && claim.snapshotIds === null) {
      prepared = await bindPendingSnapshot(provider, prepared, claim, retryMissing);
      claim = prepared?.retirement;
      if (!prepared || !claim) return false;
    }
    if (!claim.ownerFinished && (!provider || !await finishResources(provider, prepared, claim))) return false;
    await finishChildren(cloud, prepared, claim);
    return true;
  } finally {
    finishing.delete(row.id);
  }
}

/// An older attempt can reconcile confirmed absence without acquiring a new Delete.
export async function finishAbsentRetirement(row: Row, runId: string | null): Promise<boolean> {
  const { rows } = await pool.query<{ marked: boolean }>(
    `with finished as (
        update cloud_machine set state = 'deleted', "providerId" = null, saved = $4, "deletedFor" = null, "updatedAt" = now()
          where id = $1 and xmin::text = $2 and retirement is null returning id
      ), closed as (
        update machine_run set "endedAt" = greatest("startedAt", coalesce("lastSeenAt", "startedAt"))
          where id = $3 and "machineId" in (select id from finished) and "endedAt" is null
      )
      select exists(select 1 from finished) as marked`,
    [row.id, row.revision, runId, retainedLegacySave(row.saved)],
  );
  return rows[0].marked;
}

/// The ordinary sweep resumes persisted Deletes and their bot cascades.
export async function sweepRetirements(cloud: Cloud, userId?: string) {
  const { rows } = await pool.query<Row>(
    `select ${ROW_C} from cloud_machine c
      where c.retirement is not null
        ${userId ? `and c."userId" = $1` : ""}`,
    userId ? [userId] : [],
  );
  for (const row of rows) {
    try {
      const provider = row.retirement?.ownerFinished ? null : await reachable(cloud, row);
      await finishRetirement(cloud, provider, row, true);
    } catch (e) {
      console.error(`cloud ${row.id}: retirement is still pending:`, e);
    }
  }
}
