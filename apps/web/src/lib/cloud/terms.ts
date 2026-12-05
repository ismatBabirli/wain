import type { Pool, PoolClient } from "pg";
import { pool } from "../db.ts";
import { Refused } from "./refused.ts";

/// The Wain Cloud terms: which version is in force, and who accepted it. A
/// person accepts each version once, at a Cloud checkout (#255) or on
/// connecting their own Boat (#260), and isn't asked again until it moves.

/// The version of the Cloud terms in force. Moves when the published terms
/// change, which asks everyone again.
export const CLOUD_TERMS = "2026-12-04";

/// Where an acceptance was given.
export type TermsVia = "checkout" | "boat";

/// Whether `userId` accepted the current version. A checkout started before
/// acceptances had their own record counts, by the version on its row.
export async function termsAccepted(userId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `select 1 from cloud_terms_acceptance where "userId" = $1 and version = $2
     union all
     select 1 from cloud_checkout where "userId" = $1 and terms = $2
     limit 1`,
    [userId, CLOUD_TERMS],
  );
  return !!rowCount;
}

/// Records that `userId` accepted the current version through `via`. The
/// first acceptance of a version is the one kept.
export async function acceptTerms(userId: string, via: TermsVia, db: Pool | PoolClient = pool) {
  await db.query(
    `insert into cloud_terms_acceptance (id, "userId", version, via, "acceptedAt") values ($1, $2, $3, $4, now())
     on conflict ("userId", version) do nothing`,
    [crypto.randomUUID(), userId, CLOUD_TERMS, via],
  );
}

/// The terms step before something is saved on them: passes where `userId`
/// accepted the current version before, or `offered` is it, which the caller
/// records with what it saves. Refused otherwise as `terms_not_accepted`,
/// with the version to show, which the app draws as the step.
export async function requireTerms(userId: string, offered: unknown, line: string) {
  if (offered === CLOUD_TERMS || (await termsAccepted(userId))) return;
  throw new Refused(400, "terms_not_accepted", line, { terms: CLOUD_TERMS });
}
